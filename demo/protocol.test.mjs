import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueTicket,sign,acceptResult } from './protocol.mjs';
const secret='synthetic-test-secret-with-at-least-32-bytes',now=Date.parse('2026-12-10T10:00:00Z');
const challenge={id:'test-chart',tier:'MASTER',game:'maimai',song:'Test song',chartType:'DX',difficulty:'MASTER',startsAt:'2026-12-01T00:00:00+07:00',endsAt:'2027-01-01T00:00:00+07:00'};
function setup(){const {payload}=issueTicket({secret,origin:'http://127.0.0.1:8880',challenge:{...challenge},userId:'alice',now});const session={payload,state:'pending'},scores=new Map(),accounts=new Map();const result={version:'1.1.0',sessionId:payload.sessionId,context:payload.context,challengeId:challenge.id,verifiedAt:now,binding:'a'.repeat(64),proofIds:['proof-a','proof-b','proof-c'],play:{rating:'16086',accountId:'1234567890123',game:'maimai',song:'Test song',chartType:'DX',difficulty:'MASTER',achievement:'100.5000',playedAt:'2026-12-08T10:00:00Z'}};return {session,scores,accounts,result};}
const envelope=(result)=>{const payload=JSON.stringify(result);return {payload,signature:sign(secret,'result',payload)};};
test('accepts signed exact results and makes accepted callbacks idempotent',()=>{const s=setup();const args={...s,secret,now,envelope:envelope(s.result)};assert.deepEqual(acceptResult(args),{success:true});assert.equal([...s.scores.values()][0].raw,1005000);acceptResult(args);assert.equal(s.scores.size,1);});
test('rejects unauthenticated callback, wrong context, month, chart or duplicate proof IDs',()=>{for(const mutate of [r=>r.context='wrong',r=>r.play.song='wrong',r=>r.play.playedAt='2026-11-01T10:00:00Z',r=>r.proofIds=['same','same'],r=>r.play.achievement='101.0001']){const s=setup();mutate(s.result);assert.throws(()=>acceptResult({...s,secret,now,envelope:envelope(s.result)}));assert.equal(s.scores.size,0);}const s=setup();assert.throws(()=>acceptResult({...s,secret,now,envelope:{payload:JSON.stringify(s.result),signature:'0'.repeat(64)}}));});
test('rejects equal/lower results with stable best and a terminal reason',()=>{for(const raw of [1005000,1006000]){const s=setup();s.scores.set('test-chart:alice',{raw});assert.throws(()=>acceptResult({...s,secret,now,envelope:envelope(s.result)}),/score_not_improved/);assert.equal(s.scores.get('test-chart:alice').raw,raw);assert.equal(s.session.state,'failed');assert.equal(s.accounts.size,0);}});

test('DX score breaks equal achievements but never overrides a lower percentage',()=>{const s=setup();s.result.play.dxScore='2500';s.scores.set('test-chart:alice',{raw:1005000,dxScore:2458});acceptResult({...s,secret,now,envelope:envelope(s.result)});assert.equal(s.scores.get('test-chart:alice').dxScore,2500);for(const raw of [1005000,1006000]){const t=setup();t.result.play.dxScore='2500';t.scores.set('test-chart:alice',{raw,dxScore:2600});assert.throws(()=>acceptResult({...t,secret,now,envelope:envelope(t.result)}),/score_not_improved/);}});

test('MASTER accepts below-cutoff and reset ratings while EXPERT keeps its ceiling',()=>{
 for(const game of ['maimai','chunithm']) {
  for(const rating of game==='maimai'?['0','15199','15200']:['0.00','14.18','16.00']) {
   const s=setup();s.session.payload.challenge.game=game;s.result.play.game=game;s.result.play.rating=rating;
   if(game==='chunithm'){s.result.play.score='1007428';delete s.result.play.achievement;}
   assert.deepEqual(acceptResult({...s,secret,now,envelope:envelope(s.result)}),{success:true});
   assert.equal(s.scores.get('test-chart:alice').expertQualified,undefined);
  }
  const s=setup();s.session.payload.challenge.game=game;s.session.payload.challenge.tier='EXPERT';
  s.result.play.game=game;s.result.play.rating=game==='maimai'?'15200':'16.00';
  if(game==='chunithm'){s.result.play.score='1007428';delete s.result.play.achievement;}
  assert.throws(()=>acceptResult({...s,secret,now,envelope:envelope(s.result)}),/ineligible_tier/);
  assert.equal(s.scores.size,0);assert.equal(s.accounts.size,0);
 }
});

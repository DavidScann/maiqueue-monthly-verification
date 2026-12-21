import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {readFileSync} from 'node:fs';
import {sign} from './protocol.mjs';
test('local HTTP issuer and callback report accepted best and terminal non-improvement',async()=>{
 const probe=createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
 const origin='http://127.0.0.1:'+port,secret='synthetic-server-test-key-with-at-least-32-bytes';
 const child=spawn(process.execPath,[new URL('./server.mjs',import.meta.url).pathname],{env:{...process.env,SALTQUEUE_ORIGIN:origin,TLSN_SHARED_SECRET:secret},stdio:'pipe'});
 try{
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Local demo did not start')),5000);child.once('error',reject);child.stdout.once('data',()=>{clearTimeout(timer);resolve();});});
  const post=async(path,body)=>fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const start=async()=>{const response=await post('/start',{game:'maimai'});assert.equal(response.status,200);const {url}=await response.json();const ticket=new URLSearchParams(new URL(url).hash.slice(1)).get('ticket');return JSON.parse(Buffer.from(ticket.split('.')[0],'base64url').toString());};
  const callback=async(ticket)=>{const payload=JSON.stringify({version:'1.1.0',sessionId:ticket.sessionId,context:ticket.context,challengeId:ticket.challenge.id,verifiedAt:Date.now(),binding:'a'.repeat(64),proofIds:['synthetic-account','synthetic-rating','synthetic-record'],play:{rating:'16086',accountId:'1234567890123',game:'maimai',song:ticket.challenge.song,difficulty:ticket.challenge.difficulty,chartType:ticket.challenge.chartType,achievement:'99.7376',playedAt:ticket.challenge.startsAt}});return post('/api/challenge/tlsn/callback/'+ticket.sessionId,{payload,signature:sign(secret,'result',payload)});};
  const first=await start();assert.equal((await callback(first)).status,200);assert.equal((await callback(first)).status,200);
  const next=await start();const rejected=await callback(next);assert.equal(rejected.status,409);assert.equal((await rejected.json()).error,'score_not_improved');
  const state=await(await post('/status',{})).json();assert.equal(state.scores[0].raw,997376);assert.equal(state.sessions[1].error,'score_not_improved');
 }finally{child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));}
});

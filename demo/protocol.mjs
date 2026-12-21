import { createHmac,createHash,randomUUID,timingSafeEqual } from 'node:crypto';
export const VERSION='1.1.0';
export const sign=(secret,purpose,payload)=>createHmac('sha256',secret).update(`saltqueue:tlsn:${purpose}:v1\n${payload}`).digest('hex');
export function validSignature(secret,purpose,payload,signature){
 if(typeof signature!=='string'||!/^[a-f0-9]{64}$/.test(signature))return false;
 const expected=Buffer.from(sign(secret,purpose,payload),'hex'),actual=Buffer.from(signature,'hex');
 return timingSafeEqual(expected,actual);
}
export function issueTicket({secret,origin,challenge,userId,now=Date.now()}){
 const sessionId=randomUUID(),context=JSON.stringify({sessionId,userId,challengeId:challenge.id,nonce:randomUUID()});
 const payload={version:VERSION,sessionId,context,issuedAt:now,expiresAt:now+1800000,challenge,callbackUrl:`${origin}/api/challenge/tlsn/callback/${sessionId}`};
 const json=JSON.stringify(payload);
 return {ticket:Buffer.from(json).toString('base64url')+'.'+sign(secret,'ticket',json),payload};
}
function reject(code){throw Object.assign(new Error(code),{code,status:409});}
/** Reference consumer policy. This accepts ONLY verifier-signed results, never client JSON. */
export function acceptResult({envelope,session,secret,scores,accounts,now=Date.now()}){
 if(typeof envelope?.payload!=='string'||!validSignature(secret,'result',envelope.payload,envelope.signature))reject('invalid_proof');
 if(session.state==='verified')return {success:true};
 if(session.state==='failed')reject(session.error);
 const result=JSON.parse(envelope.payload),ticket=session.payload,c=ticket.challenge,p=result.play;
 if(ticket.expiresAt<=now||result.version!==VERSION||result.sessionId!==ticket.sessionId||result.context!==ticket.context||result.challengeId!==c.id||!Number.isSafeInteger(result.verifiedAt)||result.verifiedAt<ticket.issuedAt||result.verifiedAt>now+60000||!Array.isArray(result.proofIds)||result.proofIds.length!==3||result.proofIds.some(id=>typeof id!=='string'||!id)||new Set(result.proofIds).size!==3||!/^[a-f0-9]{64}$/.test(result.binding||''))reject('invalid_proof');
 const playedAt=Date.parse(p?.playedAt),starts=Date.parse(c.startsAt),ends=Date.parse(c.endsAt);
 if(!p||p.game!==c.game||p.song!==c.song||p.chartType!==c.chartType||p.difficulty!==c.difficulty||!Number.isFinite(playedAt)||playedAt<starts||playedAt>=ends||playedAt>now||typeof p.accountId!=='string'||!/^\d{8,20}$/.test(p.accountId))reject('ineligible_play');
 if(!(c.game==='maimai'?/^\d{1,3}\.\d{4}$/:/^\d{1,7}$/).test(c.game==='maimai'?p.achievement:p.score))reject('ineligible_play');
 const rating=p?.rating;
 if(typeof rating!=='string'||!(c.game==='maimai'?/^\d{1,5}$/:/^\d{1,2}\.\d{2}$/).test(rating))reject('rating_required');
 const expert=Number(rating.replace('.',''))<(c.game==='maimai'?15200:1600);
 const prior=scores.get(c.id+':'+JSON.parse(ticket.context).userId);
 if(c.tier!=='MASTER'&&!(c.tier==='EXPERT'&&(expert||prior?.expertQualified)))reject('ineligible_tier');
 const raw=Number(c.game==='maimai'?p.achievement.replace('.',''):p.score);
 if(!Number.isSafeInteger(raw)||raw<0||raw>1010000)reject('ineligible_play');
 let dxScore;
 if(p.dxScore!==undefined){if(c.game!=='maimai'||typeof p.dxScore!=='string'||!/^\d{1,7}$/.test(p.dxScore))reject('ineligible_play');dxScore=Number(p.dxScore);}
 const userId=JSON.parse(ticket.context).userId,key=c.id+':'+userId;
 const account=createHash('sha256').update('demo:'+c.game+':'+p.accountId).digest('hex');
 const owner=accounts.get('account:'+account),linked=accounts.get('player:'+c.game+':'+userId);
 if((owner&&owner!==userId)||(linked&&linked!==account))reject('account_already_linked');
 const best=scores.get(key);
 if(best&&(raw<best.raw||(raw===best.raw&&(dxScore??0)<=(best.dxScore??0)))){session.state='failed';session.error='score_not_improved';reject('score_not_improved');}
 scores.set(key,{raw,...(c.tier==='EXPERT'?{expertQualified:true}:{}),...(dxScore===undefined?{}:{dxScore}),playedAt:p.playedAt,verifiedAt:result.verifiedAt,game:c.game});
 accounts.set('account:'+account,userId);accounts.set('player:'+c.game+':'+userId,account);
 session.state='verified';return {success:true};
}

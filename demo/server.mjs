import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { issueTicket,acceptResult } from './protocol.mjs';
const origin=process.env.SALTQUEUE_ORIGIN||'http://127.0.0.1:8880';
const verifier=process.env.TLSN_PUBLIC_URL||'http://127.0.0.1:7048';
const secret=process.env.TLSN_SHARED_SECRET;
if(!secret||secret.length<32||secret==='REPLACE_WITH_A_GENERATED_SECRET')throw Error('Set TLSN_SHARED_SECRET to at least 32 random bytes');
if(new URL(origin).hostname!=='127.0.0.1')throw Error('The demo is loopback-only');
const sessions=new Map(),scores=new Map(),accounts=new Map();
const config=JSON.parse(readFileSync(new URL('./challenges.json',import.meta.url),'utf8'));
const server=http.createServer(async(req,res)=>{
 const send=(body,status=200)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(body));};
 try{
  const path=new URL(req.url,origin).pathname;
  if(req.method==='GET'&&path==='/'){res.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store','Referrer-Policy':'no-referrer'});res.end(readFileSync(new URL('./index.html',import.meta.url)));return;}
  if(req.method!=='POST')return send({error:'not_found'},404);
  let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>24576)return send({error:'body_too_large'},413);}
  const body=JSON.parse(raw||'{}');
  if(path==='/start'){
   const challenge=config[body.game];if(!challenge)return send({error:'unknown_game'},400);
   const session=issueTicket({secret,origin,challenge,userId:'local-demo-player'});sessions.set(session.payload.sessionId,{payload:session.payload,state:'pending'});
   return send({url:verifier+'/challenge#ticket='+session.ticket});
  }
  if(path==='/status')return send({scores:[...scores.values()],sessions:[...sessions.values()].map(s=>({game:s.payload.challenge.game,state:s.state,error:s.error}))});
  const callback=path.match(/^\/api\/challenge\/tlsn\/callback\/([a-f0-9-]{36})$/);
  const session=callback&&sessions.get(callback[1]);if(!session)return send({error:'session_not_found'},404);
  return send(acceptResult({envelope:body,session,secret,scores,accounts}));
 }catch(error){send({error:error.code||'invalid_request'},error.status||400);}
});
server.listen(new URL(origin).port,'127.0.0.1',()=>console.log('Local ticket issuer ready at '+origin));

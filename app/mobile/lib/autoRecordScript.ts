import type { AutoChallenge } from '../../../packages/plugins/src/auto-record';
/** Bundled once for both browser and native; game HTML is never copied into app UI. */
export function buildAutoRecordScript(challenge: AutoChallenge): string {
  const scanner = require('@tlsn/plugins/mobile/auto-record.js').AUTO_RECORD_SCANNER_CODE as string;
  return `;(function(){
    const challenge = ${JSON.stringify(challenge)};
    const host = challenge.game === 'maimai' ? 'maimaidx-eng.com' : 'chunithm-net-eng.com';
    if (location.hostname !== host || window.__maiQueueAutoScan) return;
    const recordsPath = challenge.game === 'maimai' ? '/maimai-mobile/record/' : '/mobile/record/playlog';
    if (location.pathname !== recordsPath && location.pathname !== recordsPath+'/') {
      if (!location.pathname.includes('/record/playlogDetail/')) location.assign('https://'+host+recordsPath);
      return;
    }
    window.__maiQueueAutoScan = true;
    ${scanner}
    MaiQueuePlayScanner.findBestPlay({challenge, page:{url:location.href,status:200,html:document.documentElement.outerHTML},fetchDetail:async function(candidate){
      const options={method:candidate.method,credentials:'include'};
      if(candidate.method==='POST'){options.headers={'Content-Type':'application/x-www-form-urlencoded'};options.body=new URLSearchParams(candidate.fields).toString();}
      const response=await fetch(candidate.url,options);
      return {url:response.url,status:response.status,html:await response.text()};
    }}).then(function(best){window.ReactNativeWebView.postMessage(JSON.stringify({type:'AUTO_BEST_RECORD',url:best.url,method:'GET',body:'',summary:best.summary}));})
    .catch(function(){window.ReactNativeWebView.postMessage(JSON.stringify({type:'AUTO_BEST_ERROR'}));});
  })();true;`;
}

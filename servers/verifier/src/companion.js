(async()=>{try{
const ticket=new URLSearchParams(location.hash.slice(1)).get('ticket');if(!ticket)throw Error('Open this page from your challenge link.');
const response=await fetch('/challenge/ticket',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket})});if(!response.ok)throw Error('This challenge link expired. Start again from maiqueue.');
const data=await response.json();const link=new URL('tlsn-mobile://challenge');link.searchParams.set('ticket',ticket);link.searchParams.set('verifier',location.origin);const open=document.getElementById('open');open.href=link.href;open.hidden=false;
if(data.returnUrl)document.getElementById('return').href=data.returnUrl;
if(data.browserAvailable){const browser=document.getElementById('browser');browser.href='/browser/#ticket='+encodeURIComponent(ticket);browser.hidden=false;}
if(data.companion?.android){const download=document.getElementById('android-download');download.href=data.companion.android.url;download.hidden=false;document.getElementById('android-pending').hidden=true;const checksum=document.getElementById('checksum');checksum.textContent='SHA-256: '+data.companion.android.sha256;checksum.hidden=false;}
if(data.companion?.ios){const download=document.getElementById('ios-download');download.href=data.companion.ios.url;download.hidden=false;document.getElementById('ios-pending').hidden=true;}
}catch(error){document.getElementById('error').textContent=error.message;}})();

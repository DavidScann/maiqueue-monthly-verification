// @vitest-environment happy-dom
import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import launcherHtml from '../../../servers/verifier/src/challenge.html?raw';
import launcherScript from '../../../servers/verifier/src/launcher.js?raw';
const $=(id:string)=>document.getElementById(id)!;
async function launch(value:unknown,status=200){
 const fetcher=vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit)=>new Response(JSON.stringify(value),{status}));
 vi.stubGlobal('fetch',fetcher);
 const script=launcherScript;
 await new Function(`return ${script.trim().replace(/;$/, '')}`)();
 return fetcher;
}
beforeEach(()=>{
 document.documentElement.innerHTML=launcherHtml.replace(/<link\b[^>]*>/g, "");
 vi.stubGlobal('location',new URL('http://127.0.0.1:7048/challenge#ticket=synthetic-ticket'));
});
afterEach(()=>vi.unstubAllGlobals());
describe('SEGA ID browser launcher',()=>{
 it('offers only browser verification and keeps the signed ticket in the fragment',async()=>{
  const fetcher=await launch({challenge:{game:'chunithm',song:'Test song',difficulty:'MASTER',chartType:'STD'},browserAvailable:true,returnUrl:'http://127.0.0.1:8880/?challenge=return'});
  expect(document.querySelector('#open, #qr, a[href*="/companion"]')).toBeNull();
  expect(($('browser') as HTMLAnchorElement).getAttribute('href')).toBe('/browser/#ticket=synthetic-ticket');
  expect($('browser').hidden).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][0]).toBe('/challenge/ticket');
  expect($('error').textContent).toBe('');
  expect($('chart').textContent).toBe('Test song · MASTER');
 });
 it('tells the verifier when the installed app opened it',async()=>{
  vi.stubGlobal('location',new URL('http://127.0.0.1:7048/challenge#ticket=synthetic-ticket&app=1'));
  await launch({challenge:{game:'maimai',song:'Test song',difficulty:'MASTER',chartType:'DX'},browserAvailable:true});
  expect(($('browser') as HTMLAnchorElement).getAttribute('href')).toBe('/browser/#ticket=synthetic-ticket&app=1');
 });
 it('shows an unavailable message without offering an unsupported fallback',async()=>{
  await launch({challenge:{game:'maimai',song:'Test song',difficulty:'MASTER',chartType:'DX'},browserAvailable:false});
  expect($('browser').hidden).toBe(true);
  expect($('error').textContent).toContain('Browser verification is unavailable');
 });
 it('keeps launch disabled when a ticket has expired',async()=>{
  await launch({error:'expired'},400);
  expect($('browser').hidden).toBe(true);
  expect($('error').textContent).toContain('expired');
 });
});

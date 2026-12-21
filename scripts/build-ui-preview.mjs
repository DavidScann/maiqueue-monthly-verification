// Render the actual page markup/styles with synthetic data and no proof/login transport.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
const root = resolve(import.meta.dirname, "..");
const css = readFileSync(
  resolve(root, "packages/browser/src/style.css"),
  "utf8",
);
let html = readFileSync(resolve(root, "packages/browser/index.html"), "utf8");
const controls = `<aside class="preview-controls" aria-label="Preview states"><p>interactive preview · no credentials are sent</p><div><button type="button" data-preview="login" aria-pressed="true">sign in</button><button type="button" data-preview="activity" aria-pressed="false">find best</button><button type="button" data-preview="approval" aria-pressed="false">submit score</button><button type="button" data-preview="done" aria-pressed="false">saved</button></div></aside>`;
const previewCss = `
section { animation: none !important; }
.preview-controls { width: min(100%, 600px); margin: 0 auto; padding: 16px 16px 0; }
.preview-controls p { font-size: 10px; color: var(--muted-foreground); margin-bottom: 10px; }
.preview-controls > div { display: flex; flex-wrap: wrap; gap: 6px; }
.preview-controls button { width: auto; min-height: 32px; padding: 7px 11px; font-size: 10px; }
.preview-controls [aria-pressed="false"] { background: var(--secondary); color: var(--foreground); }
`;
const demo = `
const $=id=>document.getElementById(id);
let scanTimer;
function show(panel) {
  clearTimeout(scanTimer);
  for(const id of ['login','activity','approval','done']) $(id).hidden=id!==panel;
  document.querySelectorAll('[data-preview]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.preview===panel)));
  $('cancel').hidden=panel==='done';
}
function log(text){const line=document.createElement('li');line.textContent=text;$('scan-log').append(line);}
function scan(){
  $('activity-title').textContent='finding your best play';
  $('activity').setAttribute('aria-busy','true');
  $('scan-log').replaceChildren();
  for(const text of [
    'reading recent plays for OV3RCLOCK · MASTER · DX…',
    'play 1/4: reading details…',
    'play 1/4: OV3RCLOCK · MASTER · DX\\n98.2223% · 8 Dec 2026, 23:32 JST — eligible',
    'play 2/4: reading details…',
    'play 2/4: difficulty or chart type does not match; skipped',
    'play 3/4: reading details…',
    'play 3/4: record unavailable; skipped',
    'play 4/4: reading details…',
    'play 4/4: OV3RCLOCK · MASTER · DX\\n99.7376% · DX 2,458 · 8 Dec 2026, 23:34 JST — eligible',
    'reopening the highest eligible play…',
  ])log(text);
  show('activity');
}
$('title').textContent='OV3RCLOCK';
$('selected').textContent='OV3RCLOCK · MASTER · DX\\n99.7376% · DX 2,458 · 8 Dec 2026, 23:34 JST';
$('score').textContent='99.7376%';
$('return').href='https://maiqueue.saltcute.moe/?challenge=return';
$('done-return').href=$('return').href;
for(const input of document.querySelectorAll('input')){input.required=false;input.readOnly=true;}
$('sega-id').placeholder='your SEGA ID';$('password').placeholder='••••••••••';
$('credentials').onsubmit=event=>{event.preventDefault();scan();scanTimer=setTimeout(()=>show('approval'),1500);};
$('choose-again').onclick=scan;
$('prove').onclick=()=>{show('activity');$('activity-title').textContent='verifying your play';$('scan-log').replaceChildren();log('allow about 30–60 seconds, depending on your device and connection.');log('proving account identity…');log('proving selected score…');log('checking maiqueue acceptance…');scanTimer=setTimeout(()=>show('done'),1500);};
$('cancel').onclick=()=>show('login');
document.querySelectorAll('[data-preview]').forEach(button=>button.onclick=()=>button.dataset.preview==='activity'?scan():show(button.dataset.preview));
show('login');
`;
html = html
  .replace("</head>", `<style>${css}\n${previewCss}</style></head>`)
  .replace(
    '<main class="verification-app">',
    controls + '<main class="verification-app">',
  );
html = html.replace(
  '<script type="module" src="/src/main.ts"></script>',
  `<script>${demo}</script>`,
);
writeFileSync(resolve(root, "docs/verification-preview.html"), html);
console.log("Verification UI preview regenerated from the browser page.");

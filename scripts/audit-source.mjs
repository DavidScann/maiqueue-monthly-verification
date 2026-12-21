// Inspect the exact publish set, excluding generated/ignored data. Never print a match value.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync,statSync } from 'node:fs';
const files=execFileSync('git',['ls-files','--cached','--others','--exclude-standard','-z'],{encoding:'utf8'}).split('\0').filter(Boolean);
const violations=[];
const publicFixtures=JSON.parse(readFileSync(new URL('./public-fixture-keys.json',import.meta.url),'utf8'));
const forbidden=/(^|\/)(evidence|state|node_modules|target|dist|\.expo|\.git)(\/|$)|\.(apk|aab|jks|keystore|p12|pfx|mp4|so)$/;
const patterns=[/\/home\/davidscann\//,/userdata\/secrets/,/gh[pousr]_[A-Za-z0-9]{20,}/,/rorg_[A-Za-z0-9]{16,}/,/sk-(?:proj-)?[A-Za-z0-9_-]{32,}/,/BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/];
for(const file of files){if(forbidden.test(file)||(/(^|\/)\.env/.test(file)&&!['.env.example','.env.tunnel.example'].includes(file))){violations.push(file+': forbidden artifact');continue;}const buffer=readFileSync(file);if(buffer.length>10*1024*1024){violations.push(file+': unexpected large source');continue;}if(buffer.includes(0))continue;const text=buffer.toString('utf8');
 // Upstream fixture certificate keys are intentionally public test keys. No app/server key is allowed.
 const fixture=publicFixtures[file]===createHash('sha256').update(buffer).digest('hex');
 for(let i=0;i<patterns.length;i++)if(!(fixture&&i===patterns.length-1)&&patterns[i].test(text))violations.push(file+': pattern '+i);
}
if(violations.length){console.error(violations.join('\n'));process.exit(1);}console.log(`Source publication audit passed for ${files.length} files (no local evidence or credential artifacts).`);

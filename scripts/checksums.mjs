import { readdir,readFile,mkdir,writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve,join,relative } from 'node:path';
const repo=resolve(import.meta.dirname,'..');
const directory=resolve(repo,process.argv[2]||'packages/browser/dist');
async function walk(dir){const files=[];for(const entry of (await readdir(dir,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name,'en'))){const file=join(dir,entry.name);if(entry.isDirectory())files.push(...await walk(file));else files.push(file);}return files;}
const lines=[];for(const file of await walk(directory))lines.push(createHash('sha256').update(await readFile(file)).digest('hex')+'  '+relative(directory,file).split('\\').join('/'));
console.log(lines.join('\n'));

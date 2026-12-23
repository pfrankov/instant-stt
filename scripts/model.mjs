import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir,readFile,rename,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {decoder} from './decoder.mjs';
import {expand} from '../web/giga/archive.js';
import {fileURLToPath} from 'node:url';

import {bilingual,bilingualLanguages} from '../web/model-urls.js';

const model=JSON.parse(await readFile(new URL('../models/gigaam.json',import.meta.url)));
export async function speechCatalog(){
  // One entry for both GigaAM languages. The multilingual source vocabulary
  // still uses its original slot indices, including Ukrainian in the shared pack.
  const catalog=JSON.parse(await readFile('models/languages.json'));
  catalog.models=catalog.models.map(({gzipSize,gzipSha256,...item})=>({
    ...item,codec:'gzip',archiveSize:gzipSize,archiveSha256:gzipSha256
  }));
  const codes=catalog.models.flatMap(x=>x.languages);
  for(const m of catalog.models)m.languages=m.languages.filter(l=>!bilingual(l));
  catalog.models.unshift({...model,engine:'gigaam',name:'GigaAM v4 INT4',languages:bilingualLanguages,asset:name,size:model.bytes});
  if(new Set(codes).size!==94||catalog.models.flatMap(x=>x.languages).length!==94||
    codes.some(c=>catalog.models.filter(x=>x.languages.includes(c)).length!==1))throw Error('Invalid language routing');
  return catalog;
}

const url='https://github.com/pfrankov/instant-stt/releases/download/gigaam-v4-compact-1/'+model.archiveName;
export const name='gigaam-v4-'+model.archiveSha256.slice(0,16)+'.bin';
export const path=resolve('.cache',model.archiveName);

async function verify(stream,size,digest){
  const hash=createHash('sha256');
  let total=0;
  for await(const bytes of stream){
    total+=bytes.length;
    if(total>size)throw Error('Oversized model');
    hash.update(bytes);
  }
  if(total!==size||hash.digest('hex')!==digest)throw Error('Invalid GigaAM v4 model');
}
async function check(file){
  await verify(createReadStream(file),model.archiveSize,model.archiveSha256);
  const raw=await expand(await readFile(file),model.bytes,await decoder());
  await verify([raw],model.bytes,model.sha256);
}
export async function prepare(){
  try{await check(path);return;}
  catch(e){if(e.code!=='ENOENT')throw e;}
  await mkdir('.cache',{recursive:true});
  const tmp=path+'.'+process.pid;
  try{
    execFileSync('curl',['--location','--fail','--silent','--show-error','--retry','2',
      '--max-time','300','--proto','=https','--proto-redir','=https','--max-filesize',String(model.archiveSize),
      '--output',tmp,url],{stdio:'inherit'});
    await check(tmp);
    await rename(tmp,path);
  }finally{await rm(tmp,{force:true});}
}
if(process.argv[1]===fileURLToPath(import.meta.url))await prepare();

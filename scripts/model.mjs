import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir,readFile,rename,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {decoder} from './decoder.mjs';
import {expand} from '../web/giga/archive.js';
import {fileURLToPath} from 'node:url';

import {bilingual,bilingualLanguages} from '../web/model-urls.js';
import {voiceModels} from '../web/voice-models.js';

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
  if(total!==size||hash.digest('hex')!==digest)throw Error('Model size or SHA-256 mismatch');
}
async function check(file){
  await verify(createReadStream(file),model.archiveSize,model.archiveSha256);
  const raw=await expand(await readFile(file),model.bytes,await decoder());
  await verify([raw],model.bytes,model.sha256);
}
async function cached(file,source,limit,validate){
  try{await validate(file);return;}
  catch(e){if(e.code!=='ENOENT')throw e;}
  await mkdir('.cache',{recursive:true});
  const tmp=file+'.'+process.pid;
  try{
    execFileSync('curl',['--location','--fail','--silent','--show-error','--retry','2',
      '--max-time','300','--proto','=https','--proto-redir','=https','--max-filesize',String(limit),
      '--output',tmp,source],{stdio:'inherit'});
    await validate(tmp);
    await rename(tmp,file);
  }finally{await rm(tmp,{force:true});}
}
export async function prepare(){
  await cached(path,url,model.archiveSize,check);
  for(const {asset,source,size,sha256} of voiceModels){
    await cached(resolve('.cache',asset),source,size,file=>verify(createReadStream(file),size,sha256));
  }
}
if(process.argv[1]===fileURLToPath(import.meta.url))await prepare();

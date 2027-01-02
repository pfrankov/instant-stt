import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir,readFile,rename,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createGunzip} from 'node:zlib';
import {fileURLToPath} from 'node:url';

import {bilingualLanguages} from '../web/model-urls.js';
import {voiceModels} from '../web/voice-models.js';

export async function speechCatalog({lite=false}={}){
  // Keep the multilingual catalogue complete. The accelerator is an
  // optional override, never a second entry in the language picker.
  const catalog=JSON.parse(await readFile('models/languages.json'));
  catalog.models=catalog.models.map(({gzipSize,gzipSha256,...item})=>({
    ...item,engine:'tinyasr',codec:'gzip',archiveSize:gzipSize,archiveSha256:gzipSha256
  }));
  const codes=catalog.models.flatMap(x=>x.languages);
  if(new Set(codes).size!==94 || codes.length!==94)throw Error('Invalid language routing');
  const shared=catalog.models.find(m=>['ru','uk'].every(code=>m.languages.includes(code)));
  const english=catalog.models.find(m=>m.languages.includes('en'));
  if(shared?.name!=='en-ru-uk.tzf'||english?.name!=='en.tzf'||shared.languages.includes('en'))throw Error('Invalid TinyASR speech packs');
  shared.asset='en-ru-uk-'+shared.archiveSha256.slice(0,16)+'.bin';
  english.asset='en-'+english.archiveSha256.slice(0,16)+'.bin';
  if(!lite){
    const model=JSON.parse(await readFile('models/gigaam.json','utf8'));
    catalog.giga={...model,engine:'gigaam',name:'GigaAM v4 INT4',languages:bilingualLanguages,
      asset:'gigaam-v4-'+model.archiveSha256.slice(0,16)+'.bin',size:model.bytes};
  }
  return catalog;
}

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
async function check(file,model){
  await verify(createReadStream(file),model.archiveSize,model.archiveSha256);
  if(model.codec==='gzip'){
    await verify(createReadStream(file).pipe(createGunzip()),model.size,model.sha256);
    return;
  }
  const {decoder}=await import('./decoder.mjs');
  const {expand}=await import('../web/giga/archive.js');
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
export async function prepare(catalog){
  const files=[];
  for(const model of [...catalog.models,catalog.giga]){
    if(!model?.asset)continue;
    const archive=model.archiveName??model.name+'.gz';
    const url=model.engine==='gigaam'
      ? 'https://github.com/pfrankov/instant-stt/releases/download/gigaam-v4-compact-1/'+archive
      : 'https://raw.githubusercontent.com/dkaraush/tinyasr/'+catalog.revision+'/models/'+archive;
    const path=resolve('.cache',archive);
    await cached(path,url,model.archiveSize,file=>check(file,model));
    files.push({path,asset:model.asset});
  }
  for(const {asset,source,size,sha256} of voiceModels){
    const path=resolve('.cache',asset);
    await cached(path,source,size,file=>verify(createReadStream(file),size,sha256));
    files.push({path,asset});
  }
  return files;
}
if(process.argv[1]===fileURLToPath(import.meta.url))await prepare(await speechCatalog({lite:process.argv.includes('--lite')}));

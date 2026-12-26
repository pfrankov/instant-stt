import {build} from 'esbuild';
import {execFileSync} from 'node:child_process';
import {cp,mkdir,copyFile,readFile,rm,writeFile} from 'node:fs/promises';
import {relative,resolve,sep} from 'node:path';
import {homedir} from 'node:os';
import {speechCatalog,prepare} from './model.mjs';

const lite=process.argv.includes('--lite');
const out=lite?'dist-lite':'dist';
const registry=resolve(process.env.CARGO_HOME??resolve(homedir(),'.cargo'),'registry','src');
const remap='target.wasm32-unknown-unknown.rustflags='+JSON.stringify(['--remap-path-prefix='+registry+'=crates']);
const options={bundle:true,minify:true,target:'es2022',format:'iife',loader:{'.wgsl':'text'},
  define:{'import.meta.url':'self.location.href'}};

// The workers import glue generated with exactly their own WASM features.
// A phone never downloads GigaAM code, shaders or the checkpoint unpacker.
async function runtime(giga){
  const pkg=giga?'target/pkg':'target/pkg-lite';
  const dir=giga?out+'/giga':out;
  await mkdir(dir,{recursive:true});
  execFileSync(process.execPath,['node_modules/wasm-pack/run.js','build','--target','web',
    '--release','--out-dir',pkg,'--out-name','runtime','--no-pack','--no-opt',
    '--','--locked','--config',remap,'--no-default-features','--features',giga?'gpu,giga':'gpu,tiny'],{stdio:'inherit'});
  const wasm=await WebAssembly.compile(await readFile(pkg+'/runtime_bg.wasm'));
  const exports=new Set(WebAssembly.Module.exports(wasm).map(entry=>entry.name));
  if(exports.has('gigaencoder_new')!==giga || exports.has('gigadecoder_new')!==giga ||
      exports.has('multilingual_load')===giga || !exports.has('speakerengine_load') || !exports.has('audiofile_open'))
    throw Error('Unexpected speech engine in '+pkg);
  for(const file of ['runtime.js','runtime_bg.wasm'])await copyFile(pkg+'/'+file,dir+'/'+file);
  const glue={name:'wasm',setup(b){
    b.onResolve({filter:/^\.{1,2}\/runtime\.js$/},()=>({path:resolve(pkg,'runtime.js')}));
  }};
  await build({...options,plugins:[glue],entryPoints:[giga?'web/giga/worker.js':'web/worker.js'],outdir:dir});
  if(giga){
    const {decoder}=await import('./decoder.mjs');
    await build({...options,entryPoints:['web/giga/unpack-worker.js'],outfile:dir+'/unpack.js',
      define:{RANS_MODULE:JSON.stringify((await decoder()).toString('base64'))}});
  }
}

const catalog=await speechCatalog({lite});
const models=await prepare(catalog);
await rm(out,{recursive:true,force:true});
await mkdir(out+'/models',{recursive:true});
for(const {path,asset} of models)await copyFile(path,out+'/models/'+asset);
await cp('ranking/tables',out+'/models',{recursive:true});
await cp('web',out,{recursive:true,filter:file=>!(/[/\\](giga|semantic-index\.js|worker-host\.js|worker\.js)$/.test(file))});
for(const name of ['LICENSE','NOTICE.md','models/recordings.tsv','models/PYANNOTE-LICENSE',
  'models/TITANET-LICENSE','models/TITANET-NOTICE',...(lite?[]:['models/GIGAAM-LICENSE'])])
  await copyFile(name,out+'/'+name);
await writeFile(out+'/catalog.js','const catalog='+JSON.stringify(catalog)+';\n'+
  'export const languages=Object.freeze(catalog.models.flatMap(m=>m.languages));\nexport default catalog;\n');
await runtime(false);
if(!lite)await runtime(true);
await build({...options,entryPoints:['web/search-worker.js','web/wer-worker.js'],outdir:out});

// Preload only the UI graph. Engines and weights stay lazy.
const {metafile}=await build({entryPoints:[out+'/app.js'],bundle:true,format:'esm',write:false,metafile:true});
const imports=Object.keys(metafile.inputs).map(p=>relative(out,p).split(sep).join('/'))
  .filter(p=>p!=='app.js' && p!=='analytics.js').map(p=>'<link rel="modulepreload" href="./'+p+'">').join('\n  ');
const html=await readFile('web/index.html','utf8');
await writeFile(out+'/index.html',html.replace('<script type="module"',imports+'\n  <script type="module"'));
console.log('Built instant-stt in '+out+'/');

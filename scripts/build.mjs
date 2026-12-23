import {build} from 'esbuild';
import {decoder} from './decoder.mjs';
import {execFileSync} from 'node:child_process';
import {cp,mkdir,copyFile,readFile,rm,writeFile} from 'node:fs/promises';
import {relative,resolve,sep} from 'node:path';
import {homedir} from 'node:os';
import {speechCatalog,name,path,prepare} from './model.mjs';
import {voiceModels} from '../web/voice-models.js';

const registry=resolve(process.env.CARGO_HOME??resolve(homedir(),'.cargo'),'registry','src');
const remap='target.wasm32-unknown-unknown.rustflags='+JSON.stringify(['--remap-path-prefix='+registry+'=crates']);
execFileSync(process.execPath,['node_modules/wasm-pack/run.js','build','--target','web',
  '--release','--out-dir','target/pkg','--out-name','runtime','--no-pack','--no-opt',
  '--locked','--config',remap],{stdio:'inherit'});

await prepare();
await rm('dist',{recursive:true,force:true});
await mkdir('dist/models',{recursive:true});
await copyFile(path,'dist/models/'+name);
for(const {asset} of voiceModels)await copyFile('.cache/'+asset,'dist/models/'+asset);
await cp('ranking/tables','dist/models',{recursive:true});
await copyFile('models/recordings.tsv','dist/models/recordings.tsv');
await cp('web','dist',{recursive:true,filter:file=>!(/[/\\]giga$|[/\\]semantic-index\.js$/.test(file))});
for(const asset of ['runtime.js','runtime_bg.wasm'])
  await copyFile('target/pkg/'+asset,'dist/'+asset);
for(const asset of ['LICENSE','NOTICE.md','models/GIGAAM-LICENSE','models/PYANNOTE-LICENSE','models/TITANET-LICENSE','models/TITANET-NOTICE'])
  await copyFile(asset,'dist/'+asset);

const catalog=await speechCatalog();
await writeFile('dist/catalog.js','export default '+JSON.stringify(catalog)+';\n');
const options={bundle:true,minify:true,target:'es2022',format:'iife',loader:{'.wgsl':'text'},
  define:{'import.meta.url':'self.location.href'}};
const unpack=await build({
  ...options,write:false,entryPoints:['web/giga/unpack-worker.js'],
  define:{RANS_MODULE:JSON.stringify((await decoder()).toString('base64'))}
});
await writeFile('dist/giga-decompress.js','export default '+JSON.stringify(unpack.outputFiles[0].text)+';\n');
const generated={
  name:'runtime',
  setup(b){
    b.onResolve({filter:/^\.\/giga-decompress\.js$/},()=>({path:resolve('dist/giga-decompress.js')}));
    b.onResolve({filter:/^\.{1,2}\/runtime\.js$/},()=>({path:resolve('dist/runtime.js')}));
    b.onResolve({filter:/^\.\/catalog\.js$/},()=>({path:resolve('dist/catalog.js')}));
  }
};
await build({...options,plugins:[generated],entryPoints:['web/worker.js','web/search-worker.js','web/wer-worker.js'],outdir:'dist'});
// Workers and all weights remain lazy, even on a fresh profile.
const {metafile}=await build({entryPoints:['dist/app.js'],bundle:true,format:'esm',write:false,metafile:true});
const imports=Object.keys(metafile.inputs).map(p=>relative('dist',p).split(sep).join('/'))
  .filter(p=>p!=='app.js'&&p!=='giga-decompress.js').map(p=>'<link rel="modulepreload" href="./'+p+'">').join('\n  ');
const html=await readFile('web/index.html','utf8');
await writeFile('dist/index.html',html.replace('<script type="module"',imports+'\n  <script type="module"'));
console.log('Built instant-stt in dist/');

import {execFileSync} from 'node:child_process';
import {mkdir,readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

let moduleBytes;
export function decoder() {
  return moduleBytes ??= buildDecoder();
}

async function buildDecoder(){
  const target=new URL('../target/',import.meta.url);
  await mkdir(target,{recursive:true});
  const wasm=fileURLToPath(new URL('unpack.wasm',target));
  // Panic locations in a release WASM module can retain the source name.
  const cwd=new URL('./',import.meta.url);
  execFileSync('rustc',['--edition','2024','--crate-type','cdylib',
    '-C','opt-level=3','-C','panic=abort','-C','strip=symbols',
    '--target','wasm32-unknown-unknown','unpack.rs','-o',wasm],{cwd,stdio:'inherit'});
  return readFile(wasm);
}

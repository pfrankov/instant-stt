import test from 'node:test';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {deflateSync} from 'node:zlib';
import {decoder} from '../scripts/decoder.mjs';
import {expand} from '../web/giga/archive.js';

const rawSize=65546;
function fixture(bits=4){
  const title=Buffer.from(JSON.stringify({
    tensors:{sample:[[1,32/bits],bits,32/bits,0,65536,4,0]}
  }));
  const hdr=Buffer.alloc(65536);
  hdr.write('GIGA4Q01');
  hdr.writeUInt32LE(title.length,8);
  title.copy(hdr,12);
  const tail=Buffer.from([0,255,1,127,2,63]);
  const packed=deflateSync(Buffer.concat([hdr,Buffer.from([0,1,2,255,127,63])]));
  const prefix=Buffer.alloc(24+packed.length);
  prefix.write('IVTLAN15');
  prefix.writeUInt32LE(rawSize,8);
  prefix.writeUInt32LE(packed.length,12);
  prefix.writeUInt32LE(1,16);
  packed.copy(prefix,20);
  prefix.writeUInt32LE(528,prefix.length-4);
  const block=Buffer.alloc(528);
  // A singleton distribution never emits renormalization bytes.
  block.writeUInt16LE(32768,2*0x89);
  for(let i=0;i<4;i++)block.writeUInt32LE(1<<23,512+i*4);
  return {archive:Buffer.concat([prefix,block]),raw:Buffer.concat([hdr,Buffer.alloc(4,0x89),tail])};
}
test('both nibble order and complete bytes survive the browser decoder',async()=>{
  const wasm=await decoder();
  for(const bits of [4,8]){
    const {archive,raw}=fixture(bits);
    assert.deepEqual(Buffer.from(await expand(archive,rawSize,wasm)),raw);
  }
});
test('reject malformed panel counts, frequency tables, states and lengths',async()=>{
  const wasm=await decoder();
  const {archive}=fixture();
  for(const bytes of [archive.subarray(0,19),archive.subarray(0,-1),Buffer.concat([archive,Buffer.from([1])])]){
    await assert.rejects(expand(bytes,rawSize,wasm));
  }
  for(const at of [0,8,12,16,archive.length-532,archive.length-528,archive.length-1]){
    const input=Buffer.from(archive);
    input[at]^=1;
    await assert.rejects(expand(input,rawSize,wasm));
  }
  await assert.rejects(expand(archive,rawSize+4,wasm));
});

test('the decoder does not embed the local checkout path',async()=>{
  const root=fileURLToPath(new URL('../',import.meta.url));
  assert.equal((await decoder()).includes(root),false);
});

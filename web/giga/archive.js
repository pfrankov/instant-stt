// G4 byte panels have separate rANS tables. The remaining bytes are held in
// one DEFLATE stream, split into byte lanes after the G4 header.
const maximumHeader=8*1024*1024;
const scratchSize=4*1024*1024;
const base=2*1024*1024;

async function metadata(input) {
  const stream=new Response(input).body.pipeThrough(new DecompressionStream('deflate'));
  const parts=[];
  let size=0;
  for await(const data of stream){
    size+=data.byteLength;
    if(size>maximumHeader)throw Error('Oversized G4 metadata');
    parts.push(data);
  }
  if(size<65536)throw Error('Truncated G4 metadata');
  const body=new Uint8Array(size);
  let offset=0;
  for(const data of parts){body.set(data,offset);offset+=data.byteLength;}
  // Put each low byte back next to its high byte. This is lossless and
  // keeps the frequency tables, scales and biases out of the rANS hot loop.
  if(size%2)throw Error('Misaligned G4 parameters');
  const lanes=body.slice(65536);
  const half=lanes.length/2;
  for(let i=0;i<half;i++){
    body[65536+i*2]=lanes[i];
    body[65537+i*2]=lanes[i+half];
  }
  return body;
}

export async function expand(archive,expected,binary){
  const reader=new TextDecoder('utf-8',{fatal:true});
  if(!Number.isSafeInteger(expected)||expected<65536||expected>134217728||
      archive.byteLength<20||reader.decode(archive.subarray(0,8))!=='IVTLAN15')
    throw Error('Invalid speech archive');
  const data=new DataView(archive.buffer,archive.byteOffset,archive.byteLength);
  const read=at=>data.getUint32(at,true);
  const n=read(12);
  if(read(8)!==expected||n<1||n>maximumHeader||n>archive.byteLength-20)
    throw Error('Invalid speech size');
  const aux=await metadata(archive.subarray(20,20+n));
  const length=new DataView(aux.buffer).getUint32(8,true);
  if(length>65524||reader.decode(aux.subarray(0,8))!=='GIGA4Q01')throw Error('Invalid G4 header');
  const meta=JSON.parse(reader.decode(aux.subarray(12,12+length)));
  const panels=Object.values(meta.tensors).filter(t=>t[1]===4||t[1]===8).sort((a,b)=>a[4]-b[4]);
  if(!panels.length||panels.length!==read(16))throw Error('Invalid G4 panel count');

  const {instance}=await WebAssembly.instantiate(binary);
  const {memory,decode}=instance.exports;
  const input=base+Math.ceil(expected/64)*64;
  memory.grow(Math.ceil((input+scratchSize-memory.buffer.byteLength)/65536));
  const out=new Uint8Array(memory.buffer,base,expected);
  const scratch=new Uint8Array(memory.buffer,input,scratchSize);
  let pos=20+n,write=0,raw=0;
  for(const [,,,,start,size]of panels) {
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(size)||start<write||
       start<65536||size<=0||size>scratchSize||start+size>expected||pos+4>archive.length)
      throw Error('Invalid G4 layout');
    const stop=raw+start-write;
    if(stop>aux.length)throw Error('Missing G4 metadata');
    out.set(aux.subarray(raw,stop),write);
    raw=stop;
    const packed=read(pos);
    pos+=4;
    if(!packed||packed>scratch.length||packed>archive.length-pos)throw Error('Truncated G4 panel');
    scratch.set(archive.subarray(pos,pos+packed));
    if(decode(input,packed,base+start,size,8)!==0)throw Error('Invalid rANS stream');
    pos+=packed;
    write=start+size;
  }
  if(write+aux.length-raw!==expected||pos!==archive.length)throw Error('Invalid G4 trailer');
  out.set(aux.subarray(raw),write);
  // Only the final output is transferred to the caller. Scratch dies with the worker.
  return out.slice();
}

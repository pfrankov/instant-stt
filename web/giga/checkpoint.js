// Raw G4 tensors are little-endian [out, in]. Each group has one half
// scale and an optional offset. The least significant nibble comes first.
const HEADER=65536;
export async function sha256(data) {
  const digest=await crypto.subtle.digest('SHA-256',data);
  return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}

export async function readPack(data,info) {
  if (data.byteLength!==info.bytes || await sha256(data)!==info.sha256) throw Error('GigaAM checkpoint size or SHA-256 mismatch');
  const decode=new TextDecoder('utf-8',{fatal:true});
  const n=new DataView(data).getUint32(8,true);
  if (decode.decode(new Uint8Array(data,0,8))!=='GIGA4Q01' || n>HEADER-12) throw Error('Invalid GigaAM checkpoint');
  const {model,tensors,pieces,revision,profile}=JSON.parse(decode.decode(new Uint8Array(data,12,n)));
  if (model!=='ai-sage/GigaAM-v4' || revision!==info.revision || pieces.length!==1024 || !pieces.every(s=>typeof s==='string'))
    throw Error('Unsupported GigaAM model or tokenizer');
  for (const [key,[shape,bits,group,affine,offset,nb,np]] of Object.entries(tensors)) {
    const count=shape.reduce((a,b)=>a*b,1);
    if (!(count>0 && count<=4194304) || ![4,8,16,32].includes(bits) || nb*8!==bits*count ||
        ![0,1].includes(affine) || offset<HEADER || offset%16 || offset+nb+np>data.byteLength ||
        bits<=8 && (![32,64,128,256,384,512,768,1024,3072,4096].includes(group) || shape.at(-1)%group) ||
        np!==(bits<=8 ? (1+affine)*2*count/group : 0)) throw Error('Bad tensor '+key);
  }
  function tensor(name){
    const [shape,bits,group,affine,offset,nb,np]=tensors[name];
    if (bits===32)return new Float32Array(data,offset,nb>>2);
    if (bits===16)return new Float32Array(new Float16Array(data,offset,nb>>1));
    const src=new Uint8Array(data,offset,nb);
    const params=new Float16Array(data,offset+nb,np>>1);
    const dest=new Float32Array(shape[0]*shape[1]);
    for(let i=0;i<dest.length;i+=group){
      const j=i/group*(affine+1);
      const s=params[j],b=affine?params[j+1]:-(1<<(bits-1))*s;
      for(let k=i;k<i+group;k++){
        const q=bits===4?(src[k>>1]>>(4*(k&1)))&15:src[k];
        dest[k]=q*s+b;
      }
    }
    return dest;
  }
  return {data,tensors,pieces,profile,tensor};
}

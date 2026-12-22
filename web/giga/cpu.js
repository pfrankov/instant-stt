import {GigaDecoder,GigaEncoder} from '../runtime.js';

export function createEncoder(pack){
  const encoder=new GigaEncoder(pack.tensor('window'),pack.tensor('mel'));
  try{
    for(const [name,[shape,bits,group,affine,offset,size,params]] of Object.entries(pack.tensors)){
      if(name==='window'||name==='mel'||name.startsWith('d.')&&!name.startsWith('d.enc'))continue;
      const rows=shape[0],width=shape.slice(1).reduce((a,b)=>a*b,1);
      if(bits===4){
        if(affine || rows%16 || width%group || group%8 || params*group!==size*4)
          throw Error('Unsupported 4-bit block format');
        const scales=new Float32Array(new Float16Array(pack.data,offset+size,params/2));
        encoder.packed(name,rows,width,group,new Uint8Array(pack.data,offset,size),scales);
      }else if(name==='f.c2'||name==='f.c3'||shape.length===2&&width%16===0&&rows%16===0){
        encoder.dense(name,rows,width,pack.tensor(name));
      }else{
        encoder.constant(name,pack.tensor(name));
      }
    }
    return encoder;
  }catch(e){encoder.free();throw e;}
}

export function createDecoder(pack){
  const layers=['emb','ih','hh','gates','pred','pred.b','out','out.b'].map(key=>pack.tensor('d.'+key));
  const params=new Float32Array(layers.reduce((sum,row)=>sum+row.length,0));
  let at=0;
  for(const layer of layers){params.set(layer,at);at+=layer.length;}
  return new GigaDecoder(params);
}

export function unpackLabels(output,first){
  const tokens=[];
  for(let i=0;i<output.length;i+=2){
    const label=output[i],other=output[i+1];
    tokens.push({id:label&1023,frame:first+(label>>>10),rival:other&1023,margin:other>>>10});
  }
  return tokens;
}

export function unpackPaths(output){
  const scores=new Float32Array(output.buffer,output.byteOffset,output.length);
  const paths=[];
  for(let i=0;i<output.length;){
    const n=output[i++],gap=scores[i++];
    if(n%2||n>output.length-i)throw Error('Truncated speech candidate');
    paths.push({tokens:unpackLabels(output.subarray(i,i+n),0),gap});
    i+=n;
  }
  return paths;
}

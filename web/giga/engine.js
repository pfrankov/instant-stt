// Shared device for file windows, microphone previews and word review.
import {readPack} from './checkpoint.js';
import {GigaGPU} from './gpu.js';
import {GpuPredictor} from './rnnt.js';
import {singleWindow,hasSignal} from './windows.js';
import {createEncoder,createDecoder,unpackLabels,unpackPaths} from './cpu.js';
import {lexicon} from './lexicon.js';
import ops from './ops.wgsl';
import mm from './mm.wgsl';
import repack from './repack.wgsl';
import rnnt from './rnnt.wgsl';
import meta from '../../models/gigaam.json';

export class Giga {
  static async open(bytes,backend){
    const pack=await readPack(bytes.buffer,meta);
    const engine=new Giga();
    engine.automatic=backend==='auto';
    engine.pieces=pack.pieces;
    engine.pack=pack;
    if(backend!=='cpu'){
      try{
        engine.gpu=await GigaGPU.create(pack,{ops,mm,repack});
        engine.predictor=new GpuPredictor(engine.gpu);
        await engine.predictor.init(pack,rnnt,engine.gpu.shape.windows);
        engine.backend='WebGPU';
        return engine;
      }catch(error){
        if(backend!=='auto'){engine.gpu?.close();throw error;}
        engine.fallback=error.message;
      }
    }
    return engine.cpu();
  }

  async cpu(){
    this.gpu?.close();
    this.gpu=this.predictor=null;
    this.encoder=createEncoder(this.pack);
    this.decoder();
    this.pack=null;
    this.backend='CPU';
    this.restart=true;
    return this;
  }

  decoder(){
    if(!this.head){
      this.head=createDecoder(this.pack);
      if(this.hints)this.head.configure(this.hints);
    }
    return this.head;
  }

  configure(terms,language){
    if(this.terms===terms && this.hints)return;
    this.terms=terms;
    this.hints=lexicon(terms,this.pieces,language);
    this.predictor?.configure(this.hints);
    this.head?.configure(this.hints);
  }

  async project(rows) {
    if(this.encoder)return rows.map(p=>this.encoder.project(p.pcm).subarray(320*p.left,320*p.right));
    const output=await this.gpu.encode(rows);
    try{
      return rows.map((r,i)=>new Float32Array(output.values.subarray(
        320*(i*output.time+r.left),320*(i*output.time+r.right))));
    }finally{output.free();}
  }

  async paths(pcm){
    this.decoder();
    const [features]=await this.project([singleWindow(pcm)]);
    const tokens=unpackLabels(this.head.decode(features,true,5,true),0);
    return [{tokens,gap:0},...unpackPaths(this.head.take_paths())];
  }

  async recognize(rows,time,beam=1,mode=0) {
    try{
      if(beam===1&&this.gpu)return await this.greedy(rows,time,mode);
      this.decoder();
      // An expanded beam needs the joint scores for several histories.
      // Project the following pair on WebGPU during the current SIMD search.
      // Keep one projection in flight and never charge audio read time.
      const startBatch=performance.now();
      const results=[];
      let pending=this.project(rows.slice(0,2));
      for(let j=0;j<rows.length;j+=2){
        const inputs=await pending;
        if(j+2<rows.length){
          pending=this.project(rows.slice(j+2,j+4));
          pending.catch(()=>{});
        }
        for(const [i,values] of inputs.entries()){
          const start=rows[i+j].start;
          const decoded=mode===3?this.head.draft(values):this.head.decode(values,this.restart||!start,beam,false);
          if(mode!==3)this.restart=false;
          results.push(unpackLabels(decoded,start));
        }
      }
      time.add(startBatch,performance.now());
      return results;
    }catch(error){
      if(!this.automatic || !this.gpu)throw error;
      this.fallback=error.message;
      await this.cpu();
      return this.recognize(rows,time,beam,mode);
    }
  }

  // Submit batches while the codec runs in the audio worker. Only the actual
  // overlapping compute intervals count towards the displayed speed.
  async greedy(rows,time,mode) {
    const gpu=this.gpu;
    const queue=gpu.device.queue;
    const fences=[];
    for(let j=0;j<rows.length;j+=gpu.batch){
      if(fences.length===4)await fences.shift();
      const at=performance.now();
      await gpu.encode(rows.slice(j,j+gpu.batch),this.predictor,j);
      const completed=queue.onSubmittedWorkDone();
      completed.then(()=>time.add(at,performance.now()),()=>{});
      fences.push(completed);
    }
    const t=performance.now();
    const result=await this.predictor.run(rows,mode,1024,4);
    await Promise.all(fences);
    time.add(t,performance.now());
    return result;
  }

  async single(pcm,time){
    if(pcm.length<320 || !hasSignal(pcm))return [];
    const result=await this.recognize([singleWindow(pcm)],time,1,3);
    return result[0];
  }
}

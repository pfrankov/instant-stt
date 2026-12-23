function matrix(w,cols,inputs,gates=false){
  const v=new Float32Array(cols*inputs);
  for(let i=0;i<inputs;i++)for(let j=0;j<cols;j++){
    const o=gates? (j%4)*320+(j>>2):j;
    v[i*cols+j]=w[o*inputs+i];
  }
  return v;
}
function upload(device,items){
  const n=items.reduce((s,v)=>s+v.length,0);
  const buf=device.createBuffer({size:n*4,mappedAtCreation:true,usage:GPUBufferUsage.STORAGE});
  const a=new Float32Array(buf.getMappedRange());
  let at=0;
  for(const item of items){a.set(item,at);at+=item.length;}
  buf.unmap();
  return buf;
}
// Each frame emits at most ten labels, each span has one length field.
// Offsets use the cropped frame counts, independent of the span size.
const perWindow=640*20+1;
const maxContext=1600;
export class GpuPredictor {
  constructor(gpu){
    this.gpu=gpu;
    this.device=gpu.device;
  }
  async init(pack,code,capacity){
    const d=this.device,u=GPUBufferUsage;
    if(!Number.isInteger(capacity)||capacity<1||capacity>128)throw Error('Invalid predictor group size');
    this.capacity=capacity;
    const pre=this.gpu.half?'enable f16;\nalias V=vec4h;\n':'alias V=vec4f;\n';
    const module=d.createShaderModule({code:pre+'const LANES='+this.gpu.shape.lanes+'u;\n'+code,label:'GigaAM RNN-T'});
    const errors=(await module.getCompilationInfo()).messages.filter(x=>x.type==='error');
    if(errors.length)throw Error(errors.map(e=>e.lineNum+':'+e.linePos+' '+e.message).join('\n'));
    d.pushErrorScope('validation');
    const [embed,predict]=await Promise.all(['embed','predict'].map(entryPoint=>
      d.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint}})));
    const x=pack.tensor;
    const gateBias=x('d.gates');
    const inputs=upload(d,[x('d.emb'),matrix(x('d.ih'),1280,320,true),
      Float32Array.from({length:1280},(_,j)=>gateBias[(j%4)*320+(j>>2)])]);
    const out=x('d.out'),bias=x('d.out.b');
    this.weights=upload(d,[
      matrix(x('d.hh'),1280,320,true),matrix(x('d.pred'),320,320),x('d.pred.b'),
      matrix(out,1024,320),bias.subarray(0,1024),out.subarray(1024*320),
      new Float32Array([bias[1024],0,0,0])
    ]);
    const make=(n,usage=u.STORAGE)=>d.createBuffer({size:n,usage});
    this.embedded=make(1025*1280*4);
    const frame=320*this.gpu.scalar;
    this.encoded=make((capacity*640+maxContext)*frame,u.STORAGE|u.COPY_DST|u.COPY_SRC);
    this.tail=make(maxContext*frame,u.COPY_DST|u.COPY_SRC);
    this.history=make(3*320*4+16);
    this.ranges=make(capacity*16,u.STORAGE|u.COPY_DST);
    this.emitted=make(capacity*perWindow*4,u.STORAGE|u.COPY_SRC);
    this.read=make(capacity*perWindow*4,u.MAP_READ|u.COPY_DST);
    const bind=(pipe,list,first=0)=>d.createBindGroup({
      layout:pipe.getBindGroupLayout(0),
      entries:list.map((buffer,i)=>({binding:first+i,resource:{buffer}}))
    });
    const cmd=d.createCommandEncoder();
    const pass=cmd.beginComputePass();
    pass.setPipeline(embed);
    pass.setBindGroup(0,bind(embed,[this.embedded,inputs],5));
    pass.dispatchWorkgroups(5,1025);
    pass.end();
    this.pipe=predict;
    this.inputs=[this.weights,this.encoded,this.history,this.ranges,this.emitted,this.embedded];
    this.configure(new Uint32Array(2));
    d.queue.submit([cmd.finish()]);
    await d.queue.onSubmittedWorkDone();
    inputs.destroy();
    const error=await d.popErrorScope();
    if(error||this.gpu.failure)throw error||this.gpu.failure;
    this.bytes=this.weights.size+this.embedded.size+this.encoded.size+this.tail.size+this.history.size+this.ranges.size+this.emitted.size+this.read.size;
  }

  configure(hints){
    const d=this.device;
    this.hints?.destroy();
    this.hints=d.createBuffer({size:hints.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
    d.queue.writeBuffer(this.hints,0,hints);
    this.bind=d.createBindGroup({layout:this.pipe.getBindGroupLayout(0),entries:[
      ...this.inputs.map((buffer,binding)=>({binding,resource:{buffer}})),
      {binding:7,resource:{buffer:this.hints}}
    ]});
  }

  store(command,arena,rows,time,offset){
    if(offset+rows.length>this.capacity)throw Error('Decoder queue overflow');
    const row=320*this.gpu.scalar;
    if(!offset){
      this.cursor=Math.min(rows[0].start,maxContext);
      if(this.cursor)command.copyBufferToBuffer(this.tail,0,this.encoded,0,this.cursor*row);
    }
    for(let i=0;i<rows.length;i++){
      // Store only the centre of each acoustic window. The next RNN-T
      // lane then sees real preceding outputs including their context.
      const p=rows[i],n=p.right-p.left;
      command.copyBufferToBuffer(arena,(i*time+p.left)*row,this.encoded,this.cursor*row,n*row);
      this.cursor+=n;
    }
  }

  async run(rows,mode,prefix,span=1) {
    if(rows.length>this.capacity || (mode && rows.length!==1))throw Error('Invalid decoder state span');
    const n=Math.ceil(rows.length/span);
    const meta=new Uint32Array(n*4);
    const origin=rows[0].start-Math.min(maxContext,rows[0].start);
    for(let i=0;i<n;i++){
      const p=rows[i*span],last=rows[Math.min(rows.length,(i+1)*span)-1];
      const lo=p.start-origin;
      meta.set([mode===1?lo:Math.max(0,lo-prefix),last.end-origin,lo,mode===3?0:mode],i*4);
    }
    const d=this.device;
    d.queue.writeBuffer(this.ranges,0,meta);
    const command=d.createCommandEncoder();
    const pass=command.beginComputePass();
    pass.setPipeline(this.pipe);
    pass.setBindGroup(0,this.bind);
    pass.dispatchWorkgroups(n);
    pass.end();
    const unit=320*this.gpu.scalar;
    const tail=Math.min(maxContext,this.cursor);
    if(mode!==3)command.copyBufferToBuffer(this.encoded,(this.cursor-tail)*unit,this.tail,0,tail*unit);
    const size=(n+20*(rows.at(-1).end-rows[0].start))*4;
    command.copyBufferToBuffer(this.emitted,0,this.read,0,size);
    d.queue.submit([command.finish()]);
    await this.read.mapAsync(GPUMapMode.READ,0,size);
    try {
      if(this.gpu.failure)throw this.gpu.failure;
      const output=new Uint32Array(this.read.getMappedRange(0,size));
      const all=rows.map(()=>[]);
      for(let i=0;i<n;i++){
        const base=i+20*(meta[4*i+2]-meta[2]);
        const count=output[base];
        if(count>10*(meta[4*i+1]-meta[4*i+2]))throw Error('Invalid RNN-T result length');
        let part=i*span;
        for(let k=0;k<count;k++){
          const word=output[base+1+k*2],other=output[base+2+k*2];
          const frame=rows[i*span].start+(word>>>10);
          while(part<rows.length && frame>=rows[part].end)part++;
          if(part>=Math.min(rows.length,(i+1)*span))throw Error('Invalid RNN-T frame');
          all[part].push({id:word&1023,frame,rival:other&1023,margin:other>>>10});
        }
      }
      return all;
    }finally{this.read.unmap();}
  }
}

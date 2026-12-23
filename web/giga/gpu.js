// GigaAM v4 full-context WebGPU execution. The graph splits the model
// and scratch buffers, so an input never needs an hour of feature maps.
const blocks=(n,k)=>Math.ceil(n/k);
const rounded=(n,k)=>blocks(n,k)*k;
// Peak scratch is the output of conv1 followed by the 62 patches it feeds.
// Transformer activations use at most 12 pages of 1024 scalars per step.
const scratchWidth=4*1024+2*31*144;
const prepareNames=['mel','conv1','patches','frontDepth','stage','maskRows','rms','rotary','attend','mean','convolution','linear','linear4'];

async function compile(device,label,code) {
  const module=device.createShaderModule({label,code});
  const messages=(await module.getCompilationInfo()).messages.filter(m=>m.type==='error');
  if (messages.length)throw Error(label+': '+messages.map(m=>m.lineNum+':'+m.linePos+' '+m.message).join('\n'));
  return module;
}

function createLayout(device,types){
  return device.createBindGroupLayout({entries:types.map((type,binding)=>({
    binding,visibility:GPUShaderStage.COMPUTE,
    buffer:type==='uniform'?{type,hasDynamicOffset:true}:{type}
  }))});
}
function bind(device,layout,resources) {
  return device.createBindGroup({layout,entries:resources.map((resource,binding)=>({
    binding,resource:resource.buffer?resource:{buffer:resource}
  }))});
}
function allocate(device,size,usage,label) {
  size=rounded(size,16);
  if(size>device.limits.maxBufferSize||((usage&GPUBufferUsage.STORAGE)&&size>device.limits.maxStorageBufferBindingSize))
    throw Error('WebGPU buffer too large: '+label+' '+size);
  return device.createBuffer({size,usage,label});
}
function upload(device,buffer,bytes,offset=0) {
  const view=new Uint8Array(bytes.buffer??bytes,bytes.byteOffset??0,bytes.byteLength);
  const chunk=8*1024*1024;
  const full=bytes.byteLength-(bytes.byteLength%4);
  for(let i=0;i<full;i+=chunk)device.queue.writeBuffer(buffer,offset+i,view.buffer,view.byteOffset+i,Math.min(chunk,full-i));
  if(full!==view.byteLength){
    const tail=new Uint8Array(4);
    tail.set(view.subarray(full));
    device.queue.writeBuffer(buffer,offset+full,tail);
  }
}
async function pipelines(device,module,layout,names) {
  const pipelineLayout=device.createPipelineLayout({bindGroupLayouts:[layout]});
  const entries=await Promise.all(names.map(async name=>{
    const compute=name==='linear4'
      ? {module,entryPoint:'linear',constants:{PACKED:1}}
      : {module,entryPoint:name};
    return [name,await device.createComputePipelineAsync({label:name,layout:pipelineLayout,compute})];
  }));
  return Object.fromEntries(entries);
}

// The larger FP16 tile uses 16 KiB of shared memory. The extra predictor
// lanes let one workgroup update all 320 recurrent channels together.
export function executionShape(adapter, half) {
  const {limits} = adapter;
  const wide = half && adapter.info?.vendor === 'apple' &&
    limits.maxComputeWorkgroupStorageSize >= 16384 &&
    limits.maxComputeWorkgroupSizeX >= 320 && limits.maxComputeInvocationsPerWorkgroup >= 320;
  return wide
    ? {batch:4, tile:64, lanes:320, windows:64, lookahead:true}
    : {batch:2, tile:32, lanes:256, windows:32, lookahead:false};
}

export class GigaGPU {
  static async create(pack,shaders,{batch,packed=true,fp32=false}={}) {
    if(!navigator.gpu)throw Error('WebGPU requires a supported browser and a secure origin');
    const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
    if(!adapter||adapter.info?.isFallbackAdapter)throw Error('No hardware WebGPU adapter');
    const half=!fp32&&adapter.features.has('shader-f16');
    const shape=executionShape(adapter,half);
    batch??=shape.batch;
    if(!Number.isInteger(batch)||batch<1||batch>16)throw Error('Expected a batch size from 1 to 16');
    const size=Math.max(rounded(pack.data.byteLength,16),batch*640*scratchWidth*(half?2:4));
    if(size>adapter.limits.maxStorageBufferBindingSize||size>adapter.limits.maxBufferSize)
      throw Error('This adapter cannot hold the requested batch and checkpoint');
    const device=await adapter.requestDevice({requiredFeatures:half?['shader-f16']:[],
      requiredLimits:{maxBufferSize:Math.max(size,268435456),maxStorageBufferBindingSize:Math.max(size,134217728),
        maxComputeWorkgroupSizeX:shape.lanes,maxComputeInvocationsPerWorkgroup:shape.lanes}});
    let model;
    try{
      model=new GigaGPU(device,batch,packed,half,shape);
      model.adapter=adapter.info.vendor+' '+adapter.info.architecture;
      await model.init(pack,shaders);
      return model;
    }catch(e){device.destroy();throw e;}
  }

  constructor(device,batch,packed,half,shape) {
    this.device=device;
    this.shape=shape;
    this.batch=batch;
    this.packed=packed;
    this.half=half;
    this.scalar=half?2:4;
    this.ArrayType=half?Float16Array:Float32Array;
    this.weights=new Map();
    this.plans=new Map();
    this.failure=null;
    this.matrixBytes=0;
    device.onuncapturederror=e=>{this.failure=e.error;};
    device.lost.then(info=>{this.failure=Error('Lost WebGPU device: '+info.message);});
  }

  async init(pack,shaders) {
    const d=this.device,u=GPUBufferUsage;
    d.pushErrorScope('validation');
    const preamble=this.half?'enable f16;\nalias V=vec4h;\n':'alias V=vec4f;\n';
    this.layout=createLayout(d,['storage','read-only-storage','read-only-storage','read-only-storage','uniform','read-only-storage','read-only-storage']);
    const graph=compile(d,'GigaAM',preamble+'const TILE_K='+this.shape.tile+'u;\n'+shaders.ops+'\n'+shaders.mm).then(module=>
      pipelines(d,module,this.layout,prepareNames));
    this.table={};
    const constants=new Float32Array(524288);
    let used=4096; // a neutral bias for the tied stage projections
    const constant=(name,data)=>{
      this.table[name]=used;
      constants.set(data,used);
      used+=rounded(data.length,4);
    };
    const rope=new Float32Array(640*32);
    for(let t=0;t<640;t++)for(let i=0;i<16;i++){
      const phase=t*(10000**(-i/16));
      rope[t*32+2*i]=Math.cos(phase);
      rope[t*32+2*i+1]=Math.sin(phase);
    }
    constant('rope',rope);
    const tw=new Float32Array(320*4);
    for(let i=0;i<320;i++){
      tw[i*4]=Math.cos(-2*Math.PI*i/320);
      tw[i*4+1]=Math.sin(-2*Math.PI*i/320);
    }
    const fb=pack.tensor('mel');
    const ranges=new Float32Array(128);
    for(let m=0;m<64;m++){
      let i=0,j=161;
      while(i<j && !fb[m*161+i])i++;
      while(j>i && !fb[m*161+j-1])j--;
      ranges[2*m]=i;ranges[2*m+1]=j;
    }
    constant('window',pack.tensor('window'));
    constant('twiddles',tw);
    constant('bands',ranges);
    constant('mel',fb);
    const jobs=[];
    for(const [name,[shape,bits,group,affine,start,nb]]of Object.entries(pack.tensors)) {
      if(name==='window'||name==='mel'||name.startsWith('d.')&&!name.startsWith('d.enc'))continue;
      if(name==='f.c2'||name==='f.c3'||(shape.length===2 && shape[1]%16===0 && shape[0]%4===0)){
        const n=shape[0], k=shape.slice(1).reduce((a,b)=>a*b,1);
        jobs.push({name,n,k,bits,group,affine,start,nb,reverse:false});
        if(name.endsWith('.proj'))jobs.push({name:name+'.T',n,k,bits,group,affine,start,nb,reverse:true});
      }else{
        const plain=pack.tensor(name);
        if(name==='f.c1'||name.endsWith('.dw')){
          const n=shape[0],taps=plain.length/n;
          constant(name,Float32Array.from({length:plain.length},(_,i)=>plain[(i%n)*taps+Math.floor(i/n)]));
        }else constant(name,plain);
      }
    }
    this.params=allocate(d,used*4,u.STORAGE|u.COPY_DST,'constants');
    upload(d,this.params,constants.subarray(0,used));
    const raw=allocate(d,pack.data.byteLength,u.STORAGE|u.COPY_DST,'compressed checkpoint');
    const prepLayout=createLayout(d,['read-only-storage','storage','uniform']);
    const ready=compile(d,'repack','const HALF='+this.half+';\n'+shaders.repack).then(
      m=>pipelines(d,m,prepLayout,['dense','packed']));
    upload(d,raw,pack.data);
    const [pipes,prep]=await Promise.all([graph,ready]);
    this.pipes=pipes;
    const codes=new Uint32Array(jobs.length*64);
    const control=allocate(d,codes.byteLength,u.UNIFORM|u.COPY_DST,'layout params');
    const encoder=d.createCommandEncoder();
    const pass=encoder.beginComputePass();
    jobs.forEach(({name,n,k,bits,group,affine,start,nb,reverse},i)=>{
      const packed=this.packed&&bits===4&&!reverse&&n%64===0;
      const width=reverse?k:n,depth=reverse?n:k;
      const bytes=packed?n*(k/8+k/group)*4:width*depth*this.scalar;
      const buffer=allocate(d,bytes,u.STORAGE,name);
      this.weights.set(name,{buffer,packed,width,depth,group});
      this.matrixBytes+=buffer.size;
      const binding=bind(d,prepLayout,[raw,buffer,{buffer:control,size:32}]);
      codes.set([start/4,(start+nb)/4,n,k,bits,group,affine,Number(reverse)],i*64);
      pass.setPipeline(packed?prep.packed:prep.dense);
      pass.setBindGroup(0,binding,[i*256]);
      pass.dispatchWorkgroups(blocks(packed?n:width/2,16),blocks(packed?k/8:depth,8));
    });
    pass.end();
    upload(d,control,codes);
    d.queue.submit([encoder.finish()]);
    await d.queue.onSubmittedWorkDone();
    raw.destroy();
    control.destroy();
    // Release the temporary checkpoint before reserving the larger audio batch.
    const scratch=640*this.batch;
    this.arena=allocate(d,scratchWidth*scratch*this.scalar,u.STORAGE|u.COPY_DST|u.COPY_SRC,'activation arena');
    this.lens=allocate(d,this.batch*4,u.STORAGE|u.COPY_DST,'mel lengths');
    this.pool=[];
    this.stride=160*(640*4+1);
    this.samples=allocate(d,this.batch*this.stride*4,u.STORAGE|u.COPY_DST,'audio batch');
    const error=await d.popErrorScope();
    if(error||this.failure)throw error||this.failure;
  }

  plan(time,batch) {
    const key=time+':'+batch;
    if(this.plans.has(key))return this.plans.get(key);
    const d=this.device,u=GPUBufferUsage;
    // Each page here is a 1024-channel block for all full-rate steps.
    // The large convolution scratch overlaps the later transformer work.
    const page=batch*time*1024;
    const n=batch*time;
    const a=this.table;
    const instructions=[];
    const codes=new Uint32Array(512*64);
    function op(name,options,grid,weight) {
      const {x=0,dst=0,rows=0,cols=0,k=0,bias=0,res=0,mode=0,length=time,ds=1,extra=0,y=0,z=0,group=0,tag=0}=options;
      const index=instructions.length;
      codes.set([x,dst,rows,cols,k,bias,res,mode,length,batch,ds,extra,y,z,group,tag],index*64);
      const perWindow=name==='patches'||name==='conv1';
      instructions.push({name,grid:grid??(perWindow?[blocks(rows*cols/batch,512),batch]:[blocks(rows*cols,512)]),weight});
    }
    const gemm=(name,x,dst,rows,mode=0,res=0,settings={})=>{
      const mat=this.weights.get(name);
      if(!mat)throw Error('No matrix '+name);
      const {packed,depth:k,width:cols,group}=mat;
      op(packed?'linear4':'linear',{x,dst,rows,cols,k,mode,res,bias:a[name+'.b']??0,tag:a[name+'.smooth']??0,group,...settings},
        [blocks(cols,64),blocks(rows,64)],mat);
    };
    // Once conv1 has read the spectrogram its storage is free for patches.
    const input=4*page;
    op('mel',{dst:input,k:this.stride,bias:a.window,extra:a.twiddles,y:a.bands,z:a.mel,length:time*4},[time*4,batch]);
    op('conv1',{x:input,dst:0,rows:n*4*64,cols:16,length:time*4,extra:a['f.c1'],bias:a['f.c1.b']});
    op('patches',{x:0,dst:4*page,rows:n*2*31,cols:144,k:16,length:time*2,ds:1,extra:31,y:64});
    gemm('f.c2',4*page,0,n*2*31,3,0,{length:2*time,ds:2,extra:31});
    op('patches',{x:0,dst:4*page,rows:n*15,cols:288,k:32,length:time,ds:2,extra:15,y:31});
    gemm('f.c3',4*page,0,n*15,3,0,{length:time,ds:4,extra:15});
    op('frontDepth',{x:0,dst:page,rows:n*15,cols:64,bias:a['f.dw.b'],extra:a['f.dw']});
    gemm('f.p1',page,4*page,n*15,1);
    gemm('f.p2',4*page,page,n*15,2,0);
    gemm('f.out',page,0,n);
    op('maskRows',{x:0,rows:n,cols:768});
    for(const [stage,count] of [4,11,4].entries()){
      const ds=stage===1?2:1,cols=stage===1?1024:768;
      const rows=n/ds,prefix='s'+stage+'.';
      if(ds===2)op('maskRows',{x:0,rows:n,cols:768});
      gemm(prefix+'proj',0,page,rows);
      op('stage',{x:page,dst:page,rows,cols,y:2*page,bias:a[prefix+'input'],extra:a[prefix+'skip']});
      for(let j=0;j<count;j++){
        const p=prefix+j+'.';
        op('rms',{x:page,dst:4*page,rows,cols,bias:a[p+'qnorm']},[rows]);
        gemm(p+'qk',4*page,5*page,rows);
        gemm(p+'ff',page,8*page,rows,1);
        gemm(p+'fo',8*page,3*page,rows,2,page);
        gemm(p+'vg',3*page,6*page,rows);
        op('rotary',{x:5*page,rows,cols,y:6*page,z:8*page,res:9*page,length:time/ds,extra:a.rope});
        op('attend',{x:5*page,dst:4*page,rows,cols,y:6*page,z:8*page,res:9*page,length:time/ds,ds:4*ds},[time/ds/2,cols/64,batch]);
        gemm(p+'att',4*page,3*page,rows,2,3*page);
        if(stage!==1){
          gemm(p+'ci',3*page,6*page,rows);
          op('mean',{x:6*page,dst:4*page,rows,cols,extra:a[p+'mean']},[blocks(cols,512),batch]);
          op('convolution',{x:6*page,dst:5*page,y:4*page,rows,cols,bias:a[p+'dw.b'],extra:a[p+'dw']});
          gemm(p+'co',5*page,3*page,rows,2,3*page);
          gemm(p+'ff2',3*page,8*page,rows,1);
          gemm(p+'fo2',8*page,3*page,rows,2,3*page);
        }
        op('rms',{x:3*page,dst:page,rows,cols,mode:1,res:page,y:2*page,
          bias:a[p+'rms'],extra:a[prefix+'skip']+1+j},[rows]);
      }
      gemm(prefix+'proj.T',2*page,0,rows,2,0);
    }
    op('rms',{x:0,dst:page,rows:n,cols:768,mode:2,bias:a.norm},[n]);
    gemm('d.enc',page,0,n);
    const control=allocate(d,instructions.length*256,u.UNIFORM|u.COPY_DST,'encoder plan');
    upload(d,control,codes.subarray(0,instructions.length*64));
    const groups=new Map();
    for(const ins of instructions){
      const buffer=(ins.weight??this.weights.get('f.c2')).buffer;
      if(!groups.has(buffer)){
        groups.set(buffer,bind(d,this.layout,[this.arena,buffer,this.params,this.lens,{buffer:control,size:64},buffer,this.samples]));
      }
      ins.group=groups.get(buffer);
      ins.pipe=this.pipes[ins.name];
    }
    const plan={instructions,control};
    if(this.plans.size>=5){
      const first=this.plans.keys().next().value;
      this.plans.get(first).control.destroy();
      this.plans.delete(first);
    }
    this.plans.set(key,plan);
    return plan;
  }

  async encode(rows,predictor,offset=0) {
    if(this.failure)throw this.failure;
    const count=rows.length;
    const time=rounded(Math.ceil(Math.max(...rows.map(row=>row.frames))/4),16);
    if(!time||time>640||!count||count>this.batch)throw Error('Invalid input shape');
    const {instructions}=this.plan(time,count);
    const d=this.device;
    const sizes=new Uint32Array(count);
    for(let i=0;i<count;i++){
      sizes[i]=rows[i].frames;
      const x=rows[i].pcm;
      if(x.length!==(sizes[i]+1)*160)throw Error('Invalid PCM range');
      upload(d,this.samples,x,i*this.stride*4);
    }
    upload(d,this.lens,sizes);
    const command=d.createCommandEncoder();
    const pass=command.beginComputePass();
    let pipeline;
    for(let i=0;i<instructions.length;i++){
      const ins=instructions[i];
      if(ins.pipe!==pipeline){pipeline=ins.pipe;pass.setPipeline(pipeline);}
      pass.setBindGroup(0,ins.group,[256*i]);
      pass.dispatchWorkgroups(...ins.grid);
    }
    pass.end();
    if(predictor){
      predictor.store(command,this.arena,rows,time,offset);
      d.queue.submit([command.finish()]);
      return;
    }
    const dst=this.pool[0]??=allocate(d,640*this.batch*320*this.scalar,
      GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ,'review');
    const length=count*time*320*this.scalar;
    command.copyBufferToBuffer(this.arena,0,dst,0,length);
    d.queue.submit([command.finish()]);
    await dst.mapAsync(GPUMapMode.READ,0,length);
    if(this.failure){dst.unmap();throw this.failure;}
    return {time,values:new this.ArrayType(dst.getMappedRange(0,length)),free:()=>dst.unmap()};
  }

  close(){
    this.device.destroy();
    this.plans.clear();this.weights.clear();
  }
}

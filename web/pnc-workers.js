// A GPU recording can spend longer restoring punctuation than recognizing
// speech. Split independent committed windows across a small CPU pool;
// each lane receives just the embedded PnC section, never the encoder.
export function punctuationWorkers(cores,memory) {
  if (!(cores>4) || memory<=2) return 0;
  const limit=memory>=8 ? (cores>=16 ? 7 : 4) : 2;
  return Math.min(limit,Math.floor((cores-2)/2));
}

function lane(makeWorker,model,wasm) {
  let worker,pending,failed=false;
  function stop() {
    if (failed) return;
    failed=true;
    worker?.terminate();
    pending?.finish();
  }
  try { worker=makeWorker(); } catch { return; }
  worker.onerror=event=>{ event.preventDefault?.(); stop(); };
  worker.onmessageerror=stop;
  worker.onmessage=({data})=>{
    if (!data || data.type==='error') stop();
    else pending?.finish(data);
  };
  function request(data,transfer,timeout) {
    if (failed) return Promise.resolve();
    if (pending) throw Error('Formatter lane is busy');
    return new Promise(resolve=>{
      const timer=setTimeout(stop,timeout);
      pending={finish(reply) {
        clearTimeout(timer);
        pending=undefined;
        resolve(reply);
      }};
      try { worker.postMessage(data,transfer); } catch { stop(); }
    });
  }
  const ready=request({type:'pnc-model',model,wasm},[model.buffer],10000);
  return {get available(){return !failed;},async restore(texts) {
    if ((await ready)?.type!=='ready') { stop(); return; }
    const result=await request({texts},[],30000);
    if (result?.type!=='formatted' || !Array.isArray(result.texts) || result.texts.length!==texts.length ||
        !result.texts.every(text=>typeof text==='string') || !Number.isFinite(result.start) ||
        !Number.isFinite(result.end) || result.end<result.start) {
      stop();
      return;
    }
    return result;
  }};
}

export function punctuationPool(model,wasm,count,makeWorker=()=>new Worker(self.location.href)) {
  const lanes=[];
  for(let i=0;i<count;i++) {
    const input=i+1===count ? model : model.slice();
    const worker=lane(makeWorker,input,wasm);
    if(worker) lanes.push(worker);
  }
  if(!lanes.length) return;
  return async texts=>{
    const active=lanes.filter(lane=>lane.available);
    const groups=active.map(()=>[]),restored=new Array(texts.length),spans=[];
    if(!groups.length) return {restored,spans};
    // Long paragraphs can have more subwords. Spread their cost while
    // retaining each original index and independent punctuation context.
    const order=texts.map((text,i)=>({text,i})).filter(x=>x.text).sort((a,b)=>b.text.length-a.text.length);
    for(const [i,item] of order.entries()) groups[i%groups.length].push(item);
    await Promise.all(groups.map(async(group,i)=>{
      if(!group.length)return;
      const result=await active[i].restore(group.map(x=>x.text));
      if(!result)return; // The primary formatter handles failed lanes.
      spans.push([result.start,result.end]);
      for(const [j,{i:index}] of group.entries())restored[index]=result.texts[j];
    }));
    return {restored,spans};
  };
}

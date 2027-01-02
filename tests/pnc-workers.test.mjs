import assert from 'node:assert/strict';
import test from 'node:test';
import {punctuationPool,punctuationWorkers} from '../web/pnc-workers.js';

test('formatter lanes are bounded by available cores and memory',()=>{
  for(const [cores,mem,n] of [[2,16,0],[4,8,0],[8,2,0],[5,4,1],[8,undefined,2],[8,8,3],[12,16,4],[16,8,7],[32,16,7]])
    assert.equal(punctuationWorkers(cores,mem),n);
});

function factory({fail}={}) {
  const models=[],requests=[],retired=[];
  let count=0;
  const makeWorker=()=>{
    const i=count++;
    return {postMessage(data,transfer){
      if(data.type==='pnc-model') {
        models.push({i,bytes:[...data.model],transferred:transfer.length===1 && transfer[0]===data.model.buffer});
        queueMicrotask(()=>this.onmessage({data:{type:'ready'}}));
      } else {
        requests.push({i,texts:data.texts});
        setTimeout(()=>{
          if(i===fail) return this.onmessage({data:{type:'error'}});
          this.onmessage({data:{type:'formatted',texts:data.texts.map(s=>s.toUpperCase()),start:i,end:i+1}});
        },2-i);
      }
    },terminate(){retired.push(i);}};
  };
  return {makeWorker,models,requests,retired};
}

test('formatted batches preserve exact window order despite parallel replies and skip empty text',async()=>{
  const f=factory(),model=Uint8Array.of(1,2,3);
  const pool=punctuationPool(model,{},3,f.makeWorker);
  const texts=['hello','','a long paragraph','hi','mid'];
  const result=await pool(texts);
  assert.deepEqual(Array.from(result.restored),['HELLO',undefined,'A LONG PARAGRAPH','HI','MID']);
  assert.equal(result.spans.length,3);
  assert.deepEqual(f.models.map(x=>x.bytes),[[1,2,3],[1,2,3],[1,2,3]]);
  assert.ok(f.models.every(x=>x.transferred));
  assert.equal(f.requests.flatMap(x=>x.texts).length,4);
  await pool(['reuse']);
  assert.equal(f.models.length,3);
});

test('a failed formatter lane falls back locally without discarding other results',async()=>{
  const f=factory({fail:1});
  const pool=punctuationPool(Uint8Array.of(1),{},2,f.makeWorker);
  const result=await pool(['longest','x','mid']);
  assert.deepEqual(Array.from(result.restored),['LONGEST','X',undefined]);
  assert.deepEqual(f.retired,[1]);
  assert.deepEqual(result.spans,[[0,1]]);
  const again=await pool(['longest','min']);
  assert.deepEqual(Array.from(again.restored),['LONGEST','MIN']);
});

test('a browser denying all nested workers can keep using the primary formatter',()=>{
  const pool=punctuationPool(Uint8Array.of(1),{},2,()=>{throw Error('blocked')});
  assert.equal(pool,undefined);
});

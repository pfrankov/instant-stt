import test from 'node:test';
import assert from 'node:assert/strict';
import {speechCatalog} from '../scripts/model.mjs';
import {acousticWindows,framesFor,hasSignal,recognizeWindows} from '../web/giga/windows.js';
import {executionShape} from '../web/acceleration.js';
import {paragraphs,reading} from '../web/giga/output.js';
import {lexicon} from '../web/giga/lexicon.js';
import {importPreferences} from '../web/profile.js';
import {selectModel} from '../web/weights.js';

test('each speech language is routed once, including Ukrainian from a shared source',async()=>{
  const catalog=await speechCatalog();
  const lite=await speechCatalog({lite:true});
  assert.equal(lite.giga,undefined);
  const languages=catalog.models.flatMap(x=>x.languages);
  assert.equal(languages.length,94);
  assert.equal(new Set(languages).size,94);
  for(const code of languages){
    const m=selectModel(catalog,code,true);
    const shared=code==='ru'||code==='en';
    assert.equal(m.engine==='gigaam',shared);
    assert.equal(m.codec,shared?'rans15':'gzip');
    if(shared)assert.ok(m.archiveSize<=Math.floor(100135411/2));
    const small=selectModel(catalog,code,false);
    assert.deepEqual(small,selectModel(lite,code,true));
    assert.equal(small.engine,'tinyasr');
    assert.equal(small.codec,'gzip');
    if(!shared)assert.equal(small.url,m.url);
    assert.equal(m.archiveSha256.length,64);
    assert.ok(m.size>m.archiveSize);
  }
  assert.equal(selectModel(catalog,'RU',true).url,selectModel(catalog,'en',true).url);
  assert.deepEqual(selectModel(catalog,'uk',true).languages,['uk']);
  const tiny=selectModel(lite,'ru');
  assert.notEqual(tiny.url,selectModel(lite,'EN').url);
  assert.equal(selectModel(lite,'EN').name,'en.tzf');
  assert.equal(selectModel(lite,'en').archiveSize,35370459);
  assert.equal(tiny.url,selectModel(lite,'uk').url);
  assert.equal(tiny.archiveSize,33400935);
  assert.notEqual(tiny.url,selectModel(catalog,'ru',true).url);
  assert.throws(()=>selectModel(catalog,'bad'));
});

async function plan(samples,blocks,duration,review){
  let supplied=0,accepted=0,tick=0,last=0;
  const windows=[];
  const source={duration,prefetch(){},next_window:async()=>{
    const length=Math.min(samples-supplied,blocks[windows.length%blocks.length]);
    if(!length)return;
    const pcm=new Float32Array(length);
    for(let j=0;j<length;j++)pcm[j]=(supplied+j)%32749;
    supplied+=length;
    return {pcm};
  }};
  for await(const w of acousticWindows(source,undefined,({pcm},start)=>{
    assert.equal(start,accepted);
    accepted+=pcm.length;
  },{context:review?30:50,review})){
    assert.ok(!last);
    last=w.final;
    const offset=(w.start-w.left)*640;
    assert.equal(offset%1280,0);
    assert.equal(w.start,tick);
    assert.equal(w.right-w.left,w.end-w.start);
    assert.ok(w.end>tick&&w.right<=Math.ceil(w.frames/4)&&w.frames<=2500);
    assert.equal(w.pcm.length,(w.frames+1)*160);
    for(const i of [0,Math.floor(w.pcm.length/2),w.pcm.length-1])assert.equal(w.pcm[i],(offset+i)%32749);
    windows.push([w.start,w.end,w.left,w.right,w.frames]);
    tick=w.end;
  }
  assert.ok(last);
  assert.equal(tick,framesFor(samples));
  assert.equal(accepted,samples);
  return windows;
}

test('the same samples reach every acoustic window despite packet boundaries or inaccurate duration',async()=>{
  for(const n of [2560,3833,318720,320001,352159,352160,352161,400000,706111,2304050]){
    const a=await plan(n,[160001,210100],n/16000,false);
    const b=await plan(n,[301000,192000],undefined,false);
    assert.deepEqual(a,b);
    await plan(n,[33004,151052],24*3600,true);
    await plan(n,[221000],1,true);
  }
});

test('a BPE word crossing a cut stays intact and has a real timestamp and margin',()=>{
  const pieces=['','▁Нач','ало','▁сло','во','▁ещё','а'];
  const words=[];
  const cuts=paragraphs(pieces,null,(t,start,end)=>{
    words.push(reading(t,pieces,new Intl.Segmenter('ru',{granularity:'word'}),start,end));
  });
  for(let i=0;i<2;i++)cuts.accept({pcm:new Float32Array(16000),levels:new Uint8Array(10)},i*16000);
  cuts.append([[{id:1,frame:0,margin:28},{id:2,frame:4,margin:23},{id:3,frame:22,margin:4}]],25,false);
  cuts.append([[{id:4,frame:25,margin:16},{id:5,frame:32,margin:36}]],50,true);
  assert.equal(words[0].text,'Начало слово');
  assert.equal(words[1].text,'ещё');
  assert.equal(words[0].words[1].margin,.5);
  assert.equal(words[0].words[1].start,.88);
  assert.equal(words[1].words[0].start,1.28);
});

test('progress belongs to the last ready paragraph, even with a pending word at the cut',()=>{
  const events=[];
  const cuts=paragraphs(['','▁one','▁two','▁three'],null,(_,start,end,levels,processed,batchEnd)=>{
    events.push([start,end,processed,batchEnd]);
  });
  for(let i=0;i<3;i++)cuts.accept({pcm:new Float32Array(16000)},i*16000);
  cuts.append([[{id:1,frame:0},{id:2,frame:26},{id:3,frame:52}]],80,false);
  assert.deepEqual(events,[[0,1,3.2,false],[1,2,3.2,true]]);
  cuts.accept({pcm:new Float32Array(16000)},48000);
  cuts.append([],100,true);
  assert.deepEqual(events.slice(2),[[2,3,4,false],[3,4,4,true]]);
});

test('spelling hints can match alternative subword splits, and clear with the next file',()=>{
  const pieces=['','▁','▁Па','вел','П','а','▁Павел','▁Александр','▁па'];
  const table=lexicon('Павел',pieces,'ru');
  function follow(sequence){
    let item=0;
    for(const id of sequence){
      const node=item>>>10&16383;
      item=table.subarray(table[node],table[node+1]).find(word=>(word&1023)===id);
      if(item===undefined)return null;
    }
    return item>>>24;
  }
  assert.equal(follow([6]),44);
  assert.equal(follow([2,3]),44);
  assert.equal(follow([8,3]),44);
  assert.equal(follow([1,4,5,3]),44);
  assert.equal(follow([7]),null);
  assert.equal(lexicon('',pieces,'ru')[0],0);
});

test('the legacy site remains independent after importing user preferences',()=>{
  const old={'tinyasr.theme':'dark','tinyasr.dictionary':'{"dictionary":["Astro"]}',
    'tinyasr.observed.ru':'[]','other.data':'x'};
  const storage={...old,getItem(k){return this[k]??null;},setItem(k,v){this[k]=v;}};
  const root={dataset:{}};
  importPreferences(storage,root);
  assert.equal(root.dataset.theme,'dark');
  assert.equal(storage['instant-stt.dictionary'],old['tinyasr.dictionary']);
  assert.equal(storage['instant-stt.observed.ru'],'[]');
  assert.equal(storage['instant-stt.data'],undefined);
  delete storage['instant-stt.dictionary'];
  importPreferences(storage,root);
  assert.equal(storage['instant-stt.dictionary'],undefined);
  for(const [key,value] of Object.entries(old))assert.equal(storage[key],value);
});

test('the wide GPU plan requires FP16, shared memory and all 320 predictor lanes',()=>{
  const limits={maxComputeWorkgroupStorageSize:16384,maxComputeWorkgroupSizeX:320,
    maxComputeInvocationsPerWorkgroup:320};
  const plan=(change={},half=true,vendor='apple')=>
    executionShape({info:{vendor},limits:{...limits,...change}},half);
  const small={batch:2,tile:32,lanes:256,windows:32,lookahead:false};
  assert.deepEqual(plan(),{batch:4,tile:64,lanes:320,windows:64,lookahead:true});
  for(const [key,value] of Object.entries(limits))
    assert.deepEqual(plan({[key]:value-1}),small);
  assert.deepEqual(plan({},false),small);
  assert.deepEqual(plan({},true,'nvidia'),small);
});

test('a late first cut gets its suffix early without shifting any decoder restart',async()=>{
  const input=Array.from({length:180},(_,i)=>({
    start:500*i,end:500*(i+1),left:0,right:500,pcm:Float32Array.of(1),final:i===179
  }));
  async function schedule(seconds,wide=true,live=false,beam=1){
    const batches=[],history=[];
    const engine={backend:'WebGPU',gpu:{shape:{lookahead:wide}},predictor:{capacity:wide?64:32},
      async recognize(rows){
        batches.push(rows.length);
        for(let i=0;i<rows.length;i++)
          history.push(Math.max(0,rows[i-i%4].start-1024));
        return rows.map(()=>[]);
      }};
    const cuts=paragraphs([],null,()=>{});
    cuts.accept({pcm:new Float32Array(16000*seconds),levels:[]},0);
    await recognizeWindows(input,engine,{},beam,live,cuts);
    return {batches,history};
  }
  const standard=await schedule(19.78,false);
  const early=await schedule(19.5);
  const late=await schedule(19.78);
  assert.deepEqual(standard.batches,[1,4,16,32,32,32,32,31]);
  assert.deepEqual(early.batches,[1,4,16,64,64,31]);
  assert.deepEqual(late.batches,[2,3,16,64,64,31]);
  assert.deepEqual(early.history,standard.history);
  assert.deepEqual(late.history,standard.history);
  assert.ok((await schedule(19.78,true,true)).batches.every(n=>n===1));
  assert.deepEqual((await schedule(19.78,true,false,5)).batches,(await schedule(19.78,false,false,5)).batches);
});

test('zero windows skip inference but quiet speech keeps its absolute frame numbers',async()=>{
  assert.equal(hasSignal(new Float32Array([0,-0,0])),false);
  assert.equal(hasSignal(new Float32Array([0,1e-10,0])),true);
  function row(i,signal,final=false){
    const pcm=new Float32Array(1920);
    pcm[0]=1; // speech in the left context
    if(!final)pcm[1280]=1; // and in the right context
    if(signal)pcm[700]=1e-10;
    return {start:i,end:i+1,left:1,right:2,final,pcm};
  }
  const input=[row(0,false),row(1,true),row(2,true),row(3,false),row(4,true),row(5,false,true)];
  for(const live of [false,true])for(const beam of [1,5]){
    const seen=[],calls=[];
    const engine={backend:'WebGPU',async recognize(items,_time,_beam,mode){
      calls.push([items[0].start,mode]);
      return items.map(w=>[{frame:w.start}]);
    }};
    const cuts={append(groups,end,final){
      seen.push({frames:groups.flat().map(t=>t.frame),end,final});
    }};
    await recognizeWindows(input,engine,{},beam,live,cuts);
    assert.deepEqual(seen.flatMap(x=>x.frames),[1,2,4]);
    assert.deepEqual(calls.map(t=>t[0]),[0,1,0]);
    assert.equal(calls.at(-1)[1],live?2:0);
    assert.deepEqual(seen.at(-1),{frames:[],end:6,final:true});
  }
});

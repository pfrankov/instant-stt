import test from 'node:test';
import assert from 'node:assert/strict';
import {speechCatalog} from '../scripts/model.mjs';
import {acousticWindows,framesFor,hasSignal,recognizeWindows} from '../web/giga/windows.js';
import {paragraphs,reading} from '../web/giga/output.js';
import {lexicon} from '../web/giga/lexicon.js';
import {importPreferences} from '../web/profile.js';
import {bilingual} from '../web/model-urls.js';
import {selectModel} from '../web/weights.js';

test('each speech language is routed once, including Ukrainian from a shared source',async()=>{
  const catalog=await speechCatalog();
  const languages=catalog.models.flatMap(x=>x.languages);
  assert.equal(languages.length,94);
  assert.equal(new Set(languages).size,94);
  for(const code of languages){
    const m=selectModel(catalog,code);
    assert.equal(m.engine==='gigaam',bilingual(code));
    assert.equal(bilingual(code),code==='ru'||code==='en');
    assert.equal(m.codec,bilingual(code)?'rans15':'gzip');
    if(bilingual(code))assert.ok(m.archiveSize<=Math.floor(100135411/2));
    assert.equal(m.archiveSha256.length,64);
    assert.ok(m.size>m.archiveSize);
  }
  assert.equal(selectModel(catalog,'RU').url,selectModel(catalog,'en').url);
  assert.deepEqual(selectModel(catalog,'uk').languages,['uk']);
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

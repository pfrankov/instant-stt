import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {LiveAudio, liveReader} from '../web/live-audio.js';
import {playbackPart, playbackWave} from '../web/soundtrack.js';
import {liveSpeech,previewPrefix} from '../web/live-asr.js';
import {liveVoices,voiceBatches,voiceGrid} from '../web/voice-batches.js';

test('live ASR and speakers read independent slices of the exact PCM16 download', async t => {
  const audio=new LiveAudio();
  const connect=()=>{
    const {port,close}=audio.connect();
    t.after(close);
    return liveReader(port);
  };
  const speech=connect(), voices=connect();
  const input=Float32Array.from({length:71073},(_,i)=>1.1*Math.sin(i/20));
  const expected=playbackWave([playbackPart(input)]);
  const read=async (reader,min,offset,limit)=>{
    const {samples,ended,pcm}=await reader(min,offset,limit);
    const bytes=await expected.slice(44+offset*2,44+Math.min(samples,offset+limit)*2).arrayBuffer();
    assert.deepEqual(pcm,Float32Array.from(new Int16Array(bytes),x=>x/32768));
    return {samples,ended};
  };
  const first=read(speech,32000,0,18000);
  const second=read(voices,80000,32001,80000);
  audio.write(input.subarray(0,31000));
  audio.write(input.subarray(31000,33002));
  assert.deepEqual(await first,{samples:33002,ended:false});
  audio.write(input.subarray(33002));
  assert.deepEqual(await read(speech,50000,32567,40000),{samples:71073,ended:false});
  const wav=audio.finish();
  assert.deepEqual(await second,{samples:71073,ended:true});
  assert.deepEqual(await read(speech,72000,71073,50),{samples:71073,ended:true});
  assert.deepEqual(await wav.arrayBuffer(),await expected.arrayBuffer());
  assert.throws(()=>audio.write(input));
});

test('pausing releases a waiting preview once without ending the recording', async t => {
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const read=liveReader(port);
  audio.write(new Float32Array(5000));
  const preview=read(12000,0,12000);
  audio.flush();
  assert.equal((await preview).samples,5000);
  const next=read(12000,5000,12000);
  audio.write(new Float32Array(7000));
  assert.equal((await next).pcm.length,7000);
  audio.finish();
});

test('a steady noise floor limits speculative work without starving a faint voice',async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const reads=[],sent=[];
  const signal=Promise.withResolvers();
  const pcm=n=>Float32Array.from({length:n},(_,i)=>.002*Math.sin(i*Math.PI/8));
  const run=liveSpeech(port,{
    cut:()=>6*16000,
    infer:data=>data.length,
    commit:n=>sent.push(n),
    preview(parts) {
      const last=parts.at(-1);
      reads.push(last.at+last.part);
      if (reads.at(-1)===10*16000+2048) signal.resolve();
    }
  });
  const write=async block=>{
    audio.write(block);
    await new Promise(r=>setTimeout(r,5));
  };
  const floor=pcm(16000);
  await write(floor);
  for(let i=0;i<9;i++) await write(floor);
  const idle=reads.slice();
  // Similar power, different frequency. A volume threshold alone misses it.
  await write(Float32Array.from({length:2048},(_,i)=>.002*Math.sin(i*Math.PI/3)));
  const timer=setTimeout(()=>signal.resolve(),800);
  await signal.promise;
  clearTimeout(timer);
  const wav=audio.finish();
  await run;
  // Long, nonzero signals still get a bounded check for masked speech.
  assert.ok(idle.length<=5,'repeated background work: '+idle);
  assert.ok(idle.at(-1)>=8*16000,'quiet input went unexamined for too long');
  assert.equal(reads.at(-1),162048);
  assert.deepEqual(sent,[162048]);
  assert.equal(wav.size,44+162048*2);
});

test('soft speech over a fan wakes previews even when total volume barely changes',async t=>{
  const bytes=await readFile(new URL('./fixtures/ru.wav',import.meta.url));
  const sample=new Int16Array(bytes.buffer,bytes.byteOffset+44,(bytes.length-44)/2);
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const read=liveReader(port);
  const active=[];
  let seed=1771;
  for(let packet=0;packet<75;packet++){
    const chunk=Float32Array.from({length:2048},(_,i)=>{
      const at=packet*2048+i;
      seed=(Math.imul(1664525,seed)+1013904223)>>>0;
      const angle=2*Math.PI*at/16000;
      const noise=118*(seed/2147483648-1)+49*Math.sin(100*angle)+37*Math.cos(173*angle);
      return (noise+.03*(sample[at-32000]??0))/32768;
    });
    audio.write(chunk);
    const {preview}=await read(audio.length,0,0);
    if (preview) active.push(audio.length/16000);
  }
  const talk=active.filter(s=>s>3 && s<6.25);
  assert.ok(talk.length>=20 && talk[0]<3.5,'missed soft speech: '+talk);
  assert.ok(active.length<45,'the fan kept previews awake');
});

test('a stationary low-frequency rumble does not run the model on most mic blocks',async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const read=liveReader(port);
  let seed=19818,value=0,updates=0;
  for (let i=0;i<125;i++) {
    audio.write(Float32Array.from({length:2048},()=>{
      seed=(Math.imul(1664525,seed)+1013904223)>>>0;
      value=.86*value+60*(seed/2147483648-1);
      return value/32768;
    }));
    if ((await read(audio.length,0,0)).preview) updates++;
  }
  assert.ok(updates<60,'too many drafts during a steady rumble: '+updates);
  audio.write(new Float32Array(2048).fill(.1));
  assert.equal((await read(audio.length,0,0)).preview,true);
});

test('microphone dither stays idle until a quiet voiced onset at the same peak level',async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const read=liveReader(port);
  const idle=[];
  let seed=44354,filtered=0;
  for (let i=0;i<64;i++) {
    audio.write(Float32Array.from({length:2048},()=>{
      seed=(Math.imul(1664525,seed)+1013904223)>>>0;
      const noise=seed/2147483648-1;
      filtered=.85*filtered+3*noise;
      const sample=i<32 ? (i<16?1:11)*noise : Math.max(-11,Math.min(11,filtered));
      return sample/32768;
    }));
    if ((await read(audio.length,0,0)).preview) idle.push(i);
  }
  const tone=Float32Array.from({length:2048},(_,i)=>11*Math.sin(i*.06)/32768);
  audio.write(tone);
  assert.deepEqual(idle,[],'almost silent broadband noise caused regular drafts');
  assert.equal((await read(audio.length,0,0)).preview,true,'quiet voiced onset was missed');
  assert.equal(audio.finish().size,44+65*2048*2);
});

test('a very soft onset after silence is not discarded by an absolute volume gate',async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const previews=[],ready=Promise.withResolvers();
  const run=liveSpeech(port,{
    infer:pcm=>pcm.length,
    commit:n=>assert.equal(n,18048),
    preview:parts=>{previews.push(parts[0].part);ready.resolve();}
  });
  audio.write(new Float32Array(16000));
  await new Promise(resolve=>setImmediate(resolve));
  audio.write(Float32Array.from({length:2048},(_,i)=>.00035*Math.sin(i*.06)));
  const timer=setTimeout(()=>ready.resolve(),500);
  await ready.promise;
  clearTimeout(timer);
  audio.finish();
  await run;
  assert.deepEqual(previews,[18048]);
});

test('fast speech previews keep up with a new word even late in a phrase',async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const previews=[],commits=[];
  const spoken=n=>new Float32Array(n).fill(.1);
  const first=12*16000;
  const run=liveSpeech(port,{
    cut:()=>6*16000,
    infer:pcm=>pcm.length,
    commit:samples=>commits.push(samples),
    preview(parts) {
      previews.push(parts.at(-1).at+parts.at(-1).part);
      if (previews.length===1) audio.write(spoken(2048)); // one 128 ms microphone block
      else audio.finish();
    }
  });
  audio.write(spoken(first));
  // Stop also wakes the old, slow policy. It must not be needed to see the word.
  const timer=setTimeout(()=>audio.finish(),1000);
  try { await run; } finally { clearTimeout(timer); }
  assert.deepEqual(previews,[first,first+2048]);
  assert.deepEqual(commits,[first+2048]);
});

test('a consumer without previews only processes confirmed audio',async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const calls=[],sent=[];
  const run=liveSpeech(port,{
    cut:()=>12*16000,
    infer(pcm) {
      calls.push(pcm.length);
      return pcm.length;
    },
    commit(n) { sent.push(n); }
  });
  audio.write(new Float32Array(9000).fill(.1));
  audio.flush();
  await new Promise(resolve=>setImmediate(resolve));
  audio.write(new Float32Array(23*16000-9000).fill(.2));
  audio.finish();
  await run;
  assert.deepEqual(calls,[12*16000,11*16000]);
  assert.deepEqual(sent,calls);
});

test('only complete file cuts commit, independently of the draft clock', async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const sent=[],calls=[],views=[],cuts=[];
  const voiced=n=>new Float32Array(n*16000).fill(.2);
  const speech=liveSpeech(port,{
    cut(pcm) { cuts.push(pcm.length/16000);return (pcm.length===8*16000?6:12)*16000; },
    infer(pcm) {
      calls.push(pcm.length/16000);
      return pcm.length/16000;
    },
    commit:n=>sent.push(n),
    preview(parts) {
      views.push(parts.map(p=>[p.at/16000,p.part]));
      if (views.length===1) {
        assert.deepEqual(sent,[]);
        audio.write(voiced(2));
      } else {
        assert.deepEqual(sent,[12]);
        audio.finish();
      }
    }
  });
  audio.write(voiced(21));
  await speech;
  assert.deepEqual(views,[[[0,12],[12,6],[18,3]],[[12,6],[18,5]]]);
  assert.deepEqual(sent,[12,11]);
  assert.deepEqual(cuts,[16,8,22]);
  assert.deepEqual(calls,[12,6,3,5,11]);
});

test('a longer draft revisits short cuts without confirming or training on them',async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const views=[],commits=[],calls=[];
  const write=seconds=>audio.write(new Float32Array(seconds*16000).fill(.2));
  const speech=liveSpeech(port,{
    cut(pcm,draft) {assert.ok(draft);return pcm.length===8*16000 ? 5*16000 : 13*16000;},
    infer(pcm) {calls.push(pcm.length/16000);return pcm.length/16000;},
    commit:n=>commits.push(n),
    preview(parts) {
      assert.deepEqual(commits,[]);
      views.push(parts.map(p=>p.length/16000));
      if(views.length===1)write(8);
      else if(views.length===2)write(1);
      else audio.finish();
    }
  });
  write(8);
  await speech;
  assert.deepEqual(views,[[5,3],[13,3],[13,4]]);
  assert.deepEqual(commits,[17]);
  assert.deepEqual(calls,[5,3,13,3,4,17]);
});

test('a clipped preview saves a repeated inference but can never become a final window',async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const calls=[],sent=[];
  const original={start:0,end:7,text:'Первое. «Второе»',words:[
    {from:0,to:6,start:5,end:6.1},{from:9,to:15,start:6.1,end:6.7}]};
  const expected=previewPrefix(original,6);
  assert.equal(expected.text,'Первое.');
  assert.equal(expected.words[0].end,6);
  assert.equal(original.words[0].end,6.1);
  const speech=liveSpeech(port,{
    cut:()=>6*16000,
    infer(pcm) {calls.push(pcm.length/16000);return pcm.length/16000;},
    commit:n=>sent.push(n),
    preview(parts) {
      if (parts.length===1) {
        parts[0].cues=original;
        audio.write(new Float32Array(16000).fill(.2));
      } else {
        assert.deepEqual(parts[0].cues,expected);
        assert.equal(parts[0].part,undefined);
        audio.finish();
      }
    }
  });
  audio.write(new Float32Array(7*16000).fill(.2));
  await speech;
  assert.deepEqual(calls,[7,2,8]);
  assert.deepEqual(sent,[8]);
});

test('a paused short draft commits without a second inference',async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const calls=[],sent=[];
  const speech=liveSpeech(port,{
    infer(pcm) {calls.push(pcm.length);return pcm.length;},
    commit:n=>sent.push(n),preview:()=>audio.finish()
  });
  audio.write(new Float32Array(4*16000).fill(.2));
  await speech;
  assert.deepEqual(calls,[4*16000]);
  assert.deepEqual(sent,calls);
});

test('the last short recording reports the same minimum as a file',async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  audio.write(new Float32Array(200));
  audio.finish();
  await assert.rejects(liveSpeech(port,{
    cut(){throw Error('At least 160 ms');},
    infer(){throw Error('Unexpected inference');}
  }),/160 ms/);
});

for (const [reason,subscribe,sample] of [
  ['quiet input',true,0],
  ['no speaker listener',false,.1]
]) test('only complete voice observations run before EOF with '+reason,async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect(subscribe);
  t.after(close);
  const full=Promise.withResolvers(),calls=[],drafts=[];
  const run=liveVoices(port,8,batch=>{
    const count=batch.pcm.length/160000;
    calls.push([count,batch.last]);
    full.resolve();
    return {activity:new Uint8Array(count),support:new Uint16Array(count),vectors:new Float32Array(count)};
  },snapshot=>drafts.push(snapshot.duration));
  audio.write(new Float32Array(12*16000).fill(sample));
  await full.promise;
  audio.finish();
  const result=await run;
  assert.deepEqual(drafts,[]);
  assert.deepEqual(calls,[[1,160000],[1,148800]]);
  assert.deepEqual(result.packets.map(p=>p.length),[160000,148800]);
});

test('a hidden recorder keeps full speech cuts and refreshes immediately on return',async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const commits=[],drafts=[],first=Promise.withResolvers(),visible=Promise.withResolvers();
  audio.previewEnabled=false;
  const run=liveSpeech(port,{
    cut:(pcm,draft)=>Math.min((draft?6:13)*16000,pcm.length),
    infer:pcm=>pcm.length,
    commit:n=>{commits.push(n);first.resolve();},
    preview:parts=>{
      drafts.push([audio.previewEnabled,parts[0].at,...parts.map(p=>p.part)]);
      if (audio.previewEnabled) visible.resolve();
    }
  });
  audio.write(new Float32Array(22*16000).fill(.1));
  await first.promise;
  audio.write(new Float32Array(16000).fill(.12));
  await new Promise(r=>setTimeout(r,20));
  audio.previewEnabled=true;
  const timer=setTimeout(()=>visible.resolve(),700);
  await visible.promise;
  clearTimeout(timer);
  audio.finish();
  await run;
  assert.deepEqual(commits,[13*16000,10*16000]);
  assert.deepEqual(drafts,[[true,13*16000,6*16000,4*16000]]);
});

test('the speaker grid covers intermediate lengths without gaps or duplicate padding',()=>{
  for (let n=1499198;n<=4180002;n+=283) {
    const {step,starts,windows}=voiceGrid(n/16000);
    let end=0;
    for (let i=0;i<windows;i++) {
      const at=(starts?.[i] ?? i*step)*270;
      assert.ok(at<=end && end<n);
      if (i) assert.ok(at+160000-end>=43200 && at+160000-end<=129600);
      end=at+160000;
    }
    assert.ok(end>=n);
  }
});

test('a late speaker model only receives the final grid after EOF',async t=>{
  const audio=new LiveAudio();
  const length=180*16000+75;
  audio.write(new Float32Array(length));
  audio.finish();
  const {port,close}=audio.connect();
  t.after(close);
  const batches=[];
  const result=await liveVoices(port,7,({pcm,samples})=>{
    const n=pcm.length/160000;
    batches.push({n,samples});
    return {activity:new Uint8Array(n),support:new Uint16Array(n),vectors:new Float32Array(n)};
  },()=>assert.fail('late draft after stop'));
  assert.equal(result.packets.length,32);
  assert.deepEqual(batches.map(b=>b.n),[7,7,7,7,4]);
  assert.equal(batches.at(-1).samples,length);
});

test('voice analysis reuses every full observation across both grid transitions and matches WAV',async t=>{
  const audio=new LiveAudio();
  const {port,close}=audio.connect();
  t.after(close);
  const lengths=[93,102,165,259,265].map(n=>n*16000+17);
  const source=new Float32Array(lengths.at(-1));
  for (let i=0;i<source.length;i++) source[i]=(i%32768-16384)/32768;
  const observed=[], analyzed=new Set();
  let stopped=false;
  function append() {
    const n=lengths[observed.length];
    if (!n) {
      stopped=true;
      audio.finish();
      return;
    }
    audio.write(source.subarray(audio.length,n));
  }
  const size=160000;
  function check(batch) {
    const {pcm,last}=batch;
    const values=[];
    for (let end=pcm.length;end>0;end-=size) {
      const count=end===pcm.length?last:size;
      const part=pcm.subarray(end-size,end-size+count);
      values.push([part[0],part.at(-1),count]);
    }
    return values.reverse();
  }
  const result=liveVoices(port,7,({pcm,last,samples})=>{
    assert.ok(!stopped,'inference repeated at stop');
    const stride=audio.length<261*16000 ? 43200 : 129600;
    for (let i=0;i<pcm.length/size;i++) {
      const at=samples-last-i*stride;
      if (i || last===size) {
        assert.ok(!analyzed.has(at),'immutable speaker window analyzed twice');
        analyzed.add(at);
      }
    }
    const vectors=Float32Array.from(check({pcm,last,samples}).flat());
    return {activity:new Uint8Array(),support:new Uint16Array(),vectors};
  },snapshot=>{
    observed.push(snapshot);
    append();
  });
  append();
  const final=await result;
  assert.deepEqual(final,observed.at(-1));
  for (const [i,snapshot] of observed.entries()) {
    const grid=voiceGrid(lengths[i]/16000);
    const expected=[];
    for await (const batch of voiceBatches({next_pcm:()=>null},source.subarray(0,lengths[i]),7,
      grid.step,true,grid.starts)) expected.push(...check(batch));
    assert.equal(expected.length,grid.windows);
    assert.deepEqual(snapshot.packets.map(p=>Array.from(p.vectors)),expected);
  }
});

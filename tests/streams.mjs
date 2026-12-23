// Cross several prediction groups, including a partial final frame. Verify
// that live PCM and the saved WAV have identical cues. Also cover AAC tracks.
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {serve} from '../scripts/serve.mjs';

const remote=process.argv.includes('--public');
const site=remote?{url:'https://pfrankov.github.io/instant-stt/'}:await serve(0,{prefix:'/instant-stt/'});
const dir=await mkdtemp(join(tmpdir(),'instant-stt-'));
const ffmpeg=(...args)=>execFileSync('ffmpeg',['-v','error','-nostdin',...args],{timeout:30000});
const browser=await chromium.launch({channel:process.env.CHROME_CHANNEL??'chrome',args:['--mute-audio']});
try{
  const file=join(dir,'source.wav');
  ffmpeg('-i','web/example-en.opus','-af','aresample=16000,atrim=end_sample=2038768',
    '-ar','16000','-ac','1','-c:a','pcm_s16le','-bitexact',file);
  for(const ext of ['mp4','mov']){
    ffmpeg('-f','lavfi','-i','color=c=black:s=64x64:r=2','-i',file,'-t','6',
      '-c:v','libx264','-c:a','aac','-ar','48000',join(dir,'clip.'+ext));
  }
  const p=await browser.newPage({locale:'en-US'});
  const errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  await p.goto(site.url);
  assert.equal(await p.title(),'Instant Voice to Text');
  const picker=await p.evaluateHandle(()=>{
    const e=document.createElement('input');
    e.type='file';e.multiple=true;
    return document.body.appendChild(e);
  });
  await picker.asElement().setInputFiles([file,join(dir,'clip.mp4'),join(dir,'clip.mov'),'tests/fixtures/ru.wav']);
  const result=await p.evaluate(async input=>{
    const {LiveAudio,Transcriber}=await import('./transcriber.js');
    const {transcript}=await import('./export.js');
    const asr=new Transcriber({language:'en',backend:'webgpu'});
    const clips=[...input.files];
    const bytes=await clips[0].arrayBuffer();
    if(new DataView(bytes).getUint32(36,true)!==0x61746164)throw Error('Unexpected WAV format');
    const pcm=Float32Array.from(new Int16Array(bytes,44),v=>v/32768);
    const voice=new LiveAudio();
    const work=asr.transcribe(voice,{wordScores:true,signal:AbortSignal.timeout(120000)});
    for(let i=0;i<pcm.length;i+=2048)voice.write(pcm.subarray(i,i+2048));
    const wav=voice.finish();
    const live=await work;
    const file=await asr.transcribe(wav,{wordScores:true});
    const videos=[];
    for(const src of clips.slice(1,3)){
      let player;
      const movie=await asr.transcribe(src,{onAudio:blob=>player=blob});
      videos.push({name:src.name,duration:movie.duration,text:movie.text,player:player?.type});
    }
    const silence=new LiveAudio();
    silence.write(new Float32Array(16000*6));
    const silentFile=silence.finish();
    const quiet=await asr.transcribe(silentFile);
    const quietReview=await asr.transcribe(silentFile,{beam:5,previousSegments:quiet.segments});
    asr.close();

    // Exercise a fresh predictor after an internal gap, including a very quiet
    // first utterance. Compare both streaming and one-shot decoding clocks.
    const context=new OfflineAudioContext(1,1,16000);
    const sample=(await context.decodeAudioData(await clips[3].arrayBuffer())).getChannelData(0);
    const track=new Float32Array(100*16000);
    track.set(sample.map(x=>x/8),40*16000);
    track.set(sample,80*16000);
    const probes=[];
    for(const backend of ['webgpu','cpu']){
      const probe=new Transcriber({language:'ru',backend});
      try{
        const delayed=new LiveAudio();
        const work=probe.transcribe(delayed,{wordScores:true});
        for(let i=0;i<track.length;i+=2048)delayed.write(track.subarray(i,i+2048));
        const saved=delayed.finish();
        const live=await work;
        const file=await probe.transcribe(saved,{wordScores:true});
        const starts=file.segments.flatMap(t=>t.words.filter(
          w=>t.text.slice(w.from,w.to).toLowerCase()==='стоит').map(w=>w.start));
        probes.push({backend:file.backend,starts,seconds:file.duration,
          same:JSON.stringify(live.segments)===JSON.stringify(file.segments)});
      }finally{probe.close();}
    }
    return {live:transcript(live.segments),saved:transcript(file.segments),sameCues:JSON.stringify(live.segments)===JSON.stringify(file.segments),
      parts:live.segments.length,duration:live.duration,quiet:quiet.text,reviewSilence:quietReview.text,
      probes,videos};
  },picker);
  assert.match(result.live,/wonderful night/i);
  assert.equal(result.duration,127.423);
  assert.equal(result.live,result.saved);
  assert.ok(result.sameCues);
  assert.equal(result.quiet,'');
  assert.equal(result.reviewSilence,'');
  assert.deepEqual(result.probes.map(p=>p.backend),['WebGPU','CPU']);
  for(const probe of result.probes){
    assert.ok(probe.same);
    assert.equal(probe.seconds,100);
    assert.equal(probe.starts.length,2);
    assert.ok(Math.abs(probe.starts[0]-41)<.5);
    assert.ok(Math.abs(probe.starts[1]-81)<.5);
  }
  for(const v of result.videos){
    assert.match(v.text,/wonderful night/i);
    assert.equal(v.player,'audio/wav');
    assert.ok(Math.abs(v.duration-6)<.05);
  }
  assert.deepEqual(errors,[]);
  console.log('Live/file parity, silence and AAC passed',result.parts,result.duration,result.videos);
}finally{
  await browser.close();
  site.server?.close();
  await rm(dir,{recursive:true,force:true});
}

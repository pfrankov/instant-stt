// Run on a real WebGPU desktop after `npm run build:lite`:
// node tests/pnc-browser.mjs --lite
// A warmed speech worker receives no WASM module with subsequent files.
// This integration test guards that path, verifies nested workers actually
// remain alive, and exercises the same full-hour Improve used by the app.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {testSite} from './browser-helpers.mjs';

const site=await testSite();
const browser=await chromium.launch({...(process.env.CHROME_EXECUTABLE ?
  {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL??'chrome'}),
  args:['--mute-audio','--enable-unsafe-webgpu']});
const cdp=await browser.newBrowserCDPSession();
const page=await browser.newPage();
const workers=async()=> (await cdp.send('Target.getTargets')).targetInfos.filter(t=>t.type==='worker' && t.url.startsWith('blob:')).length;
try {
  await page.goto(site.url);
  const initial=await workers();
  const count=await page.evaluate(async()=>{
    const {Transcriber,prepareModel,modelFor}=await import('./transcriber.js');
    const {punctuationWorkers}=await import('./pnc-workers.js');
    const {wordErrors,normalizeWords}=await import('./wer.js');
    const {suggestWords}=await import('./suggestions.js');
    const {applySuggestions}=await import('./dictionary.js');
    const adapter=await navigator.gpu?.requestAdapter();
    if(!adapter||adapter.info.isFallbackAdapter)throw Error('Requires physical WebGPU');
    const lanes=punctuationWorkers(navigator.hardwareConcurrency,navigator.deviceMemory);
    if(!lanes||modelFor('en','webgpu').name!=='en.tzf')throw Error('Requires the dedicated TinyASR English path and formatter capacity');
    const file=await (await fetch('./example-en.opus')).blob();
    const ref=await (await fetch('./example-en.wer.json')).json();
    const reference=ref.words.map(i=>ref.vocabulary[i]);
    await prepareModel('en',{backend:'webgpu'});
    const asr=new Transcriber({backend:'webgpu',language:'en',cpuWorkers:1});
    if(!await asr.warmup({acousticOnly:true}))throw Error('Could not warm the cached speech worker');
    const identify=(p,i)=>({...p,windowIndex:i,words:p.words.map((w,j)=>({...w,ordinal:j}))});
    function complete(parts){
      const indexed=parts.map(identify);
      const {suggestions,checks}=suggestWords(indexed,{language:'en',wordScores:true});
      return indexed.map((part,i)=>{
        const next=applySuggestions(part,suggestions,checks);
        return next===part?part:identify(next,i);
      });
    }
    window.pncTest={asr,file,complete,score:text=>wordErrors(reference,normalizeWords(text)),async run(options){
      const result=await asr.transcribe(file,{wordScores:true,...options});
      if(result.backend!=='WebGPU')throw Error('GPU fallback');
      if(result.speakerError)throw result.speakerError;
      return result;
    }};
    return lanes;
  });
  const warmed=await workers();
  const result=await page.evaluate(async()=>{
    const t=window.pncTest;
    const first=await t.run({beam:1,acousticOnly:true});
    const reuse=await t.run({beam:1,acousticOnly:true});
    if(first.text!==reuse.text||JSON.stringify(first.segments)!==JSON.stringify(reuse.segments))throw Error('Warm reuse changed text or cues');
    return {duration:reuse.duration,errors:t.score(reuse.text),rtfx:reuse.duration*1000/reuse.computeMs};
  });
  assert.equal(result.duration,3600);
  assert.ok(result.errors<250);
  assert.ok(await workers()>=warmed+count,'Formatter workers did not survive the warmed file (serial fallback)');
  const modes=await page.evaluate(async()=>{
    const t=window.pncTest;
    const fast=await t.run({beam:1,diarization:true});
    if(!fast.diarization?.speakerCount)throw Error('Missing speaker turns');
    const prior=t.complete(fast.segments);
    const improve=await t.run({beam:5,previousSegments:prior,speakerTurns:fast.diarization.turns});
    const errors=parts=>t.score(parts.map(p=>p.text).filter(Boolean).join(' '));
    return {fast:errors(prior),improve:errors(t.complete(improve.segments)),speakers:fast.diarization.speakerCount};
  });
  assert.ok(modes.fast<250 && modes.improve<=modes.fast);
  console.log('Warm WebGPU PnC pool',count,result,modes);
  await page.evaluate(()=>window.pncTest.asr.close());
  for(let i=0;i<40 && await workers()>initial;i++) await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal(await workers(),initial,'Closing transcription must also close its formatter workers');
} finally {
  await page.evaluate(()=>window.pncTest?.asr.close()).catch(()=>{});
  await cdp.detach();
  await browser.close();
  site.server?.close();
}

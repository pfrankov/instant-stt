// A real-time, two-reader Chrome microphone. Use the same local audio even
// for the public URL. The public run has no model or request interception.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from 'playwright';
import {serve} from '../scripts/serve.mjs';
import {localWeights,waitForResult} from './browser-helpers.mjs';

const live=process.argv.includes('--public');
const standalone=process.argv.includes('--standalone');
const cold=process.argv.includes('--cold');
const long=process.argv.includes('--long');
const background=process.argv.includes('--background');
const dir=await mkdtemp(join(tmpdir(),'instant-stt-live-'));
const input=join(dir,'conversation.wav');
let browser,site;
try {
  const inputs=[0,1820,52,1990].flatMap(s=>['-ss',String(s),'-t','8','-i','web/example-en.opus']);
  execFileSync('ffmpeg',['-nostdin','-v','error',...inputs,'-filter_complex',
    '[0:a][1:a][2:a][3:a]concat=n=4:v=0:a=1','-ar','16000','-ac','1','-c:a','pcm_s16le',input],
    {timeout:30000});
  site=live?{url:'https://pfrankov.github.io/instant-stt/'}:standalone?
    {url:pathToFileURL(resolve('target/instant-stt.html')).href}:await serve(0,{prefix:'/instant-stt/'});
  browser=await chromium.launch({channel:process.env.CHROME_CHANNEL??'chrome',args:[
    '--mute-audio','--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream',
    '--use-file-for-fake-audio-capture='+input
  ]});
  const p=await browser.newPage({locale:'en-US',viewport:{width:390,height:704},colorScheme:'dark'});
  p.setDefaultTimeout(120000);
  const el=id=>p.locator('#'+id);
  const errors=[];
  p.on('pageerror',error=>errors.push(error.message));
  p.on('request',r=>{if (r.method()!=='GET'||r.postData()) errors.push(r.method());});
  if (!live) {
    await localWeights(p,['en']);
  }
  await p.goto(site.url);
  await el('openDictionary').click();
  await el('rememberHistory').uncheck();
  await el('saveDictionary').click();
  if (process.env.CPU) await el('backend').selectOption('cpu');
  if (!cold) {
    await el('prepare').click();
    await el('prepare').waitFor({state:'hidden'});
  }
  await p.evaluate(()=>{
    const el=id=>document.getElementById(id);
    const now=()=>Math.round(performance.now());
    const m=window.liveMetrics={updates:0};
    let last='';
    el('finishRecording').addEventListener('click',()=>{
      m.stop=now();
      m.handoff=[];
      // Sample what reaches a paint. Mutations within the same task can
      // legitimately contain intermediate, unlabeled reader rows.
      const inspect=()=>{
        if (!el('result').hidden) {
          const root=el('waiting').hidden ? el('text') : el('waiting');
          const labels=root.querySelectorAll('[data-speaker]').length;
          if (root.textContent && m.handoff.at(-1)!==labels) m.handoff.push(labels);
        }
        if (!m.done) requestAnimationFrame(inspect);
      };
      requestAnimationFrame(inspect);
    },true);
    new MutationObserver(()=>{
      if (!el('finishRecording').hidden && !el('recorder').hidden) m.start??=now();
      if (m.start==null) return;
      const body=el('liveText').textContent;
      if (body && body!==last && !m.stop) {
        m.first??=now();
        m.updates++;
        last=body;
      }
      if (el('liveText').querySelector('[data-speaker="2"]')) m.voices??=now();
      if (m.stop && !el('result').hidden) {
        if (el('text').textContent) m.text??=now();
        if (el('stop').hidden && !el('again').hidden) m.confirmed??=now();
        if (!el('result').classList.contains('processing') && !el('again').hidden) m.done??=now();
      }
    }).observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['hidden','class']});
  });
  await el('record').click();
  await el('finishRecording').waitFor({timeout:10000});
  const until=seconds=>p.waitForFunction(n=>document.getElementById('recordTime').textContent.split(':')
    .reduce((t,v)=>t*60+Number(v),0)>=n,seconds,{polling:50,timeout:seconds*1200+12000});
  await until(7);
  if (!cold) {
    assert.match(await el('liveText').innerText(),/wonderful night/i);
    assert.ok(await el('liveSpeakerCount').isHidden());
  }
  if (background) {
    // Simulate visibility only. The real microphone worklet continues to
    // receive the second reader while the recording view is not visible.
    const hide=await p.evaluate(()=>{
      Object.defineProperty(document,'hidden',{value:true,configurable:true});
      document.dispatchEvent(new Event('visibilitychange'));
      return performance.now();
    });
    const waitHidden=ms=>p.waitForFunction(t=>performance.now()>=t,hide+ms);
    await waitHidden(1200); // let the in-flight observation finish
    const previous=await el('liveText').textContent();
    await waitHidden(6500);
    assert.equal(await el('liveText').textContent(),previous,'background drafts continued');
    await p.evaluate(()=>{
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await el('liveText').filter({hasText:/utterly alone/i}).waitFor({timeout:4000});
    await el('liveSpeakerCount').filter({hasText:'2 speakers'}).waitFor({timeout:4000});
  }
  await until(21);
  await el('liveSpeakerCount').filter({hasText:'2 speakers'}).waitFor({timeout:cold?60000:6000});
  await p.locator('#liveText p:not(.draft)').first().waitFor({timeout:cold?60000:6000});
  assert.match(await el('liveText').innerText(),/Speaker 1[\s\S]*Speaker 2/);
  assert.ok(await el('result').isHidden());
  const bottom=()=>el('livePane').evaluate(e=>e.scrollHeight-e.scrollTop-e.clientHeight);
  assert.ok(await bottom()<4,'the latest words must stay visible');
  await el('livePane').evaluate(e=>e.scrollTop=0);
  await el('liveFollow').waitFor({timeout:3000});
  await until(26);
  assert.ok(await bottom()>30,'reading earlier text should pause auto-scroll');
  await el('liveFollow').click();
  assert.ok(await bottom()<4);
  if (long) await p.context().setOffline(true);
  await until(long?300:29);
  await el('finishRecording').click();
  await waitForResult(p);
  await el('improve').waitFor();
  const m=await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>resolve(window.liveMetrics))));
  assert.ok(m.handoff.length && m.handoff.every(n=>n>=2),'visible reader lost the live speaker labels: '+m.handoff);
  assert.ok(m.first<m.stop && m.voices<m.stop && m.updates>2);
  assert.ok(await el('notice').isHidden(),await el('notice').innerText());
  assert.equal(await el('liveText').textContent(),'');
  const engine=await el('engine').innerText();
  if (process.env.REQUIRE_WEBGPU) assert.equal(engine,'WebGPU');
  if (process.env.CPU) assert.match(engine,/^CPU/);
  assert.match(await el('manageSpeakers').innerText(),/2 speakers/);
  async function download(id) {
    const [d]=await Promise.all([p.waitForEvent('download'),el(id).click()]);
    return readFile(await d.path());
  }
  const text=await download('save');
  const audio=await download('saveRecording');
  assert.match(text.toString(),/Speaker 1[\s\S]*Speaker 2/);
  assert.match(text.toString(),/wonderful night/i);
  console.log(JSON.stringify({browser:browser.version(),engine,cold,seconds:(audio.length-44)/32000,
    firstMs:m.first-m.start,secondSpeakerMs:m.voices-m.start,updates:m.updates,
    afterStopTextMs:m.text-m.stop,afterStopAllTextMs:m.confirmed-m.stop,
    afterStopReadyMs:m.done-m.stop,model:await el('modelTime').innerText()}));
  await el('again').click();
  await el('audio').setInputFiles({name:'conversation.wav',mimeType:'audio/wav',buffer:audio});
  await waitForResult(p);
  assert.equal((await download('save')).toString(),text.toString(),'WAV produced different words, timestamps or speakers');
  // Cancel with both engines hot. A discarded take cannot publish a late
  // result, populate the local vocabulary or leave a microphone worker.
  await el('again').click();
  await el('openDictionary').click();
  await el('rememberHistory').check();
  await el('saveDictionary').click();
  const history=await p.evaluate(()=>JSON.stringify(localStorage));
  await el('record').click();
  await p.locator('#liveText p:not(.draft)').first().waitFor({timeout:30000});
  // The browser reports worker closure asynchronously after terminate().
  const active=p.workers();
  assert.ok(active.length>=3,'expected live voice, speech and reader workers');
  await Promise.all([...active.map(w=>w.waitForEvent('close',{timeout:5000})),el('cancelRecording').click()]);
  await el('record').waitFor();
  await p.waitForFunction(()=>document.querySelector('#liveText').childElementCount===0);
  assert.ok(await el('result').isHidden());
  assert.equal(await p.evaluate(()=>JSON.stringify(localStorage)),history);
  assert.equal(p.workers().length,0,'cancel left a worker');
  assert.deepEqual(errors,[]);
  console.log('Live text, two speakers, scroll control and WAV parity passed');
} finally {
  await browser?.close();
  site?.server?.close();
  await rm(dir,{recursive:true,force:true});
}

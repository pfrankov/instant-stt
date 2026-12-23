// Real Chrome tab capture. Only the microphone uses a file device. The tab
// and the microphone play different readers at alternate eight-second turns.
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from 'playwright';
import {serve} from '../scripts/serve.mjs';
import {twoReaders,waitForResult} from './browser-helpers.mjs';

const title='Instant STT test reader '+process.pid;
const dir=await mkdtemp(join(tmpdir(),'instant-stt-share-'));
const mic=join(dir,'microphone.wav');
let browser,site;
try {
  twoReaders(mic);
  const voice=await readFile(mic);
  const shared=Buffer.from(voice);
  const samples=8*16000;
  const start=44;
  assert.equal(voice.toString('ascii',36,40),'data');
  assert.equal(voice.length-start,4*samples*2);
  for(let i=0;i<4;i++)(i%2 ? voice : shared).fill(0,start+2*samples*i,start+2*samples*(i+1));
  await writeFile(mic,voice);
  site=process.argv.includes('--public')?{url:'https://pfrankov.github.io/instant-stt/'}:
    process.argv.includes('--standalone')?{url:pathToFileURL(resolve('target/instant-stt.html')).href}:
    await serve(0,{prefix:'/instant-stt/'});
  // Muting Chrome also silences the captured tab. Use a null audio output
  // instead, and only ever select the uniquely named local test tab.
  browser=await chromium.launch({channel:process.env.CHROME_CHANNEL??'chrome',
    ignoreDefaultArgs:['--mute-audio'],args:[
      '--disable-audio-output','--autoplay-policy=no-user-gesture-required',
      '--auto-select-tab-capture-source-by-title='+title,
      '--use-fake-device-for-media-stream','--use-file-for-fake-audio-capture='+mic
    ]});
  const context=await browser.newContext({locale:'en-US',colorScheme:'dark',permissions:['microphone']});
  const tab=await context.newPage();
  await tab.setContent('<title>'+title+'</title><p>Test reader</p>');
  await tab.evaluate(async b64=>{
    const audio=new AudioContext();
    const node=audio.createBufferSource();
    node.buffer=await audio.decodeAudioData(Uint8Array.fromBase64(b64).buffer);
    node.connect(audio.destination);
    await audio.resume();
    window.speak=()=>node.start();
    const clock=setInterval(()=>document.querySelector('p').textContent=String(audio.currentTime),150);
    window.stopClock=()=>clearInterval(clock);
  },shared.toString('base64'));
  const p=await context.newPage();
  const errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  p.on('request',r=>{if(r.method()!=='GET'||r.postData())errors.push(r.method());});
  await p.addInitScript(()=>{
    const devices=navigator.mediaDevices;
    const capture=devices.getDisplayMedia.bind(devices);
    devices.getDisplayMedia=async options=>{
      window.gesture=navigator.userActivation.isActive;
      window.shared=await capture(options);
      window.surface=shared.getVideoTracks()[0].getSettings().displaySurface;
      return window.shared;
    };
  });
  await p.goto(site.url);
  const el=id=>p.locator('#'+id);
  if(process.argv.includes('--warm')){
    await el('prepare').click();
    await el('modelStatus').filter({hasText:'Models saved in this browser'}).waitFor({timeout:180000});
  }
  await p.evaluate(()=>{
    const timing=window.timing={};
    document.getElementById('record').addEventListener('click',()=>timing.click=performance.now());
    new MutationObserver(()=>{
      if (!document.getElementById('finishRecording').hidden) timing.recording??=performance.now();
      if (document.getElementById('liveText').innerText.trim()) timing.text??=performance.now();
      if (!document.getElementById('liveSpeakerCount').hidden) timing.voices??=performance.now();
    }).observe(document.getElementById('recorder'),{attributes:true,childList:true,subtree:true});
  });
  await el('record').click();
  await el('finishRecording').waitFor({timeout:15000});
  assert.ok(await p.evaluate(()=>window.gesture),'Record did not request device audio during the click');
  await p.locator('#deviceAudio[aria-pressed=true]').waitFor({timeout:20000});
  assert.deepEqual(await p.evaluate(()=>{
    const video=shared.getVideoTracks()[0];
    return [surface,video.readyState,shared.getAudioTracks()[0].readyState];
  }),['browser','ended','live']);
  await tab.evaluate(()=>{stopClock();speak();});
  await el('liveText').filter({hasText:/wonderful night/i}).waitFor({timeout:30000});
  await el('liveSpeakerCount').filter({hasText:'2 speakers'}).waitFor({timeout:30000});
  await el('liveText').filter({hasText:/utterly alone/i}).waitFor({timeout:12000});
  await el('recordTime').filter({hasText:/00:(2[6-9]|3\d)/}).waitFor({timeout:20000});
  if(process.env.EVIDENCE){
    await mkdir(process.env.EVIDENCE,{recursive:true});
    await p.screenshot({path:join(process.env.EVIDENCE,'two-sources.png')});
  }
  // Ending the shared tab must not finish or pause the microphone.
  await tab.close();
  await p.locator('#deviceAudio[data-state=off]').waitFor({timeout:6000});
  const tick=await el('recordTime').innerText();
  await p.waitForFunction(before=>document.getElementById('recordTime').innerText!==before,tick,{timeout:3000});
  const times=await p.evaluate(()=>({
    micMs:Math.round(timing.recording-timing.click),
    firstWordsMs:Math.round(timing.text-timing.recording),
    speakersMs:Math.round(timing.voices-timing.recording)
  }));
  assert.ok(times.firstWordsMs>0 && times.speakersMs>0);
  console.log('Device test timings',JSON.stringify(times));
  await el('finishRecording').click();
  await waitForResult(p,{timeout:90000});
  assert.ok(await p.evaluate(()=>shared.getTracks().every(t=>t.readyState==='ended')));
  assert.match(await el('manageSpeakers').innerText(),/2 speakers/);
  async function save(id){
    const [download]=await Promise.all([p.waitForEvent('download'),el(id).click()]);
    return readFile(await download.path());
  }
  const text=await save('save');
  const wav=await save('saveRecording');
  assert.equal(wav.toString('ascii',0,4),'RIFF');
  assert.equal(wav.readUInt16LE(22),1);
  assert.equal(wav.readUInt32LE(24),16000);
  assert.equal(wav.readUInt16LE(34),16);
  assert.match(text.toString(),/wonderful night[\s\S]*utterly alone/i);
  await el('again').click();
  await el('audio').setInputFiles({name:'mixed.wav',mimeType:'audio/wav',buffer:wav});
  await waitForResult(p);
  assert.equal((await save('save')).toString(),text.toString());
  assert.deepEqual(errors,[]);
  console.log('Live microphone and Chrome tab, two readers, video stopped, mixed mono WAV and TXT parity passed');
} finally {
  await browser?.close();
  site?.server?.close();
  await rm(dir,{recursive:true,force:true});
}

// Control the optional picker independently of Chrome's real audio graph.
// No OS capture source or physical microphone is opened in this test.
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';
import {twoReaders,waitForResult} from './browser-helpers.mjs';
import {serve} from '../scripts/serve.mjs';

const dir=await mkdtemp(join(tmpdir(),'instant-stt-picker-'));
let browser,site;
try {
  const file=join(dir,'mic.wav');
  twoReaders(file);
  site=await serve(0,{prefix:'/instant-stt/'});
  browser=await chromium.launch({channel:process.env.CHROME_CHANNEL??'chrome',args:[
    '--mute-audio','--use-fake-device-for-media-stream','--use-file-for-fake-audio-capture='+file
  ]});
  const p=await browser.newPage({locale:'en-US',permissions:['microphone'],viewport:{width:360,height:740}});
  const errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  const el=id=>p.locator('#'+id);
  const state=expected=>p.locator('#deviceAudio[data-state="'+expected+'"]').waitFor();
  await p.addInitScript(()=>{
    const devices=navigator.mediaDevices;
    const microphone=devices.getUserMedia.bind(devices);
    devices.getUserMedia=async options=>{
      const stream=await microphone(options);
      window.mic=stream.getAudioTracks()[0];
      return stream;
    };
    devices.getDisplayMedia=()=>{
      window.picker=Promise.withResolvers();
      return picker.promise;
    };
    window.share=audio=>{
      const canvas=document.createElement('canvas');
      const stream=canvas.captureStream(0);
      window.video=stream.getVideoTracks()[0];
      if(audio) {
        window.extra=mic.clone();
        stream.addTrack(extra);
      }
      picker.resolve(stream);
    };
  });
  await p.goto(site.url);
  await el('record').click();
  await state('pending');
  await el('liveText').filter({hasText:/wonderful night/i}).waitFor();
  await p.evaluate(()=>picker.reject(new DOMException('Permission denied','NotAllowedError')));
  await state('off');
  assert.ok(await el('problem').isHidden());
  await el('deviceAudio').click();
  await p.evaluate(()=>share(false));
  await state('off');
  assert.equal(await p.evaluate(()=>video.readyState),'ended');
  await el('pauseRecording').click();
  await el('deviceAudio').click();
  await p.evaluate(()=>share(true));
  await state('on');
  assert.deepEqual(await p.evaluate(()=>[video.readyState,mic.enabled,extra.enabled]),['ended',false,false]);
  await el('pauseRecording').click();
  assert.deepEqual(await p.evaluate(()=>[mic.enabled,extra.enabled]),[true,true]);
  await el('deviceAudio').click();
  await state('off');
  assert.deepEqual(await p.evaluate(()=>[mic.readyState,extra.readyState]),['live','ended']);
  await el('deviceAudio').click();
  await p.evaluate(()=>share(true));
  await state('on');
  await el('cancelRecording').click();
  await el('record').waitFor();
  assert.ok(await p.evaluate(()=>[mic,extra,video].every(t=>t.readyState==='ended')));
  await el('record').click();
  await state('pending');
  await el('cancelRecording').click();
  await el('record').waitFor();
  await p.evaluate(()=>share(false));
  assert.equal(await p.evaluate(()=>video.readyState),'ended');
  await p.evaluate(()=>{navigator.mediaDevices.getDisplayMedia=undefined;});
  await el('record').click();
  await el('liveText').filter({hasText:/wonderful night/i}).waitFor();
  assert.ok(await el('deviceAudio').isHidden());
  await el('finishRecording').click();
  await waitForResult(p);
  assert.match(await el('text').innerText(),/wonderful night/i);
  assert.equal(await p.evaluate(()=>mic.readyState),'ended');
  assert.deepEqual(errors,[]);
  console.log('Pending, denied, no audio, pause, reconnect, cancel, late grant and unsupported capture passed');
} finally {
  await browser?.close();
  site?.server.close();
  await rm(dir,{recursive:true,force:true});
}

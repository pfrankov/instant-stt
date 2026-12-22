import {clock} from './export.js';
import {strings} from './i18n.js';
import {maxWaveSamples, waveRate} from './soundtrack.js';
import {LiveAudio,micBlock} from './live-audio.js';

// This function is a self-contained AudioWorklet module. A data URL also
// works from the standalone file, with no additional request or object URL.
function installCapture(size) {
  registerProcessor('capture',class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.block=new Float32Array(size);
      this.used=0;
      this.port.onmessage=({data})=>{
        this.paused=data==='pause';
        if (data==='resume') return;
        if (this.used) this.port.postMessage(this.block.subarray(0,this.used),[this.block.buffer]);
        if (this.paused) {
          this.used=0;
          this.block=new Float32Array(size);
          this.port.postMessage('paused');
        } else {
          this.done=true;
          this.port.postMessage(null);
        }
      };
    }
    process([input]) {
      if (this.done) return false;
      if (this.paused) return true;
      const samples=input[0];
      if (!samples) return true;
      for (let i=0;i<samples.length;i++) {
        this.block[this.used++]=samples[i];
        if (this.used===this.block.length) {
          this.port.postMessage(this.block,[this.block.buffer]);
          this.block=new Float32Array(size);
          this.used=0;
        }
      }
      return true;
    }
  });
}

const stopTracks=stream=>stream?.getTracks().forEach(track=>{
  if (track.readyState!=='ended') track.stop();
});

// The browser resamples once, before delivering mono frames to the worklet.
// Only the last couple of seconds stay in a mutable JS buffer. The completed
// recording is a normal seekable PCM file, including for a second ASR pass.
async function capture({signal, onReady, onLevel}) {
  signal.throwIfAborted();
  if (!isSecureContext || !navigator.mediaDevices?.getUserMedia ||
      !globalThis.AudioContext || !globalThis.AudioWorkletNode) throw Error('unavailable');
  const context=new AudioContext({sampleRate:waveRate});
  let stream,track,source,worklet,finished=false,closing=false,watchdog,warning;
  const audio=new LiveAudio();
  const visibility=()=>{
    audio.previewEnabled=!document.hidden;
    if (audio.previewEnabled && audio.length) onLevel(audio.length/waveRate);
  };
  const {promise,resolve,reject}=Promise.withResolvers();
  const cancel=()=>{
    stopTracks(stream);
    reject(signal.reason);
  };
  const finish=()=>{
    if (closing) return;
    closing=true;
    worklet.port.postMessage('stop');
    stopTracks(stream);
    // The rendering thread can already be suspended after device loss.
    watchdog=setTimeout(resolve,1000);
  };
  signal.addEventListener('abort',cancel,{once:true});
  try {
    if (context.sampleRate!==waveRate || !context.audioWorklet) throw Error('unavailable');
    const permission=navigator.mediaDevices.getUserMedia({audio:{channelCount:1},video:false}).then(input=>{
      // The user may answer the browser prompt after cancelling in the app.
      if (finished || signal.aborted) stopTracks(input);
      else stream=input;
    });
    const url='data:text/javascript,'+encodeURIComponent('('+installCapture.toString()+')('+micBlock+')');
    const setup=Promise.all([permission,context.resume(),context.audioWorklet.addModule(url)]);
    await Promise.race([setup,promise]);
    signal.throwIfAborted();
    track=stream.getAudioTracks()[0];
    // Permission can arrive after the OS has interrupted audio. Recheck
    // both ends of the graph before describing it as recording.
    if (context.state!=='running' || track?.readyState!=='live' || track.muted) throw Error('device');
    source=context.createMediaStreamSource(stream);
    // No output or connection to the speakers. The microphone cannot echo.
    worklet=new AudioWorkletNode(context,'capture',{
      numberOfOutputs:0,channelCount:1,channelCountMode:'explicit'
    });
    worklet.port.onmessage=({data})=>{
      if (!data) return resolve();
      if (data==='paused') return audio.flush();
      if (audio.length+data.length>maxWaveSamples) {
        warning=strings.recordingLimit;
        return resolve();
      }
      audio.write(data);
      if (!audio.previewEnabled) return;
      let peak=0;
      for (let i=0;i<data.length;i++) peak=Math.max(peak,Math.abs(data[i]));
      onLevel(audio.length/waveRate,peak);
    };
    const interrupt=()=>{
      if (closing || signal.aborted) return;
      warning=strings.interruptedMic;
      if (context.state==='running') finish();
      else resolve();
    };
    track.onended=interrupt;
    track.onmute=()=>{
      if (track.enabled) interrupt();
    };
    // A system interruption can stop audio delivery even while the input
    // track is still live. The Pause control never suspends the context.
    context.onstatechange=()=>{
      if (context.state==='interrupted' || context.state==='suspended') interrupt();
    };
    // A failed processor cannot flush the tail. Keep every block that
    // already arrived, even when the network or recognizer is unavailable.
    worklet.onprocessorerror=worklet.port.onmessageerror=()=>{
      warning=strings.interruptedMic;
      resolve();
    };
    source.connect(worklet);
    document.addEventListener('visibilitychange',visibility);
    visibility();
    onReady({audio,finish,pause(paused) {
      if (closing) return;
      if (!paused && track.muted) return interrupt();
      track.enabled=!paused;
      worklet.port.postMessage(paused?'pause':'resume');
    }});
    await promise;
    signal.throwIfAborted();
    if (audio.length<2560) throw Error(warning?'device':'short');
    return {wave:audio.finish(),warning};
  } finally {
    finished=true;
    document.removeEventListener('visibilitychange',visibility);
    clearTimeout(watchdog);
    signal.removeEventListener('abort',cancel);
    context.onstatechange=null;
    if (track) track.onended=track.onmute=null;
    stopTracks(stream);
    source?.disconnect();
    if (worklet) {
      worklet.port.onmessage=worklet.port.onmessageerror=worklet.onprocessorerror=null;
      worklet.port.close();
    }
    if (context.state!=='closed') await context.close();
  }
}

const $=id=>document.getElementById(id);

function warnIfLeaving(event) {
  event.preventDefault();
  event.returnValue=true;
}

function recordingName(date) {
  const pair=n=>String(n).padStart(2,'0');
  const day=[date.getFullYear(),pair(date.getMonth()+1),pair(date.getDate())].join('-');
  const time=[date.getHours(),date.getMinutes(),date.getSeconds()].map(pair).join('.');
  return strings.recordingName+' '+day+' '+time+'.wav';
}

function microphoneError(error) {
  if (error.name==='NotAllowedError' || error.name==='SecurityError') return strings.deniedMic;
  if (error.message==='unavailable' || error.name==='NotSupportedError') return strings.unavailableMic;
  if (error.message==='short') return strings.shortMic;
  return strings.noMicrophone;
}

// A take starts only after permission and a usable audio graph.
export async function recordVoice(signal,languageName,onStart) {
  const finish=$('finishRecording');
  const pause=$('pauseRecording');
  $('problem').hidden=true;
  $('recordStatus').textContent=strings.requestingMic;
  $('recordLanguage').textContent='';
  $('recordTime').textContent='00:00';
  $('recordMeter').hidden=finish.hidden=true;
  $('recorder').hidden=false;
  $('choose').classList.add('capturing');
  $('cancelRecording').focus({preventScroll:true});
  let started,settle;
  const meter=$('recordWave');
  const peaks=Array(40).fill(0);
  function onLevel(seconds,peak) {
    const time=clock(seconds);
    if (time!==$('recordTime').textContent) $('recordTime').textContent=time;
    if (peak===undefined) return;
    const height=Math.min(25,Math.round(32*Math.sqrt(peak)));
    if (meter.hasAttribute('d') && peaks.every(h=>h===height)) return;
    peaks.shift();
    peaks.push(height);
    meter.setAttribute('d',peaks.map((h,i)=>'M'+(3+i*6)+' '+(28-h)+'v'+(2*h+.1)).join(''));
  }
  try {
    const {wave,warning}=await capture({signal,onLevel,onReady(controls){
      started=new Date();
      window.addEventListener('beforeunload',warnIfLeaving);
      $('recordLanguage').textContent=languageName;
      $('recordMeter').hidden=finish.hidden=false;
      finish.disabled=pause.disabled=false;
      let paused=false;
      function renderPause() {
        $('recorder').classList.toggle('paused',paused);
        $('recordStatus').textContent=paused?strings.recordingPaused:strings.recording;
        pause.title=paused?strings.resumeRecording:strings.pauseRecording;
        pause.setAttribute('aria-label',pause.title);
        pause.querySelector('use').setAttribute('href',paused?'#icon-play':'#icon-pause');
      }
      renderPause();
      pause.onclick=()=>{
        paused=!paused;
        controls.pause(paused);
        renderPause();
      };
      finish.onclick=()=>{
        finish.disabled=pause.disabled=true;
        controls.finish();
      };
      onLevel(0,0);
      finish.focus({preventScroll:true});
      settle=onStart(controls.audio);
    }});
    if (!signal.aborted) {
      const file=new File([wave],recordingName(started),{type:wave.type,lastModified:started.getTime()});
      finish.disabled=pause.disabled=true;
      $('recordStatus').textContent=strings.finishingRecording;
      $('recorder').classList.add('paused');
      await settle();
      signal.throwIfAborted();
      return {file,warning};
    }
  } catch (error) {
    if (!signal.aborted) {
      $('problem').textContent=microphoneError(error);
      $('problem').hidden=false;
    }
  } finally {
    window.removeEventListener('beforeunload',warnIfLeaving);
    finish.onclick=pause.onclick=null;
    $('recorder').hidden=true;
    $('choose').classList.remove('capturing');
    meter.removeAttribute('d');
    $('recordStatus').textContent='';
  }
}

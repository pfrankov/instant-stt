import {InferenceTime} from '../compute.js';
import {stream} from '../audio-worker.js';
import {microphoneInput} from './microphone.js';
import {acousticWindows,recognizeWindows} from './windows.js';
import {outputFor,paragraphs} from './output.js';

export async function transcribe(data,open){
  const {live,language,previews,previous}=data;
  const audio=live?null:await stream(data.audioPorts);
  try{
    const first=await audio?.next_window();
    const total=audio?.duration;
    if(audio){
      if(!first)throw Error('Empty recording');
      self.postMessage({type:'opened',total});
      audio.prefetch(6);
    }
    const {engine,frequency}=await open();
    engine.configure(data.spelling?.terms??'',language);
    const settings=()=>({backend:engine.backend,fallback:engine.fallback,cpuWorkers:engine.backend==='CPU'?1:0});
    const format=outputFor(engine.pieces,data,frequency);
    self.postMessage({type:'ready',total,...settings()});
    const started=performance.now();
    const time=new InferenceTime();
    let duration=0;
    function publish(tokens,start,end,levels,processedSeconds,batchEnd) {
      const now=performance.now();
      const part=format(tokens,start,end);
      time.add(now,performance.now());
      time.retireBefore(now);
      duration=end;
      self.postMessage({type:'segment',...part,total,...settings(),levels,processedSeconds,batchEnd,computeMs:time.ms,
        refinementProgress:previous?end/previous.at(-1).end:undefined},[levels.buffer]);
    }
    const cuts=paragraphs(engine.pieces,previous,publish);
    const source=live?microphoneInput(data,engine,format,time,cuts,()=>duration):audio;
    const accept=live?()=>{}:cuts.accept;
    const review=data.beam>1;
    const windows=acousticWindows(source,first,accept,{review,context:review?30:50});
    await recognizeWindows(windows,engine,time,data.beam,live,cuts);
    if(!duration)throw Error('Empty recording');
    self.postMessage({type:'complete',duration,computeMs:time.ms,
      elapsedMs:performance.now()-started,...settings()});
  }finally{
    audio?.free();
    live?.close();
  }
}

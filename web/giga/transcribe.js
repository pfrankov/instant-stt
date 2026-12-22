import {InferenceTime} from '../compute.js';
import {stream} from '../audio-worker.js';
import {microphoneInput} from './microphone.js';
import {acousticWindows} from './windows.js';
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
    function publish(tokens,start,end,levels,processedSeconds) {
      const now=performance.now();
      const part=format(tokens,start,end);
      time.add(now,performance.now());
      time.retireBefore(now);
      duration=end;
      self.postMessage({type:'segment',...part,total,...settings(),levels,processedSeconds,computeMs:time.ms,
        refinementProgress:previous?end/previous.at(-1).end:undefined},[levels.buffer]);
    }
    const cuts=paragraphs(engine.pieces,previous,publish);
    const source=live?microphoneInput(data,engine,format,time,cuts,()=>duration):audio;
    const accept=live?()=>{}:cuts.accept;
    const review=data.beam>1;
    let size=1,rows=[],index=0;
    for await(const row of acousticWindows(source,first,accept,{review,context:review?30:50})){
      rows.push(row);
      if(!row.final && rows.length<size)continue;
      // The preview window is followed by groups of four. A microphone
      // receives them one at a time and saves the same recurrent state.
      const mode=live?(index===0||index%4===1?2:1):0;
      const result=await engine.recognize(rows,time,data.beam,mode);
      cuts.append(result,row.end,row.final);
      rows=[];
      index++;
      size=live||engine.backend==='CPU'?1:size===1?4:Math.min(size*4,review?16:32);
    }
    if(!duration)throw Error('Empty recording');
    self.postMessage({type:'complete',duration,computeMs:time.ms,
      elapsedMs:performance.now()-started,...settings()});
  }finally{
    audio?.free();
    live?.close();
  }
}

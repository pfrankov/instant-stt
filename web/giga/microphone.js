// The file decoder and the microphone must produce the same audio, including
// the quiet cuts used by the editor. Drafts can be shorter. They never commit
// predictor state, teach the ranker or relabel an earlier speaker.
import {liveReader,micBlock} from '../live-audio.js';
import {FeatureExtractor} from '../runtime.js';
import {waveLevels} from '../audio-worker.js';

const hz=16000, lookahead=22*hz;
export function microphoneInput(data,engine,format,time,cuts,confirmed){
  const read=liveReader(data.live);
  const pending=new Float32Array(46*hz);
  let origin=0,samples=0,done=false,next=2560;
  const frozen=new Map();

  async function update(){
    const begin=Math.round(confirmed()*hz);
    let cursor=begin;
    const segments=[];
    const before=performance.now();
    while(samples-cursor>=2560){
      const remaining=samples-cursor;
      const complete=remaining>=8*hz;
      const known=complete&&frozen.get(cursor);
      if(known){
        segments.push(known);
        cursor=Math.round(known.end*hz);
        continue;
      }
      const pcm=pending.subarray(cursor-origin,cursor-origin+Math.min(8*hz,remaining));
      const length=complete?FeatureExtractor.cut(pcm,data.language,true):remaining;
      const tokens=await engine.single(pcm.subarray(0,length),time);
      const cues=format(tokens.map(t=>({...t,frame:t.frame+cursor/640})),cursor/hz,(cursor+length)/hz,true);
      cues.backend=engine.backend;
      if(complete)frozen.set(cursor,cues);
      segments.push(cues);
      cursor+=length;
    }
    if(segments.length)self.postMessage({type:'partial',segments});
    const cost=Math.ceil((performance.now()-before)*hz/1000);
    next=Math.max(micBlock,Math.min(3*hz,Math.ceil(cost/.3),Math.ceil(1.8*cost)+micBlock));
  }

  return {
    prefetch(){},
    async take(wanted){
      if(done)return;
      // The active region contains at most one unconfirmed paragraph plus
      // the new acoustic window. Keep a carry only until its words commit.
      const first=Math.round(confirmed()*hz);
      if(first>origin){
        pending.copyWithin(0,first-origin,samples-origin);
        origin=first;
        for(const key of frozen.keys())if(key<origin)frozen.delete(key);
      }
      const start=samples;
      const until=start+wanted;
      if(until-origin>pending.length)throw Error('Microphone window overflow');
      while(!done && samples<until){
        const limit=until-samples;
        const minimum=data.previews?Math.min(until,samples+next):until;
        const packet=await read(minimum,samples,limit,true);
        if(packet.pcm?.length){
          pending.set(packet.pcm,samples-origin);
          samples+=packet.pcm.length;
        }
        done=packet.ended&&samples===packet.samples;
        if(!done && samples<until && data.previews && samples-origin>=2560)await update();
      }
      while(cuts.samples<samples && (done||samples-cuts.samples>=lookahead)){
        const offset=cuts.samples-origin;
        const pcm=pending.subarray(offset,Math.min(samples-origin,offset+lookahead));
        const length=FeatureExtractor.cut(pcm,data.language,false);
        const part=pcm.subarray(0,length);
        cuts.accept({pcm:part,levels:waveLevels(part)},cuts.samples);
      }
      if(start===samples)return;
      return {pcm:pending.subarray(start-origin,samples-origin)};
    }
  };
}

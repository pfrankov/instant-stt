// 320-point FFT, 160-sample hop, 4x subsampling. Only central encoder
// frames reach the decoder. Left positions must stay even for stage two.
const rate=16000, step=640, hop=160, width=625;
export const framesFor=n=>Math.ceil((Math.floor(n/hop)-1)/4);
export function singleWindow(pcm){
  if(pcm.length<320 || framesFor(pcm.length)>width)throw Error('Invalid speech window');
  const frames=Math.floor(pcm.length/hop)-1;
  const end=Math.ceil(frames/4);
  return {start:0,end,left:0,right:end,frames,pcm:pcm.subarray(0,(frames+1)*hop)};
}

// Files and microphones share the same streaming grid, independent of
// the final duration. Only review can rebalance its analysis windows.
export async function* acousticWindows(audio,first,accept,{context=50,review=false}={}){
  if(!Number.isInteger(context)||context<0||context>200)throw Error('Invalid acoustic context');
  const span=review?width-context*2-1:500;
  const hint=framesFor(Math.round(audio.duration*rate));
  const total=review&&Number.isSafeInteger(hint)&&hint>0?hint:0;
  const count=total<=width?1:Math.ceil(total/span);
  let length=0,done=false,origin=0,raw=new Float32Array(0);
  let left=0,index=0;
  audio.prefetch(6);
  for(;;){
    const from=Math.floor(Math.max(0,left-context)/2)*2;
    const keep=from*step;
    const predicted=++index<count?Math.floor(total*index/count):0;
    const right=predicted>left?predicted:left+span;
    // Leave room for a complete last hop, even when duration is unknown.
    const need=(predicted||!review?right+context:from+width)*step+hop;
    while(!done && length<need){
      const part=first??await (audio.take?audio.take(need-length):audio.next_window());
      first=undefined;
      if(!part){done=true;break;}
      const {pcm}=part;
      if(!(pcm instanceof Float32Array)||!pcm.length||pcm.length>24*rate)throw Error('Invalid PCM block');
      accept(part,length);
      const next=new Float32Array(length-keep+pcm.length);
      next.set(raw.subarray(keep-origin));
      next.set(pcm,length-keep);
      raw=next;
      origin=keep;
      length+=pcm.length;
    }
    const n=Math.floor(length/hop)-1;
    const totalFrames=Math.ceil(n/4);
    if(done && left>=totalFrames) break;
    const tail=done && (index>=count || totalFrames!==total) && totalFrames-from<=width;
    const end=tail?totalFrames:Math.min(right,totalFrames);
    const frames=Math.min((end+context)*4,n)-from*4;
    const pcm=raw.subarray(keep-origin,keep-origin+(frames+1)*hop);
    if(frames<1 || Math.ceil(frames/4)>width || end<=left || pcm.length!==(frames+1)*hop)
      throw Error('Incomplete acoustic context');
    yield {start:left,end,left:left-from,right:end-from,frames,pcm,final:done&&end===totalFrames};
    if(done && end===totalFrames)break;
    left=end;
  }
}

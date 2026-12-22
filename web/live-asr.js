import {liveReader,micBlock} from './live-audio.js';
import {waveRate} from './soundtrack.js';
import {fileWindowSeconds} from './parallelism.js';
import {wordBreak} from './speaker-text.js';

const lookahead=2*waveRate;
const full=fileWindowSeconds*waveRate;
const draftSpan=6*waveRate+lookahead;
const joinedSpan=14*waveRate+lookahead;

// A draft may retain words heard with extra right context. Its clipped
// text is display-only and must never seed the final decoder or dictionary.
export function previewPrefix(part,end) {
  const n=part.words.findIndex(w=>w.start>=end);
  const to=n<0 ? part.text.length : n ? wordBreak(part,n) : 0;
  const words=(n<0 ? part.words : part.words.slice(0,n)).map(w=>({...w,end:Math.min(w.end,end)}));
  return {...part,text:part.text.slice(0,to).trimEnd(),words,end};
}

// Only commit after the file reader would make exactly the same cut.
export async function liveSpeech(port,{cut,infer,commit,preview}) {
  const read=liveReader(port);
  const buffer=new Float32Array(full+lookahead);
  let start=0, used=0, minimum=preview ? 2560 : buffer.length, cached=[];
  try {
    for (;;) {
      const {pcm,samples,ended}=await read(minimum,start+used,buffer.length-used,true);
      buffer.set(pcm,used);
      used+=pcm.length;
      const final=ended && start+used===samples;
      if (!final && used<2560) continue;
      const complete=used===buffer.length;
      // A pause can wake the reader early. If nobody consumes drafts,
      // keep buffering until the next immutable cut or the end of the take.
      if (!preview && !complete && !final) continue;
      const before=performance.now();
      const parts=[];
      let offset=0;
      do {
        const at=start+offset,left=used-offset;
        const prior=cached.find(item=>item.at===at);
        // Revisit the short cuts once with more context. When the quiet
        // point also wins at 20 s this work can supply the final window.
        const span=offset===0 && left>=joinedSpan ? joinedSpan : draftSpan;
        const draft=!complete && !final && left>=span;
        if (draft && prior?.span===span) {
          parts.push(prior);
          offset+=prior.length;
          continue;
        }
        const length=draft ? cut(buffer.subarray(offset,offset+span),true) :
          left>=2560 && left<=full ? left : cut(buffer.subarray(offset,used),false);
        if (draft && prior?.cues && prior.length>=length+.6*waveRate) {
          const cues=previewPrefix(prior.cues,(at+length)/waveRate);
          parts.push({at,length,cues,span});
        } else {
          const exact=prior?.length===length ? prior.part : undefined;
          const part=exact ?? await infer(buffer.subarray(offset,offset+length));
          if (complete || final) commit(part);
          else parts.push({at,length,part,span:draft?span:0});
        }
        offset+=length;
      } while (!complete && offset<used);
      if (final && offset===used) return;
      if (complete) {
        // A later draft may still start on this same audio clock.
        start+=offset;
        buffer.copyWithin(0,offset,used);
        used-=offset;
        cached=cached.filter(item=>item.at>=start);
        minimum=start+(preview ? used : buffer.length);
      } else {
        cached=parts;
        preview(parts);
        // Budget roughly 30% of audio time for rapid updates. Slower
        // devices get another chance after one block plus 1.8 passes.
        const cost=Math.ceil((performance.now()-before)*waveRate/1000);
        const next=Math.max(micBlock,Math.min(3*waveRate,Math.ceil(cost/.3),Math.ceil(1.8*cost)+micBlock));
        minimum=start+Math.min(buffer.length,used+next);
      }
    }
  } finally {
    port.close();
  }
}

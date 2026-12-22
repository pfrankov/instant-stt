import {maxWaveSamples, playbackWave, waveRate, writePCM16} from './soundtrack.js';

export const micBlock=2048; // 128 ms at 16 kHz
const block=32768;
// Two 64 ms measurements fit in the existing capture message. Shorter
// measurements fluctuate considerably on low-frequency room noise.
const frame=micBlock/2;

// Audio is always stored. Only defer a provisional pass while the recent
// signal resembles steady background sound. Compare power and short-term
// changes at three scales, including a quiet voice on top of a fan.
class Activity {
  power=0;
  slope=0;
  low=0;
  middle=0;
  until=0;
  audible=0;

  // Each group of eight gives a low-frequency sum and a difference
  // between halves. No FFT, allocations or model inference on this path.
  observe(pcm,from,to,base) {
    for (let end=from-from%frame+frame;end<=to;end+=frame) {
      let power=0,slope=0,low=0,middle=0,peak=0,prev=pcm[end-frame];
      for (let i=end-frame;i<end;i+=8) {
        let a=0,b=0;
        for(let j=i;j<i+8;j++){
          const v=pcm[j], d=v-prev;
          peak=Math.max(peak,Math.abs(v));
          power+=v*v;
          slope+=d*d;
          if(j-i<4)a+=v;else b+=v;
          prev=v;
        }
        low+=(a+b)*(a+b);
        middle+=(a-b)*(a-b);
      }
      // Dither and filtered hiss can change the band ratios even below
      // -66 dBFS peak. Still admit quiet voiced onsets when successive
      // differences carry less than one eighth of the signal power.
      if (!power || (peak<16 && 8*slope>=power)) {
        this.power=this.slope=this.low=this.middle=0;
        // Keep one more mic block of context after speech ends.
        this.until=Math.min(this.until,base+end+micBlock-frame);
        continue;
      }
      this.audible=base+end;
      // Always follow loud signals. For quieter sound, keep listening
      // through the last syllable and 384 ms of its trailing context.
      if (power>1024*1024*frame || changed(power,this.power,1.4) ||
          changed(slope,this.slope,1.5) || changed(low,this.low,1.45) ||
          changed(middle,this.middle,1.7)) this.until=this.audible+3*micBlock;
      this.power=smooth(this.power,power);
      this.slope=smooth(this.slope,slope);
      this.low=smooth(this.low,low);
      this.middle=smooth(this.middle,middle);
    }
  }
}

function changed(x,prev,ratio) {
  return x>prev*ratio || x*ratio<prev;
}
function smooth(prev,x){
  return prev===0 ? x : prev+(x-prev)*(x>prev ? .125 : .6);
}

// Append-only, mono 16 kHz. The download is also the backing store for both
// consumers. A late model or a suspended tab cannot build a queue of messages.
export class LiveAudio {
  #parts=[];
  #pending=new Int16Array(block);
  #samples=0;
  #revision=0;
  #previewEnabled=true;
  #waiting=new Set();
  #wave;
  #activity=new Activity();

  get length() { return this.#samples; }
  get wave() { return this.#wave; }
  get previewEnabled() { return this.#previewEnabled; }
  set previewEnabled(value) {
    if (value===this.#previewEnabled) return;
    this.#previewEnabled=value;
    if (value) this.flush();
  }

  write(pcm) {
    if (this.#wave) throw Error('Recording is closed');
    if (!(pcm instanceof Float32Array)) throw new TypeError('Expected mono Float32 PCM at 16 kHz');
    if (this.length+pcm.length>maxWaveSamples) throw new RangeError('Recording exceeds the WAV limit');
    for (let offset=0; offset<pcm.length;) {
      const start=this.length%block;
      const count=Math.min(block-start,pcm.length-offset);
      writePCM16(this.#pending.subarray(start),pcm.subarray(offset,offset+count));
      this.#activity.observe(this.#pending,start,start+count,this.length-start);
      this.#samples+=count;
      offset+=count;
      if (start+count===block) this.#parts.push(new Blob([this.#pending]));
    }
    this.#notify();
  }

  flush() {
    if (!this.length || this.#wave) return;
    this.#revision++;
    this.#notify();
  }

  finish() {
    if (!this.#wave) {
      const n=this.length%block;
      if (n) this.#parts.push(new Blob([this.#pending.subarray(0,n)]));
      this.#wave=playbackWave(this.#parts);
      this.#parts=[];
      this.#pending=null;
      this.#notify();
    }
    return this.#wave;
  }

  #notify() {
    for (const send of this.#waiting) send();
  }

  #slice(from,end) {
    if (this.#wave) return this.#wave.slice(44+from*2,44+end*2);
    const tail=this.#parts.length*block;
    if (from>=tail) return new Blob([this.#pending.subarray(from-tail,end-tail)]);
    const index=Math.floor(from/block);
    const parts=this.#parts.slice(index,Math.ceil(end/block));
    if (end>this.#parts.length*block) parts.push(this.#pending.subarray(0,end%block));
    return new Blob(parts).slice((from%block)*2,(from%block+end-from)*2);
  }

  // One outstanding range per worker. Wake on enough audio, pause or EOF.
  connect(previews=true) {
    const {port1,port2}=new MessageChannel();
    let last=0,revision=0,request;
    const send=()=>{
      const {minimum,from,limit,waitForSound}=request;
      const forced=revision!==this.#revision;
      // Steady nonzero input can mask a quiet voice. Recheck it every
      // two seconds for text and every eight for speaker grouping.
      const review=(waitForSound ? 2 : 8)*waveRate;
      const preview=previews && this.#previewEnabled &&
        (forced || this.#activity.until>last || this.#activity.audible-last>=review);
      if (!this.#wave && ((!forced && this.length<minimum) ||
          (waitForSound && !preview && this.length<from+limit))) return;
      this.#waiting.delete(send);
      const samples=this.length;
      if (minimum) {
        if (preview) last=limit ? Math.min(samples,from+limit) : samples;
        revision=this.#revision;
      }
      const block=limit ? this.#slice(from,Math.min(samples,from+limit)) : null;
      port1.postMessage({block,samples,preview,ended:Boolean(this.#wave)});
    };
    port1.onmessage=({data})=>{
      request=data;
      this.#waiting.add(send);
      send();
    };
    const close=()=>{
      this.#waiting.delete(send);
      port1.close();
    };
    return {port:port2,close};
  }
}

export function liveReader(port) {
  return async (minimum,from,limit,waitForSound=false)=>{
    const {block,samples,ended,preview}=await new Promise((resolve,reject)=>{
      port.onmessage=({data})=>resolve(data);
      port.onmessageerror=()=>reject(Error('Invalid audio block'));
      port.postMessage({minimum,from,limit,waitForSound});
    });
    if (!block) return {samples,ended,preview};
    const raw=new Int16Array(await block.arrayBuffer());
    const pcm=new Float32Array(raw.length);
    for (let i=0;i<raw.length;i++) pcm[i]=raw[i]/32768;
    return {samples,ended,pcm};
  };
}

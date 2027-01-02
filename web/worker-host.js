import {packets, features, readVoices} from './audio-worker.js';
import {voiceModel, liveVoiceReader} from './voice-worker.js';
import {localFile, readAhead} from './read-ahead.js';

export function fail(error) {
  self.postMessage({type:'error',message:error.message || String(error)});
}

export function excerptReader(file,size) {
  // Demuxers jump between headers, seek points and nearby packets. Bound
  // the total work even on unindexed media and avoid large speculative reads.
  let remaining=20*1024*1024, reads=0;
  const source=localFile(file,size);
  return readAhead(size,(a,b)=>{
    remaining-=b-a;
    if (remaining<0 || ++reads>320) throw Error('No nearby audio seek point');
    return source.read(a,b);
  },false,64*1024);
}

// The selected worker owns one speech engine. Both engines share the same
// demuxer, PCM transport and speaker analysis protocol.
export function listen({run,warmup,alternatives,assist,activate,pncWorker}) {
  const tasks = new Map([
    ['alternatives',alternatives], ['warmup',warmup],
    ['cpu-helper',assist], ['packets',packets], ['features',features],
    ['voice-model',voiceModel], ['voice-reader',readVoices], ['live-voices',liveVoiceReader]
  ]);
  if(pncWorker) tasks.set('pnc-model',pncWorker);
  self.onmessage=({data})=>{
    if(data.type==='activate')return activate?.();
    if(typeof WebAssembly.Suspending!=='function'||typeof WebAssembly.promising!=='function'){
      return fail(Error('Требуется браузер с поддержкой WebAssembly JSPI. Обновите браузер и повторите попытку.'));
    }
    (tasks.get(data.type) ?? run)(data).catch(fail);
  };
}

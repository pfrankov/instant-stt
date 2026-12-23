import { cacheState, modelFor, preloadRanking, prepareWeight } from './models.js';
import { speechLead } from './parallelism.js';
import { prepareRuntime } from './resource.js';
import { voiceModels } from './voice-models.js';
import {rankModelFor} from './rank-models.js';

// The displayed size is the complete transcription download. The picker
// starts only speech and ranking. The reader requests search independently.
function filesFor(code,backend) {
  return [modelFor(code,backend), rankModelFor(code), ...voiceModels].filter(Boolean);
}

const size = file => file.archiveSize ?? file.size;

export async function fileModelState(code,backend) {
  const files = filesFor(code,backend);
  const states = await Promise.all(files.map(f => cacheState(f.archiveSha256 ?? f.sha256)));
  const missing = files.filter((_,i)=>states[i] === 'missing');
  return {
    speech:states[0],
    session:states.includes('session'),
    bytes:missing.reduce((n,file)=>n+size(file), 0),
    missing:new Set(missing.map(file=>file.url))
  };
}

// A file picker can be cancelled or return an unsupported file. A microphone
// take has a known format, so its speaker models can start with the prompt.
export async function preloadSpeech(code, signal, {missing, onSpeech, recording=false, backend}) {
  const speech = modelFor(code,backend);
  const rank = rankModelFor(code);
  const lead = !recording && (!missing || missing.has(speech.url)) ? speechLead(signal) : null;
  const weights = prepareWeight(speech, {signal, missing:missing?.has(speech.url), headStart:lead});
  // The actual transcription handles required errors and can take ownership
  // of any in-flight transfer without waiting for the other resources.
  await Promise.allSettled([
    weights.finally(lead?.release).then(onSpeech),
    rank && preloadRanking(rank, {signal, missing:missing?.has(rank.url)}),
    ...(recording ? voiceModels.map(file=>prepareWeight(file,{signal,missing:missing?.has(file.url)})) : []),
    prepareRuntime(signal,speech)
  ]);
}

// Explicit offline preparation verifies every file, including a cache hit.
export async function prepareFileModels(code, signal, {missing, onProgress, backend}) {
  signal.throwIfAborted();
  const files = filesFor(code,backend);
  const sizes = files.map(file=>!missing || missing.has(file.url) ? size(file) : 0);
  const received = files.map(()=>0);
  const sum = values => values.reduce((n,v)=>n+v,0);
  const loading = files.map((file,i) => prepareWeight(file, {
    signal, verifyCache:true, missing:missing?.has(file.url),
    onProgress: onProgress && (data => {
      if (data.cached) sizes[i] = 0;
      else {
        sizes[i] = size(file);
        received[i] = data.loaded ?? sizes[i];
      }
      const total = sum(sizes), loaded = sum(received);
      onProgress(loaded < total ? {type:'download', loaded, total} : {type:'verifying'});
    })
  }));
  loading.push(prepareRuntime(signal,files[0]));
  const results = await Promise.allSettled(loading);
  signal.throwIfAborted();
  const runtime = results.pop();
  if (runtime.status === 'rejected') throw runtime.reason;
  const failed = results.findIndex(result=>result.status==='rejected');
  if (failed < 0) return;
  if (failed === 0) throw results[failed].reason;
  return files[failed]===rankModelFor(code) ? 'rank' : 'voice';
}

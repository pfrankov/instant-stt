import { source, stream, packets, features, readVoices } from './audio-worker.js';
import { InferenceTime } from './compute.js';
import { fileWindowSeconds, gpuWindowLimit, workerCount } from './parallelism.js';
import init, { Multilingual, AudioFile, Features, FeatureExtractor } from './runtime.js';
import { liveSpeech } from './live-asr.js';

import { locale } from './languages.js';
import { selectRefinedWindow, wordTimes } from './timing.js';
import { applyDictionary, keepCorrections } from './dictionary.js';
import { boundaryClip, checkBoundaries } from './boundaries.js';
import { alignWindows, keepSupportedNames, takePCM } from './refinement.js';
import { createRanker, rankWindow, takeCandidates } from './rerank.js';
import { localFile, readAhead } from './read-ahead.js';
import { audioChoices } from './choices.js';
import { voiceModel, liveVoiceReader } from './voice-worker.js';
import { bilingual } from './model-urls.js';
import { Giga } from './giga/engine.js';
import { transcribe as recognizeBilingual } from './giga/transcribe.js';
import { reading as tokenReading } from './giga/output.js';

let engine, decoder, segmenter, cpuModel, searchWidth, config, frequency;
const helpers = [];
const options = () => ({ backend: engine.backend, fallback: engine.fallback });

// Translate worker-local clocks to the same monotonic timeline. Capture
// encode completion before waiting for the next window's file read.
const stamp = () => performance.timeOrigin + performance.now();

async function encode(window) {
  const encodeStart = stamp();
  const encoded = await engine.encode(window);
  return { encoded, encodeStart, encodeEnd:stamp() };
}

// The same warm pool can process a new file with different terms or beam.
// Rebuild the token pipeline on a mode change without reloading the encoder.
function configure(next) {
  if ((config?.beam ?? 1) !== next.beam) searchWidth = undefined;
  if (config?.terms !== next.terms || config?.beam !== next.beam) {
    decoder.configure(next.terms, next.beam);
  }
  config = next;
}

function readings(source) {
  if (!config.rank) return;
  return config.beam===1?source.take_substitutions():takeCandidates(source);
}

function decode({ encoded, encodeStart, encodeEnd }) {
  const samples = encoded.samples;
  const levels = encoded.levels;
  const decodeStart = stamp();
  const text = decoder.decode(encoded);
  const decodeEnd = stamp();
  const margins = config.wordScores || config.rank ? decoder.take_margins() : undefined;
  const rivals = readings(decoder);
  return { samples, levels, text, margins, rivals, frames:decoder.take_frames(), encodeStart, encodeEnd, decodeStart, decodeEnd };
}

async function assist({ port, model, language, wasm }) {
  await init({ module_or_path: wasm });
  engine = await Multilingual.load(model, language, 'cpu');
  decoder = engine.take_decoder();
  port.onmessage = async ({data}) => {
    try {
      if (data.config) return configure(data.config);
      const { samples, frames, levels } = data;
      const input = Features.from_parts(samples, frames, levels);
      const part = decode(await encode(input));
      const transfers = [part.frames.buffer,part.levels.buffer];
      if (part.margins) transfers.push(part.margins.buffer);
      if (part.rivals instanceof Uint16Array) transfers.push(part.rivals.buffer);
      else if (part.rivals) for (const other of part.rivals) transfers.push(other.frames.buffer,other.margins.buffer);
      port.postMessage(part, transfers);
    } catch (error) { fail(error); }
  };
}

// Only independent, complete ASR windows can run concurrently. One worker
// owns all packet parsing/resampling, so the exact cut points are unchanged.
function assistants(language, count, limit) {
  while (helpers.length < count - 1) {
    const { port1, port2 } = new MessageChannel();
    // Keep the source if a longer file could still need another worker.
    const last = helpers.length === limit - 2;
    const model = last ? cpuModel : cpuModel.slice();
    self.postMessage({ type:'cpu-helper', model, port:port2, language }, [model.buffer, port2]);
    if (last) cpuModel = null;
    const replies = [];
    port1.onmessage = ({data}) => replies.shift()(data);
    port1.onmessageerror = () => fail(new Error('Invalid CPU worker response'));
    const submit = block => new Promise(resolve => {
      const samples = block.samples;
      const levels = block.take_levels();
      const frames = block.into_frames();
      replies.push(resolve);
      port1.postMessage({ samples, frames, levels }, [frames.buffer, levels.buffer]);
    });
    helpers.push({port:port1, submit});
  }
  return helpers.slice(0,count-1).map(({port,submit}) => {
    port.postMessage({config});
    return submit;
  });
}

async function parallelCPU(audio, first, workers, emit, time) {
  const lanes = workers.map(submit => ({ submit, busy:0 }));
  const pending = [];
  const limit = 2 * (workers.length + 1);
  let error, end = false;
  async function read() {
    let block;
    try { block = await audio.next_window(); }
    catch (e) { error = e; }
    end = !block;
    return block;
  }
  // Completion order is independent of file order. Only retire intervals
  // that cannot overlap the oldest unpublished job.
  function flush() {
    while (pending[0]?.result) emit(pending.shift().result);
    time.retireBefore(pending[0]?.submitted ?? stamp());
  }
  const tick = new MessageChannel();
  try {
    // A synchronous CPU pass blocks replies for hundreds of milliseconds.
    // Let already requested features reach idle helpers before that pass.
    // Never wait for a stalled read beyond this small startup budget.
    if (audio.waitFor) await audio.waitFor(lanes.length, 24);
    for (let block = first; block; block = await read()) {
      while (pending.length >= limit) {
        await pending[0].reply;
        flush();
      }
      const primary = { submitted:stamp() };
      pending.push(primary);
      audio.prefetch?.(limit);
      // Give each idle lane a job before assigning a second. The opening
      // pass only uses buffered features. Bound out-of-order completions.
      const depthLimit = block === first ? 1 : 2;
      fill: for (let depth = 0; depth < depthLimit; depth++) {
        for (const lane of lanes) {
          if (pending.length >= limit || (block === first && !audio.buffered?.())) break fill;
          if (lane.busy !== depth) continue;
          const next = await read();
          if (!next) break fill;
          const job = { submitted:stamp() };
          pending.push(job);
          lane.busy++;
          job.reply = lane.submit(next).then(result => {
            lane.busy--;
            job.result = result;
          });
        }
      }
      primary.result = decode(await encode(block));
      flush();
      if (end) break;
      // A CPU encoder call is synchronous. Let replies posted during
      // that call run before deciding which lanes have space again.
      if (pending.length) {
        await new Promise(resolve => {
          tick.port1.onmessage = resolve;
          tick.port2.postMessage(null);
        });
        flush();
      }
    }
    while (pending.length) {
      await pending[0].reply;
      flush();
    }
    if (error) throw error;
  } finally {
    tick.port1.close();
    tick.port2.close();
  }
}

const batchLimit = () => gpuWindowLimit(navigator.hardwareConcurrency, navigator.deviceMemory);

// Start with a phrase, then a screenful. Expand to full width when
// the reader can refill a batch during inference.
async function parallelGPU(audio, first, emit, time, resumeCPU) {
  audio.prefetch?.(searchWidth ?? batchLimit());
  // Improve keeps the previous text visible. Fill the first GPU batch
  // immediately, reserving the low-latency ramp for a new transcript.
  const early = !audio.hasTranscript && (!Number.isFinite(audio.duration) || audio.duration >= 120);
  // A fresh device can show a paragraph before the token search is built.
  // With a prepared decoder, keep the first projection on the GPU as well.
  const opening = early && !searchWidth && config.beam === 1;
  if (opening) emit(decode(await encode(first)));
  let setup = 0;
  if (!searchWidth && engine.backend !== 'CPU') {
    const start = performance.now();
    searchWidth = await engine.prepare_search(decoder, batchLimit());
    setup = performance.now() - start;
  }
  if (engine.backend === 'CPU') {
    await resumeCPU(opening ? [] : [first]);
    return setup;
  }
  const width = searchWidth;
  const screen = Math.min(8, width);
  let target = early ? (opening ? screen : 1) : width;
  let batch = opening ? [] : [first];
  while (true) {
    let inputError, done = false;
    try {
      // Start promptly on the first screen. Later batches get more time
      // to fill, but a trickle of input cannot renew the wait indefinitely.
      const gap = early && target <= screen ? 100 : 250;
      const deadline = performance.now() + 1000;
      while (batch.length < target) {
        let budget = 0;
        if (batch.length && audio.waitFor && !audio.buffered()) {
          budget = Math.min(gap, deadline - performance.now());
          if (budget <= 0) break;
        }
        const window = await audio.next_window(budget);
        if (window === null) break;
        if (!window) { done = true; break; }
        batch.push(window);
      }
    } catch (error) {
      inputError = error;
    }
    if (batch.length) {
      if (!done && !inputError) audio.prefetch?.(width);
      const start = stamp();
      const results = await engine.recognize(batch, decoder);
      const end = stamp();
      const buffered = audio.buffered?.() ?? width;
      // If the producer cannot refill a batch during inference, keep
      // the next one at most as large as the third screen expansion.
      target = target === 1 ? screen : Math.min(width, target * 3, buffered < target ? 72 : width);
      time.add(start, end);
      time.retireBefore(end);
      // The failed submission committed no windows. Drain the original
      // inputs before reading any more, including on a partial final batch.
      if (!results) {
        await resumeCPU(engine.take_pending(), done || Boolean(inputError));
        if (inputError) throw inputError;
        return setup;
      }
      batch = [];
      const actual = options();
      // The full GPU time applies to all windows just completed. Report
      // their combined duration even on the first event of this batch.
      let remaining = results.reduce((n, item) => n + item.samples, 0);
      for (const item of results) {
        const {samples, levels, text, frames} = item;
        const margins = config.wordScores || config.rank ? item.margins : undefined;
        const rivals = readings(item);
        item.free();
        remaining -= samples;
        emit({samples, levels, text, frames, margins, rivals, remaining}, actual);
      }
    }
    if (inputError) throw inputError;
    if (done) return setup;
  }
}

async function pipelined(audio, first, emit, time) {
  let gpu = engine.backend !== 'CPU';
  let next = encode(first);
  while (next) {
    // At most one GPU command is pending. While it runs, read and
    // featurize one more window. If reading fails, finish the good one.
    let inputError;
    const read = gpu ? audio.next_window().catch(e => { inputError = e; }) : undefined;
    const [encoded, window] = await Promise.all([next, read]);
    // Snapshot before the next encode takes an exclusive borrow of the
    // WASM encoder. Reading its getters while GPU work is pending is invalid.
    const actual = options();
    gpu = actual.backend !== 'CPU';
    next = null;
    if (window && gpu) {
      next = encode(window);
      // Submit before doing the synchronous CPU token search.
      await Promise.resolve();
    }
    emit(decode(encoded), actual);
    // The next encode can overlap this decode, never the previous encode.
    time.retireBefore(encoded.encodeEnd);
    if (inputError) throw inputError;
    if (!gpu) {
      const cpuWindow = read ? window : await audio.next_window();
      if (cpuWindow) next = encode(cpuWindow);
    }
  }
}

async function loadSpeech(model, { language, backend, cpuWorkers }, prepared) {
  engine = await Multilingual.load(model, language, backend, prepared);
  if (engine.backend === 'CPU' && cpuWorkers > 1) cpuModel = model;
  decoder = engine.take_decoder();
  segmenter = new Intl.Segmenter(locale(language), { granularity: 'word' });
}

// If the file arrives while weights are being prepared, let its first
// paragraph take priority over the optional batched token decoder.
let waitingForFile = true;
async function warmup(data) {
  await init({ module_or_path: data.wasm });
  if(bilingual(data.language)){
    engine=await Giga.open(data.model,data.backend);
    frequency=data.frequency;
    self.postMessage({type:'warmed'});
    return;
  }
  await loadSpeech(data.model, data);
  frequency=data.frequency;
  if (data.batch && waitingForFile && engine.backend !== 'CPU')
    searchWidth = await engine.prepare_search(decoder, batchLimit());
  self.postMessage({type:'warmed'});
}

// Match decoded PCM to completed windows in file order, including on
// parallel CPU runs. Keep one neighbour and only the selected features.
function refinement(previous,language,spelling) {
  const limit=Math.min(96,Math.ceil((previous.length-1)/4));
  const pcm=[],parts=[],clips=[],features=[];
  let last,extractor;
  return {
    parts,clips,align:alignWindows(previous),
    collect:limit ? block=>{ if(clips.length<limit) pcm.push(block); } : undefined,
    select(result) {
      const i=parts.length,old=previous[i];
      const chosen=selectRefinedWindow(old,result);
      const part=chosen===old ? old : keepCorrections(old,keepSupportedNames(old,chosen,spelling),segmenter);
      parts.push(part);
      if(clips.length<limit) {
        const next=takePCM(pcm,Math.round((part.end-part.start)*16000));
        const clip=last && boundaryClip(previous,parts,i-1,last,next,locale(language));
        last=next;
        if(clip) {
          extractor??=FeatureExtractor.create(false,1);
          features.push(extractor.extract(clip.pcm));
          clips.push({index:clip.index,start:clip.start});
          if(clips.length===limit) { last=null; pcm.length=0; }
        }
      }
      return part;
    },
    input:{
      hasTranscript:true,
      buffered:()=>features.length,
      next_window:async()=>features.shift()
    },
    free() {
      for(const feature of features) feature.free();
      extractor?.free();
    }
  };
}

async function run(data) {
  const {port,size,backend,language,wasm,cpuWorkers,audioPorts,live,previews,beam,spelling,wordScores,useTable,acousticOnly,previous}=data;
  if (!engine) await init({ module_or_path: wasm });
  if(bilingual(language)){
    function ask(message) {
      return new Promise(resolve=>{
        port.onmessage=({data})=>resolve(data);
        port.postMessage(message);
      });
    }
    return recognizeBilingual(data,async()=>{
      if(!engine){
        const model=new Uint8Array(await ask({weights:true}));
        self.postMessage({type:'loading'});
        engine=await Giga.open(model,backend);
      }
      if(useTable && !frequency)frequency=await ask({ranking:true});
      return {engine,frequency:useTable?frequency:null};
    });
  }
  const review=previous && refinement(previous,language,spelling);
  const audio = live ? null : audioPorts ? await stream(audioPorts,review?.collect) : await AudioFile.open(source(port, size), size, language, beam);
  try {
    // Decode first, so a rejected file doesn't trigger a model download.
    const first = await audio?.next_window();
    const total = audio?.duration;
    if (audio) self.postMessage({type:'opened', total});
    // Avoid preparing a second program for a single window. Once it is
    // resident, the same transcriber can batch shorter recordings too.
    const long = total >= 120 || (searchWidth > 1 && total > fileWindowSeconds) ||
      (!Number.isFinite(total) && size >= 262144);
    if (long && backend !== 'cpu') audio.prefetch?.(16);
    else audio?.prefetch?.(workerCount(cpuWorkers, total));
    const requestModel = cachedOnly => new Promise(resolve => {
      port.onmessage = ({data}) => resolve(data && new Uint8Array(data));
      port.postMessage({weights:true, cachedOnly});
    });
    if (!engine) {
      const pending = requestModel(false);
      const prepared = backend === 'cpu' ? undefined : await Multilingual.prepare_gpu(backend);
      // Only expand the queue once the adapter, device and pipelines are
      // available. An automatic CPU run keeps the smaller opening queue.
      if (long && prepared?.available) audio.prefetch?.(batchLimit());
      const model = await pending;
      self.postMessage({ type: 'loading' });
      await loadSpeech(model, { language, backend, cpuWorkers }, prepared);
    }
    // Only the immutable language table lives with the warm encoder.
    // Phrase context and learned terms start empty on every request.
    if (useTable && !frequency) frequency=await new Promise(resolve=>{
      port.onmessage=({data})=>resolve(data);
      port.postMessage({ranking:true});
    });
    // A reused worker may still hold a frequency table from an earlier file.
    let rank=!acousticOnly && (beam!==1 || useTable) ? createRanker(segmenter,spelling,frequency) : null;
    configure({terms:spelling?.terms ?? '',beam,wordScores,rank:Boolean(rank)});
    async function cpuCount() {
      const size = workerCount(cpuWorkers, total);
      if (size > 1 && !helpers.length && !cpuModel) cpuModel = await requestModel(true);
      return helpers.length || cpuModel ? size : 1;
    }
    let active = engine.backend === 'CPU' ? await cpuCount() : 1;
    const count = backend => backend === 'CPU' ? active : 0;
    self.postMessage({ type:'ready', total, ...options(), cpuWorkers:count(engine.backend) });
    let samples = 0;
    const started = performance.now();
    const time = new InferenceTime();
    function measure(part) {
      if (part.encodeStart !== undefined) {
        time.add(part.encodeStart, part.encodeEnd);
        time.add(part.decodeStart, part.decodeEnd);
      }
    }
    function format(part, at, preview=false) {
      const start=at/16000, end=(at+part.samples)/16000;
      const words=wordTimes(part.text,part.frames,segmenter,start,end,preview&&!wordScores?undefined:part.margins);
      if (!rank || preview) return {start,end,...applyDictionary({text:part.text,words},spelling,segmenter)};
      // Both parallel paths drain in recording order. Each window updates
      // the lexicon exactly once, regardless of batch or helper count.
      const t=stamp();
      const selected=rankWindow(rank,{start,end,text:part.text,frames:part.frames,margins:part.margins,words},part.rivals,segmenter);
      time.add(t,stamp());
      const cues=wordScores ? selected.words : selected.words.map(({from,to,start,end})=>({from,to,start,end}));
      return {start,end,...applyDictionary({text:selected.text,words:cues},spelling,segmenter)};
    }
    // The duration reported by WebGPU includes the complete batch. Finish
    // ranking those same windows before publishing its compute time.
    const events=[];
    function emit(part, actual = options()) {
      if (!live) measure(part);
      const reading=format(part,samples);
      samples+=part.samples;
      const processedSeconds = (samples + (part.remaining ?? 0)) / 16000;
      function publish(row,levels) {
        const result=review ? review.select(row) : row;
        const event={type:'segment',total,...result,levels,processedSeconds,cpuWorkers:count(actual.backend),...actual};
        if(review) event.refinementProgress=review.parts.length/(previous.length+review.clips.length);
        events.push(event);
      }
      if(review) review.align(reading,part.levels,publish);
      else publish(reading,part.levels);
      if (part.remaining) return;
      for (const event of events) {
        event.computeMs=time.ms;
        self.postMessage(event,[event.levels.buffer]);
      }
      events.length=0;
    }
    async function runWindows(source,first,output,batch) {
      function consume(input, start) {
        if (active > 1) return parallelCPU(input, start, assistants(language, active, cpuWorkers), output, time);
        return pipelined(input, start, output, time);
      }
      async function resumeCPU(pending, finished) {
        const input = {
          next_window: () => pending.length ? pending.shift() : finished ? undefined : source.next_window(),
          buffered: () => pending.length + (source.buffered?.() ?? 0),
          prefetch: finished ? undefined : source.prefetch
        };
        const next = await input.next_window();
        if (!next) return;
        active = await cpuCount();
        await consume(input, next);
      }
      if (engine.backend!=='CPU' && batch) return parallelGPU(source,first,output,time,resumeCPU);
      await consume(source,first);
      return 0;
    }
    let setup = 0,changes;
    if (live) {
      const extractor=FeatureExtractor.create(previews,beam);
      engine.set_live(previews);
      decoder.set_live(previews);
      try {
        await liveSpeech(live,{
          cut:(pcm,draft)=>FeatureExtractor.cut(pcm,language,draft),
          async infer(pcm) {
            const part=decode(await encode(extractor.extract(pcm)));
            measure(part);
            time.retireBefore(part.decodeEnd);
            return part;
          },
          commit:emit,
          preview:previews ? parts=>{
            // A revisable draft must not teach the language model or pay
            // for ranking every time an unfinished word changes.
            const segments=parts.map(item=>item.cues??={
              ...format(item.part,item.at,true),backend:engine.backend
            });
            self.postMessage({type:'partial',segments});
          } : undefined
        });
      } finally {
        engine.set_live(false);
        decoder.set_live(false);
        extractor.free();
      }
    } else {
      setup = await runWindows(audio,first,emit,long || beam!==1);
      if(review && review.parts.length!==previous.length) throw Error('Different audio timeline');
      if(review?.clips.length) {
        // The primary batch has retired. Reuse its encoder and dictionary
        // without publishing the overlapping audio a second time.
        rank=useTable ? createRanker(segmenter,spelling,frequency) : null;
        configure({terms:spelling?.terms ?? '',beam:1,wordScores:true,rank:Boolean(rank)});
        let index=0;
        const collect=part=>{
          measure(part);
          const clip=review.clips[index++];
          Object.assign(clip,format(part,Math.round(clip.start*16000)));
          if(!part.remaining) self.postMessage({type:'recheck',processedSeconds:samples/16000,
            computeMs:time.ms,refinementProgress:(previous.length+index)/(previous.length+review.clips.length)});
        };
        setup+=await runWindows(review.input,await review.input.next_window(),collect,true);
        if(index!==review.clips.length) throw Error('Missing boundary audio');
        const start=stamp();
        changes=checkBoundaries(review.parts,review.clips,segmenter,frequency,spelling);
        time.add(start,stamp());
      }
    }
    const elapsedMs = performance.now() - started - setup;
    self.postMessage({ type: 'complete', duration: samples / 16000, computeMs: time.ms,
      elapsedMs, changes, ...options(), cpuWorkers:count(engine.backend) });
  } finally {
    review?.free();
    audio?.free();
  }
}

function fail(error) {
  self.postMessage({ type:'error', message:error.message || String(error) });
}

// Re-create one encoder window from the player's local audio. Starting
// mid-window would change the acoustic context of short words. Only search
// the nearby frames, even when the reader clicked late in a long file.
async function alternatives({file,size,start,end,span,language}) {
  // Demuxers jump between headers, seek points and nearby packets. Bound
  // the total work even on unindexed media and avoid large speculative reads.
  let remaining=20*1024*1024, reads=0;
  const source=localFile(file,size);
  const reader=readAhead(size,(a,b)=>{
    remaining-=b-a;
    if (remaining<0 || ++reads>320) throw Error('No nearby audio seek point');
    return source.read(a,b);
  },false,64*1024);
  if(bilingual(language)){
    const from=Math.max(0,span.start-3);
    const to=Math.min(end,span.end+2);
    const pcm=await AudioFile.open(reader,size,language).then(audio=>audio.pcm_excerpt(from,to)).finally(()=>file.close());
    const parts=await engine.paths(pcm);
    const segmenter=new Intl.Segmenter(locale(language),{granularity:'word'});
    const readings=parts.map(({tokens,gap})=>({
      ...tokenReading(tokens.map(t=>({...t,frame:t.frame+from*25})),engine.pieces,segmenter,from,to),gap
    }));
    self.postMessage({type:'alternatives',choices:audioChoices(span,readings,language)});
    return;
  }
  const input=await AudioFile.open(reader,size).then(audio=>audio.excerpt(start,end)).finally(()=>file.close());
  const encoded=await engine.encode(input);
  // 17 frames on the left prime the predictor. 15 on the right include
  // the emission delay and enough of the next word to find the boundary.
  const first=Math.max(0,Math.round((span.start-start)*25)-17);
  const last=Math.ceil((span.end-start)*25)+15;
  const paths=decoder.alternatives(encoded,first,last);
  try {
    const readings=paths.map(({text,frames,gap})=>({text,gap,words:wordTimes(text,frames,segmenter,
      start+first*.04,Math.min(end,start+last*.04))}));
    self.postMessage({type:'alternatives',choices:audioChoices(span,readings,language)});
  } finally {
    for (const path of paths) path.free();
  }
}

const tasks = new Map([
  ['alternatives',alternatives],
  ['warmup', warmup],
  ['cpu-helper', assist], ['packets', packets], ['features', features],
  ['voice-model', voiceModel], ['voice-reader', readVoices], ['live-voices', liveVoiceReader]
]);
self.onmessage = ({ data }) => {
  if (data.type === 'activate') {
    waitingForFile = false;
    return;
  }
  if (typeof globalThis.WebAssembly?.Suspending !== 'function' || typeof WebAssembly.promising !== 'function') {
    return fail(Error('Требуется браузер с поддержкой WebAssembly JSPI. Обновите браузер и повторите попытку.'));
  }
  (tasks.get(data.type) ?? run)(data).catch(fail);
};

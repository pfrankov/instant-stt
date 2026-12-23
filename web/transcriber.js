import { workerLimit } from './parallelism.js';
import { pairedReader, serveFile } from './read-ahead.js';
import { dictionaryPlan } from './dictionary.js';
import { reviewSpan } from './choices.js';
import { speakerGaps } from './refinement.js';
import { prepareRuntime } from './resource.js';
import { isMovie, playbackWave } from './soundtrack.js';
import { LiveAudio } from './live-audio.js';
export { LiveAudio };
import { analyzeVoices } from './diarization.js';
import { cacheState, loadFiles, loadModel, loadRanking, modelFor, prepareWeight, ModelFileError, profile, noteBackend } from './models.js';
import {rankModelFor} from './rank-models.js';
export {rankModelFor};
import { voiceModels } from './voice-models.js';
export { languages, modelFor, modelState, forgetModel } from './models.js';
export { suggestWords } from './suggestions.js';
export { selectRefinedSegments } from './timing.js';
export { diarize, labelSpeakers, speakerModelState, speakerModelBytes, prepareSpeakerModels, forgetSpeakerModels } from './diarization.js';

function checkBeam(beam) {
  if (beam!==1 && beam!==4 && beam!==5) throw new RangeError('Expected beam 1, 4 or 5');
}

export async function prepareModel(language, options = {}) {
  const model = modelFor(language,options.backend);
  const {beam=1}=options;
  checkBeam(beam);
  const ranking=rankModelFor(language);
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal,options.signal]) : controller.signal;
  try {
    await Promise.all([
      prepareWeight(model, {signal, onProgress:options.onProgress, verifyCache:true}),
      ranking && prepareWeight(ranking,{signal,verifyCache:true}),
      prepareRuntime(signal,model)
    ]);
    return model;
  } finally {
    controller.abort();
  }
}

// Keep one loaded model in a dedicated worker. Each request is a local Blob.
// Cancellation tears down the worker, including in the middle of a CPU pass.
export class Transcriber {
  #worker;
  #tableLoaded = false;
  #warming;
  #helpers = [];
  #voiceWorkers = [];
  #cpuWorkers;
  #backend;
  #model;
  #language;
  #active;
  #review;

  constructor({ backend = 'auto', language = 'ru', cpuWorkers } = {}) {
    const { hardwareConcurrency: cores, deviceMemory: memory } = navigator;
    this.#cpuWorkers = workerLimit(cpuWorkers, cores, memory);
    if (!['auto', 'cpu', 'webgpu'].includes(backend)) throw new Error('Unknown backend');
    this.#model=modelFor(language,backend);
    this.#language = language;
    this.#backend = backend==='auto' && profile==='cpu' ? 'cpu' : backend;
  }

  // A file picker or a drag can leave enough time to verify the saved
  // checkpoint and create the device. Never download weights on intent.
  async warmup({ diarization = false, acousticOnly = false } = {}) {
    if (typeof diarization !== 'boolean') throw new TypeError('Expected a boolean for diarization');
    if (typeof acousticOnly !== 'boolean') throw new TypeError('Expected a boolean for acousticOnly');
    const loaded=await this.#prepare(diarization,acousticOnly);
    // An existing worker (or a concurrent warmup) can be speech-only.
    // The ordinary path can reuse it once its word table is available.
    const table=loaded && !acousticOnly && !this.#tableLoaded && rankModelFor(this.#language);
    return table ? await cacheState(table.sha256)!=='missing' : loaded;
  }

  async #prepare(diarization,acousticOnly) {
    if (this.#warming) return this.#warming.ready;
    if (this.#active) throw new Error('Дождитесь окончания текущего распознавания.');
    if (this.#worker && (!diarization || this.#voiceWorkers.length)) return true;
    const state = this.#warming = { controller:new AbortController() };
    state.speech = this.#warm(state, diarization, acousticOnly);
    state.ready = state.speech.then(async loaded => {
      await state.voice;
      state.controller.signal.throwIfAborted();
      return loaded;
    });
    try {
      return await state.ready;
    } catch (error) {
      state.controller.abort();
      throw error;
    } finally {
      if (this.#warming === state) this.#warming = null;
    }
  }

  async #warm(state, diarization, acousticOnly) {
    const {signal} = state.controller;
    const cached={signal,cachedOnly:true};
    const useTable=!acousticOnly && Boolean(rankModelFor(this.#language));
    const [model,frequency]=this.#worker?[]:await Promise.all([
      loadModel(this.#model,cached),useTable ? loadRanking(this.#language,cached) : undefined
    ]);
    if (!this.#worker && (!model || (useTable && !frequency))) return false;
    const runtime = await prepareRuntime(signal,this.#model);
    // A recording that arrived during the cache read takes priority.
    // It can start the speaker and batched decoder branches on its own.
    const idle = !this.#active;
    const start = async (data, buffers) => {
      signal.throwIfAborted();
      const thread = new Worker(runtime.worker);
      if (data.type === 'warmup') state.loading = thread;
      let stop;
      try {
        await new Promise((resolve, reject) => {
          stop = () => reject(signal.reason);
          signal.addEventListener('abort', stop, { once:true });
          thread.onerror = thread.onmessageerror = e => reject(Error(e.message || 'Worker failed'));
          thread.onmessage = ({data}) => data.type === 'error' ? reject(Error(data.message)) : resolve();
          thread.postMessage({ ...data, backend:this.#backend, wasm:runtime.wasm }, buffers);
        });
        return thread;
      } catch (error) {
        thread.terminate();
        throw error;
      } finally {
        if (state.loading === thread) state.loading = null;
        signal.removeEventListener('abort', stop);
        thread.onerror = thread.onmessageerror = thread.onmessage = null;
      }
    };
    async function prepareVoice() {
      const weights = await loadFiles(voiceModels, signal, undefined, {cachedOnly:true});
      if (!weights.every(Boolean)) return;
      return start({ type:'voice-model', weights }, weights.map(w=>w.buffer));
    }
    if (diarization && idle && !this.#voiceWorkers.length) {
      // Only the voice branch waits for this worker. A failed speculative
      // initialization must not prevent transcription or poison the pool.
      state.voice = prepareVoice().then(worker => {
        if (!worker) return;
        if (signal.aborted) worker.terminate();
        else this.#voiceWorkers.push(worker);
      }, () => {});
    }
    if (model) {
      const worker = await start({ type:'warmup', model, frequency, language:this.#language,
        cpuWorkers:this.#cpuWorkers, batch:idle }, frequency?[model.buffer,frequency.buffer]:[model.buffer]);
      if (signal.aborted) worker.terminate();
      signal.throwIfAborted();
      this.#worker = worker;
      this.#tableLoaded=Boolean(frequency);
    }
    return true;
  }

  // Use the existing worker, or reopen a cached checkpoint after idle
  // eviction. Reviewing a word must never start a weight download.
  async alternatives(file,segment,index,{count=1,signal}={}) {
    if (!(file instanceof Blob) || !file.size) throw new TypeError('Expected the playback audio');
    const span=reviewSpan(segment,index,count);
    signal?.throwIfAborted();
    if (!this.#worker && !await this.warmup({acousticOnly:true})) return [];
    signal?.throwIfAborted();
    if (this.#active || this.#review || !this.#worker) throw Error('Recognizer in use');
    const worker=this.#worker;
    const review=this.#review={};
    const {port1,port2}=new MessageChannel();
    serveFile(port1,file);
    const cancel=()=>this.close();
    signal?.addEventListener('abort',cancel,{once:true});
    try {
      return await new Promise((resolve,reject)=>{
        review.reject=reject;
        worker.onerror=worker.onmessageerror=e=>reject(Error(e.message||'Review worker failed'));
        worker.onmessage=({data})=>data.type==='alternatives'
          ? resolve(data.choices) : reject(Error(data.message||'Word review failed'));
        worker.postMessage({type:'alternatives',file:port2,size:file.size,language:this.#language,
          start:segment.start,end:segment.end,span},[port2]);
      });
    } finally {
      port1.close();
      signal?.removeEventListener('abort',cancel);
      if (this.#review===review) this.#review=null;
      worker.onmessage=worker.onerror=worker.onmessageerror=null;
    }
  }

  async transcribe(file, { onProgress, onPartial, signal, diarization = false, onSpeakerProgress, onAudio, onWaveform,
    dictionary, replacements, vocabulary, beam = 1, wordScores = false, acousticOnly = false, previousSegments, speakerTurns } = {}) {
    const live = file instanceof LiveAudio;
    if (!live && (!(file instanceof Blob) || !file.size)) throw new TypeError('Expected a nonempty audio or video file');
    if (typeof diarization !== 'boolean') throw new TypeError('Expected a boolean for diarization');
    if (this.#active) throw new Error('Дождитесь окончания текущего распознавания.');
    signal?.throwIfAborted();
    checkBeam(beam);
    if (typeof wordScores !== 'boolean') throw new TypeError('Expected a boolean for wordScores');
    if (typeof acousticOnly !== 'boolean') throw new TypeError('Expected a boolean for acousticOnly');
    if (acousticOnly && (dictionary?.length || replacements?.length || vocabulary?.length))
      throw new TypeError('acousticOnly excludes dictionary, replacements and vocabulary');
    if (previousSegments !== undefined) {
      if (live || beam!==5 || acousticOnly || !Array.isArray(previousSegments) || !previousSegments.length)
        throw new TypeError('previousSegments requires a completed first pass and beam 5');
      wordScores=true;
    }
    if (speakerTurns!==undefined && !previousSegments) throw new TypeError('speakerTurns requires previousSegments');
    if (!previousSegments && profile==='cpu' && this.#model.engine==='gigaam' && this.#backend==='auto') {
      this.close();
      this.#backend='cpu';
      this.#model=modelFor(this.#language,this.#backend);
    }
    const recheck=previousSegments?.length>1;
    const gaps=previousSegments ? speakerGaps(speakerTurns===undefined ? [] : speakerTurns) : undefined;
    const start = performance.now();
    const spelling = dictionaryPlan(this.#language, dictionary, replacements, vocabulary);
    if (this.#review) this.close();
    if (vocabulary?.length) wordScores=true;
    const segments = [];
    const parts = [];
    const controller = new AbortController();
    this.#active = { controller };
    const warming = this.#warming;
    warming?.loading?.postMessage({ type:'activate' });
    let worker, voices, textReady = false;
    const preparation = [];
    // After the final ASR window only the voice branch can still be busy.
    // Tear it down on abort and keep the idle recognizer for the next file.
    const cancel = () => {
      if (!textReady) return this.close();
      warming?.controller.abort();
      controller.abort();
    };
    const { port1, port2 } = new MessageChannel();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      // Blob.arrayBuffer() cannot be interrupted. A slow four-byte format
      // probe must not hold up cancellation or launch a worker after it.
      const cancelled = new Promise((_, reject) => { this.#active.reject = reject; });
      const useTable=!acousticOnly && Boolean(rankModelFor(this.#language));
      let table,tableProgress,waitingForTable=false;
      const frequency=()=>table??=loadRanking(this.#language,{
        signal:controller.signal,onProgress(event) {
          // Keep speech progress monotonic during parallel downloads.
          // Surface the table only if recognition actually waits for it.
          if (event.cached) return;
          tableProgress=event.type==='download'?event:undefined;
          if (waitingForTable) onProgress?.(event);
        }
      }).catch(error => {
        // The frequency list helps rank alternatives. Keep the recording
        // vocabulary and the acoustic decoder usable without this file.
        controller.signal.throwIfAborted();
        if (!(error instanceof ModelFileError)) throw error;
        return null;
      });
      // Live input has a known format. Download models while the runtime
      // compiles. Each worker still consumes its own bytes or load error, even
      // when the request settles before the worker starts listening.
      let speechWeights, speakerWeights;
      if (live && !warming) {
        if (!this.#worker) speechWeights = loadModel(this.#model, {signal:controller.signal, onProgress});
        if (diarization && !this.#voiceWorkers.length)
          speakerWeights = loadFiles(voiceModels, controller.signal, onSpeakerProgress);
        if (useTable && !this.#tableLoaded) frequency();
        void Promise.allSettled([speechWeights, speakerWeights, table]);
      }
      const [runtime, movie] = await Promise.race([
        // An unsuccessful speculative start leaves no speech worker.
        // Validate the selected file and use the ordinary load in that case.
        Promise.all([prepareRuntime(controller.signal,this.#model), !live && isMovie(file), warming?.speech.catch(() => {})]),
        cancelled
      ]);
      controller.signal.throwIfAborted();
      const fresh = !this.#worker;
      worker = this.#worker ??= new Worker(runtime.worker);
      return await new Promise((resolve, reject) => {
        this.#active.reject = reject;
        worker.onerror = error => reject(new Error(error.message || 'Не удалось запустить Web Worker.'));
        worker.onmessageerror = () => reject(new Error('Не удалось прочитать ответ Web Worker.'));
        worker.onmessage = ({ data }) => {
          try {
            if (data.type === 'error') throw new Error(data.message);
            if (data.type === 'partial') {
              onPartial?.(data.segments);
              return;
            }
            if (data.type === 'waveform') {
              onWaveform(data);
              return;
            }
            if (data.type === 'opened') {
              if (!movie) onAudio?.(file);
              else onProgress?.({ type: 'extracting', total: data.total });
              return;
            }
            if (data.type === 'audio') {
              if (data.part) parts.push(data.part);
              else onAudio?.(playbackWave(parts.splice(0)));
              return;
            }
            if (data.type === 'cpu-helper') {
              // Helpers receive verified model bytes from the primary
              // worker. They never request the model or read the audio file.
              const helper = new Worker(runtime.worker);
              this.#helpers.push(helper);
              const fail = e => this.#active?.reject?.(new Error(e.message || 'CPU worker failed'));
              helper.onerror = helper.onmessageerror = fail;
              helper.onmessage = e => fail(e.data);
              helper.postMessage({ ...data, wasm:runtime.wasm }, [data.port, data.model.buffer]);
              return;
            }
            if (data.type === 'segment') {
              const { start, end, text, words, backend } = data;
              segments.push({ start, end, text, words, backend });
              // Improve may read across two old paragraphs. Publish its
              // aligned levels before the text on that same public clock.
              if (live || previousSegments) onWaveform?.({type:'waveform', start, end, total:data.total, levels:data.levels.slice()});
            }
            if (data.type === 'complete') {
              noteBackend(this.#model,data.backend);
              if (live) onAudio?.(file.wave);
              // Progress describes the initial windows. Commit both sides of
              // each verified boundary together, only on a successful pass.
              if (data.changes) for (const [index,{text,words}] of data.changes)
                segments[index]={...segments[index],text,words};
              const { duration, computeMs, elapsedMs, backend, fallback, cpuWorkers } = data;
              const metrics = {duration, computeMs, elapsedMs, backend, fallback, cpuWorkers};
              if (acousticOnly) metrics.acousticOnly=true;
              const finish = extra => resolve({ text: segments.map(s => s.text).filter(Boolean).join(' '),
                segments, ...metrics, ...extra, totalMs: performance.now() - start });
              if (voices) {
                textReady = true;
                onProgress?.({type:'transcribed', ...metrics});
                voices.then(extra => controller.signal.aborted ? reject(controller.signal.reason) : finish(extra));
              } else finish();
            } else {
              onProgress?.(data);
            }
          } catch (error) {
            reject(error);
          }
        };
        // Only the page owns the Blob. Transfer each requested block to
        // the worker once, even when storage reads overlap.
        const read = pairedReader(file, controller.signal);
        const serve = port => async ({data: {start, end, weights, cachedOnly, ranking}}) => {
          try {
            let block;
            if (ranking) {
              waitingForTable=true;
              if (tableProgress) onProgress?.(tableProgress);
              const bytes=await frequency();
              controller.signal.throwIfAborted();
              port.postMessage(bytes,bytes ? [bytes.buffer] : []);
              this.#tableLoaded=Boolean(bytes);
              return;
            }
            if (weights) {
              // The reader has accepted the file. Overlap both cold
              // requests, then hand off the table on the same serial port.
              if (useTable && !cachedOnly) frequency().catch(reject);
              const bytes = await (!cachedOnly && speechWeights ? speechWeights : loadModel(this.#model, {
                signal:controller.signal, cachedOnly, onProgress:cachedOnly ? undefined : onProgress
              }));
              block = bytes?.buffer;
            } else block = await read(start, end, segments.length > 0);
            controller.signal.throwIfAborted();
            port.postMessage(block, block ? [block] : []);
          } catch (error) {
            // A lost device can still use the verified in-memory encoder
            // if the cache entry for extra CPU helpers has been evicted.
            if (cachedOnly && !controller.signal.aborted) port.postMessage(null);
            else reject(error);
          }
        };
        port1.onmessage = serve(port1);
        let audioPorts, inputPort, reader, closeVoice;
        const transfers = [port2];
        const helper = (type, ports, options) => {
          const thread = new Worker(runtime.worker);
          preparation.push(() => thread.terminate());
          thread.onerror = thread.onmessageerror = e => reject(new Error(e.message || 'Audio worker failed'));
          thread.onmessage = ({data}) => { if (data.type === 'error') reject(new Error(data.message)); };
          thread.postMessage({type, wasm:runtime.wasm, size:file.size, ...ports, ...options}, Object.values(ports));
          return thread;
        };
        const raw=this.#model.engine==='gigaam';
        if (live) {
          const speech = file.connect();
          inputPort = speech.port;
          preparation.push(speech.close);
          transfers.push(inputPort);
          if (diarization) {
            // Unlike the file feature worker this reader belongs only to
            // diarization. Release it immediately if speaker inference fails.
            reader = new Worker(runtime.worker);
            // Without a listener only complete speaker observations
            // and the final partial window have a consumer.
            const {port,close} = file.connect(Boolean(onSpeakerProgress));
            closeVoice = () => { close(); reader.terminate(); };
            reader.postMessage({type:'live-voices', live:port}, [port]);
          }
        } else if (raw || recheck || movie || diarization || onWaveform || (this.#cpuWorkers > 1 && file.size >= 1024 * 1024)) {
          const filePort = new MessageChannel();
          const control = new MessageChannel();
          const pcm = new MessageChannel();
          const input = new MessageChannel();
          serveFile(filePort.port1, file, movie ? undefined : (a,b)=>read(a,b,segments.length>0));
          preparation.push(() => filePort.port1.close());
          helper('packets', {file:filePort.port2,control:control.port2,output:pcm.port1},
            {movie, language:this.#language, gaps:raw?undefined:gaps});
          reader = helper('features', {input:pcm.port2,output:input.port1},
            {playback:movie && Boolean(onAudio), diarization, beam, recheck, raw});
          audioPorts = {control:control.port1, input:input.port2, waveform:Boolean(onWaveform && !previousSegments)};
          transfers.push(control.port1, input.port2);
        }
        if (diarization) {
          // A missing speaker model must not discard recognized words.
          voices = analyzeVoices(runtime, reader, {
            backend:this.#backend, limit:Math.max(1, Math.floor(this.#cpuWorkers / 3)),
            signal:controller.signal, onProgress:onSpeakerProgress, pool:this.#voiceWorkers,
            priming:warming?.voice, speakerWeights, speech:this.#model,
            source:live ? undefined : {file, movie, language:this.#language}
          }, start).finally(closeVoice).then(diarization => ({diarization}), speakerError => ({speakerError}));
        }
        worker.postMessage({
          beam, wordScores, spelling, useTable, acousticOnly, live:inputPort, previews:Boolean(onPartial),
          previous:previousSegments?.map(({start,end,text,words})=>({start,end,text,words})),
          audioPorts, port: port2, size: file.size, backend: this.#backend, cpuWorkers:this.#cpuWorkers,
          language: this.#language, ...(fresh ? { wasm: runtime.wasm } : {})
        }, transfers);
      });
    } catch (error) {
      if (textReady && controller.signal.aborted) throw error;
      this.close();
      if (segments.length && parts.length) {
        const end = segments.at(-1).end;
        onAudio?.(playbackWave(parts, end), end);
      }
      throw error;
    } finally {
      for (const release of preparation) release();
      port1.close();
      signal?.removeEventListener('abort', cancel);
      this.#active = null;
      if (worker) worker.onmessage = worker.onmessageerror = worker.onerror = null;
    }
  }

  close() {
    this.#review?.reject(new DOMException('Word review stopped', 'AbortError'));
    this.#review=null;
    this.#warming?.controller.abort();
    this.#warming = null;
    for (const worker of this.#voiceWorkers) worker.terminate();
    this.#voiceWorkers.length = 0;
    for (const helper of this.#helpers) helper.terminate();
    this.#helpers.length = 0;
    this.#worker?.terminate();
    this.#worker = null;
    this.#tableLoaded = false;
    this.#active?.controller.abort();
    this.#active?.reject?.(new DOMException('Распознавание остановлено.', 'AbortError'));
  }
}

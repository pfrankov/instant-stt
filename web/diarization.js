import { prepareRuntime } from './resource.js';
import { serveFile } from './read-ahead.js';
import { isMovie } from './soundtrack.js';
import { workerLimit } from './parallelism.js';
import { cacheState, forgetWeights, groupState, loadFiles } from './models.js';
import { voiceModels, speakerModelBytes } from './voice-models.js';
import { regroup, checkCount } from './speaker-groups.js';

export { speakerModelBytes };
export { labelSpeakers } from './speaker-text.js';

export function speakerModelState() {
  return groupState(voiceModels);
}

export async function forgetSpeakerModels() {
  await Promise.all(
    voiceModels.map(async m => {
      if ((await cacheState(m.sha256)) !== 'missing') await forgetWeights(m.sha256, m.name);
    })
  );
}

// Keep the regroup closure independent of the reader, its file and its workers.
function resultFor({ grouping, type, ...result }, start) {
  return {
    ...result,
    totalMs: performance.now() - start,
    maxSpeakers: grouping.limit,
    regroup: count => regroup(grouping, count)
  };
}

export async function prepareSpeakerModels({ signal, onProgress } = {}) {
  const controller = new AbortController();
  try {
    const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    await loadFiles(voiceModels, active, onProgress, {saveOnly:true});
  } finally {
    controller.abort();
  }
}

// The joint pipeline uses the feature worker as coordinator. A standalone
// diarize call owns a reader but uses exactly the same model and grid code.
export async function analyzeVoices(runtime, reader, {
  backend, limit, signal, onProgress, pool, priming, speakerWeights, speech, source
}, start) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const workers = pool ?? [];
  let cancel, failed, replay,
    message,
    complete = false;
  try {
    const data = await new Promise((resolve, reject) => {
      cancel = () => reject(signal.reason);
      failed = e => reject(new Error(e.message || 'Speaker reader failed'));
      reader.addEventListener('error', failed);
      reader.addEventListener('messageerror', failed);
      signal?.addEventListener('abort', cancel, { once: true });
      async function prepare(windows) {
        if (priming) await priming;
        controller.signal.throwIfAborted();
        const ports = [];
        const cpuLanes = windows ? Math.max(1, Math.min(limit, Math.floor(windows / 3))) : 1;
        let loading = speakerWeights;
        async function startLane(index, requested, transfer) {
          const fresh = !workers[index];
          controller.signal.throwIfAborted();
          const helper = (workers[index] ??= new Worker(runtime.worker));
          const channel = new MessageChannel();
          ports[index] = channel.port1;
          const device = new Promise(ready => {
            helper.onerror = helper.onmessageerror = e =>
              reject(new Error(e.message || 'Speaker worker failed'));
            helper.onmessage = ({ data }) => {
              if (data.type === 'error') reject(new Error(data.message));
              else ready(data);
            };
          });
          // Start compiling before the weights arrive. The first message
          // on a fresh lane carries verified weights, then only audio.
          helper.postMessage({
            type: 'voice-model', port: channel.port2,
            share: !index && cpuLanes > 1,
            ...(fresh ? { wasm: runtime.wasm, backend: requested } : {})
          }, [channel.port2]);
          if (fresh) {
            const weights = await (loading ??= loadFiles(voiceModels, controller.signal, onProgress, {speech}));
            controller.signal.throwIfAborted();
            if (!index) onProgress?.({ type: 'loading' });
            channel.port1.postMessage(weights, transfer ? weights.map(w => w.buffer) : []);
          }
          return device;
        }
        const first = await startLane(0, backend, true);
        controller.signal.throwIfAborted();
        const count = first.backend === 'CPU' ? cpuLanes : 1;
        loading = first.weights;
        await Promise.all(Array.from({ length: count - 1 }, (_, i) => startLane(i + 1, 'cpu', i + 2 === count)));
        controller.signal.throwIfAborted();
        const ceiling = navigator.deviceMemory >= 8 ? 32 : navigator.deviceMemory >= 4 ? 12 : 6;
        const width = Math.min(first.capacity, ceiling);
        reader.postMessage(
          { type: 'voice-ready', ports, width, backend: first.backend, fallback: first.fallback },
          ports
        );
      }
      message = ({ data }) => {
        try {
          if (data.type === 'error' || data.type === 'voice-error') reject(new Error(data.message));
          else if (data.type === 'opened') prepare(data.windows).catch(reject);
          else if (data.type === 'voice-source') {
            replay = data.port;
            serveFile(replay, source.file);
            replay.postMessage({movie:source.movie, language:source.language, size:source.file.size});
          } else if (data.type === 'diarized') resolve(data);
          else onProgress?.(data);
        } catch (e) {
          reject(e);
        }
      };
      reader.addEventListener('message', message);
    });
    const result = resultFor(data, start);
    complete = true;
    return result;
  } catch (error) {
    reader.postMessage({ type: 'voice-cancel' });
    throw error;
  } finally {
    controller.abort();
    replay?.close();
    reader.removeEventListener('message', message);
    reader.removeEventListener('error', failed);
    reader.removeEventListener('messageerror', failed);
    signal?.removeEventListener('abort', cancel);
    for (const w of workers) {
      w.onerror = w.onmessageerror = w.onmessage = null;
      if (!pool || !complete) w.terminate();
    }
    if (!complete) workers.length = 0;
  }
}

export async function diarize(file, { backend = 'auto', cpuWorkers, speakers, signal, onProgress } = {}) {
  if (!(file instanceof Blob) || !file.size) throw new TypeError('Expected a nonempty audio or video file');
  if (!['auto', 'cpu', 'webgpu'].includes(backend)) throw new RangeError('Unknown backend');
  checkCount(speakers);
  const limit = workerLimit(cpuWorkers, navigator.hardwareConcurrency, navigator.deviceMemory);
  signal?.throwIfAborted();
  const start = performance.now();
  const [runtime, movie] = await Promise.all([prepareRuntime(signal), isMovie(file)]);
  signal?.throwIfAborted();
  const reader = new Worker(runtime.worker);
  const { port1, port2 } = new MessageChannel();
  try {
    serveFile(port1, file);
    reader.postMessage(
      {
        type: 'voice-reader',
        wasm: runtime.wasm,
        file: port2,
        movie,
        size: file.size,
        speakers
      },
      [port2]
    );
    return await analyzeVoices(runtime, reader, { backend, limit, signal, onProgress }, start);
  } finally {
    port1.close();
    reader.terminate();
  }
}

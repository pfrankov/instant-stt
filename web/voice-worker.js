import init, { SpeakerEngine } from './runtime.js';
import { InferenceTime } from './compute.js';
import { voiceBatches, voiceGrid, liveVoices } from './voice-batches.js';
import { buildGroups, regroup } from './speaker-groups.js';

const stamp = () => performance.timeOrigin + performance.now();
const failed = e => self.postMessage({ type: 'error', message: e.message || String(e) });

let engine, activePort;
export async function voiceModel({ wasm, backend, weights, port, share }) {
  if (!engine) {
    await init({ module_or_path: wasm });
    // A cached warmup already has both files. During recognition compile
    // the fixed speaker kernels while the page reads the two checkpoints.
    const startup = !weights && backend !== 'cpu' ? SpeakerEngine.prepare_gpu(backend) : undefined;
    if (!weights) weights = await new Promise((resolve, reject) => {
      port.onmessage = ({data}) => resolve(data);
      port.onmessageerror = () => reject(Error('Invalid speaker weights'));
    });
    engine = await SpeakerEngine.load(...weights, backend, await startup);
  }
  activePort?.close();
  activePort = port;
  const actual = () => ({ backend: engine.backend, fallback: engine.fallback });
  const reuse = share && engine.backend === 'CPU' ? weights : undefined;
  self.postMessage({ type: 'device', capacity: engine.capacity, ...actual(), weights:reuse },
    reuse ? reuse.map(w => w.buffer) : []);
  if (!port) return; // Cached model prepared before a recording was chosen.
  // Never borrow the same WASM model twice while WebGPU is in flight.
  port.onmessage = async ({ data: { pcm, last } }) => {
    try {
      const start = stamp();
      const result = await engine.analyze(pcm, last);
      const end = stamp();
      const activity = result.take_activity();
      const support = result.take_support();
      const vectors = result.into_vectors();
      port.postMessage({ start, end, activity, support, vectors, ...actual() }, [
        activity.buffer,
        support.buffer,
        vectors.buffer
      ]);
    } catch (error) {
      failed(error);
    }
  };
}

function lane(port) {
  let waiting, fail;
  port.onmessage = ({ data }) => waiting(data);
  port.onmessageerror = () => fail(Error('Invalid speaker inference reply'));
  return ({ pcm, last }) =>
    new Promise((resolve, reject) => {
      waiting = resolve;
      fail = reject;
      port.postMessage({ pcm, last }, [pcm.buffer]);
    });
}

export async function liveVoiceReader({live}) {
  return voiceReader(null, undefined, undefined, live);
}

export async function voiceReader(audio, speakers, cancel, live) {
  let first = await audio?.next_pcm();
  if (!live && !first?.length) throw Error('Empty recording');
  const total = audio?.duration;
  const grid = voiceGrid(total);
  const { windows } = grid;
  const pending = new Promise(resolve => {
    self.onmessage = ({ data }) => {
      if (data.type === 'voice-cancel') {
        cancel?.();
        resolve(null);
      } else resolve(data);
    };
  });
  self.postMessage({ type: 'opened', windows });
  const config = await pending;
  if (!config) return;
  if (audio?.begin) first = await audio.begin(first);
  const lanes = config.ports.map(lane);
  let { backend, fallback } = config;
  const active = () => ({ backend, fallback, cpuWorkers: backend === 'CPU' ? lanes.length : 0 });
  self.postMessage({ type: 'ready', total, ...active() });
  const started = performance.now();
  const time = new InferenceTime();
  const capacity = Math.min(config.width, windows ?? config.width);
  function report(data, samples, boundary) {
    if (data.backend === 'CPU') {
      backend = 'CPU';
      fallback ||= data.fallback;
    }
    time.add(data.start, data.end);
    time.retireBefore(boundary ?? data.end);
    self.postMessage({
      type: 'analyzing',
      processedSeconds: samples / 16000,
      total,
      computeMs: time.ms,
      ...active()
    });
  }
  async function fromFile() {
    let samples = 0;
    const packets = [], queue = [];
    async function collect() {
      const next = queue.shift();
      const data = await next.reply;
      const { activity, support, vectors } = data;
      packets.push({ activity, support, vectors });
      samples = next.samples;
      report(data, samples, queue[0]?.submitted);
    }
    let k = 0;
    for await (const batch of voiceBatches(audio, first, capacity, grid.step, Boolean(cancel), grid.starts)) {
      // The reader prepares the next job during inference. Each lane has
      // one outstanding call. Retire in file order, not completion order.
      if (queue.length === lanes.length) await collect();
      const submit = lanes[k++ % lanes.length];
      queue.push({ samples: batch.samples, submitted: stamp(), reply: submit(batch) });
      if (k === 1 && cancel) await collect();
    }
    while (queue.length) await collect();
    return {packets, duration:samples / 16000, step:grid.step, starts:grid.starts};
  }
  async function analyze(batch) {
    const data = await lanes[0](batch);
    report(data, batch.samples);
    return data;
  }
  function preview({packets, duration, step, starts}) {
    const start = stamp();
    // Keep the quadratic clustering workspace small during a long meeting.
    const result = regroup(buildGroups(packets, duration, step, {anchorLimit:160,starts}));
    time.add(start, stamp());
    self.postMessage({type:'partial', duration, ...result});
  }
  const {packets, duration, step, starts} = live ? await liveVoices(live, capacity, analyze, preview) : await fromFile();
  self.postMessage({ type: 'grouping', duration });
  const start = stamp();
  const grouping = buildGroups(packets, duration, step, {starts});
  const result = regroup(grouping, speakers && Math.min(speakers, grouping.limit));
  time.add(start, stamp());
  self.postMessage(
    {
      type: 'diarized',
      ...result,
      grouping,
      duration,
      computeMs: time.ms,
      elapsedMs: performance.now() - started,
      ...active()
    },
    [grouping.activity.buffer, grouping.support.buffer, grouping.vectors.buffer]
  );
}

// Both consumers run in this worker and share read-only PCM. Enqueue the
// original views by byte length. A Blob round trip copies each queued window
// and can fail in a WebKit worker launched from a local HTML file.
export function speakerFeed(duration, reopen) {
  const highWaterMark = (navigator.deviceMemory >= 8 ? 256 : 64) * 1024 * 1024;
  const { readable, writable } = new TransformStream(undefined, undefined,
    new ByteLengthQueuingStrategy({ highWaterMark }));
  const input = readable.getReader(),
    output = writable.getWriter();
  let closed = false, waiting = true, buffered = 0, replay;
  function cancel() {
    // Release a producer waiting for space, even during a model download.
    closed = true;
    input.cancel().catch(() => {});
  }
  const reader = {
    duration,
    async begin(first) {
      waiting = false;
      if (!closed) return first;
      // The model arrived after the queue filled. Decode the local source
      // once for speakers, preserving the original grid and all samples.
      replay = await reopen();
      return replay.next_pcm();
    },
    async next_pcm() {
      if (replay) return replay.next_pcm();
      return (await input.read()).value;
    }
  };
  voiceReader(reader, undefined, cancel)
    .catch(e => {
      self.postMessage({ type: 'voice-error', message: e.message || String(e) });
    })
    .finally(() => { replay?.free(); cancel(); });
  return pcm => {
    if (closed) return;
    // Do not hold up recognition behind an unavailable speaker host.
    // Once inference starts, normal stream backpressure bounds the queue.
    if (waiting && pcm && (buffered += pcm.byteLength) > highWaterMark) {
      cancel();
      return;
    }
    return (pcm ? output.write(pcm) : output.close()).catch(error => {
      if (!closed) throw error;
    });
  };
}

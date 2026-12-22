import { frameStep, maxStep } from './speaker-groups.js';
import { liveReader } from './live-audio.js';

const size = 160000;
const minStep = maxStep / 3;

// A short discussion may provide only one example of a participant. Use
// denser observations when they fit in 32 windows. Long recordings keep
// the 8.1 s stride, independently of the device's inference batch size.
export function voiceGrid(seconds) {
  if (!(seconds > 0 && Number.isFinite(seconds))) return { step: maxStep, windows: undefined };
  const tail = Math.max(0, Math.round(seconds * 16000) - size);
  const step = Math.min(maxStep, Math.max(minStep, Math.ceil(tail / (31 * frameStep))));
  if (step > minStep && step < maxStep) {
    // Retain 32 observations spread over the same 2.7 s lattice as short
    // clips. Their start times must stay valid when another word arrives.
    const span = Math.ceil(tail / (minStep * frameStep));
    const starts = Array.from({length:32}, (_, i) => Math.floor(i * span / 31) * minStep);
    return {step, windows:starts.length, starts};
  }
  return { step, windows: 1 + Math.ceil(tail / (step * frameStep)) };
}

// The ASR decoder's silence cuts are independent of speaker boundaries.
// Reframe its PCM stream on an exact grid, keeping just the last overlap.
// EOF at a window boundary must not create an extra all-padding window.
export async function* voiceBatches(audio, first, width, step = maxStep, early = false, starts) {
  let window = 0;
  let chunk = first,
    offset = 0,
    samples = 0;
  let history;
  while (true) {
    // Start the first inference from the first ten seconds as the rest
    // of the file decodes. Preserve exactly the same overlapping grid.
    const count = early && !samples ? 1 : width;
    const pcm = new Float32Array(size * count);
    for (let i = 0; i < count; i++) {
      const at = i * size;
      let used = 0;
      if (history) {
        pcm.set(history, at);
        used = history.length;
      }
      while (used < size) {
        if (offset === chunk.length) {
          chunk = await audio.next_pcm();
          offset = 0;
          if (!chunk) {
            if (used > (history?.length ?? 0))
              yield { pcm: pcm.subarray(0, at + size), samples, last: used };
            else if (i) yield { pcm: pcm.subarray(0, at), samples, last: size };
            return;
          }
        }
        const n = Math.min(size - used, chunk.length - offset);
        pcm.set(chunk.subarray(offset, offset + n), at + used);
        offset += n;
        samples += n;
        used += n;
      }
      const hop = starts?.[window+1] != null ? starts[window+1] - starts[window] : step;
      history = pcm.subarray(at + hop * frameStep, at + size);
      window++;
    }
    history = history.slice();
    yield { pcm, samples, last: size };
  }
}

// A complete 10 s observation is immutable. Every third dense observation
// also belongs to the long-file grid. Only the last partial one can grow.
// Intermediate clips choose 32 of the dense observations. A change in
// duration reselects cached vectors without reprocessing older audio.
export async function liveVoices(port, width, analyze, update) {
  const read = liveReader(port);
  const saved = new Map();
  const period = 32768;
  let minimum = period;
  try {
    for (;;) {
      const { samples, ended, preview } = await read(minimum, 0, 0);
      if (!samples) throw Error('Empty recording');
      const duration = samples / 16000;
      const grid = voiceGrid(duration);
      // After a slow first download EOF may already be known. In that case
      // request exactly the file grid, without any speculative observations.
      const dense = !ended && grid.starts;
      let windows = dense ? 1 + grid.starts.at(-1) / minStep : grid.windows;
      const offset = i => (dense ? i * minStep : grid.starts?.[i] ?? i * grid.step) * frameStep;
      // An idle take still needs every complete observation. Only the
      // growing, padded last one and the provisional grouping can wait.
      if (!ended && !preview && offset(windows-1)+size>samples) windows--;
      const packets = [];
      const before = performance.now();
      for (let i = 0; i < windows;) {
        const at = offset(i);
        const last = Math.min(size, samples - at);
        const hit = saved.get(at);
        if (hit?.length === last) {
          packets.push(hit);
          i++;
          continue;
        }
        let count = 1;
        while (count < width && i + count < windows && !saved.has(offset(i + count))) count++;
        const end = Math.min(samples, offset(i + count - 1) + size);
        const length = end - at;
        const {pcm: source} = await read(0, at, length);
        const pcm = length === size && count === 1 ? source : new Float32Array(size * count);
        if (pcm !== source) for (let k = 0; k < count; k++) {
          const from = offset(i + k) - at;
          pcm.set(source.subarray(from, from + size), k * size);
        }
        const data = await analyze({pcm, last: end - offset(i + count - 1), samples: end});
        for (let k = 0; k < count; k++) {
          const start = offset(i + k);
          const part = {length: Math.min(size, end - start)};
          for (const key of ['activity', 'support', 'vectors']) {
            const n = data[key].length / count;
            part[key] = data[key].subarray(k * n, (k + 1) * n);
          }
          saved.set(start, part);
          packets.push(part);
        }
        i += count;
      }
      if (ended || preview) {
        const selected = dense ? grid.starts.map(at => packets[at / minStep]) : packets;
        const result = {packets:selected, duration, step:grid.step, starts:grid.starts};
        if (ended) return result;
        update(result);
      }
      const cost = Math.ceil((performance.now() - before) * 16);
      minimum = samples + Math.max(period, Math.min(8 * 16000, 6 * cost));
    }
  } finally {
    port.close();
  }
}

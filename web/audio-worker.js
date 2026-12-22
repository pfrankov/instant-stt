import init, { AudioFile, FeatureExtractor, Features } from './runtime.js';
import { movieAudio } from './movie.js';
import { movieTimeline, playbackPart } from './soundtrack.js';
import { speakerFeed, voiceReader } from './voice-worker.js';
import { localFile, readAhead } from './read-ahead.js';

export function waveLevels(pcm) {
  const levels=new Uint8Array(Math.ceil(pcm.length/1600));
  for(let i=0;i<levels.length;i++){
    const end=Math.min((i+1)*1600,pcm.length);
    let sum=0;
    for(let p=i*1600;p<end;p++)sum+=pcm[p]*pcm[p];
    levels[i]=Math.min(255,Math.round(375*Math.sqrt(Math.sqrt(sum/(end-i*1600)))));
  }
  return levels;
}

export function source(port, size) {
  return readAhead(
    size,
    (start, end) =>
      new Promise(resolve => {
        port.onmessage = ({ data }) => resolve(data);
        port.postMessage({ start, end });
      })
  );
}

async function openAudio({ wasm, file, size, movie, language }) {
  await init({ module_or_path: wasm });
  // This dedicated port can fetch another range while the codec runs.
  // The direct reader shares a port with model requests and stays serial.
  const input = localFile(file, size);
  if (!movie) return AudioFile.open(readAhead(size, input.read, true), size, language);
  const metadata = await movieAudio(input);
  const { stream } = metadata;
  const edits = movieTimeline(metadata);
  const audio = await AudioFile.open(readAhead(stream.size, stream.read, true), stream.size, language);
  if (edits) audio.set_timeline(edits);
  return audio;
}

export async function readVoices(data) {
  const audio = await openAudio(data);
  try {
    await voiceReader(audio, data.speakers);
  } finally {
    audio.free();
    data.file?.close();
  }
}

// Keep packet decoding and feature extraction off the WebGPU worker. Neither
// helper holds the checkpoint. Buffers change owners at each handoff.
export async function packets(data) {
  const { control, output } = data;
  const audio = await openAudio(data);
  if (data.gaps) audio.refine(data.gaps);
  output.postMessage({ type: 'open', duration: audio.duration });
  let demand = 0,
    busy = false;
  control.onmessage = async ({ data: n }) => {
    demand += n;
    if (busy) return;
    busy = true;
    try {
      while (demand > 0) {
        const pcm = await audio.next_pcm();
        if (!pcm) {
          output.postMessage({ type: 'end' });
          audio.free();
          control.close();
          return;
        }
        output.postMessage({ type: 'pcm', pcm }, [pcm.buffer]);
        demand--;
      }
      busy = false;
    } catch (e) {
      output.postMessage({ type: 'error', message: e.message || String(e) });
      control.close();
    }
  };
}

export async function features({ wasm, input, output, playback, diarization, beam, recheck, raw }) {
  await init({ module_or_path: wasm });
  const fbank = raw ? undefined : FeatureExtractor.create(false, beam);
  let voices;
  async function reopen() {
    // Ask for a local reader only on overflow and only after the
    // speaker models are verified. A failed download needs no second read.
    const {port1, port2} = new MessageChannel();
    try {
      const source = new Promise((resolve, reject) => {
        port1.onmessage = ({data}) => resolve(data);
        port1.onmessageerror = () => reject(Error('Invalid speaker source'));
      });
      self.postMessage({type:'voice-source', port:port2}, [port2]);
      const audio = await openAudio({wasm, file:port1, ...await source});
      return {next_pcm:() => audio.next_pcm(), free() { port1.close(); audio.free(); }};
    } catch (error) {
      port1.close();
      throw error;
    }
  }
  // The codec can decode the next packet while this worker reads the
  // previous window. Only an explicit second pass needs the PCM as well.
  function extract(data) {
    if (data.type === 'open' && diarization) voices = speakerFeed(data.duration, reopen);
    if (data.type === 'end') {
      output.postMessage({ type: 'end', playback });
      return voices?.();
    }
    if (data.type !== 'pcm') return output.postMessage(data);
    const queued = voices?.(raw || recheck ? data.pcm.slice() : data.pcm);
    const part = playback ? playbackPart(data.pcm) : undefined;
    if(raw){
      const pcm=data.pcm;
      const levels=waveLevels(pcm);
      const transfer=[levels.buffer,pcm.buffer];
      output.postMessage({type:'window',samples:pcm.length,part,pcm,levels},transfer);
      return queued;
    }
    const w = fbank.extract(data.pcm);
    const samples = w.samples,
      levels = w.take_levels(),
      frames = w.into_frames();
    const pcm = recheck ? data.pcm : undefined;
    const transfer = [levels.buffer, frames.buffer];
    if (pcm) transfer.push(pcm.buffer);
    output.postMessage({ type: 'window', samples, levels, frames, part, pcm }, transfer);
    return queued;
  }
  // Preserve order and propagate backpressure to the four-window producer.
  let pending = Promise.resolve();
  input.onmessage = ({ data }) => {
    pending = pending.then(() => extract(data)).catch(e => {
      input.close();
      output.postMessage({ type: 'error', message: e.message || String(e) });
    });
  };
}

// Up to four PCM windows can be in flight. Keep at most one more batch
// of features ready, independent of file length. Deliver errors in order.
export function stream({ control, input, waveform }, collectPCM) {
  return new Promise((opened, reject) => {
    const queue = [];
    let samples = 0, total;
    let target = 0,
      sent = 0,
      wake,
      done = false;
    // Each queued review window holds at most 1.47 MiB of PCM. Limit
    // read-ahead independently of the number of windows in flight.
    const ahead = collectPCM ? (navigator.deviceMemory >= 8 ? 48 : 16) : Infinity;
    function prefetch(count) {
      target = Math.max(target, count);
      const n = Math.min(4 - sent, Math.min(ahead,target) - queue.length - sent);
      if (!done && n > 0) {
        sent += n;
        control.postMessage(n);
      }
    }
    function waitFor(count, budget) {
      if (done || queue.length >= count) return;
      return new Promise(resolve => {
        let timer;
        function finish() {
          wake = undefined;
          clearTimeout(timer);
          resolve();
        }
        wake = () => { if (done || queue.length >= count) finish(); };
        if (budget) timer = setTimeout(finish, budget);
      });
    }
    async function next_window(budget) {
      if (done && !queue.length) return;
      prefetch(1);
      if (!queue.length) {
        await waitFor(1, budget);
        // A time limit is neither EOF nor a consumed prefetch credit.
        if (!queue.length) return null;
      }
      target--;
      const data = queue.shift();
      if (data.type === 'error') throw Error(data.message);
      if (data.type === 'window') {
        if (!data.frames) return data;
        collectPCM?.(data.pcm);
        return Features.from_parts(data.samples, data.frames, data.levels);
      }
    }
    function free() {
      control.close();
      input.close();
    }
    input.onmessageerror = () => {
      const error = Error('Invalid audio worker response');
      reject(error);
      queue.push({ type: 'error', message: error.message });
      done = true;
      wake?.();
    };
    input.onmessage = ({ data }) => {
      if (data.type === 'open') {
        total = data.duration;
        opened({ duration: data.duration, hasTranscript:Boolean(collectPCM), buffered:() => queue.length, prefetch, waitFor, next_window, free });
        return;
      }
      if (waveform && data.type === 'window') {
        // One byte per 100 ms. Keep the original buffer for the segment
        // and send the overview as soon as the decoder has the samples.
        const start = samples / 16000;
        samples += data.samples;
        self.postMessage({type:'waveform', start, end:samples / 16000, total, levels:data.levels});
      }
      if (data.part || data.playback) self.postMessage({ type: 'audio', part: data.part });
      queue.push(data);
      sent--;
      if (data.type !== 'window') done = true;
      else prefetch(0);
      wake?.();
    };
  });
}

// Pickers and drops can omit the MIME type or use a generic binary type.
// An SDK caller can also pass a Blob with no name. Preserve the streaming
// path for known audio inputs, including M4A and already prepared tracks.
export async function isMovie(file) {
  const name = file.name || '';
  if (/\.(mp4|mov)$/i.test(name)) return true;
  if (/\.m4a$/i.test(name)) return false;
  const type = file.type.split(';')[0];
  if (['video/mp4', 'video/quicktime', 'video/x-quicktime'].includes(type)) return true;
  if (type.startsWith('audio/') && type !== 'audio/mp4') return false;
  const head = new Uint8Array(await file.slice(4, 8).arrayBuffer());
  return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(String.fromCharCode(...head));
}

const rate = 16000;
const maxBytes = 0xffffffff - 36;
export {rate as waveRate};
export const maxWaveSamples = Math.floor(maxBytes / 2);

// Use one presentation clock for ASR, voice analysis and review. Cumulative
// rounding keeps edits accurate even when the movie uses a 600 Hz clock.
export function movieTimeline({ duration, audioDuration, editList }) {
  const plan = [];
  let seconds = 0,
    sent = 0;
  const sample = t => {
    const n = Math.round(t * rate);
    if (n * 2 > maxBytes) throw Error('Movie is too long');
    return n;
  };
  const edits = editList.length ? editList : [{ start: 0, length: audioDuration }];
  for (const { start, length } of edits) {
    seconds += length;
    const end = sample(seconds);
    if (end > sent) plan.push(start === null ? -1 : sample(start), end - sent);
    sent = end;
  }
  // Fragmented files can omit durations. Leave the decoder in charge of EOF.
  if (!sent) return;
  if (sample(duration) > sent) plan.push(-1, sample(duration) - sent);
  return new Int32Array(plan);
}

// Microphone recordings and the movie player both use mono PCM16.
// A movie can send its original float samples directly to the models.
export function playbackPart(pcm) {
  const raw = new Int16Array(pcm.length);
  writePCM16(raw, pcm);
  return new Blob([raw]);
}

export function writePCM16(raw, pcm) {
  for (let i = 0; i < pcm.length; i++) raw[i] = Math.min(32767, Math.max(-32768, Math.round(pcm[i] * 32768)));
}

function waveHeader(size) {
  const bytes = new Uint8Array(44);
  const v = new DataView(bytes.buffer);
  v.setUint32(0, 0x52494646); // RIFF
  v.setUint32(4, 36 + size, true);
  v.setUint32(8, 0x57415645); // WAVE
  v.setUint32(12, 0x666d7420);
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  v.setUint32(36, 0x64617461); // data
  v.setUint32(40, size, true);
  return bytes;
}

// Retain only immutable Blob parts on the page. They survive immediate
// worker cancellation and can be trimmed to the last recognized sample.
export function playbackWave(parts, seconds) {
  const audio = new Blob(parts);
  const pcm = seconds == null ? audio : audio.slice(0, Math.round(seconds * rate) * 2);
  if (pcm.size > maxBytes) throw Error('Movie is too long');
  return new Blob([waveHeader(pcm.size), pcm], { type: 'audio/wav' });
}

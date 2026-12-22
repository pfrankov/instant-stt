// A recording may have a video track the browser cannot decode. Give the
// existing WASM audio demuxer only the chosen sound track. All offsets here
// are file offsets or offsets into the bounded movie index, never frame data.
import {
  block,
  maxIndex,
  invalid,
  view,
  text,
  integer,
  header,
  children,
  child,
  fields,
  box,
  read
} from './movie-box.js';
import { fragmentIndex, packetEdits } from './movie-fragments.js';

function ticks(bytes, box) {
  const version = fields(bytes, box, 1).getUint8(0);
  if (version > 1) invalid();
  const data = fields(bytes, box, version ? 32 : 20);
  const scale = data.getUint32(version ? 20 : 12);
  if (!scale) invalid();
  const duration = version ? data.getBigUint64(24) : BigInt(data.getUint32(16));
  const unknown = version ? 0xffffffffffffffffn : 0xffffffffn;
  return { scale, seconds: duration === unknown ? 0 : integer(Number(duration)) / scale };
}

// QuickTime stores some ALAC configurations under wave. Expose its
// children directly, leaving the sample entry length and every offset intact.
function audioTrack(bytes, trak) {
  const mdia = child(bytes, trak, 'mdia');
  if (!mdia) return;
  const hdlr = child(bytes, mdia, 'hdlr');
  if (!hdlr || hdlr.end - hdlr.start < 12 || text(bytes, hdlr.start + 8) !== 'soun') return;
  const tkhd = child(bytes, trak, 'tkhd');
  const track = fields(bytes, tkhd, 24);
  if (track.getUint8(0) > 1) invalid();
  const id = track.getUint32(track.getUint8(0) === 1 ? 20 : 12);
  const enabled = Boolean(track.getUint32(0) & 1);
  const timing = ticks(bytes, child(bytes, mdia, 'mdhd'));
  const minf = child(bytes, mdia, 'minf');
  const stbl = minf && child(bytes, minf, 'stbl');
  const stsd = stbl && child(bytes, stbl, 'stsd');
  if (!stsd || !fields(bytes, stsd, 8).getUint32(4)) return;
  const entry = children(bytes, stsd, 8).next().value;
  const codec = entry?.type;
  if (codec === 'alac') {
    const version = fields(bytes, entry, 10).getUint16(8);
    const wave = child(bytes, entry, 'wave', [28, 44, 64][version] ?? invalid());
    if (wave && child(bytes, wave, 'alac')) {
      view(bytes).setUint32(wave.at, wave.start - wave.at);
      bytes.set([102, 114, 101, 101], wave.at + 4); // free
    }
  }
  const supported = [
    'mp4a',
    'alac',
    'sowt',
    'twos',
    'in24',
    'in32',
    'fl32',
    'fl64',
    'lpcm',
    'raw ',
    '.mp3',
    'mp3 ',
    'Opus',
    'fLaC'
  ].includes(codec);
  return { id, trak, stbl, timing, enabled, supported };
}

function edits(bytes, track, movie, fragmented) {
  const edts = child(bytes, track.trak, 'edts');
  const elst = edts && child(bytes, edts, 'elst');
  if (!elst) return [];
  const v = fields(bytes, elst, 8);
  const version = v.getUint8(0);
  const count = v.getUint32(4);
  const width = version === 1 ? 20 : 12;
  if (version > 1 || count > 4096 || count * width > v.byteLength - 8) invalid();
  const result = [];
  for (let i = 0; i < count; i++) {
    const p = 8 + i * width;
    const len = version ? integer(Number(v.getBigUint64(p))) : v.getUint32(p);
    const time = version ? integer(Number(v.getBigInt64(p + 8))) : v.getInt32(p + 4);
    if (time < -1 || v.getInt32(p + width - 4) !== 0x10000) throw Error('Unsupported movie edit rate');
    if (len || (fragmented && time >= 0 && i === count - 1))
      result.push({
        start: time === -1 ? null : time / track.timing.scale,
        length: len ? len / movie.scale : Infinity
      });
  }
  return result;
}

// stsc describes how many audio packets are in each chunk. stsz gives
// their byte lengths. Remap stco/co64 to consecutive sound-only ranges.
function soundChunks(file, bytes, stbl, start) {
  const wide = child(bytes, stbl, 'co64');
  const offsets = fields(bytes, wide || child(bytes, stbl, 'stco'), 8);
  const layout = fields(bytes, child(bytes, stbl, 'stsc'), 8);
  const sizes = fields(bytes, child(bytes, stbl, 'stsz'), 12);
  const width = wide ? 8 : 4;
  const chunks = offsets.getUint32(4);
  const runs = layout.getUint32(4);
  const fixed = sizes.getUint32(4);
  const samples = sizes.getUint32(8);
  if (!chunks || !samples) throw Error('No audio track');
  if (
    chunks > (offsets.byteLength - 8) / width ||
    !runs ||
    runs > (layout.byteLength - 8) / 12 ||
    (!fixed && samples > (sizes.byteLength - 12) / 4) ||
    layout.getUint32(8) !== 1
  )
    invalid();
  if (chunks > 1_000_000) invalid();
  const source = new Float64Array(chunks);
  const target = new Float64Array(chunks + 1);
  let reordered = false;
  let sample = 0,
    run = 0,
    offset = start,
    indexSize = 0,
    end = -1;
  for (let i = 0; i < chunks; i++) {
    const index = 8 + i * width;
    const pos = wide ? integer(Number(offsets.getBigUint64(index))) : offsets.getUint32(index);
    if (run + 1 < runs && layout.getUint32(8 + 12 * (run + 1)) === i + 1) run++;
    const count = layout.getUint32(12 + 12 * run);
    if (!count || sample + count > samples || layout.getUint32(16 + 12 * run) !== 1) invalid();
    let length = count * fixed;
    if (!fixed) for (let j = sample; j < sample + count; j++) length += sizes.getUint32(12 + 4 * j);
    sample += count;
    if (!length || pos + length > file.size || offset + length - start > file.size) invalid();
    if (pos < end) reordered = true;
    if (wide) offsets.setBigUint64(index, BigInt(offset));
    else {
      if (offset > 0xffffffff) invalid();
      offsets.setUint32(index, offset);
    }
    if (pos !== end) {
      source[indexSize] = pos;
      target[indexSize++] = offset;
    }
    end = pos + length;
    offset += length;
  }
  if (sample !== samples || run + 1 !== runs) invalid();
  target[indexSize] = offset;
  // Sample tables give playback order. Some editors store chunks in a
  // different physical order. Check overlap without changing playback.
  if (reordered) {
    const order = Uint32Array.from({ length: indexSize }, (_, i) => i);
    order.sort((a, b) => source[a] - source[b]);
    for (let k = 1; k < order.length; k++) {
      const i = order[k - 1];
      if (source[i] + (target[i + 1] - target[i]) > source[order[k]]) invalid();
    }
  }
  return { source, target, indexSize, size: offset - start };
}

// Present one virtual audio file to the demuxer. A logical request can
// span many little audio chunks. Coalesce nearby reads within a bounded
// physical block, and seek across larger video frames without loading them.
function audioView(file, prefix, { source, target, indexSize, size }) {
  return {
    size: prefix.length + size,
    async read(start, end) {
      const out = new Uint8Array(end - start);
      let at = start;
      if (at < prefix.length) {
        out.set(prefix.subarray(at, end));
        at = Math.min(end, prefix.length);
      }
      let lo = 0,
        hi = indexSize;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1;
        if (target[mid] <= at) lo = mid;
        else hi = mid;
      }
      // Limit physical I/O to four blocks in flight even when a logical
      // 512 KiB request spans thousands of interleaved sound packets.
      const to = i => source[i] - target[i] + Math.min(end, target[i + 1]);
      async function copy(first, last, from) {
        const base = source[first] + from - target[first];
        const bytes = new Uint8Array(await file.slice(base, to(last)).arrayBuffer());
        if (bytes.length !== to(last) - base) invalid();
        for (let k = first; k <= last; k++) {
          const p = source[k] - base + from - target[k];
          const stop = Math.min(end, target[k + 1]);
          out.set(bytes.subarray(p, p + stop - from), from - start);
          from = stop;
        }
      }
      const pending = [];
      let i = lo;
      while (at < end) {
        const base = source[i] + at - target[i];
        let last = i;
        while (target[last + 1] < end) {
          const gap = source[last + 1] - to(last);
          if (gap < 0 || gap > 65536 || to(last + 1) - base > block) break;
          last++;
        }
        pending.push(copy(i, last, at));
        i = last + 1;
        at = target[i];
        if (pending.length === 4 || at >= end) {
          await Promise.all(pending);
          pending.length = 0;
        }
      }
      return out.buffer;
    }
  };
}

export async function movieAudio(file) {
  let pos = 0,
    movieBox;
  for (let i = 0; pos < file.size; i++) {
    if (i > 65536) invalid();
    const part = await read(file, pos, Math.min(16, file.size - pos));
    const b = header(part, 0, file.size - pos);
    if (b.type === 'moov') {
      movieBox = { at: pos, start: pos + b.start, end: pos + b.end };
      break;
    }
    pos += b.end;
  }
  if (!movieBox || movieBox.end - movieBox.at > maxIndex) invalid();
  const bytes = await read(file, movieBox.at, movieBox.end - movieBox.at);
  const root = header(bytes, 0, bytes.length);
  const mvhd = child(bytes, root, 'mvhd');
  const movie = ticks(bytes, mvhd);
  const tracks = [];
  for (const b of children(bytes, root)) {
    if (b.type !== 'trak') continue;
    const track = audioTrack(bytes, b);
    if (track) tracks.push(track);
  }
  if (!tracks.length) throw Error('No audio track');
  const track = tracks.find(t => t.enabled && t.supported) ?? tracks.find(t => t.supported);
  if (!track) throw Error('Unsupported audio codec');
  const ext = child(bytes, root, 'mvex');
  let editList = edits(bytes, track, movie, Boolean(ext));
  let sound = bytes.subarray(track.trak.at, track.trak.end);
  let index = bytes;
  let table = track.stbl;
  if (ext) {
    // Flatten fragmented metadata only. Both layouts use the same bounded
    // sound-only reader, including files whose video codec is unsupported.
    const flat = await fragmentIndex(file, movieBox.end, bytes, ext, track, editList);
    editList = flat.edits;
    sound = index = flat.sound;
    table = audioTrack(sound, header(sound, 0, sound.length)).stbl;
  }
  editList = packetEdits(index, { ...track, stbl: table }, editList);
  const ftyp = box('ftyp', Uint8Array.of(105, 115, 111, 109, 0, 0, 0, 0, 105, 115, 111, 109));
  const main = bytes.subarray(mvhd.at, mvhd.end);
  const start = ftyp.length + 8 + main.length + sound.length + 16;
  const chunks = soundChunks(file, index, table, start);
  const mdat = box('mdat', new Uint8Array(8));
  view(mdat).setUint32(0, 1);
  view(mdat).setBigUint64(8, BigInt(chunks.size + 16));
  const prefix = new Uint8Array(start);
  prefix.set(ftyp);
  prefix.set(box('moov', main, sound), ftyp.length);
  prefix.set(mdat, start - 16);
  const stream = audioView(file, prefix, chunks);
  return { stream, editList, duration: movie.seconds, audioDuration: track.timing.seconds };
}

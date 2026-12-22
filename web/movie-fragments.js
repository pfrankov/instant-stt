// Fragmented MP4 moves sample tables into moof boxes. Collect only indexes,
// never mdat payloads. Each sound run becomes one ordinary audio chunk.
import { box, child, children, fields, header, integer, invalid, maxIndex, read, view } from './movie-box.js';

const sampleLimit = 4_000_000;
const runLimit = 1_000_000;
function table(type, values, width = 1) {
  const fixed = type === 'stsz' ? 4 : 0;
  const wide = type === 'co64';
  const out = new Uint8Array(8 + fixed + values.length * (wide ? 8 : 4));
  const v = view(out);
  v.setUint32(4 + fixed, values.length / width);
  for (let i = 0; i < values.length; i++) {
    if (wide) v.setBigUint64(8 + i * 8, BigInt(values[i]));
    else v.setUint32(8 + fixed + i * 4, values[i]);
  }
  return box(type, out);
}

// Some files have playable samples in moov before the first fragment.
function initial(bytes, stbl) {
  const get = (name, n = 8) => fields(bytes, child(bytes, stbl, name), n);
  const sz = get('stsz', 12);
  const samples = sz.getUint32(8),
    fixed = sz.getUint32(4);
  const sizes = [],
    times = [],
    layout = [],
    offsets = [];
  if (samples > sampleLimit || (!fixed && samples > (sz.byteLength - 12) / 4)) invalid();
  let duration = 0;
  if (samples) {
    for (let i = 0; i < samples; i++) sizes.push(fixed || sz.getUint32(12 + 4 * i));
    for (const [name, arr, width] of [
      ['stts', times, 2],
      ['stsc', layout, 3]
    ]) {
      const src = get(name),
        runs = src.getUint32(4);
      if (runs > runLimit || runs * width > (src.byteLength - 8) / 4) invalid();
      for (let i = 0; i < runs * width; i++) arr.push(src.getUint32(8 + i * 4));
    }
    let total = 0;
    for (let i = 0; i < times.length; i += 2) {
      total += times[i];
      duration += times[i] * times[i + 1];
    }
    if (total !== samples) invalid();
    const co64 = child(bytes, stbl, 'co64');
    const co = co64 ? fields(bytes, co64, 8) : get('stco');
    const count = co.getUint32(4);
    if (count > runLimit || count > (co.byteLength - 8) / (co64 ? 8 : 4)) invalid();
    for (let i = 0; i < count; i++)
      offsets.push(co64 ? integer(Number(co.getBigUint64(8 + 8 * i))) : co.getUint32(8 + 4 * i));
  }
  return { sizes, times, layout, offsets, duration: integer(duration) };
}

function defaults(bytes, ext) {
  const map = new Map();
  for (const b of children(bytes, ext)) {
    if (b.type !== 'trex') continue;
    const v = fields(bytes, b, 24);
    map.set(v.getUint32(4), {
      description: v.getUint32(8),
      duration: v.getUint32(12),
      size: v.getUint32(16)
    });
  }
  return map;
}

// Without either base-data-offset flag, the base for a later track is
// the previous track's data end. Count its bytes even when it is video.
function parseMoof(bytes, position, defaultMap, track, index, addSpan) {
  let previous = position;
  for (const traf of children(bytes, header(bytes, 0, bytes.length))) {
    if (traf.type !== 'traf') continue;
    const tf = fields(bytes, child(bytes, traf, 'tfhd'), 8);
    const flags = tf.getUint32(0),
      id = tf.getUint32(4);
    const audio = id === track.id;
    const def = defaultMap.get(id);
    if (!def) invalid();
    let p = 8;
    const take = (flag, value) => {
      if (!(flags & flag)) return value;
      p += 4;
      if (p > tf.byteLength) invalid();
      return tf.getUint32(p - 4);
    };
    let base = flags & 0x020000 ? position : previous;
    if (flags & 1) {
      if (tf.byteLength < 16) invalid();
      base = integer(Number(tf.getBigUint64(8)));
      p += 8;
    }
    const description = take(2, def.description);
    const duration = take(8, def.duration),
      size = take(16, def.size);
    if (audio && description !== 1) invalid();
    let offset = base,
      ticks = 0;
    for (const run of children(bytes, traf)) {
      if (run.type !== 'trun') continue;
      const v = fields(bytes, run, 8);
      const options = v.getUint32(0),
        n = v.getUint32(4);
      let at = 8;
      if (options & 1) {
        if (v.byteLength < 12) invalid();
        offset = base + v.getInt32(8);
        at += 4;
      }
      if (options & 4) at += 4;
      const hasTime = !!(options & 0x100),
        hasSize = !!(options & 0x200);
      const width =
        4 * (Number(hasTime) + Number(hasSize) + Number(!!(options & 0x400)) + Number(!!(options & 0x800)));
      if (at + n * width > v.byteLength || n > sampleLimit) invalid();
      if (!n) continue;
      if (audio) {
        if (index.offsets.length >= runLimit || index.sizes.length + n > sampleLimit || offset < 0) invalid();
        index.offsets.push(offset);
        if (index.layout.at(-2) !== n) index.layout.push(index.offsets.length, n, 1);
      } else if (!hasSize) {
        offset = integer(offset + n * size);
        continue;
      }
      for (let i = 0; i < n; i++, at += width) {
        const length = hasSize ? v.getUint32(at + (hasTime ? 4 : 0)) : size;
        offset += length;
        if (!audio) continue;
        const dt = hasTime ? v.getUint32(at) : duration;
        if (!dt || !length) invalid();
        ticks += dt;
        index.sizes.push(length);
        const times = index.times;
        if (times.at(-1) === dt) times[times.length - 2]++;
        else times.push(1, dt);
        if (times.length > 2 * runLimit) invalid();
      }
    }
    previous = integer(offset);
    if (audio && ticks) {
      const time = child(bytes, traf, 'tfdt');
      let start;
      if (time) {
        const v = fields(bytes, time, 8);
        if (v.getUint8(0) > 1) invalid();
        start = v.getUint8(0) ? integer(Number(fields(bytes, time, 12).getBigUint64(4))) : v.getUint32(4);
      }
      addSpan(start, integer(ticks));
    }
  }
}

// Map normal-speed edit-list cuts from media time to the packed PCM
// clock. Positive tfdt gaps represent real silence in the source movie.
function presentation(spans, edits, scale, end) {
  const result = [];
  let i = 0;
  for (const cut of edits.length ? edits : [{ start: 0, length: end / scale }]) {
    if (cut.start === null) {
      result.push(cut);
      continue;
    }
    let at = Math.round(cut.start * scale);
    const stop = Math.min(end, at + Math.round(cut.length * scale));
    if (i > 0 && at < spans[i - 1].end) throw Error('Unsupported movie edit order');
    while (i < spans.length && at < stop) {
      const span = spans[i];
      if (span.end <= at) {
        i++;
        continue;
      }
      const to = Math.min(stop, span.end);
      const start = span.source === null ? null : (span.source + at - span.start) / scale;
      result.push({ start, length: (to - at) / scale });
      at = to;
    }
  }
  if (!result.some(e => e.start !== null)) throw Error('No audio track');
  return result;
}

// A muxer can stretch the first AAC packet to account for video reorder
// delay. The AAC-LC decoder emits exactly 1024 samples regardless of the
// packet timestamp. Keep the intervening silence on the presentation clock.
export function packetEdits(bytes, track, edits) {
  const stsd = child(bytes, track.stbl, 'stsd');
  const entry = children(bytes, stsd, 8).next().value;
  if (entry.type !== 'mp4a' || fields(bytes, entry, 28).getUint16(24) !== track.timing.scale) return edits;
  const v = fields(bytes, child(bytes, track.stbl, 'stts'), 8);
  const runs = v.getUint32(4);
  if (runs > (v.byteLength - 8) / 8) invalid();
  const frame = 1024;
  let standard = false,
    clock = 0,
    start = 0,
    source = 0;
  const spans = [];
  for (let i = 0; i < runs; i++) {
    const n = v.getUint32(8 + 8 * i);
    const dt = v.getUint32(12 + 8 * i);
    if (dt === frame) standard = true;
    // Sub-frame jitter is common after transcoding. Inserting silence for
    // each rounding difference moves the waveform relative to the decoder.
    if (dt < 2 * frame) {
      clock = integer(clock + n * dt);
      continue;
    }
    if (spans.length + n * 2 > 4096) invalid();
    for (let j = 0; j < n; j++) {
      const end = clock + frame;
      spans.push({ start, end, source });
      source += end - start;
      clock = integer(clock + dt);
      spans.push({ start: end, end: clock, source: null });
      start = clock;
    }
  }
  if (!standard || !spans.length) return edits;
  if (clock > start) spans.push({ start, end: clock, source });
  return presentation(spans, edits, track.timing.scale, clock);
}

export async function fragmentIndex(file, pos, bytes, ext, track, edits) {
  const entries = initial(bytes, track.stbl);
  const map = defaults(bytes, ext);
  const spans = [];
  let clock = 0,
    raw = 0;
  function addSpan(start = clock, n) {
    if (start < clock) throw Error('Unsupported movie edit order');
    if (start > clock) spans.push({ start: clock, end: start, source: null });
    clock = integer(start + n);
    if (spans.length && spans.at(-1).source !== null) spans.at(-1).end = clock;
    else spans.push({ start, end: clock, source: raw });
    raw += n;
    if (spans.length > 4096) invalid();
  }
  if (entries.duration) addSpan(0, entries.duration);
  let budget = maxIndex - bytes.length;
  for (let i = 0; pos < file.size; i++) {
    if (i > 65536) invalid();
    const head = await read(file, pos, Math.min(16, file.size - pos));
    const b = header(head, 0, file.size - pos);
    if (b.type === 'moof') {
      budget -= b.end;
      if (budget < 0) invalid();
      parseMoof(await read(file, pos, b.end), pos, map, track, entries, addSpan);
    }
    pos += b.end;
  }
  const { offsets, layout, times, sizes } = entries;
  const stsd = child(bytes, track.stbl, 'stsd');
  let sound = box(
    'stbl',
    bytes.subarray(stsd.at, stsd.end),
    table('stts', times, 2),
    table('stsc', layout, 3),
    table('stsz', sizes),
    table('co64', offsets)
  );
  const mdia = child(bytes, track.trak, 'mdia');
  let old = track.stbl;
  for (const parent of [child(bytes, mdia, 'minf'), mdia, track.trak]) {
    sound = box(
      parent.type,
      bytes.subarray(parent.start, old.at),
      sound,
      bytes.subarray(old.end, parent.end)
    );
    old = parent;
  }
  return { sound, edits: presentation(spans, edits, track.timing.scale, clock) };
}

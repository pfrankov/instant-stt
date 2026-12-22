import assert from 'node:assert/strict';
import test from 'node:test';
import { movieAudio } from '../web/movie.js';
import { localFile, pairedReader, readAhead, serveFile } from '../web/read-ahead.js';
import { packetEdits } from '../web/movie-fragments.js';
import { movieTimeline, playbackPart, isMovie, playbackWave } from '../web/soundtrack.js';

test('worker reads keep independent ranges in order and isolate a failed read',async()=>{
  const {port1,port2}=new MessageChannel();
  try {
    const gate=Promise.withResolvers();
    const data=new Blob(['0123456789']);
    serveFile(port1,data,async(start,end)=>{
      if (start===0) await gate.promise;
      if (start===3) throw Error('Read failed');
      return data.slice(start,end).arrayBuffer();
    });
    const file=localFile(port2,data.size);
    const first=file.read(0,3);
    const last=file.slice(6,10).arrayBuffer();
    await assert.rejects(file.read(3,5),/Read failed/);
    assert.equal(Buffer.from(await last).toString(),'6789');
    gate.resolve();
    assert.equal(Buffer.from(await first).toString(),'012');
    assert.equal(Buffer.from(await file.read(1,3)).toString(),'12');
  } finally {
    port1.close();
    port2.close();
  }
});

test('only slow sequential audio overlaps one extra read after text arrives',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const calls=[];
  const file={size:23, slice(start,end) {
    const reply=Promise.withResolvers();
    calls.push({start,end,...reply});
    return {arrayBuffer:()=>reply.promise};
  }};
  const controller=new AbortController();
  const read=pairedReader(file,controller.signal);
  async function consume(pos,started,delay) {
    const data=read(pos,pos+4,started);
    assert.equal(calls.length,pos/4+1);
    now+=delay;
    calls.at(-1).resolve(pos);
    assert.equal(await data,pos);
  }
  await consume(0,false,40);
  await consume(4,false,0);
  await consume(8,true,40);
  const fourth=read(12,16,true);
  assert.equal(calls.length,5);
  calls[4].resolve('fifth');
  now+=40;
  calls[3].resolve('fourth');
  assert.equal(await fourth,'fourth');
  assert.equal(await read(16,20,true),'fifth');
  const tail=read(20,23,true);
  calls[5].resolve('tail');
  assert.equal(await tail,'tail');
  assert.deepEqual(calls.map(c=>[c.start,c.end]),[[0,4],[4,8],[8,12],[12,16],[16,20],[20,23]]);
  controller.abort();
  await assert.rejects(read(0,4,true),{name:'AbortError'});
  assert.equal(calls.length,6);
});

test('a failed prefetched audio block belongs to its exact range, even across seeks',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const file={size:32,slice:start=>({async arrayBuffer(){
    now+=25;
    if (start===8) throw Error('Interrupted');
    return start;
  }})};
  const read=pairedReader(file,new AbortController().signal);
  for (const pos of [0,4,0,4]) assert.equal(await read(pos,pos+4,true),pos);
  await assert.rejects(read(8,12,true),/Interrupted/);
});

test('seeking skips an outstanding prefetch without adding another speculative read',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const pending=Promise.withResolvers(), calls=[];
  const file={size:40,slice:start=>({async arrayBuffer(){
    now+=25;
    calls.push(start);
    return start===8 ? pending.promise : start;
  }})};
  const read=pairedReader(file,new AbortController().signal);
  await read(0,4,false);
  await read(4,8,true);
  const skipped=await Promise.race([read(20,24,true),new Promise(resolve=>setImmediate(resolve))]);
  assert.equal(skipped,20);
  assert.equal(await read(24,28,true),24);
  assert.deepEqual(calls,[0,4,8,20,24]);
  pending.reject(Error('Unused range'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(await read(28,32,true),28);
  assert.deepEqual(calls,[0,4,8,20,24,28,32]);
});

test('short excerpt seeks read small blocks without truncating a larger codec request',async()=>{
  const requests=[];
  const block=64*1024;
  const reader=readAhead(block*20,async (from,to)=>{
    requests.push(to-from);
    return new Uint8Array(to-from);
  },false,block);
  assert.equal((await reader.read(0,512)).length,512);
  assert.equal((await reader.read(1024,2048)).length,1024);
  assert.equal((await reader.read(8*block,8*block+4096)).length,4096);
  assert.equal((await reader.read(12*block,14*block)).length,2*block);
  assert.deepEqual(requests,[block,block,2*block]);
});

test('movie read-ahead overlaps decoding, joins boundaries and serializes seeks', async () => {
  const size = 512 * 1024;
  const data = Uint8Array.from({length: 2 * size + 19}, (_, i) => i % 127);
  const calls = [];
  const gate = Promise.withResolvers();
  let active = false;
  const reader = readAhead(data.length, async (start, end) => {
    assert.ok(!active);
    active = true;
    calls.push([start, end]);
    if (start === size) await gate.promise;
    active = false;
    return data.slice(start,end);
  }, true);
  const check = async (a, b) => assert.deepEqual(await reader.read(a, b), data.subarray(a,b));
  await check(0, 32);
  assert.equal(calls.length, 1);
  await check(size / 2, size / 2 + 64);
  assert.ok(active);
  await check(size - 40, size - 7);
  gate.resolve();
  await check(size - 7, size + 37);
  await check(size + 37, 2 * size);
  await check(2 * size, data.length);
  assert.deepEqual(calls, [[0,size],[size,2*size],[2*size,data.length]]);
  await check(5, 40);
  assert.equal(calls.length, 4);
});

test('a failed speculative movie read surfaces when the decoder reaches it', async () => {
  const size = 512 * 1024;
  const reader = readAhead(size + 20, async start => {
    if (start) throw Error('Interrupted');
    return new Uint8Array(size);
  }, true);
  assert.equal((await reader.read(0, size)).length, size);
  await assert.rejects(reader.read(size, size + 20), /Interrupted/);
});

const ints = (...values) => {
  const out = Buffer.alloc(4 * values.length);
  values.forEach((n, i) => out.writeUInt32BE(n, 4 * i));
  return out;
};
const long = n => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64BE(BigInt(n));
  return bytes;
};
function box(type, ...parts) {
  const payload = Buffer.concat(parts);
  return Buffer.concat([ints(payload.length + 8), Buffer.from(type), payload]);
}

// A sparse movie with a trailing moov index, two sound chunks beyond
// 4 GiB and a large gap. Unrelated reads are a test failure.
const pos = 2 ** 32 + 256;
const next = pos + 1_000_000;
const end = next + 1024;
function movie({ codec = 'mp4a', offset = next, rate = 65536, count = 4, silent = false } = {}) {
  const stbl = box(
    'stbl',
    box('stsd', ints(0, 1), box(codec, Buffer.alloc(28))),
    box('stsc', ints(0, 1, 1, 2, 1)),
    box('stsz', ints(0, 0, count, 1, 4, 3, 1)),
    box('co64', ints(0, 2), long(pos), long(offset))
  );
  const edts = box(
    'edts',
    box('elst', ints(1 << 24, 2), long(1500), long(-1), ints(rate), long(5000), long(1200), ints(rate))
  );
  const main = box('mvhd', ints(0, 0, 0, 1000, 7000));
  const track = box(
    'trak',
    box('tkhd', ints(1, 0, 0, 3, 0, 6500)),
    edts,
    box(
      'mdia',
      box('hdlr', ints(0, 0), Buffer.from(silent ? 'vide' : 'soun')),
      box('mdhd', ints(0, 0, 0, 48000, 241200)),
      box('minf', stbl)
    )
  );
  const index = box('moov', main, track);
  const regions = [
    [0, Buffer.concat([ints(1), Buffer.from('mdat'), long(end)])],
    [pos - 8192, Buffer.from('back')],
    [pos, Buffer.from('first')],
    [next, Buffer.from('last')],
    [end, index]
  ];
  const reads = [];
  return {
    reads,
    size: end + index.length,
    slice(start, stop) {
      assert.ok(stop - start <= 524288);
      const region = regions.find(([at, bytes]) => at <= start && at + bytes.length >= stop);
      assert.ok(region, 'unexpected video read ' + start + '..' + stop);
      reads.push([start, stop]);
      return new Blob([region[1].subarray(start - region[0], stop - region[0])]);
    }
  };
}

test('co64 projection keeps large file offsets and edits on the sample clock', async () => {
  const file = movie();
  const info = await movieAudio(file);
  assert.ok(file.reads.every(([p]) => p === 0 || p === end));
  assert.deepEqual([...movieTimeline(info)], [-1, 24000, 400, 80000, -1, 8000]);
  const { stream } = info;
  assert.ok(stream.size < 512);
  const all = Buffer.from(await stream.read(0, stream.size));
  assert.equal(all.subarray(-9).toString(), 'firstlast');
  assert.equal(Buffer.from(await stream.read(stream.size - 6, stream.size - 1)).toString(), 'stlas');
  const index = all.indexOf('co64') + 12;
  assert.equal(Number(all.readBigUInt64BE(index)), stream.size - 9);
  assert.equal(Number(all.readBigUInt64BE(index + 8)), stream.size - 4);
});

test('a backwards disk seek does not change the audio presentation order', async () => {
  const { stream } = await movieAudio(movie({ offset: pos - 8192 }));
  const tail = await stream.read(stream.size - 9, stream.size);
  assert.equal(Buffer.from(tail).toString(), 'firstback');
});

test('AAC clock jitter does not create a pause, but a stretched packet preserves reorder delay', () => {
  const entry = Buffer.alloc(28);
  entry.writeUInt16BE(48000, 24);
  const clock = dt => {
    const bytes = box(
      'stbl',
      box('stsd', ints(0, 1), box('mp4a', entry)),
      box('stts', ints(0, 2, 1, dt, 100, 1024))
    );
    return packetEdits(bytes, { stbl: { start: 8, end: bytes.length }, timing: { scale: 48000 } }, []);
  };
  assert.deepEqual(clock(1048), []);
  const cuts = clock(9600);
  assert.deepEqual(
    cuts.map(c => Math.round(c.length * 48000)),
    [1024, 8576, 102400]
  );
  assert.equal(cuts[1].start, null);
});

test('invalid indexes, edits and missing tracks fail before reading packets', async () => {
  for (const [options, reason] of [
    [{ silent: true }, /No audio track/],
    [{ codec: 'ac-3' }, /Unsupported audio codec/],
    [{ rate: 32768 }, /movie edit rate/],
    [{ count: 99 }, /Invalid movie/],
    [{ offset: pos + 2 }, /Invalid movie/],
    [{ offset: end + 65536 }, /Invalid movie/]
  ]) {
    const file = movie(options);
    await assert.rejects(movieAudio(file), reason);
    assert.ok(file.reads.every(([p]) => p === 0 || p === end));
  }
  for (const size of [1, 5, 101])
    await assert.rejects(movieAudio(new Blob([ints(size), 'moov'])), /Invalid movie/);
  assert.throws(() => movieTimeline({ duration: 140000, audioDuration: 140000, editList: [] }), /too long/);
});

test('movie detection covers nameless files without changing WAV or M4A streaming', async () => {
  const header = box('ftyp', Buffer.from('isom'));
  for (const f of [
    new File(['x'], 'a.MOV'),
    new File(['x'], 'x.mp4', { type: 'audio/mp4' }),
    new Blob(['x'], { type: 'video/quicktime' }),
    new Blob([header]),
    new Blob([header], { type: 'audio/mp4' })
  ])
    assert.equal(await isMovie(f), true);
  for (const f of [new Blob(['RIFFxxxxWAVE']), new File([header], 'audio.m4a'), new Blob(['OggSxxxx'])])
    assert.equal(await isMovie(f), false);
});

test('the review WAV uses clipped PCM16 and a single header across windows', async () => {
  const parts = [playbackPart(Float32Array.of(-1.1, -0.5, 0)), playbackPart(Float32Array.of(0.25, 1))];
  const file = playbackWave(parts);
  const partial = playbackWave(parts, 4 / 16000);
  assert.equal(partial.size, 52);
  assert.equal(Buffer.from(await partial.arrayBuffer()).readUInt32LE(40), 8);
  const bytes = Buffer.from(await file.arrayBuffer());
  assert.equal(file.type, 'audio/wav');
  assert.equal(bytes.readUInt32LE(4), file.size - 8);
  assert.equal(bytes.readUInt32LE(24), 16000);
  assert.equal(bytes.readUInt32LE(40), 10);
  assert.deepEqual(
    Array.from({ length: 5 }, (_, i) => bytes.readInt16LE(44 + 2 * i)),
    [-32768, -16384, 0, 8192, 32767]
  );
});

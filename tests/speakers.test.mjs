import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGroups, checkCount, regroup, maxSpeakers } from '../web/speaker-groups.js';
import { voiceBatches, voiceGrid } from '../web/voice-batches.js';
import { labelSpeakers } from '../web/speaker-text.js';
import { transcript } from '../web/export.js';
import { readRttm, diarizationScore } from '../scripts/diarization-score.mjs';

test('speaker windows preserve every sample across decoder, batch and EOF boundaries', async () => {
  const width = 160000;
  for (const frames of [160, 311, 480]) {
    const step = frames * 270;
    for (const length of [3200, width - 1, width, width + 1, width + step, width + step * 3 + 140]) {
      const source = Float32Array.from({ length }, (_, i) => i + 1);
      for (const batch of [1, 2, 4]) {
        let offset = 0,
          seen = 0,
          processed = 0;
        const audio = {
          next_pcm() {
            if (offset >= length) return;
            const start = offset;
            offset += 73161;
            return source.subarray(start, offset);
          }
        };
        for await (const { pcm, samples, last } of voiceBatches(audio, audio.next_pcm(), batch, frames)) {
          const data = structuredClone(pcm, { transfer: [pcm.buffer] });
          assert.ok(data.length <= width * batch && data.length % width === 0);
          assert.ok(samples > processed && samples <= length);
          processed = samples;
          for (let i = 0; i < data.length; i += width) {
            const valid = Math.min(width, length - seen * step);
            assert.deepEqual(data.subarray(i, i + valid), source.subarray(seen * step, seen * step + valid));
            if (i + width === data.length) assert.equal(last, valid);
            assert.ok(data.subarray(i + valid, i + width).every(v => v === 0));
            seen++;
          }
        }
        assert.equal(processed, length);
        assert.equal(seen, 1 + Math.max(0, Math.ceil((length - width) / step)));
      }
    }
  }
});

test('short recordings add bounded evidence on the same frame grid', () => {
  assert.deepEqual(voiceGrid(5), { step: 160, windows: 1 });
  assert.deepEqual(voiceGrid(60), { step: 160, windows: 20 });
  assert.equal(voiceGrid(165).windows, 32);
  assert.deepEqual(voiceGrid(3600), { step: 480, windows: 445 });
  assert.equal(voiceGrid(undefined).step, 480);
});

function windowOf(...voices) {
  const activity = new Uint8Array(589),
    support = new Uint16Array(3),
    vectors = new Float32Array(3 * 192);
  for (const [track, [id, start, end]] of voices.entries()) {
    vectors[192 * track + id] = 1;
    support[track] = end - start;
    for (let t = start; t < end; t++) activity[t] |= 1 << track;
  }
  return { activity, support, vectors };
}

test('track order resets between windows, global IDs survive long absences, overlaps and regrouping', () => {
  const packets = [];
  for (const order of [
    [0, 1, 2],
    [3, 4, 5],
    [6, 7, 8],
    [9, 10, 11],
    [5, 0, 10],
    [1, 11, 4]
  ]) {
    packets.push(windowOf(...order.map((id, i) => [id, 65 + i * 150, 231 + i * 150])));
  }
  const grouping = buildGroups(packets, 50);
  const a = regroup(grouping);
  assert.equal(a.speakerCount, 12);
  assert.deepEqual(
    a.turns.map(t => t.speaker),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 6, 1, 11, 2, 12, 5]
  );
  assert.ok(a.turns[0].end > a.turns[1].start);
  assert.ok(a.turns.every(t => t.start < t.end && t.end <= 50));
  assert.equal(regroup(grouping, 1).speakerCount, 1);
  assert.equal(regroup(grouping, 5).speakerCount, 5);
  assert.deepEqual(regroup(grouping), a);
  assert.throws(() => regroup(grouping, grouping.limit + 1), RangeError);
  for (const n of [0, -1, 3.5, NaN, '2', maxSpeakers + 1]) assert.throws(() => checkCount(n), RangeError);
});

test('silence invents no speaker, and a continuous voice is not doubled at the overlap', () => {
  assert.deepEqual(regroup(buildGroups([windowOf()], 4)), { turns: [], speakerCount: 0 });
  const packet = windowOf([2, 0, 589]);
  const groups = buildGroups(Array(1300).fill(packet), 10530);
  assert.ok(groups.anchors.length < 1300);
  const { turns } = regroup(groups);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].end, 10530);
});

test('only weak short splits in a sustained single voice inherit the surrounding identity', () => {
  const main = windowOf([0, 80, 430]);
  const tail = windowOf([1, 80, 430]);
  const turns = secondary => {
    const middle = windowOf([0, 80, 350], [secondary, 385, 405]);
    if (secondary === 0) middle.vectors.set([0.16, 0.19, Math.sqrt(1 - 0.16 ** 2 - 0.19 ** 2)], 192);
    const packets = [main, main, middle, main, main, tail, tail];
    return regroup(buildGroups(packets, 59)).turns;
  };
  assert.ok(turns(0).find(t => t.speaker === 2).start > 40);
  assert.ok(turns(1).find(t => t.speaker === 2).start < 24);
});

test('word alignment splits inside an ASR window without dropping punctuation, spaces or UTF-16 offsets', () => {
  const text = 'Hi! «Лев» 🙂你好世界';
  const words = ['Hi', 'Лев', '你好', '世界'].map((token, i) => ({
    from: text.indexOf(token),
    to: text.indexOf(token) + token.length,
    start: 3600 + i,
    end: 3600 + i + 0.6
  }));
  const input = [{ start: 3600, end: 3605, text, backend: 'CPU', words }];
  const copy = structuredClone(input);
  const turns = [
    { start: 3599, end: 3600.7, speaker: 1 },
    { start: 3600.7, end: 3602.8, speaker: 2 },
    { start: 3602, end: 3604, speaker: 3 }
  ];
  const rows = labelSpeakers(input, turns);
  assert.deepEqual(input, copy);
  assert.equal(rows.map(r => r.text).join(''), text);
  assert.deepEqual(
    rows.map(r => r.speaker),
    [1, 2, 3]
  );
  assert.deepEqual(
    rows.map(r => r.start),
    [3600, 3601, 3603]
  );
  assert.equal(rows[1].text, '«Лев» 🙂你好');
  assert.deepEqual(
    rows.flatMap(r => r.words.map(w => r.text.slice(w.from, w.to))),
    ['Hi', 'Лев', '你好', '世界']
  );
  assert.ok(rows.every(r => r.backend === 'CPU'));
  assert.deepEqual(labelSpeakers(input, []), input);
  const labeled = rows.map(s => ({ ...s, speakerName: ['', 'Ana', 'Анна', '王'][s.speaker] }));
  assert.equal(
    transcript(labeled),
    '[01:00:00] Ana — Hi!\n[01:00:01] Анна — «Лев» 🙂你好\n[01:00:03] 王 — 世界'
  );
  assert.equal(transcript(input), '[01:00:00] ' + text);
});

test('speaker labels keep the whole paragraph available for seeking, including its opening pause', () => {
  const input = [{ start:0, end:8, text:'Yes. No.', words:[
    {start:1, end:1.5, from:0, to:3}, {start:5, end:6, from:5, to:7}
  ] }];
  const rows=labelSpeakers(input,[{start:1,end:2,speaker:1},{start:5,end:6,speaker:2}]);
  assert.deepEqual(rows.map(({start,end})=>[start,end]),[[0,5],[5,8]]);
  assert.deepEqual(rows.map(p=>p.words[0].start),[1,5]);
});

test('unvoiced windows and punctuation-only segments do not reset the nearest speaker', () => {
  const turns = [
    { start: 1, end: 3, speaker: 2 },
    { start: 5, end: 7, speaker: 1 }
  ];
  const parts = [
    { start: 0, end: 1, text: '' },
    { start: 2, end: 2.9, text: '?' },
    { start: 4.6, end: 4.7, text: 'A', words: [{ from: 0, to: 1, start: 4.65, end: 4.65 }] }
  ];
  assert.deepEqual(
    labelSpeakers(parts, turns).map(r => r.speaker),
    [undefined, 2, 1]
  );
});

test('DER includes overlap, unmatched speakers and exact boundaries with a global permutation', () => {
  const ref = readRttm('SPEAKER a 1 0 3 <NA> <NA> A\nSPEAKER a 1 2 2 <NA> <NA> B');
  assert.equal(
    diarizationScore(
      ref,
      [
        { start: 0, end: 3, speaker: 2 },
        { start: 2, end: 4, speaker: 1 }
      ],
      5
    ).der,
    0
  );
  const hyp = [
    { start: 0, end: 2, speaker: 2 },
    { start: 2, end: 3, speaker: 1 },
    { start: 3, end: 5, speaker: 2 }
  ];
  assert.deepEqual(diarizationScore(ref, hyp, 5), {
    referenceSpeakers: 2,
    speech: 5,
    missed: 1,
    falseAlarm: 1,
    confusion: 1,
    der: 0.6
  });
  assert.equal(diarizationScore(ref, [], 5).der, 1);
  assert.throws(() => readRttm('SPEAKER a 1 0 1 x x A\nSPEAKER b 1 2 1 x x A'));
  assert.throws(() => readRttm('SPEAKER a 1 nan 1 x x A'));
  assert.throws(() => diarizationScore(ref, hyp, 3));
});

test('a speaker correction stays inside its audio interval after word timings change',()=>{
  const input=[{start:0,end:5,text:'one two three',words:[
    {from:0,to:3,start:.1,end:1.4},{from:4,to:7,start:1.7,end:2.1},{from:8,to:13,start:2.7,end:3.8}
  ]}];
  const turns=[{start:0,end:5,speaker:1}];
  const edit=[{start:0,end:1.6,speaker:2}];
  const rows=labelSpeakers(input,turns,edit);
  assert.deepEqual(rows.map(p=>[p.text,p.speaker]),[['one ',2],['two three',1]]);
  assert.deepEqual(rows.map(p=>[p.start,p.end]),[[0,1.7],[1.7,5]]);
  assert.deepEqual(labelSpeakers(input,turns).map(p=>p.speaker),[1]);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { InferenceTime } from '../web/compute.js';

test('the model clock skips preparation, I/O gaps and time between calls', () => {
  const t = new InferenceTime();
  assert.equal(t.ms, 0);
  t.add(5000, 5012);
  t.add(9000, 9003);
  t.retireBefore(9003);
  t.add(12000, 12005);
  assert.equal(t.ms, 20);
});

test('the next GPU encode overlaps token decoding, even across windows', () => {
  const t = new InferenceTime();
  t.add(10, 100);
  t.add(104, 115);
  t.retireBefore(100);
  assert.equal(t.ms, 101);
  t.add(102, 190);
  t.add(194, 201);
  assert.equal(t.ms, 185);
});

test('out-of-order CPU workers only contribute new time, including across batches', () => {
  const t = new InferenceTime();
  t.add(80, 100);
  t.add(110, 120);
  t.add(70, 90);
  t.add(71, 75);
  t.add(60, 115);
  assert.equal(t.ms, 60);
  t.retireBefore(105);
  t.add(107, 140);
  t.add(150, 155);
  assert.equal(t.ms, 85);
  t.retireBefore(155);
  t.add(180, 180);
  t.add(205, 211);
  assert.equal(t.ms, 91);
});

test('mixed worker intervals agree with an independent busy-time count', () => {
  const t = new InferenceTime();
  const active = new Set();
  for (let batch = 0; batch < 128; batch++) {
    const start = batch * 80;
    t.retireBefore(start);
    for (let i = 0; i < 12; i++) {
      const from = start + (batch * 5 + i * 43) % 99;
      const to = from + ((batch + 31) * (i + 1)) % 37;
      for (let n = from; n < to; n++) active.add(n);
      t.add(from, to);
      assert.equal(t.ms, active.size);
    }
  }
});

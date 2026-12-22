import assert from 'node:assert/strict';
import test from 'node:test';
import { overview } from '../web/player.js';

test('an unknown duration grows without repeatedly scanning every earlier window', () => {
  const windows = [];
  let prior, reads = 0;
  for (let i = 0; i < 1200; i++) {
    const levels = new Uint8Array(150).fill(i % 251);
    windows.push({ start:i * 15, end:(i + 1) * 15, get levels() { reads++; return levels; } });
    prior = overview(windows, windows.at(-1).end, 300, prior, true);
  }
  // Five hours of input, one update per decoded window. The total includes
  // previous windows revisited at each doubling and the final exact pass.
  const final = overview(windows, 18000, 300, prior);
  assert.ok(reads <= 4 * windows.length, String(reads));
  assert.deepEqual(final, overview(windows, 18000, 300));
});

test('known durations process each window once and invalidate on resize or truncation', () => {
  let reads = 0, data;
  const windows = [];
  for (let i = 0; i < 240; i++) {
    const levels = new Uint8Array(150).fill(i);
    windows.push({ start:i * 15, end:(i + 1) * 15, get levels() { reads++; return levels; } });
    data = overview(windows, 3600, 234, data);
  }
  assert.equal(reads, windows.length);
  assert.equal(data.peaks.at(-1), 239);
  data = overview(windows, 3600, 90, data);
  assert.deepEqual(data, overview(windows, 3600, 90));
  windows.length = 8;
  assert.deepEqual(overview(windows, 120, 90, data), overview(windows, 120, 90));
});

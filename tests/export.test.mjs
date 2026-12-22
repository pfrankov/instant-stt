import test from 'node:test';
import assert from 'node:assert/strict';
import { clock, filename, transcript, parseTime } from '../web/export.js';

test('time entry accepts seconds, minutes and hours without silently normalizing typos', () => {
  for (const s of [0,9,60,3599,3600,42010,370000]) assert.equal(parseTime(clock(s)),s);
  assert.equal(parseTime(' 75:02 '),4502);
  assert.equal(parseTime('197'),197);
  for (const raw of ['','  ','1:','1:2','1:60','5:80:00','23:14:60','::',':04','-5','4.5','1m']) {
    assert.equal(parseTime(raw),null,raw);
  }
});

test('Every exported paragraph starts with its own timestamp, including after silence and past one hour', () => {
  const parts = [
    {start: 0, text: 'Длинная запись.'},
    {start: 15.5, text: ''},
    {start: 3985.98, text: 'Последний фрагмент.'}
  ];
  assert.equal(clock(3599.99), '59:59');
  assert.equal(transcript(parts), '[00:00] Длинная запись.\n[01:06:25] Последний фрагмент.');
  assert.equal(transcript([parts[1]]), '');
  assert.equal(filename('Речь.ч.1.wav', false, 'ru'), 'Речь.ч.1.txt');
  assert.equal(filename('Речь', true, 'ru'), 'Речь-часть.txt');
  assert.equal(filename('White Nights.opus', true, 'en'), 'White Nights-partial.txt');
  assert.equal(filename('White Nights.opus', false, 'en'), 'White Nights.txt');
});

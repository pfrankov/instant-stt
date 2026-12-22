import { test } from 'node:test';
import assert from 'node:assert/strict';
import { processingRate } from '../web/export.js';

const ru = (seconds, ms) => processingRate(seconds, ms, 'ru');

test('audio seconds are compared with active model time in milliseconds', () => {
  assert.equal(ru(3600,3600),'1\u00a0000×');
  assert.equal(ru(3600,6000),'600×');
  assert.equal(ru(3600,37900),'95×');
  assert.equal(ru(5.4,1000),'5,4×');
  assert.equal(ru(1,1000),'1×');
  assert.equal(ru(1,2000),'0,5×');
  assert.equal(ru(.16,30000),'<0,01×');
  assert.equal(ru(1,4),'250×');
});
test('an absent or invalid measurement never produces a speed', () => {
  for (const invalid of [0,-1,null,undefined,NaN,Infinity]) {
    assert.equal(ru(invalid,1000),'');
    assert.equal(ru(60,invalid),'');
  }
});

test('English uses a thousands separator and decimal point', () => {
  assert.equal(processingRate(3600,3600,'en'),'1,000×');
  assert.equal(processingRate(1,2000,'en'),'0.5×');
  assert.equal(processingRate(.16,30000,'en'),'<0.01×');
});

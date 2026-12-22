import test from 'node:test';
import assert from 'node:assert/strict';
import { gpuWindowLimit, workerLimit, workerCount, speechLead } from '../web/parallelism.js';

test('CPU parallelism is bounded by both CPU and memory information', () => {
  for (const [cores, memory, expected] of [
    [undefined,undefined,1], [2,16,1], [4,2,1], [4,4,2],
    [8,undefined,2], [16,4,2], [6,8,3], [8,8,4], [12,8,4],
    [10,16,5], [12,16,6], [48,32,6]
  ]) assert.equal(workerLimit(undefined,cores,memory),expected);
  for (let n = 1; n <= 6; n++) assert.equal(workerLimit(n,2,2),n);
  for (const n of [0,1.5,-1,7,Infinity,NaN,null,'4']) assert.throws(()=>workerLimit(n,12,16),RangeError);
});
test('short or unknown lengths stay serial, longer files can reuse the pool', () => {
  for (const d of [undefined,NaN,Infinity,0,5.4,59.9]) assert.equal(workerCount(6,d),1);
  assert.equal(workerCount(6,60),3);
  assert.equal(workerCount(6,64.8),4);
  assert.equal(workerCount(6,96),6);
  assert.equal(workerCount(2,3600),2);
  assert.equal(workerCount(1,3600),1);
});

test('GPU batches are bounded even when a memory hint is absent', () => {
  for (const [cores, memory, limit] of [
    [undefined,undefined,16], [2,16,16], [4,8,16], [8,2,16], [12,4,16],
    [6,8,48], [8,undefined,48], [16,undefined,48], [8,8,96], [32,16,96]
  ]) assert.equal(gpuWindowLimit(cores,memory),limit);
});

test('background reads resume when the speech transfer sees no benefit, pauses or ends', async t => {
  let now = 0;
  t.mock.method(performance,'now',()=>now);
  const transfer = (offset = 0) => {
    const controller = new AbortController();
    const lead = speechLead(controller.signal);
    if (offset) {
      lead.progress(offset,offset+100);
      now += 12000;
    }
    const done=lead.start();
    assert.equal(lead.start(),done);
    let finished = false;
    done.then(()=>{finished=true;});
    return {
      lead,
      async progress(loaded,elapsed) {
        now += elapsed;
        lead.progress(loaded+offset,100+offset);
        await Promise.resolve();
        return finished;
      },
      abort() {controller.abort();},
      done,
      released:()=>finished
    };
  };
  const flat = transfer();
  assert.equal(await flat.progress(1,250),false);
  assert.equal(await flat.progress(8,70),false);
  assert.equal(await flat.progress(25,170),true);
  const faster = transfer();
  await faster.progress(1,200);
  await faster.progress(8,70);
  assert.equal(await faster.progress(25,60),false);
  assert.equal(await faster.progress(60,90),false);
  assert.equal(await faster.progress(100,100),true);
  const picker=transfer(70);
  assert.equal(await picker.progress(1,70),false);
  assert.equal(await picker.progress(8,70),false);
  assert.equal(await picker.progress(25,60),false);
  assert.equal(await picker.progress(100,180),true);
  // A Windows browser can still be filling the speaker buffers when
  // the first quarter of the remaining speech bytes has arrived.
  const buffered=transfer(70);
  await buffered.progress(1,10);
  await buffered.progress(8,70);
  assert.equal(await buffered.progress(25,170),false);
  assert.equal(await buffered.progress(43,60),false);
  assert.equal(await buffered.progress(100,190),true);
  const independent=transfer(300);
  await independent.progress(1,10);
  await independent.progress(8,70);
  assert.equal(await independent.progress(49,410),false);
  assert.equal(await independent.progress(50,10),true);
  const rejected = transfer();
  rejected.lead.release();
  await rejected.done;
  assert.equal(rejected.released(),true);
  const aborted = transfer();
  aborted.abort();
  await aborted.done;
  t.mock.timers.enable({apis:['setTimeout']});
  const tick = async ms=>{ now+=ms; t.mock.timers.tick(ms); await Promise.resolve(); };
  const stalled = transfer();
  await tick(500);
  await stalled.progress(2,0);
  await tick(500);
  assert.equal(stalled.released(),false);
  await tick(500);
  assert.ok(stalled.released());
  const slow = transfer();
  for(let i=1;i<=24;i++) {
    await tick(500);
    assert.equal(await slow.progress(i / 100,0),i === 24);
  }
  assert.ok(slow.released());
});

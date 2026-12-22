import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atTime, selectRefinedSegments, wordTimes } from '../web/timing.js';

const split = locale => new Intl.Segmenter(locale, { granularity:'word' });
test('a second pass cannot erase two consecutive, time-isolated words with a clear reading',()=>{
  const word=(start,margin)=>({start,end:start+.2,margin});
  const old={start:0,end:6,words:[word(0,5),word(.6,.25),word(1,3),word(2,6)]};
  const shorter={start:0,end:6,words:[word(0,7),word(2,5)]};
  const next={start:6,end:12,words:[word(7,5)]};
  const fresh={...next,text:'Better spelling.'};
  const result=selectRefinedSegments([old,next],[shorter,fresh]);
  assert.equal(result[0],old);
  assert.equal(result[1],fresh);
  assert.equal(selectRefinedSegments([old],[{...shorter,words:[]}])[0],old);
  // Two weak guesses, cues covered by a longer new word, a shifted
  // timestamp and a single omission all accept the new reading.
  const choose=(a,b)=>assert.equal(selectRefinedSegments([a],[b])[0],b);
  choose({...old,words:old.words.map(w=>({...w,margin:.25}))},shorter);
  choose({...old,words:old.words.map(({start,end})=>({start,end}))},shorter);
  for (const flag of ['corrected','replacement']) {
    choose({...old,words:old.words.map((w,i)=>i===1?{...w,[flag]:true}:w)},shorter);
  }
  choose(old,{...shorter,words:[{start:0,end:1.6},word(2)]});
  choose(old,{...shorter,words:[word(.3,3),word(2,3)]});
  choose(old,{...shorter,words:[word(0),word(1),word(2)]});
  choose(old,{...shorter,words:[word(.6),word(2)]});
  assert.throws(()=>selectRefinedSegments([old],[]),/timeline/);
  assert.throws(()=>selectRefinedSegments([old],[next]),/timeline/);
});

test('one uncertain token spanning multiple letters counts once',()=>{
  const get=margins=>wordTimes('ярмарка',[9,9,10,10,11,11,12],split('ru'),0,1,margins)[0];
  assert.equal(get([1,1,1,1,40,40,55]).contested,undefined);
  assert.equal(get([1,1,8,8,2,2,42]).contested,3);
  assert.equal(get([0,0,70,70,2,2,42]).contested,2);
  assert.equal(get([0,0,70,70,5,5,42]).contested,undefined);
});
test('an optional score reports the closest token contest inside each Unicode word', () => {
  const text = '«café, 𐐀a!»';
  const frames = Array.from({length:text.length},(_,i)=>i+8);
  const segmenter = split('en');
  const plain = wordTimes(text,frames,segmenter,0,2);
  const scores = Uint8Array.from([0,48,32,4,62,0,0,20,20,45,0,0]);
  const words = wordTimes(text,frames,segmenter,0,2,scores);
  assert.deepEqual(words.map(w=>w.margin),[.5,2.5]);
  assert.deepEqual(words.map(w=>w.weak),[[2,3],undefined]);
  assert.deepEqual(words.map(({margin,weak,...word})=>word),plain);
  assert.throws(()=>wordTimes(text,frames,segmenter,0,2,scores.slice(1)),/margin/i);
});
test('a media clock rounded to microseconds keeps the selected speaker at a word boundary', () => {
  const change = 1698.6799999999998;
  const turns = [{start:1690.36, end:change}, {start:change, end:1702.28}];
  assert.equal(atTime(turns,1698.679999),turns[1]);
  assert.equal(atTime(turns,change - 1/16000),turns[0]);
  assert.equal(atTime(turns,1702.28),null);
});
test('word times use JS offsets, tied emissions, real gaps and absolute window time', () => {
  const text = '«Ночь 🌙, и я…» Потом.';
  const frames = Uint16Array.from({length:text.length}, (_,i) =>
    i < text.indexOf('Потом') ? 5 : 39);
  const words = wordTimes(text, frames, split('ru'), 3598, 3600);
  assert.deepEqual(words.map(w=>text.slice(w.from,w.to)), ['Ночь','и','я','Потом']);
  assert.equal(words[0].start,3598);
  assert.equal(words.at(-1).start,3599.24);
  for (let i=0;i<words.length;i++) {
    assert.ok(words[i].end <= (words[i+1]?.start ?? 3600));
    assert.equal(atTime(words,words[i].start),words[i]);
  }
  for (const t of [0,3597,3599,3600]) assert.equal(atTime(words,t),null);
});
test('non-space scripts and terminal silence stay aligned inside a short window', () => {
  const text='你好，世界！';
  const words=wordTimes(text,[9,10,11,12,13,14],split('zh'),1,1.19);
  assert.ok(words.length>=2);
  assert.equal(words.map(w=>text.slice(w.from,w.to)).join(''),'你好世界');
  assert.ok(words.every(w=>w.start>=1 && w.start<=w.end && w.end<=1.19));
  assert.equal(atTime([],0),null);
  assert.deepEqual(wordTimes('',[],split('ru'),0,12),[]);
});

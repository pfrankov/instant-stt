import test from 'node:test';
import assert from 'node:assert/strict';
import {punctuated} from '../web/punctuation.js';
import {wordUnits} from '../web/timing.js';
const segmenter=new Intl.Segmenter('en',{granularity:'word'});
function part(text){return {text,words:[...wordUnits(text,segmenter)].map((u,i)=>({from:u.index,to:u.index+u.segment.length,start:i,end:i+0.9,margin:i/8,weak:[0,1]}))};}

test('punctuation and case do not change words, timing or confidence',()=>{
  const raw=part('he said hello world');
  const formatted=punctuated(raw,'He said, “Hello world.”',segmenter);
  assert.equal(formatted.text,'He said, “Hello world.”');
  assert.deepEqual(formatted.words.map(w=>formatted.text.slice(w.from,w.to)),['He','said','Hello','world']);
  assert.deepEqual(formatted.words.map(({from,to,...w})=>w),raw.words.map(({from,to,...w})=>w));
});
test('lexical changes leave acoustic output and cue offsets intact',()=>{
  const raw=part('he saw a ship');
  assert.equal(punctuated(raw,'He saw a sheep.',segmenter),raw);
  assert.equal(punctuated(raw,'He saw ship.',segmenter),raw);
});
test('contractions and technical words preserve their display span',()=>{
  const raw=part("it's a c++ project");
  const formatted=punctuated(raw,"It’s a C++ project.",segmenter);
  assert.equal(formatted.text,"It’s a C++ project.");
  assert.deepEqual(formatted.words.map(w=>formatted.text.slice(w.from,w.to)),['It’s','a','C++','project']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { meaningful, searchModelFor } from '../web/search-models.js';
import { relatedRows, staticEncoder, tokenize } from '../web/semantic-index.js';

test('only supported recording languages get a pinned search checkpoint', () => {
  const catalog = JSON.parse(readFileSync(new URL('../models/languages.json',import.meta.url)));
  const options = catalog.models.flatMap(m=>m.languages);
  assert.equal(options.filter(code=>searchModelFor(code)).length,66);
  const groups = ['ru','en','uk'].map(searchModelFor);
  assert.deepEqual(groups.map(m => m.size), [11884146, 8398592, 15267870]);
  for (const file of groups.flatMap(m => m.files)) {
    assert.match(file.url, /^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[\da-f]{40}\/(model\.safetensors|tokenizer\.json)$/);
    assert.match(file.sha256, /^[\da-f]{64}$/);
  }
  assert.equal(new Set(groups.flatMap(m => m.files.map(f => f.name))).size, 6);
  assert.equal(searchModelFor('zh-Hans'), searchModelFor('fr'));
  assert.equal(searchModelFor('no-Bokmål'), searchModelFor('de'));
  assert.equal(searchModelFor('uz-Latin-Russian'), undefined);
  assert.equal(searchModelFor('unknown'), undefined);
  for (const query of ['','[.*?]','+123','А','ёж']) assert.equal(meaningful(query), false);
  for (const query of ['Кто','上海','すし','école','не было']) assert.equal(meaningful(query), true);
});

test('WordPiece normalization, greedy splits, punctuation, CJK, rejected words and long inputs', () => {
  const v = { зна:1, знак:2, '##и':3, '##м':4, '!':5, еж:6, cafe:7, οσ:8, '东':9, '京':10, a:11, '##a':12 };
  assert.deepEqual(tokenize(v, 'ЗНАКИ!\tЁж café ΟΣ 东京'), [2,3,5,6,7,8,9,10]);
  assert.deepEqual(tokenize(v, 'знакΩ знам  \0 café constructor'), [1,4,7]);
  assert.deepEqual(tokenize(v, 'a'.repeat(101)), []);
});

// Minimal SafeTensors fixtures. No model download on the unit-test path.
function fixture(header, ...blocks) {
  const json = JSON.stringify(header);
  const size = Math.ceil(json.length / 8) * 8;
  const start = Buffer.alloc(8 + size, 32);
  start.writeBigUInt64LE(BigInt(size));
  start.write(json, 8);
  return new Uint8Array(Buffer.concat([start,...blocks]));
}
const vocab = new TextEncoder().encode(JSON.stringify({model:{vocab:{a:0,b:1}}}));
test('signed int8 and binary sign + per-token norm produce unit vectors without expanding the table', () => {
  const signed = fixture({ embeddings:{ shape:[2,2], data_offsets:[0,4] } },new Uint8Array([3,0,0,252]));
  const {encode, alignment} = staticEncoder(signed,vocab);
  assert.deepEqual([...encode('a b').vector], [...new Float32Array([.6,-.8])]);
  assert.deepEqual([...encode('xyz').vector],[0,0]);
  assert.equal(alignment([0,1],[1]),4/7);
  const binary = fixture({norms:{data_offsets:[0,8]},packed_signs:{shape:[2,1],data_offsets:[8,10]}},
    Buffer.from(new Float32Array([2,1]).buffer),new Uint8Array([0x80,0x40]));
  const vector = staticEncoder(binary,vocab).encode('a b').vector;
  const expected = [1,-1,-3,-3,-3,-3,-3,-3].map(n=>n/Math.sqrt(56));
  vector.forEach((x,i) => assert.ok(Math.abs(x-expected[i])<1e-6));
});

test('overwriting a token-pair cache slot cannot change a semantic match', () => {
  const rows = 16385;
  const weights = new Uint8Array(2 * rows);
  weights[0] = weights[2] = weights[2 * (rows - 1) + 1] = 1;
  const signed = fixture({embeddings:{shape:[rows,2],data_offsets:[0,weights.length]}},weights);
  const {alignment} = staticEncoder(signed, vocab);
  // The two document IDs differ only above the low 14 index bits.
  assert.equal(alignment([1],[0]),1);
  assert.equal(alignment([1],[16384]),0);
  assert.equal(alignment([1],[0]),1);
});

test('all strong matches stay chronological, excluding literal paragraphs and weak scores', () => {
  const docs = [.1, .88, .79, .7, .9, .96, .98, .98, .6].map(x=>({vector:[x,Math.sqrt(1-x*x)],ids:[]}));
  assert.deepEqual(relatedRows(docs,{vector:[1,0]},new Set([5]),()=>0),[1,4,6,7]);
  const repeated = Array(80).fill(docs[6]);
  assert.equal(relatedRows(repeated,{vector:[1,0]},new Set(),()=>0).length,80);
  assert.deepEqual(relatedRows(docs,{vector:[0,0]},new Set(),()=>0),[]);
  assert.deepEqual(relatedRows(docs.slice(0,1),{vector:[1,0]},new Set(),()=>0),[]);
});

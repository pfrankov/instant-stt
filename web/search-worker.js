import { staticEncoder, relatedRows } from './semantic-index.js';

let model;
let vectors = [];

self.onmessage = ({data}) => {
  const { term, from, paragraphs, excluded } = data;
  if (data.weights) {
    model = staticEncoder(data.weights, data.tokenizer);
    vectors = paragraphs.map(model.encode);
    return;
  }
  if (from === 0) {
    vectors = paragraphs.map(part => typeof part === 'number' ? vectors[part] : model.encode(part));
  } else {
    for (const text of paragraphs) vectors.push(model.encode(text));
  }
  if (term === undefined) return self.postMessage({indexed:true});
  self.postMessage({ rows: relatedRows(vectors, model.encode(term), new Set(excluded), model.alignment) });
};

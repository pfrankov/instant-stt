import {normalizeWords, wordErrors} from './wer.js';

// One shot. Only the demo and the two displayed versions enter this worker.
self.onmessage=({data:{reference,current,original}})=>{
  const {words,vocabulary}=reference;
  const ref=words.map(index=>vocabulary[index]);
  const errors=text=>wordErrors(ref,normalizeWords(text));
  self.postMessage({count:ref.length,errors:errors(current),
    before:original===undefined ? undefined : errors(original)});
};

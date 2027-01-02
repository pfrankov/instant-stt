import {wordUnits} from './timing.js';

// Restore only presentation. Keep the acoustic word choices, times and
// confidence; offsets refer to the formatted text in UTF-16. If the PnC
// model changes a lexical unit, leave that window's acoustic result intact.
const key = value => value.normalize('NFKC').toLowerCase().replaceAll('’',"'");
export function punctuated(part,text,segmenter) {
  if(text===part.text) return part;
  const units=[...wordUnits(text,segmenter)];
  if(units.length!==part.words.length) return part;
  const words=[];
  for(const [i,next] of units.entries()) {
    const old=part.words[i],raw=part.text.slice(old.from,old.to);
    if(raw.length!==next.segment.length||key(raw)!==key(next.segment))return part;
    words.push({...old,from:next.index,to:next.index+next.segment.length});
  }
  return {...part,text,words};
}

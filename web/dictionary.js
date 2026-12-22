import { locale } from './languages.js';
import { REVIEW_MARGIN, wordUnits } from './timing.js';

// A dictionary is local to one recognition request. The SDK has no access
// to the app's personal storage. Never treat a pronunciation as a command
// to replace an ordinary word with a similar sound.
export const MAX_FORMS = 512;
// Plain ASCII and Russian letters already have NFKC form, contain no
// separators and cannot mix alphabets. Other labels take the Unicode path.
export const plainLetters=/^(?:[A-Za-z]+|[А-Яа-яЁё]+)$/;
export const withoutMarks=s=>s.normalize('NFD').replace(/\p{M}/gu,'');
// Keep each mark at its original position. Blank marks compare equally
// for two unaccented spellings even when they have different lengths.
export const spellingMarks=s=>s.normalize('NFD').toLowerCase().replace(/[^\p{M}ьъ]/gu,' ').trimEnd();
export function spellingKey(value,lang) {
  const localCase=lang==='tr'||lang==='az'||lang==='lt';
  if (!localCase && plainLetters.test(value)) return value.toLowerCase();
  const text=value.normalize('NFKC');
  const lower=localCase?text.toLocaleLowerCase(lang):text.toLowerCase();
  return lower.replaceAll('ς','σ').replace(/\s+/gu,' ');
}

// A spelling can be learned from a sentence opener. Keep the local casing
// of ordinary words, including full capitals. Brands, acronyms and names
// with multiple capitals carry their own casing.
export function spellLike(heard,preferred,lang) {
  if (!/^[\p{Lu}\p{Lt}\p{Ll}][\p{Ll}\p{M} ’'-]*$/u.test(preferred) ||
      !/^[\p{L}\p{M} ’'-]+$/u.test(heard)) return preferred;
  const upper=s=>s.toLocaleUpperCase(lang);
  const lower=s=>s.toLocaleLowerCase(lang);
  if (lower(heard)===lower(preferred)) return heard;
  if (lower(heard)===upper(heard)) return preferred;
  if (heard===upper(heard) && [...heard].length>1) return upper(preferred);
  if (heard===lower(heard)) return lower(preferred);
  const first=String.fromCodePoint(preferred.codePointAt(0));
  return upper(first)+preferred.slice(first.length);
}
const split = (segmenter, text) => Array.from(wordUnits(text,segmenter));
export const validSpelling = s => typeof s==='string' && s.length<=96 && s.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(s);

export function mixedAlphabet(s) {
  return (/\p{Script=Latin}/u.test(s) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(s)) ||
    (/\p{Script=Greek}/u.test(s) && /\p{Script=Cyrillic}/u.test(s));
}

export function spellingDistance(a,b) {
  const row=Array.from({length:b.length+1},(_,i)=>i);
  for (let i=1;i<=a.length;i++) {
    let diagonal=row[0];
    row[0]=i;
    for (let j=1;j<=b.length;j++) {
      const prior=row[j];
      row[j]=Math.min(prior+1,row[j-1]+1,diagonal+Number(a[i-1]!==b[j-1]));
      diagonal=prior;
    }
  }
  return row[b.length];
}

// People also edit amounts, expand abbreviations and rephrase whole
// passages. Only a related spelling may be reused automatically. Compute
// the edit distance once per saved form, outside the audio loop.
function spellingChange(source,target) {
  if (mixedAlphabet(source+target)) return false;
  if (!/^\p{L}[\p{L}\p{M}]+$/u.test(source) || !/^\p{L}[\p{L}\p{M}]+$/u.test(target)) return false;
  const a=[...source], b=[...target];
  if (Math.min(a.length,b.length)<4) return false;
  const limit=Math.floor(Math.max(a.length,b.length)/2);
  if (Math.abs(a.length-b.length)>limit) return false;
  if (spellingDistance(a,b)>limit) return false;
  // The model can choose the spelling at the token immediately before
  // the differing letters. Keep both boundaries, including insertions.
  let start=0,end=0;
  const n=Math.min(source.length,target.length);
  while (start<n && source[start]===target[start]) start++;
  while (end<n-start && source[source.length-1-end]===target[target.length-1-end]) end++;
  return [start,source.length-end];
}

export function dictionaryPlan(language, dictionary = [], replacements = [], vocabulary = []) {
  if (!Array.isArray(dictionary) || !Array.isArray(replacements) || !Array.isArray(vocabulary))
    throw TypeError('Expected dictionary, replacements and vocabulary arrays');
  if (!dictionary.length && !replacements.length && !vocabulary.length) return null;
  if (dictionary.length+replacements.length+vocabulary.length>MAX_FORMS) throw RangeError('Dictionary too large');
  const lang = locale(language);
  const segmenter = new Intl.Segmenter(lang, {granularity:'word'});
  const hints = new Set(), rules = new Map(), seen = new Map();
  function check(value) {
    if (!validSpelling(value)) throw TypeError('Invalid dictionary entry');
    const units=split(segmenter,value);
    if (!units.length || units.length>12) throw TypeError('Invalid dictionary entry');
    return units;
  }
  function add(source,text,action) {
    const units=check(source);
    const key=spellingKey(source,lang);
    const previous=seen.get(key);
    if (previous && action==='prefer' && previous.action==='case') return;
    const supersedes=action==='replace' || (action==='prefer' && previous?.action==='suggest');
    if (previous && previous.text!==text && !supersedes) throw TypeError('Conflicting dictionary entries');
    // A confirmed replacement must always be addressable by its word cues.
    if (units[0].index || units.at(-1).index+units.at(-1).segment.length!==source.length) {
      if (action==='replace') throw TypeError('Invalid dictionary entry');
      return;
    }
    const first=spellingKey(units[0].segment,lang);
    if (!rules.has(first)) rules.set(first,[]);
    const list=rules.get(first);
    if (previous) {
      if (!supersedes) return;
      list.splice(list.indexOf(previous),1);
    }
    const rule={key,text,action,count:units.length};
    if (action==='prefer') rule.change=spellingChange(key,spellingKey(text,lang));
    list.push(rule);
    seen.set(key,rule);
  }
  for (const line of dictionary) {
    if (typeof line!=='string' || line.length>1024 || /[\r\n]/.test(line)) throw TypeError('Invalid dictionary entry');
    const forms=line.split('|').map(s=>s.trim().normalize('NFC'));
    for (const [i,form] of forms.entries()) {
      add(form,forms[0],i?'suggest':'case');
      hints.add(form);
    }
  }
  let formsCount=0;
  for (const entry of vocabulary) {
    const {text,forms}=entry??{};
    if (!Array.isArray(forms)) throw TypeError('Invalid dictionary entry');
    if ((formsCount+=forms.length)>MAX_FORMS) throw RangeError('Dictionary too large');
    if (!validSpelling(text)) throw TypeError('Invalid dictionary entry');
    if (!seen.has(spellingKey(text,lang))) add(text,text,'case');
    else check(text);
    hints.add(text);
  }
  // Register all preferred words first. One person's name can be an
  // earlier misreading of another name, in either insertion order.
  const deferred=new Set();
  for (const {text,forms} of vocabulary) {
    const target=spellingKey(text,lang);
    for (const form of forms) {
      add(form,text,'prefer');
      // With an accent contrast like нёбо/небо, a decoder bonus can
      // erase the acoustic evidence we need to tell the meanings apart.
      // Keep both keys in the word dictionary and decide after decoding.
      const source=spellingKey(form,lang);
      if (source!==target && withoutMarks(source)===withoutMarks(target)) {
        deferred.add(target);
        deferred.add(source);
      }
    }
  }
  for (const rule of replacements) {
    const {from,to}=rule ?? {};
    check(to);
    add(from,to,'replace');
    // An earlier recognition mistake is not itself a preferred spelling.
    hints.add(to);
  }
  let terms=[...hints].join('\n');
  if (hints.size>MAX_FORMS || terms.length>8192) throw RangeError('Dictionary too large');
  if (deferred.size) terms=[...hints].filter(s=>!deferred.has(spellingKey(s,lang))).join('\n');
  for (const list of rules.values()) list.sort((a,b)=>b.count-a.count);
  return {lang,terms,rules};
}

// Replace only the specified cues. Timing outside their original interval
// is untouched. Offsets stay in UTF-16, including scripts without spaces.
function rewrite(part, edits, segmenter) {
  const words=[];
  let text='', offset=0, i=0;
  function copyUntil(index) {
    const delta=text.length-offset;
    while (i<index) {
      const w=part.words[i];
      const next={...w,from:w.from+delta,to:w.to+delta};
      if (w.suggestion && i+w.suggestion.count>index) delete next.suggestion;
      words.push(next);
      i++;
    }
  }
  for (const edit of edits) {
    const {index,count,value}=edit;
    const first=part.words[index], last=part.words[index+count-1];
    copyUntil(index);
    text+=part.text.slice(offset,first.from);
    if (edit.suggestion) {
      const delta=text.length-first.from;
      words.push({...first,from:text.length,to:first.to+delta,suggestion:edit.suggestion});
      text+=part.text.slice(first.from,first.to);
      offset=first.to;
      i=index+1;
      continue;
    }
    const units=edit.units ?? split(segmenter,value);
    if (!units.length || (!edit.units && units.length>12)) throw TypeError('Invalid dictionary entry');
    const at=k=>first.start+(last.end-first.start)*k/units.length;
    units.forEach((unit,k)=>{
      // Keep punctuation belonging to an edited label, e.g. .NET or C++,
      // attached to that label on a subsequent edit.
      const from=text.length+(k===0 ? 0 : unit.index);
      const to=text.length+(k+1===units.length ? value.length : unit.index+unit.segment.length);
      const word=edit.spelling && units.length===count
        ? {...part.words[index+k],from,to}
        : {from,to,start:at(k),end:k+1===units.length?last.end:at(k+1)};
      if (edit.manual) word.corrected=edit.manual;
      if (edit.replacement) word.replacement={from:edit.replacement,offset:k,count:units.length};
      if (edit.automatic) word.replacement.automatic=true;
      words.push(word);
    });
    text+=value;
    offset=last.to;
    i=index+count;
  }
  copyUntil(part.words.length);
  return {...part,words,text:text+part.text.slice(offset)};
}

// Contextual decisions always concern one cue. Reuse the dictionary splice
// so search, speaker turns and exports all see exactly the same offsets.
export function applySuggestions(part,suggestions,checks) {
  const edits=[];
  for (let index=0;index<part.words.length;index++) {
    const w=part.words[index], hint=suggestions.get(w);
    if (!hint) continue;
    if (hint.automatic) {
      edits.push({index,count:1,value:hint.text,units:[{index:0,segment:hint.text}],
        automatic:true,replacement:part.text.slice(w.from,w.to)});
    } else edits.push({index,count:1,suggestion:{...hint,count:1}});
  }
  let result=edits.length ? rewrite(part,edits) : part;
  // These suggestions always replace one cue with one cue. The reader
  // can reuse every row whose text and review state both stayed the same.
  if (checks) for (const [i,w] of part.words.entries()) {
    const review=checks.has(w);
    if (review===Boolean(w.review)) continue;
    if (result===part) result={...part,words:part.words.slice()};
    result.words[i]={...result.words[i],review};
  }
  return result;
}

export function correctWords(part,index,count,replacement,segmenter,rememberedFrom) {
  if (!Number.isInteger(index) || index<0 || !Number.isInteger(count) || count<1 ||
      index+count>part.words.length || !validSpelling(replacement)) throw TypeError('Invalid correction');
  const manual=part.words[index].corrected ?? part.words.slice(index,index+count)
    .map(w=>part.text.slice(w.from,w.to).toLowerCase());
  return rewrite(part,[{index,count,value:replacement.trim().normalize('NFC'),manual,replacement:rememberedFrom}],segmenter);
}

// A word added by beam search can be completely missing in the original.
// On undo carry only the edited interval back, keeping the surrounding prose.
function restoreEdit(before,after,first,last,units,segmenter) {
  const span=before.words.slice(first,last+1);
  const start=span[0], end=span.at(-1);
  const value=before.text.slice(start.from,end.to);
  let index=after.words.findIndex(w=>w.end>start.start);
  if (index<0) index=after.words.length;
  const next=after.words[index];
  if (next && next.start<end.end) {
    return rewrite(after,[{index,count:1,value,units,manual:start.corrected,replacement:start.replacement?.from}],segmenter);
  }
  const pos=next?.from ?? after.words.at(-1)?.to ?? 0;
  const separate=!/^(zh|ja|th|km|lo|my)(-|$)/u.test(segmenter.resolvedOptions().locale);
  const prefix=separate && !next && pos ? ' ' : '';
  const inserted=prefix+value+(separate && next?' ':'');
  const shift=(word,n)=>({...word,from:word.from+n,to:word.to+n});
  return {...after,text:after.text.slice(0,pos)+inserted+after.text.slice(pos),words:[
    ...after.words.slice(0,index),
    ...span.map(w=>shift(w,pos+prefix.length-start.from)),
    ...after.words.slice(index).map(w=>shift(w,inserted.length))
  ]};
}

// Improvement returns the same paragraph intervals. Re-anchor edits to
// their sound interval, not a character offset that may now refer to another
// word. Never discard an edited passage when the new cues are ambiguous.
export function keepCorrections(before,after,segmenter,only) {
  if (!before.words.some(w=>w.corrected)) return after;
  if (!after.words.length && !only) return before;
  const edits=[];
  const labels=after.words.map(w=>after.text.slice(w.from,w.to).toLowerCase());
  let cursor=0;
  for (let i=0;i<before.words.length;i++) {
    const start=before.words[i];
    if (!start.corrected || (only && start.corrected!==only)) continue;
    const original=i;
    while (before.words[i+1]?.corrected===start.corrected) i++;
    const last=before.words[i];
    const value=before.text.slice(start.from,last.to);
    // One frame may emit several words. Prefer unchanged neighbours to
    // break ties, including when a one-word correction expanded to a name.
    function nearest(word,from,expected,phrase) {
      let best=-1, distance=Infinity;
      for (let k=from;k<after.words.length;k++) {
        const w=after.words[k];
        if (w.start>word.start+.48) break;
        const d=Math.abs(w.start-word.start);
        if (d>.48 || (phrase && !phrase.every((label,j)=>labels[k+j]===label))) continue;
        if (d<distance || (d===distance && Math.abs(k-expected)<Math.abs(best-expected))) {
          distance=d;
          best=k;
        }
      }
      return best;
    }
    const units=before.words.slice(original,i+1).map(w=>({
      index:w.from-start.from,segment:before.text.slice(w.from,w.to)
    }));
    const unresolved=()=>only ? restoreEdit(before,after,original,i,units,segmenter) : before;
    if (cursor>=after.words.length) return unresolved();
    // The improved version may have inserted another word immediately
    // before/after the edited expression. Never absorb it into an exact match.
    let index=nearest(start,cursor,original,units.map(u=>u.segment.toLowerCase()));
    let count=units.length;
    const heard=nearest(start,cursor,original,start.corrected);
    const distance=k=>Math.abs(start.start-after.words[k].start);
    // If both forms occur next to each other, prefer the one at the
    // corrected timestamp. The ordinal disambiguates tied emissions.
    if (heard>=0 && (index<0 || distance(heard)<distance(index) ||
        (distance(heard)===distance(index) && Math.abs(heard-original)<Math.abs(index-original)))) {
      index=heard;
      count=start.corrected.length;
    }
    if (index<0) {
      const prev=before.words[original-1], next=before.words[i+1];
      const label=w=>[before.text.slice(w.from,w.to).toLowerCase()];
      const left=prev ? nearest(prev,cursor,original-1,label(prev)) : -1;
      index=left<0 ? nearest(start,cursor,original) : left+1;
      if (!after.words[index] || Math.abs(after.words[index].start-start.start)>.32) return unresolved();
      let stop=after.words.length;
      if (next) {
        stop=nearest(next,index,i+1,label(next));
        if (stop<0) stop=nearest(next,index+1,i+1);
      }
      if (stop<=index || after.words[stop-1].start>last.end+.32) return unresolved();
      count=stop-index;
    }
    edits.push({index,count,value,manual:start.corrected,units,replacement:start.replacement?.from});
    cursor=index+count;
  }
  return rewrite(after,edits,segmenter);
}

export function applyDictionary(part,plan,segmenter,correction) {
  if (!plan?.rules.size) return part;
  const {text,words}=part;
  const edits=[];
  for (let i=0;i<words.length;i++) {
    const first=words[i];
    if (first.reviewed || first.corrected) continue;
    // Reconsider an automatic choice using its actual source. Never use
    // an earlier correction as the input to another correction.
    const prior=first.replacement;
    if (prior && (!prior.automatic || prior.count!==1)) continue;
    const options=plan.rules.get(spellingKey(prior?.from??text.slice(first.from,first.to),plan.lang));
    if (!options) continue;
    for (const rule of options) {
      // While editing, use the same validated vocabulary as the next pass
      // but only reconsider the spelling that the user just confirmed.
      if (correction && (rule.text!==correction || rule.action==='suggest')) continue;
      const last=words[i+rule.count-1];
      if (!last) continue;
      if (prior && (!rule.change || rule.count!==1)) continue;
      if (rule.count>1 && words.slice(i+1,i+rule.count).some(w=>w.corrected || w.reviewed || w.replacement)) continue;
      const found=prior?.from??text.slice(first.from,last.to);
      if (spellingKey(found,plan.lang)!==rule.key) continue;
      const value=rule.action==='suggest' ? rule.text : spellLike(found,rule.text,plan.lang);
      if (text.slice(first.from,last.to)!==value) {
        if (rule.action==='prefer') {
          const span=words.slice(i,i+rule.count);
          const margin=prior ? 0 : Math.min(...span.map(w=>w.margin??Infinity));
          if (margin>REVIEW_MARGIN) continue;
          const close=rule.change && (!first.weak ||
            (rule.change[0]<=first.weak[1] && first.weak[0]<=rule.change[1]));
          if (close && margin<=.5) edits.push({index:i,count:rule.count,value,replacement:found,automatic:true});
          else edits.push({index:i,count:1,suggestion:{text:value,count:rule.count,source:'dictionary'}});
        } else if (rule.action==='suggest') {
          edits.push({index:i,count:1,suggestion:{text:rule.text,count:rule.count}});
        } else {
          edits.push({index:i,count:rule.count,value,spelling:rule.action==='case',
            replacement:rule.action==='replace'?found:undefined});
        }
      }
      i+=rule.count-1;
      break;
    }
  }
  return edits.length ? rewrite(part,edits,segmenter) : part;
}

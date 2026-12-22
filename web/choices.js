import {locale} from './languages.js';
import {fileWindowSeconds} from './parallelism.js';
import {mixedAlphabet, spellingDistance, spellingKey, spellLike, validSpelling, withoutMarks} from './dictionary.js';

export const MAX_CHOICES=4;

// Always use the original window's clock, including when a speaker change
// splits the displayed row. Only the selected cues are replaceable.
export function reviewSpan(part,index,count=1) {
  const {text,words,start,end}=part;
  if (!Number.isInteger(index) || index<0 || !Number.isInteger(count) || count<1 ||
      count>12 || index+count>words.length || !(start>=0 && end>start && end-start<=fileWindowSeconds+.00001)) {
    throw RangeError('Invalid review interval');
  }
  const first=words[index],last=words[index+count-1];
  if (!(first.start>=start && last.end>=first.start && last.end<=end &&
        first.from>=0 && last.to>first.from && last.to<=text.length)) throw RangeError('Invalid word time');
  const neighbour=w=>w && {text:text.slice(w.from,w.to),start:w.start};
  return {text:text.slice(first.from,last.to),start:first.start,end:last.end,
    left:neighbour(words[index-1]),right:neighbour(words[index+count])};
}

// A long unrecognized word can be two or three familiar ones spoken
// together. Require a real, uninterrupted phrase. A matching neighbour
// allows more spelling variation, including an inflected ending.
function phrases(parts,span,lang,offer) {
  const fold=s=>withoutMarks(spellingKey(s,lang));
  const target=fold(span.text);
  if (target.length<8 || target.length>40 || !/^\p{L}+$/u.test(target)) return;
  let remaining=32768;
  for (const {text,words} of parts) {
    const label=w=>text.slice(w.from,w.to);
    const clear=w=>w.margin>=2.5 && !w.corrected && !w.replacement && !w.suggestion;
    const neighbour=(a,b)=>{
      if (!a || !b || a.text.length<3) return false;
      const x=fold(a.text),y=fold(label(b));
      return x===y || (x.length>=5 && Math.abs(x.length-y.length)<=1 &&
        (x.startsWith(y) || y.startsWith(x)));
    };
    for (let i=0;i+1<words.length;i++) {
      if (--remaining<0) return;
      const first=words[i];
      if (!clear(first) || !fold(label(first)).startsWith(target.slice(0,3))) continue;
      let best=first.margin;
      for (let j=i+1;j<Math.min(words.length,i+3);j++) {
        const last=words[j],prev=words[j-1];
        if (!clear(last) || last.start-prev.end>.32 || !/^\s+$/u.test(text.slice(prev.to,last.from))) break;
        best=Math.max(best,last.margin);
        if (best<4 || (first.start<span.end && last.end>span.start)) continue;
        const phrase=text.slice(first.from,last.to);
        const other=fold(phrase).replace(/\s/gu,'');
        if (Math.abs(target.length-other.length)>target.length*.25 || mixedAlphabet(target+other)) continue;
        const context=neighbour(span.left,words[i-1]) || neighbour(span.right,words[j+1]);
        const ratio=spellingDistance([...target],[...other])/Math.max(target.length,other.length);
        if (ratio<=(context ? .4 : .18))
          offer({text:spellLike(span.text,phrase,lang),source:'recording',start:first.start,end:last.end},ratio+.15);
      }
    }
  }
}

// Only run the wider spelling lookup for a word the reader opened. An
// ambiguous match can be a useful option even if it cannot be auto-applied.
export function localChoices(part,index,count,{language,dictionary=[],vocabulary=[],knownWords=[],mentions=[],parts=[]}) {
  const lang=locale(language);
  const span=reviewSpan(part,index,count), word=part.words[index];
  const source=word.replacement?.from??span.text;
  const key=s=>spellingKey(s,lang);
  const heard=key(source);
  const expected=key(span.text);
  const folded=withoutMarks(heard);
  const choices=new Map();
  const offer=(choice,score)=>{
    if (!validSpelling(choice.text)) return;
    const k=key(choice.text);
    if (k===expected && spellLike(span.text,choice.text,lang)===span.text) return;
    if (word.replacement?.automatic && k===heard) return;
    if (!choices.has(k) || choices.get(k).score>score) choices.set(k,{choice,score});
  };
  if (word.suggestion?.count===count) offer({...word.suggestion,source:word.suggestion.source??'dictionary'},-2);
  function consider(label,from,exact=false,when) {
    if (!validSpelling(label)) return;
    const other=key(label);
    let score=-1;
    if (!exact && other!==heard) {
      if (heard.length>40 || mixedAlphabet(heard+other) || /[\d@:/\\=]/u.test(heard+other)) return;
      const common=withoutMarks(other);
      if (common!==folded) {
        const n=Math.min(folded.length,common.length);
        if (n<4 || (n<6 && from!=='dictionary' && !/\p{Lu}/u.test(label)) ||
          (folded[0]!==common[0] && folded.slice(-3)!==common.slice(-3))) return;
        const limit=n<7 ? 1 : Math.floor(Math.max(folded.length,common.length)*(from==='dictionary' ? .4 : .3));
        if (Math.abs(folded.length-common.length)>limit) return;
        const cost=spellingDistance([...common],[...folded]);
        if (cost>limit) return;
        score=cost;
      } else score=0;
    }
    const choice={text:spellLike(source,label,lang),source:from};
    if (when) Object.assign(choice,{start:when.start,end:when.end});
    offer(choice,score+(from==='dictionary' ? 0 : from==='recording' ? .1 : .2));
  }
  for (const {text,forms} of vocabulary) consider(text,'dictionary',forms.some(f=>key(f)===heard));
  for (const line of dictionary) {
    const [label,...forms]=line.split('|').map(s=>s.trim());
    consider(label,'dictionary',forms.some(f=>key(f)===heard));
  }
  for (const item of mentions) consider(item.text,'recording',false,item);
  for (const text of knownWords) consider(text,'history');
  if (count===1) phrases(parts,span,lang,offer);
  return [...choices.values()].sort((a,b)=>a.score-b.score).slice(0,MAX_CHOICES).map(x=>x.choice);
}

// Anchor a local reading to its neighbours. A word can split into several
// tokens on the new path. Never include a following word such as "sky" in
// the choice for "Petersburg" just because its onset moved by one frame.
export function audioChoices(span,readings,language) {
  const lang=locale(language),key=s=>spellingKey(s,lang);
  const original=key(span.text);
  const seen=new Set([original]);
  const choices=[];
  let best=Infinity;
  for (const {text,words,gap=0} of readings) {
    // The decoder returns paths in score order. Compare only against the
    // best alternative that actually covers the selected word.
    if (gap>best+3) break;
    const anchor=cue=>{
      if (!cue) return -1;
      let best=-1,distance=.32;
      for (const [i,w] of words.entries()) {
        const d=Math.abs(w.start-cue.start);
        if (d<distance && key(text.slice(w.from,w.to))===key(cue.text)) {
          best=i;
          distance=d;
        }
      }
      return best;
    };
    const left=anchor(span.left),right=anchor(span.right);
    let from=left+1,until=right<0?words.length:right;
    const width=Math.max(.08,span.end-span.start);
    if (left<0) while (from<until && words[from].start<span.start-Math.min(.2,width*.35)) from++;
    if (right<0) while (until>from && words[until-1].start>=span.end-Math.min(.15,width*.3)) until--;
    if (until<=from || until-from>4) continue;
    const a=words[from], b=words[until-1];
    if (Math.abs(a.start-span.start)>.24 || a.start>=span.end || b.end<=span.start ||
        Math.abs(b.end-span.end)>.4 || b.start>=span.end) continue;
    const label=text.slice(a.from,b.to);
    if (!validSpelling(label) || /[!?。！？,;…]/u.test(label)) continue;
    // Shared endings can make arbitrary quantities look close to a word
    // ("полчаса" / "3 часа"). Keep actual numbers and names like WebGL2.
    if (!/\p{Nd}/u.test(original) && /(?:^|\s)\p{Nd}+(?:\s|$)/u.test(label)) continue;
    const spelling=key(label);
    if (seen.has(spelling) || mixedAlphabet(spelling)) continue;
    // A whole acronym may be transcribed in either alphabet. A matched
    // neighbour keeps an unrelated fragment out of the list.
    const switched=mixedAlphabet(original+spelling);
    if (switched && (mixedAlphabet(original) || (left<0 && right<0))) continue;
    const x=withoutMarks(original.replace(/\s/gu,'')),y=withoutMarks(spelling.replace(/\s/gu,''));
    const size=Math.max(x.length,y.length);
    if (Math.min(x.length,y.length)<size*.55) continue;
    // Non-spaced scripts can change a whole character.
    if (!switched && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(x) &&
        spellingDistance([...x],[...y])>Math.max(1,Math.floor(size*.5))) continue;
    best=Math.min(best,gap);
    seen.add(spelling);
    choices.push(spellLike(span.text,label,lang));
    if (choices.length===MAX_CHOICES) break;
  }
  return choices;
}

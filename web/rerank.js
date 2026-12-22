import {mixedAlphabet,spellingDistance,spellingKey,withoutMarks} from './dictionary.js';
import {wordUnits,wordTimes} from './timing.js';

export function takeCandidates(source) {
  return source.take_candidates().map(c=>{
    const {text,frames,margins,gap}=c;
    c.free();
    return {text,frames,margins,gap};
  });
}

export function rankWindow(rank,main,rivals,segmenter) {
  const {start,end}=main;
  const choices=rivals instanceof Uint16Array?rivals:rivals.map(c=>({
    ...c,words:wordTimes(c.text,c.frames,segmenter,start,end,c.margins)
  }));
  return rank(main,choices);
}

// A Bloom filter of attested words. A hit is evidence, never a spelling
// instruction. The ten bit probes must match the offline builder.
export function attested(bits,word) {
  if (!bits) return false;
  let h=2166136261;
  for (const c of word) h=Math.imul(h^c.codePointAt(0),16777619);
  h=Math.imul(h^(h>>>16),0x7feb352d);
  h=Math.imul(h^(h>>>15),0x846ca68b);
  h=(h^(h>>>16))>>>0;
  const step=(h>>>16)|1;
  for (let i=0;i<10;i++) {
    const bit=((h+i*step)>>>0)%(bits.length*8);
    if (!(bits[bit>>>3] & (1<<(bit&7)))) return false;
  }
  return true;
}

function remember(store,key,value,limit) {
  store.delete(key);
  store.set(key,value);
  if (store.size>limit) store.delete(store.keys().next().value);
}

// Greedy gives us a second token at the same frame, not an independently
// decoded path. Only consider small in-word edits with the same casing.
function* spellings(main,edits) {
  let i=0;
  for (let p=0;p<edits.length;) {
    const from=edits[p++],to=edits[p++],n=edits[p++];
    const value=String.fromCharCode(...edits.subarray(p,p+n));
    p+=n;
    while (i<main.words.length && main.words[i].to<=from) i++;
    const word=main.words[i];
    if (!word || word.from>from || word.to<to || from>=to) continue;
    const a=main.text.slice(word.from,word.to);
    const b=main.text.slice(word.from,from)+value+main.text.slice(to,word.to);
    const gap=main.margins[from]/8;
    // Inflections and proper names can be rarer than their stem. Never
    // shorten a changed ending, and require a close score to alter it.
    if (Math.min(a.length,b.length)<4 || Math.max(a.length,b.length)>64 || Math.abs(a.length-b.length)>1 ||
        (a.at(-1)!==b.at(-1) && (b.length<a.length || gap>1)) ||
        !/^\p{Lu}?\p{Ll}+$/u.test(a) || !/^\p{Lu}?\p{Ll}+$/u.test(b) ||
        /^\p{Lu}/u.test(a)!==/^\p{Lu}/u.test(b)) continue;
    yield {i,from,to,value,word:b,gap};
  }
}

// Materialize at most one winning edit. The predictor state, window
// boundaries and all neighbouring words keep their original timing.
function substitute(main,{from,to,value},segmenter) {
  const text=main.text.slice(0,from)+value+main.text.slice(to);
  function replace(array,fill) {
    const next=new array.constructor(text.length);
    next.set(array.subarray(0,from));
    next.fill(fill,from,from+value.length);
    next.set(array.subarray(to),from+value.length);
    return next;
  }
  const frames=replace(main.frames,main.frames[from]);
  const margins=replace(main.margins,0);
  const words=wordTimes(text,frames,segmenter,main.start,main.end,margins,main.lag);
  return {...main,text,frames,margins,words};
}

// Both whole-window ranking and boundary checks respect manual phrases,
// including their individual words and distinctive prefixes.
export function reservedSpellings(segmenter,spelling) {
  const lang=segmenter.resolvedOptions().locale;
  const manual=new Set(),prefixes=new Set();
  if (spelling) for (const rules of spelling.rules.values()) for (const rule of rules) {
    for (const s of [rule.key,rule.text]) for (const u of wordUnits(s,segmenter)) {
      const t=spellingKey(u.segment,lang);
      manual.add(t);
      if (t.length>=5) prefixes.add(t.slice(0,4));
    }
  }
  return w=>manual.has(w) || (w.length>=5 && prefixes.has(w.slice(0,4)));
}

// One instance per recording. Consume windows in audio order even when
// recognition runs in parallel. Only original acoustic evidence is learned.
export function createRanker(segmenter,spelling,bits,{dictionary=true,context=true,model=true}={}) {
  const lang=segmenter.resolvedOptions().locale;
  const key=s=>spellingKey(s,lang);
  const tokens=part=>part.words.map(w=>key(part.text.slice(w.from,w.to)));
  const reserved=reservedSpellings(segmenter,spelling);
  const terms=new Map(),pairs=new Map();
  let index=0;
  const pair=(a,b)=>a+' '+b;
  const recent=(a,b)=>a!==undefined && b!==undefined && index-pairs.get(pair(a,b))<=8;
  function support(z,i,w) {
    return context && (recent(z[i-1],w) || recent(w,z[i+1]));
  }
  function observe(main,z,changed) {
    let last;
    for (let i=0;i<z.length;i++) {
      const t=z[i],w=main.words[i];
      if (i===changed || !t || t.length>64 || w.corrected || w.replacement || w.reviewed ||
          !(w.margin>=3) || !/^\p{L}[\p{L}\p{M}]*$/u.test(t)) {
        last=undefined;
        continue;
      }
      if (dictionary && t.length>=5 && w.margin>=5) remember(terms,t,Math.min(2,(terms.get(t)??0)+1),1024);
      if (context && last && w.start-main.words[i-1].end<=.6)
        remember(pairs,pair(last,t),index,512);
      last=t;
    }
  }
  return (main,rivals=[])=>{
    index++;
    const x=tokens(main);
    let winner=main,best=.2,changed=-1;
    const local=rivals instanceof Uint16Array;
    for (const candidate of local?spellings(main,rivals):rivals) {
      if (!(candidate.gap>=0 && candidate.gap<5)) continue;
      let i=0,b;
      if (local) {
        i=candidate.i;
        b=key(candidate.word);
      } else {
        if (candidate.words.length!==x.length) continue;
        const y=tokens(candidate);
        while (i<x.length && x[i]===y[i]) i++;
        if (i===x.length || y.some((s,j)=>j>i && s!==x[j])) continue;
        b=y[i];
      }
      const a=x[i];
      if (reserved(a) || reserved(b) || a.length>64 || b.length>64 || mixedAlphabet(a+b) ||
          withoutMarks(a)===withoutMarks(b) ||
          !/^\p{L}[\p{L}\p{M}]{2,}$/u.test(a) || !/^\p{L}[\p{L}\p{M}]{2,}$/u.test(b)) continue;
      const near=support(x,i,b)-support(x,i,a);
      const lexical=model ? attested(bits,b)-attested(bits,a) : 0;
      if (terms.has(a) && near<=0) continue;
      const path=local?main:candidate;
      const named=i>0 && /\p{Lu}/u.test(path.text[path.words[i].from]) &&
        !/\p{Sentence_Terminal}/u.test(path.text.slice(path.words[i-1].to,path.words[i].from));
      const strong=terms.get(b)===2 || named;
      const known=terms.has(b) && (strong || near>0) && !terms.has(a);
      // Pairwise log odds for the competing reading. Preserve the primary
      // when neither context nor the local language model favours a change.
      if (!known && near<=0 && lexical<=0) continue;
      // Repetition on its own is weak evidence for a different word.
      if ((local || lexical<=0) && spellingDistance(a,b)>(local?Math.min(2,Math.floor(a.length/3)):2)) continue;
      const margin=(local?0:Math.min(6,candidate.words[i].margin))-Math.min(6,main.words[i].margin);
      // The four fitted coefficients come from scripts/train-ranker.py.
      // The separate, bounded bonuses use this recording alone.
      const logOdds=.0576-.4358*candidate.gap+1.5907*lexical+.0759*margin;
      const score=logOdds+.85*known+1.1*near;
      if (score>best) {
        winner=candidate;
        best=score;
        changed=i;
      }
    }
    observe(main,x,changed);
    return local && winner!==main ? substitute(main,winner,segmenter) : winner;
  };
}

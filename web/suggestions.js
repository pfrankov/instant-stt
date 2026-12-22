import { mixedAlphabet, plainLetters, spellingKey, spellingMarks, spellLike, withoutMarks } from './dictionary.js';
import { locale } from './languages.js';
import { REVIEW_MARGIN, wordUnits } from './timing.js';

// Keep spelling evidence separate from decoder weights and explicit rules.
// The list contains only individual labels, never their audio or context.
export const MAX_SAVED_WORDS = 1024;
const MAX_TRACKED = 8192;
const confident = 4;
const corroborating = 3;
const capitals = /[\p{Lu}\p{Lt}]/u;
const uncased = /^[^\p{Lu}\p{Ll}\p{Lt}]+$/u;
const technical = /.[\p{Lu}\p{Lt}]|[+#&]/u;
const labelPattern = /^\.?\p{L}[\p{L}\p{M}]*(?:[’'&\u200c\u200d]\p{L}[\p{L}\p{M}]*)*(?:\+\+|#)?$/u;

export function isLabel(s) {
  if (typeof s !== 'string' || s.length<2 || s.length>40) return false;
  if (s.length<4 && !technical.test(s) && !(s.length>=3 && uncased.test(s))) return false;
  return plainLetters.test(s) || (labelPattern.test(s) && !mixedAlphabet(s));
}

function address(text,word) {
  // Word segmentation can split a URL or an email into ordinary-looking
  // words. Exclude identifier components on either side of the separator.
  const left = text.slice(Math.max(0,word.from-64),word.from);
  const right = text.slice(word.to,word.to+64);
  return /[@:/\\=_\d]\S*$/u.test(left) || /^\S*[@/\\=_\d]/u.test(right) ||
    /^\.[\p{L}\d]/u.test(right);
}

// Require the changed letters to overlap the weakest acoustic decision.
// The same stem with a different ending is often a valid inflection.
function similar(a,b,weak) {
  if (a===b || Math.abs(a.length-b.length)>1) return false;
  let start=0, end=0;
  const n=Math.min(a.length,b.length);
  while (start<n && a[start]===b[start]) start++;
  while (end<n-start && a[a.length-end-1]===b[b.length-end-1]) end++;
  if (end<2 && !uncased.test(a)) return false;
  const x=a.slice(start,a.length-end), y=b.slice(start,b.length-end);
  if ((x.length>1 || y.length>1) && !(x.length===2 && y.length===2 && x[0]===y[1] && x[1]===y[0])) return false;
  if (x.length===0) return weak[0]<=start && start<=weak[1];
  return start<weak[1] && weak[0]<start+x.length;
}

function manualTerms(lang,dictionary,vocabulary) {
  const protectedKeys=new Set(), preferred=new Map();
  if (!dictionary.length && !vocabulary.length) return {protectedKeys,preferred};
  const segmenter=new Intl.Segmenter(lang,{granularity:'word'});
  function add(value,offer) {
    for (const {segment} of wordUnits(value,segmenter)) protectedKeys.add(spellingKey(segment,lang));
    if (offer && isLabel(value)) preferred.set(spellingKey(value,lang),value);
  }
  for (const line of dictionary) {
    for (const [i,form] of line.split('|').entries()) add(form.trim(),i===0);
  }
  for (const {text,forms} of vocabulary) {
    for (const form of forms) add(form,false);
    add(text,true);
  }
  return {protectedKeys,preferred};
}

// A name with another initial can be a different person. Even for a known
// spelling, require a close decision on a small part of a distinctive word.
function automatic({word,spelling,part,index},best,seen,key) {
  if (!best.strong || word.margin>.5 || spelling[0]!==best.spelling[0]) return false;
  const width=word.weak[1]-word.weak[0];
  if (width>3 || width*2>spelling.length) return false;
  // A mark or sign can distinguish names or change gender, even when the
  // underlying base letters are identical.
  if (spellingMarks(spelling)!==spellingMarks(best.spelling)) return false;
  const length=Math.min(spelling.length,best.spelling.length);
  if (technical.test(best.text)) return length>=5;
  if (uncased.test(spelling)) return length>=5 && spelling.at(-1)===best.spelling.at(-1);
  if (capitals.test(best.text[0])) return length>=8;
  if (length<9 || spelling.slice(0,3)!==best.spelling.slice(0,3) ||
      spelling.slice(-3)!==best.spelling.slice(-3)) return false;
  // For two ordinary words a single letter can completely change the
  // meaning. Require the same neighbours in this recording, on both sides.
  const neighbour=(p,i)=>{
    const w=p.words[i];
    return w && key(p.text.slice(w.from,w.to));
  };
  const left=neighbour(part,index-1), right=neighbour(part,index+1);
  return left && right && seen.get(best.spelling)?.contexts?.some(([p,i])=>
    neighbour(p,i-1)===left && neighbour(p,i+1)===right);
}

const established = item => item && (item.mentions>=3 || (item.priority!==2 && item.clear>=2));

// Score the original cues together, including later evidence. Nothing
// produced by this pass is fed back into the observations.
export function suggestWords(parts,{language,dictionary=[],vocabulary=[],knownWords=[],strong=[]}) {
  const lang=locale(language);
  const key=s=>spellingKey(s,lang);
  const {protectedKeys,preferred}=manualTerms(lang,dictionary,vocabulary);
  const seen=new Map(), uncertain=[];
  const checks=new Set(), queued=new Set();
  function queue(word,spelling) {
    if (queued.has(spelling)) return;
    queued.add(spelling);
    checks.add(word);
  }
  for (const part of parts) {
    const {text,words}=part;
    const hasAddresses=/[@:/\\=_\d]|\.[\p{L}\d]/u.test(text);
    for (let i=0;i<words.length;i++) {
      const w=words[i];
      if (w.reviewed || w.corrected || w.replacement) continue;
      if (w.suggestion) {
        const last=words[i+w.suggestion.count-1];
        if (last) queue(w,key(text.slice(w.from,last.to)));
        continue;
      }
      if (!Number.isFinite(w.margin)) continue;
      const label=text.slice(w.from,w.to);
      if (!isLabel(label) || (hasAddresses && address(text,w))) continue;
      const spelling=key(label);
      if (w.margin<=REVIEW_MARGIN) {
        if (!protectedKeys.has(spelling) && w.weak && spelling.length===label.length) {
          uncertain.push({word:w,spelling,label,part,index:i});
        }
        continue;
      }
      if (protectedKeys.has(spelling) && !preferred.has(spelling)) continue;
      let item=seen.get(spelling);
      if (!item) {
        if (seen.size>=MAX_TRACKED) continue;
        item={spelling,label,count:0,best:-1,priority:0,mentions:0,clear:0,last:-Infinity};
        seen.set(spelling,item);
      }
      // Count independent occurrences within this pass, never replays of
      // the same cue. Weaker hits still disqualify an alternative spelling.
      const nameInside=capitals.test(label[0]) && i>0 &&
        !/[.!?…।。！？]/u.test(text.slice(words[i-1].to,w.from));
      if (w.margin>=corroborating && w.start>=item.last+1) {
        item.mentions++;
        if (w.margin>=6) item.clear++;
        item.last=w.start;
        // A different pause can shift the best margin across the single
        // observation threshold. Three separate, consistently capitalized
        // mentions inside sentences provide independent evidence for a name.
        if (!item.count && w.margin<confident && label.length>=8 && nameInside) {
          if (!item.name) item.name={label,count:0,best:-1};
          const name=item.name;
          if (label===name.label) {
            name.count++;
            if (w.margin>name.best) Object.assign(name,{best:w.margin,start:w.start,end:w.end});
          }
        }
      }
      if (w.margin<confident) {
        // Keep a comparison cue for an accent dispute without learning
        // this spelling or allowing it to trigger a replacement.
        if (w.margin>=2 && item.start===undefined) {
          item.start=w.start;
          item.end=w.end;
        }
        continue;
      }
      const priority=technical.test(label) ? 3 :
        nameInside || (words.length===1 && capitals.test(label[0])) ? 2 : 0;
      if (priority>item.priority || (priority===item.priority && w.margin>item.best)) {
        item.label=label;
        item.best=w.margin;
        item.start=w.start;
        item.end=w.end;
        item.priority=priority;
      }
      item.count++;
      if (!priority && label.length>=10 && item.count<=4) (item.contexts??=[]).push([part,i]);
    }
  }
  // Learn broadly for confirming words. Use a much narrower set when
  // proposing different spellings, especially for inflected languages.
  for (const item of seen.values()) {
    if (!item.count && item.name?.count>=3) Object.assign(item,item.name,{priority:2});
  }
  const reliable=[...seen.values()].filter(x=>!protectedKeys.has(x.spelling) && (x.priority ||
    (x.count>=2 && (uncased.test(x.label) || x.label.length>=10 || x.mentions>=2)) ||
    (x.best>=6 && x.label.length>=8)));
  reliable.sort((a,b)=>b.priority-a.priority || b.mentions-a.mentions || b.best-a.best);
  const top=reliable.slice(0,MAX_SAVED_WORDS);
  const labelFor=x=>x.priority?x.label:plainLetters.test(x.label)?x.spelling:x.label.toLocaleLowerCase(lang);
  const learned=top.map(labelFor);
  const suggestions=new Map();
  const mentions=top.map(({start,end},i)=>({text:learned[i],start,end}));
  const result={suggestions,learned,strong:learned.filter((_,i)=>established(top[i])),checks,mentions};
  if (!uncertain.length) return result;

  // Index only plausible endings. Cap the fan-out instead of comparing
  // every weak word with the full vocabulary of a long recording.
  const byEnd=new Map(), registered=new Map();
  const trusted=new Set(strong.slice(0,MAX_SAVED_WORDS));
  function offer(text,source,start,repeated=false) {
    const spelling=key(text);
    if (registered.has(spelling) || (source!=='dictionary' && protectedKeys.has(spelling))) return;
    const candidate={text,spelling,source,start,strong:repeated || trusted.has(text)};
    registered.set(spelling,candidate);
    const group=uncased.test(spelling)?spelling.length:spelling.slice(-2);
    if (!byEnd.has(group)) byEnd.set(group,[]);
    byEnd.get(group).push(candidate);
  }
  for (const [spelling,term] of preferred) {
    offer(term,'dictionary',undefined,established(seen.get(spelling)) || (technical.test(term) && term.length>=7));
  }
  for (const [i,item] of top.entries()) {
    if (item.priority || (item.count>=2 && (uncased.test(item.label) || item.label.length>=10))) {
      offer(learned[i],'recording',item.start,established(item));
    }
  }
  const known=new Set();
  for (const term of knownWords.slice(0,MAX_SAVED_WORDS)) {
    if (!isLabel(term)) continue;
    known.add(key(term));
    if (capitals.test(term) || technical.test(term) || uncased.test(term) || (term.length>=10 && trusted.has(term))) {
      offer(term,'history');
    }
  }
  // Accents can change the meaning. Compare two uncertain readings, or
  // a repeated weak accented form with a clearer plain form. Keep both
  // dictionary keys distinct and leave the decision to the reader.
  const accents=new Map();
  for (const item of uncertain) {
    if (item.word.margin>.25 || item.spelling.length<4 || seen.has(item.spelling) || known.has(item.spelling)) continue;
    const base=withoutMarks(item.spelling);
    const other=accents.get(base);
    if (!other) accents.set(base,item);
    else if (other.spelling===item.spelling) {
      other.repeated=true;
      if (base!==item.spelling && !other.alternate && !protectedKeys.has(base)) {
        const plain=seen.get(base);
        if (plain?.start!==undefined) other.alternate={label:plain.label,word:plain};
      }
    } else if (!other.alternate) {
      other.alternate=item;
    }
  }
  for (const target of uncertain) {
    const {word,spelling}=target;
    const exact=registered.get(spelling);
    if (exact) {
      // Restore a distinctive brand such as GitHub. A regular capital at
      // the start of a sentence or an acronym like IT proves no such case.
      const heard=target.part.text.slice(word.from,word.to);
      if (exact.strong && /\p{Ll}\p{Lu}/u.test(exact.text) && heard!==exact.text &&
          heard.toLowerCase()===exact.text.toLowerCase()) {
        suggestions.set(word,{text:exact.text,source:exact.source,automatic:true});
      }
      continue;
    }
    if (seen.has(spelling) || known.has(spelling)) continue;
    if (target.alternate) {
      const alt=target.alternate;
      suggestions.set(word,{text:spellLike(target.label,alt.label,lang),source:'variant',start:alt.word.start,end:alt.word.end});
      queue(word,spelling);
      continue;
    }
    // A weak syllable alone is common. Reserve review without a spelling
    // candidate for unusual words with multiple independent close calls.
    // At a cut, the model has no neighbouring context on one side.
    // Keep the review cue there even when just the ending is uncertain.
    const atCut=(target.index===0 && target.part!==parts[0]) ||
      (target.index===target.part.words.length-1 && target.part!==parts.at(-1));
    const weakOnset=word.weak[0]===0;
    const tiedInside=word.margin===0 && word.weak[1]<spelling.length;
    const contested=word.contested && spelling.length>=7 &&
      (capitals.test(target.label) || word.contested>=4 ||
       (word.contested>=3 && (atCut || weakOnset || tiedInside || target.repeated)));
    const groups=uncased.test(spelling) ? [spelling.length-1,spelling.length,spelling.length+1] : [spelling.slice(-2)];
    let best, ambiguous=false, competing=false;
    for (const group of groups) {
      const options=byEnd.get(group);
      if (!options) continue;
      if (options.length>64) { ambiguous=true; break; }
      for (const candidate of options) {
        if (!similar(spelling,candidate.spelling,word.weak)) continue;
        if (best) {
          competing=true;
          if (best.source==='dictionary' && candidate.source!=='dictionary') continue;
          if (candidate.source==='dictionary' && best.source!=='dictionary') { best=candidate; continue; }
          ambiguous=true;
          break;
        }
        best=candidate;
      }
    }
    if (best && !ambiguous) {
      const {text,source,start}=best;
      if (source!=='dictionary' && !best.strong && text.length<6 && !technical.test(text) && !uncased.test(text)) continue;
      const hint={text:spellLike(target.label,text,lang),source};
      if (start!==undefined) {
        hint.start=start;
        hint.end=seen.get(best.spelling).end;
      }
      if (!competing && automatic(target,best,seen,key)) hint.automatic=true;
      if (!hint.automatic) queue(word,spelling);
      suggestions.set(word,hint);
    } else if (contested) queue(word,spelling);
  }
  return result;
}

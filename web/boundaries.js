import { mixedAlphabet, spellingKey, spellLike, withoutMarks } from './dictionary.js';
import { attested, reservedSpellings } from './rerank.js';
import { REVIEW_MARGIN } from './timing.js';

const label = (part,word) => part.text.slice(word.from,word.to);
const protectedWord = w => w.corrected || w.reviewed || w.replacement || w.suggestion;

// Move the original cut inside a new window. Each side contributes at
// most eight seconds, with a quiet endpoint near the middle of the audio.
function endpoint(pcm,radius,tail) {
  // A long source window has no midpoint within eight seconds of
  // both ends. Search only the side adjacent to the disputed cut.
  const long=pcm.length>256000;
  const lo=long ? (tail ? pcm.length-128000 : 102400) :
    Math.ceil(Math.max(.4*pcm.length,pcm.length-128000)/320)*320;
  const hi=long ? (tail ? pcm.length-102400 : 128000) :
    Math.floor(Math.min(.6*pcm.length,128000)/320)*320;
  let at=lo,best=Infinity;
  for(let n=lo;n<=hi;n+=320) {
    let power=0;
    for(let k=n-radius;k<n+radius;k++) power+=pcm[k]*pcm[k];
    if(power<best) { best=power; at=n; }
  }
  return at;
}

export function boundaryClip(first,parts,index,left,right,lang) {
  let disputed=false;
  for(let side=0;side<=1;side++){
    const old=first[index+side],part=parts[index+side];
    if(old.words.length<2 || part.words.length<2) return;
    for(let i=0;i<2;i++){
      const pos=side?i:i-2;
      const a=old.words.at(pos),b=part.words.at(pos);
      if(protectedWord(a)||protectedWord(b)) return;
      if(b.margin<=REVIEW_MARGIN || spellingKey(label(old,a),lang)!==spellingKey(label(part,b),lang))
        disputed=true;
    }
  }
  if(!disputed) return;
  const radius=lang==='ru'||lang==='uk'?1600:960;
  const tail=left.subarray(endpoint(left,radius,true)),head=right.subarray(0,endpoint(right,radius,false));
  const pcm=new Float32Array(tail.length+head.length);
  pcm.set(tail);
  pcm.set(head,tail.length);
  const edge=Math.round(parts[index].end*16000);
  return {index,start:(edge-tail.length)/16000,pcm};
}

// Match two words on each side, including their approximate acoustic time.
// Only the two words nearest the cut on either side may change.
function align(left,right,clip,key,reserved) {
  const tokens=(part,words)=>words.map(w=>({word:w,key:key(label(part,w))}));
  const tail=tokens(left,left.words.slice(-4));
  const x=tail.concat(tokens(right,right.words.slice(0,4)));
  const y=tokens(clip,clip.words);
  const near=(i,k)=>x[i]?.key===y[k].key && Math.abs(x[i].word.start-y[k].word.start)<=.52;
  const pair=(i,k)=>near(i,k)&&near(i+1,k+1);
  const cut=tail.length;
  let best;
  for(let i=Math.max(2,cut-2);i<=cut+2;i++){
    for(let p=2;p<=y.length-2;p++){
      if(!pair(i-2,p-2)) continue;
      for(let j=i;j<=Math.min(cut+2,x.length-2);j++){
        for(let q=p;q<=Math.min(y.length-2,p+4);q++){
          const cost=j-i+q-p;
          if(cost>=(best?.cost??Infinity) || !pair(j,q)) continue;
          const before=x.slice(i,j),after=y.slice(p,q);
          if(before.length===after.length &&
             before.every((w,n)=>withoutMarks(w.key)===withoutMarks(after[n].key))) continue;
          const both=before.concat(after);
          if(both.some(w=>protectedWord(w.word)||reserved(w.key)||!/^\p{L}[\p{L}\p{M}]*$/u.test(w.key)) ||
             mixedAlphabet(both.map(w=>w.key).join(''))) continue;
          const times=[x[i-1].word.end,...after.map(w=>w.word.start),x[j].word.start];
          if(times.some((t,n)=>n && t<times[n-1]-.24)) continue;
          const offset=left.words.length-cut;
          best={i:i+offset,j:j+offset,p,q,cost,after};
        }
      }
    }
  }
  return best;
}

const shift=(w,by)=>({...w,from:w.from+by,to:w.to+by});

// Join only the affected pair. Split it again on the original audio clock,
// leaving closing punctuation with the word it follows.
function apply(left,right,clip,{i,j,p,q},lang) {
  const edge=left.words.length;
  const text=left.text+' '+right.text;
  const words=left.words.concat(right.words.map(w=>shift(w,left.text.length+1)));
  const from=i===j?words[i-1].to:words[i].from;
  let to=i===j?words[j].from:words[j-1].to;
  const start=i===j?clip.words[p-1].to:clip.words[p].from;
  const end=i===j?clip.words[q].from:clip.words[q-1].to;
  let replacement=clip.text.slice(start,end);
  // The overlapping clip may read a fragment as a continuation. Retain
  // the original capital after a sentence break without changing names.
  if(i<j && /^\p{Lu}/u.test(text.slice(from,to)) && /\p{Sentence_Terminal}/u.test(text.slice(words[i-1].to,from))) {
    const token=label(clip,clip.words[p]);
    const title=spellLike(text.slice(from,words[i].to),token,lang);
    if(title.length===token.length) replacement=title+replacement.slice(token.length);
  }
  let suffix=text.slice(to);
  // Rejoining fragments can also recover a missing comma or full stop.
  // Do not consume a quote, bracket, dialogue dash or edited neighbour.
  if(i<edge && j>edge && !protectedWord(words[j])) {
    const old=text.slice(to,words[j].from);
    const gap=clip.text.slice(end,clip.words[q].from);
    const punctuation=/^[\p{Sentence_Terminal},;:…，、；：]+\s*$/u;
    if((!old.trim() || punctuation.test(old)) && punctuation.test(gap)) {
      replacement+=gap;
      to=words[j].from;
      suffix=text.slice(to);
      const following=label(clip,clip.words[q]);
      if(/\p{Sentence_Terminal}/u.test(gap) && /^\p{Lu}/u.test(following) &&
         /^\p{Ll}/u.test(suffix) && following.length===words[j].to-to)
        suffix=following+text.slice(words[j].to);
    }
  }
  const joined=text.slice(0,from)+replacement+suffix;
  const inserted=clip.words.slice(p,q).map(word=>shift(word,from-start));
  const next=words.slice(0,i).concat(inserted,words.slice(j).map(w=>shift(w,from+replacement.length-to)));
  let cut=edge;
  if(j<edge) cut+=inserted.length-(j-i);
  else if(i<=edge) cut=i+inserted.filter(w=>w.start<left.end).length;
  if(i===j){
    // Original cues often touch because the decoder extends a short word
    // to the next onset. Make room only within the two adjacent cues.
    const prev=next[i-1],n=i+inserted.length,following=next[n];
    const tail=inserted.at(-1);
    if(prev.end>inserted[0].start && inserted[0].start>prev.start)
      next[i-1]={...prev,end:inserted[0].start};
    if(following.start<tail.end && tail.end<following.end)
      next[n]={...following,start:tail.end};
  }
  // Never shift an unchanged cue into the other window. A word that spans
  // the cut belongs to the window containing its onset.
  for(let k=i;k<i+inserted.length;k++){
    const w=next[k];
    w.start=Math.max(w.start,next[k-1].end,k<cut?left.start:right.start);
    w.end=Math.min(w.end,next[k+1].start,k<cut?left.end:right.end);
    if(w.end<=w.start) return;
  }
  const gap=joined.slice(next[cut-1].to,next[cut].from);
  const split=next[cut].from-gap.match(/[\p{Ps}\p{Pi}"'«„]*$/u)[0].length;
  const rest=joined.slice(split).trimStart();
  return [
    {...left,text:joined.slice(0,split).trimEnd(),words:next.slice(0,cut)},
    {...right,text:rest,words:next.slice(cut).map(w=>shift(w,rest.length-joined.length))}
  ];
}

// Only retain counts for proposed words. Evidence comes from the original
// pass, never from a correction made at another boundary.
export function checkBoundaries(parts,clips,segmenter,bits,spelling) {
  const lang=segmenter.resolvedOptions().locale;
  const key=s=>spellingKey(s,lang);
  const reserved=reservedSpellings(segmenter,spelling);
  const proposals=[],counts=new Map();
  for(const clip of clips) {
    const i=clip.index;
    const edit=align(parts[i],parts[i+1],clip,key,reserved);
    if(!edit?.after.length) continue;
    proposals.push({clip,edit});
    for(const w of edit.after) {
      if(!bits || (w.key.length>2 && !attested(bits,w.key))) counts.set(w.key,0);
    }
  }
  if(counts.size) for(const part of parts) for(const w of part.words){
    if(!(w.margin>=4)||protectedWord(w)) continue;
    const k=key(label(part,w));
    if(counts.has(k)) counts.set(k,counts.get(k)+1);
  }
  const changes=new Map();
  for(const {clip,edit} of proposals){
    if(edit.after.some(w=>counts.has(w.key) && counts.get(w.key)<2)) continue;
    const i=clip.index;
    const left=changes.get(i)??parts[i];
    // A short middle window can take part in two checks. Require the same
    // clip span and both anchors to survive the first change.
    const current=left===parts[i] ? edit : align(left,parts[i+1],clip,key,reserved);
    if(!current || current.p!==edit.p || current.q!==edit.q) continue;
    const pair=apply(left,parts[i+1],clip,current,lang);
    if(pair){
      changes.set(i,pair[0]);
      changes.set(i+1,pair[1]);
    }
  }
  return changes;
}

import { wordBreak } from './speaker-text.js';
import { fileWindowSeconds } from './parallelism.js';
import { applySuggestions, mixedAlphabet, spellingDistance, spellingKey, spellingMarks } from './dictionary.js';

// A no-speech interval between distinct voices is a candidate, never
// an instruction to cut. Ignore overlapping speech. Allow 120 ms of
// timing error at each end. The audio reader measures energy in 20 ms ticks.
export function speakerGaps(turns) {
  if (!Array.isArray(turns)) throw new TypeError('Expected speaker turns');
  const ranges=[];
  let last, at=0;
  for (const turn of turns) {
    const {start,end,speaker}=turn;
    if (!Number.isFinite(start) || start<at || !Number.isFinite(end) || end<=start ||
        !Number.isSafeInteger(speaker) || speaker<1 || end*50>0xffffffff-6)
      throw new TypeError('Invalid speaker turns');
    if (last && start>=last.end && speaker!==last.speaker) {
      const lo=Math.max(0,Math.round(last.end*50)-6), hi=Math.round(start*50)+6;
      if (ranges.length && lo<=ranges.at(-1)) ranges[ranges.length-1]=hi;
      else ranges.push(lo,hi);
    }
    if (!last || end>last.end) last=turn;
    at=start;
  }
  return new Uint32Array(ranges);
}

const sample=t=>Math.round(t*16000);
const mismatch=()=>{ throw Error('Different audio timeline'); };

// A wider acoustic window can change one uncertain name into a different
// uncertain name. Retain an already supported spelling only at that same
// occurrence, with both surrounding words unchanged. A new confident
// reading or an explicit dictionary entry always takes precedence.
export function keepSupportedNames(old, next, plan) {
  const label=(p,i)=>p.text.slice(p.words[i].from,p.words[i].to);
  let choices, j=1;
  for (let i=1;i+1<old.words.length;i++) {
    const prior=old.words[i];
    if (!prior.replacement?.automatic || prior.replacement.count!==1) continue;
    const name=label(old,i);
    if (!/^\p{Lu}[\p{Ll}\p{M}]{7,39}$/u.test(name)) continue;
    while (j<next.words.length && next.words[j].start<prior.start-.16) j++;
    for (let k=j;k+1<next.words.length && next.words[k].start<=prior.start+.16;k++) {
      const w=next.words[k];
      if (!(w.margin<=.5) || w.replacement || w.corrected || w.suggestion || w.reviewed ||
          label(old,i-1)!==label(next,k-1) || label(old,i+1)!==label(next,k+1)) continue;
      const heard=label(next,k);
      if (heard===name || heard[0]!==name[0] || heard.length>40 ||
          plan?.rules.has(spellingKey(heard,plan.lang)) || mixedAlphabet(name+heard) ||
          spellingMarks(name)!==spellingMarks(heard) || spellingDistance([...name],[...heard])>.4*name.length) continue;
      choices??=new Map();
      choices.set(w,{text:name,automatic:true});
      j=k+1;
      break;
    }
  }
  return choices ? applySuggestions(next,choices) : next;
}

// Timestamps can move a few encoder frames. Keep a crossing word together
// with its first-pass counterpart, including the original sound of an edit.
// Otherwise restoring a missing passage on one side can repeat the word.
function startsNext(source, j, left, right) {
  const cue=source.words[j-1], head=right.words[0];
  if (!head || cue.end<=left.end || head.start-cue.start>.32) return false;
  const label=(part,w)=>part.text.slice(w.from,w.to).toLowerCase();
  const text=label(source,cue);
  const last=left.words.at(-1), next=source.words[j];
  if ((last && text===label(left,last)) || (next && text===label(source,next))) return false;
  return text===label(right,head) || text===head.corrected?.[0];
}

// An edit can expand one spoken word into several written ones. If its
// original sound moves across an old cut, return the complete span to the
// original clock before missing-speech protection can restore it twice.
function anchorEdge(source,first,j,left,right) {
  const {words,text}=source, edge=left.end;
  const label=(p,w)=>p.text.slice(w.from,w.to).toLowerCase();
  const moved=(lo,hi,start,end)=>{
    const prev=words[lo-1], next=words[hi];
    start=Math.max(source.start,start,prev ? prev.start+1/16000 : 0);
    end=Math.min(source.end,end,next ? next.end-1/16000 : Infinity);
    if (end<=start) return source;
    const copy=words.slice();
    if (prev?.end>start) copy[lo-1]={...prev,end:start};
    if (next?.start<end) copy[hi]={...next,start:end};
    const at=k=>start+(end-start)*(k-lo)/(hi-lo);
    for (let k=lo;k<hi;k++) copy[k]={...words[k],start:at(k),end:k+1===hi?end:at(k+1)};
    return {...source,words:copy};
  };
  for (const old of [left,right]) {
    const back=old===left;
    const side=back ? words[j] : j>first && words[j-1];
    if (!side || Math.abs(side.start-edge)>.48) continue;
    const cue=old.words.at(back?-1:0);
    if (!cue) continue;
    const edit=Array.isArray(cue.corrected) && cue.corrected.length ? cue.corrected : undefined;
    let n=1;
    if (edit) {
      while (old.words.at(back?-1-n:n)?.corrected===edit) n++;
    } else {
      // The missing-speech guard requires two consecutive missing cues.
      // A pair shifted together provides the same evidence in reverse.
      if (old.words.length<2) continue;
      n=2;
    }
    const group=back ? old.words.slice(-n) : old.words.slice(0,n);
    const written=group.map(w=>label(old,w));
    const patterns=edit ? [written,edit] : [written];
    for (const phrase of patterns) {
      const matches=at=>at>=first && at+phrase.length<=words.length &&
        phrase.every((s,k)=>label(source,words[at+k])===s);
      if (matches(back ? j-phrase.length : j)) continue;
      // Do not borrow a real repetition from the other side.
      const other=back ? right : left;
      const opposite=back ? other.words.slice(0,phrase.length) : other.words.slice(-phrase.length);
      if (opposite.length===phrase.length && opposite.every((w,k)=>label(other,w)===phrase[k])) continue;
      for (let shift=phrase.length;shift>=(edit?1:phrase.length);shift--) {
        const lo=back ? j+shift-phrase.length : j-shift, hi=lo+phrase.length;
        if (!matches(lo) || Math.abs(words[back?hi-1:lo].start-edge)>.48) continue;
        if (group[0].start>words[hi-1].end+.48 || group.at(-1).end<words[lo].start-.48) continue;
        return moved(lo,hi,group[0].start,group.at(-1).end);
      }
    }
  }
  // Intl.Segmenter emits separate cues for numbers in dates and times.
  // A paragraph separator inside one of these would add a space on export.
  function connected(k) {
    if (k<=first || k>=words.length) return false;
    const a=words[k-1].to,b=words[k].from;
    return /^[/:.\-]$/u.test(text.slice(a,b)) && /\p{N}$/u.test(text.slice(words[k-1].from,a)) &&
      /^\p{N}/u.test(text.slice(b,words[k].to));
  }
  if (connected(j)) {
    let lo=j-1,hi=j+1;
    while (connected(lo)) lo--;
    while (connected(hi)) hi++;
    const head=right.words.slice(0,hi-lo);
    if (head.length===hi-lo && head.at(-1).end<=edge+2 &&
        head.every((w,k)=>label(right,w)===label(source,words[lo+k])))
      return moved(lo,hi,head[0].start,head.at(-1).end);
    return moved(lo,hi,words[lo].start,edge);
  }
  return source;
}

// A second pass may move its acoustic cuts. The editor, speaker overrides
// and missing-speech check share the original clock. Carry just one open
// paragraph, assigning every word once by onset, even across a cut.
export function alignWindows(previous) {
  let end=0;
  for (const part of previous) {
    const length=sample(part.end)-sample(end);
    if (part.start!==end || !Number.isSafeInteger(length) || length<2560 ||
        length>fileWindowSeconds*16000 || !Array.isArray(part.words)) mismatch();
    end=part.end;
  }
  let i=0, row, levels, cursor=0;
  return (source, bins, accept)=>{
    if (source.start!==cursor || source.end>end) mismatch();
    cursor=source.end;
    let first=0, from=0;
    while (i<previous.length) {
      const {start,end}=previous[i];
      if (source.end===end && source.start===start) {
        i++;
        accept(source,bins);
        return;
      }
      if (!row) {
        row={start,end,text:'',words:[]};
        levels=new Uint8Array(Math.ceil((sample(end)-sample(start))/1600));
      }
      const offset=sample(start)-sample(source.start);
      for (let n=Math.max(0,Math.ceil(-offset/1600)); n<levels.length; n++) {
        const pos=offset+n*1600;
        if (pos>=sample(source.end)-sample(source.start)) break;
        levels[n]=bins[Math.floor(pos/1600)];
      }
      let j=first;
      while (j<source.words.length && (source.words[j].start<end || source.end<=end)) j++;
      if (source.end>end) {
        const aligned=anchorEdge(source,first,j,previous[i],previous[i+1]);
        if (aligned!==source) {
          source=aligned;
          j=first;
          while (j<source.words.length && source.words[j].start<end) j++;
        } else if (j>first && startsNext(source,j,previous[i],previous[i+1])) j--;
      }
      if (j>first || !source.words.length && !from) {
        const to=j<source.words.length ? wordBreak(source,j) : source.text.length;
        const piece=source.text.slice(from,to);
        if (row.text && piece && !/\s$/u.test(row.text) && !/^\s/u.test(piece) &&
            !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]\p{P}*$/u.test(row.text))
          row.text+=' ';
        const shift=row.text.length-from;
        row.text+=piece;
        for (; first<j; first++) {
          const w=source.words[first];
          row.words.push({...w,from:w.from+shift,to:w.to+shift,start:Math.max(start,w.start),end:Math.min(w.end,end)});
        }
        from=to;
      }
      if (source.end<end) return;
      row.text=row.text.trimEnd();
      accept(row,levels);
      i++;
      row=levels=undefined;
      if (source.end===end) return;
    }
  };
}

// Recover the exact first-pass samples for the bounded seam checks.
export function takePCM(queue,length) {
  const next=queue[0];
  if (!next) mismatch();
  if (next.length===length) return queue.shift();
  if (next.length>length) {
    queue[0]=next.subarray(length);
    return next.subarray(0,length);
  }
  const pcm=new Float32Array(length);
  for (let at=0;at<length;) {
    const chunk=queue[0];
    if (!chunk) mismatch();
    const count=Math.min(length-at,chunk.length);
    pcm.set(chunk.subarray(0,count),at);
    at+=count;
    if (count===chunk.length) queue.shift();
    else queue[0]=chunk.subarray(count);
  }
  return pcm;
}

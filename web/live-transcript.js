import {clock} from './export.js';
import {strings,ui} from './i18n.js';
import {micBlock} from './live-audio.js';
import {labelSpeakers} from './speaker-text.js';
import {waveRate} from './soundtrack.js';
import {cueIndex} from './timing.js';

const $=id=>document.getElementById(id);

// Keep punctuation and word offsets local to the preview. The document
// receives the untouched recognizer windows, including their original clocks.
function phrase(part,first,last=part.words.length) {
  const {words,text}=part;
  const from=first ? words[first].from : 0;
  const start=first ? words[first].start : part.start;
  const end=words[last]?.start ?? part.end;
  return {start,end,text:text.slice(from,words[last]?.from),
    words:words.slice(first,last).map(w=>({...w,from:w.from-from,to:w.to-from}))};
}

// A new phrase can be heard before the voice worker identifies it. Keep its
// line break in the acoustic gap even if the word timestamps change slightly.
function phrases(part,pauses) {
  if (!pauses.length || !part.words.length) return [part];
  const rows=[];
  let first=0;
  for (const pause of pauses) {
    const next=part.words.findIndex(w=>w.start>=pause);
    if (next>first) {
      rows.push(phrase(part,first,next));
      first=next;
    }
  }
  rows.push(first ? phrase(part,first) : part);
  return rows;
}

// Keep provisional phrases together until the full acoustic cut is final.
function joinDraft(parts) {
  if (parts.length===1) return parts[0].text ? parts[0] : undefined;
  let joined;
  for (const part of parts) {
    if (!part.text) continue;
    if (!joined) {
      joined={...part,words:part.words.slice()};
      continue;
    }
    const compact=/^[\s\p{Pe}\p{Po}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
    if (!/\s$/u.test(joined.text) && !compact.test(part.text)) joined.text+=' ';
    const at=joined.text.length;
    for (const w of part.words) joined.words.push({...w,from:w.from+at,to:w.to+at});
    joined.text+=part.text;
    joined.end=part.end;
  }
  return joined;
}

// An unfinished recording often gets a period after each word. Wait for a
// pause or the next word before displaying that punctuation.
function openPhrase(part) {
  const last=part?.words.at(-1);
  if (last?.margin!=null && part.end-last.end<.6 && /^[.。]$/u.test(part.text.slice(last.to))) {
    return {...part,text:part.text.slice(0,last.to)};
  }
  return part;
}

// The margin is the decoder's score gap, not a probability. A weak ending
// needs a second observation, even when the preceding words are ready.
function supportedWords(next,previous,shown) {
  // A single frame can complete several guessed tokens. Withhold only the
  // unsupported suffix, including an unfinished hyphenated word.
  let count=next.words.length;
  while (count>shown) {
    const i=count-1;
    const word=next.words[i], prior=previous?.words[i];
    const join=next.text.slice(word.to,next.words[count]?.from);
    if (!/^[-‐‑]$/u.test(join)) {
      if (word.margin>=3 || next.end-word.end>.6) break;
      if (prior && previous.text.slice(prior.from,prior.to)===next.text.slice(word.from,word.to)) break;
    }
    count--;
  }
  return count;
}

function settleWord() {
  const body=this.parentNode;
  if (!body) return;
  this.replaceWith(this.textContent);
  body.normalize();
}

// Slice the source at ASR offsets so punctuation and spacing stay intact.
function write(body,{text,words},skip) {
  const first=Math.max(0,Math.min(words.length,skip));
  const head=text.slice(0,words[first]?.from);
  const before=body.childElementCount ? body.textContent : '';
  // Another observation can arrive while the previous word is fading in.
  // Extend an unchanged prefix without replacing its active spans.
  if (before && head.startsWith(before)) {
    if (head.length>before.length) body.append(head.slice(before.length));
  } else body.textContent=head;
  const gap=Math.min(36,108/Math.max(1,words.length-first-1));
  for (let i=first;i<words.length;i++) {
    const word=document.createElement('span');
    word.className='live-word';
    word.style.animationDelay=(i-first)*gap+'ms';
    word.textContent=text.slice(words[i].from,words[i+1]?.from);
    word.onanimationend=word.onanimationcancel=settleWord;
    body.append(word);
  }
}

function preview(audio) {
  const windows=[];
  let pauses=[];
  const pane=$('livePane'), text=$('liveText'), follow=$('liveFollow');
  const status=$('liveStatus'), count=$('liveSpeakerCount');
  const motion=matchMedia('(prefers-reduced-motion: no-preference) and (forced-colors: none)');
  let frame, draft=[], turns=[], speakerCount=0, dirty=true, failed=false;
  let lastDraft, observed=0, release;
  let stableRows=0, stableWords=0, lastSpeaker, visibleWords=0;
  function end() {
    pane.scrollTop=pane.scrollHeight;
    follow.hidden=true;
  }
  function readingPosition() {
    const top=pane.getBoundingClientRect().top;
    let lo=0,hi=text.childElementCount;
    while (lo<hi) {
      const mid=(lo+hi)>>>1;
      if (text.children[mid].getBoundingClientRect().bottom<=top) lo=mid+1;
      else hi=mid;
    }
    const row=text.children[lo];
    if (row) return {start:row.start,top:row.getBoundingClientRect().top};
  }
  pane.onscroll=()=>{ follow.hidden=pane.scrollHeight-pane.clientHeight-pane.scrollTop<32; };
  const resize=new ResizeObserver(()=>{ if (follow.hidden) end(); });
  resize.observe(pane);
  follow.onclick=()=>{
    pane.focus({preventScroll:true});
    end();
  };
  $('liveTranscript').hidden=false;
  status.hidden=count.hidden=follow.hidden=true;
  const label=parts=>turns.length ? labelSpeakers(parts,turns) : parts;
  function draw() {
    frame=0;
    if (audio.wave) return;
    const following=follow.hidden;
    let index=dirty ? 0 : stableRows;
    let previous=dirty ? undefined : lastSpeaker;
    let offset=dirty ? 0 : stableWords;
    let reveal=Infinity;
    const anchor=!following && readingPosition();
    if (dirty) {
      const title=speakerCount>1 ? strings.detected(speakerCount) : '';
      if (count.textContent!==title) count.textContent=title;
      count.hidden=!title;
      for (const part of label(windows)) add(part,false);
      stableRows=index;
      stableWords=offset;
      lastSpeaker=previous;
      dirty=false;
    }
    // Token timestamps shift as more audio arrives. Count displayed words
    // across all rows so a timing fix or a new speaker cannot replay a line.
    const tail=label(draft);
    if (motion.matches && following && !document.hidden) {
      const total=tail.reduce((n,part)=>n+part.words.length,stableWords);
      // When another mic block has already arrived, show the accumulated
      // words together. Only the newest word needs a span and a fade.
      const behind=audio.length>=Math.round(observed*waveRate)+micBlock;
      reveal=Math.max(visibleWords,total-(behind?1:5));
    }
    for (const part of tail) add(part,true);
    while (text.childElementCount>index) text.lastChild.remove();
    visibleWords=offset;
    if (!failed) status.hidden=index>0;
    if (following) end();
    else if (anchor) {
      const row=text.children[cueIndex(text.children,anchor.start)];
      if (row) pane.scrollTop+=row.getBoundingClientRect().top-anchor.top;
    }

    function add(part,partial) {
      if (!part.text) return;
      const speaker=part.speaker!==previous ? part.speaker : undefined;
      previous=part.speaker;
      // Key by audio position. A new turn never replaces every later row.
      let row=text.children[index];
      while (row && row.start<part.start) {
        row.remove();
        row=text.children[index];
      }
      if (!row || row.start!==part.start) {
        const next=row;
        row=document.createElement('p');
        row.start=part.start;
        const meta=document.createElement('span'), time=document.createElement('time');
        meta.lang=ui;
        time.dateTime='PT'+part.start+'S';
        time.textContent=clock(part.start);
        meta.append(time);
        const body=document.createElement('bdi');
        body.lang=text.lang;
        row.append(meta,body);
        text.insertBefore(row,next ?? null);
      }
      index++;
      if (row.voice!==speaker) {
        row.voice=speaker;
        const meta=row.firstChild;
        meta.querySelector('strong')?.remove();
        if (speaker) {
          const name=document.createElement('strong');
          name.textContent=strings.speaker(speaker);
          name.dataset.speaker=speaker;
          name.style.setProperty('--voice',speaker-1);
          meta.append(name);
        }
      }
      if (row.content!==part.text) {
        write(row.lastChild,part,reveal-offset);
        row.content=part.text;
      }
      offset+=part.words.length;
      row.classList.toggle('draft',partial);
    }
  }
  function schedule() {
    frame ||= requestAnimationFrame(draw);
  }
  function draftSize() {
    return draft.reduce((n,row)=>n+row.words.length,0);
  }
  function update(part) {
    const shown=draftSize();
    const next=part?.words[shown];
    // Both revisions must agree on a substantial gap (20 acoustic frames)
    // before starting a paragraph.
    if (shown && next) {
      const end=Math.max(draft.at(-1).words.at(-1).end,part.words[shown-1].end);
      if (next.start-end>=.8) pauses.push((end+next.start)/2);
    }
    draft=part ? phrases(part,pauses) : [];
    schedule();
  }
  function resetDraft() {
    clearTimeout(release);
    lastDraft=undefined;
    observed=0;
  }
  function message(value) {
    if (status.textContent!==value) status.textContent=value;
    status.hidden=!failed && text.childElementCount>0;
  }
  message(strings.loading);
  return {
    get turns() { return turns; },
    get visible() { return !failed && text.childElementCount>0; },
    showPending() {
      // The player opens at 00:00. Start there even if the recorder was
      // following the last line, so the final document doesn't jump back.
      const waiting=$('waiting');
      waiting.replaceChildren(...text.children);
      waiting.scrollTop=0;
    },
    partial(parts) {
      clearTimeout(release);
      const raw=joinDraft(parts);
      const part=openPhrase(raw);
      const prior=lastDraft;
      lastDraft=part;
      const end=parts.at(-1)?.end ?? observed;
      const interval=end-observed;
      observed=end;
      // At lower update rates the model already has substantial new
      // context. Only judge rapid, changing hypotheses against each other.
      let next=part;
      if (!part && prior) next=null;
      else if (interval<=.32 && part?.words.at(-1)?.margin!=null && part.text!==prior?.text) {
        const shown=draftSize();
        const count=supportedWords(part,prior,shown);
        if (count<=shown) next=null;
        else if (count<part.words.length) next=phrase(part,0,count);
      }
      if (next!==null) update(next);
      // Silence may not yield another preview. Resolve the latest observation
      // (including punctuation or an empty revision) without a word queue.
      if (next!==raw) release=setTimeout(()=>update(raw),300);
    },
    progress(data) {
      if (data.type==='download') message(strings.downloadSpeech+' · '+strings.percent(data.loaded/data.total));
      if (data.type==='loading') message(strings.loading);
      if (data.type==='ready') message(strings.listening);
      if (data.type==='segment') {
        resetDraft();
        windows.push(...phrases(data,pauses));
        pauses=pauses.filter(pause=>pause>=data.end);
        // A confirmed cut can fall inside the last draft. Leave the remaining
        // words in place until ASR supplies the next partial.
        draft=draft.flatMap(part=>{
          if (part.start>=data.end) return [part];
          if (part.end<=data.end) return [];
          const at=part.words.findIndex(w=>w.start>=data.end);
          return at<0 ? [] : [{...phrase(part,at),start:data.end}];
        });
        // Announce a confirmed phrase once, never every revision.
        if (data.text) $('livePhrase').textContent=data.text;
        dirty=true;
        schedule();
      }
    },
    voices(data) {
      // Interim clusters can collapse as an observation grows. The final
      // report, including a genuine monologue, always supersedes the preview.
      if (data.speakerCount<2 || !data.turns.length) return;
      speakerCount=data.speakerCount;
      turns=data.turns;
      dirty=true;
      schedule();
    },
    fail(retry) {
      resetDraft();
      failed=true;
      message(retry ? strings.liveRetry : strings.liveUnavailable);
    },
    close() {
      resetDraft();
      cancelAnimationFrame(frame);
      resize.disconnect();
      pane.onscroll=follow.onclick=null;
      $('liveTranscript').hidden=true;
      text.replaceChildren();
      status.textContent=count.textContent=$('livePhrase').textContent='';
    }
  };
}

export function liveTranscript(asr,audio,options,networkError) {
  const windows=[];
  const view=preview(audio);
  let target, phase, recognized, voices, retry=false, settled=false, pending=false;
  function publish() {
    if (!pending) return;
    pending=false;
    for (const part of windows) target.onProgress(part);
  }
  function forward(data) {
    if (data.type==='segment') {
      target.onWaveform(data);
      if (pending) {
        windows.push(data);
        return;
      }
    }
    if (data.type==='transcribed') publish();
    target.onProgress(data);
    if (data.type==='transcribed' && !settled && view.turns.length) target.onLiveTurns(view.turns);
  }
  const start=()=>asr.transcribe(audio,{
    ...options,diarization:true,
    onPartial(parts) {
      if (!target && !audio.wave && !options.signal.aborted) view.partial(parts);
    },
    onProgress(data) {
      if (options.signal.aborted) return;
      if (target) return forward(data);
      if (data.type==='segment') windows.push(data);
      else if (data.type==='transcribed') recognized=data;
      else phase=data;
      if (!audio.wave) view.progress(data);
    },
    onSpeakerProgress(data) {
      if (options.signal.aborted) return;
      if (data.type==='partial') {
        if (!target && !audio.wave) view.voices(data);
      } else if (target) target.onSpeakerProgress(data);
      else voices=data;
    }
  });
  // A network or model failure must never stop the microphone. Surface
  // the error now and again with the downloadable WAV when the take ends.
  const result=start();
  const ready=result.then(()=>{settled=true;},error=>{
    settled=true;
    if (target || options.signal.aborted) return;
    retry=!windows.length && phase?.type!=='ready' && networkError(error);
    view.fail(retry);
  });
  options.signal.addEventListener('abort',view.close,{once:true});
  // The device has already closed. Keep the last live frame through the
  // final worker replies, with no minimum wait. A slow device or download
  // must leave the WAV and the ordinary progress controls accessible.
  async function settle() {
    if (settled || !view.visible || options.signal.aborted) return;
    const {promise,resolve}=Promise.withResolvers();
    const timer=setTimeout(resolve,200);
    options.signal.addEventListener('abort',resolve,{once:true});
    try { await Promise.race([ready,promise]); }
    finally {
      clearTimeout(timer);
      options.signal.removeEventListener('abort',resolve);
    }
  }
  function finish(file,callbacks) {
    target=callbacks;
    options.signal.removeEventListener('abort',view.close);
    pending=!settled && !recognized && view.visible;
    if (pending) view.showPending();
    view.close();
    target.onAudio(file);
    // A first-use download may fail long before Stop. Retry a failed load
    // once on the same source. Never re-run a partially recognized take.
    if (retry) return start();
    if (voices) target.onSpeakerProgress(voices);
    if (phase) forward(phase);
    for (const part of windows) {
      target.onWaveform(part);
      if (!pending) target.onProgress(part);
    }
    if (recognized) forward(recognized);
    // A cancelled or failed final pass still owns its confirmed prefix.
    return pending ? result.finally(publish) : result;
  }
  return {settle,finish};
}

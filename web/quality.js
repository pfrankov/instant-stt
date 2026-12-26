import { strings } from './i18n.js';
import { locale } from './languages.js';
import { clock } from './export.js';
import { personalDictionary } from './personal.js';
import { applyDictionary, applySuggestions, correctWords, keepCorrections, spellingKey } from './dictionary.js';
import { suggestWords } from './suggestions.js';
import { localChoices, MAX_CHOICES } from './choices.js';
import { needsReview, nextReview, visitSpeaker } from './reader.js';

const $ = id => document.getElementById(id);
const language = () => $('language').value;
const languageName = () => $('language').selectedOptions[0].text;
const dictionary = $('dictionaryDialog');
const wordDialog = $('wordDialog');
const improve = $('improve');
const player = $('player');
const value = $('wordValue');
const terms = $('dictionaryTerms');
const store = () => personalDictionary(window.localStorage);
const errorMessage = e => {
  if (e instanceof RangeError) return strings.dictionaryLarge;
  if (/Conflicting/.test(e.message)) return strings.dictionaryConflict;
  if (/Invalid dictionary|Invalid correction/.test(e.message)) return strings.dictionaryInvalid;
  return strings.dictionaryStorage;
};
function report(id,error) {
  const area=$(id);
  area.hidden=!error;
  area.textContent=error ? errorMessage(error) : '';
}

// Word offsets become relative to each speaker turn. Keep an independent
// link to the original ASR window for editing and re-labelling.
export function identifyWindow(part,index) {
  part.windowIndex=index;
  for (let i=0;i<part.words.length;i++) part.words[i].ordinal=i;
  return part;
}

function setupDictionary() {
  let draft, initial, code, history, initialHistory;
  const count=$('dictionaryCount');
  const entries=$('learnedList');
  const observed=$('observedWords');
  const filter=$('observedFilter'), batch=36;
  let limit;
  filter.placeholder=strings.filterWords;
  const rememberHistory=$('rememberHistory');
  terms.placeholder=strings.dictionaryExample;
  const refresh=()=>{
    let size=0;
    try {
      const db=store(),code=language();
      const {dictionary,vocabulary}=db.get(code), observed=db.history(code);
      const lang=locale(code);
      const labels=new Set(dictionary.map(s=>spellingKey(s.split('|',1)[0].trim(),lang)));
      for (const entry of vocabulary) labels.add(spellingKey(entry.text,lang));
      if (observed.enabled) for (const word of observed.words) labels.add(spellingKey(word,lang));
      size=labels.size;
    } catch { /* An unavailable store is explained when the editor opens. */ }
    count.textContent=size;
    count.hidden=!size;
    $('openDictionary').title=strings.personalDictionary+(size?' · '+size:'');
  };
  function removeButton(label,action) {
    const button=document.createElement('button');
    button.type='button';
    button.title=label;
    button.setAttribute('aria-label',label);
    button.append(dictionary.querySelector('[data-dismiss] svg').cloneNode(true));
    button.onclick=action;
    return button;
  }
  function renderHistory() {
    observed.replaceChildren();
    const words=history.words;
    $('observed').hidden=!words.length;
    $('observedTitle').textContent=strings.observed(languageName(),words.length);
    if (!$('observed').open || !words.length) return;
    const lang=locale(code);
    const query=spellingKey(filter.value.trim(),lang);
    filter.hidden=words.length<=batch && !query;
    const matches=words.filter(word=>!query || spellingKey(word,lang).includes(query));
    $('moreWords').hidden=matches.length<=limit;
    if (!matches.length) observed.textContent=strings.noWords;
    for (const [i,word] of matches.slice(0,limit).entries()) {
      const button=removeButton(strings.forgetWord(word),()=>{
        words.splice(words.indexOf(word),1);
        renderHistory();
        (observed.children[Math.min(i,observed.children.length-1)]??(words.length?filter:rememberHistory)).focus();
      });
      const label=document.createElement('bdi');
      label.textContent=word;
      button.prepend(label);
      observed.append(button);
    }
  }
  filter.oninput=()=>{
    limit=batch;
    renderHistory();
    $('observed').scrollIntoView({block:'nearest'});
  };
  filter.onkeydown=event=>{
    if (event.key==='Enter') event.preventDefault();
  };
  $('moreWords').onclick=()=>{limit+=batch;renderHistory()};
  $('forgetHistory').onclick=()=>{
    history.words=[];
    renderHistory();
    rememberHistory.focus();
  };
  $('observed').ontoggle=event=>{
    if (!dictionary.open || !event.target.open) return;
    renderHistory();
    event.target.scrollIntoView({block:'nearest'});
  };
  function render() {
    entries.replaceChildren();
    $('learned').hidden=!draft.length;
    $('learnedTitle').textContent=strings.learned(languageName());
    for (const [i,{text}] of draft.entries()) {
      const li=document.createElement('li');
      const spelling=document.createElement('bdi');
      spelling.textContent=text;
      const remove=removeButton(strings.forgetWord(text),()=>{
        draft.splice(i,1);
        render();
        (entries.children[Math.min(i,draft.length-1)]?.querySelector('button')??terms).focus();
      });
      li.append(spelling,remove);
      entries.append(li);
    }
  }
  $('openDictionary').onclick=()=>{
    code=language();
    report('dictionaryError');
    $('saveDictionary').disabled=false;
    try {
      const db=store(), saved=db.get(code);
      initial=JSON.stringify(saved);
      draft=saved.vocabulary;
      terms.value=saved.dictionary.join('\n');
      history=db.history(code);
      initialHistory=JSON.stringify(history);
      rememberHistory.checked=history.enabled;
      $('observed').open=false;
      filter.value='';
      limit=batch;
      $('history').hidden=false;
      renderHistory();
    } catch (e) {
      draft=[];terms.value='';
      $('saveDictionary').disabled=true;
      $('history').hidden=true;
      report('dictionaryError',e);
    }
    render();
    dictionary.showModal();
    $('dictionaryFields').scrollTop=0;
    terms.setSelectionRange(0,0);
    terms.scrollTop=0;
  };
  $('dictionaryForm').onsubmit=e=>{
    e.preventDefault();
    try {
      const db=store();
      history.enabled=rememberHistory.checked;
      const historyChanged=JSON.stringify(history)!==initialHistory;
      if (JSON.stringify(db.get(code))!==initial || (historyChanged && JSON.stringify(db.history(code))!==initialHistory)) {
        $('dictionaryError').textContent=strings.dictionaryChanged;
        $('dictionaryError').hidden=false;
        return;
      }
      const list=[...new Set(terms.value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean))];
      const revised=JSON.stringify({dictionary:list,vocabulary:draft});
      if (revised!==initial) {
        db.save(code,list,draft);
        initial=revised;
        refresh();
      }
      if (historyChanged) {
        db.setHistory(code,history);
        refresh();
      }
      dictionary.close();
    } catch (error) { report('dictionaryError',error); }
  };
  dictionary.addEventListener('close',()=>{
    if (dictionary.open) return;
    terms.value='';
    entries.replaceChildren();
    observed.replaceChildren();
    filter.value='';
    draft=initial=history=initialHistory=null;
  });
  addEventListener('storage',refresh);
  $('language').addEventListener('change',refresh);
  refresh();
  return refresh;
}

export function initQuality({replace,refine,alternatives,score}) {
  const refresh=setupDictionary();
  let recording, original, target, splitting, locked=false, preview;
  const listen=$('listenWord'), compare=listen.cloneNode(true);
  compare.id='listenSource';
  let after=0;
  for (const b of document.querySelectorAll('.editor [data-dismiss]')) b.onclick=()=>b.closest('dialog').close();
  function options(demo=false) {
    // A sample starts like an upload in a fresh profile. The worker learns
    // its own vocabulary in recording order on both passes.
    if (demo) return {wordScores:true};
    let plan;
    try { plan=store().get(language()); }
    catch { plan={}; }
    return {...plan,wordScores:true};
  }
  function observations(demo) {
    if (demo) return;
    try { return store().history(language()); }
    catch { /* In-file matches also work with site storage blocked. */ }
  }
  function completeWords(parts,file,demo) {
    const code=language();
    const history=observations(demo);
    const {suggestions,learned,strong,checks,mentions}=suggestWords(parts,{
      ...options(demo),language:code,knownWords:history?.enabled?history.words:[],
      strong:history?.enabled?history.strong:[]
    });
    if (file && history?.enabled && learned.length) {
      try {
        store().observe(code,learned,strong,file.size);
        refresh();
      }
      catch { /* A quota error must never interrupt playback or export. */ }
    }
    if (suggestions.size || checks.size) parts=parts.map((part,i)=>{
      const next=applySuggestions(part,suggestions,checks);
      return next===part?part:identifyWindow(next,i);
    });
    return {parts,mentions};
  }
  function render() {
    $('quality').hidden=!recording;
    if (!recording) return;
    if (locked) {
      $('reviewHint').textContent=strings.previousTranscript;
      return;
    }
    improve.hidden=!recording.file;
    if (recording.file) score.update(recording.parts,original?.parts);
    let n=0,automatic=0;
    for(const part of recording.parts) for(const word of part.words) {
      if (needsReview(word)) n++;
      if (word.replacement?.automatic) automatic++;
    }
    $('reviewWords').hidden=!n;
    $('reviewCount').textContent=n;
    $('reviewHint').textContent=automatic?strings.automaticCount(automatic):n?strings.reviewHint:strings.editHint;
    improve.dataset.mode=original?'undo':'improve';
    improve.querySelector('span').textContent=original?strings.undoImprovement:strings.improve;
    improve.setAttribute('aria-label',original?strings.undoImprovement:strings.improve);
    improve.title=original?strings.undoImprovement:strings.improveHint;
  }
  function showListening(button,playing) {
    button.toggleAttribute('data-playing',playing);
    button.title=playing?strings.pause:button===compare?strings.compareWord:strings.listen;
    button.setAttribute('aria-label',button.title+' · '+button.querySelector('span').textContent);
  }
  function stopListening() {
    if (!preview) return;
    player.pause();
    showListening(preview.button,false);
    preview=null;
  }
  player.addEventListener('timeupdate',()=>{
    if (preview && player.currentTime>=preview.end) stopListening();
  });
  player.addEventListener('ended',stopListening);
  function preparePreview(button,{start,end}) {
    button.querySelector('span').textContent=clock(start);
    button.disabled=$('play').disabled;
    showListening(button,false);
    button.onclick=()=>{
      const same=preview?.button===button;
      stopListening();
      if (same) return;
      preview={button,end:end+.75};
      visitSpeaker(Math.max(0,start-.7));
      showListening(button,true);
      if (player.paused) $('play').click();
    };
  }
  const choices=$('wordChoices'), origin=$('wordSource');
  const heard=new WeakMap();
  const sourceLabel=source=>({
    dictionary:strings.fromDictionary,recording:strings.fromRecording,
    history:strings.fromHistory,variant:strings.variant,audio:strings.fromAudio
  })[source];
  function selected() {
    if (!target) return;
    let active;
    for (const [button,choice] of target.choices) {
      const same=choice.text===value.value;
      button.setAttribute('aria-pressed',String(same));
      if (same) active=choice;
    }
    const selectedSource=active??(target.automatic && value.value===target.text?'automatic':undefined);
    if (target.selection===selectedSource) return;
    target.selection=selectedSource;
    if (preview?.button===compare) stopListening();
    origin.textContent=active ? sourceLabel(active.source) : selectedSource==='automatic' ? strings.automaticWord : '';
    if (active && Number.isFinite(active.start) && Number.isFinite(active.end)) {
      preparePreview(compare,active);
      origin.append(compare);
    }
    origin.hidden=!origin.textContent;
  }
  value.oninput=selected;
  value.onkeydown=event=>{
    if (event.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    const entry=event.key==='ArrowUp'?choices.lastElementChild:event.key==='ArrowDown'?choices.firstElementChild:null;
    if (entry) {
      event.preventDefault();
      entry.focus();
    }
  };
  choices.onkeydown=event=>{
    const button=event.target.closest('button');
    if (!button || event.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    const move={ArrowLeft:button.previousElementSibling??choices.lastElementChild,
      ArrowRight:button.nextElementSibling??choices.firstElementChild,ArrowDown:value,
      Home:choices.firstElementChild,End:choices.lastElementChild}[event.key];
    if (move) {
      event.preventDefault();
      move.focus();
    }
  };
  function addChoice(choice) {
    const lang=value.lang;
    const key=spellingKey(choice.text,lang);
    if (target.keys.has(key) || target.choices.size>=MAX_CHOICES) return;
    target.keys.add(key);
    const button=document.createElement('button');
    button.type='button';
    button.title=sourceLabel(choice.source);
    button.setAttribute('aria-controls','wordValue');
    const label=document.createElement('bdi');
    label.textContent=choice.text;
    label.lang=lang;
    button.append(label);
    button.onclick=()=>{
      value.value=choice.text;
      selected();
    };
    choices.append(button);
    target.choices.set(button,choice);
  }
  function waiting(busy) {
    choices.setAttribute('aria-busy',String(busy));
    $('choiceStatus').textContent=busy?strings.checkingAudio:'';
    $('wordOptions').hidden=!busy && !choices.childElementCount;
  }
  async function offerChoices(request) {
    const {part,index,count}=request;
    const history=observations(recording.demo);
    const list=localChoices(part,index,count,{
      ...options(recording.demo),language:language(),knownWords:history?.enabled?history.words:[],
      mentions:recording.mentions,parts:recording.parts
    });
    for (const choice of list) addChoice(choice);
    selected();
    const cue=part.words[index];
    const cached=heard.get(cue);
    const read=recording.audio && request.choices.size<MAX_CHOICES;
    waiting(Boolean(read && !cached));
    if (!read) return;
    try {
      const texts=cached??await alternatives(recording.audio,part,index,{count,
        signal:AbortSignal.any([request.controller.signal,AbortSignal.timeout(8000)])});
      if (target!==request || request.controller.signal.aborted) return;
      heard.set(cue,texts);
      for (const text of texts) addChoice({text,source:'audio'});
      // Never replace typing, focus or a selection when sound results arrive.
      selected();
    } catch {
      // The user can always type or pick a local spelling, including if
      // this media format cannot seek to the selected time.
    } finally {
      if (target===request) waiting(false);
    }
  }
  function clearChoices() {
    target?.controller.abort();
    target=null;
    choices.replaceChildren();
    waiting(false);
    origin.textContent='';
  }
  function edit(item,word) {
    if (locked || !recording || wordDialog.open) return false;
    const part=recording.parts[item.windowIndex];
    if (!part?.words[word.ordinal]) return false;
    let first=item.words.indexOf(word);
    // Editing a learned expansion should update its original rule, not
    // create a second rule that would require a cascading substitution.
    const applied=word.replacement;
    const suggest=word.suggestion;
    let count=1, source;
    if (applied && first>=applied.offset && first-applied.offset+applied.count<=item.words.length) {
      first-=applied.offset;
      count=applied.count;
      source=applied.from;
      word=item.words[first];
    } else if (suggest && first+suggest.count<=item.words.length) count=suggest.count;
    const last=item.words[first+count-1];
    const text=item.text.slice(word.from,last.to);
    clearChoices();
    target={part,index:word.ordinal,count,source:source??text,text,start:word.start,end:last.end,
      choices:new Map(),keys:new Set(),selection:null,automatic:applied?.automatic,
      controller:new AbortController()};
    value.value=suggest && count===suggest.count?suggest.text:text;
    value.lang=locale(language());
    if (applied?.automatic) target.keys.add(spellingKey(target.source,value.lang));
    void offerChoices(target);
    $('acceptWord').hidden=Boolean(applied?.automatic);
    report('wordError');
    const mark=document.createElement('mark');
    mark.textContent=text;
    const context=$('wordContext');
    context.lang=locale(language());
    const around=(at,offset)=>item.words[Math.max(0,Math.min(item.words.length-1,at+offset))];
    const edge=text=>{
      const span=document.createElement('span');
      span.textContent=text;
      return span;
    };
    const tail=first+count-1;
    context.replaceChildren(
      edge(item.text.slice(around(first,-4).from,around(first,-2).from)),
      item.text.slice(around(first,-2).from,word.from),mark,
      item.text.slice(last.to,around(tail,2).to),
      edge(item.text.slice(around(tail,2).to,around(tail,4).to)));
    preparePreview(listen,target);
    player.pause();
    const touch=matchMedia('(pointer:coarse)').matches;
    value.autofocus=!touch;
    $('learnHint').textContent=recording.demo?strings.demoEditHint:strings.learnHint;
    wordDialog.showModal();
    $('wordFields').scrollTop=0;
    if (!touch) value.select();
    return true;
  }
  wordDialog.addEventListener('close',()=>{
    if (wordDialog.open) return;
    stopListening();
    value.value='';
    clearChoices();
    $('wordContext').replaceChildren();
  });
  function commit(keep) {
    if (!recording || !target || locked) return;
    const {part,index,count,source,end}=target;
    const correction=value.value.trim().normalize('NFC');
    try {
      let revised, plan;
      if (keep) {
        const words=part.words.slice();
        const confirmed=words.slice(index,index+count).map(w=>part.text.slice(w.from,w.to).toLowerCase());
        for (let i=index;i<index+count;i++) {
          words[i]={...words[i],reviewed:true,corrected:words[i].corrected ?? confirmed};
          delete words[i].suggestion;
        }
        revised={...part,words};
      } else {
        revised=correctWords(part,index,count,correction,splitting,source);
        if (!recording.demo) {
          try {
            plan=store().learn(language(),source,correction);
            refresh();
          } catch (error) {
            $('notice').textContent=strings.unsavedWord+errorMessage(error);
            $('notice').hidden=false;
          }
        }
      }
      after=end;
      const parts=recording.parts.slice();
      parts[part.windowIndex]=identifyWindow(revised,part.windowIndex);
      if (original) {
        const i=part.windowIndex;
        const synced=keepCorrections(revised,original.parts[i],splitting,revised.words[index].corrected);
        original.parts[i]=identifyWindow(synced,i);
      }
      recording={...recording,parts};
      if (plan) {
        for (const doc of [recording,original]) {
          if (!doc) continue;
          doc.parts=doc.parts.map((p,i)=>{
            const next=applyDictionary(p,plan,splitting,correction);
            return next===p?p:identifyWindow(next,i);
          });
        }
      }
      wordDialog.close();
      replace(recording);
      render();
    } catch(e) { report('wordError',e); }
  }
  $('acceptWord').onclick=()=>commit(true);
  $('wordForm').onsubmit=e=>{e.preventDefault();commit(false)};
  $('reviewWords').onclick=()=>nextReview(after);
  function switchTo(next) {
    const parts=next.parts.map(identifyWindow);
    if (!parts.some(p=>p.text)) throw Error('No improved speech');
    recording={...next,audio:recording.audio,demo:recording.demo,...completeWords(parts,null,recording.demo)};
    after=0;
    replace(recording);
  }
  improve.onclick=()=>{
    if (!recording?.file || locked) return;
    if (original) {
      recording=original;
      original=null;
      after=0;
      replace(recording);
      render();
    } else refine(recording);
  };
  function ready(file,parts,stats,audio=file,demo=false,input) {
    locked=true;
    splitting=new Intl.Segmenter(locale(language()),{granularity:'word'});
    recording={file,audio,stats,demo,input,...completeWords(parts,file,demo)};
    if (recording.parts!==parts) replace({parts:recording.parts});
    original=null;
    after=0;
  }
  function reset() {
    score.reset();
    if (wordDialog.open) wordDialog.close();
    if (dictionary.open) dictionary.close();
    stopListening();
    clearChoices();
    recording=original=splitting=null;
    after=0;
    locked=false;
    render();
  }
  return {
    edit,options,ready,reset,
    suspend() { locked=true;render(); },
    resume() { locked=false;render(); },
    improved({segments,duration,computeMs,backend,fallback,cpuWorkers}) {
      const previous=recording;
      switchTo({file:recording.file,parts:segments,stats:{duration,computeMs,backend,fallback,cpuWorkers,improved:true}});
      original=previous;
    }
  };
}

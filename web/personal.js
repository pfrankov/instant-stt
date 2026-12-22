import { dictionaryPlan, MAX_FORMS, spellingKey, validSpelling } from './dictionary.js';
import { locale } from './languages.js';
import { isLabel, MAX_SAVED_WORDS } from './suggestions.js';

// Shared terms are explicit. Corrections add preferred spellings only to
// the recording language, even when several languages share a checkpoint.
const key='instant-stt.dictionary';

function learnSpelling(entries,lang,from,text) {
  const source=spellingKey(from,lang), target=spellingKey(text,lang);
  const next=[];
  let merged=[];
  for (const entry of entries) {
    const forms=entry.forms.filter(s=>spellingKey(s,lang)!==source);
    if (spellingKey(entry.text,lang)===target) merged=forms;
    else if (forms.length || !entry.forms.length) next.push({text:entry.text,forms});
  }
  // A long, unbroken ASR artifact can exceed the dictionary limit. Its
  // corrected spelling is still useful on its own.
  if (validSpelling(from)) merged.push(from);
  next.push({text,forms:merged});
  return next;
}

export function personalDictionary(storage) {
  function read() {
    const raw=storage.getItem(key);
    if (raw===null) return {dictionary:[],vocabulary:{}};
    const entry=JSON.parse(raw);
    if (!Array.isArray(entry?.dictionary)) throw Error('Invalid saved dictionary');
    if (entry.learned && !entry.vocabulary) {
      // Convert the entire browser profile together. Preserve each language
      // and group alternative hearings under one preferred spelling.
      const vocabulary={};
      for (const [code,rules] of Object.entries(entry.learned)) {
        const lang=locale(code);
        vocabulary[code]=rules.reduce((list,{from,to})=>learnSpelling(list,lang,from,to),[]);
      }
      delete entry.learned;
      entry.vocabulary=vocabulary;
      storage.setItem(key,JSON.stringify(entry));
    }
    if (!entry.vocabulary || typeof entry.vocabulary!=='object' || Array.isArray(entry.vocabulary))
      throw Error('Invalid saved dictionary');
    return entry;
  }
  function get(language) {
    const {dictionary,vocabulary}=read();
    return {dictionary,vocabulary:vocabulary[language]??[]};
  }
  function save(language,dictionary,entries) {
    const {dictionary:shared,vocabulary}=read();
    if (entries.reduce((n,e)=>n+e.forms.length,0)>MAX_FORMS) throw RangeError('Dictionary too large');
    if (entries.length) vocabulary[language]=entries;
    else delete vocabulary[language];
    const active=dictionaryPlan(language,dictionary,[],entries);
    // Only a change to shared terms can affect another language. Check all
    // stored vocabularies and casing conventions on that path.
    if (shared.length!==dictionary.length || shared.some((s,i)=>s!==dictionary[i])) {
      for (const code of new Set(['en','tr','lt',...Object.keys(vocabulary)])) {
        if (code!==language) dictionaryPlan(code,dictionary,[],vocabulary[code]);
      }
    }
    if (!dictionary.length && !Object.keys(vocabulary).length) storage.removeItem(key);
    else storage.setItem(key,JSON.stringify({dictionary,vocabulary}));
    return active;
  }
  function learn(language,from,to) {
    const {dictionary,vocabulary}=get(language);
    const next=learnSpelling(vocabulary,locale(language),from,to);
    return save(language,dictionary,next);
  }
  // Separate keys keep a background vocabulary update from racing a
  // dictionary edit or rewriting information about any other language.
  const historyKey=language=>'instant-stt.observed.'+language;
  function unique(language,words) {
    const lang=locale(language), labels=new Map();
    for (const word of words) {
      if (!isLabel(word)) continue;
      const k=spellingKey(word,lang);
      if (!labels.has(k)) labels.set(k,word);
      if (labels.size===MAX_SAVED_WORDS) break;
    }
    return [...labels.values()];
  }
  function observations(language) {
    const raw=storage.getItem(historyKey(language));
    const entries=new Map();
    if (raw===null) return {enabled:true,entries};
    let saved;
    try { saved=JSON.parse(raw); }
    catch { return {enabled:true,entries}; }
    if (Array.isArray(saved?.entries)) {
      for (const pair of saved.entries.slice(0,MAX_SAVED_WORDS)) {
        if (!Array.isArray(pair) || !isLabel(pair[0]) || !Number.isInteger(pair[1])) continue;
        entries.set(pair[0],pair[1]);
      }
    }
    return {enabled:saved?.enabled!==false,entries};
  }
  function history(language) {
    const {enabled,entries}=observations(language);
    const words=[...entries.keys()];
    return {enabled,words,strong:words.filter(w=>entries.get(w)===-1)};
  }
  function write(language,enabled,entries) {
    const name=historyKey(language);
    if (enabled && !entries.length) return storage.removeItem(name);
    const json=JSON.stringify({enabled,entries});
    if (storage.getItem(name)!==json) storage.setItem(name,json);
  }
  function setHistory(language,{enabled,words}) {
    const {entries}=observations(language);
    write(language,enabled,unique(language,words).map(w=>[w,entries.get(w)??0]));
  }
  function observe(language,words,strong=[],bytes=0) {
    if (!words.length) return;
    const {enabled,entries}=observations(language);
    if (!enabled) return;
    // At most one bit per file-size bucket. Reopening the same audio never
    // adds a vote. Collisions can only delay promotion. After three distinct
    // buckets or strong in-file evidence, discard the bits and keep a flag.
    const bit=bytes?1<<(Math.imul(bytes,0x9e3779b1)>>>27):0;
    const heard=new Set(words), trusted=new Set(strong);
    // A single long recording must leave room for established spellings.
    // Keep at least half the space available for fresh evidence.
    const retained=[...entries.keys()].filter(w=>entries.get(w)===-1 && !heard.has(w))
      .slice(0,MAX_SAVED_WORDS/2);
    const split=MAX_SAVED_WORDS-retained.length;
    const order=[...words.slice(0,split),...retained,...words.slice(split),...entries.keys()];
    const next=unique(language,order).map(w=>{
      const mask=(entries.get(w)??0) | (heard.has(w)?bit:0);
      const rest=mask & (mask-1);
      return [w,(rest & (rest-1)) || trusted.has(w) ? -1 : mask];
    });
    write(language,true,next);
  }
  return {get,save,learn,history,setHistory,observe};
}

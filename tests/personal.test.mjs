import {test} from 'node:test';
import assert from 'node:assert/strict';
import {personalDictionary} from '../web/personal.js';
import {applyDictionary,dictionaryPlan} from '../web/dictionary.js';
import {wordTimes} from '../web/timing.js';
import {MAX_SAVED_WORDS} from '../web/suggestions.js';

function terms(db,language) {
  const {dictionary,vocabulary}=db.get(language);
  return dictionaryPlan(language,dictionary,[],vocabulary).terms.split('\n');
}

function storage() {
  const data=new Map();
  return {getItem:k=>data.get(k)??null, setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k),data};
}
test('a fresh session shares explicit terms and learns corrected spellings for the recording language',()=>{
  const db=storage();
  const d=personalDictionary(db);
  d.save('ru',['GitHub | гитхаб','C++ | си плюс плюс'],[]);
  d.learn('ru','новицкай','Новицкий');
  const next=personalDictionary(db);
  assert.deepEqual(next.get('en'),{dictionary:['GitHub | гитхаб','C++ | си плюс плюс'],vocabulary:[]});
  assert.deepEqual(next.get('ru').vocabulary,[{text:'Новицкий',forms:['новицкай']}]);
  assert.deepEqual(terms(next,'ru'),['GitHub','гитхаб','C++','си плюс плюс','Новицкий']);
  next.learn('ru','Новицкай','Новицкая');
  next.learn('ru','Новецкая','Новицкая');
  assert.equal(next.get('ru').vocabulary.length,1);
  assert.deepEqual(terms(next,'ru'),['GitHub','гитхаб','C++','си плюс плюс','Новицкая']);
  next.learn('en','Knuth','Donald Knuth');
  next.save('ru',[],[]);
  assert.deepEqual(d.get('ru'),{dictionary:[],vocabulary:[]});
  assert.equal(d.get('en').vocabulary[0].text,'Donald Knuth');
  d.save('en',[],[]);
  assert.equal(db.data.size,0);
});
test('old replacement lists become positive per-language terms without losing spellings or activating mistakes',()=>{
  const storageArea=storage();
  storageArea.setItem('instant-stt.dictionary',JSON.stringify({
    dictionary:['WebGPU'],learned:{ru:[{from:'Нёбо',to:'Небо'}],en:[{from:'Wether',to:'Weather'},{from:'Waether',to:'Weather'}]}
  }));
  const d=personalDictionary(storageArea);
  assert.deepEqual(terms(d,'ru'),['WebGPU']);
  assert.deepEqual(d.get('ru').vocabulary,[{text:'Небо',forms:['Нёбо']}]);
  assert.deepEqual(terms(d,'en'),['WebGPU','Weather']);
  assert.deepEqual(terms(d,'uk'),['WebGPU']);
  assert.deepEqual(d.get('en').vocabulary,[{text:'Weather',forms:['Wether','Waether']}]);
  assert.equal('learned' in JSON.parse(storageArea.getItem('instant-stt.dictionary')),false);
  d.save('ru',['WebGPU'],[]);
  assert.deepEqual(terms(personalDictionary(storageArea),'en'),['WebGPU','Weather']);
  assert.deepEqual(terms(d,'ru'),['WebGPU']);
});
test('rejected changes never replace the saved list',()=>{
  const db=storage(),d=personalDictionary(db);
  d.save('en',['Apple'],[]);
  assert.throws(()=>d.save('en',['foo | '],[]));
  db.setItem=()=>{throw Error('Quota')};
  assert.throws(()=>d.learn('en','foo','bar'));
  assert.deepEqual(d.get('en'),{dictionary:['Apple'],vocabulary:[]});
});
test('a valid correction survives an oversized source without storing that source',()=>{
  const db=storage(), words=personalDictionary(db);
  const source='я'.repeat(102);
  words.learn('ru',source,'Небо');
  words.learn('ru','Новецкая','Новицкая');
  assert.deepEqual(terms(words,'ru'),['Небо','Новицкая']);
  assert.deepEqual(words.get('ru').vocabulary[0].forms,[]);
  assert.ok(!db.getItem('instant-stt.dictionary').includes(source));
});
test('a live correction protects other saved names and leaves unrelated spellings alone',()=>{
  const db=personalDictionary(storage());
  db.learn('ru','Молина','Малина');
  db.learn('ru','Таня','Тоня');
  const text='Малина, Таня и Марына.';
  const s=new Intl.Segmenter('ru',{granularity:'word'});
  const words=wordTimes(text,Array(text.length).fill(8),s,0,3,Array(text.length).fill(1));
  db.learn('ru','Марына','Марина');
  const plan=db.learn('ru','Малина','Марина');
  assert.equal(applyDictionary({text,words},plan,s,'Марина').text,'Малина, Таня и Марина.');
  assert.equal(applyDictionary({text,words},plan,s).text,'Малина, Тоня и Марина.');
});
test('a shared dictionary cannot become conflicting when the recording language changes',()=>{
  const db=personalDictionary(storage());
  db.save('tr',['İstanbul'],[]);
  assert.throws(()=>db.save('tr',['I','i'],[]),/Conflicting/);
  assert.throws(()=>db.save('en',['İ','i'],[]),/Conflicting/);
  assert.deepEqual(db.get('en').dictionary,['İstanbul']);
});
test('automatic words are language-local, bounded and independent of manual entries',()=>{
  const db=storage(), personal=personalDictionary(db);
  personal.save('ru',['GitHub'],[{text:'Ада',forms:['ада']}]);
  const manual=db.getItem('instant-stt.dictionary');
  personal.observe('ru',['Азарова','Азарова','АЗАРОВА','foo@example.com','12345678','a whole sentence']);
  assert.deepEqual(personal.history('en'),{enabled:true,words:[],strong:[]});
  assert.deepEqual(personalDictionary(db).history('ru'),{enabled:true,words:['Азарова'],strong:[]});
  assert.equal(db.getItem('instant-stt.dictionary'),manual);
  personal.observe('en',['Petersburg']);
  const many=Array.from({length:MAX_SAVED_WORDS+20},(_,i)=>'Марина'+String.fromCharCode(1072+i%30,1072+Math.floor(i/30)));
  personal.observe('ru',many);
  assert.equal(personal.history('ru').words.length,MAX_SAVED_WORDS);
  personal.setHistory('ru',{enabled:false,words:[]});
  personal.observe('ru',['Азарова']);
  assert.deepEqual(personal.history('ru'),{enabled:false,words:[],strong:[]});
  assert.deepEqual(personal.history('en'),{enabled:true,words:['Petersburg'],strong:[]});
  assert.equal(db.getItem('instant-stt.dictionary'),manual);
  personal.setHistory('en',{enabled:true,words:[]});
  personal.setHistory('ru',{enabled:true,words:[]});
  assert.deepEqual([...db.data.keys()],['instant-stt.dictionary']);
});

test('repeat decoding cannot promote a spelling and forgotten terms leave no confidence data',()=>{
  const db=personalDictionary(storage());
  for (let i=0;i<5;i++) db.observe('en',['Petersburg']);
  assert.deepEqual(db.history('en').strong,[]);
  db.observe('en',['Petersburg','Hoffman'],['Petersburg','Other']);
  assert.deepEqual(db.history('en').strong,['Petersburg']);
  db.observe('en',['Hoffman']);
  assert.deepEqual(db.history('en').strong,['Petersburg']);
  db.setHistory('en',{...db.history('en'),words:['Hoffman']});
  assert.deepEqual(db.history('en'),{enabled:true,words:['Hoffman'],strong:[]});
  db.observe('en',['Petersburg']);
  assert.deepEqual(db.history('en').strong,[]);
});
test('names established across recordings survive a full list of weaker new observations',()=>{
  const db=personalDictionary(storage());
  db.observe('en',['Petersburg'],['Petersburg']);
  const novel=Array.from({length:MAX_SAVED_WORDS},(_,i)=>'Example'+String.fromCharCode(97+i%26,97+Math.floor(i/26)%26,97+Math.floor(i/676)));
  db.observe('en',novel);
  const saved=db.history('en');
  assert.equal(saved.words.length,MAX_SAVED_WORDS);
  assert.ok(saved.words.includes(novel[0]));
  assert.deepEqual(saved.strong,['Petersburg']);
});

test('separate recordings establish a word without saving their names, audio, time or full sizes',()=>{
  const db=storage(),personal=personalDictionary(db);
  const fromFile=size=>personal.observe('ru',['Калининград'],[],size);
  for(let i=0;i<6;i++) fromFile(11387233);
  assert.deepEqual(personal.history('ru').strong,[]);
  fromFile(9565772);
  assert.deepEqual(personalDictionary(db).history('ru').strong,[]);
  fromFile(17304485);
  assert.deepEqual(personal.history('ru').strong,['Калининград']);
  assert.doesNotMatch(db.getItem('instant-stt.observed.ru'),/11387233|9565772|17304485/);
  personal.setHistory('ru',{enabled:true,words:[]});
  fromFile(11387233);
  assert.deepEqual(personal.history('ru').strong,[]);
});

test('a damaged automatic list never locks the personal dictionary',()=>{
  const db=storage(),personal=personalDictionary(db);
  personal.learn('ru','Акме','ACME');
  db.setItem('instant-stt.observed.ru','{');
  assert.deepEqual(personal.history('ru').words,[]);
  assert.equal(personal.get('ru').vocabulary[0].text,'ACME');
  personal.observe('ru',['Михаил']);
  assert.deepEqual(personal.history('ru').words,['Михаил']);
});

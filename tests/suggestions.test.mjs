import {test} from 'node:test';
import assert from 'node:assert/strict';
import {suggestWords, isLabel, MAX_SAVED_WORDS} from '../web/suggestions.js';
import {wordTimes,wordUnits} from '../web/timing.js';
import {locale} from '../web/languages.js';
import {applySuggestions, correctWords, dictionaryPlan, applyDictionary} from '../web/dictionary.js';

function part(text,scores,language='ru',start=0) {
  const s=new Intl.Segmenter(locale(language),{granularity:'word'});
  const words=wordTimes(text,Array.from({length:text.length},(_,i)=>8+i),s,start,start+12);
  assert.equal(words.length,scores.length);
  for (const [i,word] of words.entries()) {
    const score=scores[i];
    if (Array.isArray(score)) {
      word.margin=score[0];
      word.weak=score.slice(1);
    } else word.margin=score;
  }
  return {text,words,start,end:start+12};
}

test('a clear name later in the file helps a weak earlier occurrence without changing text or cues',()=>{
  const first=part('Выступила Екатерина Назарова.',[9,6,[.25,0,2]]);
  const later=part('Спасибо, Екатерина Азарова.',[5,6,4.375],'ru',120);
  const parts=[first,later], snapshot=structuredClone(parts);
  const {suggestions,learned}=suggestWords(parts,{language:'ru'});
  assert.deepEqual(suggestions.get(first.words[2]),{text:'Азарова',source:'recording',start:later.words[2].start,end:later.words[2].end});
  assert.ok(learned.includes('Азарова'));
  assert.equal(suggestions.size,1);
  assert.deepEqual(parts,snapshot);
  assert.deepEqual(suggestWords([first],{language:'ru',knownWords:learned}).suggestions.get(first.words[2]),
    {text:'Азарова',source:'history'});
});
test('an automatically resolved occurrence does not hide a later unresolved one',()=>{
  const p=part('Putersburg. Putersburg. Putersburg.',[[.25,1,3],[.75,1,3],[.875,1,3]],'en');
  p.words[0].contested=2;
  const result=suggestWords([p],{language:'en',knownWords:['Petersburg'],strong:['Petersburg']});
  assert.ok(result.suggestions.get(p.words[0]).automatic);
  assert.equal(result.suggestions.get(p.words[1]).text,'Petersburg');
  assert.deepEqual([...result.checks],[p.words[1]]);
});
test('a real uncertain syllable in White Nights and a reliable occurrence of Petersburg',()=>{
  const sunset=part('Cold Putersburg sky.',[3,[.25,1,3],4],'en',2479);
  const earlier=part('in Petersburg.',[9,4.125],'en',2032);
  assert.equal(suggestWords([earlier,sunset],{language:'en'}).suggestions.get(sunset.words[1]).text,'Petersburg');
  sunset.words[1].weak=[6,9];
  assert.equal(suggestWords([earlier,sunset],{language:'en'}).suggestions.size,0);
});
test('manual terms, protected aliases, reviewed words and explicit substitutions win',()=>{
  const opts={language:'ru',knownWords:['Азарова']};
  const data=part('Екатерина Назарова.',[6,[.25,0,2]]);
  const hint=extra=>suggestWords([data],{...opts,...extra}).suggestions.get(data.words[1]);
  assert.equal(hint({}).source,'history');
  assert.equal(hint({dictionary:['Назарова']}),undefined);
  assert.equal(hint({dictionary:['Анна Назарова']}),undefined);
  assert.equal(hint({dictionary:['Кирилл | Назарова']}),undefined);
  assert.equal(hint({vocabulary:[{text:'Кузнецова',forms:['Назарова']}]}),undefined);
  assert.deepEqual(hint({dictionary:['Лазарова']}),{text:'Лазарова',source:'dictionary'});
  for (const flag of ['reviewed','replacement','suggestion','corrected']) {
    data.words[1][flag]=true;
    assert.equal(hint({}),undefined);
    delete data.words[1][flag];
  }
});
test('ambiguous spellings, high confidence, unmatched endings and ordinary words stay untouched',()=>{
  for (const [text,score,knownWords] of [
    ['Назарова',[.25,0,2],['Азарова','Лазарова']],
    ['Назарова',1.125,['Азарова']],
    ['стоимости',[.25,7,9],['стоимость']],
    ['Канады',[.25,5,6],['Канада']],
    ['начал',[0,3,5],['начала']],
    ['вместо',[0,5,6],['вместе']],
    ['сам',[.5,1,2],['сом']],
    ['Канаде',[0,5,6],['Канада']]
  ]) assert.equal(suggestWords([part(text,[score])],{language:'ru',knownWords}).suggestions.size,0,text);
  const strong=part('Для Назарова.',[4,7]);
  const weak=part('Для Назарова.',[4,[0,0,2]]);
  assert.equal(suggestWords([weak,strong],{language:'ru',knownWords:['Азарова']}).suggestions.size,0);
});
test('learning is bounded, avoids URLs, numbers, manual rules, and corrected or speculative text',()=>{
  const data=part('Сегодня здесь Марина говорит про WebGPU.',[8,7,6,4,6,5]);
  data.words[2].corrected=true;
  const extra=part('Обсудим Азарову и Иванову.',[8,8,8,8]);
  extra.words[3].suggestion={text:'Голос',count:1};
  const {learned}=suggestWords([data,extra],{language:'ru',dictionary:['Азарову']});
  assert.deepEqual(learned,['WebGPU']);
  assert.deepEqual(suggestWords([part('Contact Ada@Example.com via https://Service.example.',[6,7,8,9,6,7],'en')],
    {language:'en'}).learned,[]);
  const parts=Array.from({length:MAX_SAVED_WORDS+10},(_,i)=>part('Это Мария'+String.fromCharCode(1072+i%30,1072+Math.floor(i/30)),[6,6]));
  assert.equal(suggestWords(parts,{language:'ru'}).learned.length,MAX_SAVED_WORDS);
});
test('nocase scripts can learn a repeated spelling and accents are preserved',()=>{
  const items=[part('مرحباً بالمشروع',[6,7],'ar'),part('نتابع بالمشروع',[5,5],'ar',40)];
  const {learned}=suggestWords(items,{language:'ar'});
  assert.ok(learned.includes('بالمشروع'));
  const target=part('Проект Іstanbul.',[4,[.5,0,1]]);
  assert.equal(suggestWords([target],{language:'ru',knownWords:['İstanbul']}).suggestions.size,0);
  const ist=part('Yeni İstanbol',[5,[.5,6,7]],'tr');
  const main=part('Yeni İstanbul',[5,6],'tr',41);
  assert.ok(suggestWords([main,ist],{language:'tr'}).learned.includes('İstanbul'));
});
test('clear repetitions confirm spellings without making ordinary words fuzzy correction targets',()=>{
  const phrases=['Надо сказать несколько слов.','Можно сказать несколько слов.'];
  const parts=phrases.map((t,i)=>part(t,[8,8,8,8],'ru',30*i));
  const other=part('Нисколько.',[[.875,0,3]]);
  const learned=suggestWords([...parts,other],{language:'ru'}).learned;
  assert.ok(learned.includes('сказать') && learned.includes('несколько'));
  assert.equal(suggestWords([other],{language:'ru',knownWords:learned}).suggestions.size,0);
  assert.equal(suggestWords([...parts,other],{language:'ru'}).suggestions.size,0);
  const technical=part('профилирование профилирование',[5.375,8]);
  const prior=part('профелирование',[[.125,4,5]]);
  const r=suggestWords([prior,technical],{language:'ru'});
  assert.deepEqual(r.learned,['профилирование']);
  assert.equal(r.suggestions.get(prior.words[0]).text,'профилирование');
});

test('three consistent name cues can agree across window shifts without a single high peak',()=>{
  const weak=part('Cold Putersburg sky.',[3,[.25,1,3],4],'en',2479);
  const mentions=scores=>scores.map((m,i)=>part('in Petersburg.',[6,m],'en',500+i*400));
  const cues=mentions([3,3.75,3.875]);
  const get=(rows,options={})=>suggestWords([weak,...rows],{language:'en',...options});
  // The file is chronological. Move the clearest cue between the
  // beginning and end of the recording.
  for (const rows of [cues,mentions([3.875,3.75,3])]) {
    const result=get(rows);
    assert.deepEqual(result.strong,['Petersburg']);
    assert.ok(result.suggestions.get(weak.words[1]).automatic);
    assert.equal(result.mentions[0].start,rows.find(p=>p.words[1].margin===3.875).words[1].start);
  }
  assert.equal(get(cues,{dictionary:['Putersburg']}).suggestions.size,0);
  for (const third of [cues[1],part('in Petersburg.',[6,2.875],'en',1300),
    part('in petersburg.',[6,3.875],'en',1300),part('Petersburg now.',[3.875,4],'en',1300)]) {
    assert.deepEqual(get([cues[0],cues[1],third]).strong,[]);
  }
});

test('only distinct confident mentions establish an automatic spelling, in either order',()=>{
  const weak=part('Cold Putersburg sky.',[3,[.25,1,3],4],'en',2479);
  const sightings=[3.5,3.75,4.125].map((score,i)=>part('in Petersburg.',[6,score],'en',573+i*400));
  const get=(parts,extra={})=>suggestWords(parts,{language:'en',...extra});
  const word=weak.words[1];
  const single=get([weak,...Array(5).fill(sightings[2])]);
  assert.equal(single.suggestions.get(word).automatic,undefined);
  assert.deepEqual(single.strong,[]);
  const result=get([weak,...sightings]);
  assert.deepEqual(result.strong,['Petersburg']);
  assert.equal(result.suggestions.get(word).automatic,true);
  assert.equal(get([...sightings,weak]).suggestions.get(word).automatic,true);
  const history={knownWords:result.learned,strong:result.strong};
  const persisted=get([weak],history);
  assert.equal(persisted.suggestions.get(word).automatic,true);
  assert.deepEqual(persisted.learned,[]);
  assert.equal(get([weak],{...history,dictionary:['Putersburg']}).suggestions.size,0);
  assert.equal(get([weak],{...history,vocabulary:[{text:'Peter',forms:['Putersburg']}]}).suggestions.size,0);
  assert.equal(get([weak,part('in Putersburg.',[4,2.5],'en',3000)],history).suggestions.size,0);
  assert.equal(get([weak],{...history,knownWords:['Petersburg','Patersburg']}).suggestions.size,0);
  assert.equal(get([weak],{...history,dictionary:['Patersburg']}).suggestions.get(word).automatic,undefined);
  for (const [margin,range] of [[.625,[1,3]],[.125,[0,10]]]) {
    Object.assign(word,{margin,weak:range});
    assert.equal(get([weak],history).suggestions.get(word).automatic,undefined);
  }
});

test('review admits genuine conflicts and multiple near ties once, without a fixed quota',()=>{
  const p=part('Нёбо нёбо небо улица молекула молекула очередной',[.125,.125,0,.125,.125,.125,.125]);
  for(const w of p.words)w.weak=[0,1];
  for(const i of [4,5,6])p.words[i].contested=3;
  const r=suggestWords([p],{language:'ru',knownWords:['очередной']});
  assert.deepEqual([...r.checks].map(w=>p.text.slice(w.from,w.to)),['Нёбо','молекула']);
  assert.equal(r.suggestions.get(p.words[0]).text,'Небо');
  assert.equal(r.suggestions.get(p.words[0]).automatic,undefined);
  const settled=part('Эта молекула чистая.',[7,6,6],'ru',40);
  assert.ok(!suggestWords([p,settled],{language:'ru'}).checks.has(p.words[4]));
  const several=Array.from({length:12},(_,i)=>{
    const item=part('Неизвестн'+String.fromCharCode(1072+i),[[.125,3,4]]);
    item.words[0].contested=3;
    return item;
  });
  assert.equal(suggestWords(several,{language:'ru'}).checks.size,12);
  assert.equal(suggestWords([settled],{language:'ru'}).checks.size,0);
});

test('a repeated weak accent can be compared to a clearer spelling without replacing it',()=>{
  const weak=part('Нёбо и нёбо.',[[0,0,1],6,[.25,0,1]]);
  const clearer=part('Высокое небо.',[6,2],'ru',80);
  const find=(parts,options={})=>suggestWords(parts,{language:'ru',...options});
  for (const parts of [[weak,clearer],[clearer,weak]]) {
    const result=find(parts);
    assert.deepEqual([...result.checks],[weak.words[0]]);
    assert.deepEqual(result.suggestions.get(weak.words[0]),{
      text:'Небо',source:'variant',start:clearer.words[1].start,end:clearer.words[1].end
    });
    assert.ok(!result.learned.includes('небо'));
  }
  assert.equal(find([part('Нёбо.',[[0,0,1]]),clearer]).checks.size,0);
  assert.equal(find([weak,clearer],{dictionary:['Нёбо']}).checks.size,0);
  assert.equal(find([weak,clearer],{vocabulary:[{text:'нёбо',forms:['небо']}]}).checks.size,0);
  assert.equal(find([weak,clearer,part('Нёбо.',[7])]).checks.size,0);
});

test('isolated lowercase words need a tie or more evidence to interrupt the reader',()=>{
  const p=part('Демидов приехали неправда расхождение',[[.125,1,2],[.125,2,3],[0,1,2],[.125,0,2]]);
  for(const [i,n] of [2,3,3,4].entries())p.words[i].contested=n;
  assert.deepEqual([...suggestWords([p],{language:'ru'}).checks],[p.words[0],p.words[2],p.words[3]]);
});

test('a disputed onset warrants a check, an inflection alone needs corroboration',()=>{
  const p=part('блюдого прибывая',[[.125,0,1],[0,5,8]]);
  for (const word of p.words) word.contested=3;
  assert.deepEqual([...suggestWords([p],{language:'ru'}).checks],[p.words[0]]);
  const again=part('прибывая',[[.125,5,8]],'ru',30);
  assert.deepEqual([...suggestWords([p,again],{language:'ru'}).checks],p.words);
});

test('keep repeated close calls either side of a recognition cut for manual review',()=>{
  const left=part('Поддерживать комиссию.',[7,[.125,2,4]]);
  const right=part('переросли в спор.',[[.125,4,6],6,6],'ru',12);
  const boundary=[left.words[1],right.words[0]];
  for (const w of boundary) w.contested=3;
  const find=parts=>suggestWords(parts,{language:'ru'});
  assert.equal(find([left]).checks.size,0);
  assert.equal(find([right]).checks.size,0);
  const {checks,suggestions}=find([left,right]);
  assert.deepEqual([...checks],boundary);
  assert.equal(suggestions.size,0);
  for (const w of boundary) w.contested=2;
  assert.equal(find([left,right]).checks.size,0);
});

test('very clear long words can be learned the first time, numbers and addresses cannot',()=>{
  const paragraph=part('Обсудим распознавание, батарею и видеокарту.',[8,8,3,7,7]);
  const r=suggestWords([paragraph],{language:'ru'});
  assert.ok(r.learned.includes('распознавание'));
  assert.ok(r.learned.includes('видеокарту'));
  assert.ok(!r.learned.includes('батарею'));
  assert.deepEqual(r.strong,[]);
});

test('automatic spelling changes preserve punctuation, playback cues and the source for a user rule',()=>{
  const phrase=part('«Петербугр» и Питербург, Петрбург!',[[0,7,9],7,[.25,1,2],[.125,2,4]]);
  const snapshot=structuredClone(phrase);
  const history={language:'ru',knownWords:['Петербург'],strong:['Петербург']};
  const {suggestions}=suggestWords([phrase],history);
  const changed=applySuggestions(phrase,suggestions);
  assert.equal(changed.text,'«Петербугр» и Петербург, Петербург!');
  assert.deepEqual(changed.words.map(w=>changed.text.slice(w.from,w.to)),['Петербугр','и','Петербург','Петербург']);
  const times=p=>p.words.map(w=>[w.start,w.end]);
  assert.deepEqual(times(changed),times(phrase));
  assert.equal(changed.words[2].replacement.from,'Питербург');
  assert.equal(changed.words[2].replacement.automatic,true);
  assert.equal(changed.words[2].corrected,undefined);
  assert.deepEqual(suggestWords([changed],history).learned,[]);
  assert.deepEqual(phrase,snapshot);
  const manual=correctWords(changed,2,1,'Петроград',new Intl.Segmenter('ru',{granularity:'word'}),'Питербург');
  assert.equal(manual.text,'«Петербугр» и Петроград, Петербург!');
  assert.deepEqual(times(manual),times(phrase));
  assert.equal(applySuggestions(manual,new Map()),manual);
});

test('a different initial or a short name is a suggestion even with repeated historical evidence',()=>{
  for (const [heard,word,weak] of [['Назарова','Азарова',[0,2]],['Марина','Марияна',[3,5]],['Леонида','Леонидас',[5,7]]]) {
    const p=part(heard,[[.25,...weak]]);
    const {suggestions}=suggestWords([p],{language:'ru',knownWords:[word],strong:[word]});
    const applied=applySuggestions(p,suggestions);
    assert.equal(applied.text,heard);
    if(heard!=='Леонида') assert.deepEqual(applied.words[0].suggestion,{text:word,source:'history',count:1});
  }
});

test('two exceptionally clear terms suffice, short unconfirmed names and grammatical endings do not',()=>{
  const data=part('По телевизению сообщается.',[7,[.125,6,7],8]);
  const heard=part('Про Хонсю.',[8,[0,1,2]]);
  const names=part('Про Хансю.',[8,4]);
  const refs=[8.125,7.625].map((m,i)=>part('По телевидению сообщается.',[5,m,3],'ru',30+i*56));
  const {suggestions,strong}=suggestWords([data,...refs,heard,names],{language:'ru'});
  assert.deepEqual(new Set(strong),new Set(['телевидению','сообщается']));
  assert.equal(suggestions.get(data.words[1]).automatic,true);
  assert.equal(suggestions.has(heard.words[1]),false);
  const p=part('указывается',[[.375,7,11]]);
  const x=suggestWords([p],{language:'ru',knownWords:['указываются'],strong:['указываются']});
  assert.equal(x.suggestions.get(p.words[0]).automatic,undefined);
  const different=part('Про разрушение дома.',[7,[.25,4,5],5]);
  const papers=[40,50].map(t=>part('Получили разрешение строить.',[5,7,5],'ru',t));
  const words=suggestWords([different,...papers],{language:'ru'}).suggestions;
  assert.equal(applySuggestions(different,words).text,different.text);
});

test('an explicit spelling keeps its evidence but a pronunciation or competing target is never silently applied',()=>{
  const weak=part('From Putersburg.',[4,[.25,1,3]],'en');
  const spellings=[30,60,90].map(t=>part('In Petersburg.',[5,5],'en',t));
  const result=suggestWords([...spellings,weak],{language:'en',dictionary:['Petersburg']});
  assert.equal(result.suggestions.get(weak.words[1]).automatic,true);
  assert.deepEqual(result.learned,[]);
  const typo=part('Use PostgreXQL.',[6,[.25,7,8]],'en');
  const hint=opts=>suggestWords([typo],{language:'en',dictionary:['PostgreSQL'],...opts}).suggestions.get(typo.words[1]);
  assert.equal(hint().automatic,true);
  assert.equal(hint({knownWords:['PostgreYQL']}).automatic,undefined);
  assert.equal(hint({dictionary:['PostgreSQL | PostgreXQL']}),undefined);
});

test('strong words never silently change diacritics, uncased word boundaries or mixed-script labels',()=>{
  function check(language,input,known,weak) {
    const w={from:0,to:input.length,start:3,end:4,margin:.125,weak};
    const r=suggestWords([{text:input,words:[w]}],{language,knownWords:[known],strong:[known]});
    assert.notEqual(r.suggestions.get(w)?.automatic,true,input);
  }
  check('hi','राजेश्वरी','राजेश्वर',[8,9]);
  check('zh-Hans','中央电视台','中央电视塔',[4,5]);
  check('fa','شهرستان','شهرستانی',[5,7]);
  check('ru','Потёмкин','Потемкин',[3,4]);
  check('ru','Ковальенко','Коваленко',[5,6]);
  check('en','Peterѕburg','Petersburg',[5,6]);
  const ref=[12,44].map(t=>part('For Katherine',[5,7],'en',t));
  const other=part('For Katharine',[5,[.25,4,5]],'en');
  const result=suggestWords([other,...ref],{language:'en'});
  assert.equal(result.suggestions.get(other.words[1]).automatic,undefined);
});

test('use complete technical labels, joiners and apostrophes without storing domains or IDs',()=>{
  for(const [lang,text] of [['en','C++'],['en','F#'],['en','.NET'],['en','AT&T'],['en','O’Connor'],['fa','نرم‌افزار']]) {
    const s=new Intl.Segmenter(lang,{granularity:'word'});
    assert.deepEqual([...wordUnits(text,s)].map(u=>u.segment),[text]);
    assert.equal(isLabel(text),true,text);
  }
  for(const text of ['john@example.com','Example.org','1234','John1234','javascript:alert','AB\u200c','Нeлло']) {
    assert.equal(isLabel(text),false,text);
  }
});

test('a distinctive mixed-case brand can supply missing capitals but ordinary acronyms stay out',()=>{
  const p=part('Use Github, webgpu, apple and it.',[7,[.5,0,2],[.75,3,6],[.125,0,2],4,[0,0,2]],'en');
  const words=['GitHub','WebGPU','Apple','IT'];
  const run=strong=>applySuggestions(p,suggestWords([p],{language:'en',knownWords:words,strong}).suggestions);
  assert.equal(run(words).text,'Use GitHub, WebGPU, apple and it.');
  assert.equal(run([]).text,p.text);
  const explicit=suggestWords([p],{language:'en',knownWords:words,strong:words,dictionary:['Github']});
  assert.equal(applySuggestions(p,explicit.suggestions).text,'Use Github, WebGPU, apple and it.');
});

test('a stored personal spelling wins over the same word learned from speech',()=>{
  const original=part('PostgreXQL',[[.25,7,8]],'en');
  const history={language:'en',knownWords:['PostgreSql'],strong:['PostgreSql'],dictionary:['PostgreSQL']};
  assert.equal(applySuggestions(original,suggestWords([original],history).suggestions).text,'PostgreSQL');
});

test('a spelling can refine a weak automatic decision, but cannot rewrite a phrase or an approved word',()=>{
  const raw=part('Putersburg, Petersburg, P tersburg. Putersburg! Putersburg.',[[.25,1,3],7,6,6,[.125,1,3],[.25,1,3]],'en');
  const s=new Intl.Segmenter('en',{granularity:'word'});
  const changes=new Map([0,4,5].map(i=>[raw.words[i],{text:'Petersburg',source:'history',automatic:true}]));
  const draft=applySuggestions(raw,changes);
  const reviewed=correctWords(draft,5,1,'Petersburgh',s);
  const plan=text=>dictionaryPlan('en',[],[],[{text,forms:['Putersburg']}]);
  assert.equal(applyDictionary(reviewed,plan('Saint Petersburg'),s).text,reviewed.text);
  const updated=applyDictionary(reviewed,plan('Petersberg'),s);
  assert.equal(updated.text,'Petersberg, Petersburg, P tersburg. Petersberg! Petersburgh.');
  assert.deepEqual(updated.words.map(w=>updated.text.slice(w.from,w.to)),[
    'Petersberg','Petersburg','P','tersburg','Petersberg','Petersburgh'
  ]);
  assert.equal(updated.words[0].start,raw.words[0].start);
  assert.equal(updated.words[0].end,raw.words[0].end);
  assert.deepEqual(updated.words[4].replacement,{from:'Putersburg',offset:0,count:1,automatic:true});
});

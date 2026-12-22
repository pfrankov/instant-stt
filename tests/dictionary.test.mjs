import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dictionaryPlan, applyDictionary, correctWords, keepCorrections, spellingKey } from '../web/dictionary.js';
import { wordTimes } from '../web/timing.js';

const words = language => new Intl.Segmenter(language,{granularity:'word'});
test('fast word keys match Unicode normalization, preserving accents and locale-specific case',()=>{
  for (const lang of ['ru','en','tr','az','lt','el','ja']) {
    for (const s of ['Небо','НЁБО','НЕ\u0308БО','Павeл','ISTANBUL','İSTANBUL','Ｆｌｏｗ','Κόσμος','東京','a  b','Cafe\u0301']) {
      const reference=s.normalize('NFKC').toLocaleLowerCase(lang).replaceAll('ς','σ').replace(/\s+/gu,' ');
      assert.equal(spellingKey(s,lang),reference,lang+' '+s);
    }
  }
});
function windowOf(text,language='ru') {
  const frames=Array.from({length:text.length},(_,i)=>i+8);
  return {text,start:0,end:6,words:wordTimes(text,frames,words(language),0,6)};
}
test('a capital at the start of a correction never spreads to other occurrences',()=>{
  const s=words('ru');
  const part=windowOf('Нёбо. Синее нёбо, ясное небо. НЁБО. Небо.');
  const plan=dictionaryPlan('ru',['Небо'],[{from:'Нёбо',to:'Небо'}]);
  const result=applyDictionary(part,plan,s);
  assert.equal(result.text,'Небо. Синее небо, ясное небо. НЕБО. Небо.');
  assert.equal(applyDictionary(windowOf('Небо над землёй.'),dictionaryPlan('ru',['небо']),s).text,'Небо над землёй.');
  assert.equal(applyDictionary(windowOf('Вижу небо.'),dictionaryPlan('ru',['Небо']),s).text,'Вижу небо.');
  assert.deepEqual(result.words.map(w=>[w.start,w.end]),part.words.map(w=>[w.start,w.end]));
});
test('case projection respects locale, acronyms and deliberately mixed capitalization',()=>{
  const tr=dictionaryPlan('tr',[],[{from:'İzmirr',to:'İzmir'}]);
  assert.equal(applyDictionary(windowOf('İzmirr izmirr İZMİRR','tr'),tr,words('tr')).text,'İzmir izmir İZMİR');
  const en=dictionaryPlan('en',['GitHub','OpenAI','NASA','iOS','British Airways']);
  assert.equal(applyDictionary(windowOf('See github, OPENAI, Nasa, IOS and british airways.','en'),en,words('en')).text,
    'See GitHub, OpenAI, NASA, iOS and British Airways.');
});
test('ordinary phrases and an already mixed-case word keep the case heard in context',()=>{
  const plan=dictionaryPlan('ru',['Синее небо','Iphone']);
  const src=windowOf('Синее небо, синее небо и СИНЕЕ НЕБО. Мой iPhone.');
  assert.equal(applyDictionary(src,plan,words('ru')).text,src.text);
});
test('a preferred spelling cannot act as a competing earlier hearing, regardless of insertion order',()=>{
  const entries=[{text:'Марина',forms:['Малина']},{text:'Малина',forms:['Молина']}];
  const src=windowOf('Малина. Марина.');
  for (const word of src.words) word.margin=.125;
  for (const list of [entries,entries.toReversed()]) {
    const out=applyDictionary(src,dictionaryPlan('ru',[],[],list),words('ru'));
    assert.equal(out.text,src.text);
  }
});
test('a corrected dictionary word helps a weak repeat without changing a confident homonym or a user edit',()=>{
  const s=words('ru');
  const src=windowOf('Нёбо. Светлое нёбо. Мягкое нёбо. И небо.');
  const plan=dictionaryPlan('ru',[],[],[{text:'Небо',forms:['Нёбо']}]);
  assert.equal(plan.terms,'');
  assert.equal(plan.rules.get('небо')[0].text,'Небо');
  for (const [i,w] of src.words.entries()) w.margin=[.125,6,.125,7,6,3,.25][i];
  const r=applyDictionary(src,plan,s);
  assert.equal(r.text,'Небо. Светлое небо. Мягкое нёбо. И небо.');
  assert.deepEqual(r.words.map(w=>[w.start,w.end]),src.words.map(w=>[w.start,w.end]));
  assert.equal(r.words[4].replacement,undefined);
  assert.equal(r.words[4].suggestion,undefined);
  assert.equal(r.words[6].replacement,undefined);
  const manual=correctWords(src,2,1,'нёбо',s);
  assert.equal(applyDictionary(manual,plan,s).text,'Небо. Светлое нёбо. Мягкое нёбо. И небо.');
});
test('confirmed spellings cannot turn a confident homophone into a brand',()=>{
  const s=words('ru'), src=windowOf('Куда идти? Работаем на куда.');
  const plan=dictionaryPlan('ru',[],[],[{text:'CUDA',forms:['куда']}]);
  for(const word of src.words)word.margin=7;
  src.words.at(-1).margin=.875;
  const result=applyDictionary(src,plan,s);
  assert.equal(result.text,src.text);
  assert.equal(result.words[0].suggestion,undefined);
  assert.equal(result.words.at(-1).suggestion.text,'CUDA');
});
test('accent-only alternatives wait for the acoustic evidence even with a duplicate shared term',()=>{
  for (const [language,text,heard] of [['ru','Небо','Нёбо'],['es','Año','Ano'],['fr','Café','Cafe'],['ru','Всё','Все']]) {
    const vocabulary=[{text,forms:[heard]},{text:'PostgreSQL',forms:['Postgres']}];
    const plan=dictionaryPlan(language,[text.toLocaleLowerCase(language)],[],vocabulary);
    assert.equal(plan.terms,'PostgreSQL');
    const part=windowOf(heard,language);
    part.words[0].margin=.625;
    const result=applyDictionary(part,plan,words(language));
    assert.equal(result.text,heard);
    assert.equal(result.words[0].suggestion.text,text);
  }
});
test('a low score cannot turn a different script, number or rewrite into a spelling fix',()=>{
  const s=words('ru');
  const src=windowOf('Куда идти? Дайте полчаса, привезут 300 рублей.');
  const plan=dictionaryPlan('ru',[],[],[
    {text:'CUDA',forms:['куда']},{text:'тридцать минут',forms:['полчаса']},{text:'500',forms:['300']}
  ]);
  for (const w of src.words) w.margin=.125;
  const out=applyDictionary(src,plan,s);
  assert.equal(out.text,src.text);
  assert.deepEqual(out.words.flatMap(w=>w.suggestion?.text??[]),['CUDA','тридцать минут','500']);
});
test('a correction with a confusable character from a different script needs confirmation',()=>{
  const src=windowOf('Работает Павел.');
  src.words[1].margin=.125;
  const mixed='Павeл'; // Latin e
  const plan=dictionaryPlan('ru',[],[],[{text:mixed,forms:['Павел']}]);
  const out=applyDictionary(src,plan,words('ru'));
  assert.equal(out.text,src.text);
  assert.equal(out.words[1].suggestion.text,mixed);
});
test('a weak stem is no reason to rewrite a clear grammatical ending',()=>{
  const src=windowOf('Кошка. Кошка.');
  for (const w of src.words) w.margin=.125;
  src.words[0].weak=[0,2];
  src.words[1].weak=[4,5];
  const plan=dictionaryPlan('ru',[],[],[{text:'Кошки',forms:['Кошка']}]);
  const out=applyDictionary(src,plan,words('ru'));
  assert.equal(out.text,'Кошка. Кошки.');
  assert.equal(out.words[0].suggestion.text,'Кошки');
});
test('learned entries provide canonical brand casing even when there is no earlier hearing',()=>{
  const plan=dictionaryPlan('en',[],[],[{text:'GitHub',forms:['Gittub']},{text:'WebGPU',forms:[]}]);
  assert.equal(applyDictionary(windowOf('See github and webgpu.','en'),plan,words('en')).text,'See GitHub and WebGPU.');
});
test('personal spellings are automatic, homophones only suggest a change', () => {
  const plan=dictionaryPlan('ru',['GitHub | гитхаб | гит хаб', 'CUDA | куда']);
  const src=windowOf('Куда идти? Проект на Github. Никуда, гит хаб.');
  const out=applyDictionary(src,plan,words('ru'));
  assert.equal(out.text,'Куда идти? Проект на GitHub. Никуда, гит хаб.');
  assert.deepEqual(out.words[0].suggestion,{text:'CUDA',count:1});
  assert.deepEqual(out.words.at(-2).suggestion,{text:'GitHub',count:2});
  assert.equal(out.words.at(-3).suggestion,undefined);
  assert.equal(src.words[0].suggestion,undefined);
  assert.equal(applyDictionary(src,null,words('ru')),src);
});
test('a one-time edit survives refinement and preserves punctuation, ties and later offsets', () => {
  const source=windowOf('😀 «У нас нвидия», потом кофе.');
  const edited=correctWords(source,2,1,'NVIDIA Labs',words('ru'));
  assert.equal(edited.text,'😀 «У нас NVIDIA Labs», потом кофе.');
  assert.equal(edited.words[2].start,source.words[2].start);
  assert.equal(edited.words[3].end,source.words[2].end);
  assert.equal(edited.words.at(-1).end,source.words.at(-1).end);
  const fresh=windowOf('😀 «У нас Nvidia», затем кофе.');
  const result=keepCorrections(edited,fresh,words('ru'));
  assert.equal(result.text,'😀 «У нас NVIDIA Labs», затем кофе.');
  assert.deepEqual(result.words.map(w=>result.text.slice(w.from,w.to)),['У','нас','NVIDIA','Labs','затем','кофе']);
  assert.equal(keepCorrections(edited,windowOf(''),words('ru')).text,edited.text);
  assert.equal(keepCorrections(source,fresh,words('ru')),fresh);
  assert.throws(()=>correctWords(source,0,1,'',words('ru')));
});
test('a confirmed replacement is exact and nonrecursive, and works with unspaced scripts',()=>{
  const plan=dictionaryPlan('zh-Hans',[],[{from:'上海',to:'北京'},{from:'北京',to:'深圳'}]);
  const src=windowOf('我到上海，北京。','zh-Hans');
  assert.equal(applyDictionary(src,plan,words('zh-Hans')).text,'我到北京，深圳。');
  assert.equal(dictionaryPlan('en',[],[]),null);
  assert.throws(()=>dictionaryPlan('ru',['Test | дубль','Test2 | дубль']),/Conflicting/);
  assert.throws(()=>dictionaryPlan('ru',['A | ']),/Invalid/);
  assert.throws(()=>dictionaryPlan('en',['A'.repeat(97)]),/Invalid/);
  assert.throws(()=>dictionaryPlan('en',Array(513).fill('Word')),/too large/);
});
test('undo never duplicates a corrected name when the new decoder chose different frames',()=>{
  const base=windowOf('It was a wonderful night.','en');
  const tied=windowOf('It was a wonderful night!','en');
  for(const [i,w] of tied.words.entries()) {
    w.start=[0,0,.24,.28,.76][i];
    w.end=[0,.24,.28,.76,1][i];
  }
  const old=correctWords(base,2,1,'Ada Lovelace',words('en'));
  const next=keepCorrections(old,tied,words('en'));
  assert.equal(next.text,'It was Ada Lovelace wonderful night!');
  const original=keepCorrections(next,old,words('en'));
  assert.equal(original.text,old.text);
  const one=correctWords(tied,1,1,'was really',words('en'));
  assert.equal(keepCorrections(one,base,words('en')).text,'It was really a wonderful night.');
});
test('programming labels keep their symbols on correction, learning, and later review',()=>{
  const s=words('en');
  const src=windowOf('C, c++, .net, AT&T and C#.','en');
  const display=part=>part.words.map(w=>part.text.slice(w.from,w.to));
  assert.deepEqual(display(src),['C','c++','.net','AT&T','and','C#']);
  const once=correctWords(src,1,1,'C++',s);
  assert.equal(once.text,'C, C++, .net, AT&T and C#.');
  const plan=dictionaryPlan('en',['.NET','C++'],[{from:'c++',to:'C#'},{from:'AT&T',to:'AT Labs'}]);
  const applied=applyDictionary(src,plan,s);
  assert.equal(applied.text,'C, C#, .NET, AT Labs and C#.');
  assert.deepEqual(display(applied),['C','C#','.NET','AT','Labs','and','C#']);
  assert.equal(correctWords(applied,2,1,'GitHub',s).text,'C, C#, GitHub, AT Labs and C#.');
  assert.equal(applyDictionary(windowOf('C, see.','en'),dictionaryPlan('en',['C++','C#']),s).text,'C, see.');
});
test('a phrase edit invalidates any overlapping suggestion',()=>{
  const s=words('en');
  const src=applyDictionary(windowOf('Use git hub today.','en'),dictionaryPlan('en',['GitHub | git hub']),s);
  assert.equal(src.words[1].suggestion.count,2);
  const manual=correctWords(src,2,1,'docs',s);
  assert.equal(manual.words[1].suggestion,undefined);
  assert.equal(manual.text,'Use git docs today.');
});
test('accented and compatibility forms match only at word boundaries',()=>{
  for(const [language,source,written,expected=written] of [
    ['tr','istanbul','İstanbul','istanbul'],['az','ışıq','Işıq','ışıq'],['el','οσ','ΟΣ'],['ja','ﾃｽﾄ','テスト'],
    ['ko','한','한'],['en','cafe\u0301','Café','café'],['hi','हिन्दी','हिन्दी']
  ]) {
    const plan=dictionaryPlan(language,[written]);
    const result=applyDictionary(windowOf(source,language),plan,words(language));
    assert.equal(result.text,expected,language);
  }
});
test('improving can add a word beside a user correction',()=>{
  const s=words('en');
  const source=windowOf('We met Alice yesterday.','en');
  const fixed=correctWords(source,2,1,'Alyssa',s);
  const updated=windowOf('We met Dr Alice yesterday.','en');
  assert.equal(keepCorrections(fixed,updated,s).text,'We met Dr Alyssa yesterday.');
  const later=windowOf('We met Alice twice yesterday.','en');
  assert.equal(keepCorrections(fixed,later,s).text,'We met Alyssa twice yesterday.');
});
test('a matching neighbouring word cannot steal a correction',()=>{
  const s=words('ru');
  for (const tied of [false,true]) {
    const before=windowOf('Да да нет.');
    if (tied) for (const word of before.words) word.start=word.end=0;
    const edited=correctWords(before,1,1,'нет',s);
    assert.equal(keepCorrections(edited,before,s).text,'Да нет нет.');
    assert.equal(keepCorrections(edited,edited,s).text,'Да нет нет.');
  }
});
test('an edit made after Improve cannot move other improved prose into the original',()=>{
  const original=windowOf('Old opening. Old ending.','en');
  const enhanced=windowOf('Better opening. Joan. Better ending.','en');
  for(const [i,w] of original.words.entries()) {
    w.start=[0,.4,2.5,3][i];
    w.end=w.start+.3;
  }
  for(const [i,w] of enhanced.words.entries()) {
    w.start=[0,.4,1.4,2.5,3][i];
    w.end=w.start+.3;
  }
  const s=words('en');
  const edited=correctWords(enhanced,2,1,'Johann',s);
  const restored=keepCorrections(edited,original,s,edited.words[2].corrected);
  assert.equal(restored.text,'Old opening. Johann Old ending.');
  assert.deepEqual(restored.words.map(w=>restored.text.slice(w.from,w.to)),['Old','opening','Johann','Old','ending']);
  assert.equal(restored.words[2].start,1.4);
});
test('case changes retain acoustic uncertainty and the original word timing',()=>{
  const before=windowOf('Welcome to british airways.','en');
  before.words[2].margin=.25;
  before.words[3].margin=7;
  const after=applyDictionary(before,dictionaryPlan('en',['British Airways']),words('en'));
  assert.equal(after.text,'Welcome to British Airways.');
  assert.deepEqual(after.words,before.words);
});
test('a corrected phrase points back to the input of the rule that produced it',()=>{
  const s=words('ru');
  const applied=applyDictionary(windowOf('Ждать полчаса.'),dictionaryPlan('ru',[],[
    {from:'полчаса',to:'тридцать минут'}
  ]),s);
  assert.equal(applied.words[0].replacement,undefined);
  assert.deepEqual(applied.words[1].replacement,{from:'полчаса',offset:0,count:2});
  assert.deepEqual(applied.words[2].replacement,{from:'полчаса',offset:1,count:2});
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {localChoices, audioChoices, reviewSpan} from '../web/choices.js';
import {suggestWords} from '../web/suggestions.js';

function line(labels, times, end) {
  let text='';
  const words=labels.map((label,i)=>{
    if (i) text+=' ';
    const from=text.length;
    text+=label;
    return {from,to:text.length,start:times[i],end:times[i+1]??end,margin:6};
  });
  return {text,words,start:times[0],end};
}

test('all credible competing spellings remain selectable without changing the review queue',()=>{
  const part=line(['In','Putersburg','sky'],[0,.4,1.3],1.7);
  const source=line(['in','Petersburg'],[44,44.3],45);
  const segment=structuredClone(part);
  const {mentions}=suggestWords([part,source],{language:'en'});
  const choices=localChoices(part,1,1,{language:'en',mentions,
    dictionary:['Pittsburgh','PostgreSQL'],knownWords:['Petersburg','Pittsburg']});
  assert.deepEqual(new Set(choices.map(c=>c.text)),new Set(['Pittsburgh','Petersburg','Pittsburg']));
  assert.equal(choices.find(c=>c.text==='Petersburg').start,44.3);
  assert.deepEqual(part,segment);
});

test('a suggested accent comes first and the original spelling stays separate',()=>{
  const part=line(['светлое','нёбо'],[0,.5],1);
  part.words[1].suggestion={text:'небо',source:'variant',count:1,start:12,end:13};
  const choices=localChoices(part,1,1,{language:'ru',
    vocabulary:[{text:'Небо',forms:['Нёбо']}],knownWords:['Небо','Утро','него']});
  assert.deepEqual(choices.map(c=>c.text),['небо']);
  assert.equal(choices[0].start,12);
});
test('a fused word can be compared with a clear phrase elsewhere in the recording',()=>{
  const part=line(['господин','солидноружницкий','понимавший'],[0,.5,1.8],2.4);
  const later=line(['господина','солидной','наружности','который'],[2451,2451.5,2452,2452.8],2453);
  const compare=()=>localChoices(part,1,1,{language:'ru',parts:[part,later]});
  assert.deepEqual(compare(),[{text:'солидной наружности',source:'recording',start:2451.5,end:2452.8}]);
  later.words[2].margin=.25;
  assert.deepEqual(compare(),[]);
  later.words[2].margin=5;
  later.words[2].replacement={from:'слово',automatic:true};
  assert.deepEqual(compare(),[]);
});
test('a weak reading cannot supply unrelated fragments or an adjacent word',()=>{
  const span=reviewSpan(line(['его','трасчёв','вдруг'],[0,.6,1.1],2),1);
  assert.deepEqual(audioChoices(span,[line(['его','с','него','вдруг'],[0,.61,.75,1.1],2)],'ru'),[]);
  assert.deepEqual(audioChoices(reviewSpan(line(['Нёбо','было'],[0,.45],1),0),
    [line(['Не','было'],[0,.44],1)],'ru'),[]);
});

test('a credible alternative keeps much weaker competing paths out of the editor',()=>{
  const span=reviewSpan(line(['Нёбо'],[8],8.5),0);
  const readings=[['Нёбо',0],['Небо',.125],['Нево',4.4],['Нибо',5.1]]
    .map(([word,gap])=>({...line([word],[8],8.5),gap}));
  assert.deepEqual(audioChoices(span,readings,'ru'),['Небо']);
  // Compare against the best *different* reading even when the original
  // dominates. Two nearby candidates should still be selectable.
  const options=[['Petersburg',0],['Petersberg',3.7],['Petersburgh',4.1]]
    .map(([word,gap])=>({...line([word],[8],8.5),gap}));
  assert.deepEqual(audioChoices(reviewSpan(options[0],0),options,'en'),['Petersberg','Petersburgh']);
});

test('sound alone cannot turn a word into a new quantity, but technical labels can contain digits',()=>{
  const span=reviewSpan(line(['полчаса'],[3],3.6),0);
  const readings=['3','5','6','пол'].map(first=>line([first,'часа'],[3,3.2],3.6));
  assert.deepEqual(audioChoices(span,readings,'ru'),['пол часа']);
  const heard=reviewSpan(line(['WebGL'],[0],.6),0);
  assert.deepEqual(audioChoices(heard,[line(['WebGL2'],[0],.6)],'en'),['WebGL2']);
  const number=reviewSpan(line(['14'],[0],.6),0);
  assert.deepEqual(audioChoices(number,[line(['15'],[0],.6)],'en'),['15']);
});

test('a spoken phrase keeps its entire source interval even for a one-word choice',()=>{
  const part=line(['use','git','hub','today'],[11,11.3,11.5,11.8],12);
  part.words[1].suggestion={text:'GitHub',count:2};
  const span=reviewSpan(part,1,2);
  assert.equal(span.text,'git hub');
  const alt=line(['use','GitLab','today'],[11,11.32,11.8],12);
  assert.deepEqual(audioChoices(span,[alt],'en'),['GitLab']);
  assert.deepEqual(localChoices(part,1,2,{language:'en',dictionary:['GitHub | git hub']}).map(c=>c.text),['GitHub']);
});

test('audio candidates stay between neighbouring words, support word splits and deduplicate paths',()=>{
  const p=line(['про','новострой','сегодня'],[100,100.25,101.1],101.5);
  const span=reviewSpan(p,1,1);
  const readings=[
    line(['про','новый','строй','сегодня'],[99.96,100.29,100.7,101.02],101.46),
    line(['Новый','строй','сегодня'],[100.28,100.65,101.1],101.49),
    line(['про','новострой','сегодня'],[100,100.28,101.12],101.5),
    line(['про','сегодня'],[100,101.02],101.48),
    line(['совсем','другое','место'],[300,301,302],303),
    line(['про','новостроя','сегодня'],[100,100.28,101.1],101.5),
  ];
  assert.deepEqual(audioChoices(span,readings,'ru'),['новый строй','новостроя']);
});

test('arabic, CJK, Unicode accents and compound labels retain their own offsets',()=>{
  for(const [language,heard,proposed] of [['ar','كتاب','كتابي'],['ja','東京','京都'],['en','GitHob','GitHub'],['es','Cafè','Café']]) {
    const span=reviewSpan(line([heard],[12],12.5),0,1);
    assert.deepEqual(audioChoices(span,[line([proposed],[12],12.5)],language),[proposed]);
  }
});

test('a clean switch of alphabet requires matching context and excludes mixed-script lookalikes',()=>{
  const raw=line(['из','UAR','прибыл'],[0,.4,.94],1.3);
  const span=reviewSpan(raw,1);
  const supported=line(['из','ЮАР','прибыл'],[0,.4,.94],1.3);
  const mixed=line(['из','UАR','прибыл'],[0,.4,.94],1.3);
  assert.deepEqual(audioChoices(span,[supported,mixed],'ru'),['ЮАР']);
  assert.deepEqual(audioChoices(span,[line(['ЮАР'],[.4],.94)],'ru'),[]);
});

test('no invented suggestions for an unrelated or missing match and no invalid spans',()=>{
  const p=line(['текст'],[1],2);
  assert.deepEqual(localChoices(p,0,1,{language:'ru',knownWords:['случайность','Александр']}),[]);
  assert.deepEqual(audioChoices(reviewSpan(p,0,1),[p],'ru'),[]);
  for(const [index,n] of [[-1,1],[0,0],[0,2],[1,1],[.5,1]])assert.throws(()=>reviewSpan(p,index,n));
  assert.throws(()=>reviewSpan({...p,end:30},0,1));
});

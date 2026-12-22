import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {dictionaryPlan} from '../web/dictionary.js';
import {wordUnits,wordTimes} from '../web/timing.js';
import {attested,createRanker} from '../web/rerank.js';
import {rankModelFor} from '../web/rank-models.js';

const segmenter=new Intl.Segmenter('ru',{granularity:'word'});
function part(text,margin=5,gap=0) {
  const words=Array.from(wordUnits(text,segmenter),({index,segment},i)=>({
    start:i*.4,end:i*.4+.35,from:index,to:index+segment.length,margin
  }));
  return {text,words,gap};
}
const start=(terms=[])=>createRanker(segmenter,dictionaryPlan('ru',terms));

test('greedy alternatives change one spelling only, preserving timing, case and manual terms',async()=>{
  const bits=(await readFile(new URL('../ranking/tables/ru.bin',import.meta.url))).subarray(512);
  const text='🌙 Памело здесь.';
  const times=Uint16Array.from({length:text.length},(_,i)=>10+i);
  const margins=new Uint8Array(text.length).fill(48);
  const i=text.indexOf('о');
  margins[i]=4;
  const main={text,frames:times,margins,start:0,end:2,words:wordTimes(text,times,segmenter,0,2,margins)};
  const option=(from,to,value)=>new Uint16Array([from,to,value.length,...value.split('').map(s=>s.charCodeAt(0))]);
  const edit=option(i,i+1,'а');
  const rank=createRanker(segmenter,null,bits);
  const next=rank(main,edit);
  assert.equal(next.text,'🌙 Памела здесь.');
  assert.deepEqual(next.words.map(w=>[w.start,w.end]),main.words.map(w=>[w.start,w.end]));
  assert.equal(next.words[0].margin,0);
  assert.equal(main.text,text);
  assert.equal(rank(main,option(i,i+2,'а ')),main);
  assert.equal(rank(main,option(i,i+1,'А')),main);
  const distant=margins.slice();
  distant[i]=12;
  const ending={...main,margins:distant,words:wordTimes(text,times,segmenter,0,2,distant)};
  assert.equal(rank(ending,edit),ending,'word endings require a close acoustic choice');
  assert.equal(createRanker(segmenter,dictionaryPlan('ru',['Памело']),bits)(main,edit),main);
});

test('a longer first-pass spelling keeps the next word aligned and cannot change two words',async()=>{
  const bits=(await readFile(new URL('../ranking/tables/ru.bin',import.meta.url))).subarray(512);
  const text='Глвный вход. Глвный выход.';
  const frames=Uint16Array.from({length:text.length},(_,i)=>8+i);
  const margins=new Uint8Array(text.length).fill(64);
  const a=text.indexOf('л'),b=text.lastIndexOf('л');
  margins[a]=2;
  margins[b]=6;
  const main={text,frames,margins,start:0,end:2,words:wordTimes(text,frames,segmenter,0,2,margins)};
  const patch=i=>[i,i+1,2,'л'.charCodeAt(0),'а'.charCodeAt(0)];
  const rank=createRanker(segmenter,null,bits);
  const selected=rank(main,Uint16Array.from([...patch(a),...patch(b)]));
  assert.equal(selected.text,'Главный вход. Глвный выход.');
  assert.equal(selected.frames.length,selected.text.length);
  assert.equal(selected.margins.length,selected.text.length);
  assert.equal(selected.frames[a+1],frames[a]);
  assert.deepEqual(selected.words.map(w=>[w.start,w.end]),main.words.map(w=>[w.start,w.end]));
  assert.deepEqual(selected.words.map(w=>selected.text.slice(w.from,w.to)),['Главный','вход','Глвный','выход']);
  assert.deepEqual(selected.words[0].weak,[1,3]);
  assert.equal(selected.words[2].margin,.75);
});

test('frequency tables are pinned, language-specific and under 1 MB',async()=>{
  for (const code of ['de','en','fr','ru','uk']) {
    const model=rankModelFor(code);
    const bytes=await readFile(new URL('../ranking/tables/'+code+'.bin',import.meta.url));
    assert.ok(model.size<=1_000_000);
    assert.equal(model.size,bytes.length);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),model.sha256);
    assert.match(bytes.subarray(0,512).toString(),/CC BY-SA/);
    assert.ok(model.url.endsWith('/models/'+code+'.bin'));
  }
  assert.equal(rankModelFor('RU'),rankModelFor('ru'));
  assert.equal(rankModelFor('am'),undefined);
  const bits=(await readFile(new URL('../ranking/tables/ru.bin',import.meta.url))).subarray(512);
  assert.equal(attested(bits,'памела'),true);
  assert.equal(attested(bits,'памело'),false);
  assert.equal(attested(bits,'валерий'),true);
  for (const falseHit of ['валелерий','гадарить','чтуушная','утонутт'])
    assert.equal(attested(bits,falseHit),false,falseHit+' was a false dictionary hit');
  const rank=createRanker(segmenter,null,bits);
  const main=part('Профессор Памело Фергюсон.',0);
  const other=part('Профессор Памела Фергюсон.',0,.7);
  assert.equal(rank(main,[other]),other);
  assert.equal(rank(main,[{...other,gap:4}]),main);
  assert.equal(rank(main,[part('Профессор Памела пришла.',0,.3)]),main);
  assert.equal(createRanker(segmenter,dictionaryPlan('ru',['Памело']),bits)(main,[other]),main);
});

test('context is causal, confined to one take and never invents a candidate',()=>{
  const rank=start();
  const main=part('Ждём Карину.',.3),other=part('Ждём Марину.',.3,.5);
  assert.equal(rank(main,[other]),main);
  rank(part('Мы пригласили Марину.'));
  assert.equal(rank(main,[other]),other);
  assert.equal(rank(main,[]),main);
  assert.equal(start()(main,[other]),main);
  assert.equal(rank(main,[{...other,gap:9}]),main);
});

test('a matching neighbouring word distinguishes two established spellings',()=>{
  const rank=start();
  rank(part('Проект Орбита уже готов.'));
  rank(part('Заказчик Орбис ждёт.'));
  const main=part('Проект Орбис.',.25),other=part('Проект Орбита.',.25,.4);
  assert.equal(rank(main,[other]),other);
  // A repeated phrase must not replace a completely different name.
  const distinct=part('Проект Зенит.',.25);
  assert.equal(rank(distinct,[other]),distinct);
});

test('word frequency alone must not displace a technical term or change alphabets',()=>{
  const rank=createRanker(segmenter,dictionaryPlan('ru',['GitLab | гитлаб']));
  rank(part('Написали в Гитлер.'));
  const main=part('Репозиторий переехал в Гитлов.',.2);
  assert.equal(rank(main,[part('Репозиторий переехал в Гитлер.',.2,.1)]),main);
  const acronym=part('Индекс NPWS.',.5);
  rank(part('Это индекс НПВС.'));
  assert.equal(rank(acronym,[part('Индекс НПВС.',.25,.3)]),acronym);
});

test('a common modal in earlier remarks cannot change a different modal',()=>{
  const rank=createRanker(new Intl.Segmenter('en',{granularity:'word'}));
  rank(part('I could try.'));
  rank(part('We could meet.'));
  const main=part('I can try.',.3);
  assert.equal(rank(main,[part('I could try.',.3,.1)]),main);
  const sentence=start();
  sentence(part('Could I see it?'));
  const request=part('Would you like it?',.1);
  assert.equal(sentence(request,[part('Could you like it?',.1,.1)]),request);
});

test('neighbouring words do not erase a distinction carried by an accent',()=>{
  const rank=start();
  rank(part('Это небо синее.'));
  rank(part('Это небо светлое.'));
  const old=part('Это нёбо.',.1);
  assert.equal(rank(old,[part('Это небо.',.1,.2)]),old);
});

test('phrase evidence expires and a selected rival never teaches itself',()=>{
  const rank=start(), a=part('Проект Сокол.',.2), b=part('Проект Собол.',6,.2);
  rank(part('Проект Собол.',3.5));
  assert.equal(rank(a,[b]),b);
  for(let i=0;i<8;i++) rank(part(''));
  assert.equal(rank(a,[b]),a);
});

test('the oldest spelling retires after 1,024 other strong words',()=>{
  const rank=start();
  rank(part('Звонили Марине.'));
  const current=part('Ответили Карине.',.25), option=part('Ответили Марине.',.25,.5);
  assert.equal(rank(current,[option]),option);
  for(let i=0;i<1024;i++) {
    const word='метка'+String.fromCharCode(1072+(i>>5),1072+(i&31));
    rank(part(word));
  }
  assert.equal(rank(current,[option]),current);
});

test('weak guesses, rewritten words, explicit spellings and silence stay protected',()=>{
  const main=part('Здесь Карина.',.1),other=part('Здесь Марина.',.1,.2);
  for (const prop of ['corrected','replacement','reviewed']) {
    const rank=start();
    const seed=part('Здесь Марина.');
    seed.words[1][prop]=true;
    rank(seed);
    assert.equal(rank(main,[other]),main);
  }
  const rank=start();
  rank(part('Здесь Марина.',.4));
  assert.equal(rank(main,[other]),main);
  const manual=start(['Карина | Корина']);
  manual(part('Здесь Марина.'));
  assert.equal(manual(main,[other]),main);
  const silence=part('');
  assert.equal(manual(silence,[other]),silence);
});

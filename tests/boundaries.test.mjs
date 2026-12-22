import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { wordUnits } from '../web/timing.js';
import { boundaryClip, checkBoundaries } from '../web/boundaries.js';
import { dictionaryPlan } from '../web/dictionary.js';
import { labelSpeakers } from '../web/speaker-text.js';

const segmenter=new Intl.Segmenter('ru',{granularity:'word'});
const table=readFileSync(new URL('../ranking/tables/ru.bin',import.meta.url)).subarray(512);
function part(start,end,text,times) {
  const words=Array.from(wordUnits(text,segmenter),({index,segment},i)=>({
    from:index,to:index+segment.length,start:times[i],end:Math.min(times[i]+.2,end),margin:5
  }));
  return {text,words,start,end};
}

test('only a disputed or weak unprotected edge is heard again, with audio from both sides',()=>{
  const first=[part(0,16,'Это новый план',[4,7,15]),part(16,32,'По сети',[16,17])];
  const left=new Float32Array(16*16000).fill(.25),right=new Float32Array(16*16000).fill(-.25);
  const next=structuredClone(first);
  const check=()=>boundaryClip(first,next,0,left,right,'ru');
  assert.equal(check(),undefined);
  next[0].words[0].margin=0;
  assert.equal(check(),undefined);
  next[0].words.at(-1).margin=1;
  const clip=check();
  assert.equal(clip.start,8);
  assert.equal(clip.pcm.length,16*16000);
  assert.equal(clip.pcm[8*16000-1],.25);
  assert.equal(clip.pcm[8*16000],-.25);
  next[0].words.at(-1).margin=5;
  next[1].text='На сети';
  assert.ok(check());
  first[1].words[0].corrected=['по'];
  assert.equal(check(),undefined);
});

test('a split word rejoins once, keeping its comma, two timeline windows and UTF-16 offsets',()=>{
  const parts=[
    part(0,10,'💬 Надоедите друг другу смертно',[8,8.6,9,9.8]),
    part(10,20,'Тельно, а расстанетесь, вдвое!',[10.1,11,11.2,12])
  ];
  const old=structuredClone(parts);
  const clip=part(6,14,'друг другу смертельно, а расстанетесь',[8.6,9,9.8,11,11.2]);
  const changes=checkBoundaries(parts,[{index:0,...clip}],segmenter,table);
  assert.deepEqual(parts,old);
  const left=changes.get(0),right=changes.get(1);
  assert.equal(left.text,'💬 Надоедите друг другу смертельно,');
  assert.equal(right.text,'а расстанетесь, вдвое!');
  assert.deepEqual([left.start,left.end,right.start,right.end],[0,10,10,20]);
  for(const p of [left,right]) {
    assert.deepEqual(p.words.map(w=>p.text.slice(w.from,w.to)),
      Array.from(wordUnits(p.text,segmenter),w=>w.segment));
    assert.ok(p.words.every((w,i)=>w.start>=(p.words[i-1]?.end??p.start)&&w.end>=w.start&&w.end<=p.end));
  }
});

test('a missing preposition gets its own time between words whose original cues touch',()=>{
  const first=part(0,10,'Приду сюда завтра.',[7,8,9]);
  const next=part(10,20,'Тоже 10 часов, как всегда.',[10,10.4,10.72,11.4,12]);
  next.words[0].end=10.4;
  next.words[1].end=10.72;
  const clip=part(6,14,'сюда завтра тоже в 10 часов',[8,9,10,10.22,10.54,10.72]);
  const result=checkBoundaries([first,next],[{index:0,...clip}],segmenter,table).get(1);
  assert.equal(result.text,'Тоже в 10 часов, как всегда.');
  assert.equal(result.words[1].start,10.22);
  assert.ok(result.words[0].end<=result.words[1].start);
  assert.ok(result.words[1].end<=result.words[2].start);
  assert.equal(next.words[0].end,10.4);
});

test('an explicitly preferred word or a reviewed phrase outranks a new acoustic reading',()=>{
  const parts=[part(0,10,'Снова говорю',[8,9]),part(10,20,'Поле было здесь.',[10.1,11,12])];
  const clip=part(6,14,'снова говорю небо было здесь',[8,9,10.1,11,12]);
  const check=plan=>checkBoundaries(parts,[{index:0,...clip}],segmenter,table,plan);
  assert.ok(check().size);
  assert.equal(check(dictionaryPlan('ru',['Поле'])).size,0);
  assert.equal(check(dictionaryPlan('ru',['Снова говорю Поле'])).size,0);
  for(const field of ['reviewed','corrected','replacement','suggestion']) {
    parts[1].words[0][field]=true;
    assert.equal(check().size,0);
    delete parts[1].words[0][field];
  }
});

test('a second reading cannot remove a meaningful accent or lowercase a sentence opener',()=>{
  const first=part(0,10,'Посмотри туда.',[8,9]);
  const clip=part(6,14,'посмотри туда небо было здесь',[8,9,10.1,11,12]);
  const replace=text=>checkBoundaries([first,part(10,20,text,[10.1,11,12])],
    [{index:0,...clip}],segmenter,table);
  assert.equal(replace('Нёбо было здесь.').size,0);
  assert.equal(replace('Поле было здесь.').get(1).text,'Небо было здесь.');
});

test('without a language table even a short new spelling needs two confident observations',()=>{
  const left=part(0,10,'Этот путь идёт',[8,8.4,9.2]);
  const right=part(10,20,'по большой дороге',[10,11,12]);
  const clip=part(6,14,'путь идёт на большой дороге',[8.4,9.2,10,11,12]);
  const check=tail=>checkBoundaries([left,right,tail],[{index:0,...clip}],segmenter);
  const tail=part(20,30,'на земле и на море',[21,22,23,24,25]);
  tail.words[0].margin=1;
  assert.equal(check(tail).size,0);
  tail.words[0].margin=6;
  assert.equal(check(tail).get(1).text,'на большой дороге');
});

test('a word that moves across a speaker change follows the new acoustic position',()=>{
  const parts=[part(0,10,'Это было а',[8,9,9.7]),part(10,20,'то потом прошло.',[10.05,11,12])];
  const clip=part(6,14,'это было да и потом прошло',[8,9,9.55,9.8,11,12]);
  const changes=checkBoundaries(parts,[{...clip,index:0}],segmenter,table);
  const labeled=labelSpeakers(parts.map((p,i)=>changes.get(i)??p),
    [{speaker:1,start:0,end:10},{speaker:2,start:10,end:20}]);
  assert.deepEqual(labeled.map(p=>[p.speaker,p.text]),[[1,'Это было да и'],[2,'потом прошло.']]);
  assert.equal(labeled[0].words.at(-1).start,9.8);
});

test('a rejoined word keeps the punctuation heard immediately after it',()=>{
  const first=part(0,10,'Это было смертно',[8,9,9.8]);
  const incoming=part(10,20,'Тельно а потом прошло.',[10.1,11,12,13]);
  const read=text=>checkBoundaries([first,incoming],
    [{index:0,...part(6,14,text,[8,9,9.8,11,12])}],segmenter,table);
  const comma=read('это было смертельно, а потом');
  assert.equal(comma.get(0).text,'Это было смертельно,');
  assert.equal(comma.get(1).text,'а потом прошло.');
  const full=read('это было смертельно! А потом');
  assert.equal(full.get(0).text,'Это было смертельно!');
  assert.equal(full.get(1).text,'А потом прошло.');
  const second=full.get(1);
  assert.equal(second.text.slice(second.words[1].from,second.words[1].to),'потом');
});

test('a neighbouring check cannot reuse anchors consumed by the previous merge',()=>{
  const parts=[
    part(0,10,'Это было смертно',[8,9,9.8]),
    part(10,20,'Тель но здесь был',[14.8,15.2,16.3,16.6]),
    part(20,30,'мой друг.',[21,22])
  ];
  const clips=[
    {index:0,...part(4,17,'это было смертельно здесь был',[8,9,9.8,16.3,16.6])},
    {index:1,...part(14,23,'тель но и здесь был мой друг',[14.8,15.2,16,16.3,16.6,21,22])}
  ];
  const changes=checkBoundaries(parts,clips,segmenter,table);
  assert.equal(changes.get(0).text,'Это было смертельно');
  assert.equal(changes.get(1).text,'здесь был');
  assert.ok(!changes.has(2));
});

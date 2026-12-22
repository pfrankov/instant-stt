import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignWindows, keepSupportedNames, speakerGaps, takePCM } from '../web/refinement.js';
import { applySuggestions, correctWords, dictionaryPlan, keepCorrections } from '../web/dictionary.js';
import { reviewSpan } from '../web/choices.js';
import { selectRefinedWindow, wordUnits } from '../web/timing.js';
import { labelSpeakers } from '../web/speaker-text.js';

const split=new Intl.Segmenter('ru',{granularity:'word'});
function part(start,end,text='',times=[]) {
  const words=Array.from(wordUnits(text,split),({index,segment},i)=>({
    from:index,to:index+segment.length,start:times[i],end:Math.min(times[i]+.25,end),margin:4
  }));
  return {start,end,text,words};
}

test('speaker priors respect overlap, silence, ordering and the presentation clock',()=>{
  const turns=[[0,5,1],[1,2,2],[5.1,6,1],[6.2,6.3,2],[6.34,9,1],[10,12,3]]
    .map(([start,end,speaker])=>({start,end,speaker}));
  assert.deepEqual([...speakerGaps(turns)],[294,323,444,506]);
  assert.deepEqual([...speakerGaps(turns.slice(0,3))],[]);
  assert.deepEqual([...speakerGaps([])],[]);
  assert.throws(()=>speakerGaps(turns.toReversed()),/speaker turns/);
  for (const bad of [{start:NaN,end:3,speaker:1},{start:1,end:0,speaker:1},{start:1,end:2,speaker:0}])
    assert.throws(()=>speakerGaps([bad]),/speaker turns/);
});

test('a longer review run keeps the original editor clock, spelling, UTF-16 ranges and speaker cues',()=>{
  const old=[part(0,11,'Сегодня здесь.',[8,10.9]),part(11,22),part(22,38)];
  old[0]=correctWords(old[0],1,1,'Анна Мария',split);
  const first=part(0,24,'💬 Сегодня здесь. «Новый отчёт!» Будет',[8,10.91,11.01,18,22.8]);
  const next=part(24,38,'готов завтра.',[24.9,36]);
  const original=structuredClone([first,next,old]);
  const rows=[],wave=[];
  const align=alignWindows(old);
  function accept(row,bins) {
    rows.push(keepCorrections(old[rows.length],row,split));
    wave.push(bins);
  }
  align(first,new Uint8Array(240).fill(7),accept);
  assert.equal(rows.length,2);
  align(next,new Uint8Array(140).fill(9),accept);
  assert.deepEqual(rows.map(p=>p.text),['💬 Сегодня Анна Мария.','«Новый отчёт!»','Будет готов завтра.']);
  assert.deepEqual(rows.map(p=>[p.start,p.end]),old.map(p=>[p.start,p.end]));
  assert.deepEqual(wave.map(b=>b.length),[110,110,160]);
  assert.ok(wave[2].slice(0,20).every(v=>v===7) && wave[2].slice(20).every(v=>v===9));
  assert.deepEqual([first,next,old],original);
  const turns=[{start:0,end:11,speaker:1},{start:11,end:38,speaker:2}];
  const shown=labelSpeakers(rows,turns);
  assert.deepEqual(shown.map(p=>p.speaker),[1,2,2]);
  for (const p of shown) {
    assert.deepEqual(p.words.map(w=>p.text.slice(w.from,w.to)),Array.from(wordUnits(p.text,split),v=>v.segment));
    assert.ok(p.words.every(w=>w.start>=p.start && w.end<=p.end));
  }
});

test('review preserves unsplit words, silent rows, punctuation and full file review limits',()=>{
  const result=[];
  const align=alignWindows([part(0,20),part(20,34),part(34,49),part(49,50)]);
  const accept=row=>result.push(row);
  const a=part(0,12,'你好',[10]);
  const b=part(12,36,'世界！',[19.98]);
  align(a,new Uint8Array(120),accept);
  align(b,new Uint8Array(240),accept);
  align(part(36,50,'🌙 夜',[49.5]),new Uint8Array(140),accept);
  assert.deepEqual(result.map(x=>x.text),['你好世界！','','','🌙 夜']);
  assert.equal(result[0].words.at(-1).end,20);
  assert.equal(reviewSpan(result[0],0,result[0].words.length).end,20);
  assert.throws(()=>reviewSpan({...result[0],end:20.01},0),/interval/);
  assert.throws(()=>alignWindows([part(1,3)]),/timeline/);
  assert.throws(()=>alignWindows([part(0,22)]),/timeline/);
  assert.throws(()=>alignWindows([part(0,20)])(part(0,20.01),[],accept),/timeline/);
});

test('original PCM is consumed exactly once across shorter and longer review blocks',()=>{
  const input=Float32Array.from({length:40},(_,i)=>i);
  const queue=[input.subarray(0,22),input.subarray(22,37),input.subarray(37)];
  let cursor=0;
  for (const count of [14,19,7]) {
    assert.deepEqual(takePCM(queue,count),input.subarray(cursor,cursor+count));
    cursor+=count;
  }
  assert.equal(queue.length,0);
  assert.throws(()=>takePCM(queue,2),/timeline/);
});

test('a 40 ms onset shift cannot repeat an edited word when its passage is restored',()=>{
  const left=part(0,11,'У стенки.',[9,10]);
  const right=part(11,22,'Девушка уже шла.',[11,11.44,11.8]);
  const named=correctWords(right,0,1,'Анна Мария',split);
  for (const next of [right,named]) {
    const align=alignWindows([left,next]);
    const rows=[];
    align(part(0,22,'У стенки. Девушка уже шла.',[9,10,10.96,11.44,11.8]),
      new Uint8Array(220),row=>rows.push(row));
    assert.equal(rows[0].text,'У стенки.');
    assert.equal(rows[1].words[0].start,11);
    assert.equal(keepCorrections(next,rows[1],split).text,next.text);
  }
});

test('two spoken occurrences survive on opposite sides of an old cut',()=>{
  const align=alignWindows([part(0,11,'Да,',[10.9]),part(11,22,'да!',[11.1])]);
  const rows=[];
  align(part(0,22,'Да, да!',[10.9,11.1]),new Uint8Array(220),row=>rows.push(row));
  assert.deepEqual(rows.map(p=>p.text),['Да,','да!']);
});

function reflow(previous,reading) {
  const output=[];
  const snapshot=structuredClone([previous,reading]);
  alignWindows(previous)(reading,new Uint8Array(220),next=>{
    const old=previous[output.length];
    const chosen=selectRefinedWindow(old,next);
    output.push(chosen===old ? old : keepCorrections(old,chosen,split));
  });
  assert.deepEqual([previous,reading],snapshot);
  assert.equal(output.length,2);
  for(const row of output) {
    assert.ok(row.words.every((w,i)=>w.start>=(row.words[i-1]?.end??row.start) &&
      w.end>w.start && w.end<=row.end && w.to<=row.text.length));
  }
  return output;
}

test('an original word shifted right cannot duplicate a name edited on the left',()=>{
  const edited=correctWords(part(0,11,'У стенки девушка.',[9,10,10.8]),2,1,'Анна Мария',split);
  const old=[edited,part(11,22,'Уже шла.',[11.5,12])];
  const [left,right]=reflow(old,part(0,22,'У стенки девушка. Уже шла.',[9,10,11.04,11.5,12]));
  assert.equal(left.text,'У стенки Анна Мария.');
  assert.equal(right.text,'Уже шла.');
});

test('two words that crossed the cut together are not missing speech on either side',()=>{
  const old=[part(0,11,'Мы видели старый дом.',[9,10,10.5,10.8]),part(11,22,'Вдали светло.',[11.6,12])];
  const a=reflow(old,part(0,22,'Мы видели старый дом. Вдали светло.',[9,10,11.04,11.28,11.6,12]));
  assert.deepEqual(a.map(p=>p.text),old.map(p=>p.text));
  const other=[part(0,11,'Мы видели',[9,10]),part(11,22,'старый дом. Вдали светло.',[11,11.2,11.6,12])];
  const b=reflow(other,part(0,22,'Мы видели старый дом. Вдали светло.',[9,10,10.72,10.92,11.6,12]));
  assert.deepEqual(b.map(p=>p.text),other.map(p=>p.text));
});

test('an editing boundary cannot add spaces or repeat half of a corrected date',()=>{
  const left=part(0,11,'Мы ждали 12/05/2024.',[8,9,10,10.4,10.8]);
  const right=part(11,22,'Далее ждали.',[11.6,12]);
  const next=part(0,22,'Мы ждали 12/05/2024. Далее ждали.',[8,9,10.9,11.04,11.2,11.6,12]);
  assert.equal(reflow([left,right],next).map(p=>p.text).join(' '),next.text);
  const fixed=correctWords(left,2,3,'12/05/2025',split);
  const rows=reflow([fixed,right],next);
  assert.deepEqual(rows.map(p=>p.text),['Мы ждали 12/05/2025.','Далее ждали.']);
  const opposite=[part(0,11,'Мы ждали',[8,9]),part(11,22,'12/05/2024. Далее ждали.',[11,11.2,11.4,11.6,12])];
  assert.deepEqual(reflow(opposite,next).map(p=>p.text),opposite.map(p=>p.text));
});

test('Chinese punctuation between acoustic windows introduces no extra space',()=>{
  const align=alignWindows([part(0,20)]),rows=[];
  for (const item of [part(0,11,'你好。',[3]),part(11,20,'世界。',[14])])
    align(item,new Uint8Array(110),row=>rows.push(row));
  assert.equal(rows[0].text,'你好。世界。');
});

test('a second uncertain reading respects a learned name only in its original context',()=>{
  const read=(text='Cold Pittsburgh sky.',start=1,margin=.375)=>{
    const p=part(0,12,text,[.5,start,start+1]);
    p.words[1].margin=margin;
    return p;
  };
  const input=read('Cold Putersburg sky.');
  const first=applySuggestions(input,new Map([[input.words[1],{text:'Petersburg',automatic:true}]]));
  const next=read();
  const chosen=keepSupportedNames(first,next);
  assert.equal(chosen.text,'Cold Petersburg sky.');
  assert.equal(chosen.words[1].replacement.from,'Pittsburgh');
  assert.equal(keepSupportedNames(input,next),next);
  assert.equal(keepSupportedNames(first,next,dictionaryPlan('en',['Pittsburgh'])),next);
  for (const p of [read('In Pittsburgh sky.'),read('Cold Pittsburgh today.'),read(undefined,1.4),
    read(undefined,1,2),read('Cold Pètersburg sky.'),read('Cold Wellington sky.')])
    assert.equal(keepSupportedNames(first,p),p);
  const old=read('Vi Martínez hoy.');
  old.words[1].replacement={automatic:true,from:'Martined',offset:0,count:1};
  const other=read('Vi Mártinez hoy.');
  assert.equal(keepSupportedNames(old,other),other);
});

test('different grids and drifting cues preserve word order, count and valid intervals',()=>{
  for (let seed=0;seed<24;seed++) {
    function grid(step,shift) {
      const result=[];
      for (let start=0;start<120;start+=step) {
        const end=Math.min(start+step,120), labels=[], times=[];
        for (let i=0;i<600;i++) {
          const t=Math.max(0,Math.min(119.9,i/5+shift*Math.sin(i/9+seed)));
          if (t>=start && t<end) {
            labels.push('W'+i);
            times.push(t);
          }
        }
        const row=part(start,end,labels.join(' '),times);
        row.words.forEach((w,i)=>w.end=Math.min(w.end,times[i+1]??end));
        result.push(row);
      }
      return result;
    }
    const previous=grid(12+seed%9,0);
    const accept=alignWindows(previous),rows=[];
    for(const part of grid(20+seed%5,.46))
      accept(part,new Uint8Array((part.end-part.start)*10),row=>{
        rows.push(selectRefinedWindow(previous[rows.length],row));
      });
    assert.deepEqual(rows.map(p=>[p.start,p.end]),previous.map(p=>[p.start,p.end]));
    const labels=[];
    for (const row of rows) {
      let time=row.start;
      for (const w of row.words) {
        assert.ok(w.start>=time && w.end>=w.start && w.end<=row.end);
        labels.push(row.text.slice(w.from,w.to));
        time=w.end;
      }
    }
    assert.deepEqual(labels,Array.from({length:600},(_,i)=>'W'+i));
  }
});

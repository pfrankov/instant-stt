import {bytes} from './resource.js';
import {check} from './weights.js';
import {strings,ui} from './i18n.js';
import {processingRate} from './export.js';

const $=id=>document.getElementById(id);
const percent=new Intl.NumberFormat(ui,{style:'percent',minimumFractionDigits:2,maximumFractionDigits:2}).format;
const transcript=parts=>parts?.map(p=>p.text).join(' ');

async function load(example,source,signal) {
  const [data,code]=await Promise.all([bytes(example.reference,signal),bytes('wer-worker.js',signal)]);
  await check(data,example.referenceBytes,example.referenceHash);
  const reference=JSON.parse(new TextDecoder().decode(data));
  await check(source,example.bytes,reference.audio);
  return {reference,code,example};
}

// Fixed numbers for the same verified hour. Neither editing the reader
// nor changing browser backends can change the native benchmark.
const models={
  'instant-stt':['GigaAM v4 INT4','CUDA'],
  gigaam:['GigaAM v4','PyTorch'],
  parakeet:['Parakeet TDT v3','NeMo'],
  'whisper-turbo':['Whisper v3 Turbo','whisper.cpp']
};
function populateComparison(example,count) {
  const scores=Object.entries(example.benchmark).sort((a,b)=>a[1].ms-b[1].ms);
  // Every model sees the same recording and reference. The shortest time
  // also gives the highest speed. Compare raw values before formatting.
  const fastest=scores[0][1].ms;
  const fewest=Math.min(...scores.map(([,score])=>score.edits));
  const rows=scores.map(([id,{edits,ms}])=>{
    const row=document.createElement('tr');
    row.dataset.model=id;
    const model=document.createElement('th');
    model.scope='row';
    const [name,engine]=models[id];
    const source=document.createElement('span');
    source.textContent='('+engine+')';
    model.append(name,' ',source);
    row.append(model);
    function metric(text,best) {
      const cell=row.insertCell();
      if (best) cell.append(document.createElement('strong'));
      (cell.firstElementChild??cell).textContent=text;
    }
    metric(strings.modelTime(ms<1000 ? Math.round(ms) : ms,2),ms===fastest);
    metric(processingRate(3600,ms,ui),ms===fastest);
    metric(percent(edits/count),edits===fewest);
    return row;
  });
  $('modelScores').replaceChildren(...rows);
}

export function demoScore() {
  const output=$('wer'),panel=$('modelComparison');
  function expand(open) {
    panel.hidden=!open;
    output.setAttribute('aria-expanded',String(open));
  }
  output.onclick=()=>expand(panel.hidden);
  let controller,assets,job;
  function cancel() {
    job?.worker?.terminate();
    job=undefined;
  }
  function reset() {
    cancel();
    controller?.abort();
    controller=assets=undefined;
    expand(false);
    output.disabled=true;
    $('modelScores').replaceChildren();
    output.hidden=true;
    output.removeAttribute('aria-busy');
  }
  function prepare(example,source) {
    controller=new AbortController();
    // A missing or mismatched reference must never block transcription.
    assets=load(example,source,controller.signal).catch(()=>null);
  }
  function display(result) {
    const prior=result?.before!==undefined;
    $('werBefore').hidden=!prior;
    $('werValue').textContent=result?percent(result.errors/result.count):'—';
    $('werBefore').textContent=prior?percent(result.before/result.count)+' →':'';
    output.removeAttribute('aria-busy');
  }
  async function update(parts,first) {
    if (!assets || !parts || job?.parts===parts) return;
    cancel();
    const request=job={parts};
    // Reserve the final position of Improve even on narrow screens.
    output.setAttribute('aria-busy','true');
    output.hidden=false;
    const ready=await assets;
    if (job!==request) return;
    if (!ready) return display(null);
    if (output.disabled) {
      populateComparison(ready.example,ready.reference.words.length);
      output.disabled=false;
    }
    const url=URL.createObjectURL(new Blob([ready.code],{type:'text/javascript'}));
    function done(result) {
      request.worker?.terminate();
      request.worker=undefined;
      if (request===job) display(result);
    }
    try {
      const worker=request.worker=new Worker(url);
      worker.onmessage=({data})=>done(data);
      worker.onerror=worker.onmessageerror=()=>done(null);
      worker.postMessage({reference:ready.reference,current:transcript(parts),original:transcript(first)});
    } catch { done(null); }
    finally { URL.revokeObjectURL(url); }
  }
  return {prepare,reset,update};
}

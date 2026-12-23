import init, {AudioFile} from '../runtime.js';
import {excerptReader,listen} from '../worker-host.js';
import {locale} from '../languages.js';
import {audioChoices} from '../choices.js';
import {Giga} from './engine.js';
import {transcribe} from './transcribe.js';
import {reading} from './output.js';

let engine, frequency;

async function warmup(data) {
  await init({module_or_path:data.wasm});
  engine=await Giga.open(data.model,data.backend);
  frequency=data.frequency;
  self.postMessage({type:'warmed'});
}

async function run(data) {
  if(!engine)await init({module_or_path:data.wasm});
  function ask(message) {
    return new Promise(resolve=>{
      data.port.onmessage=({data})=>resolve(data);
      data.port.postMessage(message);
    });
  }
  return transcribe(data,async()=>{
    if(!engine){
      const model=new Uint8Array(await ask({weights:true}));
      self.postMessage({type:'loading'});
      engine=await Giga.open(model,data.backend);
    }
    if(data.useTable && !frequency)frequency=await ask({ranking:true});
    return {engine,frequency:data.useTable?frequency:null};
  });
}

async function alternatives({file,size,end,span,language}) {
  const reader=excerptReader(file,size);
  const from=Math.max(0,span.start-3);
  const to=Math.min(end,span.end+2);
  const pcm=await AudioFile.open(reader,size,language).then(audio=>audio.pcm_excerpt(from,to)).finally(()=>file.close());
  const parts=await engine.paths(pcm);
  const segmenter=new Intl.Segmenter(locale(language),{granularity:'word'});
  const readings=parts.map(({tokens,gap})=>({
    ...reading(tokens.map(t=>({...t,frame:t.frame+from*25})),engine.pieces,segmenter,from,to),gap
  }));
  self.postMessage({type:'alternatives',choices:audioChoices(span,readings,language)});
}

listen({run,warmup,alternatives});

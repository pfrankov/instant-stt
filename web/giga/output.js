import {wordTimes,selectRefinedWindow} from '../timing.js';
import {applyDictionary,keepCorrections} from '../dictionary.js';
import {keepSupportedNames} from '../refinement.js';
import {createRanker} from '../rerank.js';
import {locale} from '../languages.js';

const sample=t=>Math.round(t*16000);

// A SentencePiece label can include the beginning of a word. Keep exact
// UTF-16 offsets for the editor, including punctuation and surrogate pairs.
export function reading(tokens,pieces,segmenter,start,end) {
  let text='';
  const offsets=[],scores=[],substitutions=[];
  for (const {id,frame,margin,rival} of tokens) {
    const original=pieces[id];
    if(!original || id===0)continue;
    let piece=original.replaceAll('▁',' ');
    if(!text)piece=piece.trimStart();
    if(!piece)continue;
    const from=text.length;
    const tick=Math.max(0,Math.round(frame-start*25));
    text+=piece;
    for (let j=0;j<piece.length;j++) {
      offsets.push(tick);
      scores.push(margin);
    }
    const alt=pieces[rival];
    if(rival && rival!==id && margin<40 && alt && original.startsWith('▁')===alt.startsWith('▁')){
      const token=alt.replaceAll('▁',' ').trimStart();
      if(token.length && token.length<=32 && !token.includes(' ')){
        substitutions.push(from+Number(piece.startsWith(' ')),text.length,token.length);
        for(let k=0;k<token.length;k++)substitutions.push(token.charCodeAt(k));
      }
    }
  }
  text=text.trimEnd();
  const frames=new Uint16Array(offsets.slice(0,text.length));
  const margins=new Uint8Array(scores.slice(0,text.length));
  const words=wordTimes(text,frames,segmenter,start,end,margins,0);
  return {text,start,end,words,frames,margins,lag:0,rivals:new Uint16Array(substitutions)};
}

export function outputFor(pieces,{language,spelling,acousticOnly,previous,wordScores},frequency) {
  const segmenter=new Intl.Segmenter(locale(language),{granularity:'word'});
  const rank=acousticOnly?null:createRanker(segmenter,spelling,frequency);
  let index=0;
  return function format(tokens,start,end,preview=false){
    const parsed=reading(tokens,pieces,segmenter,start,end);
    const {text,words}=rank&&!preview ? rank(parsed,parsed.rivals) : parsed;
    const cues=wordScores || preview ? words : words.map(({from,to,start,end})=>({from,to,start,end}));
    const next={start,end,...applyDictionary({text,words:cues},spelling,segmenter)};
    if(!previous || preview)return next;
    const old=previous[index++];
    const chosen=selectRefinedWindow(old,next);
    return chosen===old ? old : keepCorrections(old,keepSupportedNames(old,chosen,spelling),segmenter);
  };
}

// Each UI paragraph owns the same PCM as the player and the live recorder.
// A BPE boundary can fall inside a word. Keep all pieces with its onset and
// retain the pending suffix until the following word is known.
export function paragraphs(pieces,previous,publish){
  let cuts=[],tokens=[],length=0,i=0;
  // A cut near the end of an acoustic window can still be inside a word.
  const needsLookahead = processed => cuts.length > 0 && processed - cuts[0].end < .5;
  function accept({pcm,levels},at){
    if(at!==length)throw Error('Non-contiguous PCM');
    length+=pcm.length;
    if(previous){
      for(; i<previous.length && sample(previous[i].end)<=length;i++){
        const {start,end}=previous[i];
        if(!Number.isFinite(end)||start!==(previous[i-1]?.end??0)||end<=start)
          throw Error('Different audio timeline');
        cuts.push({start,end,levels});
      }
    }else cuts.push({start:at/16000,end:length/16000,levels});
  }
  function append(batch,through,final){
    for(const group of batch)for(const token of group)tokens.push(token);
    const processed=final ? length/16000 : through/25;
    const ready=[];
    let n=0;
    while(cuts.length && cuts[0].end<=processed+1e-8){
      const {start,end,levels}=cuts[0];
      let j=n;
      if(final && cuts.length===1)j=tokens.length;
      else{
        while(j<tokens.length && (tokens[j].frame<end*25 ||
            !pieces[tokens[j].id].startsWith('▁')))j++;
        if(!final && j===tokens.length && needsLookahead(processed))break;
      }
      cuts.shift();
      ready.push({pieces:tokens.slice(n,j),start,end,levels});
      n=j;
    }
    if(n)tokens=tokens.slice(n);
    // Paragraph and model boundaries rarely coincide. Report progress once
    // the last complete paragraph for this batch has also been formatted.
    for(const row of ready)
      publish(row.pieces,row.start,row.end,row.levels,processed,row===ready.at(-1));
    if(final && (cuts.length || tokens.length || previous &&
       (i!==previous.length||sample(previous.at(-1).end)!==length)))throw Error('Different audio timeline');
  }
  return {accept,append,needsLookahead,get samples(){return length;}};
}

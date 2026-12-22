// Compile explicit terms to sparse token transitions. A prefix is a string,
// not a fixed tokenization, so "▁Web" and "▁" + "Web" see the same hints.
// Each entry stores token (10 bits), next state (14) and weight in 1/32 logits.
export function lexicon(terms,pieces,language){
  if(!terms)return new Uint32Array(2);
  const fold=s=>s.normalize('NFKC').toLocaleLowerCase(language);
  const nodes=[{depth:0,edges:new Map()}];
  for(const term of terms.split('\n')){
    const spelling=fold(term.trim()).replace(/\s+/gu,'▁');
    if(!spelling || spelling.length>256)continue;
    let state=0;
    for(const c of '▁'+spelling) {
      const parent=nodes[state];
      if(!parent.edges.has(c)){
        if(nodes.length>=16383)throw Error('Too many dictionary prefixes');
        parent.edges.set(c,nodes.length);
        nodes.push({depth:parent.depth+1,edges:new Map()});
      }
      state=parent.edges.get(c);
    }
    nodes[state].end=true;
  }
  const byFirst=new Map();
  for(let id=1;id<pieces.length;id++){
    const value=[...fold(pieces[id])];
    if(!value.length)continue;
    if(!byFirst.has(value[0]))byFirst.set(value[0],[]);
    byFirst.get(value[0]).push({id,value});
  }
  const offsets=[],edges=[];
  for(const node of nodes){
    offsets.push(nodes.length+1+edges.length);
    const list=[];
    for(const [c,next] of node.edges)for(const {id,value} of byFirst.get(c)??[]){
      let index=next;
      for(let i=1;i<value.length&&index!==undefined;i++)index=nodes[index].edges.get(value[i]);
      if(index===undefined)continue;
      const tail=nodes[index];
      // Never pull a blank into speech. Even the end of a known name
      // may only break a close contest between acoustic candidates.
      const depth=tail.depth-1;
      const bonus=depth<=1?0:tail.end&&depth>=4?44:depth>=4?19:6;
      list.push(id|(index<<10)|(bonus<<24));
    }
    list.sort((a,b)=>(a&1023)-(b&1023));
    for(const e of list)edges.push(e);
    if(edges.length>262144)throw Error('Dictionary too large');
  }
  offsets.push(nodes.length+1+edges.length);
  return new Uint32Array(offsets.concat(edges));
}

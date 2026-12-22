// Keep normalization and edit costs identical to the native benchmark.
export const normalizeWords = text =>
  text.normalize('NFKC').toLowerCase().replaceAll('ё','е').match(/[\p{L}\p{N}]+/gu) ?? [];

// Myers' bit-vector edit distance. One bit per reference word, regardless
// of the number of Unicode code points or the speech window boundaries.
export function wordErrors(a,b) {
  if (a.length>b.length) return wordErrors(b,a);
  if (!a.length) return b.length;
  const masks=new Map();
  let bit=1n;
  for (const w of a) {
    masks.set(w,(masks.get(w)??0n)|bit);
    bit<<=1n;
  }
  const last=bit>>1n;
  let pv=-1n,mv=0n,errors=a.length;
  for (const word of b) {
    const eq=masks.get(word)??0n;
    const xv=eq|mv;
    const xh=(((eq&pv)+pv)^pv)|eq;
    const plus=mv|~(xh|pv),minus=pv&xh;
    if (plus&last) errors++;
    if (minus&last) errors--;
    const next=(plus<<1n)|1n;
    pv=(minus<<1n)|~(xv|next);
    mv=next&xv;
  }
  return errors;
}

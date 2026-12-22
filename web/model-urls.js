// Assets live under the project directory, independent of the host name.
// A saved single-file document can also fill its offline model cache.
export function modelAsset(name) {
  const here=globalThis.location;
  const base=here?.protocol==='https:'||here?.protocol==='http:' ? here.href :
    'https://pfrankov.github.io/instant-stt/';
  return new URL('./models/'+name,base).href;
}

export const bilingualLanguages=Object.freeze(['ru','en']);
export function bilingual(code) {
  return bilingualLanguages.includes(code.toLowerCase());
}

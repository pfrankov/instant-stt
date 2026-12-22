// The two Pages projects share one origin. Copy only the user's preferences
// on the first visit. Keep the other site's values and future edits separate.
export function importPreferences(storage,root){
  if(storage.getItem('instant-stt.profile'))return;
  for(const old of Object.keys(storage)){
    if(!/^tinyasr\.(theme|dictionary|observed\.[^.]+)$/.test(old))continue;
    const key='instant-stt'+old.slice(old.indexOf('.'));
    if(storage.getItem(key)===null)storage.setItem(key,storage.getItem(old));
  }
  const mode=storage.getItem('instant-stt.theme');
  if(mode==='light'||mode==='dark')root.dataset.theme=mode;
  storage.setItem('instant-stt.profile','1');
}

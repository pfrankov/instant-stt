import {expand} from './archive.js';

self.onmessage=async ({data})=>{
  try{
    const binary=Uint8Array.from(atob(RANS_MODULE),c=>c.charCodeAt(0));
    const output=await expand(data.content,data.length,binary);
    self.postMessage({output},[output.buffer]);
  }catch(error){
    self.postMessage({error:error.message});
  }
};

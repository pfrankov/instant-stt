import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {voiceModels} from '../web/voice-models.js';
import {searchModelFor} from '../web/search-models.js';

export function waitForResult(page,options){
  return page.locator('body:has(#result:not([hidden],.processing)) #again').waitFor(options);
}

export async function localWeights(page,languages=['ru','en']){
  const folder=process.env.TEST_WEIGHTS;
  if(!folder)return;
  const files=new Set(voiceModels);
  for(const code of languages)for(const file of searchModelFor(code)?.files??[])files.add(file);
  for(const spec of files){
    const file=join(folder,spec.name+(voiceModels.includes(spec)?'.onnx':''));
    const bytes=await readFile(file);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),spec.sha256);
    await page.route(spec.url,r=>r.fulfill({path:file,contentType:'application/octet-stream',headers:{'access-control-allow-origin':'*'}}));
  }
}

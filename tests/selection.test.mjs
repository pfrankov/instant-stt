import test from 'node:test';
import assert from 'node:assert/strict';
import {handheld,speechProfile} from '../web/acceleration.js';

function desktop(vendor='apple'){
  const releases=[],requests=[];
  const adapter={
    info:{vendor,isFallbackAdapter:false},features:new Set(['shader-f16']),
    limits:{maxStorageBufferBindingSize:134217728,maxBufferSize:268435456,
      maxComputeWorkgroupSizeX:512,maxComputeInvocationsPerWorkgroup:512,maxComputeWorkgroupStorageSize:16384},
    async requestDevice(options){
      requests.push(options);
      return {destroy:()=>releases.push(vendor)};
    }
  };
  const nav={platform:'MacIntel',maxTouchPoints:0,gpu:{requestAdapter:async()=>adapter}};
  return {nav,adapter,requests,releases};
}

test('phones, tablets and a Lite build skip the large-engine device probe',async()=>{
  let attempts=0;
  const gpu={requestAdapter(){attempts++;}};
  for(const info of [
    {userAgent:'iPhone; CPU iPhone OS 18_5 like Mac OS X'},
    {userAgent:'Mozilla/5.0 (Linux; Android 16; Tablet)'},
    {userAgentData:{mobile:true}},{userAgentData:{mobile:false,platform:'Android'}},
    {userAgent:'Macintosh; Intel Mac OS X 10_15_7',platform:'MacIntel',maxTouchPoints:5}
  ]){
    assert.equal(handheld(info),true);
    assert.equal(await speechProfile({...info,gpu},true),'lite');
  }
  assert.equal(handheld({platform:'Win32',maxTouchPoints:10}),false);
  assert.equal(await speechProfile({gpu},false),'lite');
  assert.equal(await speechProfile({gpu,deviceMemory:2},true),'lite');
  assert.equal(attempts,0);
});

test('hardware is selected by capability and the probe device is immediately released',async()=>{
  for(const vendor of ['apple','amd','nvidia','intel','unknown']){
    const {nav,requests,releases}=desktop(vendor);
    assert.equal(await speechProfile(nav,true),'desktop');
    assert.deepEqual(releases,[vendor]);
    assert.deepEqual(requests[0].requiredFeatures,['shader-f16']);
    assert.equal(requests[0].requiredLimits.maxComputeWorkgroupSizeX,vendor==='apple'?320:256);
  }
});

test('weak, missing, software or denied adapters never select the large engine',async()=>{
  assert.equal(await speechProfile({},true),'cpu');
  for(const bad of [null,{info:{isFallbackAdapter:true}},{info:{description:'SwiftShader'}}]){
    assert.equal(await speechProfile({gpu:{requestAdapter:async()=>bad}},true),'cpu');
  }
  const {adapter,nav}=desktop();
  for(const key of Object.keys(adapter.limits)){
    const value=adapter.limits[key];
    adapter.limits[key]=value/4;
    assert.equal(await speechProfile(nav,true),'lite');
    adapter.limits[key]=value;
  }
  adapter.features.clear();
  assert.equal(await speechProfile(nav,true),'lite');
  adapter.features.add('shader-f16');
  adapter.requestDevice=async()=>{throw Error('denied')};
  assert.equal(await speechProfile(nav,true),'cpu');
  nav.gpu.requestAdapter=async()=>{throw Error('denied')};
  assert.equal(await speechProfile(nav,true),'cpu');
});

test('a stalled probe cannot block startup and a late device is released',async()=>{
  const {adapter,nav}=desktop();
  const pending=Promise.withResolvers();
  adapter.requestDevice=()=>pending.promise;
  assert.equal(await speechProfile(nav,true,5),'cpu');
  let released=0;
  pending.resolve({destroy:()=>released++});
  await pending.promise;
  assert.equal(released,1);
});

// Screen width is not a device class. A small desktop window is still a
// desktop, and iPadOS can report the same platform as a Mac.
export function handheld(nav) {
  const platform=nav.userAgentData?.platform ?? nav.platform ?? '';
  return nav.userAgentData?.mobile===true ||
    /Android|iPhone|iPad|iPod|Mobile|Windows Phone/i.test(nav.userAgent ?? '') ||
    /Android|iOS|iPad/i.test(platform) ||
    (/^Mac/i.test(nav.platform ?? '') && nav.maxTouchPoints>1);
}

// The same workgroup sizes and limits are used by the real encoder.
export function executionShape(adapter,half) {
  const {limits}=adapter;
  const wide=half && adapter.info?.vendor==='apple' &&
    limits.maxComputeWorkgroupStorageSize>=16384 &&
    limits.maxComputeWorkgroupSizeX>=320 && limits.maxComputeInvocationsPerWorkgroup>=320;
  return wide
    ? {batch:4,tile:64,lanes:320,windows:64,lookahead:true}
    : {batch:2,tile:32,lanes:256,windows:32,lookahead:false};
}

export function deviceOptions(lanes,half,size=0) {
  return {requiredFeatures:half?['shader-f16']:[],requiredLimits:{
    maxBufferSize:Math.max(size,268435456),maxStorageBufferBindingSize:Math.max(size,134217728),
    maxComputeWorkgroupSizeX:lanes,maxComputeInvocationsPerWorkgroup:lanes
  }};
}

export function hardware(adapter) {
  return Boolean(adapter && !adapter.info?.isFallbackAdapter && !adapter.isFallbackAdapter &&
    !/swiftshader|llvmpipe|software|microsoft basic render/i.test(adapter.info?.description ?? ''));
}

// The browser may expose WebGPU but deny a device or only expose software.
// Probe once, before any drag, explicit offline save or worker can fetch
// weights. TinyASR can still use a GPU without native half precision.
export async function speechProfile(nav,hasLargeModel,timeoutMs=1500) {
  let timer,expired=false;
  const probe=async()=>{
    const adapter=await nav.gpu.requestAdapter({powerPreference:'high-performance'});
    if(expired || !hardware(adapter))return 'cpu';
    if(!adapter.features.has('shader-f16'))return 'lite';
    const options=deviceOptions(executionShape(adapter,true).lanes,true);
    if(Object.entries(options.requiredLimits).some(([key,n])=>!(adapter.limits[key]>=n)) ||
        !(adapter.limits.maxComputeWorkgroupStorageSize>=16384))return 'lite';
    const device=await adapter.requestDevice(options);
    device.destroy();
    return 'desktop';
  };
  try {
    if(!nav?.gpu?.requestAdapter)return 'cpu';
    if(!hasLargeModel || handheld(nav) || (nav.deviceMemory && nav.deviceMemory<4) ||
        typeof Float16Array!=='function')return 'lite';
    return await Promise.race([probe(),new Promise(resolve=>{
      timer=setTimeout(()=>resolve('cpu'),timeoutMs);
    })]);
  } catch {return 'cpu';}
  finally {expired=true;clearTimeout(timer);}
}

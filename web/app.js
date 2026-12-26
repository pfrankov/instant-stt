import {languageName,mb,showExample,finishStartup,analytics} from './landing.js';
import { showResult } from './display.js';
import { recordVoice } from './microphone.js';
import { liveTranscript } from './live-transcript.js';
import { initSpeakers } from './speakers.js';
import { initQuality, identifyWindow } from './quality.js';
import { initReader, addWindow, addWaveform, resetReader, openReader, setTotal, finishReader } from './reader.js';
import { bytes, prepareRuntime } from './resource.js';
import { searchModelFor } from './search-models.js';
import { forgetSearchFiles, saveSearchFiles } from './search.js';
import { Transcriber, modelFor, forgetModel } from './transcriber.js';
import { fileModelState, preloadSpeech, prepareFileModels } from './file-models.js';
import { groupState } from './models.js';
import { locale } from './languages.js';
import { ui, strings } from './i18n.js';
import { examples } from './examples.js';
import { demoScore } from './demo-score.js';
import { clock, transcript, filename, processingRate } from './export.js';

const $ = id => document.getElementById(id);
const audio = $('audio');
const backend = $('backend');
const language = $('language');
const cue = document.querySelector('.drag-cue');
const progress = $('progress');
const transfer = $('transfer');
const downloadLight = $('downloadLight');
const voiceWork = $('voiceWork');
let engine, current, segments, complete, copyTimer, preparing, idleTimer;
let preloading, leaveTimer, filePlan, microphone;
let recordedFile;
// A drop or Home can supersede another one while the previous job unwinds.
let navigation = 0;

const speakers = initSpeakers(parts => {
  segments = parts;
  resetCopy();
}, () => {
  resetEngine();
  return refreshModel();
});

const score = demoScore();
const quality = initQuality({
  score,
  async alternatives(file,part,index,options) {
    const owner=recognizer();
    clearTimeout(idleTimer);
    try {
      return await owner.alternatives(file,part,index,options);
    } finally {
      if (engine===owner) releaseWhenIdle();
    }
  },
  replace({parts, stats}) {
    if (stats) showSummary(stats, parts);
    speakers.revise(parts);
  },
  refine(recording) {
    if (!current) transcribe(recording.file, {previous:recording});
  }
});
initReader(quality.edit);

const downloadSize = ({ loaded, total }) => strings.percent(loaded / total) + strings.of + mb(total);

function resetEngine() {
  clearTimeout(idleTimer);
  engine?.close();
  engine = null;
}

// Two successive word lookups can finish the same cached model load.
// Keep only the latest deadline so it cannot outlive the next file.
function releaseWhenIdle() {
  clearTimeout(idleTimer);
  if (engine && !current && !microphone) idleTimer = setTimeout(resetEngine, 60000);
}

function recognizer() {
  return engine ??= new Transcriber({ backend:backend.value, language:language.value });
}

function warmSpeech() {
  if (current || preparing || engine || microphone) return;
  const candidate = recognizer();
  releaseWhenIdle();
  const release = () => {
    if (engine === candidate && !current && !microphone) resetEngine();
  };
  // Do not postpone warming a shared speech pack for a different language's
  // word list. The transcription itself still requests and uses ranking.
  candidate.warmup({diarization:true,acousticOnly:true}).then(loaded => { if (!loaded) release(); }, release);
}

function cancelPreload() {
  clearTimeout(leaveTimer);
  preloading?.controller.abort();
  preloading = null;
}

// Consume the displayed cache check once. A change of tab can let
// another page populate the same IndexedDB, so recheck after a blur.
function takeMissing() {
  const plan = filePlan;
  filePlan = null;
  return plan?.code === language.value && plan.backend===backend.value ? plan.missing : undefined;
}
window.addEventListener('blur', () => { filePlan = null; });

// Drag events cross many nested elements. Keep one download set through
// those events and through a replacement of the current recording.
function preload(source) {
  clearTimeout(leaveTimer);
  if (preparing) return;
  if (preloading) {
    if (preloading.source !== 'recording') preloading.source = source;
    return;
  }
  const controller = new AbortController();
  const job = preloading = {controller, source};
  const code = language.value;
  preloadSpeech(code, controller.signal, {
    missing:takeMissing(),backend:backend.value,
    onSpeech() { if (!controller.signal.aborted) warmSpeech(); }
  }).finally(() => {
    if (preloading === job) preloading = null;
    // A cancelled gesture may have finished and saved some files.
    if (!preloading && !current && !preparing && code === language.value) {
      refreshModel();
      speakers.refreshCache();
    }
  });
}
window.addEventListener('pagehide', cancelPreload);
$('forgetSpeakers').addEventListener('click', cancelPreload);

const searchDetails = $('searchInfo').closest('details');
let savingSearch;
async function refreshSearchCache() {
  if (!searchDetails.open) return;
  const code = language.value;
  const model = searchModelFor(code);
  const state = model && await groupState(model.files);
  if (code !== language.value) return;
  $('searchInfo').textContent = model
    ? strings.searchInfo(mb(model.size).replace(' ', '\u00a0'), state) : strings.exactOnly;
  $('searchInfo').hidden = false;
  $('saveSearch').hidden = !model || state === 'saved';
  $('forgetSearch').hidden = !model || state === 'missing';
}
searchDetails.addEventListener('toggle', refreshSearchCache);
window.addEventListener('pagehide', () => savingSearch?.abort());
$('saveSearch').onclick = async () => {
  if (savingSearch) return savingSearch.abort();
  const model = searchModelFor(language.value);
  if (!model || current || preparing) return;
  const controller = savingSearch = new AbortController();
  $('saveSearch').textContent = strings.cancel;
  $('forgetSearch').disabled = true;
  try {
    await saveSearchFiles(model, controller.signal);
  } catch {
    // The cache controls still reflect the files that were actually saved.
  } finally {
    savingSearch = null;
    $('saveSearch').textContent = strings.saveSearch;
    $('forgetSearch').disabled = Boolean(preparing);
    await refreshSearchCache();
  }
};
$('forgetSearch').onclick = async () => {
  const model = searchModelFor(language.value);
  if (!model || current || preparing || savingSearch) return;
  $('forgetSearch').disabled = true;
  try {
    await forgetSearchFiles(model);
    await refreshModel();
  } catch {
    $('problem').hidden = false;
    $('problem').textContent = strings.forgetError;
  } finally {
    $('forgetSearch').disabled = false;
  }
};

async function refreshModel() {
  const code = language.value;
  const plan = filePlan = {code,backend:backend.value};
  refreshSearchCache();
  const spec = modelFor(code,plan.backend);
  const giga = spec.engine==='gigaam';
  const name=giga?'GigaAM v4':'TinyASR';
  // A busy IndexedDB must not hide the download offer. A click during
  // this check joins the normal verified load for the selected model.
  if(!preparing && !$('modelStatus').textContent.startsWith(name)){
    $('modelStatus').textContent=name;
    $('prepare').hidden=false;
  }
  language.title = languageName(code);
  language.classList.toggle('long', language.title.length > 10);
  showExample(code);
  $('package').textContent = [giga?spec.name:'TinyASR', mb(spec.archiveSize), spec.languages.map(languageName).join(', ')].join(' · ');
  $('modelSource').textContent=giga?'GigaAM v4':'TinyASR';
  $('modelSource').href=giga?'https://huggingface.co/ai-sage/GigaAM-v4':'https://github.com/dkaraush/tinyasr';
  const {speech, session, bytes, missing} = await fileModelState(code,plan.backend);
  if (code !== language.value || plan.backend!==backend.value || preparing) return;
  plan.missing = missing;
  const state=bytes ? mb(bytes) : session ? strings.session : strings.saved;
  $('modelStatus').textContent = name + ' · ' + state;
  $('prepare').hidden = !bytes;
  $('forget').hidden = Boolean(current) || speech === 'missing';
}

language.onchange = backend.onchange = () => {
  cancelPreload();
  savingSearch?.abort();
  resetEngine();
  $('problem').hidden = true;
  refreshModel();
};

$('prepare').onclick = async () => {
  if (preparing) return preparing.abort();
  preparing = new AbortController();
  $('problem').hidden = true;
  $('record').disabled = $('browse').disabled = $('example').disabled = language.disabled = backend.disabled = true;
  $('forgetSpeakers').disabled = $('forgetSearch').disabled = $('saveSearch').disabled = true;
  $('prepareLabel').textContent = strings.cancel;
  $('modelStatus').textContent = strings.connecting;
  const status = $('modelStatus');
  try {
    const downloading = prepareFileModels(language.value, preparing.signal, {
      missing:takeMissing(),backend:backend.value,
      onProgress(data) {
        if (data.type === 'download') {
          status.textContent = strings.downloadModels + ' · ' + downloadSize(data);
          status.style.setProperty('--received', data.loaded / data.total);
        } else {
          status.style.removeProperty('--received');
          status.textContent = strings.verifying;
        }
      }
    });
    // The explicit request has joined any transfers started by a drag.
    cancelPreload();
    const result = await downloading;
    if (result) {
      $('problem').textContent = {voice:strings.voiceCacheError,rank:strings.rankCacheError}[result];
      $('problem').hidden = false;
    }
  } catch (error) {
    if (error.name !== 'AbortError') {
      $('problem').textContent = message(error);
      $('problem').hidden = false;
    }
  } finally {
    status.style.removeProperty('--received');
    preparing = null;
    $('record').disabled = $('browse').disabled = $('example').disabled = language.disabled = backend.disabled = false;
    $('forgetSpeakers').disabled = $('saveSearch').disabled = false;
    $('forgetSearch').disabled = Boolean(savingSearch);
    $('prepareLabel').textContent = strings.prepare;
    await refreshModel();
    await speakers.refreshCache();
  }
};

$('forget').onclick = async () => {
  if (current || preparing) return;
  cancelPreload();
  resetEngine();
  $('forget').disabled = true;
  try {
    await forgetModel(language.value,backend.value);
    await refreshModel();
  } catch {
    $('problem').hidden = false;
    $('problem').textContent = strings.forgetError;
  } finally {
    $('forget').disabled = false;
  }
};
refreshModel();

function showEngine({ backend, fallback, cpuWorkers }) {
  $('engine').hidden = false;
  $('engine').textContent = backend === 'CPU'
    ? (fallback ? strings.gpuUnavailable : 'CPU · WASM')
    : backend;
  $('engine').title = [fallback, cpuWorkers > 1 ? strings.cpuThreads + cpuWorkers : ''].filter(Boolean).join(' · ');
}

function append(part) {
  segments.push(identifyWindow(part,segments.length));
  addWindow(part);
  if (!part.text) return;
  if (!$('waiting').hidden) {
    $('copy').disabled = $('save').disabled = false;
    $('waiting').hidden = true;
    $('waiting').textContent = strings.waiting;
  }
}

function showRate(audioSeconds, computeMs) {
  const value = processingRate(audioSeconds, computeMs, ui);
  const box = $('multiplier');
  box.hidden = !value;
  $('factor').textContent = value;
  box.classList.toggle('wide', value.length > 5);
  if (!value) {
    $('audioAmount').textContent = $('modelTime').textContent = '';
    return;
  }
  $('audioAmount').textContent = audioSeconds === 3600 ? strings.hour :
    audioSeconds < 60 ? strings.modelTime(audioSeconds * 1000) : clock(audioSeconds);
  $('modelTime').textContent = strings.modelTime(computeMs);
}

// Only phase changes belong in the live region. Keep fast counters readable
// on demand without repeatedly interrupting someone reading the transcript.
function setStatus(phase, detail = '') {
  if ($('phase').textContent !== phase) $('phase').textContent = phase;
  if ($('detail').textContent !== detail) $('detail').textContent = detail;
}

function endTransfer() {
  if (!downloadLight.hidden) downloadLight.hidden = true;
  if (!transfer.hidden) transfer.hidden = true;
}

function handleProgress(data, voiceProgress, pass) {
  if (data.type === 'download') {
    if (transfer.hidden) {
      transfer.hidden = false;
      if (!voiceProgress || voiceProgress.type === 'download') downloadLight.hidden = false;
    }
    progress.value = data.loaded / data.total;
    setStatus(strings.downloadSpeech);
    $('received').textContent = strings.percent(progress.value);
    $('transferSize').textContent = mb(data.loaded) + ' / ' + mb(data.total);
    return;
  }
  if (data.type === 'verifying' || data.type === 'loading') {
    endTransfer();
    progress.removeAttribute('value');
    setStatus(data.type === 'loading' ? strings.loading : data.cached ? strings.cached : strings.downloaded);
    return;
  }
  if (data.type === 'extracting') {
    setStatus(strings.extracting);
    return;
  }
  if (data.type === 'ready') {
    showEngine(data);
    pass.backend = data.backend;
    if (!pass.previous) setTotal(data.total);
    setStatus(pass.phase);
    if (data.total > 0) progress.value = 0;
    return;
  }
  if (data.type !== 'segment' && data.type !== 'recheck') return;
  if (data.backend && pass.backend !== data.backend) {
    showEngine(data);
    pass.backend = data.backend;
  }
  // Keep the first document readable until the replacement is complete.
  if (!pass.previous) {
    append(data);
    pass.words += data.words.length;
  }
  if (data.type==='segment' && !data.batchEnd && data.end < data.processedSeconds) return;
  const through = data.batchEnd ? data.processedSeconds : data.end;
  if (data.refinementProgress!=null) progress.value=data.refinementProgress;
  else if (data.total > 0) progress.value = Math.min(1, through / data.total);
  if (pass.lastComputeMs != null && data.computeMs - pass.lastComputeMs < 100) return;
  pass.lastComputeMs = data.computeMs;
  showRate(data.processedSeconds, data.computeMs);
  if (pass.words) $('statistics').textContent = statistics(pass.words);
  const done = data.total > 0 || data.refinementProgress!=null ? strings.percent(progress.value) : clock(through);
  setStatus(pass.phase, ' · ' + done);
  if (data.type==='segment')
    $('windowTime').textContent = data.total > 0 ? clock(through) + ' / ' + clock(data.total) : '';
}

function statistics(wordCount) {
  return languageName(language.value) + ' · ' + strings.wordCount(wordCount);
}

function message(error) {
  const reason = error.message || String(error);
  if (/160 ms/.test(reason)) return strings.tooShort;
  if (/no audio track/i.test(reason)) return strings.noAudioTrack;
  if (/unsupported (?:movie audio|audio codec)|audio codec: unsupported/i.test(reason)) return strings.videoCodec;
  if (/movie edit/i.test(reason)) return strings.videoEdit;
  if (/movie is too long/i.test(reason)) return strings.videoLength;
  if (/format|codec|audio track/i.test(reason)) return strings.format;
  if (/mono|stereo/i.test(reason)) return strings.channels;
  if (/SHA-256|model response/i.test(reason)) return strings.damaged;
  if (/JSPI/.test(reason)) return strings.jspi;
  if (/HTTPS.*localhost/i.test(reason)) return strings.insecure;
  if (/example(-en)?\.opus|worker\.js|runtime_bg\.wasm/.test(reason)) return strings.asset;
  if (/model download|fetch|network|load failed|timed out|timeout|internet/i.test(reason)) return strings.network;
  if (/worker/i.test(reason)) return strings.worker;
  return strings.general;
}

function startProcessing(file) {
  showRate(0, 0);
  $('notice').hidden = $('problem').hidden = $('engine').hidden = true;
  $('again').hidden = backend.disabled = true;
  $('stop').hidden = progress.hidden = false;
  progress.removeAttribute('value');
  setStatus(file ? strings.readAudio : strings.readExample);
  $('windowTime').textContent = '';
  $('result').classList.remove('replacing');
  $('result').classList.add('processing');
}

function showRecording(file) {
  if (file!==recordedFile) recordedFile=null;
  $('saveRecording').hidden=!recordedFile;
  quality.reset();
  speakers.reset();
  complete = false;
  segments = [];
  resetReader();
  resetCopy();
  $('text').lang = locale(language.value);
  language.disabled = $('forget').hidden = true;
  showResult(true);
  startProcessing(file);
  $('statistics').textContent = '';
  $('statistics').removeAttribute('title');
  $('copy').disabled = $('save').disabled = true;
  $('waiting').hidden = false;
  $('waiting').textContent = strings.waiting;
  $('filename').textContent = file?.name ?? examples[language.value].title;
  if (!file) {
    const extension = document.createElement('span');
    extension.textContent = '.opus';
    $('filename').append(extension);
  }
  $('filename').title = $('filename').textContent;
  if (recordedFile) {
    const started=new Date(recordedFile.lastModified);
    const time=document.createElement('time');
    time.dateTime=started.toISOString();
    time.textContent=' · '+started.toLocaleTimeString(ui,{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
    $('filename').replaceChildren(strings.recordingName,time);
  }
  $('filename').focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

function voiceStatus(event, duration) {
  const downloading = event?.type === 'download';
  const stage = downloading ? strings.voiceDownload : strings.detecting;
  const fraction = downloading ? event.loaded / event.total :
    event?.type === 'analyzing' ? event.processedSeconds / duration : undefined;
  const value = fraction == null ? '…' : strings.percent(Math.min(1, fraction));
  if ($('voicePhase').textContent !== stage) {
    $('voicePhase').textContent = stage;
    $('voiceShort').textContent = downloading ? strings.downloading : strings.speakers;
    voiceWork.title = stage;
  }
  if ($('voiceValue').textContent !== value) $('voiceValue').textContent = value;
}

function showSummary(data, parts, phase = data.improved ? strings.improved : strings.done) {
  showEngine(data);
  showRate(data.duration, data.computeMs);
  const length = document.createElement('span');
  length.className = 'full-length';
  length.textContent = ' · ' + clock(data.duration);
  $('phase').textContent = phase;
  $('detail').replaceChildren(length);
  const empty = parts.filter(s => !s.text).length;
  const words = parts.reduce((n,p)=>n+p.words.length,0);
  if (empty === parts.length) $('waiting').textContent = strings.noSpeech;
  else $('statistics').textContent = $('statistics').title = statistics(words) + (empty ? strings.empty + empty : '');
}

function finishText(data) {
  complete = true;
  finishReader(data.duration);
  showSummary(data, segments, strings.textReady);
  $('windowTime').textContent = '';
  progress.hidden = $('stop').hidden = true;
  $('again').hidden = voiceWork.hidden = false;
}

function stop() {
  const job = current;
  endTransfer();
  job?.controller.abort();
  return job?.finished;
}

async function transcribe(file, options = {}) {
  if (preparing || microphone) return;
  if (file?.size === 0) {
    if (preloading?.source !== 'recording') cancelPreload();
    const alert = $($('result').hidden ? 'problem' : 'notice');
    alert.textContent = strings.emptyFile;
    alert.hidden = false;
    return;
  }
  if (preloading) preloading.source = 'recording';
  filePlan = null;
  clearTimeout(leaveTimer);
  const request = ++navigation;
  if (current) await stop();
  if (request !== navigation) return;
  clearTimeout(idleTimer);
  current = { controller:options.controller ?? new AbortController() };
  current.finished = recognize(file, current.controller.signal, options);
}

// Give immediate feedback even when a movie index or a slow file takes
// time to open. Keep the old reader and URL until the first valid window.
function previewReplacement(file) {
  const title = $('filename');
  const previous = [...title.childNodes];
  const previousName = title.title;
  const phase = $('phase').textContent;
  const detail = [...$('detail').childNodes];
  speakers.suspend();
  quality.suspend();
  $('player').pause();
  if ($('jump').matches(':popover-open')) $('jump').hidePopover();
  $('again').hidden = $('notice').hidden = true;
  $('stop').hidden = false;
  $('result').classList.add('processing', 'replacing');
  title.textContent = title.title = file.name;
  setStatus(strings.readAudio);
  title.focus({ preventScroll:true });
  return () => {
    title.replaceChildren(...previous);
    title.title = previousName;
    $('phase').textContent = phase;
    $('detail').replaceChildren(...detail);
    speakers.resume();
  };
}

async function recognize(file, signal, {finish:finishLive, previous, input, liveMetrics}) {
  let restore, recognized, voiceProgress, playback, beforeLabels;
  // An uploaded file with the same name or bytes is still a user recording.
  const demo = !file || previous?.demo === true;
  const inputKind = previous?.input ?? input ?? (demo ? 'demo' : 'picker');
  const report = liveMetrics ?? analytics?.start(inputKind, Boolean(previous));
  const pass = {previous, words:0, phase:previous ? strings.improving : strings.transcribing};
  if (previous) {
    quality.suspend();
    startProcessing(file);
    $('stop').focus({preventScroll:true});
  } else if (file && !$('result').hidden && segments.some(s => s.text)) restore = previewReplacement(file);
  else showRecording(file);
  try {
    if (!file) {
      const [source] = await Promise.all([
        bytes(examples[language.value].file, signal), prepareRuntime(signal,modelFor(language.value,backend.value))
      ]);
      file = new File([source], $('filename').textContent, {type: 'audio/ogg'});
      signal.throwIfAborted();
      score.prepare(examples[language.value],source);
      setTotal(3600);
    }
    function accept() {
      if (!restore) return;
      showRecording(file);
      restore = null;
    }
    const callbacks = {
      onLiveTurns(turns) {
        if (!pass.words) return;
        beforeLabels=segments;
        speakers.preview(segments,turns);
      },
      onWaveform(block) {
        accept();
        addWaveform(block);
      },
      onAudio(recording, partialSeconds) {
        accept();
        playback=recording;
        openReader(recording, partialSeconds);
      },
      onSpeakerProgress(data) {
        voiceProgress = data;
        // Cached voice weights can reach the GPU before ASR has downloaded.
        if (data.type !== 'download' && !downloadLight.hidden) downloadLight.hidden = true;
        if (recognized) voiceStatus(data, recognized.duration);
      },
      onProgress(data) {
        accept();
        if (data.type === 'transcribed') {
          recognized = data;
          finishText(data);
          if (pass.words) quality.ready(file,segments,data,playback,demo,inputKind);
          voiceStatus(voiceProgress, data.duration);
          return;
        }
        handleProgress(data, voiceProgress, pass);
      }
    };
    // Run the whole file again. The player and speaker timeline already
    // describe this exact recording and can keep their current state.
    const result = await (finishLive ? finishLive(file,callbacks) : recognizer().transcribe(file, {
      signal, ...quality.options(demo), beam:previous ? 5 : 1, diarization:!previous,
      ...(previous ? {previousSegments:previous.parts,speakerTurns:speakers.turns,onProgress:callbacks.onProgress} : callbacks)
    }));
    if (previous) {
      signal.throwIfAborted();
      quality.improved(result);
      report?.('completed', result);
      return;
    }
    if (result.text) {
      speakers.ready(result.diarization, beforeLabels ?? segments);
      if (result.diarization?.speakerCount>1) beforeLabels=null;
      if (result.speakerError) {
        $('notice').textContent = strings.speakerFailure;
        $('notice').hidden = false;
      }
    }
    report?.('completed', result);
  } catch (error) {
    const stopped = error.name === 'AbortError';
    if (stopped && recognized) report?.('completed', recognized);
    else report?.(stopped ? 'cancelled' : 'failed');
    if (previous) {
      showSummary(previous.stats,previous.parts);
      if (!stopped) {
        $('notice').textContent = strings.improveFailed;
        $('notice').hidden = false;
      }
      return;
    }
    if (!stopped && !recognized) cancelPreload();
    if (stopped && recognized) return;
    if (restore) {
      if (!stopped) {
        $('notice').textContent = message(error) + strings.kept;
        $('notice').hidden = false;
      }
      return;
    }
    score.reset();
    showRate(0, 0);
    progress.hidden = true;
    endTransfer();
    setStatus(stopped ? strings.stopped : strings.failed);
    $('waiting').textContent = strings.retry;
    if (!stopped) {
      $('notice').hidden = false;
      $('notice').textContent = message(error);
    }
    if (segments.length) $('statistics').textContent = strings.partial(clock(segments.at(-1).end));
    if (pass.words) quality.ready(null,segments,undefined,playback,demo);
  } finally {
    const restoreFocus = previous && document.activeElement === $('stop');
    if (previous) {
      progress.hidden = true;
      endTransfer();
    }
    if (beforeLabels) speakers.revise(beforeLabels);
    $('windowTime').textContent = '';
    const skipFocused = document.activeElement === $('skipVoices');
    voiceWork.hidden = true;
    if (recognized) $('phase').textContent = strings.done;
    else if (restore) restore();
    else if (!previous) finishReader();
    $('result').classList.remove('processing', 'replacing');
    current = null;
    quality.resume();
    // Keep consecutive files fast, then free the model and WASM heaps.
    // The reader, waveform and audio URL are independent of the engine.
    releaseWhenIdle();
    $('stop').hidden = true;
    $('again').hidden = false;
    if (restoreFocus) $('improve').focus({preventScroll:true});
    if (skipFocused) ($('manageSpeakers').hidden ? $('again') : $('manageSpeakers')).focus({preventScroll:true});
  }
}

$('record').onclick = async () => {
  if (preparing || current || microphone) return;
  endDrag();
  language.disabled=backend.disabled=true;
  const controller=new AbortController();
  const missing=takeMissing();
  let finish,prime,liveMetrics;
  const finished=recordVoice(controller.signal,languageName(language.value),audio=>{
    clearTimeout(prime);
    clearTimeout(idleTimer);
    $('liveText').lang=locale(language.value);
    liveMetrics=analytics?.start('microphone');
    const live=liveTranscript(recognizer(),audio,{signal:controller.signal,...quality.options()},
      error=>message(error)===strings.network);
    finish=live.finish;
    return live.settle;
  });
  microphone={controller,finished};
  // A previously allowed mic normally opens within one 128 ms audio block.
  // Only prime downloads when permission is still pending after that.
  if (!missing || missing.size) prime=setTimeout(()=>{
    if(!controller.signal.aborted) preloadSpeech(language.value,controller.signal,{missing,recording:true,backend:backend.value});
  },128);
  const take=await finished;
  clearTimeout(prime);
  microphone=null;
  language.disabled=backend.disabled=false;
  if (!take || controller.signal.aborted) {
    liveMetrics?.(controller.signal.aborted ? 'cancelled' : 'failed');
    controller.abort();
    releaseWhenIdle();
    refreshModel();
    speakers.refreshCache();
    $('record').focus({preventScroll:true});
    return;
  }
  recordedFile=take.file;
  transcribe(take.file,{controller,finish,input:'microphone',liveMetrics});
  if (take.warning) {
    $('notice').textContent=take.warning;
    $('notice').hidden=false;
  }
};

function cancelRecording() {
  const take=microphone;
  take?.controller.abort();
  return take?.finished;
}
$('cancelRecording').onclick=cancelRecording;
window.addEventListener('pagehide',cancelRecording);

$('browse').onclick = () => {
  preload('picker');
  // Keep the browser's user activation. Never await a download here.
  audio.click();
};
audio.oncancel = () => {
  if (preloading?.source === 'picker') cancelPreload();
};
audio.onchange = () => {
  const file = audio.files[0];
  audio.value = '';
  if (file) transcribe(file);
};
$('example').onclick = () => transcribe();
$('example').addEventListener('pointerenter', warmSpeech);
$('example').addEventListener('focus', warmSpeech);
let entered = 0;
function endDrag() {
  entered = 0;
  cue.hidden = true;
  if (preloading?.source === 'drag') {
    // Some browsers briefly leave the page when the drop overlay appears.
    clearTimeout(leaveTimer);
    leaveTimer = setTimeout(cancelPreload, 500);
  }
}
function showDrag(event) {
  const transfer = event.dataTransfer;
  if (!transfer?.types.includes('Files')) return;
  event.preventDefault();
  if (microphone) {
    transfer.dropEffect='none';
    return;
  }
  if (event.type === 'dragenter') entered++;
  const multiple = Array.from(transfer.items).filter(item => item.kind === 'file').length > 1;
  const busy = Boolean(preparing);
  if (cue.hidden && !multiple && !busy) preload('drag');
  transfer.dropEffect = busy || multiple ? 'none' : 'copy';
  const title = busy ? strings.wait : multiple ? strings.chooseOne : strings.drop;
  if (cue.hidden || $('dropTitle').textContent !== title) {
    $('dropTitle').textContent = title;
    $('dropMessage').textContent = busy
      ? strings.canStop
      : multiple ? strings.oneAtATime : strings.onDrop(languageName(language.value), !$('result').hidden);
    cue.hidden = false;
  }
}
window.addEventListener('dragenter', showDrag, true);
window.addEventListener('dragover', showDrag, true);
window.addEventListener('dragleave', () => { if (--entered <= 0) endDrag(); });
window.addEventListener('dragend', endDrag);
window.addEventListener('blur', endDrag);
window.addEventListener('keydown', event => { if (event.key === 'Escape') endDrag(); });
window.addEventListener('drop', event => {
  endDrag();
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  if (preparing || microphone) return;
  openDrop(event.dataTransfer.files);
}, true);
function openDrop(files) {
  if (files.length === 1) {
    if (files[0].size && !preloading) preload('drag');
    transcribe(files[0],{input:'drop'});
  } else {
    const alert = $($('result').hidden ? 'problem' : 'notice');
    alert.textContent = strings.dropOne;
    alert.hidden = false;
  }
}
$('stop').onclick = $('skipVoices').onclick = event => {
  // A pointer click can blur the button in WebKit. Keep the action
  // focused so the completion handler can transfer focus to its successor.
  event.currentTarget.focus({ preventScroll:true });
  ++navigation;
  cancelPreload();
  stop();
};
$('home').onclick = $('again').onclick = async event => {
  const home = event.currentTarget.id === 'home';
  const request = ++navigation;
  endDrag();
  cancelPreload();
  preparing?.abort();
  if (microphone) await cancelRecording();
  if (current) await stop();
  if (request !== navigation) return;
  if (home) resetEngine();
  recordedFile=null;
  $('saveRecording').hidden=true;
  speakers.reset();
  quality.reset();
  showResult(false);
  showRate(0, 0);
  resetReader();
  resetCopy();
  segments = [];
  window.scrollTo(0, 0);
  backend.disabled = language.disabled = false;
  refreshModel();
  speakers.refreshCache();
  $('browse').focus({ preventScroll: true });
};

// A pending clipboard request may finish after another recording opens.
let copyVersion = 0;
function resetCopy() {
  copyVersion++;
  clearTimeout(copyTimer);
  const button = $('copy');
  button.classList.remove('copied');
  button.setAttribute('aria-label', strings.copyText);
  button.querySelector('span').textContent = strings.copy;
  $('copyStatus').textContent = '';
  if ($('notice').textContent === strings.clipboard) $('notice').hidden = true;
}

$('copy').onclick = async () => {
  resetCopy();
  const version = copyVersion;
  try {
    await navigator.clipboard.writeText(transcript(segments));
    if (version !== copyVersion) return;
    $('copy').classList.add('copied');
    $('copy').setAttribute('aria-label', strings.copied);
    $('copy').querySelector('span').textContent = strings.copied;
    $('copyStatus').textContent = strings.copied;
    copyTimer = setTimeout(resetCopy, 2000);
  } catch {
    if (version !== copyVersion) return;
    $('notice').hidden = false;
    $('notice').textContent = strings.clipboard;
  }
};

function download(blob,name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
$('saveRecording').onclick = () => {
  if (recordedFile) download(recordedFile,recordedFile.name);
};
$('save').onclick = () => {
  const text = transcript(segments);
  const blob = new Blob([text, '\n'], { type: 'text/plain;charset=utf-8' });
  download(blob,filename($('filename').title, !complete, ui));
};

finishStartup(openDrop);

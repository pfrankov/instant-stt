import { strings } from './i18n.js';
import { clock, parseTime } from './export.js';

const $ = id => document.getElementById(id);
const clamp = (n, max) => Math.max(0, Math.min(n, max));

// A container can omit the duration. In that case double the plotted range
// as needed, so the total work across all redraws stays linear in the input.
// Switch to the exact span when metadata or the final sample count arrives.
export function overview(windows, seconds, bins, prior, growing = false) {
  const duration = growing && seconds ? 2 ** Math.ceil(Math.log2(seconds)) : seconds;
  const data = prior?.duration === duration && prior.peaks.length === bins && prior.used <= windows.length
    ? prior : {
      duration, used:0, peaks:new Float32Array(bins), sums:new Float32Array(bins), counts:new Uint32Array(bins)
    };
  const { peaks, sums, counts } = data;
  for (; data.used < windows.length; data.used++) {
    const { start, end, levels } = windows[data.used];
    for (let i = 0; i < levels.length; i++) {
      const first = Math.floor((start + i / 10) / duration * bins);
      const after = Math.ceil(Math.min(end, start + (i + 1) / 10) / duration * bins);
      for (let bin = first; bin < after && bin < bins; bin++) {
        peaks[bin] = Math.max(levels[i], peaks[bin]);
        sums[bin] += levels[i];
        counts[bin]++;
      }
    }
  }
  return data;
}

// Both colors share a single path. Playback advances a clip over it.
function drawWave(windows, duration, prior, growing) {
  const wave = $('wave');
  const w = wave.clientWidth;
  if (!w) return;
  const capacity = Math.max(1, Math.floor(w / 3.25));
  const used = prior?.used;
  const data = overview(windows, duration, capacity, prior, growing);
  if (data === prior && data.used === used) return prior;
  const bins = data.duration ? Math.ceil(capacity * (duration / data.duration)) : capacity;
  const levels = new Float32Array(bins);
  const { peaks, sums, counts } = data;
  // The same plot should stay legible for five seconds and for five hours.
  // Spread short samples across their bins. Mix peak and mean on long files
  // so a single consonant does not mask the dynamics of the entire interval.
  let bottom = 255, top = 0;
  for (let i = 0; i < bins; i++) {
    if (!counts[i]) continue;
    levels[i] = peaks[i] * .48 + sums[i] / counts[i] * .52;
    bottom = Math.min(bottom, levels[i]);
    top = Math.max(top, levels[i]);
  }
  const floor = bottom * .75;
  const range = Math.max(1, top - floor);
  let path = '';
  for (let i = 0; i < bins; i++) {
    const half = Math.max(0, Math.round((levels[i] - floor) / range * 29));
    path += 'M' + (4 * i + 2) + ' ' + (32 - half) + 'v' + (2 * half || .1);
  }
  wave.setAttribute('viewBox', '0 0 ' + (4 * bins) + ' 64');
  $('waveBars').setAttribute('d', path);
  return data;
}

export function initPlayer(onPosition, adjacent, excerpt) {
  const media = $('player');
  const play = $('play');
  const rail = document.querySelector('.rail');
  const seek = $('seek');
  const clockButton = $('position');
  const jump = $('jump');
  const jumpAt = $('jumpAt');
  const jumpError = $('jumpError');
  const error = $('playError');
  const timeline = $('timeline');
  const controls = [play, $('back'), $('forward'), $('speed')];
  let url, duration = 0, total = 0, position = 0, lastLabel;
  let pendingSeek;
  let playing = false, frame = 0, previous = 0, paintTimer, dragging = false;
  let windows = [];

  let bins, growing = false;
  function paint() { bins = drawWave(windows, duration, bins, growing); }
  new ResizeObserver(paint).observe(rail);

  function indicate(t, action = 'tick') {
    position = clamp(t, duration);
    const label = clock(position);
    if (lastLabel !== label) {
      $('timeLabel').textContent = label;
      clockButton.setAttribute('aria-label', strings.goTo + ' · ' + label);
      seek.setAttribute('aria-valuetext', label + strings.of + clock(duration));
      lastLabel = label;
    }
    seek.value = position;
    rail.style.setProperty('--played', (duration ? 100 * position / duration : 0) + '%');
    onPosition(position, action);
  }

  // Some containers have inaccurate browser metadata. Use the decoded
  // sample count as soon as it is known, never scale word times by a ratio.
  function updateDuration() {
    const d = total || (Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0);
    const next = Math.max(d, windows.at(-1)?.end ?? 0);
    growing = next > d;
    if (duration === next) return;
    duration = next;
    clockButton.disabled = seek.disabled = !duration;
    seek.max = duration || 1;
    $('length').textContent = duration ? clock(duration) : '—:—';
    lastLabel = null;
    indicate(position);
  }

  function seekTo(t, action = 'seek') {
    if (!duration) return;
    const seconds = clamp(t, duration);
    if (!media.error && url) media.currentTime = seconds;
    if (!url) pendingSeek = seconds;
    indicate(seconds, action);
  }

  // Use the actual viewport, including the space left by a phone keyboard.
  function placeJump() {
    if (!jump.matches(':popover-open')) return;
    const {left,top,bottom} = clockButton.getBoundingClientRect();
    const view = window.visualViewport;
    const start = (view?.offsetTop ?? 0) + 8;
    const end = start + (view?.height ?? innerHeight) - 16;
    const height = jump.offsetHeight;
    const y = bottom + 8 + height <= end ? bottom + 8 : top - height - 8;
    jump.style.top = Math.max(start,Math.min(y,end - height)) + 'px';
    jump.style.left = Math.max(12,Math.min(left, innerWidth - jump.offsetWidth - 12)) + 'px';
  }
  function clearTimeError() {
    jumpError.hidden = true;
    jumpAt.removeAttribute('aria-invalid');
  }
  jump.onbeforetoggle = event => {
    if (event.newState !== 'open') return;
    clearTimeError();
    jumpAt.value = clock(position);
    // A toggle event can arrive after the first paint.
    requestAnimationFrame(placeJump);
  };
  jumpAt.onfocus = () => {
    placeJump();
    jumpAt.select();
  };
  window.addEventListener('resize', placeJump);
  window.visualViewport?.addEventListener('resize',placeJump);
  jumpAt.oninput = clearTimeError;
  jump.onsubmit = event => {
    event.preventDefault();
    const t = parseTime(jumpAt.value);
    if (t === null || t > duration) {
      jumpError.textContent = t === null ? strings.invalidTime : strings.pastEnd(clock(duration));
      jumpError.hidden = false;
      jumpAt.setAttribute('aria-invalid','true');
      jumpAt.focus();
      placeJump();
      return;
    }
    jump.hidePopover();
    clockButton.focus({preventScroll:true});
    seekTo(t);
  };

  function tick(now) {
    if (!playing || document.hidden) return;
    if (!dragging && now - previous >= 32) {
      previous = now;
      indicate(media.currentTime);
    }
    frame = requestAnimationFrame(tick);
  }

  function setPlaying(value) {
    playing = value;
    timeline.classList.toggle('playing', playing);
    play.title = playing ? strings.pause : strings.play;
    play.setAttribute('aria-label', play.title);
    cancelAnimationFrame(frame);
    if (playing) {
      indicate(media.currentTime, 'play');
      frame = requestAnimationFrame(tick);
    }
  }

  function unavailable() {
    if (!url) return;
    setPlaying(false);
    controls.forEach(b => { b.disabled = true; });
    error.textContent = strings.playbackFormat;
    error.hidden = false;
  }

  play.onclick = async () => {
    if (!media.paused) return media.pause();
    error.hidden = true;
    if (media.ended || (duration && position >= duration)) seekTo(0);
    const source = url;
    try {
      await media.play();
    } catch (e) {
      if (url !== source || e.name === 'AbortError') return;
      if (e.name === 'NotSupportedError') return unavailable();
      setPlaying(false);
      error.textContent = strings.playbackError;
      error.hidden = false;
    }
  };
  $('speed').onchange = () => { media.playbackRate = Number($('speed').value); };
  $('back').onclick = () => seekTo(position - 10);
  $('forward').onclick = () => seekTo(position + 10);
  media.onplay = () => setPlaying(true);
  media.onpause = () => setPlaying(false);
  media.onended = () => { setPlaying(false); indicate(duration, 'ended'); };
  media.onloadedmetadata = () => {
    controls.forEach(b => { b.disabled = false; });
    media.playbackRate = Number($('speed').value);
    updateDuration();
    if (pendingSeek != null) {
      seekTo(pendingSeek);
      pendingSeek = null;
    }
  };
  media.ondurationchange = () => { if (url) updateDuration(); };
  media.onerror = unavailable;
  media.onseeked = media.ontimeupdate = () => {
    if (url && !dragging && !media.seeking && !media.error && !media.ended) indicate(media.currentTime);
  };
  document.addEventListener('visibilitychange', () => {
    cancelAnimationFrame(frame);
    if (playing && !document.hidden) frame = requestAnimationFrame(tick);
  });
  document.addEventListener('keydown', event => {
    if (!url || timeline.closest('.replacing') || event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey ||
        event.target.closest('#text,input,button,select,textarea,[contenteditable]')) return;
    if (event.code === 'Space') {
      event.preventDefault();
      if (!event.repeat) play.click();
    }
  });

  function preview(t) {
    const box = rail.getBoundingClientRect();
    const half = Math.min(146, innerWidth * .42) + 9;
    const center = box.left + box.width * t / duration;
    $('hoverTime').style.left = Math.max(half, Math.min(innerWidth - half, center)) - box.left + 'px';
    $('previewTime').textContent = clock(t);
    $('previewWords').textContent = excerpt(t);
  }
  seek.onkeydown = event => {
    const next = adjacent(position, event.key);
    if (next == null) return;
    event.preventDefault();
    seekTo(next);
  };
  seek.oninput = () => {
    dragging = true;
    preview(Number(seek.value));
    indicate(Number(seek.value), 'seek');
  };
  seek.onchange = () => {
    dragging = false;
    seekTo(Number(seek.value));
  };
  seek.onpointercancel = () => {
    dragging = false;
    indicate(media.currentTime, 'seek');
  };
  seek.onpointermove = event => {
    if (!duration) return;
    const box = rail.getBoundingClientRect();
    const x = clamp(event.clientX - box.left, box.width);
    preview(duration * x / box.width);
  };

  function reset() {
    if (jump.matches(':popover-open')) jump.hidePopover();
    clearTimeout(paintTimer);
    paintTimer = null;
    cancelAnimationFrame(frame);
    setPlaying(false);
    if (url) {
      media.pause();
      media.removeAttribute('src');
      media.load();
      URL.revokeObjectURL(url);
      url = null;
    }
    windows = [];
    bins = null;
    growing = false;
    pendingSeek = null;
    total = position = duration = 0;
    lastLabel = null;
    dragging = false;
    controls.forEach(b => { b.disabled = true; });
    error.hidden = clockButton.disabled = seek.disabled = true;
    $('length').textContent = '—:—';
    $('previewTime').textContent = $('previewWords').textContent = '';
    indicate(0);
    $('waveBars').removeAttribute('d');
  }

  return {
    reset, seekTo,
    open(file, partialSeconds) {
      if (partialSeconds) {
        // A stopped movie only has a playable prefix. A decoder preview
        // may already contain later windows that have no playback audio.
        while (windows.at(-1)?.start >= partialSeconds) windows.pop();
        total = partialSeconds;
        updateDuration();
      }
      url = URL.createObjectURL(file);
      media.src = url;
    },
    duration(seconds) {
      total = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
      updateDuration();
    },
    add(part) {
      if (!windows.length && Number.isFinite(part.total) && part.total > 0) total = part.total;
      windows.push(part);
      updateDuration();
      if (!paintTimer) paintTimer = setTimeout(() => { paintTimer = null; paint(); }, windows.length === 1 ? 0 : 120);
    },
    finish(seconds) {
      total = seconds || total;
      updateDuration();
      clearTimeout(paintTimer);
      paintTimer = null;
      paint();
    }
  };
}

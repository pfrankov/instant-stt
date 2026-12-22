import { strings, ui } from './i18n.js';
import { clock } from './export.js';
import { atTime, cueIndex } from './timing.js';
import { initPlayer } from './player.js';
import { meaningful, searchModelFor } from './search-models.js';
import { createSearch } from './search.js';

const $ = id => document.getElementById(id);
const pane = $('text');
const query = $('query');
const find = document.querySelector('.find');
const toggle = $('searchAction');
const compact = matchMedia('(max-width: 930px)');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

let rows = [], hits = [], cursor = -1, pattern;
let model, status, restoreTime, viewingMatch = false, finished = false;
const semantic = createSearch(searchUpdate);
let current, spoken, tabStop, following = true;
let seconds = 0;
const player = initPlayer(sync, adjacent, excerpt);
let editWord;

export const needsReview = word => word.review && !word.reviewed && !word.corrected && !word.replacement;

export function nextReview(after) {
  let first, next;
  for (const item of rows) {
    for (const word of item.words) {
      if (!needsReview(word)) continue;
      first ??= {item,word};
      if (word.start < after) continue;
      if (word.suggestion) return review(item,word);
      next ??= {item,word};
    }
  }
  if (next) return review(next.item,next.word);
  if (first) review(first.item,first.word);
  function review(item,word) {
    if (pane.scrollHeight>pane.clientHeight) follow(false);
    const el = item.node.querySelector('[data-word="'+word.from+'"]');
    scrollToText(el,true);
    editWord(item,word);
  }
}

function excerpt(t) {
  const row = atTime(rows, t);
  if (!row?.words.length) return '';
  const index = Math.max(0, cueIndex(row.words, t));
  const first = Math.max(0, index - 2);
  const last = Math.min(row.words.length - 1, index + 3);
  return row.text.slice(row.words[first].from, row.words[last].to);
}

function arrangeSearch() {
  const expanded = toggle.getAttribute('aria-expanded') === 'true';
  toggle.hidden = !compact.matches || !rows.length;
  find.hidden = !rows.length || (compact.matches && !expanded);
  toggle.title = expanded ? strings.closeSearch : strings.search;
  toggle.setAttribute('aria-label',toggle.title);
}

function openSearch() {
  if (!rows.length) return;
  toggle.setAttribute('aria-expanded','true');
  arrangeSearch();
  query.focus({preventScroll:true});
  query.select();
}

function clearSearch() {
  query.focus({preventScroll:true});
  query.value = '';
  search();
}

function closeSearch() {
  clearSearch();
  toggle.setAttribute('aria-expanded','false');
  arrangeSearch();
  if (!toggle.hidden) toggle.focus({preventScroll:true});
}

function follow(value) {
  viewingMatch = false;
  following = value;
  $('follow').hidden = following || !rows.length;
}

function scrollToText(element, force = false, smooth = false) {
  if (!element) return;
  const view = pane.getBoundingClientRect();
  const rect = element.getBoundingClientRect();
  const height = Math.min(rect.height, view.height * .6);
  const top = rect.top - view.top;
  if (!force && top >= view.height * .11 && top + height <= view.height * .82) return;
  const offset = Math.max(0, (view.height - height) * .38);
  const distance = top - offset;
  // A distant seek must not animate through hundreds of paragraphs.
  const glide = smooth && !reduced.matches && Math.abs(distance) < view.height;
  pane.scrollTo({ top:pane.scrollTop + distance, behavior:glide ? 'smooth' : 'instant' });
}

function showWord(item, word, enabled) {
  if (!item || !word) return;
  // Search can split a word around a mark. Both parts refer to the same cue.
  for (const el of item.node.querySelectorAll('[data-word="' + word.from + '"]')) {
    el.classList.toggle('spoken', enabled);
  }
}

function sync(t, action) {
  seconds = t;
  const seek = action === 'seek' || action === 'word';
  if (seek) follow(true);
  const row = atTime(rows, seconds);
  const word = row && atTime(row.words, seconds);
  const changed = current !== row;
  if (!changed && word === spoken && !seek && action !== 'play') return;
  showWord(current, spoken, false);
  if (changed) {
    current?.row.classList.remove('target');
    row?.row.classList.add('target');
    if (row) focusStamp(row.stamp);
    current = row;
  }
  spoken = word;
  showWord(current, spoken, true);
  // The word is already under the pointer. Recentring the pane here
  // moves it away between the two clicks used to open the editor.
  if (!following || !row || action === 'word') return;
  const target = row.node.querySelector('.spoken') ?? row.row;
  scrollToText(target, changed || seek, action === 'tick');
}

function adjacent(t, key) {
  if (!rows.length) return;
  const index = Math.max(0, cueIndex(rows, t));
  const delta = { ArrowLeft:-1, ArrowRight:1, ArrowDown:-1, ArrowUp:1, Home:-rows.length,
    End:rows.length, PageUp:10, PageDown:-10 }[key];
  if (delta !== undefined) return rows[Math.max(0, Math.min(rows.length-1, index+delta))].start;
}

function render(item, hit) {
  const { node, words, text } = item;
  const frag = document.createDocumentFragment();
  const mark = hit && document.createElement('mark');
  if (mark) mark.className = 'current';
  let offset = 0;
  function add(to, word) {
    while (offset < to) {
      let parent = frag, limit = to;
      if (hit && offset < hit.start) limit = Math.min(limit, hit.start);
      else if (hit && offset < hit.stop) {
        if (!mark.parentNode) frag.append(mark);
        parent = mark;
        limit = Math.min(limit, hit.stop);
      }
      const s = text.slice(offset, limit);
      if (word) {
        const el = document.createElement('i');
        el.dataset.word = word.from;
        el.textContent = s;
        if (word === spoken) el.className = 'spoken';
        if (needsReview(word)) {
          el.classList.add('uncertain');
          el.title = strings.checkWord;
        }
        parent.append(el);
      } else parent.append(s);
      offset = limit;
    }
  }
  for (const word of words) {
    add(word.from);
    add(word.to, word);
  }
  add(text.length);
  node.replaceChildren(frag);
  return mark;
}

function unmark() {
  const hit = hits[cursor];
  if (!hit) return;
  hit.item.row.classList.remove('found');
  if (hit.start != null) render(hit.item);
}

function mark(hit) {
  hit.item.row.classList.add('found');
  return hit.start == null ? hit.item.row : render(hit.item, hit);
}

function selection() {
  const pending = status === 'waiting';
  const counter = hits.length ? (cursor+1) + ' / ' + hits.length :
    pending ? '…' : pattern ? strings.noHits : '';
  if ($('counter').textContent !== counter) $('counter').textContent = counter;
  $('prev').disabled = $('next').disabled = hits.length < 2;
  $('prev').hidden = $('next').hidden = hits.length < 2;
  $('clearQuery').hidden = !query.value;
  find.setAttribute('aria-busy', String(pending));
  const hint = pending ? strings.searchIndex : '';
  if ($('searchStatus').textContent !== hint) $('searchStatus').textContent = hint;
}

function move(to) {
  if (!hits.length) return;
  restoreTime = null;
  unmark();
  cursor = (to + hits.length) % hits.length;
  follow(false);
  viewingMatch = true;
  selection();
  scrollToText(mark(hits[cursor]), true);
}

function index(item) {
  item.matched = false;
  for (const match of item.text.matchAll(pattern)) {
    item.matched = true;
    hits.push({ item, start:match.index, stop:match.index + match[0].length });
  }
}

function searchUpdate(related) {
  status = 'ready';
  if (!related.length && restoreTime == null && !hits.some(hit => hit.start == null)) return selection();
  // Keep all occurrences in playback order. A later result can change
  // the count, but must not pull the reader away from their selection.
  const prior = hits[cursor];
  const next = hits.filter(hit => hit.start != null);
  for (const i of related) {
    const item = rows[i];
    if (!item.matched) next.push({item});
  }
  next.sort((a, b) => a.item.start - b.item.start);
  const position = restoreTime ?? prior?.item.start;
  // During regrouping a literal occurrence may be ready before the
  // previously selected paragraph has been re-encoded.
  let index = restoreTime == null ? next.indexOf(prior) : -1;
  if (index < 0 && position != null) {
    index = next.findIndex(({item}) => item.start <= position && position < item.end);
  }
  restoreTime = null;
  const same = index >= 0 && next[index].item === prior?.item;
  if (!same) unmark();
  hits = next;
  cursor = index;
  if (cursor < 0 && hits.length) return move(0);
  if (cursor >= 0 && !same) {
    const target = mark(hits[cursor]);
    if (viewingMatch) scrollToText(target);
  }
  selection();
}

function requestRelated(term, immediate = false) {
  const eligible = model && meaningful(term);
  if (eligible && rows.some(item => !item.matched)) {
    status = 'waiting';
    semantic.request(model, term, rows, {immediate});
  } else if (!term || status || eligible) {
    status = null;
    semantic.close();
  }
}

function search(event) {
  unmark();
  cursor = -1;
  hits = [];
  restoreTime = null;
  viewingMatch = false;
  const term = query.value.trim();
  pattern = term ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu') : null;
  if (pattern) rows.forEach(index);
  requestRelated(term, event?.inputType === 'insertFromPaste' || event?.type === 'compositionend' ||
    event?.data?.length > 1);
  if (hits.length) move(0);
  else selection();
}

// Keep the whole transcript one tab stop away from its toolbar. Arrow keys
// move between timestamps without tabbing through hundreds of buttons.
function focusStamp(stamp) {
  const focus = (el, index) => {
    el.tabIndex = index;
    const voice = el.parentNode?.querySelector('.speaker-name');
    if (voice) voice.tabIndex = index;
  };
  if (tabStop) focus(tabStop,-1);
  tabStop = stamp;
  focus(stamp,0);
}

export function addWaveform(block) {
  player.add(block);
}

export function addWindow(part) {
  if (part.backend === 'CPU' && rows.at(-1)?.backend === 'WebGPU' && !pattern) semantic.close();
  if (!part.text) return;
  const item = makeRow(part);
  rows.push(item);
  pane.append(item.row);
  if (rows.length === 1) arrangeSearch();
  if (!pattern && part.backend === 'WebGPU') semantic.extend(rows);
  if (pattern) {
    index(item);
    if (cursor < 0 && hits.length) move(0);
    if (status) semantic.request(model, query.value.trim(), rows, {append:true});
    else if (!item.matched) requestRelated(query.value.trim());
    selection();
  }
  // Fast GPUs can append dozens of paragraphs per second. Follow the
  // playhead even while recognizing, so a paused reader never jumps ahead.
  if (item.start <= seconds && seconds < item.end) sync(seconds, 'tick');
}

function makeRow(part) {
  const row = document.createElement('p');
  const stamp = document.createElement('button');
  const time = document.createElement('time');
  const line = document.createElement('span');
  const node = document.createElement('bdi');
  const item = { ...part, row, node, stamp, line };
  function focusWord(index,scroll=true) {
    const word=item.words[index];
    if (!word) { stamp.focus({preventScroll:true}); return; }
    const target=node.querySelector('[data-word="'+word.from+'"]');
    target.tabIndex=-1;
    target.setAttribute('role','button');
    target.setAttribute('aria-label',strings.checkWord+' · '+item.text.slice(word.from,word.to));
    target.focus({preventScroll:true});
    if (!scroll) return;
    if (pane.scrollHeight>pane.clientHeight) follow(false);
    scrollToText(target);
  }
  item.focusWord=focusWord;
  stamp.tabIndex = -1;
  stamp.onkeydown = event => {
    if (event.key==='ArrowRight' || event.key==='ArrowLeft') {
      event.preventDefault();
      focusWord(event.key==='ArrowRight'?0:item.words.length-1);
      return;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const next = rows[rows.indexOf(item) + (event.key === 'ArrowUp' ? -1 : 1)];
    if (!next) return;
    follow(false);
    focusStamp(next.stamp);
    next.stamp.focus({ preventScroll:true });
    scrollToText(next.stamp);
  };
  time.dateTime = 'PT' + part.start + 'S';
  time.textContent = clock(part.start);
  stamp.lang = ui;
  stamp.setAttribute('aria-label', strings.jump + time.textContent);
  stamp.setAttribute('aria-keyshortcuts','ArrowRight ArrowLeft ArrowDown ArrowUp');
  stamp.className = 'stamp';
  stamp.append(time);
  line.dir = 'auto';
  render(item);
  line.append(node);
  row.append(stamp, line);
  if (!tabStop) focusStamp(stamp);
  node.onkeydown=event=>{
    if (event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return;
    const i=item.words.findIndex(w=>w.from===Number(event.target.dataset.word));
    if (i<0) return;
    if (event.key==='Enter' || event.key===' ') editWord?.(item,item.words[i]);
    else if (event.key==='ArrowRight') focusWord(i+1);
    else if (event.key==='ArrowLeft') focusWord(i-1);
    else if (event.key==='Escape') focusWord(-1);
    else return;
    event.preventDefault();
  };
  row.addEventListener('click', event => {
    if (!event.target.closest('button') && !getSelection().isCollapsed) return;
    const start = event.target.dataset.word;
    const word = start != null && item.words.find(w => w.from === Number(start));
    if (word && (event.altKey || needsReview(word)) && editWord?.(item,word)) return;
    if (word) player.seekTo(word.start, 'word');
    else player.seekTo(item.start);
  });
  row.addEventListener('dblclick', event => {
    const word = item.words.find(w=>w.from===Number(event.target.dataset.word));
    if (word && editWord?.(item,word)) getSelection().removeAllRanges();
  });
  return item;
}

function updateSpeaker({ line, stamp }, part, edit) {
  const button = line.querySelector('.speaker-name');
  if (part.speakerName) {
    const name = button ?? document.createElement('button');
    name.className = 'speaker-name';
    name.dataset.speaker = part.speaker;
    name.style.setProperty('--voice', part.speaker - 1);
    name.tabIndex = stamp.tabIndex;
    name.lang = ui;
    name.dir = 'auto';
    name.title = edit ? strings.editTurn : '';
    name.setAttribute('aria-controls','speakers');
    name.setAttribute('aria-haspopup','dialog');
    name.textContent = part.speakerName;
    name.disabled = !edit;
    name.onclick = edit ? event => {
      event.stopPropagation();
      edit(part, name);
    } : null;
    if (!button) line.prepend(name);
  } else button?.remove();
}

// Speaker grouping can split or merge paragraphs, but most keep their
// exact clock and words. Patch those rows in place, including during edits.
export function replaceTranscript(parts, edit) {
  const top = !following && pane.getBoundingClientRect().top;
  const anchor = !following && rows.find(r => r.row.getBoundingClientRect().bottom >= top + 12);
  const offset = anchor && anchor.row.getBoundingClientRect().top - top;
  const priorHit = hits[cursor];
  const occurrence = priorHit?.start != null ? hits.slice(0, cursor).filter(h => h.start != null).length : -1;
  const active=document.activeElement;
  const focused=pane.contains(active) ? rows.find(item=>item.row.contains(active)) : null;
  const word=focused?.words.find(w=>w.from===Number(active.dataset.word));
  const prior = rows;
  let next = 0;
  unmark();
  showWord(current, spoken, false);
  current?.row.classList.remove('target');
  if (tabStop) tabStop.tabIndex = -1;
  rows = [];
  current = spoken = tabStop = null;
  for (const part of parts) {
    if (!part.text) continue;
    while (prior[next]?.start < part.start) prior[next++].row.remove();
    let item = prior[next];
    if (item && item.start === part.start && item.end === part.end && item.text === part.text) {
      // A second decode can agree on all letters but change their timing
      // and review state. Speaker-only regrouping keeps the existing DOM.
      if (item.words!==part.words) {
        const changed = item.words.length!==part.words.length || item.words.some((w,i)=>{
          const next=part.words[i];
          return w.from!==next.from || w.to!==next.to || Boolean(needsReview(w))!==Boolean(needsReview(next));
        });
        item.words=part.words;
        item.windowIndex=part.windowIndex;
        if (changed) render(item);
      }
      next++;
    } else {
      item = makeRow(part);
      pane.insertBefore(item.row, prior[next]?.row ?? null);
    }
    rows.push(item);
    if (!tabStop) focusStamp(item.stamp);
    updateSpeaker(item, part, edit);
  }
  while (next < prior.length) prior[next++].row.remove();
  if (pattern && (rows.length !== prior.length || rows.some((r, i) => r !== prior[i]))) {
    // Regrouping may split a matching paragraph. Restore it by playback
    // time instead of reusing an index from the old list.
    hits = [];
    rows.forEach(index);
    if (priorHit && priorHit.start == null) restoreTime = priorHit.item.start;
    cursor = priorHit ? hits.findIndex(h => h.item === priorHit.item && h.start === priorHit.start) : -1;
    if (cursor < 0 && hits.length) {
      // Splitting a speaker turn replaces its paragraph, not the occurrence
      // in the underlying recording. Ignore semantic rows in that ordinal.
      cursor = Math.max(0, Math.min(occurrence, hits.length - 1));
    }
    status = null;
    requestRelated(query.value.trim());
  }
  if (hits[cursor]) mark(hits[cursor]);
  selection();
  sync(seconds, 'finish');
  if (anchor) {
    const row = atTime(rows,anchor.start) ?? rows.find(r => r.start >= anchor.start) ?? rows.at(-1);
    if (row) pane.scrollTop += row.row.getBoundingClientRect().top - top - offset;
  }
  // The voice worker may finish while someone is already navigating the
  // transcript. Follow the same audio cue across a row split or merge.
  if (focused && rows.length) {
    const at=word?.start ?? focused.start;
    const item=atTime(rows,at) ?? rows.find(r=>r.start>=at) ?? rows.at(-1);
    focusStamp(item.stamp);
    if (word) item.focusWord(cueIndex(item.words,at),false);
    else {
      const name=active.matches('.speaker-name') && item.line.querySelector('.speaker-name:enabled');
      (name || item.stamp).focus({preventScroll:true});
    }
  }
}

export function renameSpeaker(id, name) {
  for (const el of pane.querySelectorAll('[data-speaker="' + id + '"]')) el.textContent = name;
}

export function visitSpeaker(seconds) {
  player.seekTo(seconds);
}

export function openReader(file, partialSeconds) {
  player.open(file, partialSeconds);
}

export function setTotal(duration) {
  player.duration(duration);
}

export function finishReader(duration) {
  finished = true;
  if (!pattern) semantic.extend(rows, true);
  player.finish(duration);
  sync(seconds, 'finish');
}

export function resetReader() {
  semantic.close();
  semantic.resume();
  finished = false;
  status = restoreTime = null;
  model = searchModelFor($('language').value);
  rows = [];
  hits = [];
  cursor = -1;
  pattern = current = spoken = tabStop = null;
  seconds = 0;
  pane.replaceChildren();
  query.value = '';
  toggle.setAttribute('aria-expanded','false');
  arrangeSearch();
  selection();
  follow(true);
  player.reset();
}

export function initReader(reviewWord) {
  editWord=reviewWord;
  // Lines reflow on rotation, when opening search or when a toolbar wraps.
  new ResizeObserver(() => {
    if (!pane.clientHeight) return;
    const found = hits[cursor]?.item;
    if (viewingMatch && found) scrollToText(found.node.querySelector('mark') ?? found.row, true);
    else if (following && current) scrollToText(current.node.querySelector('.spoken') ?? current.row, true);
  }).observe(pane);
  compact.addEventListener('change', () => {
    if (compact.matches && (query.value || find.contains(document.activeElement))) {
      toggle.setAttribute('aria-expanded','true');
    }
    arrangeSearch();
  });
  toggle.onclick = () => find.hidden ? openSearch() : closeSearch();
  $('clearQuery').onclick = clearSearch;
  document.addEventListener('keydown', event => {
    if (event.key !== '/' || !rows.length || pane.closest('.replacing') || event.defaultPrevented ||
        event.ctrlKey || event.metaKey || event.altKey ||
        event.target.closest('dialog,#speakers,input,select,textarea,[contenteditable]')) return;
    event.preventDefault();
    openSearch();
  });
  find.onkeydown = event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeSearch();
    }
  };
  query.addEventListener('focus', () => {
    if (!query.value) {
      semantic.prepare(model, rows);
      if (finished) semantic.extend(rows, true);
    }
  });
  query.addEventListener('input', event => { if (!event.isComposing) search(event); });
  query.addEventListener('compositionend', search);
  query.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); move(cursor + (event.shiftKey ? -1 : 1)); }
  });
  $('prev').onclick = () => move(cursor - 1);
  $('next').onclick = () => move(cursor + 1);
  window.addEventListener('online', () => {
    if (semantic.resume() && pattern) {
      requestRelated(query.value.trim(), true);
      selection();
    }
  });
  const detach = () => { if (pane.scrollHeight > pane.clientHeight) follow(false); };
  pane.addEventListener('wheel', detach, { passive:true });
  pane.addEventListener('touchmove', detach, { passive:true });
  pane.addEventListener('pointerdown', e => {
    if (e.target === pane || e.shiftKey) detach();
  });
  pane.addEventListener('pointermove', e => {
    if (e.buttons === 1 && !getSelection().isCollapsed) detach();
  });
  pane.addEventListener('keydown', e => {
    if (e.target !== pane || e.defaultPrevented) return;
    if (![' ','PageUp','PageDown','ArrowDown','ArrowUp','Home','End'].includes(e.key)) return;
    if (pane.scrollHeight <= pane.clientHeight) return;
    follow(false);
    // Leave selection and system shortcuts to the browser.
    if (e.ctrlKey || e.metaKey || e.altKey || e.key.startsWith('Arrow') || (e.shiftKey && e.key !== ' ')) return;
    // A pending native page scroll can resume after Follow and a resize,
    // displacing the active phrase. Keep page turns inside this pane.
    e.preventDefault();
    if (e.key === 'Home' || e.key === 'End') {
      pane.scrollTop = e.key === 'Home' ? 0 : pane.scrollHeight;
    } else {
      const direction = e.key === 'PageUp' || e.shiftKey ? -1 : 1;
      const top = direction * pane.clientHeight * 7 / 8;
      pane.scrollBy({ top, behavior:reduced.matches ? 'instant' : 'smooth' });
    }
  });
  $('follow').onclick = () => {
    follow(true);
    const item = current ?? rows.find(item => item.start >= seconds) ?? rows.at(-1);
    scrollToText(item?.node.querySelector('.spoken') ?? item?.row, true, true);
  };
}

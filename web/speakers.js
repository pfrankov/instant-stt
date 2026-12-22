import { labelSpeakers, speakerModelState, forgetSpeakerModels } from './transcriber.js';
import { replaceTranscript, renameSpeaker, visitSpeaker } from './reader.js';
import { clock, processingRate } from './export.js';
import { strings, ui } from './i18n.js';
import { maxSpeakers as speakerLimit } from './speaker-groups.js';

const $ = id => document.getElementById(id);
const manage = $('manageSpeakers'),
  panel = $('speakers'),
  count = $('speakerCount');
const list = $('speakerList'),
  visible = $('showSpeakers');
const forget = $('forgetSpeakers');
const turn = $('turnSpeaker');
export function initSpeakers(updateText, refreshModel) {
  let original, report, labeled, selected, anchor, locked, grouping;
  let roster = [];
  // Regrouping can change the meaning of any speaker number. Keep names per
  // grouping, even when the user switches back to the automatic result.
  const names = new Map();
  const corrections = new Map();
  const label = id => names.get(count.value)?.get(id) || strings.speaker(id);
  const showNames = () => visible.checked && roster.length > 1;

  function suspend() {
    if (panel.matches(':popover-open')) panel.hidePopover();
    locked = manage.disabled = true;
  }
  function resume() {
    locked = manage.disabled = false;
  }
  function reset() {
    suspend();
    original = report = labeled = anchor = grouping = null;
    names.clear();
    corrections.clear();
    roster = [];
    clearSelection();
    count.replaceChildren();
    list.replaceChildren();
    visible.checked = true;
    manage.hidden = true;
    manage.querySelector('span').textContent = '';
    $('speakerStatus').textContent = $('speakerTiming').textContent = '';
  }

  function render() {
    const parts = showNames() ? labeled : original;
    replaceTranscript(parts, edit);
    updateText(parts);
  }
  visible.onchange = render;
  manage.onclick = () => {
    anchor = null;
  };

  function position() {
    if (!panel.matches(':popover-open')) return;
    const box = anchor || manage.getBoundingClientRect();
    panel.style.maxHeight = Math.max(0, innerHeight - 20) + 'px';
    const left = box.left + (box.width - panel.offsetWidth) / 2;
    const top =
      box.bottom + 8 + panel.offsetHeight < innerHeight - 10
        ? box.bottom + 8
        : box.top - panel.offsetHeight - 8;
    panel.style.left = Math.max(10, Math.min(innerWidth - panel.offsetWidth - 10, left)) + 'px';
    panel.style.top = Math.max(10, Math.min(innerHeight - panel.offsetHeight - 10, top)) + 'px';
  }
  function clearSelection() {
    selected = null;
    $('turnEdit').hidden = true;
    turn.replaceChildren();
  }
  panel.onbeforetoggle = e => {
    if (e.newState === 'closed') clearSelection();
    else requestAnimationFrame(position);
  };
  addEventListener('resize', position);

  function edit(part, button) {
    if (locked) return;
    anchor = button.getBoundingClientRect();
    selected = labeled.indexOf(part);
    $('turnEdit').hidden = false;
    $('turnEdit').querySelector('span').textContent = strings.turnAt(clock(part.start));
    turn.replaceChildren(...roster.map(id => new Option(label(id), id)));
    if (roster.length < speakerLimit) turn.add(new Option(strings.newSpeaker, 'new'));
    turn.value = part.speaker;
    panel.showPopover();
    position();
    turn.focus({ preventScroll: true });
    list.querySelector('[data-id="' + part.speaker + '"]').scrollIntoView({ block: 'nearest' });
  }

  turn.onchange = () => {
    const adding = turn.value === 'new';
    let id = Number(turn.value);
    if (adding) {
      id = 1;
      while (roster.includes(id)) id++;
      names.get(count.value)?.delete(id);
    }
    const {start,end}=labeled[selected];
    const next=[];
    for (const span of corrections.get(count.value) ?? []) {
      if (span.end<=start || span.start>=end) next.push(span);
      else {
        if (span.start<start) next.push({...span,end:start});
        if (span.end>end) next.push({...span,start:end});
      }
    }
    next.push({start,end,speaker:id});
    corrections.set(count.value,next.sort((a,b)=>a.start-b.start));
    if (adding) clearSelection();
    else panel.hidePopover();
    layout();
    if (adding) list.querySelector('[data-id="' + id + '"]').focus();
  };

  function field(id, first) {
    const row = document.createElement('div');
    row.style.setProperty('--voice', id - 1);
    const input = document.createElement('input');
    input.dataset.id = id;
    input.autocomplete = 'off';
    input.maxLength = 48;
    input.dir = 'auto';
    input.placeholder = strings.speaker(id);
    input.setAttribute('aria-label', strings.renameSpeaker(input.placeholder));
    input.value = names.get(count.value)?.get(id) || '';
    const seek = document.createElement('button');
    seek.textContent = clock(first);
    const describe = () => {
      seek.title = strings.firstTurn(label(id), seek.textContent);
      seek.setAttribute('aria-label', seek.title);
    };
    describe();
    seek.onclick = () => {
      panel.hidePopover();
      visitSpeaker(first);
    };
    input.oninput = () => {
      if (!names.has(count.value)) names.set(count.value, new Map());
      names.get(count.value).set(id, input.value.trim());
      const name = label(id);
      describe();
      const option = turn.querySelector('[value="' + id + '"]');
      if (option) option.text = name;
      for (const row of labeled) if (row.speaker === id) row.speakerName = name;
      if (showNames()) {
        renameSpeaker(id, name);
        updateText(labeled);
      }
    };
    input.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        panel.hidePopover();
        const button = anchor && document.querySelector('#text [data-speaker="' + id + '"]');
        (button || manage).focus({ preventScroll: true });
      }
    };
    row.append(input, seek);
    return row;
  }

  function layout() {
    // A spelling change does not change the acoustic clusters.
    if (grouping?.choice!==count.value) {
      const {turns}=count.value ? report.regroup(Number(count.value)) : report;
      grouping={choice:count.value,turns};
    }
    const {turns}=grouping;
    labeled = labelSpeakers(original, turns, corrections.get(count.value));
    const first = new Map();
    for (const part of labeled) {
      if (!part.speaker) continue;
      part.speakerName = label(part.speaker);
      if (!first.has(part.speaker)) first.set(part.speaker, part.start);
    }
    // A backchannel may have activity but no independently recognized word.
    for (const turn of turns) if (!first.has(turn.speaker)) first.set(turn.speaker, turn.start);
    roster = [...first.keys()].sort((a, b) => a - b);
    list.replaceChildren(...roster.map(id => field(id, first.get(id))));
    list.scrollTop = 0;
    // The recording has multiple voices. Keep access to Auto even after
    // manually merging them into a single document or hiding their names.
    const summary = roster.length > 1 ? strings.detected(roster.length) : strings.speakers;
    $('speakerTitle').textContent = strings.participants + ' · ' + roster.length;
    manage.querySelector('span').textContent = summary;
    manage.hidden = false;
    $('speakerStatus').textContent = summary;
    render();
    position();
  }
  count.onchange = () => {
    clearSelection();
    layout();
  };

  // Only confirmed words reach this point. Keep copy and TXT aligned with
  // the visible names until the editable speaker groups are available.
  function preview(parts,turns) {
    const shown=labelSpeakers(parts,turns);
    for (const part of shown) if (part.speaker) part.speakerName=strings.speaker(part.speaker);
    replaceTranscript(shown);
    updateText(shown);
  }

  // Global grouping stabilizes only at EOF. A monologue keeps the original
  // paragraphs, timestamps, search state and export, with no speaker UI.
  function ready(result, parts) {
    if (!result || result.speakerCount < 2) return;
    report = result;
    original = parts;
    const { computeMs, duration, backend, speakerCount, maxSpeakers } = report;
    count.replaceChildren(new Option(strings.auto + ' (' + speakerCount + ')', ''));
    for (let i = 1; i <= maxSpeakers; i++) count.add(new Option(String(i)));
    $('speakerTiming').textContent = [
      strings.modelTime(computeMs),
      processingRate(duration, computeMs, ui),
      backend
    ]
      .filter(Boolean)
      .join(' · ');
    resume();
    layout();
  }

  const details = forget.closest('details');
  async function refreshCache() {
    if (details.open) forget.hidden = (await speakerModelState()) === 'missing';
  }
  details.addEventListener('toggle', refreshCache);
  forget.onclick = async () => {
    forget.disabled = true;
    try {
      await forgetSpeakerModels();
      await refreshCache();
      await refreshModel();
    } catch {
      $('problem').hidden = false;
      $('problem').textContent = strings.forgetError;
    } finally {
      forget.disabled = false;
    }
  };

  function revise(parts) {
    original=parts;
    if (report) layout();
    else {
      replaceTranscript(original);
      updateText(original);
    }
  }
  return { preview, ready, reset, suspend, resume, refreshCache, revise,
    get turns() { return grouping?.turns; } };
}

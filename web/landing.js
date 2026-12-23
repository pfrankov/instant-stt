// Render the translated page while a desktop browser checks its adapter.
// Only the application entry point imports this module, never the SDK.
import {importPreferences} from './profile.js';
import {initDisplay} from './display.js';
import {languageNames} from './languages.js';
import {localizePage,ui,strings} from './i18n.js';
import {examples} from './examples.js';
import {languages} from './catalog.js';

const $=id=>document.getElementById(id);
const language=$('language');
try { importPreferences(localStorage,document.documentElement); } catch { /* Storage is optional. */ }
localizePage();
initDisplay();

export const languageName = languageNames(ui);

const labels = languages.map(code => [code, languageName(code)])
  .sort((a, b) => a[1].localeCompare(b[1], ui));
for (const [value, label] of labels) {
  language.add(new Option(label, value, value === ui, value === ui));
}

export const mb = (bytes, maximumFractionDigits = 1) =>
  (bytes / 1e6).toLocaleString(ui, { maximumFractionDigits }) + strings.mb;

export function showExample(code) {
  const sample = examples[code];
  $('example').hidden = $('credits').hidden = !sample;
  $('about').textContent = sample ? strings.about : strings.models;
  if (!sample) return;
  const size = mb(sample.bytes, 2);
  $('bookTitle').lang = $('bookLink').lang = code;
  $('bookTitle').textContent = $('bookLink').textContent = sample.title;
  document.querySelector('.metadata').textContent = strings.hour + ' · ' + size;
  $('example').setAttribute('aria-label', [strings.example, sample.title, strings.hour, size].join(', '));
  $('bookLink').href = sample.source;
  $('readers').textContent = strings.credits[code];
}

showExample(ui);
$('modelStatus').textContent=strings.selectingModel;
$('prepare').hidden=false;
const controls=['browse','record','example','language','backend','prepare','openDictionary'];
for (const id of controls) $(id).disabled=true;

export function finishStartup(){
  for (const id of controls) $(id).disabled=false;
}

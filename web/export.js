export function clock(seconds) {
  const n = Math.max(0, Math.floor(seconds));
  const units = [Math.floor(n / 60) % 60, n % 60];
  if (n >= 3600) units.unshift(Math.floor(n / 3600));
  return units.map(v => String(v).padStart(2, '0')).join(':');
}

// Accept seconds or a clock reading. A two-part time can span more
// than an hour, for example 75:02 in a long interview.
export function parseTime(input) {
  const value = input.trim();
  if (!/^\d{1,8}(?::[0-5]\d){0,2}$/.test(value)) return null;
  return value.split(':').reduce((total,part) => total * 60 + Number(part), 0);
}

export function transcript(parts) {
  return parts.filter(s => s.text).map(s => {
    const line = s.speakerName ? s.speakerName + ' — ' + s.text.trim() : s.text;
    return `[${clock(s.start)}] ${line}`;
  }).join('\n');
}

export function filename(name, partial, ui) {
  const suffix = ui === 'ru' ? '-часть' : '-partial';
  return name.replace(/\.[^.]+$/, '') + (partial ? suffix : '') + '.txt';
}

// Compare audio duration with active model time. Round only for display so a
// very short recognition never divides by a rounded zero.
const rates = Object.fromEntries(['en', 'ru'].map(ui => [ui, [0, 1, 2].map(maximumFractionDigits =>
  new Intl.NumberFormat(ui, { maximumFractionDigits, useGrouping:true }))]));

export function rate(audioSeconds, milliseconds) {
  if (!(audioSeconds > 0 && milliseconds > 0)) return 0;
  const ratio = audioSeconds * 1000 / milliseconds;
  return Number.isFinite(ratio) ? ratio : 0;
}

export function processingRate(audioSeconds, milliseconds, ui) {
  const ratio = rate(audioSeconds, milliseconds);
  if (!ratio) return '';
  if (ratio < .01) return '<' + rates[ui][2].format(.01) + '×';
  const precision = ratio >= 10 ? 0 : ratio >= 1 ? 1 : 2;
  return rates[ui][precision].format(ratio) + '×';
}

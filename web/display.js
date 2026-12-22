import { lightField } from './light.js';

const system = matchMedia('(prefers-color-scheme: dark)');
const root = document.documentElement;
const radios = document.querySelectorAll('[name="theme"]');

// Change the page layout only when switching screens. A selector looking
// for hidden descendants of the root also runs when search controls change.
export function showResult(visible) {
  root.classList.toggle('has-result', visible);
  document.getElementById('choose').hidden = visible;
  document.getElementById('result').hidden = !visible;
}

// Lights in the sample thumbnail on the opening page.
function drawNight() {
  let seed = 557;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  function strokes(id, count, color, thickness, line) {
    const path = document.createElementNS('http://www.w3.org/2000/svg','path');
    path.setAttribute('d', Array.from({ length:count }, () => {
      const [x,y,w] = line();
      return 'M' + x.toFixed(1) + ' ' + y.toFixed(1) + 'h' + w.toFixed(1);
    }).join(''));
    path.setAttribute('stroke', color);
    path.setAttribute('stroke-width', thickness);
    path.setAttribute('stroke-linecap', 'round');
    document.getElementById(id).append(path);
  }
  strokes('stars',180,'#ffeada99',.65,() => [random()*880,random()*92,.28]);
  strokes('stars',57,'#fff8e8',1.1,() => [random()*880,random()*75,.3]);
  strokes('windows',100,'#ffdc92',1.3,() => [random()*207+217,random()*7+115,random()*2]);
  strokes('windows',125,'#ffe5b2',1,() => [random()*285+489,random()*5+121,random()*2]);
  strokes('ripples',290,'#a4b9ff6b',.85,() => [random()*880,137+random()*64,random()*23]);
  strokes('ripples',120,'#17206470',1.1,() => [random()*785,137+random()*64,random()*37]);
  strokes('ripples',94,'#ffdab9ce',1,() => {
    const y = random();
    return [444+(random()-.5)*(41+y*39)-12,138+y*62,random()*(29-y*21)+1];
  });
}

export function initDisplay() {
  const lights = lightField(document.getElementById('lights'));
  const redraw = () => {
    lights(root.dataset.theme ? root.dataset.theme === 'dark' : system.matches);
    document.querySelector('meta[name=theme-color]').content = getComputedStyle(root).backgroundColor;
  };
  for (const radio of radios) {
    radio.checked = radio.value === (root.dataset.theme || 'auto');
    radio.onchange = () => {
      if (radio.value === 'auto') delete root.dataset.theme;
      else root.dataset.theme = radio.value;
      try {
        if (radio.value === 'auto') localStorage.removeItem('instant-stt.theme');
        else localStorage.setItem('instant-stt.theme', radio.value);
      } catch { /* A private window may only keep the choice on this page. */ }
      redraw();
    };
  }
  system.addEventListener('change', redraw);
  drawNight();
  redraw();
}

// A low-resolution, smoothly varying light field. Evaluate the curved paths
// once per column, then mix the light falling at each pixel. No GPU adapter,
// image downloads, microphone or audio context are used by the illustration.
const { abs, sin, cos, min, max } = Math;
const falloff = Float32Array.from({length:4097}, (_,i) => Math.exp(-i / 400));
const glow = value => falloff[min(4096, Math.round(value * value * 400))];
const smooth = v => (v = max(0, min(1,v)), v*v*(3-2*v));
const exposure = Float32Array.from({length:4097}, (_,i) => 1 - Math.exp(-i/512));
const light = v => exposure[min(4096, Math.round(v*512))];

function paint(image, dark, t, pointer) {
  const { width, height, data } = image;
  const portrait = width < height;
  const mobile = portrait || width < 175;
  for (let i = 0; i < width; i++) {
    const x = (i+.5) / width * 2 - 1;
    const u = abs(x), left = x < 0, z = u - .78;
    const a = t + (left ? 0 : 2.3);
    const near = glow((x - pointer.x)*2.8);
    const drift = pointer.y * near * .14;
    const morning = .17*cos(a) + z*.38 + z*z*(left ? .96 : 2.1) + .11*sin(6*u+1.4+a) + drift;
    const sun = .23*sin(2.5*u + a*.71) + z*(-.84+.32*sin(a)) + z*z*1.55 - drift;
    const high = -.24 + .21*sin(4*u+a*.73) + .65*z - drift;
    const low = .27 + .21*sin(4.4*u+.7*a) + .22*z + drift;
    const soft = glow((u-.82)/.46), core = glow((u-.84)/.32);
    const fire = glow((u-.88)/.25);
    const edge = smooth((u-.06)/.59);
    for (let j = 0; j < height; j++) {
      const v = (j+.5)/height;
      const y = (v - .48) * 1.68;
      const haze = glow(y/.76)*smooth(v*6)*smooth((1-v)*7);
      let gain = haze * (.03 + edge);
      if (mobile) {
        // Protect the lines of copy on narrow screens, letting the lights
        // meet above and below the controls rather than across the lettering.
        gain *= .12 + .62*smooth((abs(y)-.19)*4) + .25*smooth((u-.8)*5);
      }
      let r, g, b;
      if (left) {
        const violet = .84*soft*glow((y-sun)/.39) + core*glow((y-high)/.19);
        const blue = soft*glow((y-morning)/.24);
        const rose = .67*fire*glow((y-high+.045)/.11);
        const cyan = core*(glow((y-morning-.067)/.14) + glow((y-low)/.16));
        const shine = fire*(glow((y-morning-.11)/.070) + glow((y-low-.045)/.063));
        r = violet*.22 + blue*.025 + rose*.92 + cyan*.09 + shine*.74;
        g = violet*.065 + blue*.19 + rose*.14 + cyan*.66 + shine;
        b = violet + blue + rose + cyan + shine;
      } else {
        const indigo = soft*glow((y-morning)/.36);
        const ice = core*(glow((y-low)/.28) + .91*glow((y-low-.08)/.1));
        const pink = soft*glow((y-sun-.12)/.17);
        const ruby = core*glow((y-sun)/.12) + .85*fire*glow((y-high)/.16);
        const gold = 1.44*fire*glow((y-sun+.056)/.074);
        const shine = 1.33*fire*glow((y-sun+.093)/.043);
        r = indigo*.41 + ice*.19 + pink*.96 + ruby + gold + shine;
        g = indigo*.065 + ice*.29 + pink*.06 + ruby*.042 + gold*.47 + shine;
        b = indigo + ice + pink*.68 + ruby*.22 + gold*.075 + shine*.59;
      }
      const p = (j*width + i)*4;
      const peak = max(r,g,b);
      const k = dark ? gain*.87 : .8;
      const scale = dark ? 255 : 255/max(.01,light(peak*k));
      data[p] = scale*light(r*k);
      data[p+1] = scale*light(g*k);
      data[p+2] = scale*light(b*k);
      data[p+3] = dark ? 255*min(1,peak*gain) : 229*light(peak*gain);
    }
  }
}

export function lightField(canvas) {
  const choose = document.getElementById('choose');
  const ctx = canvas.getContext('2d');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const pointer = {x:0,y:0};
  const aim = {x:0,y:0};
  let visible = false, last = 0, id, image, time = .25, dark;
  const moving = () => visible && !choose.hidden && !document.hidden && !reduced.matches &&
    !choose.classList.contains('capturing');

  function draw() {
    if (!image) return;
    paint(image, dark, time, pointer);
    ctx.putImageData(image, 0, 0);
  }
  function frame(now) {
    // The last queued frame can arrive before the intersection observer.
    if (!moving()) return;
    const dt = min(80, now - last);
    if (dt >= 39) {
      last = now;
      time += dt * .00045;
      const mix = 1 - Math.exp(-dt/270);
      pointer.x += (aim.x - pointer.x)*mix;
      pointer.y += (aim.y - pointer.y)*mix;
      draw();
    }
    id = requestAnimationFrame(frame);
  }
  function restart() {
    cancelAnimationFrame(id);
    last = performance.now();
    if (moving()) id = requestAnimationFrame(frame);
  }
  window.addEventListener('pointermove', e => {
    if (!moving()) return;
    aim.x = e.clientX / innerWidth * 2 - 1;
    aim.y = e.clientY / innerHeight * 2 - 1;
  }, {passive:true});
  document.addEventListener('visibilitychange',restart);
  reduced.addEventListener('change',restart);
  new MutationObserver(restart).observe(choose,{attributes:true,attributeFilter:['class','hidden']});
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    restart();
  }).observe(canvas);
  new ResizeObserver(([entry]) => {
    const {width:w,height:h} = entry.contentRect;
    if (!w || !h) {
      image = null;
      canvas.width = canvas.height = 0;
      return;
    }
    const scale = Math.min(.3, 268/w, 190/h);
    canvas.width = Math.max(1,Math.round(w*scale));
    canvas.height = Math.max(1,Math.round(h*scale));
    image = ctx.createImageData(canvas.width,canvas.height);
    draw();
  }).observe(canvas);
  return useDark => { dark = useDark; if (canvas.clientWidth) draw(); };
}

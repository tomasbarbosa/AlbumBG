/*
 * AlbumBG — animated ASCII room background for a website.
 *
 *   <script src="albumbg.js" data-image="assets/bg.jpg" defer></script>
 *
 * Creates a fixed, full-viewport canvas behind the page (z-index: -1).
 * The camera idles in the room, turns toward the doorway, dives through it
 * into the next (identical) room, turns back — and is exactly where it started.
 */
(() => {
'use strict';
const script = document.currentScript;
const ds = (script && script.dataset) || {};

const CFG = {
  image: ds.image || 'assets/bg.jpg',
  cell: Number(ds.cell) || 9,             // CSS px per ASCII cell
  loop: 14,                               // seconds, seamless
  ramp: ' .:-+=*#%@',                     // dark → bright glyphs
  // doorway in source image pixels (736×1308): opening rect + vanishing point
  door: { x0: 545, y0: 527, x1: 626, y1: 632, fx: 586, fy: 585 },
  depthScale: 0.3,                        // size of each nested room vs. the last
  levels: 6,
  maxYaw: 0.17, maxPitch: 0.05,           // radians the camera turns toward the door
  particles: Number(ds.particles) || 110,
  scroll: ds.scroll !== 'false',          // camera follows page scroll (else: plays on its own)
};
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

// ---------------------------------------------------------------- dom
const wrap = document.createElement('div');
wrap.setAttribute('aria-hidden', 'true');
wrap.style.cssText = 'position:fixed;inset:0;z-index:-1;pointer-events:none;background:#0b0302;overflow:hidden';
const glc = document.createElement('canvas');
const pc = document.createElement('canvas');
for (const c of [glc, pc]) { c.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block'; wrap.appendChild(c); }
const mount = () => document.body.prepend(wrap);
document.body ? mount() : addEventListener('DOMContentLoaded', mount);

const gl = glc.getContext('webgl2', { antialias: false, premultipliedAlpha: false });
if (!gl) { wrap.style.background = `#2a0705 url(${CFG.image}) center/cover`; return; }
const pctx = pc.getContext('2d');

// offscreen scene layers (one sample block per ASCII cell, mipmapped in the shader)
const SS = 3;
const mk = () => { const c = document.createElement('canvas'); return [c, c.getContext('2d')]; };
const [scene, sctx] = mk();
const [next, nctx] = mk();
const [nextM, mctx] = mk();

// ---------------------------------------------------------------- glyph atlas
const G = 64;
const atlas = document.createElement('canvas');
atlas.width = G * CFG.ramp.length; atlas.height = G;
{
  const a = atlas.getContext('2d');
  a.fillStyle = '#fff'; a.textAlign = 'center'; a.textBaseline = 'middle';
  a.font = `bold ${G * 0.9}px ui-monospace, "DejaVu Sans Mono", Menlo, monospace`;
  [...CFG.ramp].forEach((ch, i) => a.fillText(ch, i * G + G / 2, G / 2 + G * 0.04));
}

// ---------------------------------------------------------------- shader
// Per screen cell: build the camera ray, rotate it (yaw/pitch), project back
// onto the room image (a pure camera rotation is a homography), sample the
// colour, pick a glyph by brightness, tint it.
const VS = `#version 300 es
in vec2 p; out vec2 uv;
void main(){ uv = p*.5+.5; uv.y = 1.-uv.y; gl_Position = vec4(p,0,1); }`;
const FS = `#version 300 es
precision highp float;
in vec2 uv; out vec4 o;
uniform sampler2D scene, atlas;
uniform vec2 grid; uniform float nG, lod, t, aspect, yaw, pitch;
const float F = 1.6;   // focal length (≈ 64° vertical fov)
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7)))*43758.5453); }
vec2 look(vec2 s){                       // screen uv → scene uv through the rotated camera
  vec3 r = vec3((s.x*2.-1.)*aspect, s.y*2.-1., F);
  float cy = cos(yaw), sy = sin(yaw), cp = cos(pitch), sp = sin(pitch);
  r = vec3(r.x, cp*r.y + sp*r.z, -sp*r.y + cp*r.z);   // pitch
  r = vec3(cy*r.x + sy*r.z, r.y, -sy*r.x + cy*r.z);   // yaw
  vec2 q = r.xy / r.z * F;
  return vec2(q.x/aspect, q.y)*.5 + .5;
}
void main(){
  vec2 cell = floor(uv*grid);
  vec2 f = fract(uv*grid);
  vec3 c = textureLod(scene, clamp(look((cell+.5)/grid), 0., 1.), lod).rgb;
  c = pow(c, vec3(1.05));
  float L = dot(c, vec3(.299,.587,.114));
  float jitter = (hash(cell + floor(t*12.)) - .5) * .035;
  float g = clamp(floor((pow(L,.8)*1.15 + .08 + jitter) * nG), 1., nG-1.);
  float m = texture(atlas, vec2((g + f.x)/nG, f.y)).a;
  vec3 col = c * 2.3 + vec3(.06,.015,.0);
  col = mix(col, vec3(1.,.86,.7), smoothstep(.5,.95,L)*.45);
  float dot_ = smoothstep(.18,.0,length(f-.5)) * .35;
  vec3 res = vec3(.05,.012,.008) + c*.22 + col*m + c*dot_;
  vec2 q = uv-.5; res *= 1. - dot(q,q)*.6;
  o = vec4(res, 1.);
}`;
function sh(type, src){ const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; }
const prog = gl.createProgram();
gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
gl.linkProgram(prog); gl.useProgram(prog);
gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
const aLoc = gl.getAttribLocation(prog, 'p'); gl.enableVertexAttribArray(aLoc);
gl.vertexAttribPointer(aLoc, 2, gl.FLOAT, false, 0, 0);
function tex(unit, mip){
  const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}
const sceneTex = tex(0, true);
tex(1, false); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
const U = {}; for (const n of ['scene','atlas','grid','nG','lod','t','aspect','yaw','pitch']) U[n] = gl.getUniformLocation(prog, n);
gl.uniform1i(U.scene, 0); gl.uniform1i(U.atlas, 1);
gl.uniform1f(U.nG, CFG.ramp.length); gl.uniform1f(U.lod, Math.log2(SS));

// ---------------------------------------------------------------- sizing
let W = 0, H = 0, cols = 0, rows = 0, dpr = 1;
function resize(){
  dpr = Math.min(devicePixelRatio || 1, 2);
  const w = innerWidth, h = innerHeight;
  W = Math.round(w * dpr); H = Math.round(h * dpr);
  glc.width = pc.width = W; glc.height = pc.height = H;
  cols = Math.max(20, Math.round(w / CFG.cell)); rows = Math.max(20, Math.round(h / CFG.cell));
  for (const c of [scene, next, nextM]) { c.width = cols * SS; c.height = rows * SS; }
  gl.viewport(0, 0, W, H);
  gl.uniform2f(U.grid, cols, rows);
  gl.uniform1f(U.aspect, w / h);
  if (reduceMotion && img) frame(0);
}
addEventListener('resize', resize);

// ---------------------------------------------------------------- timeline
const clamp01 = x => Math.min(1, Math.max(0, x));
const smooth = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const easeInOut = x => x < .5 ? 4*x*x*x : 1 - Math.pow(-2*x + 2, 3) / 2;
const TAU = Math.PI * 2;
//  0.0–3.5  idle in the room
//  3.5–6.2  camera turns toward the doorway while starting to push in
//  6.0–9.4  dive through the doorway
//  8.4–10.8 next room opens up, camera turns back to the starting view
// 10.8–14   idle (identical to the start)
const dive = t => 0.12 * smooth(3.5, 6.2, t) + 0.88 * easeInOut(clamp01((t - 6.0) / 3.4));
const aim  = t => smooth(3.5, 6.2, t) * (1 - smooth(8.4, 10.8, t));   // 0 = room view, 1 = facing door
function sway(t){
  const w = TAU * t / CFG.loop;
  return { x: Math.sin(w) * 8 + Math.sin(w*2 + 1.3) * 3, y: Math.cos(w) * 5, r: Math.sin(w + .6) * 0.012 };
}

// ---------------------------------------------------------------- scene (room → doorway → next room …)
let amb = 0, vel = 0;                     // ambient clock (sway, particles), scroll velocity
let img = null, cam = { yaw: 0, pitch: 0, sx: 0, sy: 0 };
function drawScene(t){
  const SW = scene.width, SH = scene.height, iw = img.width, ih = img.height;
  const d = CFG.door, s = CFG.depthScale, sw = sway(amb);
  const u = dive(t), m = Math.pow(1 / s, u), p = aim(t);
  const k = Math.max(SW / iw, SH / ih) * 1.06 * m;     // image px → scene px

  // Where the camera centres, in image px. Zooming about the door keeps the door
  // fixed; `aim` pulls the centre onto the door. At the end of the dive (m = 1/s,
  // aim = 0) this equals the nested room's centre → identical to the start.
  const C0x = iw / 2 + sw.x, C0y = ih / 2 + sw.y;
  let cx = d.fx + (C0x - d.fx) / m, cy = d.fy + (C0y - d.fy) / m;
  cx += (d.fx - cx) * p; cy += (d.fy - cy) * p * 0.8;
  // keep the view inside the image (room level being viewed)
  const lvl = Math.floor(Math.log(m) / Math.log(1 / s) + 1e-6);
  const sl = Math.pow(s, lvl);                         // size of the room we're in
  const bx0 = d.fx + (0 - d.fx) * sl, bx1 = d.fx + (iw - d.fx) * sl;
  const by0 = d.fy + (0 - d.fy) * sl, by1 = d.fy + (ih - d.fy) * sl;
  const hw = SW / k / 2 * 1.04, hh = SH / k / 2 * 1.04;
  if (bx1 - bx0 > 2 * hw) cx = Math.min(bx1 - hw, Math.max(bx0 + hw, cx));
  if (by1 - by0 > 2 * hh) cy = Math.min(by1 - hh, Math.max(by0 + hh, cy));

  const camera = c => {
    c.setTransform(1,0,0,1,0,0);
    c.translate(SW/2, SH/2); c.rotate(sw.r); c.scale(k, k); c.translate(-cx, -cy);
    c.imageSmoothingQuality = 'high';
  };
  const deeper = c => { c.translate(d.fx, d.fy); c.scale(s, s); c.translate(-d.fx, -d.fy); };
  const clipDoor = c => { c.beginPath(); c.rect(d.x0, d.y0, d.x1 - d.x0, d.y1 - d.y0); c.clip(); };

  // next room (and its nested rooms) on its own layer
  nctx.save(); camera(nctx); nctx.drawImage(img, 0, 0); deeper(nctx);
  for (let i = 1; i < CFG.levels; i++) { nctx.drawImage(img, 0, 0); clipDoor(nctx); deeper(nctx); }
  nctx.restore();

  // this room, with the next one seen through the doorway
  sctx.save(); camera(sctx); sctx.drawImage(img, 0, 0); clipDoor(sctx);
  sctx.setTransform(1,0,0,1,0,0); sctx.drawImage(next, 0, 0); sctx.restore();

  // door position on the scene canvas (for the reveal and the camera turn)
  const dx = SW/2 + (d.fx - cx) * k, dy = SH/2 + (d.fy - cy) * k;

  // passing the threshold: the next room opens up around the doorway
  const reveal = clamp01((u - 0.45) / 0.55);
  if (reveal > 0) {
    const R = Math.hypot(SW, SH), r = reveal * reveal * R * 1.3;
    mctx.globalCompositeOperation = 'copy'; mctx.drawImage(next, 0, 0);
    mctx.globalCompositeOperation = 'destination-in';
    const g = mctx.createRadialGradient(dx, dy, Math.max(0, r - R * 0.3), dx, dy, Math.max(1, r));
    g.addColorStop(0, '#000'); g.addColorStop(1, reveal >= 1 ? '#000' : 'rgba(0,0,0,0)');
    mctx.fillStyle = g; mctx.fillRect(0, 0, SW, SH);
    mctx.globalCompositeOperation = 'source-over';
    sctx.drawImage(nextM, 0, 0);
  }
  // warm glow from the doorway during the dive
  const glow = Math.sin(Math.PI * u);
  if (glow > 0.001) {
    sctx.globalCompositeOperation = 'lighter';
    const rg = sctx.createRadialGradient(dx, dy, 0, dx, dy, SW * 0.9);
    rg.addColorStop(0, `rgba(255,140,90,${0.2 * glow})`); rg.addColorStop(1, 'rgba(0,0,0,0)');
    sctx.fillStyle = rg; sctx.fillRect(0, 0, SW, SH);
    sctx.globalCompositeOperation = 'source-over';
  }

  // camera rotation: turn toward whatever offset the pan couldn't remove
  const ndx = dx / SW * 2 - 1, ndy = dy / SH * 2 - 1, aspect = SW / SH;
  const ease = Math.sin(Math.PI * clamp01(p)) * 0.35 + p;  // a little overshoot feels like a head turn
  cam.yaw = Math.max(-CFG.maxYaw, Math.min(CFG.maxYaw, Math.atan(ndx * aspect / 1.6))) * Math.min(1, ease)
          + CFG.maxYaw * 0.55 * Math.sin(Math.PI * p) * Math.sign(ndx || 1);
  cam.pitch = Math.max(-CFG.maxPitch, Math.min(CFG.maxPitch, Math.atan(ndy / 1.6))) * Math.min(1, ease);
  cam.sx = sw.x; cam.sy = sw.y; cam.r = sw.r;
}

// ---------------------------------------------------------------- particles (floating glyphs)
function rnd(seed){ const x = Math.sin(seed * 9301 + 49297) * 233280; return x - Math.floor(x); }
const PCH = '#*+%/-=#*+';
const parts = Array.from({ length: CFG.particles }, (_, i) => ({
  x: rnd(i+1)*2-1, y: rnd(i+101)*2-1, z0: rnd(i+201),
  ch: PCH[Math.floor(rnd(i+301)*PCH.length)], spin: (rnd(i+401)-.5)*2, ph: rnd(i+501)*TAU, hot: rnd(i+601) < .18,
}));
function drawParticles(t){
  pctx.setTransform(1,0,0,1,0,0); pctx.clearRect(0, 0, W, H);
  const u = dive(t);
  const phase = amb / CFG.loop + 2 * u;               // drift + extra laps while diving
  const speed = Math.min(4, Math.abs(vel) * 6);
  const unit = Math.min(W, H);
  pctx.translate(W/2 - cam.yaw * W * 0.9, H/2 - cam.pitch * H * 0.9);
  pctx.rotate((cam.r || 0) * 1.5);
  pctx.textAlign = 'center'; pctx.textBaseline = 'middle';
  pctx.globalCompositeOperation = 'lighter';
  for (const p of parts) {
    const z = 1 - ((p.z0 + phase) % 1), zz = 0.06 + z;
    const sx = (p.x + Math.sin(amb*0.5 + p.ph)*0.03) / zz * W * 0.42 - cam.sx * 2 * dpr / zz;
    const sy = (p.y + Math.cos(amb*0.4 + p.ph)*0.03) / zz * H * 0.42 - cam.sy * 2 * dpr / zz;
    if (Math.abs(sx) > W*0.7 || Math.abs(sy) > H*0.7) continue;
    const a = clamp01((1 - z) * 2.2) * clamp01(z * 6) * (p.hot ? 1 : 0.6);
    if (a < 0.01) continue;
    const size = unit * 0.0085 / zz;
    pctx.save(); pctx.translate(sx, sy); pctx.rotate(p.spin * amb * 0.3);
    pctx.font = `bold ${size.toFixed(1)}px ui-monospace, "DejaVu Sans Mono", monospace`;
    pctx.shadowColor = p.hot ? 'rgba(255,170,120,.9)' : 'rgba(255,120,90,.6)';
    pctx.shadowBlur = Math.abs(z - 0.45) * 10 * dpr + (p.hot ? 12 : 4) * dpr;
    pctx.fillStyle = p.hot ? `rgba(255,214,180,${a})` : `rgba(240,150,120,${a})`;
    if (speed > 0.3) {
      pctx.globalAlpha = 0.25;
      for (let j = 1; j <= 3; j++) pctx.fillText(p.ch, -sx*0.03*j*speed, -sy*0.03*j*speed);
      pctx.globalAlpha = 1;
    }
    pctx.fillText(p.ch, 0, 0);
    pctx.restore();
  }
}

// ---------------------------------------------------------------- frame loop
function frame(t){
  t = ((t % CFG.loop) + CFG.loop) % CFG.loop;
  drawScene(t);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, sceneTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, scene);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.uniform1f(U.t, amb); gl.uniform1f(U.yaw, cam.yaw); gl.uniform1f(U.pitch, cam.pitch);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  drawParticles(t);
}
// scroll position (0 = top, 1 = bottom) → timeline; smoothed so it glides
const scrollT = () => {
  const max = document.documentElement.scrollHeight - innerHeight;
  return max > 0 ? clamp01(scrollY / max) * CFG.loop * 0.9999 : 0;
};
let t0 = performance.now(), cur = 0, last = t0;
function tick(now){
  const dt = Math.min(0.1, (now - last) / 1000); last = now;
  amb = (now - t0) / 1000;
  if (CFG.scroll) {
    const target = scrollT(), prev = cur;
    cur += (target - cur) * (1 - Math.exp(-dt * 6));   // inertia
    vel = (cur - prev) / Math.max(dt, 1e-3);
  } else { const prev = cur; cur = amb % CFG.loop; vel = dt ? (dive(cur) - dive(prev)) / dt * 3 : 0; }
  frame(cur);
  requestAnimationFrame(tick);
}

const im = new Image();
im.onload = () => { img = im; resize(); reduceMotion ? frame(0) : requestAnimationFrame(tick); };
im.src = CFG.image;

window.AlbumBG = { frame, config: CFG };
})();

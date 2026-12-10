/*
 * AlbumBG — animated ASCII room background for a website.
 *
 *   <script src="albumbg.js" data-image="assets/bg.jpg" defer></script>
 *
 * Creates a fixed, full-viewport canvas behind the page (z-index: -1).
 * Scrolling drives the camera: it idles in the room, turns toward the doorway,
 * walks through it into the next (identical) room and turns back — ending
 * exactly where it started.
 */
(() => {
'use strict';
const script = document.currentScript;
const ds = (script && script.dataset) || {};

// One preset per cover. `portal` is the opening the camera goes through (source
// image px); `pad` = edge strips mirrored to extend the picture past its borders.
const PRESETS = {
  sala: {
    image: 'assets/sala.jpg',
    portal: { shape: 'rect', x0: 545, y0: 527, x1: 626, y1: 632, open: 0, reveal: [0.05, 0.3] },
    pad: { left: 90, right: 76, top: 120, bottom: 160 },
    maxYaw: 0.14, maxPitch: 0.045, maxRoll: 0,
    lift: [.05, .012, .008], tint: [.06, .015, 0], hi: [1, .86, .7],     // shadows, colour push, highlights
    gain: 2.3, gamma: 1.05,
    glow: '255,140,90', part: '240,150,120', partHot: '255,214,180', partShadow: '255,140,100',
  },
  boca: {
    image: 'assets/boca.jpg',
    // mouth opening (ellipse); `open` = how much it opens as the camera arrives,
    // `reveal` = when (in walk progress 0–1) the cover inside fades in
    portal: { shape: 'ellipse', x0: 497, y0: 707, x1: 687, y1: 757, open: 1.6, reveal: [0.3, 0.62] },
    pad: { left: 140, right: 140, top: 140, bottom: 40 },
    maxYaw: 0.1, maxPitch: 0.11, maxRoll: 0.07,
    lift: [.006, .012, .035], tint: [0, .012, .045], hi: [.84, .97, 1],
    gain: 3.1, gamma: 0.85,
    glow: '90,190,255', part: '110,180,255', partHot: '215,245,255', partShadow: '90,200,255',
  },
};
const preset = PRESETS[ds.preset] || PRESETS.sala;
const CFG = Object.assign({}, preset, {
  image: ds.image || preset.image,
  cell: Number(ds.cell) || 9,             // CSS px per ASCII cell
  loop: 14,                               // timeline length (s) — whole page scroll
  ramp: ' .:-+=*#%@',                     // dark → bright glyphs
  particles: Number(ds.particles) || 110,
  scroll: ds.scroll !== 'false',          // camera follows page scroll (else: plays on its own)
});
// timeline (seconds within CFG.loop)
const TL = { turn0: 2.6, turn1: 6.2, walk0: 5.4, cross: 9.8, back1: 12.4 };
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

// Scene canvas: SS samples per ASCII cell (mipmapped down in the shader), and
// OS× larger than the screen so the camera can turn without running out of picture.
const SS = 3, OS = 1.45;
const scene = document.createElement('canvas');
const sctx = scene.getContext('2d');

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
// onto the room picture (a pure camera rotation is a homography), sample the
// colour, pick a glyph by brightness, tint it.
const VS = `#version 300 es
in vec2 p; out vec2 uv;
void main(){ uv = p*.5+.5; uv.y = 1.-uv.y; gl_Position = vec4(p,0,1); }`;
const FS = `#version 300 es
precision highp float;
in vec2 uv; out vec4 o;
uniform sampler2D scene, atlas;
uniform vec2 grid; uniform float nG, lod, t, aspect, yaw, pitch, roll, os;
uniform vec3 lift, tint, hi; uniform float gain, gamma;
// mouse trail: recent cursor points (xy in uv, z = strength 0–1), radius in cells
const int NT = 40;
uniform vec3 trail[NT]; uniform float trailR;
const float F = 1.6;   // focal length (≈ 64° vertical fov)
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7)))*43758.5453); }
vec2 look(vec2 s){                       // screen uv → scene uv through the rotated camera
  vec2 v = vec2((s.x*2.-1.)*aspect, s.y*2.-1.);
  float cr = cos(roll), sr = sin(roll);
  vec3 r = vec3(cr*v.x - sr*v.y, sr*v.x + cr*v.y, F);
  float cy = cos(yaw), sy = sin(yaw), cp = cos(pitch), sp = sin(pitch);
  r = vec3(r.x, cp*r.y + sp*r.z, -sp*r.y + cp*r.z);   // pitch
  r = vec3(cy*r.x + sy*r.z, r.y, -sy*r.x + cy*r.z);   // yaw
  vec2 q = r.xy / r.z * F;
  return vec2(q.x/aspect, q.y) / os * .5 + .5;
}
void main(){
  // characters are pushed away from the cursor's path, leaving an empty trail.
  // Distance to each segment of the path (not just its points) keeps it continuous.
  vec2 gp = uv*grid, dir = vec2(0.); float best = 0., hole = 0.;
  float R2 = trailR*trailR;
  for (int i = 0; i < NT; i++) {
    vec3 a = trail[i]; if (a.z <= 0.) continue;
    vec3 b = (i + 1 < NT && trail[i+1].z > 0.) ? trail[i+1] : a;
    vec2 A = a.xy*grid, ab = b.xy*grid - A;
    float L2 = dot(ab, ab);
    if (L2 > R2*64.) { ab = vec2(0.); L2 = 0.; }           // jump between strokes: no bridge
    float h = L2 > 0. ? clamp(dot(gp - A, ab) / L2, 0., 1.) : 0.;
    vec2 d = gp - (A + ab*h); float r2 = dot(d,d);
    if (r2 > R2*9.) continue;
    float s = mix(a.z, b.z, h);
    float w = exp(-r2/R2) * s;
    if (w > best) { best = w; dir = d / (sqrt(r2) + .6); }
    hole = max(hole, exp(-r2/(R2*.12)) * s);
  }
  vec2 disp = dir * best;
  gp -= disp * trailR * .6;
  vec2 cell = floor(gp);
  vec2 f = fract(gp);
  vec3 c = textureLod(scene, clamp(look((cell+.5)/grid), 0., 1.), lod).rgb;
  c = pow(c, vec3(gamma));
  float L = dot(c, vec3(.299,.587,.114));
  float jitter = (hash(cell + floor(t*12.)) - .5) * .035;
  float g = clamp(floor((pow(L,.8)*1.15 + .08 + jitter) * nG), 1., nG-1.);
  float m = texture(atlas, vec2((g + f.x)/nG, f.y)).a;
  vec3 col = c * gain + tint;
  col = mix(col, hi, smoothstep(.5,.95,L)*.45);
  float dot_ = smoothstep(.18,.0,length(f-.5)) * .35;
  float keep = 1. - smoothstep(.45, .9, hole);
  vec3 res = lift + (c*.22 + col*m + c*dot_) * keep;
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
const U = {}; for (const n of ['scene','atlas','grid','nG','lod','t','aspect','yaw','pitch','roll','os','lift','tint','hi','gain','gamma','trail','trailR']) U[n] = gl.getUniformLocation(prog, n);
gl.uniform1i(U.scene, 0); gl.uniform1i(U.atlas, 1);
gl.uniform1f(U.nG, CFG.ramp.length); gl.uniform1f(U.lod, Math.log2(SS)); gl.uniform1f(U.os, OS);
gl.uniform3fv(U.lift, CFG.lift); gl.uniform3fv(U.tint, CFG.tint); gl.uniform3fv(U.hi, CFG.hi); gl.uniform1f(U.gain, CFG.gain); gl.uniform1f(U.gamma, CFG.gamma);

// ---------------------------------------------------------------- room picture, extended past its borders
// The camera turns and the screen is wider than the picture, so the room is
// extended by mirroring thin strips of wall / ceiling / sand back and forth.
let room = null, iw = 0, ih = 0, PX = 0, PY = 0;
function buildRoom(img){
  iw = img.width; ih = img.height;
  PX = Math.round(iw * 0.9); PY = Math.round(ih * 0.6);
  const RW = iw + 2 * PX, RH = ih + 2 * PY;
  const src = document.createElement('canvas'); src.width = iw; src.height = ih;
  const s2 = src.getContext('2d'); s2.drawImage(img, 0, 0);
  const sd = s2.getImageData(0, 0, iw, ih).data;
  room = document.createElement('canvas'); room.width = RW; room.height = RH;
  const r2 = room.getContext('2d'), out = r2.createImageData(RW, RH), od = out.data;
  const pp = (v, n) => { const m = v % (2 * n); return m < n ? m : 2 * n - 1 - m; };   // ping-pong
  const P = CFG.pad;
  const mapX = x => x < 0 ? pp(-x - 1, P.left) : x >= iw ? iw - 1 - pp(x - iw, P.right) : x;
  const mapY = y => y < 0 ? pp(-y - 1, P.top) : y >= ih ? ih - 1 - pp(y - ih, P.bottom) : y;
  const mx = new Int32Array(RW); for (let x = 0; x < RW; x++) mx[x] = mapX(x - PX);
  for (let y = 0; y < RH; y++) {
    const sy = mapY(y - PY) * iw, row = y * RW;
    for (let x = 0; x < RW; x++) {
      const si = (sy + mx[x]) * 4, oi = (row + x) * 4;
      od[oi] = sd[si]; od[oi+1] = sd[si+1]; od[oi+2] = sd[si+2]; od[oi+3] = 255;
    }
  }
  r2.putImageData(out, 0, 0);
}

// ---------------------------------------------------------------- sizing
let W = 0, H = 0, cols = 0, rows = 0, dpr = 1, aspect = 1;
function resize(){
  dpr = Math.min(devicePixelRatio || 1, 2);
  const w = innerWidth, h = innerHeight;
  W = Math.round(w * dpr); H = Math.round(h * dpr); aspect = w / h;
  glc.width = pc.width = W; glc.height = pc.height = H;
  cols = Math.max(20, Math.round(w / CFG.cell)); rows = Math.max(20, Math.round(h / CFG.cell));
  scene.width = Math.round(cols * SS * OS); scene.height = Math.round(rows * SS * OS);
  gl.viewport(0, 0, W, H);
  gl.uniform2f(U.grid, cols, rows);
  gl.uniform1f(U.aspect, aspect);
  if (reduceMotion && room) frame(0);
}
addEventListener('resize', resize);

// ---------------------------------------------------------------- timeline
const clamp01 = x => Math.min(1, Math.max(0, x));
const smooth = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const easeInOut = x => x < .5 ? 4*x*x*x : 1 - Math.pow(-2*x + 2, 3) / 2;
const TAU = Math.PI * 2;
//  0 → turn0    idle in the room
//  turn0→turn1  camera turns toward the doorway and starts to lean in
//  walk0→cross  walks into the doorway until it fills the screen
//  cross        the next room (seen through the door) is now exactly the start view
//  cross→back1  camera turns back; from back1 on it's identical to the start
const walk = t => 0.1 * smooth(TL.turn0, TL.turn1, t) + 0.9 * easeInOut(clamp01((t - TL.walk0) / (TL.cross - TL.walk0)));
const turn = t => t < TL.cross ? smooth(TL.turn0, TL.turn1, t) : 1 - smooth(TL.cross, TL.back1, t);
function sway(t){
  const w = TAU * t / CFG.loop;
  return { x: Math.sin(w) * 8 + Math.sin(w*2 + 1.3) * 3, y: Math.cos(w) * 5, r: Math.sin(w + .6) * 0.01 };
}

// ---------------------------------------------------------------- scene
// ---------------------------------------------------------------- mouse trail
const NT = 40, TRAIL_LIFE = 1.4;                       // points kept, seconds until a point fades
const trailPts = [];                                   // {x, y (uv), t}
const trailBuf = new Float32Array(NT * 3);
addEventListener('pointermove', e => {
  if (e.pointerType === 'touch') return;
  const x = e.clientX / innerWidth, y = e.clientY / innerHeight, last = trailPts[trailPts.length - 1];
  // interpolate so fast moves still leave a continuous path
  const steps = last ? Math.min(8, Math.ceil(Math.hypot((x - last.x) * innerWidth, (y - last.y) * innerHeight) / 14)) : 1;
  const now = performance.now() / 1000;
  for (let i = 1; i <= steps; i++) {
    const a = i / steps;
    trailPts.push(last ? { x: last.x + (x - last.x) * a, y: last.y + (y - last.y) * a, t: now } : { x, y, t: now });
  }
  while (trailPts.length > NT) trailPts.shift();
}, { passive: true });
function uploadTrail(){
  const now = performance.now() / 1000;
  while (trailPts.length && now - trailPts[0].t > TRAIL_LIFE) trailPts.shift();
  trailBuf.fill(0);
  trailPts.forEach((p, i) => {
    const age = (now - p.t) / TRAIL_LIFE;
    trailBuf[i*3] = p.x; trailBuf[i*3+1] = p.y; trailBuf[i*3+2] = Math.pow(1 - age, 1.5);
  });
  gl.uniform3fv(U.trail, trailBuf);
  gl.uniform1f(U.trailR, Math.max(2.5, Math.min(cols, rows) * 0.035));   // radius in cells
}

let amb = 0, vel = 0;                     // ambient clock (sway, particles), scroll velocity
const cam = { yaw: 0, pitch: 0, roll: 0, sx: 0, sy: 0, r: 0, walk: 0 };
function drawScene(t){
  const SW = scene.width, SH = scene.height;            // scene canvas (with overscan)
  const vw = SW / OS, vh = SH / OS;                     // the part that is on screen at rest
  const d = CFG.portal, sw = sway(amb);
  const ox = (d.x0 + d.x1) / 2 + PX, oy = (d.y0 + d.y1) / 2 + PY;   // portal centre (room px)
  const C0x = PX + iw / 2 + sw.x, C0y = PY + ih / 2 + sw.y;         // start-view centre
  const k0 = Math.max(vw / iw, vh / ih) * 1.04;                     // start-view scale (cover)

  // camera turn (applied in the shader): aim at the portal, limited per preset
  const tr = turn(t);
  const nx = (ox - C0x) * k0 / (vw / 2), ny = (oy - C0y) * k0 / (vh / 2);
  const lim = (v, m) => Math.max(-m, Math.min(m, v));
  const yaw = lim(Math.atan(nx * aspect / 1.6), CFG.maxYaw) * tr;
  const pitch = lim(Math.atan(ny / 1.6), CFG.maxPitch) * tr;
  cam.yaw = yaw; cam.pitch = pitch; cam.roll = CFG.maxRoll * tr * (nx >= 0 ? 1 : -1);
  cam.sx = sw.x; cam.sy = sw.y; cam.r = sw.r;
  // where on the scene canvas the screen centre looks after that turn
  const lx = SW / 2 + Math.tan(yaw) * 1.6 / aspect / OS * SW / 2;
  const ly = SH / 2 + Math.tan(pitch) * 1.6 / OS * SH / 2;

  sctx.setTransform(1,0,0,1,0,0);
  sctx.imageSmoothingQuality = 'high';

  if (t < TL.cross) {
    // ---- walking toward / into the doorway
    // portal size; a mouth opens up as the camera arrives
    const u = walk(t);
    const ow = d.x1 - d.x0, oh = (d.y1 - d.y0) * (1 + d.open * smooth(d.reveal[0], 0.85, u));
    const inside = smooth(d.reveal[0], d.reveal[1], u);   // 0 = the picture as it is, 1 = next cover visible
    const ohEnd = (d.y1 - d.y0) * (1 + d.open);
    // how much of the scene canvas a portal of radii (a, b) px covers: ≥ 1 = all of it
    const cover = (a, b) => d.shape === 'ellipse'
      ? 1 / Math.hypot(SW / 2 / a, SH / 2 / b)
      : Math.min(a / (SW / 2), b / (SH / 2));
    // zoom at which the (fully open) portal covers the whole scene canvas
    const mEnd = 1.04 / cover(ow / 2 * k0, ohEnd / 2 * k0);
    const m = Math.pow(mEnd, u), k = k0 * m;
    // camera centre: pulled onto the portal as it turns, portal kept on the look point;
    // (1-p)/m makes the portal approach monotonically — never drifts back
    const p = smooth(TL.turn0, TL.turn1, t);
    const Tx = ox - (lx - SW / 2) / k, Ty = oy - (ly - SH / 2) / k;
    const cx = Tx + (C0x - Tx) * (1 - p) / m, cy = Ty + (C0y - Ty) * (1 - p) / m;
    const portalPath = (c, x, y, a, b) => {
      c.beginPath();
      if (d.shape === 'ellipse') c.ellipse(x, y, a, b, 0, 0, TAU); else c.rect(x - a, y - b, 2 * a, 2 * b);
    };

    sctx.save();
    sctx.translate(SW/2, SH/2); sctx.rotate(sw.r); sctx.scale(k, k); sctx.translate(-cx, -cy);
    sctx.drawImage(room, 0, 0);
    sctx.restore();
    // portal on the scene canvas
    const dsx = SW/2 + (ox - cx) * k, dsy = SH/2 + (oy - cy) * k;
    const dsw = ow * k, dsh = oh * k;
    // the next picture, seen through the portal. It grows slower than the portal
    // (it's farther away) and reaches exactly the start view (scale k0, centred
    // on the look point) at the moment the portal fills the screen.
    const rho = clamp01(cover(dsw / 2, dsh / 2) / 1.04);
    const q = Math.pow(rho, 0.55);
    const nk = k0 * q;
    sctx.save();
    portalPath(sctx, dsx, dsy, dsw / 2, dsh / 2); sctx.clip();
    sctx.globalAlpha = inside;
    sctx.translate(dsx, dsy); sctx.rotate(sw.r); sctx.scale(nk, nk); sctx.translate(-C0x, -C0y);
    sctx.drawImage(room, 0, 0);
    // a shadow inside the portal that lifts as we get closer
    sctx.setTransform(1,0,0,1,0,0);
    sctx.fillStyle = `rgba(${CFG.lift.map(v => Math.round(v * 400)).join(',')},${0.35 * (1 - rho)})`; sctx.fillRect(0, 0, SW, SH);
    sctx.restore();
    // warm light spilling from the doorway
    const glow = Math.sin(Math.PI * u) * (1 - rho);
    const gc = CFG.glow;
    if (glow > 0.001) {
      sctx.globalCompositeOperation = 'lighter';
      const rg = sctx.createRadialGradient(dsx, dsy, 0, dsx, dsy, Math.max(SW, SH) * 0.7);
      rg.addColorStop(0, `rgba(${gc},${0.22 * glow})`); rg.addColorStop(1, 'rgba(0,0,0,0)');
      sctx.fillStyle = rg; sctx.fillRect(0, 0, SW, SH);
      sctx.globalCompositeOperation = 'source-over';
    }
    cam.walk = u;
  } else {
    // ---- in the next room: start view, centred on the look point, turning back
    sctx.save();
    sctx.translate(lx, ly); sctx.rotate(sw.r); sctx.scale(k0, k0); sctx.translate(-C0x, -C0y);
    sctx.drawImage(room, 0, 0);
    sctx.restore();
    cam.walk = 1;
  }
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
  const phase = amb / CFG.loop + 2 * cam.walk;         // drift + extra laps while walking in
  const speed = Math.min(4, Math.abs(vel) * 6);
  const unit = Math.min(W, H);
  pctx.translate(W/2 - cam.yaw * W * 0.9, H/2 - cam.pitch * H * 0.9);
  pctx.rotate(cam.r * 1.5);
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
    pctx.shadowColor = `rgba(${CFG.partShadow},${p.hot ? .9 : .6})`;
    pctx.shadowBlur = Math.abs(z - 0.45) * 10 * dpr + (p.hot ? 12 : 4) * dpr;
    pctx.fillStyle = `rgba(${p.hot ? CFG.partHot : CFG.part},${a})`;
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
  t = Math.min(CFG.loop, Math.max(0, t));
  drawScene(t);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, sceneTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, scene);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.uniform1f(U.t, amb); gl.uniform1f(U.yaw, cam.yaw); gl.uniform1f(U.pitch, cam.pitch); gl.uniform1f(U.roll, cam.roll);
  uploadTrail();
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  drawParticles(t);
}
// scroll position (0 = top, 1 = bottom) → timeline; smoothed so it glides
const scrollT = () => {
  const max = document.documentElement.scrollHeight - innerHeight;
  return max > 0 ? clamp01(scrollY / max) * CFG.loop : 0;
};
let t0 = performance.now(), cur = 0, last = t0;
function tick(now){
  const dt = Math.min(0.1, (now - last) / 1000); last = now;
  amb = (now - t0) / 1000;
  const prev = cur;
  if (CFG.scroll) cur += (scrollT() - cur) * (1 - Math.exp(-dt * 6));   // inertia
  else cur = amb % CFG.loop;
  vel = (CFG.scroll ? (cur - prev) / Math.max(dt, 1e-3) : 0) * (cur > TL.walk0 && cur < TL.cross ? 1 : 0.3);
  frame(cur);
  requestAnimationFrame(tick);
}

wrap.style.background = `rgb(${CFG.lift.map(v => Math.round(v * 255)).join(',')})`;
const im = new Image();
let readyResolve;
im.onload = () => { buildRoom(im); resize(); readyResolve && readyResolve(); if (!window.__ALBUMBG_CAPTURE) reduceMotion ? frame(0) : requestAnimationFrame(tick); };
im.src = CFG.image;

// render(t, ambient, velocity): draw one exact moment (used for video capture)
const render = (t, a = t, v = 0) => { amb = a; vel = v; frame(t); };
window.AlbumBG = { frame, render, config: CFG, timeline: TL, trail: trailPts, ready: new Promise(r => { readyResolve = r; }) };
})();

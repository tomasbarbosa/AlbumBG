// Render the seamless loop to MP4, frame-exact.
// usage: node render.mjs [fps=30] [out=out/albumbg.mp4]
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('/opt/node22/lib/node_modules/playwright')); }
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile, rm } from 'node:fs/promises';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = dirname(fileURLToPath(import.meta.url));
const fps = Number(process.argv[2] || 30);
const outFile = process.argv[3] || join(root, 'out', 'albumbg.mp4');
const types = { '.html': 'text/html', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.js': 'text/javascript' };

const server = createServer(async (req, res) => {
  try {
    const p = join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    res.writeHead(200, { 'content-type': types[extname(p)] || 'application/octet-stream' });
    res.end(await readFile(p.endsWith('/') ? join(p, 'index.html') : p));
  } catch { res.writeHead(404); res.end(); }
}).listen(0);
const port = server.address().port;

const tmp = join(root, 'out', 'frames');
await rm(tmp, { recursive: true, force: true });
await mkdir(tmp, { recursive: true });

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage();
page.on('pageerror', e => console.error('page error:', e));
await page.goto(`http://localhost:${port}/index.html?render`);
await page.evaluate(() => window.ready);
const { loop } = await page.evaluate(() => window.CFG);
const n = Math.round(loop * fps);
for (let i = 0; i < n; i++) {
  const data = await page.evaluate(t => { window.renderAt(t); return document.getElementById('out').toDataURL('image/png'); }, i / fps);
  await writeFile(join(tmp, `f${String(i).padStart(4, '0')}.png`), Buffer.from(data.split(',')[1], 'base64'));
  if (i % 30 === 0) process.stdout.write(`\rframe ${i}/${n}`);
}
await browser.close(); server.close();
console.log('\nencoding…');
execFileSync('ffmpeg', ['-y', '-v', 'error', '-framerate', String(fps), '-i', join(tmp, 'f%04d.png'),
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '16', '-preset', 'slow', '-movflags', '+faststart', outFile]);
await rm(tmp, { recursive: true, force: true });
console.log('wrote', outFile);

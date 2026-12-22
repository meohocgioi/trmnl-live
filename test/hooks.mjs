// Chạy mã của bot trong Node cho bài thử: nạp tệp .liquid dạng chữ như wrangler làm,
// và thay những chỗ gọi ra ngoài (TikTok, YouTube, trình duyệt) bằng bản giả do bài thử điều khiển qua globalThis.world.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import jpeg from 'jpeg-js';

const js = (source) => ({ format: 'module', shortCircuit: true, source });
const FAKE = {
  '/src/tiktok.js': `export { UA } from './ua.js';
    export const normUser = (s) => String(s || '').trim().replace(/^.*tiktok\\.com\\/@/i, '').replace(/^@/, '').replace(/\\/.*$/, '').toLowerCase();
    export const checkLive = async (u) => world.tiktok(u);`,
  '/src/youtube.js': 'export const checkLive = async (h) => world.youtube(h);',
  '/src/shot.js': `export const browserUsedSec = async () => null;
    export async function screenshotTargets(env, targets, opts = {}) {
      const results = {};
      for (const t of targets) { results[t.id] = world.browser(t); if (opts.onResult) await opts.onResult(t.id, results[t.id]); }
      return { results, ms: 1000 };
    }`,
};

registerHooks({
  resolve(spec, ctx, next) {
    return spec === '@cloudflare/puppeteer' ? { url: 'fake:puppeteer', shortCircuit: true } : next(spec, ctx);
  },
  load(url, ctx, next) {
    if (url === 'fake:puppeteer') return js('export default {};');
    if (url.endsWith('.liquid')) return js('export default ' + JSON.stringify(readFileSync(fileURLToPath(url), 'utf8')));
    const k = Object.keys(FAKE).find((f) => url.endsWith(f));
    return k ? js(FAKE[k]) : next(url, ctx);
  },
});

// Tấm ảnh xem trước giả: 3×3 khung 159×90, mỗi khung một cảnh khác nhau
export function sheet() {
  const width = 477, height = 270, data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const k = Math.floor(y / 90) * 3 + Math.floor(x / 159), i = (y * width + x) * 4;
    data[i] = (x * (k + 2)) % 256; data[i + 1] = (y * 3 + k * 20) % 256; data[i + 2] = ((x >> 4) + (y >> 4)) % 2 ? 220 : 40;
  }
  return new Uint8Array(jpeg.encode({ data, width, height }, 85).data);
}

// KV của Cloudflare, bản để trong bộ nhớ
export function fakeKV() {
  const m = new Map();
  return {
    m,
    async get(k, type) { const e = m.get(k); return !e ? null : type === 'json' ? JSON.parse(e.value) : e.value; },
    async put(k, value, o = {}) { m.set(k, { value, metadata: o.metadata || null }); },
    async delete(k) { m.delete(k); },
    async getWithMetadata(k) { return m.get(k) || { value: null, metadata: null }; },
  };
}

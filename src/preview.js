// Xem trước màn hình TRMNL ngay trong bot: dựng đúng giao diện trong thư mục trmnl/ với dữ liệu hiện tại,
// chụp bằng trình duyệt của Cloudflare, rồi đổi sang 2 màu đen trắng như màn hình e-ink.
// Không gọi tới TRMNL nên không cần khoá nào của TRMNL.
import puppeteer from '@cloudflare/puppeteer';
import { Liquid } from 'liquidjs';
import SHARED from '../trmnl/shared.liquid';
import FULL from '../trmnl/full.liquid';
import HH from '../trmnl/half_horizontal.liquid';
import HV from '../trmnl/half_vertical.liquid';
import Q from '../trmnl/quadrant.liquid';

export const VIEWS = {
  markup_full: { tpl: FULL, w: 800, h: 480 },
  markup_half_horizontal: { tpl: HH, w: 800, h: 240 },
  markup_half_vertical: { tpl: HV, w: 400, h: 480 },
  markup_quadrant: { tpl: Q, w: 400, h: 240 },
};
const PAD = 10; // plugin này để TRMNL chừa lề 10px (Remove bleed margin = No)

const engine = new Liquid();

export async function renderHtml(view, data) {
  const { tpl, w, h } = VIEWS[view];
  const body = await engine.parseAndRender(SHARED + tpl, data);
  return `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="https://usetrmnl.com/css/latest/plugins.css">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400..900&display=swap">
<style>*,*::before,*::after{box-sizing:border-box}html,body{margin:0;background:#fff}body{width:${w}px;height:${h}px;padding:${PAD}px;overflow:hidden}.layout{width:${w - 2 * PAD}px;height:${h - 2 * PAD}px}</style>
</head><body>${body}</body></html>`;
}

// (chạy trong trang) Đổi ảnh chụp sang đen trắng: chữ, khung → cắt ngưỡng cho nét; vùng ảnh → rắc điểm Floyd–Steinberg như TRMNL,
// rồi gộp mỗi 4 điểm kề nhau thành một sắc xám (như hình xem trước của TRMNL, và như mắt thấy khi nhìn màn hình).
// Để nguyên từng điểm đen trắng thì Telegram thu nhỏ ảnh sẽ bị rỗ.
export const TO_EINK = async (b64) => {
  const boxes = [...document.images].map((im) => im.getBoundingClientRect()).filter((r) => r.width && r.height);
  const img = new Image();
  await new Promise((ok, no) => { img.onload = ok; img.onerror = () => no(new Error('không đọc được ảnh chụp')); img.src = 'data:image/png;base64,' + b64; });
  const w = img.width, h = img.height;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  g.drawImage(img, 0, 0);
  const im = g.getImageData(0, 0, w, h), p = im.data;
  const l = new Float32Array(w * h), pic = new Uint8Array(w * h), bw = new Uint8Array(w * h);
  for (let i = 0; i < l.length; i++) l[i] = 0.299 * p[i * 4] + 0.587 * p[i * 4 + 1] + 0.114 * p[i * 4 + 2];
  for (const r of boxes) {
    for (let y = Math.max(0, Math.floor(r.top)); y < Math.min(h, Math.ceil(r.bottom)); y++) pic.fill(1, y * w + Math.max(0, Math.floor(r.left)), y * w + Math.min(w, Math.ceil(r.right)));
  }
  const add = (x, y, e) => { if (x >= 0 && x < w && y < h && pic[y * w + x]) l[y * w + x] += e; };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x, v = l[i] < 128 ? 0 : 255;
      if (pic[i]) { const e = l[i] - v; add(x + 1, y, (e * 7) / 16); add(x - 1, y + 1, (e * 3) / 16); add(x, y + 1, (e * 5) / 16); add(x + 1, y + 1, e / 16); }
      bw[i] = v;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let v = bw[i];
      if (pic[i]) {
        const r = x + 1 < w && pic[i + 1] ? 1 : 0, d = y + 1 < h && pic[i + w] ? w : 0;
        v = (v + bw[i + r] + bw[i + d] + bw[i + r + d]) / 4;
      }
      p[i * 4] = p[i * 4 + 1] = p[i * 4 + 2] = v; p[i * 4 + 3] = 255;
    }
  }
  g.putImageData(im, 0, 0);
  return c.toDataURL('image/png').split(',')[1];
};

const toBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

// Chụp các cỡ màn hình bằng 1 trình duyệt đã mở. Trả về [{ view, bytes, type }]
export async function shootViews(browser, data, views = ['markup_full']) {
  const out = [];
  for (const view of views) {
    const { w, h } = VIEWS[view];
    const page = await browser.newPage();
    await page.setViewport({ width: w, height: h, deviceScaleFactor: 1 });
    // Chờ ảnh + phông chữ tải xong; mạng chậm quá 15 giây thì chụp luôn những gì đã có
    await page.setContent(await renderHtml(view, data), { waitUntil: 'networkidle0', timeout: 15000 }).catch((e) => { if (!/timeout/i.test(String(e))) throw e; });
    await page.evaluate(() => document.fonts.ready.then(() => null)).catch(() => {});
    const shot = await page.screenshot({ type: 'png', encoding: 'base64', clip: { x: 0, y: 0, width: w, height: h } });
    out.push({ view, bytes: toBytes(await page.evaluate(TO_EINK, shot)), type: 'image/png' });
    await page.close();
  }
  return out;
}

export async function localPreview(env, data, views) {
  if (!env.BROWSER) throw new Error('Worker chưa bật trình duyệt của Cloudflare (Browser Rendering)');
  const browser = await puppeteer.launch(env.BROWSER);
  try {
    return await shootViews(browser, data, views);
  } finally {
    await browser.close().catch(() => {});
  }
}

// Lấy hình phòng live bằng 1 trình duyệt kiểu Puppeteer (không phụ thuộc Cloudflare → thử được ở máy thường)
//
// 2 cách lấy hình:
//  - "stream" (TikTok): trang live tự tải luồng video .flv; bot lấy ~700KB đầu của chính luồng đó ngay trong trang,
//    rồi giải mã 1 khung hình bằng phần mềm ở trang /ff/ (ffmpeg.wasm). Không cần trình duyệt phát được video
//    → vẫn chạy khi trình duyệt Cloudflare không hỗ trợ H.264, và hình không bị popup che.
//  - "page" (YouTube, Facebook, dự phòng cho TikTok): chờ video phát trong trang rồi chụp đúng khung video.
//    YouTube: nếu trang hỏi "Sign in to confirm you're not a bot" hoặc báo trình duyệt không phát được thì dừng, không lách.
//    (Đã thử đọc luồng YouTube từ dữ liệu trang: trang không kèm link HLS/DASH, còn link từng định dạng thì YouTube trả 403.)
import { UA } from './ua.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseCookies(str, domain) {
  return String(str || '')
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.includes('='))
    .map((p) => {
      const i = p.indexOf('=');
      return { name: p.slice(0, i), value: p.slice(i + 1), domain, path: '/' };
    });
}

// Bấm nút "từ chối / đóng" của popup cookie (tìm cả trong shadow DOM)
const DISMISS = () => {
  const deep = (root, out = []) => {
    for (const el of root.querySelectorAll('*')) { out.push(el); if (el.shadowRoot) deep(el.shadowRoot, out); }
    return out;
  };
  for (const el of deep(document.body)) {
    if (el.tagName !== 'BUTTON' && el.getAttribute?.('role') !== 'button') continue;
    const t = (el.textContent || '').trim();
    if (/^(decline optional cookies|decline|reject all|reject|từ chối.*|only allow essential.*)$/i.test(t)) { try { el.click(); } catch {} }
  }
  for (const h of document.querySelectorAll('tiktok-cookie-banner')) h.style.setProperty('display', 'none', 'important');
};

// Chặn sẵn popup cookie / đăng nhập (kể cả xuất hiện muộn, nằm trong shadow DOM)
const PRELOAD = `(() => {
  const css = 'tiktok-cookie-banner,[class*="cookie-banner" i],[class*="CookieBanner"],[id*="cookie-banner" i],#onetrust-banner-sdk,#onetrust-consent-sdk,[class*="DivLoginContainer"],[class*="login-modal" i]{display:none!important;visibility:hidden!important}';
  const add = () => { const st = document.createElement('style'); st.textContent = css; (document.head || document.documentElement).appendChild(st); };
  if (document.documentElement) add(); else document.addEventListener('DOMContentLoaded', add);
})();`;

// (chạy trong trang live) Link luồng H.264 của ĐÚNG phòng này, đọc từ dữ liệu trang TikTok gửi kèm:
//   SIGI_STATE.LiveRoom.liveRoomUserInfo.liveRoom.streamData.pull_data.stream_data → data.<mức>.{main,backup}.flv
// Bỏ "ao" (chỉ có tiếng) và hevcStreamData (H.265 — bộ giải mã chưa đọc được trong .flv).
const ROOM_STREAMS = () => {
  const urls = [];
  const add = (u) => { if (u && typeof u === 'string' && /\.flv(\?|$)/.test(u) && !/only_audio=1/.test(u) && !urls.includes(u)) urls.push(u); };
  try {
    const room = JSON.parse(document.getElementById('SIGI_STATE').textContent).LiveRoom.liveRoomUserInfo.liveRoom;
    const d = JSON.parse(room.streamData.pull_data.stream_data).data || {};
    const order = ['hd', 'sd', 'uhd', 'ld', 'origin', ...Object.keys(d)].filter((q, i, a) => q !== 'ao' && a.indexOf(q) === i);
    for (const q of order) { add(d[q] && d[q].main && d[q].main.flv); add(d[q] && d[q].backup && d[q].backup.flv); }
  } catch {}
  return urls;
};

// (chạy trong trang live) Dò chung mọi link .flv trong dữ liệu trang — dự phòng khi TikTok đổi cấu trúc dữ liệu
const FIND_FLV = () => {
  const urls = [];
  const walk = (v, depth) => {
    if (depth > 14 || urls.length > 12) return;
    if (typeof v === 'string') {
      if (/^https?:\/\/[^\s"]+\.flv(\?|$)/.test(v)) { if (!/only_audio=1/.test(v) && !urls.includes(v)) urls.push(v); }
      else if (v.length > 20 && v.length < 300000 && (v[0] === '{' || v[0] === '[') && v.includes('.flv')) {
        try { walk(JSON.parse(v), depth + 1); } catch {}
      }
    } else if (v && typeof v === 'object') {
      for (const k in v) if (k !== 'ao' && k !== 'hevcStreamData') walk(v[k], depth + 1);
    }
  };
  for (const s of document.querySelectorAll('script[type="application/json"], script#SIGI_STATE')) {
    const t = s.textContent || '';
    if (!t.includes('.flv')) continue;
    try { walk(JSON.parse(t), 0); } catch {}
  }
  // Ưu tiên bản độ nét vừa (hd/sd): nhẹ, đủ nét cho màn hình TRMNL
  const rank = (u) => (/_(hd|sd)\.flv/.test(u) ? 0 : /_(ld|uhd|or\d*)\.flv/.test(u) ? 1 : 2) + (/h265|hevc|bytevc1/i.test(u) ? 5 : 0);
  return urls.sort((a, b) => rank(a) - rank(b)).slice(0, 4);
};

// (chạy trong trang live) Tải phần đầu của luồng: tối đa `max` byte hoặc `ms` mili giây
const GRAB = async (u, max, ms) => {
  const chunks = [];
  let n = 0, status = 0, err = null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(u, { signal: ctl.signal });
    status = r.status;
    if (r.ok && r.body) {
      const rd = r.body.getReader();
      while (n < max) {
        const { done, value } = await rd.read();
        if (done) break;
        chunks.push(value);
        n += value.length;
      }
    }
  } catch (e) {
    err = String((e && e.message) || e);
  }
  clearTimeout(timer);
  try { ctl.abort(); } catch {}
  if (!n) return { status, n: 0, err };
  const all = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.length; }
  let s = '';
  for (let i = 0; i < all.length; i += 0x8000) s += String.fromCharCode.apply(null, all.subarray(i, i + 0x8000));
  return { status, n, b64: btoa(s) };
};

// Cách "stream": lấy 1 khung hình từ luồng mà trang live đang tải
async function streamShot(page, flvs, getDecoder, tries = 28) {
  // 1) link luồng của phòng: có sẵn trong dữ liệu trang ngay khi trang tải xong (không phải chờ).
  //    Dự phòng: link luồng mà trang tự tải (sau 1,5s), rồi dò chung trong dữ liệu trang (sau 3s). Tối đa ~7s.
  let cands = [];
  const t0 = Date.now();
  const t = {}; // mili giây từng bước: tìm link luồng / tải luồng / giải mã
  for (let i = 0; i < tries && !cands.length; i++) {
    cands = (await page.evaluate(ROOM_STREAMS).catch(() => [])) || [];
    if (!cands.length && i >= 6 && flvs.length) cands = [...flvs];
    if (!cands.length && i >= 12 && i % 6 === 0) cands = (await page.evaluate(FIND_FLV).catch(() => [])) || [];
    if (!cands.length) await sleep(250);
  }
  t.find = Date.now() - t0;
  if (!cands.length) return { error: 'không thấy luồng video của phòng live', t };
  let lastErr = 'không lấy được luồng';
  let empty = 0;
  for (const url of cands.slice(0, 3)) {
    // 2) tải phần đầu luồng ngay trong trang (đúng luồng trang đang dùng)
    const tg = Date.now();
    const got = await page.evaluate(GRAB, url, 700000, 4000).catch((e) => ({ err: e.message }));
    t.grab = (t.grab || 0) + (Date.now() - tg);
    t.kb = Math.round(((got && got.n) || 0) / 1024);
    t.tries = (t.tries || 0) + 1;
    if (!got || !(got.n > 20000)) {
      const why = got && got.status === 404 ? 'luồng đã đóng — có thể vừa hết live' : got && /abort/i.test(got.err || '') ? 'luồng không trả dữ liệu' : (got && (got.err || got.status)) || 'rỗng';
      lastErr = `không tải được luồng (${why})`;
      if (++empty >= 2) break; // các bản hd/sd của cùng 1 luồng thường hỏng cùng nhau
      continue;
    }
    // 3) giải mã 1 khung hình ở trang /ff/
    const td = Date.now();
    const dp = await getDecoder();
    t.decWait = Date.now() - td; // chờ trang giải mã sẵn sàng
    const r = await dp.evaluate((b64, o) => window.decodeFrame(b64, o), got.b64, { ext: 'flv', max: 1280 });
    t.dec = Date.now() - td;
    if (r && r.ok && r.jpg) {
      return { img: Buffer.from(r.jpg, 'base64'), type: 'image/jpeg', w: r.w, h: r.h, via: 'stream', t };
    }
    const why = ((r && r.log) || []).find((l) => /unknown codec|nvalid|rror/.test(l)) || (r && r.err) || '';
    lastErr = /unknown codec|Video: none/.test(((r && r.log) || []).join(' '))
      ? 'luồng dùng kiểu nén bộ giải mã chưa đọc được (H.265)'
      : 'không giải mã được khung hình' + (why ? ` (${String(why).slice(0, 80)})` : '');
  }
  return { error: lastErr, t };
}

const BOT_MSG = 'YouTube chặn trình duyệt của bot (đòi đăng nhập để xác nhận không phải bot)';
const NOPLAY_MSG = 'YouTube báo trình duyệt của bot không phát được video này';

// Trang xem video đang ở trạng thái nào: 'ok' (video đang phát) | 'bot' (YouTube hỏi "not a bot")
// | 'noplay' (YouTube báo trình duyệt không phát được) | null (hết thời gian chờ)
export function waitState(page, ms = 15000) {
  return page
    .waitForFunction(
      () => {
        if ([...document.querySelectorAll('video')].some((v) => v.videoWidth > 0 && v.readyState >= 2)) return 'ok';
        const t = (document.body && document.body.innerText) || '';
        if (/confirm you.{0,3}re not a bot/i.test(t)) return 'bot';
        if (/your browser can.{0,3}t play this video/i.test(t)) return 'noplay';
        return false;
      },
      { timeout: ms, polling: 500 },
    )
    .then((h) => h.jsonValue())
    .catch(() => null);
}

// (chạy trong trang xem YouTube) mẫu link "ảnh xem trước" của buổi live mà trang gửi kèm cho người xem → xem yt-preview.js
const YT_PREVIEW = () => {
  try {
    const p = window.ytInitialPlayerResponse;
    if (p.playabilityStatus.status !== 'OK') return null;
    const spec = p.storyboards.playerLiveStoryboardSpecRenderer.spec;
    const start = Date.parse(p.microformat.playerMicroformatRenderer.liveBroadcastDetails.startTimestamp);
    const seg = p.streamingData.adaptiveFormats.map((f) => f.targetDurationSec).find((x) => x > 0);
    return spec && start && seg ? { vid: p.videoDetails.videoId, spec, start, seg } : null;
  } catch { return null; }
};

// YouTube: đang chiếu quảng cáo thì chờ như người xem (không chặn quảng cáo; hiện nút "Bỏ qua" thì bấm). true = đã tới phần live
async function waitAds(page, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const ad = await page
      .evaluate(() => {
        if (!document.querySelector('.html5-video-player.ad-showing')) return false;
        const b = [...document.querySelectorAll('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern')].find((x) => x.offsetParent);
        if (b) b.click();
        return true;
      })
      .catch(() => false);
    if (!ad) return true;
    if (Date.now() > end) return false;
    await sleep(1000);
  }
}

// (chạy trong trang) Khung hình đang phát của video chính → JPEG, đúng hình của video (không dính nút bấm / lớp phủ của trang)
const FRAME = (max) => {
  const v = [...document.querySelectorAll('video')]
    .filter((x) => x.videoWidth > 0 && x.readyState >= 2)
    .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  if (!v) return null;
  const k = Math.min(1, max / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(v.videoWidth * k);
  c.height = Math.round(v.videoHeight * k);
  const g = c.getContext('2d');
  g.drawImage(v, 0, 0, c.width, c.height);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  let lo = 255, hi = 0;
  for (let i = 0; i < d.length; i += 4 * 97) { const y = (d[i] + d[i + 1] + d[i + 2]) / 3; if (y < lo) lo = y; if (y > hi) hi = y; }
  return { jpg: c.toDataURL('image/jpeg', 0.88).split(',')[1], w: c.width, h: c.height, src: `${v.videoWidth}x${v.videoHeight}`, range: Math.round(hi - lo) };
};

// Cách "video" (YouTube, khi trình duyệt phát được): lấy khung hình đang phát. Mới mở thì hình còn vỡ hạt → chờ tối đa 4s cho nét lên
async function videoShot(page) {
  if (!(await waitAds(page))) return { error: 'YouTube đang chiếu quảng cáo' };
  let f = null;
  for (let i = 0; i < 9; i++) {
    f = await page.evaluate(FRAME, 1280).catch(() => null);
    if (f && f.range > 12 && f.h >= 480) break;
    await sleep(500);
  }
  if (!f || f.range <= 12) return null; // không đọc được / hình đen thui → để cách chụp trang thử
  return { img: Buffer.from(f.jpg, 'base64'), type: 'image/jpeg', w: f.w, h: f.h, via: 'video', src: f.src };
}

// Cách "page": video đang phát trong trang → chụp đúng khung video (ẩn popup/lớp phủ, cắt viền trơn)
export async function captureVideo(page) {
  await page.keyboard.press('Escape').catch(() => {}); // đóng popup đăng nhập nếu có
  await sleep(1500);
  await page.evaluate(DISMISS).catch(() => {});
  await sleep(400);
  // Ẩn popup/banner che video (cookie, đăng nhập, menu cố định) rồi tính khung chứa video chính
  const clip = await page.evaluate(() => {
    // Bỏ video nền bị làm mờ (TikTok chèn sau video dọc) — xét cả 3 lớp cha
    const blurred = (v) => {
      for (let e = v, k = 0; e && k < 4; e = e.parentElement, k++) {
        const cs = getComputedStyle(e);
        if (/blur/.test(cs.filter) || /blur/.test(cs.backdropFilter || '') || Number(cs.opacity) < 0.6) return true;
      }
      return false;
    };
    const all = [...document.querySelectorAll('video')].filter((v) => {
      const r = v.getBoundingClientRect();
      return v.videoWidth > 0 && r.width > 60 && r.height > 60;
    });
    const vids = all.filter((v) => !blurred(v)).length ? all.filter((v) => !blurred(v)) : all;
    if (!vids.length) return null;
    const keep = new Set();
    for (const v of vids) for (let e = v; e; e = e.parentElement) keep.add(e);
    const hide = (el) => el.style.setProperty('visibility', 'hidden', 'important');
    document
      .querySelectorAll('tiktok-cookie-banner, [class*="cookie" i], [id*="cookie" i], [role="dialog"], [aria-modal="true"]')
      .forEach((el) => { if (!keep.has(el)) el.style.setProperty('display', 'none', 'important'); });
    const deep = (root, out = []) => {
      for (const el of root.querySelectorAll('*')) { out.push(el); if (el.shadowRoot) deep(el.shadowRoot, out); }
      return out;
    };
    const ALL = deep(document.body);
    for (const el of ALL) {
      if (keep.has(el)) continue;
      const pos = getComputedStyle(el).position;
      if (pos === 'fixed' || pos === 'sticky') hide(el);
    }
    // Vùng hình thật của video (bỏ viền đen do object-fit: contain)
    const content = (v) => {
      const r = v.getBoundingClientRect();
      const fit = getComputedStyle(v).objectFit;
      if (fit === 'cover' || fit === 'fill' || !v.videoWidth || !v.videoHeight) return r;
      const sc = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
      const w = v.videoWidth * sc, h = v.videoHeight * sc;
      const left = r.left + (r.width - w) / 2, top = r.top + (r.height - h) / 2;
      return { left, top, right: left + w, bottom: top + h, width: w, height: h };
    };
    const rects = vids.map(content).sort((a, b) => b.width * b.height - a.width * a.height);
    // Chỉ lấy video chính (lớn nhất) — bỏ video gợi ý phòng khác
    const main = rects[0];
    let x1 = main.left, y1 = main.top, x2 = main.right, y2 = main.bottom;
    // Ẩn mọi lớp phủ nằm đè lên video (tên/nút Follow, thông báo đăng nhập, quà tặng…)
    for (const el of ALL) {
      if (keep.has(el) || el.tagName === 'VIDEO') continue;
      const pos = getComputedStyle(el).position;
      if (pos !== 'absolute' && pos !== 'fixed' && pos !== 'sticky') continue;
      const r = el.getBoundingClientRect();
      if (r.right > x1 && r.left < x2 && r.bottom > y1 && r.top < y2) hide(el);
    }
    x1 = Math.max(0, x1); y1 = Math.max(0, y1);
    window.__clipBox = [x1, y1, x2, y2];
    return { x: x1 + scrollX, y: y1 + scrollY, width: x2 - x1, height: y2 - y1 };
  });
  if (!clip || clip.width < 60 || clip.height < 60) return { error: 'không tìm thấy khung video' };
  await sleep(300);
  await page.evaluate(DISMISS).catch(() => {});
  await page.evaluate(() => {
    const b = window.__clipBox; if (!b) return;
    const [x1, y1, x2, y2] = b;
    const deep = (root, out = []) => {
      for (const el of root.querySelectorAll('*')) { out.push(el); if (el.shadowRoot) deep(el.shadowRoot, out); }
      return out;
    };
    for (const el of deep(document.body)) {
      if (el.tagName === 'VIDEO' || el.querySelector?.('video')) continue;
      const pos = getComputedStyle(el).position;
      if (pos !== 'fixed' && pos !== 'sticky' && pos !== 'absolute') continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > x1 && r.left < x2 && r.bottom > y1 && r.top < y2) el.style.setProperty('visibility', 'hidden', 'important');
    }
  }).catch(() => {});
  let png = await page.screenshot({ type: 'png', clip });
  // Cắt bỏ dải đen trên/dưới/2 bên có sẵn trong luồng video
  try {
    const b64 = Buffer.from(png).toString('base64');
    const trimmed = await page.evaluate(async (b64) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + b64;
      await img.decode();
      const W = img.width, H = img.height;
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, W, H).data;
      // Hàng/cột "trơn" = gần như cùng một màu (dải đen, nền trắng, viền) -> cắt bỏ
      const flat = (n, at) => {
        const v = [];
        for (let i = 0; i < n; i += 3) { const p = at(i) * 4; v.push((d[p] + d[p + 1] + d[p + 2]) / 3); }
        const s = [...v].sort((a, b) => a - b), med = s[s.length >> 1];
        return v.filter((x) => Math.abs(x - med) < 28).length >= v.length * 0.94;
      };
      const row = (y) => flat(W, (x) => y * W + x);
      const col = (x) => flat(H, (y) => y * W + x);
      let t = 0, b = H - 1, l = 0, r = W - 1;
      while (t < b && row(t)) t++;
      while (b > t && row(b)) b--;
      while (l < r && col(l)) l++;
      while (r > l && col(r)) r--;
      if (b - t < H * 0.25 || r - l < W * 0.25) return null;
      if (t < 3 && b > H - 4 && l < 3 && r > W - 4) return null;
      const o = document.createElement('canvas');
      o.width = r - l + 1; o.height = b - t + 1;
      o.getContext('2d').drawImage(c, l, t, o.width, o.height, 0, 0, o.width, o.height);
      return o.toDataURL('image/png').split(',')[1];
    }, b64);
    if (trimmed) png = Buffer.from(trimmed, 'base64');
  } catch {}
  return { img: png, type: 'image/png', via: 'page' };
}

/**
 * Lấy hình nhiều phòng live trong 1 lần mở trình duyệt.
 * targets: [{ id, url, cookie, domain, stream, quick, streamOnly }]   stream=true → TikTok: lấy hình từ luồng .flv của phòng
 *   yt=true → trang xem YouTube (kèm mẫu link ảnh xem trước vào kết quả); video=true → lấy thẳng khung hình từ thẻ <video>;
 *   ownUA=true → không đổi tên trình duyệt
 * opts.origin: địa chỉ công khai của Worker (nơi có trang giải mã /ff/)
 * Trả: { id: { img, type, via, sb? } | { error, blocked?, bot?, sb? } }   blocked=true: trang từ chối/không phát được → nên giãn lượt thử
 */
export async function shootAll(browser, targets, opts = {}) {
  const results = {};
  let decP = null;
  const getDecoder = () => {
    if (!decP) {
      decP = (async () => {
        if (!opts.origin) throw new Error('chưa biết địa chỉ Worker — bấm /update để bot tự ghi lại');
        const p = await browser.newPage();
        await p.goto(String(opts.origin).replace(/\/+$/, '') + '/ff/', { waitUntil: 'load', timeout: 20000 });
        const ready = await p.evaluate(() => typeof window.decodeFrame === 'function').catch(() => false);
        if (!ready) throw new Error('trang giải mã /ff/ chưa sẵn sàng (cần /update)');
        p.evaluate(() => window.ffWarm()).catch(() => {}); // nạp sẵn bộ giải mã trong lúc trang live đang tải
        return p;
      })();
    }
    return decP;
  };
  if (targets.some((t) => t.stream)) getDecoder().catch(() => {});

  const one = async (t) => {
    const tNew = Date.now();
    const page = await browser.newPage();
    const tOpen = Date.now() - tNew;
    try {
      if (!t.ownUA) await page.setUserAgent(UA); // ownUA: để nguyên tên thật của trình duyệt
      await page.setViewport({ width: 1280, height: 900 });
      const cookies = parseCookies(t.cookie, t.domain);
      if (cookies.length) await page.setCookie(...cookies);
      await page.evaluateOnNewDocument(PRELOAD).catch(() => {});
      const flvs = [];
      if (t.stream) {
        page.on('response', (r) => {
          try {
            const u = r.url();
            if (/\.flv(\?|$)/.test(u) && r.status() < 400 && !flvs.includes(u)) flvs.push(u);
          } catch {}
        });
      }
      const tGo = Date.now();
      await page.goto(t.url, { waitUntil: 'domcontentloaded', timeout: 25000 });
      const goMs = Date.now() - tGo;
      let streamErr = null;
      if (t.stream) {
        // t.quick: lượt chụp đón TRMNL chỉ có vài giây → chờ link luồng tối đa ~2,5s thay vì ~7s
        const r = await streamShot(page, flvs, getDecoder, t.quick ? 10 : 28).catch((e) => ({ error: e.message }));
        if (r.t) { r.t.page = Math.round(tOpen); r.t.goto = goMs; }
        if (r.img) { results[t.id] = r; return; }
        streamErr = r.error;
        // t.streamOnly: không thử cách chụp trang (chậm) khi luồng không lấy được
        if (t.streamOnly) { results[t.id] = { error: streamErr }; return; }
        // Trình duyệt không tự phát được H.264 thì chụp trang cũng không ra hình → dừng ở đây
        const canPlay = await page
          .evaluate(() => !!(window.MediaSource && MediaSource.isTypeSupported('video/mp4; codecs="avc1.64001f"')))
          .catch(() => true);
        if (!canPlay) { results[t.id] = { error: streamErr }; return; }
      }
      const state = await waitState(page);
      if (state === 'ok') {
        const v = t.video ? await videoShot(page).catch(() => null) : null;
        if (v) { results[t.id] = v; return; }
        const pr = await captureVideo(page);
        results[t.id] = pr.img || !streamErr ? pr : { ...pr, error: streamErr };
      } else if (state === 'bot') {
        results[t.id] = { error: BOT_MSG, blocked: true, bot: true };
      } else if (state === 'noplay') {
        results[t.id] = { error: NOPLAY_MSG, blocked: true };
      } else {
        results[t.id] = { error: streamErr || 'video không phát được (bị chặn / cần đăng nhập / chưa có hình)' };
      }
    } catch (e) {
      results[t.id] = { error: e.message };
    } finally {
      // Trang YouTube mở được (không bị hỏi robot) → kèm mẫu link ảnh xem trước để dùng khi chưa có hình nét
      if (t.yt && results[t.id] && !results[t.id].bot) {
        const sb = await page.evaluate(YT_PREVIEW).catch(() => null);
        if (sb) results[t.id].sb = sb;
      }
      // opts.onResult(id, kết quả): báo ngay khi xong từng người (song song với việc đóng trang)
      // → bên gọi lưu hình luôn, không phải chờ cả lượt.
      const told = opts.onResult ? Promise.resolve().then(() => opts.onResult(t.id, results[t.id])).catch(() => {}) : null;
      await page.close().catch(() => {});
      if (told) await told;
    }
  };
  // Mặc định 2 trang cùng lúc (opts.parallel: tối đa 4) → nhanh hơn, ảnh mới hơn.
  const n = Math.max(1, Math.min(4, opts.parallel || 2));
  const queue = [...targets];
  await Promise.all(Array.from({ length: n }, async () => { for (let t; (t = queue.shift()); ) await one(t); }));
  return results;
}

// Lấy hình phòng live bằng 1 trình duyệt kiểu Puppeteer (không phụ thuộc Cloudflare → thử được ở máy thường)
//
// 2 cách lấy hình:
//  - "stream" (TikTok): trang live tự tải luồng video .flv; bot lấy ~700KB đầu của chính luồng đó ngay trong trang,
//    rồi giải mã 1 khung hình bằng phần mềm ở trang /ff/ (ffmpeg.wasm). Không cần trình duyệt phát được video
//    → vẫn chạy khi trình duyệt Cloudflare không hỗ trợ H.264, và hình không bị popup che.
//  - "page" (YouTube, Facebook, dự phòng cho TikTok): chờ video phát trong trang rồi chụp đúng khung video.
//  - YouTube khi trang báo "trình duyệt không phát được": đọc luồng HLS có sẵn trong dữ liệu trang rồi giải mã như TikTok.
//    Không bao giờ làm việc này khi YouTube hỏi "Sign in to confirm you're not a bot".
import { UA } from './tiktok.js';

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
async function streamShot(page, flvs, getDecoder) {
  // 1) link luồng của phòng: có sẵn trong dữ liệu trang ngay khi trang tải xong (không phải chờ).
  //    Dự phòng: link luồng mà trang tự tải (sau 1,5s), rồi dò chung trong dữ liệu trang (sau 3s). Tối đa ~7s.
  let cands = [];
  for (let i = 0; i < 28 && !cands.length; i++) {
    cands = (await page.evaluate(ROOM_STREAMS).catch(() => [])) || [];
    if (!cands.length && i >= 6 && flvs.length) cands = [...flvs];
    if (!cands.length && i >= 12 && i % 6 === 0) cands = (await page.evaluate(FIND_FLV).catch(() => [])) || [];
    if (!cands.length) await sleep(250);
  }
  if (!cands.length) return { error: 'không thấy luồng video của phòng live' };
  let lastErr = 'không lấy được luồng';
  let empty = 0;
  for (const url of cands.slice(0, 3)) {
    // 2) tải phần đầu luồng ngay trong trang (đúng luồng trang đang dùng)
    const got = await page.evaluate(GRAB, url, 700000, 4000).catch((e) => ({ err: e.message }));
    if (!got || !(got.n > 20000)) {
      const why = got && got.status === 404 ? 'luồng đã đóng — có thể vừa hết live' : got && /abort/i.test(got.err || '') ? 'luồng không trả dữ liệu' : (got && (got.err || got.status)) || 'rỗng';
      lastErr = `không tải được luồng (${why})`;
      if (++empty >= 2) break; // các bản hd/sd của cùng 1 luồng thường hỏng cùng nhau
      continue;
    }
    // 3) giải mã 1 khung hình ở trang /ff/
    const dp = await getDecoder();
    const r = await dp.evaluate((b64, o) => window.decodeFrame(b64, o), got.b64, { ext: 'flv', max: 1280 });
    if (r && r.ok && r.jpg) {
      return { img: Buffer.from(r.jpg, 'base64'), type: 'image/jpeg', w: r.w, h: r.h, via: 'stream' };
    }
    const why = ((r && r.log) || []).find((l) => /unknown codec|nvalid|rror/.test(l)) || (r && r.err) || '';
    lastErr = /unknown codec|Video: none/.test(((r && r.log) || []).join(' '))
      ? 'luồng dùng kiểu nén bộ giải mã chưa đọc được (H.265)'
      : 'không giải mã được khung hình' + (why ? ` (${String(why).slice(0, 80)})` : '');
  }
  return { error: lastErr };
}

const BOT_MSG = 'YouTube chặn trình duyệt của bot (đòi đăng nhập để xác nhận không phải bot)';
const NOPLAY_MSG = 'YouTube báo trình duyệt của bot không phát được video này';

// Trang xem video đang ở trạng thái nào: 'ok' (video đang phát) | 'bot' (YouTube hỏi "not a bot")
// | 'noplay' (YouTube báo trình duyệt không phát được) | null (hết thời gian chờ)
function waitState(page, ms = 15000) {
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

// (chạy trong trang YouTube) trang có đang hỏi "not a bot" không
const YT_BOT = () => /confirm you.{0,3}re not a bot/i.test((document.body && document.body.innerText) || '');

// (chạy trong trang YouTube) dữ liệu trình phát mà YouTube gửi kèm trang: có cho phát không, link luồng HLS
const YT_INFO = () => {
  let pr = null;
  try { pr = window.ytInitialPlayerResponse || null; } catch {}
  if (!pr) {
    try { const mp = document.getElementById('movie_player'); if (mp && mp.getPlayerResponse) pr = mp.getPlayerResponse(); } catch {}
  }
  if (!pr) return null;
  const ps = pr.playabilityStatus || {};
  const sd = pr.streamingData || {};
  return {
    status: ps.status || null,
    reason: String(ps.reason || '').slice(0, 120),
    isLive: !!(pr.videoDetails && pr.videoDetails.isLive),
    hls: sd.hlsManifestUrl || null,
  };
};

// (chạy trong trang YouTube) Đọc danh sách HLS → chọn bản H.264 gần `wantH` nhất → tải phần đầu của đoạn video mới nhất
const YT_GRAB = async (masterUrl, wantH, maxBytes, ms) => {
  const out = { step: 'master' };
  const t0 = performance.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    let r = await fetch(masterUrl, { signal: ctl.signal });
    out.masterStatus = r.status;
    if (!r.ok) return out;
    const m = await r.text();
    const L = m.split('\n');
    const vars = [];
    for (let i = 0; i < L.length; i++) {
      if (!L[i].startsWith('#EXT-X-STREAM-INF')) continue;
      const res = L[i].match(/RESOLUTION=(\d+)x(\d+)/) || [];
      const codecs = (L[i].match(/CODECS="([^"]+)"/) || [])[1] || '';
      const u = (L[i + 1] || '').trim();
      if (u && !u.startsWith('#')) vars.push({ h: Number(res[2]) || 0, codecs, url: new URL(u, masterUrl).href });
    }
    out.variants = vars.map((v) => `${v.h}p ${v.codecs.slice(0, 22)}`).slice(0, 12);
    if (!vars.length) { out.step = 'no-variants'; out.sample = m.slice(0, 160); return out; }
    const avc = vars.filter((v) => /avc1/.test(v.codecs) || !v.codecs);
    const pool = avc.length ? avc : vars;
    pool.sort((a, b) => Math.abs(a.h - wantH) - Math.abs(b.h - wantH) || b.h - a.h);
    const v = pool[0];
    out.pick = `${v.h}p`;
    out.step = 'playlist';
    r = await fetch(v.url, { signal: ctl.signal });
    out.playlistStatus = r.status;
    if (!r.ok) return out;
    const pl = await r.text();
    const segs = pl.split('\n').map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
    out.nSeg = segs.length;
    if (!segs.length) { out.step = 'no-segments'; out.sample = pl.slice(0, 160); return out; }
    const map = (pl.match(/#EXT-X-MAP:URI="([^"]+)"/) || [])[1] || null; // đoạn khởi tạo (nếu luồng dạng fMP4)
    const parts = [];
    let n = 0;
    out.step = 'segment';
    if (map) {
      const ir = await fetch(new URL(map, v.url).href, { signal: ctl.signal });
      out.initStatus = ir.status;
      if (!ir.ok) return out;
      const ib = new Uint8Array(await ir.arrayBuffer());
      parts.push(ib); n += ib.length;
    }
    r = await fetch(new URL(segs[segs.length - 1], v.url).href, { signal: ctl.signal });
    out.segStatus = r.status;
    if (!r.ok || !r.body) return out;
    const rd = r.body.getReader();
    let got = 0;
    while (got < maxBytes) {
      const { done, value } = await rd.read();
      if (done) break;
      parts.push(value); got += value.length; n += value.length;
    }
    try { await rd.cancel(); } catch {}
    const all = new Uint8Array(n);
    let o = 0;
    for (const c of parts) { all.set(c, o); o += c.length; }
    let s = '';
    for (let i = 0; i < all.length; i += 0x8000) s += String.fromCharCode.apply(null, all.subarray(i, i + 0x8000));
    out.ext = map ? 'mp4' : 'ts';
    out.n = n;
    out.b64 = btoa(s);
    out.step = 'done';
  } catch (e) {
    out.err = String((e && e.message) || e).slice(0, 160);
  } finally {
    clearTimeout(timer);
    out.ms = Math.round(performance.now() - t0);
  }
  return out;
};

// Cách "stream" cho YouTube: lấy 1 khung hình từ luồng HLS có sẵn trong dữ liệu của chính trang xem.
// NGUYÊN TẮC: chỉ làm khi YouTube KHÔNG hỏi "not a bot". Nếu bảng đó hiện ra — trước, trong hay ngay sau khi tải —
// thì dừng và bỏ kết quả; không tìm cách vượt qua.
async function ytStreamShot(page, getDecoder) {
  const dbg = {};
  const blocked = () => ({ error: BOT_MSG, blocked: true, dbg });
  const botNow = () => page.evaluate(YT_BOT).catch(() => false);
  await sleep(1500); // chờ trình phát ổn định: bảng "not a bot" có thể hiện muộn
  if (await botNow()) return blocked();
  let info = null;
  for (let i = 0; i < 8 && !info; i++) {
    info = await page.evaluate(YT_INFO).catch(() => null);
    if (!info) await sleep(400);
  }
  if (!info) return { error: 'không đọc được dữ liệu trang YouTube', blocked: true, dbg };
  Object.assign(dbg, { status: info.status, reason: info.reason, isLive: info.isLive, hasHls: !!info.hls });
  if (info.status === 'LOGIN_REQUIRED' || /not a bot/i.test(info.reason || '')) return blocked();
  if (info.status && info.status !== 'OK') return { error: `YouTube: ${info.reason || info.status}`, blocked: true, dbg };
  if (!info.hls) return { error: NOPLAY_MSG + ' (trang không kèm link luồng)', blocked: true, dbg };
  const got = (await page.evaluate(YT_GRAB, info.hls, 480, 500000, 9000).catch((e) => ({ err: e.message }))) || {};
  const { b64, ...rest } = got;
  Object.assign(dbg, rest);
  if (await botNow()) return blocked(); // bảng hiện ra trong lúc tải → bỏ, không dùng
  if (!b64) {
    const why = got.err || got.segStatus || got.playlistStatus || got.masterStatus || got.step;
    return { error: `không tải được luồng YouTube (${why})`, blocked: true, dbg };
  }
  const dp = await getDecoder();
  const r = await dp.evaluate((x, o) => window.decodeFrame(x, o), b64, { ext: got.ext || 'ts', max: 1280 });
  if (r && r.ok && r.jpg) return { img: Buffer.from(r.jpg, 'base64'), type: 'image/jpeg', w: r.w, h: r.h, via: 'stream', dbg };
  dbg.dec = ((r && r.log) || []).slice(0, 4);
  return { error: 'không giải mã được khung hình YouTube', dbg };
}

// Cách "page": video đang phát trong trang → chụp đúng khung video (ẩn popup/lớp phủ, cắt viền trơn)
async function captureVideo(page) {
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
 * targets: [{ id, url, cookie, domain, stream, hls }]
 *   stream=true → TikTok: lấy hình từ luồng .flv của phòng
 *   hls=true    → YouTube: nếu trang không phát được mà cũng không bị hỏi "not a bot" thì lấy hình từ luồng HLS trong dữ liệu trang
 * opts.origin: địa chỉ công khai của Worker (nơi có trang giải mã /ff/)
 * Trả: { id: { img, type, via } | { error, blocked? } }   blocked=true: trang từ chối/không phát được → nên giãn lượt thử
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
  if (targets.some((t) => t.stream || t.hls)) getDecoder().catch(() => {});

  const one = async (t) => {
    const page = await browser.newPage();
    try {
      await page.setUserAgent(UA);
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
      await page.goto(t.url, { waitUntil: 'domcontentloaded', timeout: 25000 });
      let streamErr = null;
      if (t.stream) {
        const r = await streamShot(page, flvs, getDecoder).catch((e) => ({ error: e.message }));
        if (r.img) { results[t.id] = r; return; }
        streamErr = r.error;
        // Trình duyệt không tự phát được H.264 thì chụp trang cũng không ra hình → dừng ở đây
        const canPlay = await page
          .evaluate(() => !!(window.MediaSource && MediaSource.isTypeSupported('video/mp4; codecs="avc1.64001f"')))
          .catch(() => true);
        if (!canPlay) { results[t.id] = { error: streamErr }; return; }
      }
      const state = await waitState(page, t.hls ? 9000 : 15000);
      if (state === 'ok') {
        const pr = await captureVideo(page);
        results[t.id] = pr.img || !streamErr ? pr : { ...pr, error: streamErr };
      } else if (state === 'bot') {
        results[t.id] = { error: BOT_MSG, blocked: true };
      } else if (t.hls) {
        // Trình duyệt không phát được (thiếu bộ giải mã) nhưng YouTube không chặn → đọc luồng HLS trong dữ liệu trang
        results[t.id] = await ytStreamShot(page, getDecoder);
      } else if (state === 'noplay') {
        results[t.id] = { error: NOPLAY_MSG, blocked: true };
      } else {
        results[t.id] = { error: streamErr || 'video không phát được (bị chặn / cần đăng nhập / chưa có hình)' };
      }
    } catch (e) {
      results[t.id] = { error: e.message };
    } finally {
      await page.close().catch(() => {});
    }
  };
  // Tối đa 2 trang cùng lúc → nhanh hơn, ảnh mới hơn
  const queue = [...targets];
  await Promise.all([0, 1].map(async () => { for (let t; (t = queue.shift()); ) await one(t); }));
  return results;
}

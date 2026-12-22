// Thử: mở trang live TikTok, nghe dữ liệu chat (im/fetch + WebSocket) mà trang nhận về
import puppeteer from '@cloudflare/puppeteer';
import { checkLive as ytCheck } from '../src/youtube.js';
import { screenshotTargets } from '../src/shot.js';
import { waitState, captureVideo } from '../src/shot-core.js';
import { runCheck } from '../src/check.js';
import main from '../src/index.js';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function strs(b) {
  const out = []; let cur = [];
  const dec = new TextDecoder();
  for (const c of b) {
    if (c >= 0x20) cur.push(c);
    else { if (cur.length >= 3) out.push(dec.decode(new Uint8Array(cur))); cur = []; }
  }
  if (cur.length >= 3) out.push(dec.decode(new Uint8Array(cur)));
  return out;
}
async function gunzipAll(b) {
  // tìm các khối gzip trong gói protobuf và giải nén
  const res = [];
  for (let i = 0; i < b.length - 2; i++) {
    if (b[i] === 0x1f && b[i + 1] === 0x8b && b[i + 2] === 0x08) {
      try {
        const ds = new DecompressionStream('gzip');
        const w = ds.writable.getWriter(); w.write(b.slice(i)).catch(() => {}); w.close().catch(() => {});
        const out = new Uint8Array(await new Response(ds.readable).arrayBuffer());
        res.push(out); break;
      } catch {}
    }
  }
  return res;
}

export default {
  async fetch(req, env) {
    try { return await run(req, env); } catch (e) {
      return new Response(JSON.stringify({ error: String(e && e.stack || e) }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  },
};

async function run(req, env) {
  const url0 = new URL(req.url);
  if (url0.pathname === '/v') return new Response(env.LABV || '');
  // Hai địa chỉ mà scripts/release.mjs hỏi sau mỗi lần cập nhật. /health là mã thật của bot chính (chỉ đọc KV);
  // BROKEN=1 giả làm bản hỏng để thử đường tự quay về bản cũ. Không gọi /setup thật: nó sẽ kéo Telegram sang Worker này.
  if (url0.pathname === '/health') return env.BROKEN ? new Response('{"ok":false,"error":"bản hỏng để thử"}', { status: 500 }) : main.fetch(new Request('https://lab/health'), { ...env, VERSION: env.LABV }, {});
  if (url0.pathname === '/setup') return Response.json({ ok: true, version: env.LABV });
  // Worker thử nghiệm mở trình duyệt (tốn phút trình duyệt) → chỉ chạy khi có khoá do lượt chạy GitHub Actions đặt
  if (!env.LABKEY || url0.searchParams.get('k') !== env.LABKEY) return new Response('locked', { status: 403 });
  if (url0.pathname === '/limits') {
    const out = {};
    for (const k of ['limits', 'sessions', 'history']) {
      try { out[k] = await puppeteer[k](env.BROWSER); } catch (e) { out[k] = 'ERR ' + e.message; }
    }
    if (Array.isArray(out.history)) {
      // gọn: "ngày giờ(UTC) số-giây lý-do" cho mỗi phiên trình duyệt gần đây
      out.historyCount = out.history.length;
      out.history = out.history.map((h) => `${new Date(h.startTime).toISOString().slice(5, 16)} ${Math.round(((h.endTime || Date.now()) - h.startTime) / 1000)}s ${h.closeReasonText || ''}`);
    }
    return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
  }
  // Chẩn đoán: mở trang đúng như bot chính, báo lại trình duyệt thấy gì (video, chữ trên trang, lỗi) + ảnh chụp cả trang
  if (url0.pathname === '/diag') {
    const target = url0.searchParams.get('url');
    const key = url0.searchParams.get('key') || 'lab:diag';
    const waitMs = Number(url0.searchParams.get('w') || 15000);
    const ua = url0.searchParams.get('ua');
    const out = { target };
    const t0 = Date.now();
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const browser = await puppeteer.launch(env.BROWSER);
    try {
      out.chrome = await browser.version().catch((e) => 'ERR ' + e.message);
      const page = await browser.newPage();
      out.uaDefault = await browser.userAgent().catch(() => null);
      if (ua !== 'default') await page.setUserAgent(ua || UA);
      await page.setViewport({ width: 1280, height: 900 });
      if (/youtube\.com/.test(target)) await page.setCookie({ name: 'SOCS', value: 'CAI', domain: '.youtube.com', path: '/' }, { name: 'CONSENT', value: 'YES+1', domain: '.youtube.com', path: '/' });
      const logs = [];
      page.on('console', (m) => { if (logs.length < 25 && /error|warn/i.test(m.type())) logs.push(m.type() + ': ' + m.text().slice(0, 220)); });
      page.on('pageerror', (e) => { if (logs.length < 25) logs.push('pageerror: ' + String(e.message).slice(0, 220)); });
      const failed = [], media = [], status = {};
      page.on('requestfailed', (r) => { if (failed.length < 20) failed.push((r.failure()?.errorText || '') + ' ' + r.url().slice(0, 130)); });
      page.on('response', (r) => {
        const u = r.url();
        status[r.status()] = (status[r.status()] || 0) + 1;
        if (/\.(flv|m3u8|mp4|m4s|ts)(\?|$)|videoplayback|pull-|webcast\/room|youtubei\/v1\/player|check_alive|api-live/.test(u) && media.length < 30) media.push(r.status() + ' ' + u.slice(0, 150));
      });
      let nav = 'ok';
      try { await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 25000 }); } catch (e) { nav = 'ERR ' + e.message; }
      out.nav = nav; out.msNav = Date.now() - t0;
      out.videoOk = await page
        .waitForFunction(() => [...document.querySelectorAll('video')].some((v) => v.videoWidth > 0 && v.readyState >= 2), { timeout: waitMs, polling: 500 })
        .then(() => true).catch(() => false);
      out.msVideo = Date.now() - t0;
      const snap = () => page.evaluate(() => [...document.querySelectorAll('video')].map((v) => {
        const r = v.getBoundingClientRect();
        return { src: (v.currentSrc || v.src || '').slice(0, 90), rs: v.readyState, ns: v.networkState, w: v.videoWidth, h: v.videoHeight, paused: v.paused, muted: v.muted, t: Math.round(v.currentTime * 10) / 10, err: v.error ? v.error.code + ' ' + v.error.message : null, rect: [r.left, r.top, r.width, r.height].map(Math.round) };
      })).catch((e) => 'ERR ' + e.message);
      out.vids = await snap();
      out.page = await page.evaluate(() => {
        const v = document.createElement('video');
        const can = {};
        const types = { h264: 'video/mp4; codecs="avc1.64001f"', aac: 'audio/mp4; codecs="mp4a.40.2"', vp9: 'video/webm; codecs="vp09.00.10.08"', av1: 'video/mp4; codecs="av01.0.05M.08"', hevc: 'video/mp4; codecs="hvc1.1.6.L93.B0"', opus: 'audio/webm; codecs="opus"' };
        for (const k in types) can[k] = (v.canPlayType(types[k]) || 'no') + '/' + (window.MediaSource ? MediaSource.isTypeSupported(types[k]) : 'noMSE');
        return {
          url: location.href, title: document.title, can, ua: navigator.userAgent, webdriver: navigator.webdriver,
          langs: navigator.languages, plat: navigator.platform, hw: navigator.hardwareConcurrency,
          text: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 1000),
          dialogs: [...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].map((d) => (d.innerText || '').replace(/\s+/g, ' ').slice(0, 220)).slice(0, 4),
          iframes: [...document.querySelectorAll('iframe')].map((f) => (f.src || '').slice(0, 110)).slice(0, 8),
          ytErr: (document.querySelector('.ytp-error, #player-error-message-container, ytd-enforcement-message-view-model')?.innerText || '').replace(/\s+/g, ' ').slice(0, 300),
        };
      }).catch((e) => 'ERR ' + e.message);
      const shot1 = await page.screenshot({ type: 'jpeg', quality: 55 }).catch(() => null);
      if (shot1) await env.KV.put(key, shot1, { expirationTtl: 86400 });
      // Thử bấm play (tắt tiếng) + click giữa trình phát xem có phải bị chặn tự phát không
      out.playTry = await page.evaluate(async () => {
        const res = [];
        for (const v of document.querySelectorAll('video')) {
          try { v.muted = true; await v.play(); res.push('ok'); } catch (e) { res.push(String(e.name + ': ' + e.message).slice(0, 140)); }
        }
        return res;
      }).catch((e) => 'ERR ' + e.message);
      await sleep(4000);
      out.afterPlay = await snap();
      if (!out.videoOk) {
        await page.mouse.click(520, 400).catch(() => {});
        await sleep(4000);
        out.afterClick = await snap();
        const shot2 = await page.screenshot({ type: 'jpeg', quality: 55 }).catch(() => null);
        if (shot2) await env.KV.put(key + ':2', shot2, { expirationTtl: 86400 });
      }
      out.logs = logs; out.failed = failed; out.media = media; out.status = status;
    } finally {
      await browser.close().catch(() => {});
    }
    out.ms = Date.now() - t0;
    return new Response(JSON.stringify(out, null, 1), { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  // Chạy thử nguyên vòng kiểm tra của bot chính (src/check.js) nhưng ghi vào vùng KV riêng "labrun:" → không đụng dữ liệu thật
  if (url0.pathname === '/runcheck') {
    const id = url0.searchParams.get('id');
    const pre = 'labrun:';
    const kv = env.KV;
    const senv = {
      BROWSER: env.BROWSER,
      KV: {
        get: (k, ...a) => kv.get(pre + k, ...a),
        put: (k, v, o = {}) => kv.put(pre + k, v, { ...o, expirationTtl: 86400 }),
        delete: (k) => kv.delete(pre + k),
        getWithMetadata: (k, ...a) => kv.getWithMetadata(pre + k, ...a),
      },
    };
    await senv.KV.put('config', JSON.stringify({ users: [id], intervalMin: 10, shotMode: 'screen', notify: false, plan: 'paid', browserDailySec: 2400, flags: {} }));
    await senv.KV.delete('state');
    await senv.KV.delete('fresh');
    const r = await runCheck(senv, { force: true, forceShot: true, origin: url0.origin });
    const u = r.st.users[id] || {};
    const img = await senv.KV.getWithMetadata('img:shot:' + id, 'arrayBuffer');
    delete u.avatar;
    return new Response(JSON.stringify({ user: u, budget: r.st.budget, img: img.value ? { bytes: img.value.byteLength, meta: img.metadata } : null }, null, 1), { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  // Giả lập đúng lượt TRMNL lấy dữ liệu: gọi thẳng /trmnl của bot chính (src/index.js) trên vùng KV riêng "labrun:".
  // Trước đó chạy 1 vòng kiểm tra để biết ai đang live, rồi đánh dấu hình là "cũ" để /trmnl phải chụp lại → đo thời gian trả lời.
  if (url0.pathname === '/trmnlsim') {
    const ids = (url0.searchParams.get('ids') || '').split(',').filter(Boolean);
    const pre = 'labrun:';
    const kv = env.KV;
    const senv = {
      BROWSER: env.BROWSER,
      KV: {
        get: (k, ...a) => kv.get(pre + k, ...a),
        put: (k, v, o = {}) => kv.put(pre + k, v, { ...o, expirationTtl: 86400 }),
        delete: (k) => kv.delete(pre + k),
        getWithMetadata: (k, ...a) => kv.getWithMetadata(pre + k, ...a),
      },
    };
    // keep=1: dùng tiếp trạng thái do /runcheck vừa ghi (như bot thật: mỗi buổi live chỉ mở trang YouTube 1 lần)
    const keep = url0.searchParams.get('keep') === '1';
    if (!keep) {
      await senv.KV.put('config', JSON.stringify({ users: ids, intervalMin: 10, shotMode: 'screen', notify: false, plan: 'paid', browserDailySec: 2400, flags: {} }));
      await senv.KV.delete('state');
      await senv.KV.delete('fresh');
    }
    let r0 = keep ? { st: JSON.parse((await senv.KV.get('state')) || '{"users":{}}') } : await runCheck(senv, { force: true, forceShot: true, origin: url0.origin });
    // TikTok đôi lúc chặn 1 lượt hỏi trạng thái → hỏi lại (tối đa 2 lần) để bài thử có người đang live
    for (let k = 0; !keep && k < 2 && ids.some((id) => r0.st.users[id]?.unknown); k++) {
      await new Promise((r) => setTimeout(r, 4000));
      r0 = await runCheck(senv, { force: true, forceShot: true, origin: url0.origin });
    }
    const st0 = r0.st;
    const first = Object.fromEntries(ids.map((id) => [id, { live: st0.users[id]?.live, unknown: st0.users[id]?.unknown, checkErr: st0.users[id]?.error, kind: st0.users[id]?.shotKind, via: st0.users[id]?.shotVia, err: st0.users[id]?.shotError }]));
    for (const id of ids) if (st0.users[id] && st0.users[id].shotAt) st0.users[id].shotAt -= 10 * 60000; // coi như hình đã cũ 10 phút
    const oldAt = Object.fromEntries(ids.map((id) => [id, st0.users[id]?.shotAt || null]));
    await senv.KV.put('state', JSON.stringify(st0));
    const waits = [];
    const ctx = { waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})) };
    const runs = [];
    for (let k = 0; k < Number(url0.searchParams.get('n') || 1); k++) {
      if (k) await new Promise((r) => setTimeout(r, Number(url0.searchParams.get('gap') || 0)));
      if (k) { // lượt sau: lại coi hình là cũ (cả trong "state" lẫn "fresh")
        const s = JSON.parse(await senv.KV.get('state'));
        for (const id of ids) if (s.users[id] && s.users[id].shotAt) s.users[id].shotAt -= 10 * 60000;
        await senv.KV.put('state', JSON.stringify(s));
        const f = JSON.parse((await senv.KV.get('fresh')) || '{}');
        for (const id of ids) if (f.users && f.users[id]) f.users[id].shotAt -= 10 * 60000;
        await senv.KV.put('fresh', JSON.stringify(f));
      }
      const t0 = Date.now();
      const res = await main.fetch(new Request(url0.origin + '/trmnl'), senv, ctx);
      const tookMs = Date.now() - t0;
      const payload = await res.json();
      await Promise.all(waits.splice(0));
      const f1 = JSON.parse((await senv.KV.get('fresh')) || '{}');
      runs.push({
        tookMs, status: res.status,
        users: payload.users.map((u) => ({ id: u.id, live: u.live, screen: u.screen, status: u.status, image: u.image ? u.image.replace(/^.*\/img/, '/img') : null, ar: u.ar })),
        layout: payload.layout && { sb: payload.layout.sb, sw: payload.layout.sw, cells: payload.layout.cells.length, off: !!payload.layout.off },
        sync: f1.sync, freshMs: f1.ms, freshUsers: Object.keys(f1.users || {}),
      });
    }
    const polls = await senv.KV.get('polls');
    return new Response(JSON.stringify({ first, oldAt, runs, polls }, null, 1), { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  // Xem dữ liệu trang live TikTok: link luồng nằm ở đâu (đường dẫn JSON) và trang tự tải luồng nào
  if (url0.pathname === '/ttstate') {
    const u = url0.searchParams.get('u');
    const out = { u };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const browser = await puppeteer.launch(env.BROWSER);
    try {
      const page = await browser.newPage();
      await page.setUserAgent(UA);
      await page.setViewport({ width: 1280, height: 900 });
      const net = [];
      page.on('response', (r) => { const x = r.url(); if (/\.flv(\?|$)/.test(x)) net.push(`${r.status()} +${Date.now() - t0}ms ${x.split('?')[0].slice(0, 110)}`); });
      const t0 = Date.now();
      await page.goto(`https://www.tiktok.com/@${u}/live`, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await sleep(7000);
      out.net = net;
      out.state = await page.evaluate(() => {
        const res = { scripts: [], flv: [] };
        const short = (x) => x.split('?')[0].slice(0, 100);
        const walk = (v, path, depth) => {
          if (depth > 16 || res.flv.length > 40) return;
          if (typeof v === 'string') {
            if (/^https?:\/\/[^\s"]+\.flv(\?|$)/.test(v)) res.flv.push(path + ' = ' + short(v));
            else if (v.length > 20 && v.length < 300000 && (v[0] === '{' || v[0] === '[') && v.includes('.flv')) { try { walk(JSON.parse(v), path + '<json>', depth + 1); } catch {} }
          } else if (v && typeof v === 'object') { for (const k in v) walk(v[k], path + '.' + k, depth + 1); }
        };
        for (const s of document.querySelectorAll('script[type="application/json"], script#SIGI_STATE')) {
          const t = s.textContent || '';
          let keys = null;
          try { const j = JSON.parse(t); keys = Object.keys(j).slice(0, 30); if (t.includes('.flv')) walk(j, '#' + (s.id || '?'), 0); } catch {}
          res.scripts.push({ id: s.id, len: t.length, hasFlv: t.includes('.flv'), keys });
        }
        res.videos = document.querySelectorAll('video').length;
        return res;
      }).catch((e) => 'ERR ' + e.message);
    } finally {
      await browser.close().catch(() => {});
    }
    return new Response(JSON.stringify(out, null, 1), { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  // YouTube: trình duyệt này phát được kiểu video nào, trang live ở trạng thái nào,
  // và trang có gửi kèm ảnh xem trước của buổi live (storyboard — ảnh nhỏ hiện khi rê chuột trên thanh thời gian) không.
  // Mở trang như người xem bình thường; YouTube hỏi "not a bot" thì dừng, không làm gì thêm.
  if (url0.pathname === '/ytprobe') {
    const vid = url0.searchParams.get('v');
    const lab = url0.searchParams.get('lab') === '1';
    const out = { vid, lab };
    const t0 = Date.now();
    const browser = await puppeteer.launch(env.BROWSER, lab ? { lab: true } : {});
    try {
      out.chrome = await browser.version().catch((e) => 'ERR ' + e.message);
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 900 });
      await page.setCookie({ name: 'SOCS', value: 'CAI', domain: '.youtube.com', path: '/' }, { name: 'CONSENT', value: 'YES+1', domain: '.youtube.com', path: '/' });
      await page.goto(`https://www.youtube.com/watch?v=${vid}`, { waitUntil: 'domcontentloaded', timeout: 25000 });
      out.codecs = await page.evaluate(() => {
        const c = (t) => { try { return MediaSource.isTypeSupported(t); } catch { return null; } };
        return { h264: c('video/mp4; codecs="avc1.4d401f"'), aac: c('audio/mp4; codecs="mp4a.40.2"'), vp9: c('video/webm; codecs="vp9"'), av1: c('video/mp4; codecs="av01.0.05M.08"'), opus: c('audio/webm; codecs="opus"') };
      });
      out.state = await waitState(page, 15000);
      out.page = await page.evaluate(() => {
        const p = window.ytInitialPlayerResponse || {};
        const mf = (p.microformat && p.microformat.playerMicroformatRenderer) || {};
        const sb = p.storyboards || {};
        return {
          status: p.playabilityStatus && p.playabilityStatus.status,
          reason: p.playabilityStatus && p.playabilityStatus.reason,
          isLive: p.videoDetails && p.videoDetails.isLive,
          latency: p.videoDetails && p.videoDetails.latencyClass,
          live: mf.liveBroadcastDetails,
          storyboard: (sb.playerLiveStoryboardSpecRenderer || sb.playerStoryboardSpecRenderer || {}).spec || null,
          storyboardKind: Object.keys(sb)[0] || null,
          segSec: [...new Set(((p.streamingData && p.streamingData.adaptiveFormats) || []).map((f) => f.targetDurationSec))],
          types: [...new Set(((p.streamingData && p.streamingData.adaptiveFormats) || []).map((f) => (f.mimeType || '').replace(/^.*codecs="([^".]+).*$/, '$1')))],
        };
      });
      if (out.state === 'ok') {
        const x = await captureVideo(page);
        if (x.img) { out.shotKey = `lab:ytshot:${vid}`; out.shotBytes = x.img.length; await env.KV.put(out.shotKey, x.img, { expirationTtl: 86400 }); } else out.shotErr = x.error;
      }
      out.msBrowser = Date.now() - t0;
    } finally {
      await browser.close().catch(() => {});
    }
    // Ảnh xem trước: mẫu link do chính trang gửi: "https://i.ytimg.com/sb/<id>/storyboard_live_…/M$M.jpg?rs=…#rộng#cao#cột#hàng"
    // Mỗi tấm M chứa cột×hàng ô, mỗi ô là 1 đoạn (segSec giây) của buổi live → tấm mới nhất ≈ (bây giờ − lúc bắt đầu) / segSec / (cột×hàng)
    const pg = out.page || {};
    if (out.state !== 'bot' && pg.status === 'OK' && pg.storyboardKind === 'playerLiveStoryboardSpecRenderer' && pg.storyboard) {
      const [tpl, w, h, cols, rows] = pg.storyboard.split('#');
      const per = Number(cols) * Number(rows);
      const seg = pg.segSec.find((x) => x > 0) || 5;
      const start = pg.live && Date.parse(pg.live.startTimestamp);
      out.sb = { w: Number(w), h: Number(h), cols: Number(cols), rows: Number(rows), seg, tries: [] };
      if (start) {
        const guess = Math.floor((Date.now() - start) / 1000 / seg / per);
        out.sb.guess = guess;
        for (const d of [1, 0, -1, -2, -3, -5, -8, -12]) {
          const m = guess + d;
          if (m < 0) break;
          const r = await fetch(tpl.replace('$M', String(m)));
          const b = r.ok ? await r.arrayBuffer() : null;
          out.sb.tries.push(`${m}:${r.status}:${b ? b.byteLength : 0}`);
          if (r.status === 403) break; // máy chủ ảnh từ chối → thôi
          if (b && b.byteLength > 1500) { out.sb.key = `lab:ytsb:${vid}`; await env.KV.put(out.sb.key, b, { expirationTtl: 86400 }); break; }
        }
      }
    }
    return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  if (url0.pathname === '/shot') {
    const target = url0.searchParams.get('url');
    // Chạy đúng đoạn mã của bot chính (src/shot.js) với 1 trang live
    const isTT = /tiktok\.com/.test(target);
    const r = await screenshotTargets(env, [isTT
      ? { id: 'x', url: target, domain: '.tiktok.com', stream: true }
      : { id: 'x', url: target, cookie: 'SOCS=CAI; CONSENT=YES+1', domain: '.youtube.com' }], { origin: url0.origin });
    const x = r.results.x || {};
    const key = url0.searchParams.get('key') || 'lab:shot';
    if (x.img && env.KV) await env.KV.put(key, x.img, { expirationTtl: 86400 });
    return new Response(JSON.stringify({ ok: !!x.img, via: x.via, type: x.type, bytes: x.img ? x.img.length : 0, w: x.w, h: x.h, error: x.error, blocked: x.blocked, ms: r.ms, key, dbg: x.dbg }), { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  if (url0.pathname === '/ytraw') {
    const h0 = url0.searchParams.get('h');
    const r = await fetch(`https://www.youtube.com/@${h0}/streams`, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'accept-language': 'en-US,en;q=0.9', cookie: 'SOCS=CAI; CONSENT=YES+1' } });
    const t = await r.text();
    const out = { len: t.length, counts: {}, snips: {} };
    for (const k of ['watching', 'LIVE_NOW', '"LIVE"', 'isLive', 'lockupViewModel', 'videoRenderer', 'BADGE_STYLE', 'Streamed', 'live_now', 'LIVE']) {
      out.counts[k] = t.split(k).length - 1;
    }
    for (const k of ['watching', 'LIVE_NOW', '"LIVE"']) {
      const i = t.indexOf(k);
      if (i >= 0) out.snips[k] = t.slice(Math.max(0, i - 900), i + 200);
    }
    return new Response(JSON.stringify(out, null, 1), { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  if (url0.pathname === '/yt') {
    const r = await ytCheck(url0.searchParams.get('h'), env);
    delete r.avatar;
    return new Response(JSON.stringify(r, null, 1), { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  {
    const u = new URL(req.url).searchParams.get('u') || 'quakhu.cuaanh';
    const wait = Number(new URL(req.url).searchParams.get('w') || 10000);
    const t0 = Date.now();
    const log = { http: [], ws: 0, wsBytes: 0, strings: [] };
    const bufs = [];
    const browser = await puppeteer.launch(env.BROWSER);
    try {
      const page = await browser.newPage();
      await page.setUserAgent(UA);
      await page.setViewport({ width: 1280, height: 900 });
      page.on('response', async (r) => {
        const url = r.url();
        if (/webcast\/im\/(fetch|push)/.test(url)) {
          try {
            const b = new Uint8Array(await r.buffer());
            log.http.push({ url: url.slice(0, 90), status: r.status(), len: b.length });
            bufs.push(b);
          } catch (e) { log.http.push({ url: url.slice(0, 90), err: String(e) }); }
        }
      });
      let cdp = null;
      try { cdp = await page.target().createCDPSession(); await cdp.send('Network.enable'); } catch (e) { log.cdpErr = String(e); }
      if (cdp) {
      cdp.on('Network.webSocketCreated', (e) => { log.wsUrl = (e.url || '').slice(0, 120); });
      cdp.on('Network.webSocketFrameReceived', (e) => {
        log.ws++;
        const p = e.response.payloadData || '';
        try {
          const b = e.response.opcode === 2 ? Uint8Array.from(atob(p), (c) => c.charCodeAt(0)) : new TextEncoder().encode(p);
          log.wsBytes += b.length; bufs.push(b);
        } catch {}
      });
      }
      await page.goto(`https://www.tiktok.com/@${u}/live`, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await new Promise((r) => setTimeout(r, wait));
    } finally {
      await browser.close().catch(() => {});
    }
    const seen = new Set();
    for (const b of bufs) {
      for (const x of [b, ...(await gunzipAll(b))]) {
        for (const s of strs(x)) {
          if (/WebcastChatMessage|WebcastMemberMessage|WebcastGiftMessage|WebcastLikeMessage|WebcastSocialMessage/.test(s)) log.types = [...new Set([...(log.types || []), s.match(/Webcast\w+/)[0]])];
          if (s.length >= 2 && s.length < 200 && /[a-zA-ZÀ-ỹ]/.test(s) && !/^https?:|\.(png|webp|jpe?g)|~tplv|tos-|p\d+-|[A-Za-z0-9+/=_-]{30,}/.test(s) && !seen.has(s)) {
            seen.add(s); log.strings.push(s);
          }
        }
      }
    }
    log.strings = log.strings.slice(0, 150);
    log.ms = Date.now() - t0;
    return new Response(JSON.stringify(log, null, 1), { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
}

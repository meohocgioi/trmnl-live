// Thử: mở trang live TikTok, nghe dữ liệu chat (im/fetch + WebSocket) mà trang nhận về
import puppeteer from '@cloudflare/puppeteer';
import { checkLive as ytCheck } from '../src/youtube.js';
import { screenshotTargets } from '../src/shot.js';
import { runCheck } from '../src/check.js';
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
    const r = await runCheck(senv, { force: true, forceShot: true, origin: url0.origin });
    const u = r.st.users[id] || {};
    const img = await senv.KV.getWithMetadata('img:shot:' + id, 'arrayBuffer');
    delete u.avatar;
    return new Response(JSON.stringify({ user: u, budget: r.st.budget, img: img.value ? { bytes: img.value.byteLength, meta: img.metadata } : null }, null, 1), { headers: { 'content-type': 'application/json; charset=utf-8' } });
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
  // Ảnh công khai của YouTube (i.ytimg.com — cùng chỗ với thumbnail bot đang dùng): trong lúc live, ảnh nào là khung hình thật và có tự làm mới?
  if (url0.pathname === '/ytthumbs') {
    const id = url0.searchParams.get('v');
    const names = ['maxresdefault_live', 'hq720_live', 'sddefault_live', 'hqdefault_live', 'mqdefault_live', 'default_live', 'maxresdefault', 'hq720', 'sddefault', 'hqdefault',
      '0', '1', '2', '3', 'mq1', 'mq2', 'mq3', 'hq1', 'hq2', 'hq3', 'sd1', 'sd2', 'sd3', 'maxres1', 'maxres2', 'maxres3'];
    const save = (url0.searchParams.get('save') || 'hqdefault_live,hqdefault,hq1,hq2,hq3').split(',');
    const thumbs = {};
    await Promise.all(names.map(async (n) => {
      try {
        const r = await fetch(`https://i.ytimg.com/vi/${id}/${n}.jpg`, { headers: { 'user-agent': UA } });
        const b = new Uint8Array(await r.arrayBuffer());
        const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-1', b))].slice(0, 4).map((x) => x.toString(16).padStart(2, '0')).join('');
        thumbs[n] = `${r.status} ${b.length}B ${hash} etag=${r.headers.get('etag')} lm=${r.headers.get('last-modified')} cc=${r.headers.get('cache-control')} age=${r.headers.get('age')}`;
        if (r.status === 200 && save.includes(n)) await env.KV.put(`lab:ytthumb:${id}:${n}`, b, { expirationTtl: 86400 });
      } catch (e) { thumbs[n] = 'ERR ' + e.message; }
    }));
    return new Response(JSON.stringify({ id, now: new Date().toISOString(), thumbs }, null, 1), { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  // YouTube: dữ liệu trang xem có kèm link luồng nào không (HLS / DASH / link từng định dạng)? Bị hỏi "not a bot" thì dừng.
  if (url0.pathname === '/ytdata') {
    const id = url0.searchParams.get('v');
    const out = { id };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const browser = await puppeteer.launch(env.BROWSER);
    try {
      const page = await browser.newPage();
      await page.setUserAgent(UA);
      await page.setViewport({ width: 1280, height: 900 });
      await page.setCookie({ name: 'SOCS', value: 'CAI', domain: '.youtube.com', path: '/' }, { name: 'CONSENT', value: 'YES+1', domain: '.youtube.com', path: '/' });
      await page.goto(`https://www.youtube.com/watch?v=${id}`, { waitUntil: 'domcontentloaded', timeout: 25000 });
      const isBot = () => page.evaluate(() => /confirm you.{0,3}re not a bot/i.test((document.body && document.body.innerText) || '')).catch(() => false);
      out.state = await page.waitForFunction(() => {
        if ([...document.querySelectorAll('video')].some((v) => v.videoWidth > 0 && v.readyState >= 2)) return 'ok';
        const t = (document.body && document.body.innerText) || '';
        if (/confirm you.{0,3}re not a bot/i.test(t)) return 'bot';
        if (/your browser can.{0,3}t play this video/i.test(t)) return 'noplay';
        return false;
      }, { timeout: 9000, polling: 500 }).then((h) => h.jsonValue()).catch(() => null);
      if (out.state !== 'bot') { await sleep(1500); if (await isBot()) out.state = 'bot'; }
      if (out.state !== 'bot') {
        out.data = await page.evaluate(() => {
          const pr = window.ytInitialPlayerResponse;
          if (!pr) return null;
          const sd = pr.streamingData || {};
          const fm = sd.adaptiveFormats || [];
          return {
            status: pr.playabilityStatus && pr.playabilityStatus.status,
            keys: Object.keys(sd),
            hls: !!sd.hlsManifestUrl, dash: !!sd.dashManifestUrl, sabr: !!sd.serverAbrStreamingUrl,
            nAdaptive: fm.length, nWithUrl: fm.filter((x) => x.url).length, nCipher: fm.filter((x) => x.signatureCipher || x.cipher).length,
            formats: fm.slice(0, 14).map((x) => `${x.itag} ${String(x.mimeType || '').slice(0, 36)} ${x.height || ''} ${x.url ? 'url' : x.signatureCipher ? 'cipher' : 'none'}`),
            nFormats: (sd.formats || []).length,
          };
        }).catch((e) => 'ERR ' + e.message);
        if (out.data && out.data.dash) {
          out.mpd = await page.evaluate(async (ms) => {
            const u = window.ytInitialPlayerResponse.streamingData.dashManifestUrl;
            const ctl = new AbortController();
            const tm = setTimeout(() => ctl.abort(), ms);
            try {
              const r = await fetch(u, { signal: ctl.signal });
              const t = await r.text();
              const doc = new DOMParser().parseFromString(t, 'application/xml');
              const count = (n) => doc.getElementsByTagName(n).length;
              const attrs = (e) => (e ? Object.fromEntries([...e.attributes].map((a) => [a.name, a.value.replace(/^https?:\/\/[^/]+/, 'https://HOST').slice(0, 70)])) : null);
              const segs = doc.getElementsByTagName('SegmentURL');
              const base = doc.getElementsByTagName('BaseURL')[0];
              return {
                status: r.status, len: t.length, root: attrs(doc.documentElement),
                counts: { AdaptationSet: count('AdaptationSet'), Representation: count('Representation'), BaseURL: count('BaseURL'), SegmentTemplate: count('SegmentTemplate'), SegmentList: count('SegmentList'), SegmentURL: count('SegmentURL'), S: count('S'), Initialization: count('Initialization') },
                reps: [...doc.getElementsByTagName('Representation')].slice(0, 16).map((e) => `${e.getAttribute('id')} ${e.getAttribute('codecs')} ${e.getAttribute('height') || ''}`),
                segTemplate: attrs(doc.getElementsByTagName('SegmentTemplate')[0]), segList: attrs(doc.getElementsByTagName('SegmentList')[0]),
                baseSample: base ? base.textContent.replace(/^https?:\/\/[^/]+/, 'https://HOST').slice(0, 60) : null,
                lastSeg: attrs(segs[segs.length - 1]), init: attrs(doc.getElementsByTagName('Initialization')[0]),
              };
            } catch (e) { return { err: String((e && e.message) || e) }; } finally { clearTimeout(tm); }
          }, 8000).catch((e) => ({ err: e.message }));
          if (await isBot()) { out.state = 'bot'; delete out.mpd; }
        }
      }
    } finally {
      await browser.close().catch(() => {});
    }
    return new Response(JSON.stringify(out, null, 1), { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  // YouTube: trang không kèm HLS/DASH nhưng mỗi định dạng có link luồng riêng → thử tải phần đầu đoạn mới nhất của bản H.264 ~480p
  // và giải mã 1 khung hình. Bị hỏi "not a bot" (trước/trong/sau) thì dừng và bỏ kết quả.
  if (url0.pathname === '/ytseg') {
    const id = url0.searchParams.get('v');
    const key = url0.searchParams.get('key') || 'lab:ytseg';
    const out = { id };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const t0 = Date.now();
    const browser = await puppeteer.launch(env.BROWSER);
    try {
      const page = await browser.newPage();
      await page.setUserAgent(UA);
      await page.setViewport({ width: 1280, height: 900 });
      await page.setCookie({ name: 'SOCS', value: 'CAI', domain: '.youtube.com', path: '/' }, { name: 'CONSENT', value: 'YES+1', domain: '.youtube.com', path: '/' });
      const dpP = (async () => { const p = await browser.newPage(); await p.goto(url0.origin + '/ff/', { waitUntil: 'load', timeout: 20000 }); p.evaluate(() => window.ffWarm()).catch(() => {}); return p; })();
      dpP.catch(() => {});
      await page.goto(`https://www.youtube.com/watch?v=${id}`, { waitUntil: 'domcontentloaded', timeout: 25000 });
      const isBot = () => page.evaluate(() => /confirm you.{0,3}re not a bot/i.test((document.body && document.body.innerText) || '')).catch(() => false);
      out.state = await page.waitForFunction(() => {
        if ([...document.querySelectorAll('video')].some((v) => v.videoWidth > 0 && v.readyState >= 2)) return 'ok';
        const t = (document.body && document.body.innerText) || '';
        if (/confirm you.{0,3}re not a bot/i.test(t)) return 'bot';
        if (/your browser can.{0,3}t play this video/i.test(t)) return 'noplay';
        return false;
      }, { timeout: 9000, polling: 500 }).then((h) => h.jsonValue()).catch(() => null);
      if (out.state !== 'bot') { await sleep(1500); if (await isBot()) out.state = 'bot'; }
      if (out.state !== 'bot') {
        const got = await page.evaluate(async (wantH, maxBytes, ms) => {
          const res = {};
          const pr = window.ytInitialPlayerResponse;
          const fm = ((pr && pr.streamingData && pr.streamingData.adaptiveFormats) || []).filter((x) => x.url && /^video\/mp4/.test(x.mimeType || '') && /avc1/.test(x.mimeType || '') && x.height);
          if (!fm.length) { res.err = 'no avc1 format with url'; return res; }
          fm.sort((a, b) => Math.abs(a.height - wantH) - Math.abs(b.height - wantH));
          const f0 = fm[0];
          res.itag = f0.itag; res.height = f0.height; res.mime = f0.mimeType;
          const u = new URL(f0.url);
          res.host = u.host.replace(/^[^.]+/, 'rr*'); res.params = [...u.searchParams.keys()].join(',');
          const ctl = new AbortController();
          const tm = setTimeout(() => ctl.abort(), ms);
          const t1 = performance.now();
          try {
            const r = await fetch(f0.url, { signal: ctl.signal });
            res.status = r.status; res.type = r.headers.get('content-type'); res.len = r.headers.get('content-length');
            res.head = {}; for (const h of ['x-head-seqnum', 'x-sequence-num', 'x-head-time-millis', 'x-walltime-ms']) res.head[h] = r.headers.get(h);
            if (r.ok && r.body) {
              const rd = r.body.getReader(); const parts = []; let n = 0;
              while (n < maxBytes) { const { done, value } = await rd.read(); if (done) break; parts.push(value); n += value.length; }
              try { await rd.cancel(); } catch {}
              const all = new Uint8Array(n); let o = 0; for (const c of parts) { all.set(c, o); o += c.length; }
              res.n = n;
              // các hộp MP4 ở đầu đoạn (ftyp/moov/moof/mdat…) để biết đoạn có tự chứa phần khởi tạo không
              const boxes = []; let p = 0;
              while (p + 8 <= all.length && boxes.length < 12) {
                const size = ((all[p] << 24) | (all[p + 1] << 16) | (all[p + 2] << 8) | all[p + 3]) >>> 0;
                const type = String.fromCharCode(all[p + 4], all[p + 5], all[p + 6], all[p + 7]);
                if (!/^[a-zA-Z0-9 ]{4}$/.test(type) || size < 8) { boxes.push('?' + [...all.slice(p, p + 8)].map((b) => b.toString(16).padStart(2, '0')).join('')); break; }
                boxes.push(type + ':' + size); p += size;
              }
              res.boxes = boxes;
              let s2 = ''; for (let i = 0; i < all.length; i += 0x8000) s2 += String.fromCharCode.apply(null, all.subarray(i, i + 0x8000));
              res.b64 = btoa(s2);
            }
          } catch (e) { res.err = String((e && e.message) || e).slice(0, 160); } finally { clearTimeout(tm); res.ms = Math.round(performance.now() - t1); }
          return res;
        }, 480, 600000, 9000).catch((e) => ({ err: e.message }));
        const { b64, ...rest } = got || {};
        out.seg = rest;
        if (await isBot()) { out.state = 'bot'; out.note = 'bang not-a-bot hien sau khi tai → bo ket qua'; }
        else if (b64) {
          const dp = await dpP;
          const r = await dp.evaluate((x, o) => window.decodeFrame(x, o), b64, { ext: 'mp4', max: 1280 }).catch((e) => ({ ok: false, err: e.message }));
          const { jpg, ...dr } = r || {};
          out.dec = dr;
          if (jpg) await env.KV.put(key, Uint8Array.from(atob(jpg), (c) => c.charCodeAt(0)), { expirationTtl: 86400 });
        }
      }
    } finally {
      await browser.close().catch(() => {});
    }
    out.ms = Date.now() - t0; out.key = key;
    return new Response(JSON.stringify(out, null, 1), { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  if (url0.pathname === '/shot') {
    const target = url0.searchParams.get('url');
    // Chạy đúng đoạn mã của bot chính (src/shot.js) với 1 trang live
    const isTT = /tiktok\.com/.test(target);
    const r = await screenshotTargets(env, [isTT
      ? { id: 'x', url: target, domain: '.tiktok.com', stream: true }
      : { id: 'x', url: target, cookie: 'SOCS=CAI; CONSENT=YES+1', domain: '.youtube.com', hls: url0.searchParams.get('hls') !== '0' }], { origin: url0.origin });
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

import { runCheck, freshShots } from './check.js';
import { getConfig, getState, getImage, getPolls, recordPoll, pollSchedule, jitDue, ytDue } from './store.js';
import { handleTelegram, setupWebhook } from './telegram.js';
import { buildPayload } from './payload.js';

const json = (o, status = 200) =>
  new Response(JSON.stringify(o, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

// Dữ liệu cho TRMNL (Polling)
async function trmnlPayload(env, origin, fresh = {}) {
  const st = await getState(env);
  // hình vừa chụp xong có thể chưa kịp ghi vào trạng thái → ghép vào đây để TRMNL nhận đúng hình mới
  for (const [id, f] of Object.entries(fresh || {})) if (st.users[id]) Object.assign(st.users[id], f);
  return buildPayload(await getConfig(env), st, origin);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;

    if (p === '/') return json({ ok: true, name: 'trmnl-live' });

    // Tự kiểm tra, GitHub gọi sau mỗi lần cập nhật: đọc được cài đặt + trạng thái và dựng được dữ liệu cho TRMNL.
    // Chỉ đọc: không chụp hình, không tính là một lượt TRMNL lấy dữ liệu.
    if (p === '/health') {
      const me = { name: 'trmnl-live', version: env.VERSION || null };
      try {
        const d = await trmnlPayload(env, url.origin);
        return json({ ok: true, ...me, users: d.users.length });
      } catch (e) {
        return json({ ok: false, ...me, error: e.message }, 500);
      }
    }

    if (p === '/trmnl') {
      ctx.waitUntil(recordPoll(env).catch(() => {}));
      ctx.waitUntil(rememberOrigin(env, url.origin).catch(() => {}));
      // Có người đang chiếu hình live → chụp lại hình đang phát NGAY LÚC NÀY rồi mới trả lời.
      // TRMNL chờ tối đa 10 giây, bot tự dừng chờ sau 7 giây (hình chưa kịp thì dùng hình gần nhất, phần còn lại chạy tiếp ở nền).
      const fresh = await freshShots(env, ctx, { origin: url.origin }).catch((e) => ({ done: {}, error: e.message }));
      return json(await trmnlPayload(env, url.origin, fresh.done));
    }

    const m = p.match(/^\/img\/(shot|avatar)\/([\w.@-]+)$/);
    if (m) {
      const { value, metadata } = await getImage(env, `${m[1]}:${m[2]}`);
      if (!value) return new Response('no image', { status: 404 });
      return new Response(value, {
        headers: { 'content-type': metadata?.type || 'image/png', 'cache-control': 'public, max-age=60' },
      });
    }

    const dbg = p.match(/^\/debug\/([\w.@-]+)$/);
    if (dbg) {
      const { checkOne } = await import('./check.js');
      const { parseEntry } = await import('./platforms.js');
      const e = parseEntry(dbg[1].replace(/^(tt|yt|fb)-/, '$1 '));
      if (!e) return json({ error: 'id không hợp lệ' }, 400);
      return json({ id: e.id, ...(await checkOne(e.id, env)) });
    }

    // Thử đọc trang YouTube/Facebook từ Cloudflare (chẩn đoán)
    if (p === '/probe') {
      const target = url.searchParams.get('u') || '';
      if (!/^https:\/\/(www\.|m\.)?(youtube\.com|facebook\.com)\//.test(target)) return json({ error: 'host' }, 400);
      const uas = {
        chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        fbbot: 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
        google: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      };
      const ua = uas[url.searchParams.get('ua')] || uas.chrome;
      const r = await fetch(target, {
        headers: { 'user-agent': ua, 'accept-language': 'en-US,en;q=0.9', cookie: 'SOCS=CAI; CONSENT=YES+1' },
      });
      const h = await r.text();
      const pick = (re) => (h.match(re) || [])[1] || null;
      const markers = {};
      for (const k of ['isLiveNow":true', 'isLive":true', 'isUpcoming":true', 'is_live_streaming', '"is_live":true',
        'broadcast_status":"LIVE', 'LIVE_STREAM', 'login', 'checkpoint', 'live_video', 'watching now']) {
        const i = h.indexOf(k);
        markers[k] = i < 0 ? 0 : h.split(k).length - 1;
      }
      const snip = (k) => { const i = h.indexOf(k); return i < 0 ? null : h.slice(Math.max(0, i - 150), i + 250); };
      return json({
        status: r.status, finalUrl: r.url, len: h.length,
        title: pick(/<title[^>]*>([^<]*)/), ogTitle: pick(/property="og:title" content="([^"]*)/),
        ogUrl: pick(/property="og:url" content="([^"]*)/), canonical: pick(/rel="canonical" href="([^"]*)/),
        ogImage: pick(/property="og:image" content="([^"]*)/), ogType: pick(/property="og:type" content="([^"]*)/),
        markers, snipLive: snip(url.searchParams.get('k') || 'is_live'),
      });
    }

    if (p === '/tg' && req.method === 'POST') return handleTelegram(req, env, ctx);

    if (p === '/setup') {
      // ?v=… : GitHub chỉ muốn nói chuyện với bản này; bản cũ còn trả lời trong lúc bản mới đang lan ra thì không làm gì
      const want = url.searchParams.get('v');
      if (want && want !== env.VERSION) return json({ ok: false, version: env.VERSION || null, error: 'chưa phải bản cần' });
      await rememberOrigin(env, url.origin).catch(() => {});
      return json(await setupWebhook(env, url.origin));
    }

    return new Response('Not found', { status: 404 });
  },

  // Cron mỗi phút: kiểm tra theo lịch; quanh lúc TRMNL sắp lấy dữ liệu thì chụp lại mỗi phút để hình luôn mới
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env).catch((e) => console.error('tick', e)));
  },
};

async function tick(env) {
  const now = Date.now();
  const sch = pollSchedule(await getPolls(env), now);
  if (sch && now >= sch.from && now <= sch.to) {
    const [cfg, st] = await Promise.all([getConfig(env), getState(env)]);
    if (jitDue(sch, cfg, st, now)) return runCheck(env, { force: true, jit: true });
    const yt = cfg.users.find((id) => ytDue(id, cfg, st, sch, now));
    if (yt) return runCheck(env, { force: true, jit: true, only: yt });
  }
  return runCheck(env);
}

// Ghi lại địa chỉ công khai của Worker: lượt kiểm tra theo lịch (cron) cần nó để mở trang giải mã /ff/
let knownOrigin = null;
async function rememberOrigin(env, origin) {
  if (knownOrigin === origin) return;
  if ((await env.KV.get('origin')) !== origin) await env.KV.put('origin', origin);
  knownOrigin = origin;
}

// Vòng kiểm tra: xem ai đang live (TikTok / YouTube / Facebook), chụp ảnh, lưu trạng thái, báo Telegram
import { checkLive as ttCheck, UA } from './tiktok.js';
import { checkLive as ytCheck } from './youtube.js';
import { checkLive as fbCheck } from './facebook.js';
import { idInfo } from './platforms.js';
import { screenshotTargets, browserUsedSec } from './shot.js';
import { boxShots } from './box.js';
import { latestPreview } from './yt-preview.js';
import { getConfig, getState, saveState, putImage, flagsOf, getPolls, pollSchedule, trmnlAwake, MAX_USERS, getFresh, saveFresh, usedBrowserSec } from './store.js';
import { notifyEvents } from './telegram.js';
import { imgSize, fmtTime } from './util.js';

export async function saveRemoteImage(env, key, url, referer) {
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, ...(referer ? { referer } : {}) } });
    const type = r.headers.get('content-type') || '';
    if (!r.ok || !type.startsWith('image/')) return false;
    const buf = await r.arrayBuffer();
    await putImage(env, key, buf, type.split(';')[0]);
    return imgSize(buf) || true;
  } catch {
    return false;
  }
}

export async function checkOne(id, env, prev = {}) {
  const { plat, handle } = idInfo(id);
  if (plat === 'yt') return ytCheck(handle, env);
  if (plat === 'fb') return fbCheck(handle, env);
  return ttCheck(handle, env, prev.roomId);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Thời gian từng bước của 1 lượt mở trình duyệt (ghi vào log để biết lượt chậm là chậm ở đâu)
const timing = (r) => JSON.stringify({ launch: r.launchMs, ...Object.fromEntries(Object.entries(r.results || {}).filter(([, x]) => x && x.t).map(([k, x]) => [k, x.t])) });

const BOX_DAILY = 150; // trần số lần mở hộp Chrome mỗi ngày (bình thường ~1 lần cho mỗi lượt TRMNL khi kênh đang live)

// Ảnh đang giữ có phải hình THẬT, NÉT của đúng buổi live này không
const isSharp = (u) => u.shotKind === 'screen' && !!u.shotAt && (!u.liveSince || u.shotAt >= u.liveSince) && (!u.vid || !u.shotVid || u.shotVid === u.vid);

// Lấy ảnh xem trước mới nhất của buổi live YouTube, lưu vào KV. Trả các trường ảnh để ghép vào trạng thái, hoặc null
async function savePreview(env, id, sb) {
  const p = await latestPreview(sb);
  if (!p) return null;
  await putImage(env, 'shot:' + id, p.img, p.type);
  return { shotAt: Date.now(), shotW: p.w, shotH: p.h, shotKind: 'preview', shotVia: 'storyboard', sbOff: p.off };
}

// Kiểm tra lần lượt (không dồn dập) để TikTok/YouTube ít chặn hơn
async function checkAll(ids, env, st) {
  const out = [];
  for (let i = 0; i < ids.length; i++) {
    if (i) await sleep(800);
    out.push(await checkOne(ids[i], env, st.users[ids[i]] || {}).catch((e) => ({ error: e.message })));
  }
  return out;
}

/**
 * opts.force     : bỏ qua interval
 * opts.only      : chỉ kiểm tra 1 id
 * opts.forceShot : chụp dù đã vượt quota tự đặt
 * opts.yt        : lấy hình nét YouTube ngay lượt này (TRMNL sắp lấy dữ liệu / đang xem /preview)
 * opts.origin    : địa chỉ công khai của Worker (mặc định đọc từ KV 'origin')
 */
export async function runCheck(env, opts = {}) {
  const { force = false, only = null, forceShot = false, jit = false, yt = false } = opts;
  const cfg = await getConfig(env);
  const st = await getState(env);
  const now = Date.now();

  if (!force && now - (st.lastRun || 0) < cfg.intervalMin * 60000 - 30000) {
    return { skipped: true, st, cfg };
  }

  const day = new Date(now).toISOString().slice(0, 10);
  if (!st.budget || st.budget.day !== day) st.budget = { day, ms: 0 };

  const ids = only ? [only] : cfg.users;
  const infos = await checkAll(ids, env, st);
  const events = [];
  const live = [];

  ids.forEach((id, n) => {
    const info = infos[n];
    const prev = st.users[id] || {};
    const u = { ...prev, checkedAt: now, error: info.error, source: info.source };
    if (!info.source) {
      u.unknown = true; // không đọc được -> giữ trạng thái cũ
      u.failCount = (prev.failCount || 0) + 1;
    } else {
      u.unknown = false;
      u.failCount = 0;
      u.lastOkAt = now;
      if (info.live !== !!prev.live && prev.checkedAt) {
        events.push({ id, live: info.live, title: info.title, liveSince: prev.liveSince });
      }
      if (info.live && !prev.live) u.liveSince = now;
      if (!info.live) { u.liveSince = null; delete u.hold; }
      u.live = !!info.live;
      u.title = info.title || null;
      u.viewers = info.live ? info.viewers ?? null : null;
      u.nickname = info.nickname || prev.nickname || null;
      if (info.roomId) u.roomId = info.roomId;
      if (idInfo(id).plat === 'yt') {
        u.vid = info.live ? info.videoId || null : null;
        if (u.sb && u.sb.vid !== u.vid) delete u.sb; // buổi live khác → mẫu link ảnh xem trước cũ không dùng được
      }
    }
    st.users[id] = u;
    // chỉ chụp ảnh người bật Screen (tiết kiệm quota trình duyệt)
    if (u.live && !u.unknown && flagsOf(cfg, id).screen) live.push({ id, info });
    u._avatar = info.avatar;
  });

  // Avatar: làm mới mỗi ngày
  for (const id of ids) {
    const u = st.users[id];
    const a = u._avatar;
    delete u._avatar;
    if (a && (!u.avatarAt || now - u.avatarAt > 86400000)) {
      if (await saveRemoteImage(env, 'avatar:' + id, a)) u.avatarAt = now;
    }
  }

  // Ảnh khi live — khi nào được mở trình duyệt:
  //  - nút Chụp ngay (forceShot): luôn chụp, trừ khi đã vượt trần ngày + phần dự phòng
  //  - /preview và lượt đón TRMNL (jit), người vừa lên live (fresh): chụp ngay
  //  - lượt kiểm tra thường: TRMNL đang thức → chụp mỗi lượt; TRMNL ngủ/tắt → 30 phút/lần
  let canBrowser = false;
  const sch = live.length ? pollSchedule(await getPolls(env), now) : null;
  if (live.length) st.trmnl = sch ? { interval: sch.interval, next: sch.next, from: sch.from, to: sch.to } : null;
  if (env.BROWSER && cfg.shotMode === 'screen' && live.length) {
    const real = await browserUsedSec(env);
    if (real != null) st.budget.cfSec = Math.round(real);
    const usedSec = real != null ? real : usedBrowserSec(st, day);
    const avg = st.budget.avgSec || 18;
    const fresh = live.some(({ id }) => {
      const u = st.users[id] || {};
      return !(env.BOX && idInfo(id).plat === 'yt') && (!u.shotTriedAt || (u.liveSince && u.shotTriedAt < u.liveSince));
    });
    if (forceShot) canBrowser = cfg.plan === 'paid' ? usedSec < cfg.browserDailySec + 600 : usedSec < 597;
    else if (cfg.plan === 'paid') {
      if (usedSec >= cfg.browserDailySec) canBrowser = false;
      else if (jit || fresh) canBrowser = true;
      else canBrowser = trmnlAwake(sch, now) || now - (st.budget.lastShotAt || 0) >= 29 * 60000;
    } else if (jit) canBrowser = usedSec < Math.min(cfg.browserDailySec, 540);
    else {
      // Gói Free (10 phút trình duyệt/ngày): chia đều cho các giờ TRMNL thức
      const cap = Math.min(cfg.browserDailySec, 540);
      const vn = (now / 60000 + 7 * 60) % 1440; // phút trong ngày giờ VN
      const qFrom = cfg.quietFrom ?? 60, qTo = cfg.quietTo ?? 480; // TRMNL ngủ 01:00–08:00
      const quiet = vn >= qFrom && vn < qTo;
      const remMin = vn >= qTo ? 1440 - vn + qFrom : vn < qFrom ? qFrom - vn : 0;
      const avail = cap - 60 - usedSec;
      if (!quiet && avail >= avg) {
        const every = Math.max(cfg.intervalMin, remMin / Math.max(1, avail / avg));
        st.budget.everyMin = Math.round(every);
        // Ai vừa lên live mà chưa có ảnh chụp thật của phiên này → chụp ngay, không chờ lượt
        canBrowser = fresh || now - (st.budget.lastShotAt || 0) >= every * 60000 - 150000;
      }
    }
  }
  // YouTube có hộp Chrome (env.BOX): mỗi lần lấy hình là 1 lượt mở trang live, nên chỉ mở khi cần:
  //  - bấm Chụp ngay, /preview, hoặc TRMNL sắp lấy dữ liệu (opts.yt — 1 lần cho mỗi lượt TRMNL)
  //  - vừa lên live / buổi live này chưa có hình nét nào
  //  - chưa biết lịch TRMNL → 30 phút/lần. TRMNL đang ngủ thì thôi.
  // Vừa bị YouTube hỏi robot → nghỉ 30 phút (nút Chụp ngay thì thử luôn).
  const wantBox = (u) => {
    if (cfg.shotMode !== 'screen') return false;
    if (forceShot) return true;
    if ((st.budget.boxN || 0) >= BOX_DAILY || (u.hold && u.hold.until > now)) return false;
    if (yt) return true;
    if (!trmnlAwake(sch, now)) return false;
    return !isSharp(u) || (!sch && now - u.shotAt > 25 * 60000);
  };
  const targets = [];
  const boxTargets = [];
  for (const { id, info } of live) {
    const { plat, liveUrl } = idInfo(id);
    const watch = `https://www.youtube.com/watch?v=${info.videoId}`;
    if (plat === 'tt' && canBrowser) {
      // stream: lấy khung hình từ chính luồng video trang đang tải (không cần trình duyệt phát được video)
      targets.push({ id, url: liveUrl, cookie: env.TIKTOK_COOKIE, domain: '.tiktok.com', stream: true });
    } else if (plat === 'yt' && env.BOX && info.videoId) {
      if (wantBox(st.users[id])) boxTargets.push({ id, url: watch });
    } else if (plat === 'yt' && canBrowser && info.videoId) {
      // Không có hộp Chrome: trình duyệt của Cloudflare không phát được live YouTube, nhưng trang vẫn cho mẫu link ảnh xem trước.
      // Trang vừa từ chối / không phát được → nghỉ 30 phút rồi mới thử lại (nút Chụp ngay thì thử luôn)
      const hold = st.users[id].hold;
      if (!forceShot && hold && hold.until > now) continue;
      targets.push({ id, url: watch, cookie: 'SOCS=CAI; CONSENT=YES+1', domain: '.youtube.com', yt: true, video: true, ownUA: true });
    } else if (plat === 'fb' && canBrowser && info.videoUrl) {
      targets.push({ id, url: info.videoUrl, cookie: env.FACEBOOK_COOKIE, domain: '.facebook.com' });
    }
  }
  const shots = {};
  for (const t of [...targets, ...boxTargets]) if (st.users[t.id]) st.users[t.id].shotTriedAt = now;
  // Ghi log (Workers Logs giữ 7 ngày) để sau này biết lượt nào lấy được hình, lượt nào lỗi gì
  const brief = (rs) => JSON.stringify(Object.fromEntries(Object.entries(rs).map(([k, x]) => [k, x.img ? `${x.via} ${x.img.length}B` : x.error])));
  await Promise.all([
    targets.length && (async () => {
      const origin = opts.origin || (await env.KV.get('origin'));
      const r = await screenshotTargets(env, targets, { origin });
      st.budget.ms += r.ms;
      Object.assign(shots, r.results);
      console.log('shots', brief(r.results), `${r.ms}ms`, timing(r));
      if (Object.values(r.results).some((x) => x.img)) {
        st.budget.lastShotAt = now;
        st.budget.avgSec = Math.round(((st.budget.avgSec || 18) * 0.7 + (r.ms / 1000) * 0.3) * 10) / 10;
      }
    })(),
    boxTargets.length && (async () => {
      const r = await boxShots(env, boxTargets);
      st.budget.boxN = (st.budget.boxN || 0) + boxTargets.length;
      st.budget.boxMs = (st.budget.boxMs || 0) + r.ms;
      Object.assign(shots, r.results);
      console.log('shots@box', brief(r.results), `${r.ms}ms`);
    })(),
  ]);

  for (const { id, info } of live) {
    const u = st.users[id];
    const { plat } = idInfo(id);
    const r = shots[id];
    if (r && r.img) {
      await putImage(env, 'shot:' + id, r.img, r.type || 'image/png');
      const sz = imgSize(r.img);
      u.shotW = sz?.w || r.w || null;
      u.shotH = sz?.h || r.h || null;
      u.shotAt = now;
      u.shotKind = 'screen';
      u.shotVia = r.via || null;
      u.shotError = null;
      if (plat === 'yt') { u.shotVid = info.videoId; if (r.sb) u.sb = { off: u.sb && u.sb.off, ...r.sb }; }
      delete u.hold;
      delete u.shotFail;
      continue;
    }
    if (r) {
      if (r.sb) u.sb = { off: u.sb && u.sb.off, ...r.sb };
      // Bị từ chối → nghỉ 30 phút. Lỗi khác (quảng cáo, hộp chưa sẵn sàng…) → lượt sau thử lại, hỏng 3 lần liền mới nghỉ
      u.shotFail = (u.shotFail || 0) + 1;
      if (r.blocked || (plat === 'yt' && u.shotFail >= 3)) { u.hold = { until: now + 30 * 60000, msg: r.error }; delete u.shotFail; }
      else delete u.hold;
    }
    const held = !r && u.hold && u.hold.until > now ? u.hold.msg : null; // đang nghỉ thử → vẫn báo lý do
    // Không chụp được (trình duyệt bận / lỗi / bị chặn) mà vẫn còn ảnh chụp THẬT của phiên live này → giữ ảnh đó,
    // không thay bằng ảnh bìa (ảnh bìa là hình streamer tự đặt, khác màn hình live).
    // YouTube: chỉ giữ tối đa 30 phút, sau đó chuyển sang thumbnail.
    if (cfg.shotMode === 'screen' && isSharp(u) && (plat !== 'yt' || now - u.shotAt < 30 * 60000)) {
      u.shotError = r?.error || held ? `${r?.error || held} — giữ ảnh chụp lúc ${fmtTime(u.shotAt)}` : null;
      continue;
    }
    // YouTube: chưa có hình nét → ảnh xem trước của chính buổi live (mờ nhưng là cảnh đang chiếu)
    if (plat === 'yt' && cfg.shotMode === 'screen' && u.sb) {
      const p = await savePreview(env, id, u.sb).catch((e) => { console.log('preview', id, e.message); return null; });
      if (p) {
        const why = r?.error || held;
        Object.assign(u, p, { shotError: why ? `${why} — đang dùng ảnh xem trước của YouTube (mờ)` : null });
        u.sb.off = p.sbOff;
        delete u.sbOff;
        continue;
      }
    }
    // YouTube: thumbnail live (TikTok/Facebook: dự phòng khi không chụp được)
    let ok = false;
    if (info.cover) {
      const bust = (info.cover.includes('?') ? '&' : '?') + 't=' + now;
      ok = await saveRemoteImage(env, 'shot:' + id, info.cover + (plat === 'yt' ? bust : ''),
        plat === 'tt' ? 'https://www.tiktok.com/' : undefined);
      if (!ok && plat === 'yt' && info.videoId) {
        ok = await saveRemoteImage(env, 'shot:' + id, `https://i.ytimg.com/vi/${info.videoId}/hqdefault_live.jpg?t=${now}`);
      }
    }
    if (ok) {
      u.shotW = ok.w || null;
      u.shotH = ok.h || null;
      u.shotAt = now;
      u.shotKind = plat === 'yt' ? 'thumb' : 'cover';
    }
    if (plat === 'yt') {
      const why = r?.error ? (r.blocked ? r.error : `chụp trình phát lỗi (${r.error})`) : held;
      u.shotError = why ? `${why} — đang dùng thumbnail` : ok ? null : 'không lấy được thumbnail live';
    }
    else if (cfg.shotMode === 'cover') u.shotError = null;
    else u.shotError = r?.error || (env.BROWSER ? (canBrowser ? 'không có link video' : 'chưa tới lượt chụp / hết quota trình duyệt') : 'chưa bật Browser Rendering');
  }

  for (const k of Object.keys(st.users)) if (!cfg.users.includes(k)) delete st.users[k];
  if (!only) st.lastRun = now;
  await saveState(env, st);

  if (cfg.notify && events.length) await notifyEvents(env, cfg, st, events);
  return { skipped: false, st, cfg, events, checked: ids };
}

let inflight = null; // lượt chụp đón TRMNL đang chạy (trong cùng 1 isolate) → lượt gọi lại không mở thêm trình duyệt
let inflightDone = null;

/**
 * Làm mới hình ngay lúc TRMNL lấy dữ liệu (/trmnl), để hình TRMNL vẽ là hình của đúng lúc đó. Chỉ làm phần nhanh:
 *  - TikTok: lấy hình từ luồng, cho những người mà lượt kiểm tra gần nhất thấy đang live + bật Screen.
 *  - YouTube: hình nét đã được lấy trước đó vài phút (xem ytDue); nếu lượt đó hỏng (hình nét cũ hơn 10 phút) thì lấy ảnh xem trước.
 * TRMNL chỉ chờ câu trả lời 10 giây, nên hàm này trả về sau tối đa opts.maxMs:
 *   { done: { id: { shotAt, shotW, shotH, shotKind, shotVia } } } = những hình đã kịp lưu;
 *   phần chưa kịp vẫn chạy tiếp ở nền (ctx.waitUntil) và được lưu cho lần sau.
 */
export async function freshShots(env, ctx, opts = {}) {
  const { maxMs = 7000, minAgeMs = 30000 } = opts;
  const t0 = Date.now();
  const left = () => Math.max(0, maxMs - (Date.now() - t0));
  const cfg = await getConfig(env);
  if (cfg.shotMode !== 'screen') return { done: {}, skipped: 'tắt chụp màn hình' };
  const st = await getState(env);
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const canBrowser = !!env.BROWSER && usedBrowserSec(st, day) < cfg.browserDailySec;

  const targets = [];
  const previews = [];
  for (const id of cfg.users.slice(0, MAX_USERS)) {
    const u = st.users[id];
    const { plat, liveUrl } = idInfo(id);
    if (!u || !u.live || !flagsOf(cfg, id).screen) continue;
    if (plat === 'yt' && u.sb && !(isSharp(u) && now - u.shotAt < 10 * 60000)) previews.push(id);
    if (plat !== 'tt' || !canBrowser) continue;
    if (isSharp(u) && now - u.shotAt < minAgeMs) continue; // vừa chụp xong (preview / lượt kiểm tra vừa chạy)
    targets.push({ id, url: liveUrl, cookie: env.TIKTOK_COOKIE, domain: '.tiktok.com', stream: true, quick: true, streamOnly: true });
  }
  if (!targets.length && !previews.length) return { done: {}, skipped: 'không ai cần chụp' };

  // TRMNL gọi lại (sau 10 giây không thấy trả lời) trong lúc lượt trước còn chụp → chờ lượt đó, không mở thêm trình duyệt
  if (inflight) {
    const d = inflightDone;
    await Promise.race([inflight, sleep(left())]);
    return { done: d || {}, skipped: 'đang chụp' };
  }

  const done = {};
  const deadline = t0 + maxMs;
  const origin = opts.origin || (await env.KV.get('origin'));
  const work = (async () => {
    const [r] = await Promise.all([
      targets.length
        ? screenshotTargets(env, targets, {
          origin, parallel: 4, fast: true,
          onResult: async (id, x) => {
            if (!x || !x.img) return;
            await putImage(env, 'shot:' + id, x.img, x.type || 'image/png');
            const sz = imgSize(x.img);
            done[id] = { shotAt: Date.now(), shotW: sz?.w || x.w || null, shotH: sz?.h || x.h || null, shotKind: 'screen', shotVia: x.via || null, shotError: null };
          },
        })
        : { results: {}, ms: 0 },
      ...previews.map(async (id) => {
        const p = await savePreview(env, id, st.users[id].sb).catch((e) => { console.log('preview@trmnl', id, e.message); return null; });
        const why = st.users[id].hold && st.users[id].hold.msg;
        if (p) done[id] = { ...p, shotError: why ? `${why} — đang dùng ảnh xem trước của YouTube (mờ)` : null };
      }),
    ]);
    // Ghi kết quả vào khoá riêng "fresh" (không đụng "state" của lượt kiểm tra) — getState() tự ghép lại
    const f = await getFresh(env);
    const d2 = new Date().toISOString().slice(0, 10);
    const inTime = targets.filter((t) => done[t.id] && done[t.id].shotAt <= deadline).length;
    const users = { ...(f.users || {}) };
    for (const id of Object.keys(users)) if (!cfg.users.includes(id)) delete users[id];
    Object.assign(users, done);
    await saveFresh(env, {
      day: d2,
      ms: (f.day === d2 ? f.ms || 0 : 0) + r.ms,
      users,
      lastShotAt: targets.some((t) => done[t.id]) ? Date.now() : f.lastShotAt || 0,
      // Kết quả lượt TikTok gần nhất: kịp mấy / mấy người. Không kịp → các lượt sau bot chụp đón trước theo lịch (jitDue)
      sync: targets.length ? { at: now, of: targets.length, inTime, ms: r.ms, t: timing(r) } : f.sync,
    });
    console.log('shots@trmnl', JSON.stringify(Object.fromEntries([
      ...Object.entries(r.results).map(([k, x]) => [k, x.img ? `${x.via} ${x.img.length}B` : x.error]),
      ...previews.map((id) => [id, done[id] ? 'ảnh xem trước' : 'không có ảnh xem trước']),
    ])), `${r.ms}ms`, `kịp ${inTime}/${targets.length}`, timing(r));
  })();
  inflightDone = done;
  inflight = work.catch((e) => console.error('freshShots', e)).finally(() => { inflight = null; inflightDone = null; });
  if (ctx && ctx.waitUntil) ctx.waitUntil(inflight);
  await Promise.race([inflight, sleep(left())]);
  return { done: { ...done }, targets: targets.length, ms: Date.now() - t0 };
}

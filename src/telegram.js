// Bot Telegram điều khiển plugin (chỉ chủ bot dùng được)
import { runCheck } from './check.js';
import { getConfig, saveConfig, getState, getImage, MAX_USERS, flagsOf } from './store.js';
import { parseEntry, idInfo, splitId } from './platforms.js';
import { fmtTime, fmtDur, esc } from './util.js';
import { buildPayload } from './payload.js';
import { localPreview } from './preview.js';

const API = (env, m) => `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${m}`;

async function tg(env, method, body) {
  const r = await fetch(API(env, method), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json().catch(() => ({}));
}

const kbMarkup = (kb) => (kb ? { reply_markup: { inline_keyboard: kb } } : {});

function sendMsg(env, chatId, text, kb) {
  return tg(env, 'sendMessage', {
    chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...kbMarkup(kb),
  });
}

async function editOrSend(env, chatId, msgId, text, kb) {
  if (msgId) {
    const r = await tg(env, 'editMessageText', {
      chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...kbMarkup(kb),
    });
    if (r.ok || String(r.description || '').includes('not modified')) return r;
  }
  return sendMsg(env, chatId, text, kb);
}

async function sendPhotoFromKV(env, chatId, key, caption) {
  const { value, metadata } = await getImage(env, key);
  if (!value) return false;
  return sendPhotoBytes(env, chatId, value, metadata?.type, caption);
}

async function sendPhotoBytes(env, chatId, value, type, caption, kb) {
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append('caption', caption);
  fd.append('parse_mode', 'HTML');
  if (kb) fd.append('reply_markup', JSON.stringify({ inline_keyboard: kb }));
  fd.append('photo', new Blob([value], { type: type || 'image/png' }), type === 'image/jpeg' ? 'live.jpg' : 'live.png');
  const r = await fetch(API(env, 'sendPhoto'), { method: 'POST', body: fd });
  return r.ok;
}

async function secretToken(env) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('trmnl-live:' + env.TELEGRAM_BOT_TOKEN));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 48);
}

const COMMANDS = [
  { command: 'status', description: '📊 Ai đang live' },
  { command: 'shot', description: '📸 Kiểm tra & chụp ngay' },
  { command: 'list', description: '👥 Danh sách theo dõi' },
  { command: 'add', description: '➕ Thêm: /add link TikTok/YouTube/Facebook' },
  { command: 'remove', description: '➖ Xoá người theo dõi' },
  { command: 'settings', description: '⚙️ Cài đặt' },
  { command: 'preview', description: '🖼 Xem trước màn hình TRMNL' },
  { command: 'trmnl', description: '🔗 Link Polling URL cho TRMNL' },
  { command: 'update', description: '🔄 Chạy lại cập nhật (bình thường bot tự làm)' },
  { command: 'version', description: '🏷 Phiên bản đang chạy' },
  { command: 'help', description: '❓ Hướng dẫn' },
];

export async function setupWebhook(env, origin) {
  if (!env.TELEGRAM_BOT_TOKEN) return { ok: false, error: 'Chưa có TELEGRAM_BOT_TOKEN' };
  const webhook = await tg(env, 'setWebhook', {
    url: origin + '/tg',
    secret_token: await secretToken(env),
    allowed_updates: ['message', 'callback_query'],
  });
  const commands = await tg(env, 'setMyCommands', { commands: COMMANDS });

  // Nhắn chủ bot khi bot vừa tự lên bản mới, hoặc khi chính chủ bot vừa gõ /update (kể cả lúc không có gì mới)
  let notified = false;
  const cfg = await getConfig(env);
  const owner = env.TELEGRAM_OWNER_ID || cfg.ownerId;
  if (owner && env.VERSION) {
    const [told, asked] = await Promise.all([env.KV.get('notifiedVersion'), env.KV.get('updateAsked')]);
    const isNew = told !== env.VERSION;
    if (isNew || asked) {
      const head = !isNew ? 'Đã chạy lại xong, không có bản nào mới hơn.' : asked ? 'Đã cập nhật xong!' : 'Bot vừa tự cập nhật xong!';
      const r = await sendMsg(env, owner, `✅ <b>${head}</b>\n🏷 Phiên bản <code>${esc(env.VERSION)}</code>\n📝 ${esc(env.VERSION_MSG || '')}`, MAIN_KB);
      notified = !!r.ok;
      if (notified && isNew) await env.KV.put('notifiedVersion', env.VERSION);
      if (notified && asked) await env.KV.delete('updateAsked');
    }
  }
  return { ok: !!webhook.ok, version: env.VERSION || null, notified, webhook, commands };
}

// ---------- Nội dung tin nhắn ----------
const MAIN_KB = [
  [{ text: '📊 Trạng thái', callback_data: 'status' }, { text: '📸 Chụp ngay', callback_data: 'shot' }],
  [{ text: '🖼 Preview TRMNL', callback_data: 'preview' }],
  [{ text: '👥 Danh sách', callback_data: 'list' }, { text: '⚙️ Cài đặt', callback_data: 'settings' }],
];
const BACK_KB = [[{ text: '⬅️ Menu', callback_data: 'menu' }]];

function budgetLine(cfg, st) {
  const today = new Date().toISOString().slice(0, 10);
  const b = st.budget && st.budget.day === today ? st.budget : {};
  const used = b.cfSec != null ? b.cfSec : Math.round(((b.ms || 0) + (b.syncMs || 0)) / 1000);
  const t = st.trmnl;
  const sched = t && t.next
    ? `\n📟 TRMNL lấy dữ liệu ~${Math.round(t.interval / 60000)} phút/lần, lần tới ~<b>${fmtTime(t.next)}</b> → lúc đó bot chụp hình mới rồi mới trả dữ liệu`
    : b.everyMin ? ` · chụp tự động ~${b.everyMin} phút/lần` : '';
  return `🖥 Trình duyệt hôm nay: <b>${used}s</b> / ${cfg.browserDailySec}s` + sched;
}

function budgetSec(st) {
  const today = new Date().toISOString().slice(0, 10);
  return st.budget && st.budget.day === today ? Math.round(((st.budget.ms || 0) + (st.budget.syncMs || 0)) / 1000) : 0;
}

function userBlock(id, s, now) {
  const I = idInfo(id);
  const link = `${I.P.icon} <a href="${I.liveUrl}">${esc(I.display)}</a>`;
  const nick = s.nickname && s.nickname.toLowerCase() !== I.handle ? ` (${esc(s.nickname)})` : '';
  const longFail = s.unknown && now - (s.lastOkAt || 0) > 30 * 60000;
  const badge = longFail ? '❓ <b>KHÔNG RÕ</b>' : s.live ? '🔴 <b>LIVE</b>' : '⚫ <b>OFFLINE</b>';
  const L = [`${badge} · ${link}${nick}`];
  if (s.live) {
    if (s.title) L.push(`   📝 ${esc(s.title)}`);
    const v = s.viewers != null && s.viewers !== '' ? `👁 <b>${s.viewers}</b> người xem · ` : '';
    if (s.liveSince) L.push(`   ${v}⏳ live từ ${fmtTime(s.liveSince)} (${fmtDur(now - s.liveSince)})`);
    else if (v) L.push(`   ${v.replace(/ · $/, '')}`);
    if (s.shotAt) L.push(`   📸 Ảnh lúc ${fmtTime(s.shotAt)} · ${(s.shotKind === 'screen' && VIA[s.shotVia]) || KIND[s.shotKind] || 'ảnh'}`);
    if (s.shotError) L.push(`   ⚠️ <i>${esc(s.shotError)}</i>`);
  }
  if (s.unknown && !longFail) L.push(`   ⚠️ <i>Lần kiểm tra vừa rồi bị ${idInfo(id).P.name} chặn — đang giữ trạng thái lần trước, sẽ thử lại</i>`);
  if (longFail && s.error) L.push(`   ⚠️ <i>${esc(s.error).slice(0, 300)}</i>`);
  L.push(`   🕒 Kiểm tra lúc ${fmtTime(s.checkedAt) || '<i>chưa</i>'}`);
  return L.join('\n');
}

const KIND = { screen: 'chụp màn hình', preview: 'cảnh đang live, lấy từ ảnh xem trước của YouTube (hơi mờ)', thumb: 'thumbnail live', cover: 'ảnh cover' };
const VIA = { stream: 'hình từ luồng live', video: 'hình từ trình phát YouTube' };

function statusText(cfg, st, names) {
  const now = Date.now();
  const list = names || cfg.users;
  const blocks = list.length
    ? list.map((n) => userBlock(n, st.users[n] || {}, now)).join('\n\n')
    : '<i>Chưa theo dõi ai. Dùng /add username</i>';
  return (
    `<b>📺 TikTok Live → TRMNL</b>\n\n${blocks}\n\n` +
    `━━━━━━━━━━━━\n⏱ Kiểm tra mỗi <b>${cfg.intervalMin} phút</b> · ` +
    budgetLine(cfg, st)
  );
}

function settingsView(cfg) {
  const ints = [5, 10, 15, 30, 60];
  const text =
    `<b>⚙️ Cài đặt</b>\n\n` +
    `⏱ Kiểm tra mỗi: <b>${cfg.intervalMin} phút</b>\n` +
    `📸 Kiểu ảnh khi live: <b>${cfg.shotMode === 'screen' ? 'Chụp màn hình' : 'Ảnh cover'}</b>\n` +
    `   <i>• Chụp màn hình: đúng cảnh đang live, tốn quota trình duyệt (gói Free ~10 phút/ngày)\n` +
    `   • Ảnh cover: không tốn quota, nhưng là ảnh bìa phòng live</i>\n` +
    `🔔 Báo khi bắt đầu/kết thúc live: <b>${cfg.notify ? 'BẬT' : 'TẮT'}</b>`;
  const kb = [
    ints.map((n) => ({ text: (n === cfg.intervalMin ? '✅ ' : '') + n + "'", callback_data: 'int:' + n })),
    [
      { text: (cfg.shotMode === 'screen' ? '✅ ' : '') + '🖥 Màn hình', callback_data: 'mode:screen' },
      { text: (cfg.shotMode === 'cover' ? '✅ ' : '') + '🖼 Cover', callback_data: 'mode:cover' },
    ],
    [{ text: `🔔 Báo live: ${cfg.notify ? 'BẬT' : 'TẮT'}`, callback_data: 'notify' }],
    ...BACK_KB,
  ];
  return { text, kb };
}

function listView(cfg, st) {
  const rows = cfg.users.map((id, i) => {
    const I = idInfo(id);
    const u = st?.users?.[id] || {};
    const f = flagsOf(cfg, id);
    const dot = u.unknown && Date.now() - (u.lastOkAt || 0) > 30 * 60000 ? '❓' : u.live ? '🔴' : '⚫';
    const tags = [f.screen ? '🖼 Screen' : null, f.status ? '📊 Status' : null].filter(Boolean).join(' · ') || '<i>ẩn khỏi TRMNL</i>';
    return `${i + 1}. ${dot} ${I.P.icon} <a href="${I.liveUrl}">${esc(I.display)}</a>\n     ${tags}`;
  });
  const text =
    `<b>👥 Đang theo dõi (${cfg.users.length}/${MAX_USERS})</b>\n\n` +
    (rows.join('\n') || '<i>Trống</i>') +
    `\n\n<b>🖼 Screen</b>: khi người đó live thì có ô hình live trên TRMNL\n` +
    `<b>📊 Status</b>: khi không có ô hình thì hiện tên + LIVE/OFFLINE ở phần trạng thái\n` +
    `<i>Mỗi người chỉ hiện một lần trên màn hình.</i>\n` +
    `Bấm ✅/⬜ để bật/tắt · 🗑 để bỏ theo dõi.\n` +
    (cfg.users.length < MAX_USERS
      ? `➕ Thêm: <code>/add link</code> (TikTok / YouTube / Facebook)`
      : `<i>Đã đủ ${MAX_USERS} người — xoá bớt để thêm người mới.</i>`);
  const kb = [];
  for (const id of cfg.users) {
    const I = idInfo(id);
    const f = flagsOf(cfg, id);
    kb.push([
      { text: `${I.P.icon} ${I.display}`, url: I.liveUrl },
      { text: '🗑', callback_data: 'rmask:' + id },
    ]);
    kb.push([
      { text: `${f.screen ? '✅' : '⬜'} Screen`, callback_data: 'fs:' + id },
      { text: `${f.status ? '✅' : '⬜'} Status`, callback_data: 'ft:' + id },
    ]);
  }
  kb.push(...BACK_KB);
  return { text, kb };
}

function confirmRemoveView(id) {
  const I = idInfo(id);
  return {
    text: `🗑 Bỏ theo dõi ${I.P.icon} <b>${esc(I.display)}</b> (${I.P.name})?`,
    kb: [[
      { text: '✅ Xoá', callback_data: 'rm:' + id },
      { text: '↩️ Huỷ', callback_data: 'list' },
    ]],
  };
}

const HELP =
  `<b>❓ Hướng dẫn</b>\n\n` +
  `/status – ai đang live (kèm ảnh)\n` +
  `/shot – kiểm tra & chụp ngay (tất cả)\n` +
  `/shot tên – chụp riêng 1 người\n` +
  `/add link – thêm người (TikTok / YouTube / Facebook)\n` +
  `/add yt tên · /add fb tên · /add tt tên – gõ tắt\n` +
  `/remove tên – xoá người\n` +
  `/list – danh sách\n` +
  `/settings – tần suất, kiểu ảnh, thông báo\n` +
  `/preview – xem trước màn hình TRMNL (đúng như lần refresh tới)\n` +
  `/preview all – xem trước cả 4 cỡ (full, nửa ngang, nửa dọc, 1/4)\n` +
  `/trmnl – link Polling URL cho TRMNL\n` +
  `/update – chạy lại cập nhật khi cần (bình thường có bản mới là bot tự cập nhật)\n` +
  `/version – phiên bản đang chạy`;

async function sendLivePhotos(env, chatId, st, names) {
  for (const n of names) {
    const s = st.users[n];
    if (s && s.live && s.shotAt) {
      await sendPhotoFromKV(
        env, chatId, 'shot:' + n,
        `🔴 ${idInfo(n).P.icon} <b><a href="${idInfo(n).liveUrl}">${esc(idInfo(n).display)}</a></b>${s.viewers != null && s.viewers !== '' ? ` · 👁 ${s.viewers}` : ''} · 📸 ${fmtTime(s.shotAt)}`,
      );
    }
  }
}

async function doShot(env, chatId, only) {
  const wait = await sendMsg(env, chatId, `⏳ Đang kiểm tra${only ? ' ' + esc(idInfo(only).display) : ''} và chụp ảnh…`);
  const r = await runCheck(env, { force: true, only, forceShot: true });
  await editOrSend(env, chatId, wait?.result?.message_id, statusText(r.cfg, r.st, r.checked), MAIN_KB);
  await sendLivePhotos(env, chatId, r.st, r.checked);
}

const VIEW_NAME = {
  markup_full: 'Toàn màn hình',
  markup_half_horizontal: 'Nửa ngang',
  markup_half_vertical: 'Nửa dọc',
  markup_quadrant: '1/4 màn hình',
};

async function doPreview(env, chatId, all, origin) {
  const wait = await sendMsg(env, chatId, '⏳ Đang kiểm tra, chụp hình mới rồi vẽ màn hình TRMNL… (~10–30 giây)');
  const views = all
    ? ['markup_full', 'markup_half_horizontal', 'markup_half_vertical', 'markup_quadrant']
    : ['markup_full'];
  try {
    // Kiểm tra lại + chụp hình đang phát ngay lúc này (như lượt chụp đón TRMNL) → preview là hình hiện tại, không phải hình cũ
    let cfg = await getConfig(env);
    let st = await getState(env);
    if (Date.now() - (st.lastRun || 0) > 45000) {
      const r = await runCheck(env, { force: true, jit: true, origin }).catch((e) => { console.error('preview check', e); return null; });
      if (r) ({ cfg, st } = r);
    }
    // Vẽ bằng đúng giao diện + dữ liệu mà TRMNL nhận, ngay trên Cloudflare (không cần khoá TRMNL)
    const imgs = await localPreview(env, buildPayload(cfg, st, origin), views);
    const lines = cfg.users.slice(0, MAX_USERS).map((id) => {
      const s = st.users[id] || {};
      const I = idInfo(id);
      const lf = s.unknown && Date.now() - (s.lastOkAt || 0) > 30 * 60000;
      return `${lf ? '❓' : s.live ? '🔴' : '⚫'} ${I.P.icon} <a href="${I.liveUrl}">${esc(I.display)}</a>`;
    });
    for (let i = 0; i < imgs.length; i++) {
      const im = imgs[i];
      const cap = i === 0
        ? `🖼 <b>Preview TRMNL</b> · ${VIEW_NAME[im.view] || im.view}\n` +
          `<i>Đúng như màn hình sẽ hiện ở lần TRMNL refresh tới.</i>\n\n${lines.join('\n')}\n🕒 Dữ liệu lúc ${fmtTime(st.lastRun) || '?'}`
        : `🖼 ${VIEW_NAME[im.view] || im.view}`;
      await sendPhotoBytes(env, chatId, im.bytes, im.type, cap, i === imgs.length - 1 ? MAIN_KB : undefined);
    }
    if (wait?.result?.message_id) await tg(env, 'deleteMessage', { chat_id: chatId, message_id: wait.result.message_id });
  } catch (e) {
    await editOrSend(env, chatId, wait?.result?.message_id, `❌ Không lấy được preview.\n<code>${esc(e.message).slice(0, 500)}</code>`, MAIN_KB);
  }
}

// ---------- Thông báo tự động ----------
export async function notifyEvents(env, cfg, st, events) {
  const owner = env.TELEGRAM_OWNER_ID || cfg.ownerId;
  if (!env.TELEGRAM_BOT_TOKEN || !owner) return;
  const now = Date.now();
  for (const ev of events) {
    const I = idInfo(ev.id);
    const link = `${I.P.icon} <a href="${I.liveUrl}">${esc(I.display)}</a>`;
    if (ev.live) {
      const cap = `🔴 <b>${link} vừa LIVE trên ${I.P.name}!</b>${ev.title ? `\n📝 ${esc(ev.title)}` : ''}`;
      const sent = st.users[ev.id]?.shotAt ? await sendPhotoFromKV(env, owner, 'shot:' + ev.id, cap) : false;
      if (!sent) await sendMsg(env, owner, cap);
    } else {
      await sendMsg(env, owner, `⚫ ${link} đã tắt live${ev.liveSince ? ` (live ${fmtDur(now - ev.liveSince)})` : ''}`);
    }
  }
}

// ---------- Xử lý update ----------
export async function handleTelegram(req, env) {
  if (!env.TELEGRAM_BOT_TOKEN) return new Response('no token', { status: 503 });
  if (req.headers.get('x-telegram-bot-api-secret-token') !== (await secretToken(env))) {
    return new Response('forbidden', { status: 403 });
  }
  const upd = await req.json();
  const origin = new URL(req.url).origin;

  // Chống xử lý trùng khi Telegram gửi lại
  const dk = 'upd:' + upd.update_id;
  if (await env.KV.get(dk)) return new Response('dup');

  try {
    await processUpdate(env, upd, origin, dk);
  } catch (e) {
    console.error('telegram', e);
  }
  return new Response('ok');
}

// Tìm id trong danh sách từ link / "yt tên" / tên trơn
function findId(cfg, arg) {
  const e = parseEntry(arg);
  if (e && cfg.users.includes(e.id)) return e.id;
  const h = String(arg || '').trim().replace(/^@/, '').toLowerCase();
  return cfg.users.find((id) => splitId(id).handle.toLowerCase() === (e ? e.handle.toLowerCase() : h)) || null;
}

async function processUpdate(env, upd, origin, dedupKey) {
  const cfg = await getConfig(env);
  const msg = upd.message;
  const cq = upd.callback_query;
  const from = (msg || cq)?.from;
  const chatId = msg ? msg.chat.id : cq?.message?.chat?.id;
  if (!from || !chatId) return;

  let owner = String(env.TELEGRAM_OWNER_ID || cfg.ownerId || '');
  const text = msg?.text || '';
  const cmd = text.startsWith('/') ? text.split(/\s+/)[0].replace(/@.*$/, '').toLowerCase() : '';
  const arg = text.split(/\s+/).slice(1).join(' ').trim();

  // Người đầu tiên bấm /start trở thành chủ bot
  if (!owner && cmd === '/start') {
    cfg.ownerId = String(from.id);
    await saveConfig(env, cfg);
    owner = cfg.ownerId;
  }
  if (String(from.id) !== owner) {
    if (cq) await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ Bot riêng tư' });
    else if (cmd === '/start') await sendMsg(env, chatId, '👋 Xin chào! Bot này là bot riêng tư.');
    return;
  }

  // ----- Nút bấm -----
  if (cq) {
    const data = cq.data || '';
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id });
    const msgId = cq.message?.message_id;
    if (data === 'menu') return editOrSend(env, chatId, msgId, welcome(cfg), MAIN_KB);
    if (data === 'status') {
      const st = await getState(env);
      await sendMsg(env, chatId, statusText(cfg, st), MAIN_KB);
      return sendLivePhotos(env, chatId, st, cfg.users);
    }
    if (data === 'shot') {
      await env.KV.put(dedupKey, '1', { expirationTtl: 600 });
      return doShot(env, chatId, null);
    }
    if (data === 'preview') {
      await env.KV.put(dedupKey, '1', { expirationTtl: 600 });
      return doPreview(env, chatId, false, origin);
    }
    if (data === 'list') { const v = listView(cfg, await getState(env)); return editOrSend(env, chatId, msgId, v.text, v.kb); }
    if (data.startsWith('fs:') || data.startsWith('ft:')) {
      const id = data.slice(3);
      if (cfg.users.includes(id)) {
        const f = flagsOf(cfg, id);
        if (data.startsWith('fs:')) f.screen = !f.screen;
        else f.status = !f.status;
        cfg.flags = { ...(cfg.flags || {}), [id]: f };
        await saveConfig(env, cfg);
      }
      const v = listView(cfg, await getState(env));
      return editOrSend(env, chatId, msgId, v.text, v.kb);
    }
    if (data.startsWith('rmask:')) {
      const id = data.slice(6);
      if (!cfg.users.includes(id)) { const v = listView(cfg, await getState(env)); return editOrSend(env, chatId, msgId, v.text, v.kb); }
      const v = confirmRemoveView(id);
      return editOrSend(env, chatId, msgId, v.text, v.kb);
    }
    if (data === 'settings') { const v = settingsView(cfg); return editOrSend(env, chatId, msgId, v.text, v.kb); }
    if (data.startsWith('int:')) cfg.intervalMin = Number(data.slice(4));
    else if (data.startsWith('mode:')) cfg.shotMode = data.slice(5) === 'cover' ? 'cover' : 'screen';
    else if (data === 'notify') cfg.notify = !cfg.notify;
    else if (data.startsWith('rm:')) {
      const id = data.slice(3);
      cfg.users = cfg.users.filter((u) => u !== id);
      if (cfg.flags) delete cfg.flags[id];
      await saveConfig(env, cfg);
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: `Đã xoá ${idInfo(id).display}` }).catch(() => {});
      const v = listView(cfg, await getState(env));
      return editOrSend(env, chatId, msgId, `✅ Đã xoá ${idInfo(id).P.icon} <b>${esc(idInfo(id).display)}</b>\n\n` + v.text, v.kb);
    } else return;
    await saveConfig(env, cfg);
    const v = settingsView(cfg);
    return editOrSend(env, chatId, msgId, v.text, v.kb);
  }

  // ----- Lệnh -----
  switch (cmd) {
    case '/start':
    case '/menu':
      return sendMsg(env, chatId, welcome(cfg), MAIN_KB);
    case '/help':
      return sendMsg(env, chatId, HELP, MAIN_KB);
    case '/status': {
      const st = await getState(env);
      await sendMsg(env, chatId, statusText(cfg, st), MAIN_KB);
      return sendLivePhotos(env, chatId, st, cfg.users);
    }
    case '/shot': {
      let only = null;
      if (arg) {
        only = findId(cfg, arg);
        if (!only) return sendMsg(env, chatId, `⚠️ ${esc(arg)} không có trong danh sách. Xem /list`);
      }
      await env.KV.put(dedupKey, '1', { expirationTtl: 600 });
      return doShot(env, chatId, only);
    }
    case '/list': { const v = listView(cfg, await getState(env)); return sendMsg(env, chatId, v.text, v.kb); }
    case '/settings': { const v = settingsView(cfg); return sendMsg(env, chatId, v.text, v.kb); }
    case '/add': {
      const e = parseEntry(arg);
      if (!e) {
        return sendMsg(env, chatId,
          '⚠️ Cách dùng:\n<code>/add link TikTok / YouTube / Facebook</code>\n' +
          'hoặc <code>/add tt tên</code> · <code>/add yt tên</code> · <code>/add fb tên</code>');
      }
      const I = idInfo(e.id);
      if (cfg.users.includes(e.id)) return sendMsg(env, chatId, `ℹ️ ${I.P.icon} ${esc(I.display)} đã có trong danh sách.`);
      if (cfg.users.length >= MAX_USERS) {
        const v = listView(cfg, await getState(env));
        return sendMsg(env, chatId, `⚠️ Đã đủ <b>${MAX_USERS}</b> người (tối đa trên TRMNL). Xoá bớt 1 người rồi thêm lại nhé.\n\n` + v.text, v.kb);
      }
      cfg.users.push(e.id);
      await saveConfig(env, cfg);
      await env.KV.put(dedupKey, '1', { expirationTtl: 600 });
      let note = '';
      if (e.plat === 'fb' && !env.FACEBOOK_COOKIE) {
        note = '\n\n⚠️ <b>Facebook bắt đăng nhập</b> mới xem được trạng thái live. Cần thêm secret <code>FACEBOOK_COOKIE</code> trên GitHub (nên dùng tài khoản Facebook phụ). Chưa có thì sẽ hiện ❓.';
      }
      if (e.plat === 'yt') note = '\n\n<i>Khi kênh live, bot lấy cảnh đang live từ ảnh xem trước của YouTube (hơi mờ, chậm khoảng nửa phút). Buổi live nào không có loại ảnh này thì dùng thumbnail.</i>';
      await sendMsg(env, chatId, `✅ Đã thêm ${I.P.icon} <b>${esc(I.display)}</b> (${I.P.name}). Đang kiểm tra…${note}`);
      return doShot(env, chatId, e.id);
    }
    case '/remove': {
      const id = arg ? findId(cfg, arg) : null;
      if (!id) {
        const v = listView(cfg, await getState(env));
        return sendMsg(env, chatId, '👇 Chọn người cần xoá:\n\n' + v.text, v.kb);
      }
      cfg.users = cfg.users.filter((x) => x !== id);
      await saveConfig(env, cfg);
      return sendMsg(env, chatId, `🗑 Đã xoá ${idInfo(id).P.icon} <b>${esc(idInfo(id).display)}</b>.`, MAIN_KB);
    }
    case '/preview':
      await env.KV.put(dedupKey, '1', { expirationTtl: 600 });
      return doPreview(env, chatId, /^(all|tat ca|tất cả)$/i.test(arg), origin);
    case '/version':
      return sendMsg(env, chatId,
        `🏷 Phiên bản đang chạy: <code>${esc(env.VERSION || 'chưa rõ')}</code>\n📝 ${esc(env.VERSION_MSG || '')}\n🔄 Có bản mới là bot tự cập nhật rồi nhắn cho bạn.`);
    case '/update': {
      if (!env.GH_TOKEN) {
        return sendMsg(env, chatId,
          '⚠️ Chưa có quyền cập nhật.\nThêm secret <code>GH_TOKEN</code> (GitHub token, quyền <b>Actions: Read and write</b> cho repo trmnl-live) rồi chạy <b>Deploy Worker</b> 1 lần trên GitHub.');
      }
      await env.KV.put(dedupKey, '1', { expirationTtl: 600 });
      const r = await fetch(`https://api.github.com/repos/${env.GH_REPO || 'meohocgioi/trmnl-live'}/actions/workflows/deploy.yml/dispatches`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.GH_TOKEN}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'trmnl-live-bot',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ref: 'main' }),
      });
      if (r.status !== 204) {
        return sendMsg(env, chatId, `❌ Không gọi được GitHub (HTTP ${r.status}).\n<code>${esc((await r.text()).slice(0, 300))}</code>`);
      }
      await env.KV.put('updateAsked', '1', { expirationTtl: 1800 });
      return sendMsg(env, chatId,
        `🔄 <b>Đang cập nhật…</b>\nĐang chạy: <code>${esc(env.VERSION || '?')}</code>\nKhoảng 2 phút nữa bot sẽ nhắn khi xong.\n\n<i>Lần sau không cần gõ lệnh này: có bản mới là bot tự cập nhật.</i>`);
    }
    case '/trmnl':
      return sendMsg(
        env, chatId,
        `<b>🖼 Cài đặt TRMNL</b>\n\nStrategy: <b>Polling</b>\nPolling URL:\n<code>${origin}/trmnl</code>`,
      );
    default:
      if (cmd) return sendMsg(env, chatId, '🤔 Không hiểu lệnh.\n\n' + HELP, MAIN_KB);
      // Dán link trực tiếp -> gợi ý thêm
      if (/(tiktok|youtube|facebook|fb)\.com\//i.test(text)) {
        const e = parseEntry(text);
        if (e) {
          return sendMsg(env, chatId, `Thêm ${idInfo(e.id).P.icon} ${esc(idInfo(e.id).display)}? Gõ <code>/add ${esc(text.trim())}</code>`);
        }
      }
  }
}

function welcome(cfg) {
  return (
    `<b>📺 TikTok Live → TRMNL</b>\n\n` +
    `Đang theo dõi <b>${cfg.users.length}</b> người · kiểm tra mỗi <b>${cfg.intervalMin} phút</b>.\n` +
    `Hỗ trợ 🎵 TikTok · ▶️ YouTube · 📘 Facebook.\nKhi ai đó live, màn hình TRMNL hiện ảnh phòng live; không live thì hiện <b>OFFLINE</b>.`
  );
}

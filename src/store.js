// Lưu trữ trong Cloudflare KV
import { migrateUsers } from './platforms.js';

export const MAX_USERS = 4; // TRMNL hiện tối đa 4 người

export const DEFAULT_CONFIG = {
  users: ['tt-embechiiu_', 'tt-ducnguyen37999'], // id dạng <tt|yt|fb>-<handle>
  intervalMin: 10,        // bao lâu kiểm tra 1 lần (phút)
  shotMode: 'screen',     // 'screen' = chụp màn hình live bằng trình duyệt, 'cover' = ảnh cover phòng live
  notify: true,           // báo Telegram khi ai đó bắt đầu / kết thúc live
  plan: 'paid',           // gói Cloudflare Workers: 'paid' (10 giờ trình duyệt/tháng, vượt 0,09 USD/giờ) | 'free' (10 phút/ngày)
  browserDailySec: 2400,  // trần trình duyệt tự đặt mỗi ngày (paid: 40 phút ≈ tối đa ~1 USD/tháng phụ trội; free: 540)
  ownerId: null,
  flags: {},              // { id: { screen: bool, status: bool } }
};

// Cờ hiển thị của từng người (mặc định bật cả Screen và Status)
export function flagsOf(cfg, id) {
  return { screen: true, status: true, ...((cfg.flags || {})[id] || {}) };
}

export async function getConfig(env) {
  const c = await env.KV.get('config', 'json');
  const cfg = { ...DEFAULT_CONFIG, ...(c || {}) };
  cfg.users = migrateUsers(cfg.users);
  if (!c || !c.plan) { cfg.plan = DEFAULT_CONFIG.plan; cfg.browserDailySec = DEFAULT_CONFIG.browserDailySec; }
  return cfg;
}

export async function saveConfig(env, cfg) {
  await env.KV.put('config', JSON.stringify(cfg));
}

// Trạng thái = khoá "state" (do các lượt kiểm tra ghi) + khoá "fresh" (do lượt chụp lúc TRMNL lấy dữ liệu ghi).
// Hai nơi ghi hai khoá khác nhau nên không bên nào ghi đè mất dữ liệu của bên kia khi chạy cùng lúc.
export async function getState(env) {
  const [s, f] = await Promise.all([env.KV.get('state', 'json'), env.KV.get('fresh', 'json')]);
  return mergeFresh({ lastRun: 0, users: {}, budget: { day: '', ms: 0 }, ...(s || {}) }, f);
}

// Ghép hình mới hơn (và kết quả lượt chụp-lúc-TRMNL-gọi) vào trạng thái
export function mergeFresh(st, f) {
  if (!f) return st;
  for (const [id, x] of Object.entries(f.users || {})) {
    const u = st.users[id];
    if (!u || !x || !(x.shotAt > (u.shotAt || 0))) continue;
    const { sbOff, ...pic } = x;
    Object.assign(u, pic, { shotError: null });
    if (u.sb && sbOff != null) u.sb.off = sbOff; // độ lệch số tấm ảnh xem trước YouTube → lần sau tìm nhanh hơn
    if (x.shotKind === 'screen') delete u.hold; // ảnh xem trước YouTube không phải là đã mở được trang → vẫn nghỉ đủ 30 phút
  }
  if (f.sync) st.sync = f.sync;
  st.budget = st.budget || { day: '', ms: 0 };
  // thời gian trình duyệt của các lượt chụp-lúc-TRMNL-gọi trong ngày (tính riêng, cộng khi xét trần)
  st.budget.syncMs = f.day && f.day === st.budget.day ? f.ms || 0 : 0;
  if (f.lastShotAt > (st.budget.lastShotAt || 0)) st.budget.lastShotAt = f.lastShotAt;
  return st;
}

export async function getFresh(env) {
  return (await env.KV.get('fresh', 'json')) || {};
}
export async function saveFresh(env, f) {
  await env.KV.put('fresh', JSON.stringify(f));
}

// Giây trình duyệt đã dùng hôm nay (lượt kiểm tra + lượt chụp lúc TRMNL gọi)
export function usedBrowserSec(st, day = new Date().toISOString().slice(0, 10)) {
  const b = st.budget || {};
  return b.day === day ? ((b.ms || 0) + (b.syncMs || 0)) / 1000 : 0;
}

export async function saveState(env, st) {
  await env.KV.put('state', JSON.stringify(st));
}

export async function putImage(env, key, bytes, type) {
  await env.KV.put('img:' + key, bytes, { metadata: { type } });
}

export async function getImage(env, key) {
  return env.KV.getWithMetadata('img:' + key, 'arrayBuffer');
}

// Lịch sử các lần TRMNL lấy dữ liệu (/trmnl) → đoán lần refresh tới để chụp ảnh ngay trước đó
export async function getPolls(env) {
  return (await env.KV.get('polls', 'json')) || [];
}
export async function recordPoll(env, now = Date.now()) {
  const p = await getPolls(env);
  if (p.length && now - p[p.length - 1] < 60000) return; // trùng lặp trong 1 phút
  p.push(now);
  await env.KV.put('polls', JSON.stringify(p.slice(-12)));
}
// Đoán lượt TRMNL lấy dữ liệu kế tiếp từ các lượt đã ghi.
// TRMNL lấy dữ liệu mỗi khi thiết bị thức dậy (nhịp đều nhưng xê dịch vài phút), nên trả về cả một KHOẢNG:
//   { interval, last, next, from, to } (ms) — lượt kế rơi vào [from, to]; null nếu chưa đủ dữ liệu
export function pollSchedule(polls, now = Date.now()) {
  if (!polls || polls.length < 2) return null;
  const d = [];
  for (let i = 1; i < polls.length; i++) {
    const x = polls[i] - polls[i - 1];
    if (x >= 4 * 60000 && x <= 70 * 60000) d.push(x);
  }
  if (!d.length) return null;
  d.sort((a, b) => a - b);
  const interval = d[d.length >> 1];
  // độ xê dịch đã thấy quanh nhịp chính (bỏ các khoảng lệch hẳn, ví dụ có người bấm làm mới tay)
  const near = d.filter((x) => Math.abs(x - interval) <= Math.max(6 * 60000, interval * 0.2));
  const clamp = (v) => Math.min(8 * 60000, Math.max(2 * 60000, v));
  const early = clamp(interval - near[0] + 60000);
  const late = clamp(near[near.length - 1] - interval + 90000);
  const last = polls[polls.length - 1];
  let next = last + interval;
  while (next + late < now) next += interval; // lỡ lượt (TRMNL bỏ lượt / lượt không được ghi) → tính lượt kế
  return { interval, last, next, from: next - early, to: next + late };
}

// TRMNL còn đang lấy dữ liệu đều không (hay đang ngủ / tắt)? Chưa biết lịch thì coi như đang thức.
export function trmnlAwake(sch, now = Date.now()) {
  return !sch || now - sch.last < sch.interval * 2 + 10 * 60000;
}

// YouTube: có nên mở trang live lúc này không. Mở càng ít càng tốt: mỗi lượt TRMNL chỉ 1 lần, ngay trước khi TRMNL lấy dữ liệu
// (chưa biết lịch / TRMNL đang ngủ: 30 phút/lần). Đang nghỉ vì YouTube hỏi robot thì không mở.
export function ytDue(id, cfg, st, sch, now = Date.now()) {
  const u = (st.users || {})[id];
  if (!id.startsWith('yt-') || !u || !u.live || !flagsOf(cfg, id).screen || (cfg.shotMode || 'screen') !== 'screen') return false;
  if (u.hold && u.hold.until > now) return false;
  if (!u.sb && !u.noPv) return true; // buổi live mới, chưa có gì để hiện
  if (!u.ytPlays) return false; // buổi này trình duyệt không phát được → dùng ảnh xem trước
  const ago = now - (u.ytOpenAt || 0);
  if (sch && trmnlAwake(sch, now)) return now >= sch.from && now <= sch.to && ago > 15 * 60000;
  return ago >= 30 * 60000;
}

// Bình thường bot chụp hình ngay lúc TRMNL gọi /trmnl (freshShots). Nếu lượt gần nhất KHÔNG kịp (chụp chậm hơn thời gian
// TRMNL chịu chờ) thì dùng cách dự phòng này: trong khoảng TRMNL sắp lấy dữ liệu, mỗi phút chụp lại 1 lần cho tới khi
// TRMNL lấy xong → hình TRMNL nhận vẫn mới (~1 phút).
export function jitDue(sch, cfg, st, now = Date.now()) {
  if (!sch || !trmnlAwake(sch, now)) return false;
  const sy = st.sync;
  if (!sy || !(sy.of > 0) || sy.inTime >= sy.of) return false; // lượt chụp lúc TRMNL gọi vẫn kịp → không cần đón trước
  if (!(now - sy.at < sch.interval * 2 + 10 * 60000)) return false; // kết quả đó đã cũ (phiên live trước) → bỏ qua
  if (now < sch.from || now > sch.to) return false;
  if ((cfg.shotMode || 'screen') !== 'screen') return false;
  // chỉ tính người có thể lấy được hình (bỏ người đang bị trang chặn và bot đang nghỉ thử; YouTube không cần đón trước)
  const anyLive = (cfg.users || []).some((id) => {
    const u = (st.users || {})[id];
    return u && u.live && !id.startsWith('yt-') && flagsOf(cfg, id).screen && !(u.hold && u.hold.until > now);
  });
  if (!anyLive) return false;
  return now - ((st.budget && st.budget.lastShotAt) || 0) > 45000;
}

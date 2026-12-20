// Dữ liệu gửi cho TRMNL (/trmnl): danh sách người theo dõi + bố cục collage.
// Hàm thuần (không đụng KV) để thử được ngay trên máy.
import { idInfo } from './platforms.js';
import { MAX_USERS, flagsOf } from './store.js';
import { computeLayout } from './layout.js';
import { fmtTime, fmtDateTime } from './util.js';

export function buildPayload(cfg, st, origin, now = Date.now()) {
  let list = cfg.users.map((id) => ({ id, s: (st.users || {})[id] || {} }));
  if (list.length > MAX_USERS) list = [...list].sort((a, b) => (b.s.live ? 1 : 0) - (a.s.live ? 1 : 0)).slice(0, MAX_USERS);

  const users = list.map(({ id, s }) => {
    const I = idInfo(id);
    const f = flagsOf(cfg, id);
    return {
      id,
      screen: f.screen,
      status: f.status,
      platform: I.P.name,
      user: I.display,
      nickname: s.nickname || I.display,
      live: !!s.live,
      // Lỗi tạm thời (< 30 phút) -> vẫn hiện trạng thái cũ, không hiện ???
      unknown: !!s.unknown && now - (s.lastOkAt || 0) > 30 * 60000,
      title: s.title || '',
      viewers: s.viewers ?? '',
      image: s.live && s.shotAt ? `${origin}/img/shot/${id}?v=${s.shotAt}` : null,
      shot_kind: s.shotKind || null,
      // tỉ lệ rộng/cao của ảnh live (để TRMNL co ô vừa khít ảnh)
      ar: s.shotW && s.shotH ? Math.round((s.shotW / s.shotH) * 1000) / 1000 : I.plat === 'yt' ? 1.778 : 0.5625,
      avatar: s.avatarAt ? `${origin}/img/avatar/${id}?v=${s.avatarAt}` : null,
      checked: fmtTime(s.checkedAt) || '--:--',
      shot: fmtTime(s.shotAt) || '',
      since: fmtTime(s.liveSince) || '',
    };
  });

  // MỖI NGƯỜI CHỈ HIỆN MỘT LẦN trên màn hình (trước đây bật cả Screen + Status thì một người hiện 2 ô):
  //  - đang live + bật Screen  → ô hình live (thanh tiêu đề của ô đã ghi LIVE + số người xem) → không lặp lại ở phần trạng thái
  //  - offline + bật Status     → chỉ nằm ở phần trạng thái khi có người khác đang chiếu hình live (không thêm ô OFFLINE riêng)
  //  - không ai chiếu hình live → người bật Screen hiện thẻ OFFLINE lớn như cũ, không lặp lại ở thanh trạng thái
  // want_screen / want_status giữ lựa chọn gốc trong Danh sách; screen / status là thứ TRMNL thực sự vẽ.
  const anyScreenLive = users.some((u) => u.live && u.screen);
  for (const u of users) {
    u.want_screen = u.screen;
    u.want_status = u.status;
    if (u.screen && u.live) u.status = false;
    else if (u.screen && u.status) {
      if (anyScreenLive) u.screen = false;
      else u.status = false;
    }
  }

  // Bố cục collage: chỉ người có ô Screen; phần trạng thái cho người còn lại
  const live = users.map((u, i) => ({ i, ar: u.ar, live: u.live, screen: u.screen })).filter((u) => u.live && u.screen);
  const offCount = users.filter((u) => u.screen && !u.live).length;
  const statusCount = users.filter((u) => u.status).length;
  const hasStatus = statusCount > 0;
  let layout = null;
  if (live.length) layout = computeLayout(live.map((l) => ({ i: l.i, ar: l.ar })), offCount, hasStatus);
  return {
    updated: fmtDateTime(now),
    layout,
    has_status: hasStatus,
    screen_count: users.filter((u) => u.screen).length,
    status_count: statusCount,
    count: users.length,
    any_live: users.some((u) => u.live),
    users,
  };
}

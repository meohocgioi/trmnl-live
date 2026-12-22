// Ảnh xem trước của buổi live YouTube ("storyboard"): các ảnh nhỏ mà trang live gửi cho người xem để hiện khi rê chuột
// trên thanh thời gian. Đây là hình thật của buổi live, trễ chừng 20–60 giây, nhưng mỗi khung chỉ 159×90 điểm ảnh.
// → Bot dùng làm dự phòng khi chưa có hình nét từ hộp Chrome (box/).
//
// Trang gửi mẫu link: https://i.ytimg.com/sb/<video>/storyboard_live_…/M$M.jpg?rs=…#rộng#cao#cột#hàng
// Tấm số M chứa cột×hàng khung, mỗi khung ứng với 1 đoạn (seg giây) của buổi live.
import jpeg from 'jpeg-js';

export function parseSpec(spec) {
  const [url, w, h, cols, rows] = String(spec || '').split('#');
  if (!/^https:\/\/i\.ytimg\.com\/sb\/.*\$M/.test(url) || !(w > 0 && h > 0 && cols > 0 && rows > 0)) return null;
  return { url, w: +w, h: +h, cols: +cols, rows: +rows, per: cols * rows };
}

// Tìm tấm mới nhất: ước lượng theo giờ bắt đầu live rồi lùi dần (tối đa 10 lần hỏi). off = độ lệch đã biết từ lần trước.
async function newestSheet(sb, sp, now, fetcher) {
  const est = Math.floor((now - sb.start) / 1000 / sb.seg / sp.per);
  const base = est - (sb.off ?? 1);
  let n = 0;
  const get = async (m) => {
    if (m < 0 || n >= 10) return null;
    n++;
    const r = await fetcher(sp.url.replace('$M', String(m)));
    if (r.status === 403) throw new Error('YouTube không cho lấy ảnh xem trước (403)');
    if (!r.ok) { await r.body?.cancel?.(); return null; }
    const b = await r.arrayBuffer();
    return b.byteLength > 1000 ? b : null;
  };
  for (const d of [1, 0, -1, -2, -4, -8, -16, -32, -64]) {
    let m = base + d;
    let b = await get(m);
    if (!b) continue;
    // lùi một bước dài mới thấy → thử tiến lên lại để lấy đúng tấm mới nhất
    for (let step = Math.floor(-d / 4); step >= 1 && n < 10; step = Math.floor(step / 2)) {
      const b2 = await get(m + step);
      if (b2) { m += step; b = b2; }
    }
    return { m, bytes: b, off: est - m, tries: n };
  }
  return null;
}

const lum = (d, i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];

// Cắt 1 khung ra khỏi tấm (bỏ 1 điểm ảnh viền); null nếu khung trống (đen/trơn)
function tile(img, sp, k) {
  const x0 = (k % sp.cols) * sp.w + 1, y0 = Math.floor(k / sp.cols) * sp.h + 1;
  const w = sp.w - 2, h = sp.h - 2;
  if (x0 + w > img.width || y0 + h > img.height) return null;
  const out = new Float32Array(w * h * 3);
  let lo = 255, hi = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = ((y0 + y) * img.width + x0 + x) * 4, o = (y * w + x) * 3;
      out[o] = img.data[i]; out[o + 1] = img.data[i + 1]; out[o + 2] = img.data[i + 2];
      const l = lum(img.data, i); if (l < lo) lo = l; if (l > hi) hi = l;
    }
  }
  return hi - lo < 14 ? null : { d: out, w, h };
}

// Phóng to bằng bộ lọc Lanczos (mịn, không bị ô vuông) — tách 2 chiều cho nhanh
function resize(src, W, H) {
  const lz = (x) => { x = Math.abs(x); if (x < 1e-6) return 1; if (x >= 3) return 0; const p = Math.PI * x; return (3 * Math.sin(p) * Math.sin(p / 3)) / (p * p); };
  const plan = (n, N) => Array.from({ length: N }, (_, i) => {
    const c = ((i + 0.5) * n) / N - 0.5, a = Math.floor(c) - 2, w = [];
    let s = 0;
    for (let k = 0; k < 6; k++) { const v = lz(c - (a + k)); w.push([Math.min(n - 1, Math.max(0, a + k)), v]); s += v; }
    return w.map(([j, v]) => [j, v / s]);
  });
  const px = plan(src.w, W), py = plan(src.h, H);
  const mid = new Float32Array(W * src.h * 3), out = new Float32Array(W * H * 3);
  for (let y = 0; y < src.h; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) {
    let v = 0; for (const [j, w] of px[x]) v += src.d[(y * src.w + j) * 3 + c] * w; mid[(y * W + x) * 3 + c] = v;
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) {
    let v = 0; for (const [j, w] of py[y]) v += mid[(j * W + x) * 3 + c] * w; out[(y * W + x) * 3 + c] = v;
  }
  return { d: out, w: W, h: H };
}

/**
 * Lấy khung mới nhất của buổi live.
 * sb: { vid, spec, start, seg, off? } — do trang live gửi (xem YT_PREVIEW trong shot-core.js)
 * Trả { img, type, w, h, off, sheet, ageSec } hoặc null nếu chưa có
 */
export async function latestPreview(sb, now = Date.now(), fetcher = fetch) {
  const sp = sb && parseSpec(sb.spec);
  if (!sp || !(sb.start > 0) || !(sb.seg > 0)) return null;
  const s = await newestSheet(sb, sp, now, fetcher);
  if (!s) return null;
  const im = jpeg.decode(new Uint8Array(s.bytes), { useTArray: true, maxMemoryUsageInMB: 64 });
  let t = null, k = sp.per;
  while (!t && k > 0) t = tile(im, sp, --k); // khung cuối = mới nhất; khung trống thì lùi lại
  if (!t) return null;
  const W = 800, H = Math.round((W * t.h) / t.w);
  const b = resize(t, W, H);
  const data = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    for (let c = 0; c < 3; c++) { const v = b.d[i * 3 + c]; data[i * 4 + c] = v < 0 ? 0 : v > 255 ? 255 : v; }
    data[i * 4 + 3] = 255;
  }
  const out = jpeg.encode({ data, width: W, height: H }, 82).data;
  return { img: out, type: 'image/jpeg', w: W, h: H, off: s.off, sheet: s.m, tries: s.tries, ageSec: Math.max(0, Math.round((now - sb.start) / 1000 - ((s.m * sp.per) + k + 1) * sb.seg)) };
}

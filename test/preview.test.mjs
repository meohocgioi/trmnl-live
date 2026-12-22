// Ảnh xem trước của buổi live YouTube (src/yt-preview.js)
import { sheet } from './hooks.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import jpeg from 'jpeg-js';
const { latestPreview, parseSpec } = await import('../src/yt-preview.js');

const SHEET = sheet();
const spec = 'https://i.ytimg.com/sb/71lUke5gSLw/storyboard_live_90_3x3_b1/M$M.jpg?rs=ABC#159#90#3#3';
const start = Date.parse('2026-12-22T14:29:03Z');
const now = start + (308 * 9 * 2 + 5) * 1000; // tấm 308 đang làm dở
const sb = (o = {}) => ({ spec, start, seg: 2, ...o });
// YouTube giả: có các tấm từ 0 tới newest
const yt = (newest, status = 404) => {
  const f = async (u) => { const m = +/M(\d+)\.jpg/.exec(u)[1]; f.asked.push(m); return m <= newest ? new Response(SHEET) : new Response('', { status }); };
  f.asked = [];
  return f;
};

test('tìm đúng tấm mới nhất, phóng to thành ảnh đọc được', async () => {
  const f = yt(307), r = await latestPreview(sb(), now, f);
  assert.equal(r.sheet, 307);
  assert.equal(r.off, 1);
  assert.ok(f.asked.length <= 3);
  const im = jpeg.decode(r.img);
  assert.deepEqual([im.width, im.height], [r.w, r.h]);
  assert.equal(r.w, 800);
});
test('streamer có lúc ngắt sóng → lùi dần vẫn tìm ra, lần sau nhớ độ lệch', async () => {
  const r = await latestPreview(sb(), now, yt(280));
  assert.ok(r.sheet >= 270 && r.sheet <= 280);
  const f = yt(281);
  assert.ok(await latestPreview(sb({ off: r.off }), now + 18000, f));
  assert.ok(f.asked.length <= 6);
});
test('không có tấm nào → null, không hỏi quá 10 lần', async () => {
  const f = yt(-1);
  assert.equal(await latestPreview(sb(), now, f), null);
  assert.ok(f.asked.length <= 10);
});
test('YouTube từ chối (403) → dừng ngay', async () => {
  const f = yt(-1, 403);
  await assert.rejects(latestPreview(sb(), now, f), /403/);
  assert.equal(f.asked.length, 1);
});
test('mẫu link lạ → không gọi đi đâu', async () => {
  const f = yt(999);
  assert.equal(parseSpec('https://evil.example/M$M.jpg#1#1#1#1'), null);
  assert.equal(await latestPreview(sb({ spec: 'x' }), now, f), null);
  assert.equal(f.asked.length, 0);
});

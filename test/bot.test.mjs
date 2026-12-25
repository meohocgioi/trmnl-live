// Vòng làm việc của bot: kiểm tra ai live → lấy hình → trả dữ liệu cho TRMNL → Telegram.
// Không gọi ra mạng, không mở trình duyệt; đồng hồ được vặn tay (fwd).
import { sheet, fakeKV } from './hooks.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

const MIN = 60000;
mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-22T03:00:00Z') });
const fwd = (min) => mock.timers.tick(min * MIN);

const PIC = sheet();
const NP = 'YouTube báo trình duyệt của bot không phát được video này';
const BOT = 'YouTube chặn trình duyệt của bot (đòi đăng nhập để xác nhận không phải bot)';
const w = globalThis.world = {
  vid: 'VID00000001', start: Date.now() - 60 * MIN, ytLive: true, ttLive: true,
  page: 'noplay', // trang YouTube: noplay = không phát được | bot = hỏi robot | ok = phát được
  sheets: 200, // ảnh xem trước: 200 = có, số khác = mã lỗi
  opened: 0, asked: 0, sent: [], github: [],
  tiktok: () => ({ live: w.ttLive, source: 'thử', nickname: 'Bạn', viewers: 5, cover: 'https://p16.tiktokcdn.com/c.jpg' }),
  youtube: () => ({ live: w.ytLive, source: 'thử', nickname: 'Game', title: 'T', viewers: '10K', videoId: w.ytLive ? w.vid : null, cover: 'https://i.ytimg.com/vi/x/maxresdefault_live.jpg' }),
  browser(t) {
    if (t.stream) return { img: PIC, type: 'image/jpeg', via: 'stream', w: 960, h: 720 };
    w.opened++;
    const sb = { vid: w.vid, spec: `https://i.ytimg.com/sb/${w.vid}/storyboard_live_90_3x3_b1/M$M.jpg?rs=A#159#90#3#3`, start: w.start, seg: 2 };
    return { noplay: { error: NP, blocked: true, sb }, bot: { error: BOT, blocked: true, bot: true }, ok: { img: PIC, type: 'image/jpeg', via: 'video', w: 854, h: 480, sb } }[w.page];
  },
};
globalThis.fetch = async (u, o = {}) => {
  u = String(u);
  if (u.includes('api.telegram.org')) { w.sent.push({ method: u.split('/').pop(), ...(typeof o.body === 'string' ? JSON.parse(o.body) : {}) }); return Response.json({ ok: true, result: { message_id: 1 } }); }
  if (u.includes('api.github.com')) { w.github.push(u); return new Response(null, { status: 204 }); }
  if (u.includes('/sb/')) {
    w.asked++;
    if (w.sheets !== 200) return new Response('', { status: w.sheets });
    return +/M(\d+)\./.exec(u)[1] <= Math.floor((Date.now() - w.start) / 18000) - 1 ? new Response(PIC) : new Response('', { status: 404 });
  }
  return new Response(PIC, { headers: { 'content-type': 'image/jpeg' } });
};
const quiet = console.log;
console.log = (...a) => { if (!/^(shots|preview)/.test(String(a[0]))) quiet(...a); };

const { runCheck } = await import('../src/check.js');
const { getState } = await import('../src/store.js');
const { renderHtml, VIEWS } = await import('../src/preview.js');
const main = (await import('../src/index.js')).default;

const KV = fakeKV();
const env = { KV, BROWSER: {}, TELEGRAM_BOT_TOKEN: 't', GH_TOKEN: 'g', VERSION: 'moi1234', VERSION_MSG: 'Bản mới' };
const wait = []; const ctx = { waitUntil: (p) => wait.push(p) };
const settle = async () => { while (wait.length) await wait.shift(); };
const get = async (path, e = env) => { const r = await main.fetch(new Request('https://bot.test' + path), e, ctx); const body = await r.json(); await settle(); return { status: r.status, body }; };
const cron = async () => { await main.scheduled({}, env, ctx); await settle(); };
const user = async (id = 'yt-game') => (await getState(env)).users[id];
const config = (o = {}) => KV.put('config', JSON.stringify({ users: ['yt-game'], intervalMin: 10, shotMode: 'screen', notify: true, plan: 'paid', browserDailySec: 2400, ownerId: '1', flags: {}, ...o }));
const awake = () => KV.put('polls', JSON.stringify([5, 4, 3, 2, 1, 0].map((k) => Date.now() - (3 + k * 31.5) * MIN + (k % 2) * 40000))); // TRMNL đang thức, vừa lấy dữ liệu 3 phút trước
const later = async (min, times = 1) => { for (let i = 0; i < times; i++) { fwd(min); await awake(); await cron(); } };

test('YouTube', async (t) => {
  let u;
  await config(); await awake();
  await t.test('vừa lên live, trình duyệt không phát được → ảnh xem trước, không báo lỗi', async () => {
    await runCheck(env, { force: true }); u = await user();
    assert.equal(w.opened, 1); assert.equal(u.shotKind, 'preview'); assert.ok(!u.shotError && !u.hold); assert.equal(u.sb.vid, w.vid);
  });
  await t.test('một giờ sau: ảnh vẫn mới mỗi lượt, không mở lại trang', async () => {
    await later(10, 6); u = await user();
    assert.equal(w.opened, 1); assert.equal(u.shotAt, Date.now()); assert.equal(u.shotKind, 'preview');
  });
  await t.test('TRMNL lấy dữ liệu → ảnh của đúng lúc đó, không mở trình duyệt', async () => {
    fwd(8); w.asked = 0;
    const { body } = await get('/trmnl'); u = await user();
    assert.equal(u.shotAt, Date.now()); assert.ok(body.users[0].image.endsWith('v=' + u.shotAt)); assert.equal(body.layout.cells.length, 1);
    assert.equal(w.opened, 1); assert.ok(w.asked <= 4);
  });
  await t.test('nút Chụp ngay → ảnh mới, không cần mở trang', async () => {
    fwd(1); await runCheck(env, { force: true, forceShot: true });
    assert.equal(w.opened, 1); assert.equal((await user()).shotAt, Date.now());
  });
  await t.test('buổi live khác, YouTube hỏi robot → dừng, dùng thumbnail kèm lý do, nghỉ 30 phút rồi mới thử lại', async () => {
    w.vid = 'VID00000002'; w.start = Date.now() - 10 * MIN; w.page = 'bot';
    await later(10); u = await user();
    assert.equal(w.opened, 2); assert.ok(!u.sb && u.hold); assert.equal(u.shotKind, 'thumb'); assert.match(u.shotError, /đòi đăng nhập.*thumbnail/);
    w.page = 'noplay'; await later(10, 2); assert.equal(w.opened, 2);
    await later(11); u = await user();
    assert.equal(w.opened, 3); assert.equal(u.shotKind, 'preview'); assert.ok(!u.hold && !u.shotError);
  });
  await t.test('mẫu link hỏng giữa chừng → thumbnail, rồi mở trang lấy mẫu mới', async () => {
    w.sheets = 403; await later(10, 3); u = await user();
    assert.equal(u.shotKind, 'thumb'); assert.ok(!u.sb && !u.noPv); assert.equal(w.opened, 3);
    w.sheets = 200; await later(10);
    assert.equal(w.opened, 4); assert.equal((await user()).shotKind, 'preview');
  });
  await t.test('buổi live không có ảnh xem trước → dùng thumbnail, thôi không hỏi nữa', async () => {
    w.vid = 'VID00000003'; w.sheets = 404; await later(10, 4); u = await user();
    assert.equal(u.noPv, w.vid); assert.equal(u.shotKind, 'thumb');
    const n = w.opened; w.asked = 0; await later(10, 3); await get('/trmnl');
    assert.equal(w.opened, n); assert.equal(w.asked, 0); w.sheets = 200;
  });
  await t.test('phát được → hình nét; mỗi lượt TRMNL chỉ mở trang 1 lần, ngay trước khi TRMNL lấy; hỏi robot thì nghỉ đủ 30 phút', async () => {
    w.vid = 'VID00000004'; w.page = 'ok'; await later(10); u = await user();
    assert.equal(u.shotKind, 'screen'); assert.equal(u.shotVia, 'video'); assert.ok(u.ytPlays);
    const opens = []; // giờ mở trang (ms)
    const cycle = async () => { // 1 lượt TRMNL: 31 phút cron rồi TRMNL lấy dữ liệu
      const at = [];
      for (let i = 0; i < 31; i++) { fwd(1); const n = w.opened; await cron(); if (w.opened > n) { at.push(31 - i - 1); opens.push(Date.now()); } }
      await get('/trmnl'); return at;
    };
    await get('/trmnl');
    for (let i = 0; i < 2; i++) { const at = await cycle(); assert.equal(at.length, 1); assert.ok(at[0] <= 5, 'mở quá sớm: ' + at); }
    u = await user(); assert.equal(u.shotKind, 'screen'); assert.ok(Date.now() - u.shotAt <= 5 * MIN);
    w.page = 'bot'; await cycle(); u = await user();
    assert.equal(u.shotKind, 'screen'); assert.ok(u.hold); // ảnh nét lượt trước, không bị ảnh mờ đè
    const n = w.opened; await runCheck(env, { force: true, forceShot: true }); assert.equal(w.opened, n); // Chụp ngay cũng không cãi lệnh nghỉ
    await cycle(); await cycle(); assert.equal((await user()).shotKind, 'preview');
    for (let i = 1; i < opens.length; i++) assert.ok(opens[i] - opens[i - 1] >= 25 * MIN);
    const b = w.opened; assert.ok((await user()).hold); fwd(8); await get('/trmnl'); await cron(); assert.equal(w.opened, b); // lấy ảnh mờ không xoá lệnh nghỉ
    w.page = 'ok'; await cycle(); await cycle(); assert.equal((await user()).shotKind, 'screen');
  });
  await t.test('tắt live → OFFLINE, xoá mẫu link', async () => {
    w.ytLive = false; w.page = 'noplay'; await runCheck(env, { force: true }); u = await user();
    assert.ok(!u.live && !u.sb && !u.hold && !u.vid);
    const { body } = await get('/trmnl'); assert.equal(body.any_live, false); assert.equal(body.layout, null);
  });
});

test('TikTok + YouTube cùng live → TRMNL nhận cả hai hình mới', async () => {
  await config({ users: ['tt-ban', 'yt-game'] }); w.ytLive = true; w.vid = 'VID00000005';
  await runCheck(env, { force: true }); fwd(9);
  const { body } = await get('/trmnl'); const st = await getState(env);
  assert.deepEqual(body.users.map((x) => x.shot_kind), ['screen', 'preview']);
  assert.equal(body.layout.cells.length, 2); assert.deepEqual([st.sync.inTime, st.sync.of], [1, 1]);
  assert.equal(st.users['yt-game'].shotAt, Date.now()); assert.equal(st.users['tt-ban'].shotAt, Date.now());
});

test('Màn hình TRMNL: đủ 4 người, mọi kiểu live/offline và bật/tắt Screen, Status', async () => {
  const { buildPayload } = await import('../src/payload.js');
  const ids = ['tt-a', 'yt-b', 'fb-c', 'tt-d'];
  for (let n = 1; n <= 4; n++) for (let live = 0; live < 1 << n; live++) for (const flags of [{}, { 'tt-a': { screen: false, status: true } }, { 'tt-a': { screen: true, status: false } }]) {
    const users = Object.fromEntries(ids.slice(0, n).map((id, i) => [id, { live: !!(live >> i & 1), shotAt: 1, shotW: i % 2 ? 800 : 540, shotH: i % 2 ? 450 : 960, lastOkAt: Date.now() }]));
    const p = buildPayload({ users: ids.slice(0, n), flags }, { users }, 'https://bot.test');
    const name = `${n} người, live ${live.toString(2)}, ${JSON.stringify(flags)}`;
    for (const x of p.users) assert.ok(!(x.screen && x.status), 'mỗi người chỉ hiện một lần: ' + name);
    assert.equal(p.layout ? p.layout.cells.length : 0, p.users.filter((x) => x.live && x.screen).length, name);
    for (const v of Object.keys(VIEWS)) {
      const html = await renderHtml(v, p);
      for (const x of p.users) if (x.live && x.screen) assert.ok(html.includes(x.image), `${v} thiếu hình ${x.user}: ${name}`);
      assert.doesNotMatch(html, /undefined|\[object|NaN/, `${v}: ${name}`);
    }
  }
});

test('Cập nhật', async (t) => {
  await config();
  const told = () => w.sent.filter((m) => m.method === 'sendMessage').map((m) => m.text);
  await t.test('/health trả đúng phiên bản; KV hỏng thì báo lỗi', async () => {
    const polls = await KV.get('polls'), n = w.opened + w.asked;
    assert.deepEqual(await get('/health'), { status: 200, body: { ok: true, name: 'trmnl-live', version: 'moi1234', users: 1 } });
    assert.equal(await KV.get('polls'), polls); assert.equal(w.opened + w.asked, n); // chỉ đọc
    assert.equal((await get('/health', { ...env, KV: { get: async () => { throw new Error('KV'); } } })).status, 500);
  });
  await t.test('lên bản mới → nhắn đúng một lần; bản cũ còn trả lời thì không nhắn', async () => {
    w.sent = [];
    const old = await get('/setup?v=khac999'); assert.equal(old.body.ok, false); assert.equal(w.sent.length, 0);
    assert.deepEqual([(await get('/setup?v=moi1234')).body.ok, told().length], [true, 1]);
    assert.match(told()[0], /tự cập nhật xong[^]*moi1234[^]*Bản mới/);
    await get('/setup'); assert.equal(told().length, 1);
  });
  await t.test('gõ /update → gọi GitHub, xong thì nhắn kể cả khi không có gì mới', async () => {
    const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('trmnl-live:t'));
    const key = Buffer.from(h).toString('hex').slice(0, 48);
    const type = (text, k = key) => main.fetch(new Request('https://bot.test/tg', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': k }, body: JSON.stringify({ update_id: Math.random(), message: { text, from: { id: 1 }, chat: { id: 1 } } }) }), env, ctx);
    w.sent = [];
    assert.equal((await type('/update', 'sai')).status, 403); assert.equal(w.github.length, 0);
    await type('/update'); assert.equal(w.github.length, 1); assert.match(w.github[0], /deploy\.yml\/dispatches$/); assert.match(told()[0], /Đang cập nhật/);
    await get('/setup?v=moi1234'); assert.match(told()[1], /không có bản nào mới hơn/);
    await get('/setup?v=moi1234'); assert.equal(told().length, 2);
    for (const c of ['/help', '/version', '/status', '/list', '/settings', '/trmnl']) { const n = told().length; await type(c); assert.ok(told().length > n, c); }
  });
});

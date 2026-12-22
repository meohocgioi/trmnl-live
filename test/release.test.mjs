// Lưới an toàn của việc tự cập nhật (scripts/release.mjs): chạy thật từng lệnh với Cloudflare, bot và Telegram giả trên máy.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const OLD = 'id-cu', NEW = 'id-moi';
let s, base;
const out = join(mkdtempSync(join(tmpdir(), 'rel-')), 'output');

const server = createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const send = (o, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  const p = req.url;
  if (p.startsWith('/cf/')) {
    if (p.includes('/deployments') && req.method === 'POST') {
      if (s.noUndo) return send({ success: false }, 400);
      s.undo = JSON.parse(body); s.run = s.undo.versions[0].version_id; s.lag = 3; return send({ success: true, result: {} });
    }
    if (p.includes('/deployments')) return send({ result: { deployments: s.run ? [{ versions: [{ version_id: s.run, percentage: 100 }] }, { versions: [{ version_id: 'xua', percentage: 100 }] }] : [] } });
    if (p.endsWith('/values/config')) return send({ users: [], ownerId: '77' });
    if (p.includes('/namespaces')) return send({ result: [{ id: 'khac', title: 'khác' }, { id: 'ns', title: 'trmnl-live-kv' }] });
  }
  if (p.startsWith('/tg/') && s.cut-- > 0) return req.socket.destroy(); // mạng đứt giữa chừng
  if (p.startsWith('/tg/')) { s.tg.push({ method: p.split('/').pop(), ...JSON.parse(body) }); return send({ ok: true }); }
  // bot: lag = số lần hỏi mà bản trước đó còn trả lời
  const cur = s.lag > 0 ? (s.lag--, s.run === NEW ? OLD : NEW) : s.run;
  if (cur === OLD) return send({ ok: true, name: 'trmnl-live' }); // bản cũ chưa biết báo phiên bản
  if (p === '/bot/health') return s.health === 500 ? send({ ok: false }, 500) : send({ ok: true, version: 'moi1234' });
  if (p === '/bot/setup?v=moi1234') { s.setups++; return s.setup === 500 ? send({}, 500) : send({ ok: s.setup !== 'tg', version: 'moi1234' }); }
  send({}, 404);
});
before(() => new Promise((r) => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
after(() => server.close());
beforeEach(() => { s = { run: OLD, lag: 0, health: 200, setup: 200, setups: 0, cut: 0, tg: [] }; });

function run(cmd, env = {}) {
  writeFileSync(out, '');
  return new Promise((done) => {
    const c = spawn(process.execPath, ['scripts/release.mjs', cmd], {
      env: { PATH: process.env.PATH, CLOUDFLARE_ACCOUNT_ID: 'acc', CLOUDFLARE_API_TOKEN: 'cf-bi-mat', TELEGRAM_BOT_TOKEN: 'tg-bi-mat', CF_API: base + '/cf', TG_API: base + '/tg', BOT_URL: base + '/bot', WAIT_MS: '5', VERSION: 'moi1234', VERSION_MSG: 'Thêm <b> & sửa', GITHUB_OUTPUT: out, ...env },
    });
    let log = ''; c.stdout.on('data', (d) => { log += d; }); c.stderr.on('data', (d) => { log += d; });
    c.on('close', (code) => {
      assert.ok(!log.includes('bi-mat'), 'lộ khoá ra log');
      done({ code, log, out: Object.fromEntries(readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => l.split('='))) });
    });
  });
}

test('bản tốt: chờ bản mới lan ra rồi nối lại Telegram đúng một lần', async () => {
  assert.deepEqual((await run('before')).out, { id: OLD });
  s.run = NEW; s.lag = 5;
  const r = await run('verify');
  assert.equal(r.code, 0, r.log); assert.equal(s.setups, 1);
});
test('Telegram đang nghẽn → vẫn giữ bản mới', async () => {
  s.run = NEW; s.setup = 'tg';
  const r = await run('verify');
  assert.equal(r.code, 0); assert.match(r.log, /::warning::/);
});
for (const [name, bad] of [['bot hỏng', { health: 500 }], ['phần Telegram hỏng', { setup: 500 }]]) {
  test(`bản lỗi (${name}) → quay về bản cũ, nhắn chủ bot`, async () => {
    Object.assign(s, { run: NEW, lag: 4 }, bad); // 4 lần hỏi đầu vẫn trúng bản cũ đang tốt: không được nhầm là bản mới tốt
    assert.equal((await run('verify')).code, 1);
    const u = await run('undo', { BEFORE: OLD });
    assert.equal(u.code, 0, u.log); assert.equal(u.out.stage, 'rolledback'); assert.equal(s.run, OLD);
    assert.deepEqual(s.undo.versions, [{ version_id: OLD, percentage: 100 }]);
    await run('report', { STAGE: u.out.stage, RUN_URL: 'https://github.com/x' });
    assert.equal(s.tg[0].method, 'sendMessage'); assert.equal(s.tg[0].chat_id, '77');
    assert.match(s.tg[0].text, /tự quay về bản cũ[^]*moi1234[^]*Thêm &lt;b&gt; &amp; sửa/);
  });
}
test('đưa lên không được → bot vẫn ở bản cũ, không đụng gì', async () => {
  const u = await run('undo', { BEFORE: OLD });
  assert.deepEqual([u.code, u.out.stage, s.undo], [0, 'kept', undefined]);
  await run('report', { STAGE: u.out.stage }); assert.match(s.tg[0].text, /Chưa cập nhật được bản mới[^]*\/update/);
});
test('không quay về được → báo rõ là bot có thể đang ngừng', async () => {
  Object.assign(s, { run: NEW, noUndo: true });
  const u = await run('undo', { BEFORE: OLD });
  assert.deepEqual([u.code, u.out.stage], [1, 'broken']);
  await run('report', { STAGE: u.out.stage }); assert.match(s.tg[0].text, /chưa quay về được/);
});
test('không qua bài kiểm tra → nhắn chủ bot, bot giữ bản cũ; mạng chập chờn thì nhắn lại', async () => {
  s.cut = 2;
  const r = await run('report', { STAGE: 'test' });
  assert.equal(r.code, 0, r.log); assert.equal(s.tg.length, 1); assert.match(s.tg[0].text, /bot chưa dùng[^]*vẫn chạy bản cũ/);
  s.cut = 99; assert.equal((await run('report', { STAGE: 'test' })).code, 1); // log không được lộ khoá (run() tự kiểm tra)
});

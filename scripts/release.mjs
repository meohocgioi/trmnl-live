// Phần an toàn của việc tự cập nhật (GitHub Actions gọi, xem .github/workflows/deploy.yml):
//   node scripts/release.mjs before   nhớ bản đang chạy trước khi đưa bản mới lên
//   node scripts/release.mjs verify   hỏi bot thật xem bản mới có chạy đúng không, rồi nối lại Telegram (bot tự nhắn "đã cập nhật")
//   node scripts/release.mjs undo     có lỗi: nếu bản mới đã lên thì quay về bản đã nhớ
//   node scripts/release.mjs report   có lỗi: nhắn Telegram cho chủ bot (--dry: chỉ in ra, không nhắn)
// Chỉ dùng thư viện có sẵn của Node để vẫn chạy được khi "npm ci" hỏng.
import { appendFileSync } from 'node:fs';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

// Mặc định Node chỉ chờ 0,25 giây cho mỗi địa chỉ khi nối mạng; máy của GitHub nối tới Telegram lâu hơn thế nên hay báo "fetch failed"
setDefaultAutoSelectFamilyAttemptTimeout(5000);

const E = process.env;
const WORKER = E.WORKER || 'trmnl-live';
const KV_TITLE = 'trmnl-live-kv';
const CF = E.CF_API || 'https://api.cloudflare.com/client/v4';
const TG = E.TG_API || 'https://api.telegram.org';
const STEP = Number(E.WAIT_MS || 3000); // nghỉ giữa 2 lần hỏi
const LIMIT = STEP * 60; // chờ bản mới lan ra tối đa 3 phút

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const output = (k, v) => { if (E.GITHUB_OUTPUT) appendFileSync(E.GITHUB_OUTPUT, `${k}=${v}\n`); };

// Mạng chập chờn (không nối được) thì thử lại vài lần. where chỉ để ghi log, không kèm link vì link Telegram có khoá của bot
async function call(where, url, init) {
  for (let n = 1; ; n++) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
    } catch (e) {
      const why = `không gọi được ${where}: ${(e.cause && (e.cause.code || e.cause.message)) || e.message}`;
      if (n >= 4) throw new Error(why);
      console.log(`${why} — thử lại`);
      await sleep(STEP * n);
    }
  }
}

async function cf(path, init = {}) {
  const r = await call('Cloudflare', `${CF}/accounts/${E.CLOUDFLARE_ACCOUNT_ID}${path}`, {
    ...init, headers: { authorization: `Bearer ${E.CLOUDFLARE_API_TOKEN}`, 'content-type': 'application/json' },
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`Cloudflare trả HTTP ${r.status}: ${t.slice(0, 300)}`);
  return JSON.parse(t).result ?? JSON.parse(t);
}

// Bản đang nhận 100% lượt gọi (null nếu Worker chưa có)
async function running() {
  const { deployments = [] } = await cf(`/workers/scripts/${WORKER}/deployments`);
  const v = [...((deployments[0] || {}).versions || [])].sort((a, b) => b.percentage - a.percentage)[0];
  return v ? v.version_id : null;
}

let base = E.BOT_URL; // https://<worker>.<tên miền phụ của tài khoản>.workers.dev
async function botUrl() {
  if (!base) base = `https://${WORKER}.${(await cf('/workers/subdomain')).subdomain}.workers.dev`;
  return base;
}

// Hỏi bot; bot không trả lời / trả lời không phải JSON cũng không làm hỏng chương trình
async function ask(path) {
  await botUrl();
  try {
    const r = await fetch(base + path, { signal: AbortSignal.timeout(20000), headers: { 'cache-control': 'no-cache' } });
    const t = await r.text();
    let body = null;
    try { body = JSON.parse(t); } catch {}
    return { status: r.status, body: body || {}, seen: `HTTP ${r.status} ${t.replace(/\s+/g, ' ').slice(0, 200)}` };
  } catch (e) {
    return { status: 0, body: {}, seen: 'không gọi được bot: ' + e.message };
  }
}

// Chờ tới khi 3 lần liền bot trả lời tốt. ver = phiên bản phải thấy (bỏ trống = bản nào cũng được).
// Trả lời lỗi maxBad lần liền thì thôi chờ
async function healthy(ver, maxBad) {
  let good = 0, bad = 0;
  for (const end = Date.now() + LIMIT; ;) {
    const r = await ask('/health');
    const ok = r.status === 200 && r.body.ok === true;
    good = ok && (!ver || r.body.version === ver) ? good + 1 : 0;
    bad = r.status >= 400 || r.body.ok === false ? bad + 1 : 0;
    if (good >= 3) return;
    if (bad >= maxBad || Date.now() > end) throw new Error(r.seen);
    await sleep(STEP);
  }
}

const commands = {
  async before() {
    const id = await running();
    output('id', id || '');
    console.log(id ? `Bản đang chạy: ${id}` : `Worker ${WORKER} chưa có bản nào`);
  },

  async verify() {
    await healthy(E.VERSION, 6);
    console.log(`${base} đã chạy bản ${E.VERSION} và tự kiểm tra tốt`);
    for (let n = 1; ; n++) {
      const r = await ask(`/setup?v=${encodeURIComponent(E.VERSION)}`);
      if (r.status === 200 && r.body.version === E.VERSION) {
        // Telegram từ chối/đang nghẽn không phải lỗi của bản mới (webhook cũ vẫn còn) → chỉ ghi lại, không quay về bản cũ
        if (!r.body.ok) console.log('::warning::Telegram chưa nhận kết nối lại: ' + r.seen);
        return console.log('Đã nối lại Telegram');
      }
      if (n >= 10) throw new Error('/setup không chạy đúng: ' + r.seen);
      await sleep(STEP);
    }
  },

  async undo() {
    const now = await running();
    if (!E.BEFORE || now === E.BEFORE) {
      output('stage', 'kept');
      return console.log('Bản mới chưa lên, bot vẫn chạy bản cũ');
    }
    output('stage', 'broken'); // đổi lại bên dưới nếu quay về được
    // force: vẫn quay về được khi secret đã đổi giữa hai bản
    await cf(`/workers/scripts/${WORKER}/deployments?force=true`, {
      method: 'POST',
      body: JSON.stringify({
        strategy: 'percentage', versions: [{ version_id: E.BEFORE, percentage: 100 }],
        annotations: { 'workers/message': `Tự quay về bản cũ: bản ${E.VERSION || 'mới'} chạy lỗi` },
      }),
    });
    await healthy('', 40); // bản hỏng còn trả lời thêm một lúc trong khi bản cũ đang lan ra
    output('stage', 'rolledback');
    console.log(`Đã quay về bản cũ ${E.BEFORE}`);
  },

  async report() {
    const dry = process.argv.includes('--dry');
    let owner = E.TELEGRAM_OWNER_ID;
    if (!owner) {
      const ns = (await cf('/storage/kv/namespaces?per_page=100')).find((n) => n.title === KV_TITLE);
      owner = (await cf(`/storage/kv/namespaces/${ns.id}/values/config`)).ownerId;
    }
    const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const [head, tail] = {
      test: ['⚠️ <b>Có bản mới nhưng bot chưa dùng</b>', 'Bản này không qua được bài kiểm tra nên bot vẫn chạy bản cũ như bình thường. Bạn nhắn Claude sửa giúp nhé.'],
      rolledback: ['↩️ <b>Bản mới chạy lỗi, bot đã tự quay về bản cũ</b>', 'Bot đang chạy lại bình thường. Bạn nhắn Claude sửa bản mới giúp nhé.'],
      broken: ['❌ <b>Bản mới chạy lỗi và chưa quay về được bản cũ</b>', 'Bot có thể đang ngừng. Bạn nhắn Claude kiểm tra ngay nhé.'],
    }[E.STAGE] || ['⚠️ <b>Chưa cập nhật được bản mới</b>', 'GitHub hoặc Cloudflare trục trặc lúc đưa bản mới lên, bot vẫn chạy bản cũ như bình thường. Gõ /update để thử lại; vẫn lỗi thì nhắn Claude nhé.'];
    const text = `${head}\n🏷 Bản mới <code>${esc(E.VERSION)}</code>\n📝 ${esc(E.VERSION_MSG)}\n\n${tail}`;
    const tg = async (method, body) => (await call('Telegram', `${TG}/bot${E.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })).json();
    const r = dry
      ? await tg('getChat', { chat_id: owner })
      : await tg('sendMessage', {
        chat_id: owner, text, parse_mode: 'HTML', disable_web_page_preview: true,
        ...(E.RUN_URL ? { reply_markup: { inline_keyboard: [[{ text: 'Xem chi tiết trên GitHub', url: E.RUN_URL }]] } } : {}),
      });
    console.log(text);
    if (!r.ok) throw new Error('Telegram không nhận: ' + r.description);
    console.log(dry ? '(thử: tới được chủ bot, chưa nhắn)' : '(đã nhắn chủ bot)');
  },
};

const run = commands[process.argv[2]];
if (!run) { console.error('Dùng: node scripts/release.mjs before | verify | undo | report [--dry]'); process.exit(2); }
await run().catch((e) => { console.log('::error::' + e.message); process.exit(1); });

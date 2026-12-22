// Đưa "hộp Chrome" (box/) lên Cloudflare Containers. Chạy trước khi deploy bot chính.
// - Chỉ dựng lại khi box/ hoặc phần chụp hình có thay đổi, hoặc sang tháng mới (để Chrome trong hộp không bị cũ).
// - Không bao giờ làm hỏng việc cập nhật bot: lỗi thì báo rồi thôi, bot vẫn chạy (YouTube dùng ảnh xem trước / thumbnail).
// Ghi vào GITHUB_OUTPUT: box=ready (có hộp để nối) | box=missing
// Biến môi trường: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID; BOX_NAME (mặc định trmnl-live-box);
//   BOX_PUBLIC=1: bản thử nghiệm, gọi được qua link kèm khoá LABKEY; BOX_CHECK=1: chỉ xem đã có hộp chưa, không dựng
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const NAME = process.env.BOX_NAME || 'trmnl-live-box';
const FILES = ['box/Dockerfile', 'box/package.json', 'box/server.mjs', 'box/index.js', 'box/wrangler.toml', 'src/shot-core.js', 'src/ua.js'];
const h = createHash('sha256');
for (const f of FILES) h.update(f + '\0').update(readFileSync(f));
const want = h.digest('hex').slice(0, 12) + '-' + new Date().toISOString().slice(0, 7);

const done = (box, why) => {
  console.log(`Hộp Chrome (${NAME}): ${why} → box=${box}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `box=${box}\n`);
  process.exit(0);
};

// Bản đang chạy (nếu có) ghi dấu ở biến BOXV
let have = null, exists = false;
try {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${NAME}/settings`, {
    headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` },
  });
  if (r.ok) {
    const b = (await r.json()).result?.bindings || [];
    exists = b.some((x) => x.type === 'durable_object_namespace'); // có lớp ChromeBox = đã từng đưa lên thành công
    have = b.find((x) => x.name === 'BOXV')?.text || null;
  }
} catch (e) { console.log('không đọc được bản đang chạy:', e.message); }

if (process.env.BOX_CHECK) done(exists ? 'ready' : 'missing', exists ? 'đã có' : 'chưa có');
if (exists && have === want) done('ready', `không đổi (${want})`);

const cfg = 'box/wrangler.gen.toml';
let toml = readFileSync('box/wrangler.toml', 'utf8').replace('name = "trmnl-live-box"', `name = "${NAME}"`);
if (process.env.BOX_PUBLIC) toml = toml.replace('workers_dev = false', 'workers_dev = true');
writeFileSync(cfg, toml);
const args = ['wrangler', 'deploy', '--config', cfg, '--containers-rollout', 'immediate', '--var', `BOXV:${want}`];
if (process.env.LABV) args.push('--var', `LABV:${process.env.LABV}`);
const r = spawnSync('npx', args, { stdio: 'inherit' });
rmSync(cfg, { force: true });
if (r.status === 0) done('ready', `đã đưa lên bản ${want}`);
console.log('::warning::Không đưa được hộp Chrome lên Cloudflare Containers. Bot vẫn cập nhật bình thường.');
done(exists ? 'ready' : 'missing', exists ? 'dựng bản mới lỗi, dùng bản cũ' : 'dựng lỗi');

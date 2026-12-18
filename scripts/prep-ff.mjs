// Chuẩn bị thư mục public/ff/ (bộ giải mã khung hình chạy trong trình duyệt của bot):
// chép ffmpeg.wasm từ node_modules và chia lõi .wasm (~32MB) thành nhiều phần < 25MB (giới hạn mỗi tệp của Cloudflare).
// Tự chạy trước mỗi lần deploy (wrangler [build]); các tệp sinh ra không đưa lên Git.
import { copyFileSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'public', 'ff');
const nm = join(root, 'node_modules', '@ffmpeg');
mkdirSync(out, { recursive: true });

const PART = 20 * 1024 * 1024;
const wasmPath = join(nm, 'core', 'dist', 'umd', 'ffmpeg-core.wasm');
if (!existsSync(wasmPath)) {
  console.error('Thiếu @ffmpeg/core — chạy "npm install" trước.');
  process.exit(1);
}
copyFileSync(join(nm, 'ffmpeg', 'dist', 'umd', 'ffmpeg.js'), join(out, 'ffmpeg.js'));
copyFileSync(join(nm, 'ffmpeg', 'dist', 'umd', '814.ffmpeg.js'), join(out, '814.ffmpeg.js'));
copyFileSync(join(nm, 'core', 'dist', 'umd', 'ffmpeg-core.js'), join(out, 'ffmpeg-core.js'));

const bytes = statSync(wasmPath).size;
const parts = Math.ceil(bytes / PART);
const metaPath = join(out, 'core.json');
const ver = JSON.parse(readFileSync(join(nm, 'core', 'package.json'), 'utf8')).version;
const want = JSON.stringify({ parts, bytes, version: ver });
if (existsSync(metaPath) && readFileSync(metaPath, 'utf8') === want &&
    Array.from({ length: parts }, (_, i) => existsSync(join(out, `core-${i}.wasm`))).every(Boolean)) {
  console.log(`public/ff sẵn sàng (@ffmpeg/core ${ver}, ${parts} phần)`);
} else {
  const buf = readFileSync(wasmPath);
  for (let i = 0; i < parts; i++) writeFileSync(join(out, `core-${i}.wasm`), buf.subarray(i * PART, Math.min(bytes, (i + 1) * PART)));
  writeFileSync(metaPath, want);
  console.log(`Đã chuẩn bị public/ff (@ffmpeg/core ${ver}, ${bytes} byte → ${parts} phần)`);
}

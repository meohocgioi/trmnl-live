// "Hộp Chrome" chạy trong Cloudflare Containers.
// Trình duyệt Browser Run của Cloudflare không có bộ giải mã H.264/AAC nên không phát được live YouTube.
// Ở đây là Google Chrome bản đầy đủ: mở trang live như người xem bình thường, chờ video phát rồi trả về 1 khung hình.
// Không đổi tên trình duyệt, không ẩn dấu hiệu tự động, không chặn quảng cáo. YouTube hỏi "not a bot" thì dừng.
import http from 'node:http';
import puppeteer from 'puppeteer-core';
import { shootAll } from './src/shot-core.js';

const CHROME = process.env.CHROME || '/usr/bin/google-chrome-stable';
const PORT = Number(process.env.PORT || 8080);
let browserP = null;

function getBrowser() {
  if (!browserP) {
    browserP = puppeteer
      .launch({
        executablePath: CHROME,
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--no-first-run'],
      })
      .then((b) => { b.on('disconnected', () => { browserP = null; }); return b; })
      .catch((e) => { browserP = null; throw e; });
  }
  return browserP;
}

const okUrl = (u) => {
  try {
    const x = new URL(u);
    return (x.protocol === 'https:' && x.hostname === 'www.youtube.com') || (process.env.ALLOW_LOCAL && x.hostname === '127.0.0.1');
  } catch { return false; }
};

http
  .createServer(async (req, res) => {
    const u = new URL(req.url, 'http://box');
    const json = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/health') return res.end('ok');
    if (u.pathname === '/info') {
      const b = await getBrowser();
      const p = await b.newPage();
      const codecs = await p.evaluate(() => ({ h264: MediaSource.isTypeSupported('video/mp4; codecs="avc1.4d401f"'), aac: MediaSource.isTypeSupported('audio/mp4; codecs="mp4a.40.2"') }));
      await p.close();
      return json({ chrome: await b.version(), ua: await b.userAgent(), codecs });
    }
    if (u.pathname !== '/shot') return json({ error: 'not found' }, 404);
    const url = u.searchParams.get('url');
    if (!okUrl(url)) return json({ error: 'chỉ nhận link www.youtube.com' }, 400);
    const t0 = Date.now();
    try {
      const b = await getBrowser();
      const launch = Date.now() - t0;
      const r = await shootAll(b, [{ id: 'x', url, cookie: 'SOCS=CAI; CONSENT=YES+1', domain: '.youtube.com', yt: true, video: true, ownUA: true }], {});
      const x = r.x || { error: 'không có kết quả' };
      const ms = Date.now() - t0;
      if (!x.img) return json({ error: x.error, blocked: !!x.blocked, bot: !!x.bot, sb: x.sb, launch, ms });
      res.writeHead(200, { 'content-type': x.type, 'x-shot': JSON.stringify({ via: x.via, w: x.w, h: x.h, src: x.src, sb: x.sb, launch, ms }) });
      res.end(x.img);
    } catch (e) {
      json({ error: 'hộp Chrome: ' + e.message, ms: Date.now() - t0 }, 500);
    }
  })
  .listen(PORT, () => { console.log('hộp Chrome sẵn sàng, cổng', PORT); getBrowser().catch((e) => console.error('mở Chrome lỗi', e.message)); });

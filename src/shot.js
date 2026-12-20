// Mở trình duyệt Cloudflare Browser Run rồi lấy hình các phòng live (phần xử lý nằm ở shot-core.js)
import puppeteer from '@cloudflare/puppeteer';
import { shootAll } from './shot-core.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Thời gian trình duyệt Cloudflare đã dùng hôm nay (giây) — chỉ gói Free mới trả số này
export async function browserUsedSec(env) {
  try {
    const l = await puppeteer.limits(env.BROWSER);
    return typeof l.usedBrowserTimeSeconds === 'number' ? l.usedBrowserTimeSeconds : null;
  } catch {
    return null;
  }
}

// Mở trình duyệt; nếu bị giới hạn tần suất mở trình duyệt mới thì chờ rồi thử lại thay vì bỏ cuộc
async function openBrowser(env, fast) {
  // fast: lượt chụp đón TRMNL (chỉ có vài giây) → mở thẳng, lỗi thì thôi chứ không chờ
  if (fast) return puppeteer.launch(env.BROWSER);
  for (let k = 0; k < 3; k++) {
    try {
      const lim = await puppeteer.limits(env.BROWSER).catch(() => null);
      if (lim && lim.allowedBrowserAcquisitions === 0) {
        await sleep(Math.min(25000, (lim.timeUntilNextAllowedBrowserAcquisition || 20000) + 800));
      }
      return await puppeteer.launch(env.BROWSER);
    } catch (e) {
      if (k === 2 || !/429|rate limit/i.test(e.message) || /hết 10 phút|time limit/i.test(e.message)) throw e;
      await sleep(21000);
    }
  }
}

/**
 * Lấy hình nhiều phòng live trong 1 lần mở trình duyệt
 * targets: [{ id, url, cookie, domain, stream }]
 * opts.origin: địa chỉ công khai của Worker (trang giải mã /ff/)
 * opts.onResult(id, kết quả), opts.parallel: xem shootAll; opts.fast: không chờ khi bị giới hạn mở trình duyệt
 * Trả: { results: { id: { img, type, via } | { error } }, ms }
 */
export async function screenshotTargets(env, targets, opts = {}) {
  let results = {};
  const t0 = Date.now();
  if (!targets.length) return { results, ms: 0 };
  let browser;
  let launchMs = null;
  try {
    browser = await openBrowser(env, opts.fast);
    launchMs = Date.now() - t0;
    results = await shootAll(browser, targets, opts);
  } catch (e) {
    for (const t of targets) if (!results[t.id]) results[t.id] = { error: 'trình duyệt: ' + e.message };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  return { results, ms: Date.now() - t0, launchMs };
}

// Gọi "hộp Chrome" (box/, chạy trong Cloudflare Containers) để lấy khung hình đang phát của live YouTube.
// Hộp là Worker riêng (trmnl-live-box), nối với bot qua service binding BOX.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Hộp đang được Cloudflare chuẩn bị / vừa tắt chưa xong → chờ chút rồi gọi lại
const BUSY = /no container instance|try again later|không khởi động được|not running|starting|network connection lost/i;

/**
 * targets: [{ id, url }] — trang https://www.youtube.com/watch?v=…
 * Trả { results: { id: { img, type, via, w, h, sb? } | { error, blocked?, bot?, sb? } }, ms }
 */
export async function boxShots(env, targets, opts = {}) {
  const t0 = Date.now();
  const results = {};
  const deadline = t0 + (opts.maxMs || 75000);
  await Promise.all(targets.map(async (t) => {
    for (let k = 0; ; k++) {
      let r;
      try {
        const res = await env.BOX.fetch(`http://box/shot?url=${encodeURIComponent(t.url)}`, { signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())) });
        if ((res.headers.get('content-type') || '').startsWith('image/')) {
          const m = JSON.parse(res.headers.get('x-shot') || '{}');
          r = { img: new Uint8Array(await res.arrayBuffer()), type: res.headers.get('content-type'), ...m };
        } else r = await res.json();
      } catch (e) {
        r = { error: 'hộp Chrome: ' + ((e && e.message) || e) };
      }
      results[t.id] = r;
      if (r.img || !BUSY.test(r.error || '') || k >= 3 || Date.now() + 8000 > deadline) return;
      await sleep(4000);
    }
  }));
  return { results, ms: Date.now() - t0 };
}

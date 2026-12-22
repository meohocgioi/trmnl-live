// Worker bọc quanh "hộp Chrome" (Cloudflare Containers). Chỉ mở hộp khi có yêu cầu, tự tắt sau 1 phút không dùng.
// Không mở ra internet: bot chính gọi qua service binding. (Bản thử nghiệm: có LABKEY thì cho gọi qua link kèm khoá.)
import { DurableObject } from 'cloudflare:workers';

const PORT = 8080;
const IDLE_MS = 60 * 1000;

export class ChromeBox extends DurableObject {
  busy = 0;
  recent = new Map(); // link → { at, p } : lượt xin cùng 1 trang trong vòng 45 giây dùng chung kết quả (không mở trang lần nữa)

  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname !== '/shot') return this.run(req);
    const key = u.search, now = Date.now();
    for (const [k, v] of this.recent) if (now - v.at > 45000) this.recent.delete(k);
    if (!this.recent.has(key)) {
      const p = this.run(req).then(async (r) => ({ status: r.status, headers: [...r.headers], body: await r.arrayBuffer() }));
      this.recent.set(key, { at: now, p });
      p.then((r) => { if (r.status >= 500) this.recent.delete(key); }, () => this.recent.delete(key));
    }
    const r = await this.recent.get(key).p;
    return new Response(r.body, { status: r.status, headers: r.headers });
  }

  async run(req) {
    const c = this.ctx.container;
    const t0 = Date.now();
    const cold = !c.running;
    this.busy++;
    try {
      this.starting ??= this.ready(c).finally(() => { this.starting = null; });
      await this.starting;
      const boot = Date.now() - t0;
      const u = new URL(req.url);
      const r = await c.getTcpPort(PORT).fetch(`http://box${u.pathname}${u.search}`, { signal: AbortSignal.timeout(70000) });
      const body = await r.arrayBuffer(); // nhận đủ rồi mới tắt hộp
      const h = new Headers(r.headers);
      h.set('x-boot', JSON.stringify({ cold, boot }));
      return new Response(body, { status: r.status, headers: h });
    } finally {
      // Không còn ai dùng → tắt hộp luôn (tiền tính theo thời gian hộp mở)
      if (--this.busy === 0 && !this.env.KEEP) await c.destroy().catch(() => {});
    }
  }

  async ready(c) {
    let last;
    const end = Date.now() + 40000;
    while (Date.now() < end) {
      try {
        if (!c.running) c.start({ enableInternet: true });
        await c.setInactivityTimeout(IDLE_MS); // phòng khi không kịp gọi destroy()
        for (let i = 0; i < 40 && Date.now() < end; i++) {
          try {
            const r = await c.getTcpPort(PORT).fetch('http://box/health', { signal: AbortSignal.timeout(1500) });
            await r.body?.cancel();
            if (r.ok) return;
            last = new Error('health ' + r.status);
          } catch (e) { last = e; if (!c.running) break; }
          await new Promise((r) => setTimeout(r, 250));
        }
      } catch (e) { last = e; }
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error('hộp Chrome không khởi động được: ' + (last && last.message));
  }
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/v') return new Response(env.LABV || '');
    // 'http://box/…' chỉ tới được qua service binding của bot; từ internet thì phải có khoá thử nghiệm
    if (u.hostname !== 'box' && !(env.LABKEY && u.searchParams.get('k') === env.LABKEY)) return new Response('locked', { status: 403 });
    u.searchParams.delete('k');
    try {
      return await env.CHROME.getByName('main').fetch(new Request(`http://box${u.pathname}${u.search}`));
    } catch (e) {
      return new Response(JSON.stringify({ error: String((e && e.message) || e) }), { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' } });
    }
  },
};

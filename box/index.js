// Worker bọc quanh "hộp Chrome" (Cloudflare Containers). Chỉ mở hộp khi có yêu cầu, tự tắt sau 1 phút không dùng.
// Không mở ra internet: bot chính gọi qua service binding. (Bản thử nghiệm: có LABKEY thì cho gọi qua link kèm khoá.)
import { DurableObject } from 'cloudflare:workers';

const PORT = 8080;
const IDLE_MS = 60 * 1000;

export class ChromeBox extends DurableObject {
  async fetch(req) {
    const c = this.ctx.container;
    const t0 = Date.now();
    const cold = !c.running;
    this.starting ??= this.ready(c).finally(() => { this.starting = null; });
    await this.starting;
    const boot = Date.now() - t0;
    const u = new URL(req.url);
    const r = await c.getTcpPort(PORT).fetch(`http://box${u.pathname}${u.search}`, { signal: AbortSignal.timeout(100000) });
    const h = new Headers(r.headers);
    h.set('x-boot', JSON.stringify({ cold, boot }));
    return new Response(r.body, { status: r.status, headers: h });
  }

  async ready(c) {
    if (!c.running) c.start({ enableInternet: true });
    await c.setInactivityTimeout(IDLE_MS);
    let last;
    for (let i = 0; i < 150; i++) {
      try {
        const r = await c.getTcpPort(PORT).fetch('http://box/health', { signal: AbortSignal.timeout(1500) });
        await r.body?.cancel();
        if (r.ok) return;
        last = new Error('health ' + r.status);
      } catch (e) { last = e; }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error('hộp Chrome không khởi động được: ' + (last && last.message));
  }
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/v') return new Response(env.LABV || '');
    if (env.LABKEY ? u.searchParams.get('k') !== env.LABKEY : u.hostname !== 'box') return new Response('locked', { status: 403 });
    u.searchParams.delete('k');
    try {
      return await env.CHROME.getByName('main').fetch(new Request(`http://box${u.pathname}${u.search}`));
    } catch (e) {
      return new Response(JSON.stringify({ error: String((e && e.message) || e) }), { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' } });
    }
  },
};

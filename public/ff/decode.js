// Chạy TRONG trang /ff/ (trình duyệt của bot). Dùng ffmpeg.wasm để lấy 1 khung hình từ 1 đoạn luồng live.
//   window.ffWarm()                → nạp sẵn bộ giải mã
//   window.decodeFrame(b64, opts)  → { ok, jpg (base64), w, h, src:[w,h], log, tLoad, tDec, ms }
(() => {
  let ffP = null;
  const logBuf = [];

  function getFF() {
    if (!ffP) {
      ffP = (async () => {
        const ff = new FFmpegWASM.FFmpeg();
        ff.on('log', ({ message }) => { if (logBuf.length < 400) logBuf.push(String(message)); });
        // Lõi wasm ~32MB được chia nhiều phần (giới hạn 25MB/tệp của Cloudflare) → ghép lại
        const meta = await (await fetch('core.json')).json();
        const parts = await Promise.all(
          Array.from({ length: meta.parts }, (_, i) =>
            fetch(`core-${i}.wasm`).then((r) => {
              if (!r.ok) throw new Error(`core-${i}.wasm http ${r.status}`);
              return r.arrayBuffer();
            })),
        );
        const wasmURL = URL.createObjectURL(new Blob(parts, { type: 'application/wasm' }));
        await ff.load({ coreURL: new URL('ffmpeg-core.js', location.href).href, wasmURL });
        return ff;
      })();
      ffP.catch(() => { ffP = null; });
    }
    return ffP;
  }

  let seq = 0;
  async function run(b64, opts) {
    const t0 = performance.now();
    const bin = atob(b64);
    const data = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
    const ff = await getFF();
    logBuf.length = 0;
    const tLoad = Math.round(performance.now() - t0);
    const n = ++seq;
    const name = `in${n}.${opts.ext || 'flv'}`;
    const outName = `out${n}.png`;
    await ff.writeFile(name, data);
    const M = opts.max || 1280;
    // Lưu ý: bản ffmpeg.wasm 0.12.10 bị lỗi khi dùng -q:v và -update → không dùng; nén JPEG bằng canvas bên dưới
    const args = ['-hide_banner', '-i', name, '-frames:v', '1',
      '-vf', `scale=w='if(gt(iw,ih),min(${M},iw),-2)':h='if(gt(iw,ih),-2,min(${M},ih))'`, '-y', outName];
    let code = -1, err = null;
    try { code = await ff.exec(args, 20000); } catch (e) { err = String(e); }
    let out = null;
    try { out = await ff.readFile(outName); } catch {}
    try { await ff.deleteFile(name); } catch {}
    try { if (out) await ff.deleteFile(outName); } catch {}
    const log = logBuf.filter((l) => /Stream #0|rror|nvalid|nsupported|not found|Could not|unknown codec/.test(l))
      .slice(0, 8).map((l) => l.trim().slice(0, 170));
    const tDec = Math.round(performance.now() - t0);
    if (!out || !out.length) {
      if (err) { try { ff.terminate(); } catch {} ffP = null; } // lõi wasm hỏng → lần sau nạp lại
      return { ok: false, code, err, log, tLoad, tDec };
    }
    // Cắt dải đen/trắng thật sự trơn quanh hình (viền của video dọc/ngang) rồi nén JPEG.
    // Chỉ cắt khi cả hàng/cột gần như thuần đen hoặc thuần trắng → cảnh tối có chữ/hình ở mép không bị cắt mất.
    const bmp = await createImageBitmap(new Blob([out], { type: 'image/png' }));
    const W = bmp.width, H = bmp.height;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, 0, 0);
    const d = g.getImageData(0, 0, W, H).data;
    const flat = (len, at) => {
      const v = [];
      for (let i = 0; i < len; i += 3) { const p = at(i) * 4; v.push((d[p] + d[p + 1] + d[p + 2]) / 3); }
      const s = [...v].sort((a, b) => a - b), med = s[s.length >> 1];
      if (med > 24 && med < 232) return false;
      return v.filter((x) => Math.abs(x - med) >= 12).length <= Math.max(1, v.length * 0.005);
    };
    const row = (y) => flat(W, (x) => y * W + x);
    const col = (x) => flat(H, (y) => y * W + x);
    let t = 0, b = H - 1, l = 0, r = W - 1;
    while (t < b && row(t)) t++;
    while (b > t && row(b)) b--;
    while (l < r && col(l)) l++;
    while (r > l && col(r)) r--;
    if (b - t < H * 0.25 || r - l < W * 0.25) { t = 0; b = H - 1; l = 0; r = W - 1; } // hình gần như một màu → giữ nguyên
    const o = document.createElement('canvas');
    o.width = r - l + 1; o.height = b - t + 1;
    o.getContext('2d').drawImage(c, l, t, o.width, o.height, 0, 0, o.width, o.height);
    const jpg = o.toDataURL('image/jpeg', 0.9).split(',')[1];
    return { ok: true, code, jpg, w: o.width, h: o.height, src: [W, H], log, tLoad, tDec, ms: Math.round(performance.now() - t0) };
  }

  // ffmpeg.wasm không chạy song song được → xếp hàng từng lượt
  let chain = Promise.resolve();
  window.ffWarm = () => getFF().then(() => true);
  window.decodeFrame = (b64, opts) => {
    const p = chain.then(() => run(b64, opts || {}));
    chain = p.catch(() => {});
    return p;
  };
})();

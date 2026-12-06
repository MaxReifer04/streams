// Module worker. Receives a PNG ArrayBuffer, returns unwrapped MPEG-TS.
const SIG = [0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a];

async function inflate(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

async function unwrap(buf) {
  for (let i = 0; i < 8; i++) if (buf[i] !== SIG[i]) throw new Error("bad png");
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 8, w = 0, h = 0, bd = 8, ct = 2;
  const parts = [];
  while (pos + 8 <= buf.length) {
    const len = v.getUint32(pos);
    const type = new TextDecoder().decode(buf.subarray(pos + 4, pos + 8));
    const start = pos + 8;
    if (start + len > buf.length) break;
    if (type === "IHDR") { w = v.getUint32(start); h = v.getUint32(start + 4); bd = buf[start + 8]; ct = buf[start + 9]; }
    else if (type === "IDAT") parts.push(buf.subarray(start, start + len));
    else if (type === "IEND") break;
    pos = start + len + 4;
  }
  if (!w || !h) throw new Error("no IHDR");

  let total = 0;
  for (const p of parts) total += p.length;
  const joined = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { joined.set(p, o); o += p.length; }

  const raw = await inflate(joined);
  const ch = ({0:1,2:3,3:1,4:2,6:4})[ct] ?? 3;
  const bpp = Math.max(1, (ch * bd) >> 3), stride = (w * ch * bd) >> 3;
  const out = new Uint8Array(h * stride);

  for (let y = 0; y < h; y++) {
    const base = y * (stride + 1), ft = raw[base], dst = y * stride;
    const prev = y > 0 ? dst - stride : -1;
    for (let i = 0; i < stride; i++) out[dst + i] = raw[base + 1 + i];
    switch (ft) {
      case 0: break;
      case 1: for (let i = bpp; i < stride; i++) out[dst + i] = (out[dst + i] + out[dst + i - bpp]) & 255; break;
      case 2: if (prev >= 0) for (let i = 0; i < stride; i++) out[dst + i] = (out[dst + i] + out[prev + i]) & 255; break;
      case 3: for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? out[dst + i - bpp] : 0, b = prev >= 0 ? out[prev + i] : 0;
        out[dst + i] = (out[dst + i] + ((a + b) >> 1)) & 255;
      } break;
      case 4: for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? out[dst + i - bpp] : 0, b = prev >= 0 ? out[prev + i] : 0;
        const c = (prev >= 0 && i >= bpp) ? out[prev + i - bpp] : 0;
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        out[dst + i] = (out[dst + i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      } break;
      default: throw new Error("bad filter " + ft);
    }
  }

  let start = 0;
  if (out[0] === 0x4b && out[1] === 0x57 && out[2] === 0x50 && out[3] === 0x31) start = 8;
  if (out[start] !== 0x47) {
    for (let i = 0; i < Math.min(2048, out.length - 564); i++) {
      if (out[i] === 0x47 && out[i + 188] === 0x47 && out[i + 376] === 0x47) { start = i; break; }
    }
  }
  if (out[start] === 0x47) {
    let end = start;
    while (end + 188 <= out.length && out[end] === 0x47) end += 188;
    if (end === start) throw new Error("no TS packets");
    return out.subarray(start, end);
  }
  throw new Error("unknown payload");
}

self.onmessage = async e => {
  const { id, buf } = e.data;
  try {
    const data = await unwrap(new Uint8Array(buf));
    self.postMessage({ id, ok: true, data }, [data.buffer]);
  } catch (err) {
    self.postMessage({ id, ok: false, err: String(err.message || err) });
  }
};

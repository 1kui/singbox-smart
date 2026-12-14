// 极简 zip 打包器（本机没有 zip 命令；node + zlib 足够）
import { deflateRawSync } from "node:zlib";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, base, out);
    else out.push({ path: relative(base, p).split(sep).join("/"), abs: p, size: st.size, mtime: st.mtime });
  }
  return out;
}

export function makeZip(srcDir, outFile, opts = {}) {
  const skip = opts.skip || (() => false);
  const files = walk(srcDir).filter((f) => !skip(f.path));
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const f of files) {
    const data = readFileSync(f.abs);
    const crc = crc32(data);
    const deflated = deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;

    const nameBuf = Buffer.from(f.path, "utf8");
    // 可执行位：.sh 与 bin/ 下文件 0755，其它 0644（否则装完 sbctl 不是可执行文件）
    const isExec = /\.sh$/.test(f.path) || /^bin\//.test(f.path);
    const mode = isExec ? 0o100755 : 0o100644;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE((3 << 8) | 20, 4);    // version made by: Unix
    lh.writeUInt16LE(0x0800, 6);          // UTF-8 flag
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);              // time
    lh.writeUInt16LE(0x21, 12);           // date (1980-01-01)
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, body);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE((3 << 8) | 20, 4);    // version made by: Unix
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(((mode << 16) >>> 0), 38);   // external attr：Unix mode（>>>0 防 32 位溢出）
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);

    offset += 30 + nameBuf.length + body.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  writeFileSync(outFile, Buffer.concat([...locals, centralBuf, eocd]));
  return { count: files.length, size: statSync(outFile).size };
}

// 读回校验：确认 zip 能被解析且每个 entry 大小一致
export function verifyZip(zipFile) {
  const buf = readFileSync(zipFile);
  const eocdPos = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocdPos < 0) throw new Error("找不到 EOCD，zip 结构损坏");
  const total = buf.readUInt16LE(eocdPos + 10);
  const cdOff = buf.readUInt32LE(eocdPos + 16);
  let p = cdOff;
  const entries = [];
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`第 ${i} 个中央目录项损坏`);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const name = buf.slice(p + 46, p + 46 + nlen).toString("utf8");
    const usize = buf.readUInt32LE(p + 24);
    const mode = (buf.readUInt32LE(p + 38) >> 16) & 0o777;   // Unix 权限位
    entries.push({ name, usize, mode });
    p += 46 + nlen + elen + clen;
  }
  return entries;
}

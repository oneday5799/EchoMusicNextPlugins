// 纯 TS MD5（RFC 1321）。插件沙箱没有 crypto.subtle / node:crypto，
// 而酷狗 sharesong.php 的签名与 md5 参数都依赖它，故自带一份最小实现。

/** 32 位左旋。 */
function rol(value: number, shift: number): number {
  return (value << shift) | (value >>> (32 - shift));
}

/** 小端 32 位累加（保持无符号语义）。 */
function add32(a: number, b: number): number {
  return (a + b) >>> 0;
}

/** 字符串 → UTF-8 字节。 */
function utf8Bytes(input: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    // 处理代理对（emoji 等）
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000)
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
  }
  return bytes;
}

/** 每轮左移位数。 */
const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14,
  20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6,
  10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

/** 正弦常量表 K[i] = floor(2^32 * abs(sin(i+1)))。 */
const MD5_K = (() => {
  const table: number[] = [];
  for (let i = 0; i < 64; i += 1)
    table.push(Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0);
  return table;
})();

/** UTF-8 字符串的 MD5 十六进制小写摘要。 */
export function md5Hex(input: string): string {
  const bytes = utf8Bytes(input);
  const bitLength = bytes.length * 8;

  // padding: 0x80，然后补零到 56 (mod 64)，末尾 8 字节小端位长
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const hi = Math.floor(bitLength / 4294967296) >>> 0;
  const lo = bitLength >>> 0;
  bytes.push(lo & 0xff, (lo >>> 8) & 0xff, (lo >>> 16) & 0xff, (lo >>> 24) & 0xff);
  bytes.push(hi & 0xff, (hi >>> 8) & 0xff, (hi >>> 16) & 0xff, (hi >>> 24) & 0xff);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let chunk = 0; chunk < bytes.length; chunk += 64) {
    const m: number[] = [];
    for (let j = 0; j < 16; j += 1) {
      const o = chunk + j * 4;
      m.push((bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0);
    }

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i += 1) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const tmp = d;
      d = c;
      c = b;
      const sum = add32(add32(add32(a, f), add32(MD5_K[i], m[g])), 0);
      b = add32(b, rol(sum, MD5_SHIFTS[i]));
      a = tmp;
    }

    a0 = add32(a0, a);
    b0 = add32(b0, b);
    c0 = add32(c0, c);
    d0 = add32(d0, d);
  }

  const words = [a0, b0, c0, d0];
  let hex = '';
  for (const word of words) {
    for (let i = 0; i < 4; i += 1) {
      const byte = (word >>> (i * 8)) & 0xff;
      hex += (byte < 16 ? '0' : '') + byte.toString(16);
    }
  }
  return hex;
}

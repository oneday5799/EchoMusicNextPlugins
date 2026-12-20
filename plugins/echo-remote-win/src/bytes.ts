/**
 * 字节工具。宿主 JS 引擎没有 TextEncoder / atob，UTF-8、base64 与 PNG 编码都要自己实现；
 * 产物统一转成 ArrayBuffer，宿主 webServer 只把 ArrayBuffer 当二进制正文下发。
 */

export function utf8Encode(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    // 代理对拼成一个码点
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000)
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 63),
        0x80 | ((code >> 6) & 63),
        0x80 | (code & 63),
      );
  }
  return Uint8Array.from(out);
}

export function utf8Decode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const first = bytes[i];
    let code: number;
    if (first < 0x80) {
      code = first;
      i += 1;
    } else if (first < 0xe0 && i + 1 < bytes.length) {
      code = ((first & 31) << 6) | (bytes[i + 1] & 63);
      i += 2;
    } else if (first < 0xf0 && i + 2 < bytes.length) {
      code = ((first & 15) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63);
      i += 3;
    } else if (i + 3 < bytes.length) {
      code =
        ((first & 7) << 18) |
        ((bytes[i + 1] & 63) << 12) |
        ((bytes[i + 2] & 63) << 6) |
        (bytes[i + 3] & 63);
      i += 4;
    } else {
      code = 0xfffd;
      i += 1;
    }
    if (code > 0xffff) {
      code -= 0x10000;
      out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 0x3ff));
    } else out += String.fromCharCode(code);
  }
  return out;
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** 解码标准 base64（容忍空白）；字母表或填充不合法时返回 null。 */
export function base64Decode(text: string): Uint8Array | null {
  const clean = text.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) return null;
  const out = new Uint8Array((clean.length / 4) * 3);
  let offset = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const chunk = clean.slice(i, i + 4);
    let buffer = 0;
    for (let k = 0; k < 4; k += 1) {
      const value = chunk[k] === '=' ? 0 : BASE64_ALPHABET.indexOf(chunk[k]);
      buffer = (buffer << 6) | value;
    }
    const keep = chunk.includes('=') ? (chunk[2] === '=' ? 1 : 2) : 3;
    for (let k = 0; k < keep; k += 1) {
      out[offset] = (buffer >>> (16 - 8 * k)) & 0xff;
      offset += 1;
    }
  }
  return offset === out.length ? out : out.slice(0, offset);
}

/** 复制成独立的 ArrayBuffer：后续复用同一份数据时不会受底层缓冲区偏移影响。 */
export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

export interface EncodedBytes {
  bytes: Uint8Array;
  contentType: string;
}

/** 解析 data: URL；不是 data: URL 或内容损坏时返回 null。 */
export function decodeDataUrl(url: string): EncodedBytes | null {
  if (!url.startsWith('data:')) return null;
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  const meta = url.slice(5, comma);
  const mime = (meta.split(';')[0] || 'image/svg+xml').toLowerCase();
  const payload = url.slice(comma + 1);
  if (/;base64$/i.test(meta)) {
    const bytes = base64Decode(payload);
    return bytes ? { bytes, contentType: mime } : null;
  }
  try {
    return { bytes: utf8Encode(decodeURIComponent(payload)), contentType: mime };
  } catch {
    return null;
  }
}

// ---------- PNG ----------

const CRC_TABLE = (() => {
  const table = new Array<number>(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** 顺序写入器：先算好总长度再一次性落盘，避免逐字节拼接。 */
class ByteWriter {
  readonly view: Uint8Array;

  offset = 0;

  constructor(length: number) {
    this.view = new Uint8Array(length);
  }

  byte(value: number): void {
    this.view[this.offset] = value & 0xff;
    this.offset += 1;
  }

  uint32(value: number): void {
    this.byte(value >>> 24);
    this.byte(value >>> 16);
    this.byte(value >>> 8);
    this.byte(value);
  }

  write(bytes: ArrayLike<number>, start = 0, end = bytes.length): void {
    for (let i = start; i < end; i += 1) {
      this.view[this.offset] = bytes[i] & 0xff;
      this.offset += 1;
    }
  }

  /** 把 view 的 [start, end) 拷到当前写位置（同类型数组直接整段复制）。 */
  writeBytes(bytes: Uint8Array, start = 0, end = bytes.length): void {
    this.view.set(bytes.subarray(start, end), this.offset);
    this.offset += end - start;
  }
}

/** 截止到 offset 的内容算 CRC，再追加到同一位置。 */
function appendCrc(writer: ByteWriter, from: number): void {
  const crc = crc32(writer.view.subarray(from, writer.offset));
  writer.uint32(crc);
}

function pngChunk(writer: ByteWriter, type: string, body: ArrayLike<number>): void {
  writer.uint32(body.length);
  const start = writer.offset;
  for (let i = 0; i < 4; i += 1) writer.byte(type.charCodeAt(i));
  writer.write(body);
  appendCrc(writer, start);
}

const STORED_BLOCK_LIMIT = 65535;

/**
 * 把 RGBA 像素编码成 PNG。宿主采样上限 256×256，IDAT 用 deflate 的「存储块」直接装原始字节，
 * 不做压缩也没有第三方依赖：256×256 约 262 KB。
 */
export function encodePng(width: number, height: number, rgba: ReadonlyArray<number>): Uint8Array {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    rgba.length < width * height * 4
  )
    throw new Error('Invalid RGBA buffer');
  // 每行行首一个过滤方式字节（0 = None）
  const stride = width * 4 + 1;
  const raw = new Uint8Array(stride * height);
  for (let row = 0; row < height; row += 1) {
    for (let x = 0; x < width * 4; x += 1)
      raw[row * stride + 1 + x] = rgba[row * width * 4 + x] & 0xff;
  }
  const blocks = Math.ceil(raw.length / STORED_BLOCK_LIMIT);
  const zlibLength = 2 + raw.length + blocks * 5 + 4;
  const zlib = new ByteWriter(zlibLength);
  zlib.byte(0x78);
  zlib.byte(0x01);
  for (let block = 0; block < blocks; block += 1) {
    const start = block * STORED_BLOCK_LIMIT;
    const length = Math.min(STORED_BLOCK_LIMIT, raw.length - start);
    zlib.byte(block === blocks - 1 ? 1 : 0);
    zlib.byte(length & 0xff);
    zlib.byte(length >>> 8);
    const inverse = ~length & 0xffff;
    zlib.byte(inverse & 0xff);
    zlib.byte(inverse >>> 8);
    zlib.writeBytes(raw, start, start + length);
  }
  zlib.uint32(adler32(raw));

  const ihdr = new Uint8Array(13);
  const header = new DataView(ihdr.buffer);
  header.setUint32(0, width);
  header.setUint32(4, height);
  // 位深 8、颜色类型 6（RGBA）、默认压缩/过滤、不隔行
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = new ByteWriter(8 + (12 + ihdr.length) + (12 + zlibLength) + 12);
  png.write([137, 80, 78, 71, 13, 10, 26, 10]);
  pngChunk(png, 'IHDR', ihdr);
  pngChunk(png, 'IDAT', zlib.view);
  pngChunk(png, 'IEND', []);
  return png.view;
}

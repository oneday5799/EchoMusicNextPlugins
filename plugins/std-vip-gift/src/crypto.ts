// 酷狗标准版协议所需的纯 JS 密码学原语。
// Qt QML 引擎只有 ES2016 基线（无 BigInt / WebCrypto / Node crypto），因此：
//   - MD5 为纯 JS 实现（签名、ticket、AES 密钥派生都要用）
//   - RSA 为 16 位肢大数模幂（register_dev 的 pk 字段：PKCS#1 v1.5 加密）
//   - AES-128-CBC 为纯 JS 实现（register_dev 的请求体加解密）
// 所有实现与 KugouHelper / EchoMusicNext 宿主逐位对齐，测试用 Node crypto 交叉验证。

// ==================== MD5 ====================

const MD5_SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];

const MD5_SINES: number[] = (() => {
  const sines: number[] = [];
  for (let i = 0; i < 64; i += 1) {
    sines.push(Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000));
  }
  return sines;
})();

export function utf8Bytes(text: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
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

function rotateLeft(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

function byteHex(value: number): string {
  const hex = value.toString(16);
  return value < 16 ? '0' + hex : hex;
}

function toLittleEndianHex(word: number): string {
  let hex = '';
  for (let i = 0; i < 4; i += 1) hex += byteHex((word >>> (i * 8)) & 0xff);
  return hex;
}

export function md5Hex(text: string): string {
  const message = utf8Bytes(text);
  const bitLength = message.length * 8;
  message.push(0x80);
  while (message.length % 64 !== 56) message.push(0);
  // 64 位小端长度；本场景消息远小于 2^32 字节，高 32 位恒为 0
  message.push(
    bitLength & 0xff,
    (bitLength >>> 8) & 0xff,
    (bitLength >>> 16) & 0xff,
    (bitLength >>> 24) & 0xff,
  );
  message.push(0, 0, 0, 0);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const words: number[] = new Array(16).fill(0);
  for (let chunk = 0; chunk < message.length; chunk += 64) {
    for (let i = 0; i < 16; i += 1) {
      const base = chunk + i * 4;
      words[i] =
        (message[base] |
          (message[base + 1] << 8) |
          (message[base + 2] << 16) |
          (message[base + 3] << 24)) >>>
        0;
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
      const sum = (a + f + MD5_SINES[i] + words[g]) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotateLeft(sum, MD5_SHIFTS[Math.floor(i / 16) * 4 + (i % 4)])) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }
  return [a0, b0, c0, d0].map(toLittleEndianHex).join('');
}

/** 设备 mid：md5(guid) 的十六进制大整数十进制串（与 calculateMid 同口径） */
export function midFromGuid(guid: string): string {
  return hexToDecimal(md5Hex(guid));
}

/** 设备 mid 兜底：按 token 推导（脱离 server 运行时的口径） */
export function midFromToken(token: string): string {
  return hexToDecimal(md5Hex('kg-mid:' + (token || '')));
}

/** 十六进制串转十进制串（无 BigInt：逐位乘 16 累加） */
export function hexToDecimal(hex: string): string {
  let digits: number[] = [0];
  for (let i = 0; i < hex.length; i += 1) {
    let carry = parseInt(hex.charAt(i), 16);
    if (!Number.isFinite(carry)) continue;
    for (let j = 0; j < digits.length; j += 1) {
      const value = digits[j] * 16 + carry;
      digits[j] = value % 10;
      carry = Math.floor(value / 10);
    }
    while (carry > 0) {
      digits.push(carry % 10);
      carry = Math.floor(carry / 10);
    }
  }
  let out = '';
  for (let i = digits.length - 1; i >= 0; i -= 1) out += String(digits[i]);
  return out.replace(/^0+(?=\d)/, '');
}

// ==================== 大数（16 位肢，小端） ====================

function hexToLimbs(hex: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
  const limbs: number[] = [];
  for (let i = bytes.length - 2; i >= 0; i -= 2) limbs.push((bytes[i] << 8) | bytes[i + 1]);
  while (limbs.length > 0 && limbs[limbs.length - 1] === 0) limbs.pop();
  return limbs;
}

function limbsEqualZero(a: number[]): boolean {
  for (let i = 0; i < a.length; i += 1) if (a[i] !== 0) return false;
  return true;
}

function limbsCompare(a: number[], b: number[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = length - 1; i >= 0; i -= 1) {
    const left = a[i] || 0;
    const right = b[i] || 0;
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}

function limbsSubInPlace(a: number[], b: number[]): void {
  let borrow = 0;
  for (let i = 0; i < a.length; i += 1) {
    const diff = a[i] - (b[i] || 0) - borrow;
    if (diff < 0) {
      a[i] = diff + 0x10000;
      borrow = 1;
    } else {
      a[i] = diff;
      borrow = 0;
    }
  }
}

function limbsBitLength(a: number[]): number {
  for (let i = a.length - 1; i >= 0; i -= 1) {
    if (a[i] !== 0) {
      let bits = i * 16;
      let value = a[i];
      while (value > 0) {
        bits += 1;
        value = Math.floor(value / 2);
      }
      return bits;
    }
  }
  return 0;
}

function limbsShiftLeft(a: number[], bits: number): number[] {
  const limbShift = Math.floor(bits / 16);
  const bitShift = bits % 16;
  const out: number[] = new Array(a.length + limbShift + 1).fill(0);
  for (let i = 0; i < a.length; i += 1) {
    const value = a[i] << bitShift;
    out[i + limbShift] |= value & 0xffff;
    out[i + limbShift + 1] |= (value >>> 16) & 0xffff;
  }
  return out;
}

function limbsShiftRightInPlace(a: number[], bits: number): void {
  const limbShift = Math.floor(bits / 16);
  const bitShift = bits % 16;
  if (limbShift > 0) {
    for (let i = 0; i < a.length - limbShift; i += 1) a[i] = a[i + limbShift];
    for (let i = Math.max(0, a.length - limbShift); i < a.length; i += 1) a[i] = 0;
  }
  if (bitShift > 0) {
    for (let i = 0; i < a.length; i += 1) {
      const high = i + 1 < a.length ? a[i + 1] : 0;
      a[i] = ((a[i] >>> bitShift) | (high << (16 - bitShift))) & 0xffff;
    }
  }
  while (a.length > 0 && a[a.length - 1] === 0) a.pop();
}

function limbsMul(a: number[], b: number[]): number[] {
  const out: number[] = new Array(a.length + b.length).fill(0);
  for (let i = 0; i < a.length; i += 1) {
    let carry = 0;
    for (let j = 0; j < b.length; j += 1) {
      // 16 位肢乘积与行累加都在 2^53 精度内
      const sum = out[i + j] + a[i] * b[j] + carry;
      out[i + j] = sum & 0xffff;
      carry = Math.floor(sum / 0x10000);
    }
    let index = i + b.length;
    while (carry > 0 && index < out.length) {
      const sum = out[index] + carry;
      out[index] = sum & 0xffff;
      carry = Math.floor(sum / 0x10000);
      index += 1;
    }
  }
  while (out.length > 0 && out[out.length - 1] === 0) out.pop();
  return out;
}

function limbsMod(a: number[], n: number[]): number[] {
  if (limbsEqualZero(n)) return [];
  const work = a.slice();
  const shift = limbsBitLength(work) - limbsBitLength(n);
  if (shift < 0) return work;
  const shifted = limbsShiftLeft(n, shift);
  for (let s = shift; s >= 0; s -= 1) {
    if (limbsCompare(work, shifted) >= 0) limbsSubInPlace(work, shifted);
    limbsShiftRightInPlace(shifted, 1);
  }
  return work;
}

function limbsMulMod(a: number[], b: number[], n: number[]): number[] {
  return limbsMod(limbsMul(a, b), n);
}

function limbsFromBytes(bytes: number[]): number[] {
  const limbs: number[] = [];
  for (let i = bytes.length - 2; i >= 0; i -= 2) limbs.push((bytes[i] << 8) | bytes[i + 1]);
  if (bytes.length % 2 === 1) limbs.push(bytes[0]);
  while (limbs.length > 0 && limbs[limbs.length - 1] === 0) limbs.pop();
  return limbs;
}

function limbsToBytes(a: number[], length: number): number[] {
  const bytes: number[] = new Array(length).fill(0);
  for (let i = 0; i < a.length && i * 2 < length; i += 1) {
    bytes[length - 2 - i * 2] = (a[i] >>> 8) & 0xff;
    bytes[length - 1 - i * 2] = a[i] & 0xff;
  }
  return bytes;
}

function limbsExpMod(base: number[], exponent: number, n: number[]): number[] {
  if (limbsEqualZero(n)) return [];
  const bits: number[] = [];
  for (let value = exponent; value > 0; value = Math.floor(value / 2)) bits.push(value % 2);
  let result = limbsFromBytes([1]);
  for (let i = bits.length - 1; i >= 0; i -= 1) {
    result = limbsMulMod(result, result, n);
    if (bits[i]) result = limbsMulMod(result, base, n);
  }
  return result;
}

// ==================== RSA（PKCS#1 v1.5，1024 位） ====================

// 标准档 RSA-1024 公钥模数（上游 publicRasKey 的 n，指数 65537）
const STD_MODULUS_HEX =
  'c8006ed03842d2628209bd314984ca5ed6cfe06e30c95f9d4704d9c49791d7a935ba950ecb0bc8ebf5f5994f0bac927a7eb151b3c1de343303fa539c83136eccfd7d7e511e2dbce18eaa9f784c9b50d443e75865979e0a5e216e46c684066a8d6b998580bbaa22d73f5790286bb14742e83244e44db6d707ffe162c5c7002d45';
const STD_MODULUS: number[] = hexToLimbs(STD_MODULUS_HEX);
const RSA_BLOCK_BYTES = 128;
const RSA_EXPONENT = 65537;

// PKCS#1 v1.5 加密填充需要随机非零字节：ES2016 无 WebCrypto，用 Math.random 生成
function randomNonZeroBytes(length: number): number[] {
  const out: number[] = [];
  while (out.length < length) {
    const value = Math.floor(Math.random() * 256);
    if (value !== 0) out.push(value);
  }
  return out;
}

/**
 * RSA PKCS#1 v1.5 加密（register_dev 的 pk 参数）。
 * 明文长度须 ≤ 128 - 11 = 117 字节。
 * @returns 小写十六进制密文（256 字符）
 */
export function rsaPkcs1EncryptHex(plain: number[]): string {
  const paddingLength = RSA_BLOCK_BYTES - plain.length - 3;
  if (paddingLength < 8) throw new Error('RSA 明文过长');
  const block: number[] = [0x00, 0x02];
  for (const byte of randomNonZeroBytes(paddingLength)) block.push(byte);
  block.push(0x00);
  for (const byte of plain) block.push(byte);
  const result = limbsExpMod(limbsFromBytes(block), RSA_EXPONENT, STD_MODULUS);
  const bytes = limbsToBytes(result, RSA_BLOCK_BYTES);
  let hex = '';
  for (const byte of bytes) hex += byteHex(byte);
  return hex;
}

// ==================== AES-128-CBC ====================

// AES S-box 与逆 S-box（register_dev 只用到加密方向，逆盒保留便于测试解密）
const SBOX: number[] = new Array(256);
const INV_SBOX: number[] = new Array(256);

(() => {
  // 用 GF(2^8) 乘法逆元 + 仿射变换生成 S-box，避免硬编码 256 项
  const rotl8 = (value: number, bits: number): number =>
    ((value << bits) | (value >>> (8 - bits))) & 0xff;
  let p = 1;
  let q = 1;
  do {
    p = (p ^ (p << 1) ^ (p & 0x80 ? 0x1b : 0)) & 0xff;
    q ^= q << 1;
    q ^= q << 2;
    q ^= q << 4;
    q &= 0xff;
    if (q & 0x80) q ^= 0x09;
    const xformed = q ^ rotl8(q, 1) ^ rotl8(q, 2) ^ rotl8(q, 3) ^ rotl8(q, 4);
    SBOX[p] = (xformed ^ 0x63) & 0xff;
  } while (p !== 1);
  SBOX[0] = 0x63;
  for (let i = 0; i < 256; i += 1) INV_SBOX[SBOX[i]] = i;
})();

function xtime(value: number): number {
  return ((value << 1) ^ (value & 0x80 ? 0x1b : 0)) & 0xff;
}

function mulBytes(a: number, b: number): number {
  let result = 0;
  let left = a;
  let right = b;
  for (let i = 0; i < 8; i += 1) {
    if (right & 1) result ^= left;
    left = xtime(left);
    right >>= 1;
  }
  return result & 0xff;
}

function expandKey(key: number[]): number[][] {
  // AES-128：4 个初始轮密钥字，扩到 44 个
  const words: number[][] = [];
  for (let i = 0; i < 4; i += 1)
    words.push([key[i * 4], key[i * 4 + 1], key[i * 4 + 2], key[i * 4 + 3]]);
  let rcon = 1;
  for (let i = 4; i < 44; i += 1) {
    let temp = words[i - 1].slice();
    if (i % 4 === 0) {
      temp = [temp[1], temp[2], temp[3], temp[0]];
      for (let j = 0; j < 4; j += 1) temp[j] = SBOX[temp[j]];
      temp[0] ^= rcon;
      rcon = xtime(rcon);
    }
    words.push([0, 1, 2, 3].map((j) => words[i - 4][j] ^ temp[j]));
  }
  const roundKeys: number[][] = [];
  for (let round = 0; round < 11; round += 1) {
    const roundKey: number[] = [];
    for (let i = 0; i < 4; i += 1)
      for (let j = 0; j < 4; j += 1) roundKey.push(words[round * 4 + i][j]);
    roundKeys.push(roundKey);
  }
  return roundKeys;
}

function addRoundKey(state: number[], roundKey: number[]): void {
  for (let i = 0; i < 16; i += 1) state[i] ^= roundKey[i];
}

// 状态按列优先：state[col * 4 + row]
function subBytes(state: number[]): void {
  for (let i = 0; i < 16; i += 1) state[i] = SBOX[state[i]];
}

function invSubBytes(state: number[]): void {
  for (let i = 0; i < 16; i += 1) state[i] = INV_SBOX[state[i]];
}

function shiftRows(state: number[]): void {
  const copy = state.slice();
  for (let row = 1; row < 4; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      state[col * 4 + row] = copy[((col + row) % 4) * 4 + row];
    }
  }
}

function invShiftRows(state: number[]): void {
  const copy = state.slice();
  for (let row = 1; row < 4; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      state[col * 4 + row] = copy[((col - row + 4) % 4) * 4 + row];
    }
  }
}

function mixColumns(state: number[]): void {
  for (let col = 0; col < 4; col += 1) {
    const a = state.slice(col * 4, col * 4 + 4);
    state[col * 4] = mulBytes(a[0], 2) ^ mulBytes(a[1], 3) ^ a[2] ^ a[3];
    state[col * 4 + 1] = a[0] ^ mulBytes(a[1], 2) ^ mulBytes(a[2], 3) ^ a[3];
    state[col * 4 + 2] = a[0] ^ a[1] ^ mulBytes(a[2], 2) ^ mulBytes(a[3], 3);
    state[col * 4 + 3] = mulBytes(a[0], 3) ^ a[1] ^ a[2] ^ mulBytes(a[3], 2);
  }
}

function invMixColumns(state: number[]): void {
  for (let col = 0; col < 4; col += 1) {
    const a = state.slice(col * 4, col * 4 + 4);
    state[col * 4] =
      mulBytes(a[0], 14) ^ mulBytes(a[1], 11) ^ mulBytes(a[2], 13) ^ mulBytes(a[3], 9);
    state[col * 4 + 1] =
      mulBytes(a[0], 9) ^ mulBytes(a[1], 14) ^ mulBytes(a[2], 11) ^ mulBytes(a[3], 13);
    state[col * 4 + 2] =
      mulBytes(a[0], 13) ^ mulBytes(a[1], 9) ^ mulBytes(a[2], 14) ^ mulBytes(a[3], 11);
    state[col * 4 + 3] =
      mulBytes(a[0], 11) ^ mulBytes(a[1], 13) ^ mulBytes(a[2], 9) ^ mulBytes(a[3], 14);
  }
}

function encryptBlock(block: number[], roundKeys: number[][]): number[] {
  const state = block.slice();
  addRoundKey(state, roundKeys[0]);
  for (let round = 1; round < 10; round += 1) {
    subBytes(state);
    shiftRows(state);
    mixColumns(state);
    addRoundKey(state, roundKeys[round]);
  }
  subBytes(state);
  shiftRows(state);
  addRoundKey(state, roundKeys[10]);
  return state;
}

function decryptBlock(block: number[], roundKeys: number[][]): number[] {
  const state = block.slice();
  addRoundKey(state, roundKeys[10]);
  for (let round = 9; round >= 1; round -= 1) {
    invShiftRows(state);
    invSubBytes(state);
    addRoundKey(state, roundKeys[round]);
    invMixColumns(state);
  }
  invShiftRows(state);
  invSubBytes(state);
  addRoundKey(state, roundKeys[0]);
  return state;
}

function pkcs7Pad(bytes: number[], blockSize: number): number[] {
  const pad = blockSize - (bytes.length % blockSize);
  const out = bytes.slice();
  for (let i = 0; i < pad; i += 1) out.push(pad);
  return out;
}

function pkcs7Unpad(bytes: number[]): number[] {
  if (bytes.length === 0) return bytes;
  const pad = bytes[bytes.length - 1];
  if (pad < 1 || pad > 16 || pad > bytes.length) throw new Error('AES 填充无效');
  for (let i = bytes.length - pad; i < bytes.length; i += 1) {
    if (bytes[i] !== pad) throw new Error('AES 填充无效');
  }
  return bytes.slice(0, bytes.length - pad);
}

function xorBlocks(a: number[], b: number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < 16; i += 1) out.push(a[i] ^ b[i]);
  return out;
}

/** AES-128-CBC 加密（PKCS#7），key/iv 均为 16 字节 */
export function aesCbcEncrypt(key: number[], iv: number[], plain: number[]): number[] {
  const roundKeys = expandKey(key);
  const padded = pkcs7Pad(plain, 16);
  const out: number[] = [];
  let previous = iv.slice();
  for (let offset = 0; offset < padded.length; offset += 16) {
    const block = xorBlocks(padded.slice(offset, offset + 16), previous);
    const encrypted = encryptBlock(block, roundKeys);
    for (const byte of encrypted) out.push(byte);
    previous = encrypted;
  }
  return out;
}

/** AES-128-CBC 解密（PKCS#7），失败抛错 */
export function aesCbcDecrypt(key: number[], iv: number[], cipher: number[]): number[] {
  if (cipher.length === 0 || cipher.length % 16 !== 0) throw new Error('AES 密文长度无效');
  const roundKeys = expandKey(key);
  const out: number[] = [];
  let previous = iv.slice();
  for (let offset = 0; offset < cipher.length; offset += 16) {
    const block = cipher.slice(offset, offset + 16);
    const decrypted = decryptBlock(block, roundKeys);
    for (const byte of xorBlocks(decrypted, previous)) out.push(byte);
    previous = block;
  }
  return pkcs7Unpad(out);
}

// ==================== base64 ====================

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function base64Encode(bytes: number[]): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += BASE64_ALPHABET.charAt(b0 >> 2);
    out += BASE64_ALPHABET.charAt(((b0 & 0x03) << 4) | (b1 >> 4));
    out += i + 1 < bytes.length ? BASE64_ALPHABET.charAt(((b1 & 0x0f) << 2) | (b2 >> 6)) : '=';
    out += i + 2 < bytes.length ? BASE64_ALPHABET.charAt(b2 & 0x3f) : '=';
  }
  return out;
}

export function base64Decode(text: string): number[] {
  // 先剥掉 data URL 前缀：前缀里的字母本身也是合法 base64 字符，不能只靠字符集过滤
  let source = text;
  const comma = source.indexOf(',');
  if (source.indexOf('data:') === 0 && comma >= 0) source = source.slice(comma + 1);
  const clean = source.replace(/[^A-Za-z0-9+/]/g, '');
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const chunk = [
      BASE64_ALPHABET.indexOf(clean.charAt(i)),
      BASE64_ALPHABET.indexOf(clean.charAt(i + 1)),
      i + 2 < clean.length ? BASE64_ALPHABET.indexOf(clean.charAt(i + 2)) : -1,
      i + 3 < clean.length ? BASE64_ALPHABET.indexOf(clean.charAt(i + 3)) : -1,
    ];
    out.push((chunk[0] << 2) | (chunk[1] >> 4));
    if (chunk[2] >= 0) out.push(((chunk[1] & 0x0f) << 4) | (chunk[2] >> 2));
    if (chunk[3] >= 0) out.push(((chunk[2] & 0x03) << 6) | chunk[3]);
  }
  return out;
}

/** 十六进制串转字节数组 */
export function hexToBytes(hex: string): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
  return out;
}

/** 字节数组转小写十六进制串 */
export function bytesToHex(bytes: number[]): string {
  let hex = '';
  for (const byte of bytes) hex += byteHex(byte);
  return hex;
}

/** 字节数组按 UTF-8 解码（用于解密后的 JSON 文本） */
export function utf8Decode(bytes: number[]): string {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const byte = bytes[i];
    if (byte < 0x80) {
      out += String.fromCharCode(byte);
      i += 1;
    } else if (byte < 0xe0) {
      out += String.fromCharCode(((byte & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if (byte < 0xf0) {
      out += String.fromCharCode(
        ((byte & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f),
      );
      i += 3;
    } else {
      const code =
        ((byte & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f);
      const offset = code - 0x10000;
      out += String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
      i += 4;
    }
  }
  return out;
}

// ==================== 签名 ====================

/** 标准档网关签名盐（listen.usersdkparam.appkey） */
export const SALT_STD = 'OIlwieks28dk2k092lksi2UIkp';
/** 扫码域 / H5 页面读族签名盐 */
export const SALT_WEB = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';

/** 升序 k=v 拼接（不含 body） */
export function sortedParamString(params: Record<string, string | number>): string {
  return Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('');
}

/**
 * 签名：md5(salt + 升序 k=v 拼接 + [POST 原始 JSON 体] + salt)。
 * body 作为拼接串的一部分参与，不参与 k=v 排序。
 */
export function signature(
  params: Record<string, string | number>,
  salt: string,
  body?: string,
): string {
  return md5Hex(salt + sortedParamString(params) + (body || '') + salt);
}

/**
 * register_dev 的请求体加密（playlistAesEncrypt 口径）：
 * seed 为 6 位小写字母数字，key = md5(seed)[0..16]，iv = md5(seed)[16..32]，
 * 明文为固定字段顺序的 JSON。
 */
export function encryptRegistrationBody(
  seed: string,
  json: string,
): { body: number[]; key: number[]; iv: number[] } {
  const hash = md5Hex(seed);
  const key = utf8Bytes(hash.substring(0, 16));
  const iv = utf8Bytes(hash.substring(16, 32));
  return { body: aesCbcEncrypt(key, iv, utf8Bytes(json)), key, iv };
}

/** register_dev 的响应体解密（与请求同 seed 派生的 key/iv） */
export function decryptRegistrationBody(seed: string, body: number[]): string {
  const hash = md5Hex(seed);
  const key = utf8Bytes(hash.substring(0, 16));
  const iv = utf8Bytes(hash.substring(16, 32));
  return utf8Decode(aesCbcDecrypt(key, iv, body));
}

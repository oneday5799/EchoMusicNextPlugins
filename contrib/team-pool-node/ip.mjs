// 客户端 IP 解析与可信代理判定。
// 走宿主 cloudflared 后 socket 对端恒为 loopback，remote_addr 失去区分度，
// 唯一可用的来源标识是 CF 注入的 cf-connecting-ip——而它只有在"对端确实是我方代理"
// 时才可信，否则任何本进程都能伪造。故：可信网段 → 采信头；不可信 → 用 socket 对端。
export function normalizeIp(value) {
  let text = String(value ?? '').trim();
  if (!text) return null;
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const mapped = /^::ffff:([0-9.]+)$/i.exec(text);
  if (mapped) text = mapped[1];
  if (/^[0-9.]+$/.test(text)) return ipv4IsValid(text) ? text : null;
  if (/^[0-9a-f:]+$/i.test(text) && text.includes(':')) {
    const groups = expandIpv6(text);
    // 必须返回规范化形式：'2001:db8::1'、'2001:db8:0::1'、'2001:0DB8:0:0:0:0:0:1' 是同一个地址，
    // 原样返回会被限速当成不同桶键，等于按写法轮换即可绕过每 IP 限速。
    return groups ? groups.map((g) => g.padStart(4, '0').toLowerCase()).join(':') : null;
  }
  return null;
}

function ipv4IsValid(ip) {
  const parts = ip.split('.');
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function ipv4ToInt(ip) {
  const [a, b, c, d] = ip.split('.').map(Number);
  return ((a * 256 + b) * 256 + c) * 256 + d;
}

function expandIpv6(ip) {
  let groups;
  // '::' 至多一次：'1::2::3' 之类必须判非法，否则任意串都能变成合法桶键。
  if (ip.indexOf('::') !== ip.lastIndexOf('::')) return null;
  if (ip.includes('::')) {
    const [headRaw, tailRaw] = ip.split('::');
    const head = headRaw ? headRaw.split(':').filter(Boolean) : [];
    const tail = tailRaw ? tailRaw.split(':').filter(Boolean) : [];
    const missing = 8 - head.length - tail.length;
    if (missing < 0) return null;
    groups = [...head, ...Array(missing).fill('0'), ...tail];
  } else {
    groups = ip.split(':');
  }
  return groups.length === 8 && groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g)) ? groups : null;
}

function ipv6ToBigInt(ip) {
  const groups = expandIpv6(ip);
  if (!groups) return null;
  let value = 0n;
  for (const group of groups) value = (value << 16n) | BigInt(parseInt(group, 16));
  return value;
}

export function parseCidrs(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : String(list ?? '').split(/[,\s]+/)) {
    const entry = String(raw).trim();
    if (!entry) continue;
    const [body, bitsRaw] = entry.split('/');
    const ip = normalizeIp(body);
    if (!ip) throw new TypeError(`非法 CIDR 或 IP: ${entry}`);
    const isV6 = ip.includes(':');
    const max = isV6 ? 128 : 32;
    const bits = bitsRaw === undefined ? max : Number(bitsRaw);
    if (!Number.isInteger(bits) || bits < 0 || bits > max) {
      throw new TypeError(`非法前缀长度: ${entry}`);
    }
    out.push({
      text: entry,
      isV6,
      bits,
      value: isV6 ? ipv6ToBigInt(ip) : BigInt(ipv4ToInt(ip)),
    });
  }
  return out;
}

export function ipMatches(ip, cidrs) {
  const normalized = normalizeIp(ip);
  if (!normalized) return false;
  const isV6 = normalized.includes(':');
  // IPv4 与 IPv6 家族不同，永不匹配（::ffff:1.2.3.4 已被 normalizeIp 折叠成 v4）
  const candidates = cidrs.filter((entry) => entry.isV6 === isV6);
  for (const entry of candidates) {
    const total = entry.isV6 ? 128n : 32n;
    const value = entry.isV6 ? ipv6ToBigInt(normalized) : BigInt(ipv4ToInt(normalized));
    if (value === null) return false;
    const shift = total - BigInt(entry.bits);
    if (entry.bits === 0 || value >> shift === entry.value >> shift) return true;
  }
  return false;
}

export function resolveClientIp({ peerAddress, headers = {}, trusted = [] }) {
  const peer = normalizeIp(peerAddress) || 'unknown';
  if (!trusted.length) return { ip: peer, source: 'socket', trusted: false };
  if (!ipMatches(peer, trusted)) return { ip: peer, source: 'socket', trusted: false };
  // 只认 cf-connecting-ip：Cloudflare 注入且客户端无法伪造。
  // 不回落 x-forwarded-for——那会让任何能连上监听地址的进程自选桶键。
  const candidate = headers['cf-connecting-ip'] || headers['cf-connecting-ipv6'];
  const first = String(candidate ?? '')
    .split(',')[0]
    .trim();
  const ip = normalizeIp(first);
  if (!ip) return { ip: peer, source: 'socket', trusted: true };
  return { ip, source: 'proxy-header', trusted: true };
}

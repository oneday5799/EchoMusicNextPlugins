// echo-remote-win 桥接程序（仅 Windows，x64）。
//
// 把局域网请求转发到插件的回环 webServer：
//
//   echo-remote-bridge-x64.exe --listen 0.0.0.0:1987 --target http://127.0.0.1:54321
//
// 只做转发和上报自己的局域网地址，不含播放逻辑：
//   - Host 必须是本机物理网卡的 IP、localhost 或回环地址（不解析主机名，防 DNS rebinding）；
//     带 Origin 的请求必须与 Host 同源；/__* 路径永不转发。
//   - /__info 只回应本机的诊断请求：TCP 对端是回环、Host 指向本机、Origin 同源三项全过才给；
//     启动后 POST /__bridge-report 把地址报给插件。
//     只报物理网卡的 IPv4：桥接只在 IPv4 上监听，虚拟网卡与 IPv6 的地址手机连不上。
//   - HTTP/1.1 逐段转发（不攒缓冲），WebSocket（101 Switching Protocols）双向透传。
//   - 加固：按行读有 kLineLimit 上限，正文与转发阶段有 kBodyIdleTimeoutMs 空闲时限
//     （按「没有字节前进」计时，慢但一直在动的封面下载不会被误杀），并发连接数有 kMaxConnections
//     上限，升级后的透传不设空闲超时、靠两端 SO_KEEPALIVE 判定失联（阈值须大于 20 秒心跳周期）。
//   - 退出码：2 参数错误，3 端口无法监听，4 插件服务上报无响应（首轮重试也有上限），
//     5 本机没有可用的网卡 IPv4 地址（断网 / 飞行模式，不是参数错误）。
//
// 只用 Windows 自带的 Winsock 与 IP Helper API，不引入任何第三方库。

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <winsock2.h>
#include <ws2tcpip.h>

#include <windows.h>
#include <iphlpapi.h>
#include <mstcpip.h>
#include <netioapi.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <set>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include "bridge.hpp"

#pragma comment(lib, "iphlpapi.lib")
#pragma comment(lib, "ws2_32.lib")

namespace bridge {
namespace {

constexpr std::string_view kPlainText = "text/plain; charset=utf-8";
constexpr std::string_view kJson = "application/json; charset=utf-8";
constexpr std::string_view kScheme = "http://";
constexpr unsigned long long kNoDeadline = ~0ull;

// 连接插件服务、等它的响应头、一次上报的整体超时
constexpr int kDialTimeoutMs = 5'000;
constexpr int kResponseHeadTimeoutMs = 35'000;
constexpr int kReportTimeoutMs = 3'000;
// keep-alive 连接等下一个请求；从第一个字节起读完请求头的时限
constexpr int kIdleTimeoutMs = 75'000;
constexpr int kHeadTimeoutMs = 10'000;
// WebSocket 一端断开后给另一端收尾的时间；拒绝请求后读完手机还在发的正文的时间与上限
constexpr int kUpgradeGraceMs = 500;
constexpr int kDrainMs = 2'000;
constexpr size_t kDrainLimit = size_t{8} << 20;
constexpr size_t kIoBuffer = 64 * 1024;

// ---------- 文本 ----------

bool isDigit(char c) { return c >= '0' && c <= '9'; }

bool isHexDigit(char c) {
  return isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

int hexValue(char c) { return isDigit(c) ? c - '0' : (c >= 'a' ? c - 'a' : c - 'A') + 10; }

char asciiLower(char c) { return c >= 'A' && c <= 'Z' ? static_cast<char>(c + ('a' - 'A')) : c; }

bool iequals(std::string_view a, std::string_view b) {
  if (a.size() != b.size()) return false;
  for (size_t i = 0; i < a.size(); ++i) {
    if (asciiLower(a[i]) != asciiLower(b[i])) return false;
  }
  return true;
}

bool startsWith(std::string_view text, std::string_view prefix) {
  return text.size() >= prefix.size() && text.compare(0, prefix.size(), prefix) == 0;
}

bool istartsWith(std::string_view text, std::string_view prefix) {
  return text.size() >= prefix.size() && iequals(text.substr(0, prefix.size()), prefix);
}

std::string_view trim(std::string_view text) {
  while (!text.empty() && (text.front() == ' ' || text.front() == '\t')) text.remove_prefix(1);
  while (!text.empty() && (text.back() == ' ' || text.back() == '\t')) text.remove_suffix(1);
  return text;
}

// RFC 9110 的 tchar
bool isTokenChar(char c) {
  const unsigned char byte = static_cast<unsigned char>(c);
  return std::isalnum(byte) != 0 || (c != '\0' && std::strchr("!#$%&'()*+-.^_`|~", c) != nullptr);
}

bool isToken(std::string_view text) {
  if (text.empty()) return false;
  for (char c : text) {
    if (!isTokenChar(c)) return false;
  }
  return true;
}

// 头值里允许的字节：可见 ASCII、空格、制表符与 0x80 以上（同 Go 的 httpguts.ValidHeaderFieldValue）
bool isHeaderByte(char c) {
  const unsigned char byte = static_cast<unsigned char>(c);
  return byte == '\t' || (byte >= 0x20 && byte != 0x7f);
}

// Host 头里不允许空格与控制字符（同 Go 的 httpguts.ValidHostHeader）
bool isValidHostHeader(std::string_view host) {
  for (char c : host) {
    const unsigned char byte = static_cast<unsigned char>(c);
    if (byte < 0x21 || byte == 0x7f) return false;
  }
  return true;
}

bool contains(const std::vector<std::string>& list, std::string_view value) {
  for (const std::string& entry : list) {
    if (entry == value) return true;
  }
  return false;
}

// 去掉行尾的 CRLF 或 LF
std::string_view stripLineEnd(std::string_view line) {
  if (!line.empty() && line.back() == '\n') line.remove_suffix(1);
  if (!line.empty() && line.back() == '\r') line.remove_suffix(1);
  return line;
}

std::string percentDecode(std::string_view text) {
  std::string decoded;
  decoded.reserve(text.size());
  for (size_t i = 0; i < text.size(); ++i) {
    if (text[i] == '%' && i + 2 < text.size() && isHexDigit(text[i + 1]) && isHexDigit(text[i + 2])) {
      decoded += static_cast<char>((hexValue(text[i + 1]) << 4) | hexValue(text[i + 2]));
      i += 2;
    } else {
      decoded += text[i];
    }
  }
  return decoded;
}

// ---------- IP ----------

// 点分十进制：四段、不带前导零（Go 1.17 起同样不接受）
bool parseIpv4Text(std::string_view text, uint8_t* out) {
  size_t at = 0;
  for (int i = 0; i < 4; ++i) {
    const size_t start = at;
    int value = 0;
    while (at < text.size() && isDigit(text[at]) && at - start < 3) {
      value = value * 10 + (text[at] - '0');
      ++at;
    }
    if (at == start || value > 255) return false;
    if (at - start > 1 && text[start] == '0') return false;
    out[i] = static_cast<uint8_t>(value);
    if (i < 3) {
      if (at >= text.size() || text[at] != '.') return false;
      ++at;
    }
  }
  return at == text.size();
}

std::string formatIpv4(const uint8_t* bytes) {
  char text[16];
  std::snprintf(text, sizeof(text), "%u.%u.%u.%u", unsigned(bytes[0]), unsigned(bytes[1]), unsigned(bytes[2]),
                unsigned(bytes[3]));
  return text;
}

// RFC 5952：小写、不补零、最长的一段连续 0（至少两组）压成 ::
std::string formatIpv6(const uint8_t* bytes) {
  uint16_t groups[8];
  for (int i = 0; i < 8; ++i) groups[i] = static_cast<uint16_t>((bytes[2 * i] << 8) | bytes[2 * i + 1]);
  int runAt = -1;
  int runLength = 0;
  for (int i = 0; i < 8;) {
    if (groups[i] != 0) {
      ++i;
      continue;
    }
    int end = i;
    while (end < 8 && groups[end] == 0) ++end;
    if (end - i > runLength) {
      runAt = i;
      runLength = end - i;
    }
    i = end;
  }
  if (runLength < 2) runAt = -1;
  std::string text;
  for (int i = 0; i < 8;) {
    if (i == runAt) {
      text += "::";
      i += runLength;
      continue;
    }
    if (!text.empty() && text.back() != ':') text += ':';
    char group[8];
    std::snprintf(group, sizeof(group), "%x", unsigned(groups[i]));
    text += group;
    ++i;
  }
  return text;
}

bool isLoopback(const std::string& ip) { return startsWith(ip, "127.") || ip == "::1"; }

// 同 Go 的 net.SplitHostPort："[v6]:port" 或 "host:port"（host 里不能再有冒号）；失败返回 false。
bool splitHostPort(std::string_view address, std::string_view* host, std::string_view* port) {
  if (!address.empty() && address.front() == '[') {
    const size_t close = address.find(']');
    if (close == std::string_view::npos || close + 2 >= address.size() || address[close + 1] != ':') return false;
    *host = address.substr(1, close - 1);
    *port = address.substr(close + 2);
    return true;
  }
  const size_t colon = address.rfind(':');
  if (colon == std::string_view::npos || address.find(':') != colon) return false;
  *host = address.substr(0, colon);
  *port = address.substr(colon + 1);
  return true;
}

// host:port 的写法，IPv6 字面量加方括号
std::string authorityOf(const std::string& host, uint16_t port) {
  return (host.find(':') == std::string::npos ? host : "[" + host + "]") + ":" + std::to_string(port);
}

bool parseContentLength(std::string_view text, unsigned long long* length) {
  text = trim(text);
  if (text.empty() || text.size() > 18) return false;
  unsigned long long value = 0;
  for (char c : text) {
    if (!isDigit(c)) return false;
    value = value * 10 + static_cast<unsigned long long>(c - '0');
  }
  *length = value;
  return true;
}

// chunked 的尺寸行（可带 ; 扩展）
bool parseChunkSize(std::string_view line, size_t* size) {
  unsigned long long value = 0;
  size_t at = 0;
  while (at < line.size() && isHexDigit(line[at])) {
    value = value * 16 + static_cast<unsigned long long>(hexValue(line[at]));
    if (value > 0xfffffffffull) return false;
    ++at;
  }
  if (at == 0) return false;
  if (at < line.size() && line[at] != ';') return false;
  *size = static_cast<size_t>(value);
  return true;
}

// HTTP/<数字>.<数字>
bool isHttpVersion(std::string_view version) {
  return version.size() == 8 && version.compare(0, 5, "HTTP/") == 0 && isDigit(version[5]) && version[6] == '.' &&
         isDigit(version[7]);
}

// 响应头里的 Date
std::string httpDate() {
  static const char* kDays[] = {"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"};
  static const char* kMonths[] = {"Jan", "Feb", "Mar", "Apr", "May", "Jun",
                                  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};
  SYSTEMTIME now{};
  GetSystemTime(&now);
  char text[40];
  std::snprintf(text, sizeof(text), "%s, %02u %s %04u %02u:%02u:%02u GMT", kDays[now.wDayOfWeek % 7],
                unsigned(now.wDay), kMonths[(now.wMonth - 1) % 12], unsigned(now.wYear), unsigned(now.wHour),
                unsigned(now.wMinute), unsigned(now.wSecond));
  return text;
}

unsigned long long nowMs() { return GetTickCount64(); }

}  // namespace

// ---------- 纯函数：命令行 ----------

bool parsePort(std::string_view text, uint16_t* port) {
  if (text.empty() || text.size() > 5) return false;
  int value = 0;
  for (char c : text) {
    if (!isDigit(c)) return false;
    value = value * 10 + (c - '0');
  }
  if (value < 1 || value > 65535) return false;
  *port = static_cast<uint16_t>(value);
  return true;
}

bool normalizeListen(std::string_view text, std::string* listen) {
  std::string_view host;
  std::string_view port;
  if (splitHostPort(text, &host, &port)) {
    *listen = std::string(text);
    return true;
  }
  uint16_t portNumber = 0;
  if (!parsePort(text, &portNumber)) return false;
  *listen = "0.0.0.0:" + std::to_string(portNumber);
  return true;
}

bool parseTarget(std::string_view text, Target* target) {
  if (!istartsWith(text, kScheme)) return false;
  const std::string_view rest = text.substr(kScheme.size());
  // 必须正好是 <host>:<port>：不能有路径、查询、片段，也不能带用户名
  if (rest.find_first_of("/?#") != std::string_view::npos) return false;
  if (rest.find('@') != std::string_view::npos) return false;
  std::string_view hostText;
  std::string_view portText;
  if (!splitHostPort(rest, &hostText, &portText)) return false;
  uint16_t port = 0;
  if (!parsePort(portText, &port)) return false;
  const std::string host = canonicalIp(hostText);
  // 插件服务只在回环地址上；不把桥接程序配成任意外部地址的代理
  if (host.empty() || !isLoopback(host)) return false;
  target->host = host;
  target->port = port;
  target->url = "http://" + authorityOf(host, port);
  return true;
}

// ---------- 纯函数：地址 ----------

std::string canonicalIp(std::string_view text) {
  if (text.size() >= 2 && text.front() == '[' && text.back() == ']') text = text.substr(1, text.size() - 2);
  if (text.empty() || text.size() > 45) return {};
  uint8_t v4[4];
  if (text.find(':') == std::string_view::npos) {
    return parseIpv4Text(text, v4) ? formatIpv4(v4) : std::string();
  }
  char buffer[64];
  std::memcpy(buffer, text.data(), text.size());
  buffer[text.size()] = '\0';
  IN6_ADDR address{};
  if (InetPtonA(AF_INET6, buffer, &address) != 1) return {};
  const uint8_t* bytes = address.u.Byte;
  // IPv4 映射地址（::ffff:a.b.c.d）写成点分十进制，同 Go 的 IP.String()
  bool zeroPrefix = true;
  for (int i = 0; i < 10; ++i) zeroPrefix = zeroPrefix && bytes[i] == 0;
  if (zeroPrefix && bytes[10] == 0xff && bytes[11] == 0xff) return formatIpv4(bytes + 12);
  return formatIpv6(bytes);
}

Bucket bucketOf(std::string_view ip) {
  uint8_t v4[4];
  // 桥接只在 IPv4 上监听：IPv6 地址手机连不上，同回环等地址一样对手机没有意义
  if (!parseIpv4Text(ip, v4)) return Bucket::excluded;
  const int a = v4[0];
  const int b = v4[1];
  if (a == 127 || (a == 0 && b == 0 && v4[2] == 0 && v4[3] == 0)) return Bucket::excluded;  // 回环、未指定
  if (a == 169 && b == 254) return Bucket::excluded;                                      // 链路本地
  if (a >= 224 && a <= 239) return Bucket::excluded;                                      // 组播
  if (a == 255 && b == 255 && v4[2] == 255 && v4[3] == 255) return Bucket::excluded;       // 广播
  if (a == 10 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168)) return Bucket::private4;
  return Bucket::others4;
}

std::vector<std::string> orderAddresses(const AddressGroups& groups) {
  const std::vector<std::string>* const groups4[] = {&groups.private4, &groups.others4};
  std::set<std::string> collected;
  for (const std::vector<std::string>* group : groups4) collected.insert(group->begin(), group->end());
  std::vector<std::string> ordered;
  std::set<std::string> seen;
  const auto add = [&](const std::string& ip) {
    if (ip.empty() || !seen.insert(ip).second) return;
    ordered.push_back(ip);
  };
  // 默认路由可能走了没被收集的虚拟网卡（如 VPN）：那个地址不在列表里，不能排第一
  if (collected.count(groups.primary)) add(groups.primary);
  for (const std::vector<std::string>* group : groups4) {
    for (const std::string& ip : *group) add(ip);
  }
  return ordered;
}

// ---------- 纯函数：请求语义 ----------

bool hostAllowed(std::string_view hostHeader, const std::vector<std::string>& allowedIps) {
  std::string_view host;
  std::string_view port;
  // 不是 host:port 的写法（如裸的 ::1）按整个值当主机名，同 Go 版
  if (!splitHostPort(hostHeader, &host, &port)) host = hostHeader;
  if (host.size() >= 2 && host.front() == '[' && host.back() == ']') host = host.substr(1, host.size() - 2);
  if (host == "localhost") return true;
  const std::string ip = canonicalIp(host);
  return !ip.empty() && contains(allowedIps, ip);
}

bool sameOrigin(std::string_view origin, std::string_view hostHeader) {
  return origin.empty() || iequals(origin, "http://" + std::string(hostHeader));
}

std::string requestPath(std::string_view target) {
  std::string_view path = target;
  // absolute-form：去掉 scheme://authority
  const size_t scheme = path.find("://");
  if (scheme != std::string_view::npos) {
    const size_t slash = path.find('/', scheme + 3);
    path = slash == std::string_view::npos ? std::string_view("/") : path.substr(slash);
  }
  path = path.substr(0, path.find_first_of("?#"));
  return percentDecode(path);
}

std::string normalizedPath(std::string_view target) {
  // 先解码再消除 . 与 ..：编码过的分隔符和相对段同样要算进去
  const std::string decoded = requestPath(target);
  std::string cleaned;
  size_t at = 0;
  while (at <= decoded.size()) {
    size_t end = decoded.find('/', at);
    if (end == std::string_view::npos) end = decoded.size();
    const std::string_view segment = std::string_view(decoded).substr(at, end - at);
    if (segment == "..") {
      const size_t last = cleaned.rfind('/');
      if (last != std::string_view::npos) cleaned.resize(last);
    } else if (!segment.empty() && segment != ".") {
      cleaned += '/';
      cleaned += segment;
    }
    at = end + 1;
  }
  return cleaned.empty() ? "/" : cleaned;
}

bool isBridgePath(std::string_view target) {
  return startsWith(requestPath(target), "/__") || startsWith(normalizedPath(target), "/__");
}

// ---------- 纯函数：HTTP 报文头 ----------

bool MessageHead::has(std::string_view name) const { return count(name) != 0; }

std::string_view MessageHead::get(std::string_view name) const {
  for (const Header& header : headers) {
    if (iequals(header.name, name)) return header.value;
  }
  return {};
}

int MessageHead::count(std::string_view name) const {
  int total = 0;
  for (const Header& header : headers) {
    if (iequals(header.name, name)) ++total;
  }
  return total;
}

bool parseHead(std::string_view head, bool isResponse, MessageHead* out, std::string* error) {
  *out = MessageHead{};
  size_t at = 0;
  const auto nextLine = [&](std::string_view* line) -> bool {
    if (at > head.size()) return false;
    size_t end = head.find('\n', at);
    if (end == std::string_view::npos) end = head.size();
    *line = head.substr(at, end - at);
    at = end + 1;
    if (!line->empty() && line->back() == '\r') line->remove_suffix(1);
    return true;
  };
  const auto fail = [&](const char* why) {
    *error = why;
    return false;
  };
  std::string_view line;
  if (!nextLine(&line)) return fail("malformed HTTP message");
  if (isResponse) {
    // HTTP/1.1 200 OK
    const size_t first = line.find(' ');
    if (first == std::string_view::npos) return fail("malformed HTTP response");
    out->version = std::string(line.substr(0, first));
    const std::string_view rest = trim(line.substr(first + 1));
    const size_t afterCode = rest.find(' ');
    const std::string_view code = rest.substr(0, afterCode);
    if (code.size() != 3 || !isDigit(code[0]) || !isDigit(code[1]) || !isDigit(code[2])) {
      return fail("malformed HTTP response");
    }
    out->status = (code[0] - '0') * 100 + (code[1] - '0') * 10 + (code[2] - '0');
    out->reason = std::string(afterCode == std::string_view::npos ? std::string_view() : trim(rest.substr(afterCode)));
  } else {
    const size_t first = line.find(' ');
    const size_t second = first == std::string_view::npos ? std::string_view::npos : line.find(' ', first + 1);
    if (second == std::string_view::npos) return fail("malformed HTTP request");
    out->method = std::string(line.substr(0, first));
    out->target = std::string(line.substr(first + 1, second - first - 1));
    out->version = std::string(line.substr(second + 1));
    if (!isToken(out->method) || out->target.empty()) return fail("malformed HTTP request");
    for (char c : out->target) {
      const unsigned char byte = static_cast<unsigned char>(c);
      if (byte < 0x21 || byte == 0x7f) return fail("malformed HTTP request");
    }
  }
  if (!isHttpVersion(out->version)) return fail("malformed HTTP version");
  while (nextLine(&line)) {
    if (line.empty()) break;
    if (line.front() == ' ' || line.front() == '\t') {
      // 折到下一行的续行
      if (out->headers.empty()) return fail("malformed MIME header line");
      out->headers.back().value += ' ';
      out->headers.back().value += trim(line);
      continue;
    }
    const size_t colon = line.find(':');
    if (colon == std::string_view::npos) return fail("malformed MIME header line");
    const std::string_view name = line.substr(0, colon);
    const std::string_view value = trim(line.substr(colon + 1));
    if (!isToken(name)) return fail("malformed MIME header line");
    for (char c : value) {
      if (!isHeaderByte(c)) return fail("invalid header value");
    }
    out->headers.push_back(Header{std::string(name), std::string(value)});
  }
  return true;
}

bool hasToken(std::string_view value, std::string_view token) {
  size_t at = 0;
  for (;;) {
    const size_t comma = value.find(',', at);
    const std::string_view item = trim(value.substr(at, (comma == std::string_view::npos ? value.size() : comma) - at));
    if (iequals(item, token)) return true;
    if (comma == std::string_view::npos) return false;
    at = comma + 1;
  }
}

bool isHopByHopHeader(std::string_view name) {
  for (const std::string_view hop : {"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate",
                                     "Proxy-Authorization", "Te", "Trailer", "Transfer-Encoding", "Upgrade"}) {
    if (iequals(name, hop)) return true;
  }
  return false;
}

// Connection 头点名的头也是逐跳的
bool namedInConnection(const MessageHead& head, std::string_view name) {
  for (const Header& header : head.headers) {
    if (iequals(header.name, "Connection") && hasToken(header.value, name)) return true;
  }
  return false;
}

// 转发相关的头由代理自己定，不替手机转述（同 Go ReverseProxy 的 Rewrite 模式）
bool isForwardingHeader(std::string_view name) {
  for (const std::string_view forwarding : {"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"}) {
    if (iequals(name, forwarding)) return true;
  }
  return false;
}

bool requestBodyFraming(const MessageHead& head, BodyFraming* framing) {
  *framing = BodyFraming{};
  if (head.has("Transfer-Encoding")) {
    // 只认 chunked；与 Content-Length 并存时无法确定边界，直接拒绝
    if (head.has("Content-Length") || head.count("Transfer-Encoding") != 1) return false;
    if (!iequals(trim(head.get("Transfer-Encoding")), "chunked")) return false;
    framing->kind = BodyKind::chunked;
    return true;
  }
  if (head.has("Content-Length")) {
    unsigned long long length = 0;
    if (head.count("Content-Length") != 1 || !parseContentLength(head.get("Content-Length"), &length)) return false;
    framing->kind = BodyKind::length;
    framing->length = static_cast<size_t>(length);
    return true;
  }
  return true;
}

BodyFraming responseBodyFraming(const MessageHead& head, bool headRequest) {
  BodyFraming framing;
  if (head.status / 100 == 1 || head.status == 204 || head.status == 304 || headRequest) return framing;
  if (head.has("Transfer-Encoding")) {
    // 只认 chunked；别的编码无法界定边界，只能以连接关闭为界
    framing.kind = iequals(trim(head.get("Transfer-Encoding")), "chunked") ? BodyKind::chunked : BodyKind::untilClose;
    return framing;
  }
  unsigned long long length = 0;
  if (parseContentLength(head.get("Content-Length"), &length)) {
    framing.kind = BodyKind::length;
    framing.length = static_cast<size_t>(std::min<unsigned long long>(length, SIZE_MAX));
  } else {
    framing.kind = BodyKind::untilClose;
  }
  return framing;
}

std::string jsonEscape(std::string_view text) {
  std::string escaped;
  escaped.reserve(text.size());
  for (char c : text) {
    switch (c) {
      case '"': escaped += "\\\""; break;
      case '\\': escaped += "\\\\"; break;
      case '\n': escaped += "\\n"; break;
      case '\r': escaped += "\\r"; break;
      case '\t': escaped += "\\t"; break;
      default:
        if (static_cast<unsigned char>(c) < 0x20) {
          char code[8];
          std::snprintf(code, sizeof(code), "\\u%04x", unsigned(static_cast<unsigned char>(c)));
          escaped += code;
        } else {
          escaped += c;
        }
    }
  }
  return escaped;
}

// ---------- 加固判定 ----------

bool lineOverLimit(size_t unconsumed) {
  // 超过 kLineLimit 仍见不到换行，就不可能是任何合法报文的一部分。
  // 上限取在合法行长（chunk 尺寸行、数据块后的 CRLF、状态行都只有几十字节）之上、
  // 请求头与正文预算之下，一条永不换行的垃圾流最多吃掉 kLineLimit 字节。
  return unconsumed > kLineLimit;
}

bool idleExpired(unsigned long long lastProgressMs, unsigned long long now, int idleMs) {
  // 时钟回退时不能把无符号减法绕成巨值判成超时（GetTickCount64 单调，这条是防御性的）
  if (now < lastProgressMs) return false;
  return now - lastProgressMs >= static_cast<unsigned long long>(idleMs);
}

bool firstReportShouldRetry(int attempts) {
  // 首次上报有限次重试：正常路径 1-2 秒内就被接受。无限重试会让进程常驻占着端口，
  // 面板却以为服务在跑，局域网请求全部拿 502。
  return attempts < kFirstReportRetries;
}

bool infoAllowed(bool loopbackPeer, bool hostOk, bool originOk) {
  // 诊断信息含插件服务的回环端口，只有「TCP 对端是回环 + Host 指向本机 + 同源」三项全过才给。
  return loopbackPeer && hostOk && originOk;
}

namespace {

// ---------- 套接字 ----------

class Socket {
 public:
  Socket() = default;
  explicit Socket(SOCKET handle) : handle_(handle) {}
  Socket(const Socket&) = delete;
  Socket& operator=(const Socket&) = delete;
  ~Socket() { close(); }

  SOCKET get() const { return handle_; }
  bool valid() const { return handle_ != INVALID_SOCKET; }
  void adopt(SOCKET handle) {
    close();
    handle_ = handle;
  }
  SOCKET release() {
    const SOCKET handle = handle_;
    handle_ = INVALID_SOCKET;
    return handle;
  }
  void close() {
    if (handle_ == INVALID_SOCKET) return;
    closesocket(handle_);
    handle_ = INVALID_SOCKET;
  }
  // 先 shutdown 再关：唤起阻塞在这条连接上的 recv / send
  void shutdown(int how = SD_BOTH) {
    if (handle_ != INVALID_SOCKET) ::shutdown(handle_, how);
  }

 private:
  SOCKET handle_ = INVALID_SOCKET;
};

void setNoDelay(SOCKET socket) {
  const int one = 1;
  setsockopt(socket, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&one), sizeof(one));
}

// 保活：手机 Wi-Fi 静默消失（不发 FIN 也不发 RST）时，裸 recv 既不返回 0 也不返回错误，
// 这一方向的线程就永久阻塞，一条线程加两条 socket 一直挂着；反复重连会累积。
// 上下游两端都开 SO_KEEPALIVE，并把首次探测从系统默认的 2 小时量级收紧到 kKeepIdleMs。
//
// 这里是升级态（WebSocket）唯一的失联判定手段——升级后的透传故意不设空闲超时：
// 插件每 kPluginPingIntervalMs（20 秒）经桥接向页面发一帧 ping，手机的 WebSocket 栈回 pong，
// 所以健康连接的静默远达不到 kKeepIdleMs（当前取 60 秒，是 ping 周期的三倍余量）。
// 保活探测只在「对端真的不再回包」时才累计失败，有流量的连接不会被误杀。
void setKeepAlive(SOCKET socket) {
  const int one = 1;
  setsockopt(socket, SOL_SOCKET, SO_KEEPALIVE, reinterpret_cast<const char*>(&one), sizeof(one));
  tcp_keepalive params{};
  params.onoff = 1;
  params.keepalivetime = kKeepIdleMs;
  params.keepaliveinterval = kKeepIntervalMs;
  DWORD returned = 0;
  WSAIoctl(socket, SIO_KEEPALIVE_VALS, &params, sizeof(params), nullptr, 0, &returned, nullptr, nullptr);
}

bool waitSocket(SOCKET socket, int timeoutMs, bool forWrite) {
  fd_set readSet;
  fd_set writeSet;
  fd_set exceptSet;
  FD_ZERO(&readSet);
  FD_ZERO(&writeSet);
  FD_ZERO(&exceptSet);
  fd_set* readers = nullptr;
  fd_set* writers = nullptr;
  fd_set* excepting = nullptr;
  if (forWrite) {
    // 连接失败走 except 集，连接成功走 write 集
    FD_SET(socket, &writeSet);
    FD_SET(socket, &exceptSet);
    writers = &writeSet;
    excepting = &exceptSet;
  } else {
    FD_SET(socket, &readSet);
    readers = &readSet;
  }
  timeval timeout;
  timeout.tv_sec = timeoutMs / 1000;
  timeout.tv_usec = (timeoutMs % 1000) * 1000;
  return select(0, readers, writers, excepting, &timeout) >= 1;
}

bool waitReadable(SOCKET socket, int timeoutMs) { return waitSocket(socket, timeoutMs, false); }
bool waitWritable(SOCKET socket, int timeoutMs) { return waitSocket(socket, timeoutMs, true); }

bool sendAll(SOCKET socket, const char* data, size_t length) {
  while (length > 0) {
    const int sent = send(socket, data, static_cast<int>(std::min(length, size_t{1} << 30)), 0);
    if (sent <= 0) return false;
    data += sent;
    length -= static_cast<size_t>(sent);
  }
  return true;
}

bool sendAll(SOCKET socket, std::string_view text) { return sendAll(socket, text.data(), text.size()); }

std::string describeError(int code) {
  // 系统文案取宽字符再转成 UTF-8：这个程序的日志统一是 UTF-8，不能混进 ANSI 代码页
  wchar_t* text = nullptr;
  const DWORD flags = FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS;
  const DWORD length = FormatMessageW(flags, nullptr, static_cast<DWORD>(code), 0, reinterpret_cast<LPWSTR>(&text), 0, nullptr);
  std::string message;
  if (length != 0 && text != nullptr) {
    const int size = WideCharToMultiByte(CP_UTF8, 0, text, static_cast<int>(length), nullptr, 0, nullptr, nullptr);
    if (size > 0) {
      message.resize(static_cast<size_t>(size));
      WideCharToMultiByte(CP_UTF8, 0, text, static_cast<int>(length), message.data(), size, nullptr, nullptr);
    }
  }
  if (text != nullptr) LocalFree(text);
  if (message.empty()) message = "error";
  while (!message.empty() &&
         (message.back() == '\r' || message.back() == '\n' || message.back() == '.' || message.back() == ' ')) {
    message.pop_back();
  }
  return message + " (" + std::to_string(code) + ")";
}

// 带缓冲的接收端：按行、按长度、按报文头读，没读到的字节留在缓冲里。
class Reader {
 public:
  explicit Reader(SOCKET socket) : socket_(socket), lastProgress_(nowMs()) {}

  bool atEof() const { return eof_; }
  // 上一次失败是不是因为「超过 kLineLimit 仍见不到换行」：调用方据此区分协议错误与对端关断。
  bool lineTooLong() const { return lineTooLong_; }
  std::string_view pending() const { return std::string_view(buffer_).substr(position_); }

  // 等到有未读的字节；连接结束、出错或过了 deadline 返回 false。
  bool fill(unsigned long long deadline) {
    const int timeoutMs = remainingMs(deadline);  // -1 不限，0 已过期
    if (position_ < buffer_.size()) {
      // 缓冲里还有没消费的字节，但仍然要尊重 deadline：调用方是在「找行尾 / 找报文头结束」
      // 的循环里靠 fill 返回 false 来收尾的。旧实现在这里无条件返回 true，于是
      // 「收到过字节却一直没有换行」的连接对时限完全免疫，会在原地空转到天荒地老。
      if (timeoutMs == 0) {
        eof_ = true;
        return false;
      }
      return true;
    }
    if (eof_) return false;
    if (timeoutMs < 0 || waitReadable(socket_, timeoutMs)) {
      compact();
      char chunk[kIoBuffer];
      const int received = recv(socket_, chunk, sizeof(chunk), 0);
      if (received > 0) {
        buffer_.append(chunk, static_cast<size_t>(received));
        // 真有字节前进，空闲计时重新开始
        lastProgress_ = nowMs();
        return true;
      }
    }
    eof_ = true;
    return false;
  }

  // 空闲时限版的 fill：时限锚在「上一次真有字节到达」，不是这次调用的时刻。
  // 若跟着 now 顺延，缓冲里有字节但没找到行尾时 fill 会立刻返回，循环就能无限续期——
  // 那既不是「没有任何字节前进才计时」，也挡不住原地空转。
  bool fillIdle(int idleMs) {
    if (idleExpired(lastProgress_, nowMs(), idleMs)) {
      eof_ = true;
      return false;
    }
    return fill(lastProgress_ + static_cast<unsigned long long>(idleMs));
  }

  // 还剩多少时间可用；kNoDeadline 返回 -1（不限），已过期返回 0（select 立即返回）。
  static int remainingMs(unsigned long long deadline) {
    if (deadline == kNoDeadline) return -1;
    const unsigned long long now = nowMs();
    if (now >= deadline) return 0;
    return static_cast<int>(std::min<unsigned long long>(deadline - now, 0x7fffffff));
  }

  // 在套接字上等到「下一批字节真的到达」：缓冲里已经有没消费的字节也照样等。
  // 按行读与读报文头必须用它而不是 fill —— fill 在「已经有字节」时立刻返回，
  // 于是「只发半截头 / 半截 chunk 尺寸行就停住」的对端会让扫描循环原地空转烧满一个核。
  bool waitForData(int timeoutMs) {
    if (eof_) return false;
    if (timeoutMs >= 0 && !waitReadable(socket_, timeoutMs)) {
      eof_ = true;
      return false;
    }
    compact();
    char chunk[kIoBuffer];
    const int received = recv(socket_, chunk, sizeof(chunk), 0);
    if (received <= 0) {
      eof_ = true;
      return false;
    }
    buffer_.append(chunk, static_cast<size_t>(received));
    lastProgress_ = nowMs();
    return true;
  }

  // 空闲时限版的等待：窗口锚在 lastProgress_，所以「一直有字节前进」不会累计成超时。
  bool waitForDataIdle(int idleMs) {
    if (idleExpired(lastProgress_, nowMs(), idleMs)) {
      eof_ = true;
      return false;
    }
    return waitForData(remainingMs(lastProgress_ + static_cast<unsigned long long>(idleMs)));
  }

  // 取走至多 maxSize 个已缓冲的字节。
  std::string_view take(size_t maxSize) {
    const size_t count = std::min(maxSize, buffer_.size() - position_);
    const std::string_view chunk(buffer_.data() + position_, count);
    position_ += count;
    scan_ = std::max(scan_, position_);
    return chunk;
  }

  // 读一行，连同行尾（CRLF 或 LF）一起取走。带 deadline 的用法保持不变，
  // 两条路都受 kLineLimit 约束：超过上限还见不到换行就是协议错误，直接断开。
  bool readRawLine(unsigned long long deadline, std::string* line) {
    return readRawLineImpl(deadline, 0, line);
  }

  // 空闲时限版的行读：chunked 的尺寸行与数据块后的 CRLF 走这条。
  bool readRawLineIdle(int idleMs, std::string* line) { return readRawLineImpl(kNoDeadline, idleMs, line); }

  // 读到结束空行为止的报文头（不含空行本身）。
  bool readHead(unsigned long long deadline, std::string* head, bool* tooLarge) {
    for (;;) {
      // 上一轮没找到：留三个字符，结束空行可能刚好被截在两次接收之间
      size_t from = scan_ > 3 ? scan_ - 3 : 0;
      from = std::max(from, position_);
      const size_t crlf = buffer_.find("\r\n\r\n", from);
      const size_t lf = buffer_.find("\n\n", from);
      size_t end;
      size_t terminator;
      if (crlf != std::string::npos && (lf == std::string::npos || crlf <= lf)) {
        end = crlf;
        terminator = 4;
      } else if (lf != std::string::npos) {
        end = lf;
        terminator = 2;
      } else {
        scan_ = buffer_.size();
        if (buffer_.size() - position_ > kHeadLimit) {
          *tooLarge = true;
          eof_ = true;
          return false;
        }
        // 必须真的等下一批字节：fill 在「缓冲里已有字节」时立刻返回，这里就会空转烧核
        if (!waitForData(remainingMs(deadline))) return false;
        continue;
      }
      head->assign(buffer_, position_, end - position_);
      position_ = end + terminator;
      scan_ = position_;
      return true;
    }
  }

  // 正好读 count 个字节，带空闲时限：手机发正文、插件服务回封面都走这条。
  // 时限锚在「上一次真有字节到达」，慢但一直在动的下载不会被误杀。
  bool readToIdle(int idleMs, size_t count, std::string* out) {
    while (count > 0) {
      if (position_ == buffer_.size() && !fillIdle(idleMs)) return false;
      const std::string_view chunk = take(count);
      out->append(chunk.data(), chunk.size());
      count -= chunk.size();
    }
    return true;
  }

 private:
  bool readRawLineImpl(unsigned long long deadline, int idleMs, std::string* line) {
    for (;;) {
      const size_t found = buffer_.find('\n', scan_);
      if (found != std::string::npos) {
        line->assign(buffer_, position_, found + 1 - position_);
        position_ = found + 1;
        scan_ = position_;
        return true;
      }
      scan_ = buffer_.size();
      // 未消费的字节里一直没有换行，累计到 kLineLimit 就判协议错误（eof_ 置真让调用方收尾）
      if (lineOverLimit(buffer_.size() - position_)) {
        lineTooLong_ = true;
        eof_ = true;
        return false;
      }
      // 空等下一批字节，不能用 fill：缓冲里剩一个没换行的字节就会让这里变成原地空转
      if (idleMs > 0 ? !waitForDataIdle(idleMs) : !waitForData(remainingMs(deadline))) return false;
    }
  }

  void compact() {
    if (position_ == 0) return;
    buffer_.erase(0, position_);
    scan_ = scan_ > position_ ? scan_ - position_ : 0;
    position_ = 0;
  }

  SOCKET socket_;
  std::string buffer_;
  size_t position_ = 0;   // 已消费到的位置
  size_t scan_ = 0;       // 找行尾 / 报文头结束时已经看过的位置
  unsigned long long lastProgress_;  // 上一次真有字节到达的时刻，空闲时限以它为锚
  bool lineTooLong_ = false;         // 最近一次行读是否因超过 kLineLimit 失败
  bool eof_ = false;
};

// 把 from 上接下来的 size 个字节原样转给 to。idleMs 是「没有任何字节前进」的空闲时限：
// 每次循环重新从上一次到达的时刻计时，所以慢但一直在动的正文（封面可达数 MiB）不会被误杀。
bool relayExact(Reader* from, SOCKET to, size_t size, int idleMs) {
  while (size > 0) {
    if (from->pending().empty() && !from->fillIdle(idleMs)) return false;
    const std::string_view chunk = from->take(size);
    if (!sendAll(to, chunk)) return false;
    size -= chunk.size();
  }
  return true;
}

// 把 from 上直到对端关闭的全部字节转给 to。
void relayUntilClose(Reader* from, SOCKET to, int idleMs) {
  for (;;) {
    if (from->pending().empty() && !from->fillIdle(idleMs)) return;
    const std::string_view chunk = from->take(from->pending().size());
    if (!sendAll(to, chunk)) return;
  }
}

// chunked 正文原样转给 to（尾块、trailer 与结束空行都照搬）；stripFraming 时只转数据本身。
bool relayChunked(Reader* from, SOCKET to, bool stripFraming, int idleMs) {
  for (;;) {
    std::string raw;
    if (!from->readRawLineIdle(idleMs, &raw)) return false;
    size_t size = 0;
    if (!parseChunkSize(stripLineEnd(raw), &size)) return false;
    if (!stripFraming && !sendAll(to, raw)) return false;
    if (size == 0) {
      for (;;) {
        if (!from->readRawLineIdle(idleMs, &raw)) return false;
        if (!stripFraming && !sendAll(to, raw)) return false;
        if (raw == "\r\n" || raw == "\n") return true;
      }
    }
    // 数据块边到边转，不攒完一块
    if (!relayExact(from, to, size, idleMs)) return false;
    if (!from->readRawLineIdle(idleMs, &raw)) return false;  // 数据块后的 CRLF
    if (!stripFraming && !sendAll(to, raw)) return false;
  }
}

// 解码手机发来的 chunked 正文到 out；累计超过 limit 时置 *tooLarge。
bool readChunkedRequest(Reader* reader, std::string* out, size_t limit, bool* tooLarge, int idleMs) {
  for (;;) {
    std::string raw;
    if (!reader->readRawLineIdle(idleMs, &raw)) return false;
    size_t size = 0;
    if (!parseChunkSize(stripLineEnd(raw), &size)) return false;
    if (size == 0) {
      for (;;) {
        if (!reader->readRawLineIdle(idleMs, &raw)) return false;
        if (raw == "\r\n" || raw == "\n") return true;
      }
    }
    if (size > limit - out->size()) {
      *tooLarge = true;
      return false;
    }
    if (!reader->readToIdle(idleMs, size, out)) return false;
    if (!reader->readRawLineIdle(idleMs, &raw)) return false;  // 数据块后的 CRLF
  }
}

bool dial(const Target& target, int timeoutMs, Socket* out, std::string* error) {
  addrinfo hints{};
  hints.ai_family = target.host.find(':') == std::string::npos ? AF_INET : AF_INET6;
  hints.ai_socktype = SOCK_STREAM;
  hints.ai_protocol = IPPROTO_TCP;
  const std::string port = std::to_string(target.port);
  addrinfo* list = nullptr;
  int lastError = 0;
  if (getaddrinfo(target.host.c_str(), port.c_str(), &hints, &list) != 0 || list == nullptr) {
    *error = "cannot resolve the plugin server address";
    return false;
  }
  bool connected = false;
  for (const addrinfo* candidate = list; candidate != nullptr && !connected; candidate = candidate->ai_next) {
    Socket socket(::socket(candidate->ai_family, candidate->ai_socktype, candidate->ai_protocol));
    lastError = 0;
    if (!socket.valid()) {
      lastError = WSAGetLastError();
      continue;
    }
    u_long nonBlocking = 1;
    ioctlsocket(socket.get(), FIONBIO, &nonBlocking);
    if (connect(socket.get(), candidate->ai_addr, static_cast<int>(candidate->ai_addrlen)) == SOCKET_ERROR) {
      lastError = WSAGetLastError();
      if (lastError != WSAEWOULDBLOCK) continue;
      if (!waitWritable(socket.get(), timeoutMs)) {
        lastError = WSAETIMEDOUT;
        continue;
      }
      int pending = 0;
      int size = sizeof(pending);
      if (getsockopt(socket.get(), SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&pending), &size) == SOCKET_ERROR) {
        lastError = WSAGetLastError();
        continue;
      }
      lastError = pending;
      if (pending != 0) continue;
    }
    u_long blocking = 0;
    ioctlsocket(socket.get(), FIONBIO, &blocking);
    setNoDelay(socket.get());
    // 转发阶段的对端失联（插件服务被杀、手机切网）靠保活判定，不靠空闲计时误杀合法的大正文
    setKeepAlive(socket.get());
    out->adopt(socket.release());
    connected = true;
  }
  freeaddrinfo(list);
  if (connected) return true;
  *error = "connect to " + authorityOf(target.host, target.port) + ": " + describeError(lastError);
  return false;
}

bool listenOn(const std::string& requested, std::string* bound, uint16_t* port, Socket* listener,
               std::string* error) {
  std::string_view host;
  std::string_view portText;
  uint16_t portNumber = 0;
  if (!splitHostPort(requested, &host, &portText) || !(parsePort(portText, &portNumber) || portText == "0")) {
    *error = "address " + requested + ": invalid port";
    return false;
  }
  addrinfo hints{};
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  hints.ai_protocol = IPPROTO_TCP;
  hints.ai_flags = AI_PASSIVE;
  addrinfo* list = nullptr;
  const std::string hostText(host);
  const std::string portString(portText);
  if (getaddrinfo(host.empty() ? nullptr : hostText.c_str(), portString.c_str(), &hints, &list) != 0 ||
      list == nullptr) {
    *error = "address " + requested + ": cannot resolve address";
    return false;
  }
  // 多个结果时优先 IPv4（同 Go："localhost" 绑到 127.0.0.1，而不是只绑 ::1）
  const addrinfo* chosen = list;
  for (const addrinfo* candidate = list; candidate != nullptr; candidate = candidate->ai_next) {
    if (candidate->ai_family == AF_INET) {
      chosen = candidate;
      break;
    }
  }
  Socket server(::socket(chosen->ai_family, chosen->ai_socktype, chosen->ai_protocol));
  bool ok = server.valid();
  if (ok) {
    // 独占端口：端口被占（包括上一轮没退干净的桥接程序）时直接失败，退出码 3
    int one = 1;
    setsockopt(server.get(), SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<const char*>(&one), sizeof(one));
    ok = bind(server.get(), chosen->ai_addr, static_cast<int>(chosen->ai_addrlen)) == 0;
  }
  if (ok) ok = listen(server.get(), SOMAXCONN) == 0;
  sockaddr_storage address{};
  int length = sizeof(address);
  if (ok) ok = getsockname(server.get(), reinterpret_cast<sockaddr*>(&address), &length) == 0;
  if (!ok) {
    *error = describeError(WSAGetLastError());
    freeaddrinfo(list);
    return false;
  }
  freeaddrinfo(list);
  if (address.ss_family == AF_INET6) {
    const auto* v6 = reinterpret_cast<const sockaddr_in6*>(&address);
    *bound = authorityOf(formatIpv6(v6->sin6_addr.u.Byte), ntohs(v6->sin6_port));
    *port = ntohs(v6->sin6_port);
  } else {
    const auto* v4 = reinterpret_cast<const sockaddr_in*>(&address);
    *bound = authorityOf(formatIpv4(reinterpret_cast<const uint8_t*>(&v4->sin_addr)), ntohs(v4->sin_port));
    *port = ntohs(v4->sin_port);
  }
  listener->adopt(server.release());
  return true;
}

bool isLoopbackPeer(SOCKET socket) {
  sockaddr_storage address{};
  int length = sizeof(address);
  if (getpeername(socket, reinterpret_cast<sockaddr*>(&address), &length) == SOCKET_ERROR) return false;
  if (address.ss_family == AF_INET) {
    const auto* v4 = reinterpret_cast<const sockaddr_in*>(&address);
    return (ntohl(v4->sin_addr.s_addr) >> 24) == 127;
  }
  if (address.ss_family == AF_INET6) {
    const auto* v6 = reinterpret_cast<const sockaddr_in6*>(&address);
    return IN6_IS_ADDR_LOOPBACK(&v6->sin6_addr) != 0;
  }
  return false;
}

std::string formatList(const std::vector<std::string>& items) {
  std::string text = "[";
  for (size_t i = 0; i < items.size(); ++i) {
    if (i != 0) text += ' ';
    text += items[i];
  }
  return text + "]";
}

// 默认路由所在网卡的 IPv4：UDP 的 connect 不发数据包，只让系统选出「去外网用哪张网卡」。
std::string findPrimaryAddress() {
  Socket socket(::socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP));
  if (!socket.valid()) return {};
  sockaddr_in destination{};
  destination.sin_family = AF_INET;
  destination.sin_port = htons(80);
  destination.sin_addr.s_addr = htonl(0x08080808);  // 8.8.8.8
  u_long nonBlocking = 1;
  ioctlsocket(socket.get(), FIONBIO, &nonBlocking);
  if (connect(socket.get(), reinterpret_cast<const sockaddr*>(&destination), sizeof(destination)) == SOCKET_ERROR) {
    if (WSAGetLastError() != WSAEWOULDBLOCK || !waitWritable(socket.get(), 1'000)) return {};
    int pending = 0;
    int size = sizeof(pending);
    if (getsockopt(socket.get(), SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&pending), &size) == SOCKET_ERROR ||
        pending != 0) {
      return {};
    }
  }
  sockaddr_in local{};
  int length = sizeof(local);
  if (getsockname(socket.get(), reinterpret_cast<sockaddr*>(&local), &length) == SOCKET_ERROR) return {};
  if (local.sin_family != AF_INET || local.sin_addr.s_addr == 0) return {};
  return formatIpv4(reinterpret_cast<const uint8_t*>(&local.sin_addr));
}

// 物理网卡（以太网、Wi-Fi 等）才算：Hyper-V、VMware、VPN 的 TAP 这类虚拟网卡上的地址手机连不上。
// HardwareInterface 是系统对硬件接口的标记，比按名称、描述猜要可靠。
bool isPhysicalAdapter(NET_IFINDEX index) {
  MIB_IF_ROW2 row{};
  row.InterfaceIndex = index;
  // 查不到（接口在枚举之后被移除）或不是硬件接口，都不收
  return GetIfEntry2(&row) == NO_ERROR && row.InterfaceAndOperStatusFlags.HardwareInterface != FALSE;
}

// 桥接程序自己生成的应答。contentType 为空时不带 Content-Type（如 502）。
bool sendReply(SOCKET downstream, bool http11, int status, const char* reason, std::string_view body,
               std::string_view contentType, bool keepAlive, bool headOnly) {
  std::string wire = http11 ? "HTTP/1.1 " : "HTTP/1.0 ";
  wire += std::to_string(status);
  wire += ' ';
  wire += reason;
  wire += "\r\n";
  if (!contentType.empty()) {
    wire += "Content-Type: ";
    wire += contentType;
    wire += "\r\nX-Content-Type-Options: nosniff\r\n";
  }
  wire += "Date: ";
  wire += httpDate();
  wire += "\r\n";
  if (!keepAlive) {
    wire += "Connection: close\r\n";
  } else if (!http11) {
    wire += "Connection: keep-alive\r\n";
  }
  wire += "Content-Length: " + std::to_string(body.size()) + "\r\n\r\n";
  return sendAll(downstream, wire) && (headOnly || body.empty() || sendAll(downstream, body));
}

struct ReportSnapshot {
  std::string listen;
  uint16_t port = 0;
  std::string target;
  std::vector<std::string> ips;
};

// 键按字母序，与之前 Go 版 json.Marshal 的输出一致
std::string reportJson(const ReportSnapshot& snapshot) {
  std::string json = "{\"ips\":[";
  for (size_t i = 0; i < snapshot.ips.size(); ++i) {
    if (i != 0) json += ',';
    json += '"';
    json += jsonEscape(snapshot.ips[i]);
    json += '"';
  }
  json += "],\"listen\":\"";
  json += jsonEscape(snapshot.listen);
  json += "\",\"ok\":true,\"port\":";
  json += std::to_string(snapshot.port);
  json += ",\"target\":\"";
  json += jsonEscape(snapshot.target);
  json += "\",\"version\":\"";
  json += kVersion;
  json += "\"}";
  return json;
}

struct BridgeState {
  mutable std::mutex mutex;
  std::vector<std::string> ips;         // 当前上报用的地址（已排序）
  std::vector<std::string> allowedIps;  // 可以出现在 Host 里的本机地址：ips 加回环地址
  std::string listen;
  uint16_t port = 0;
  Target target;

  // 地址会变（切换 Wi-Fi、插拔网线）：每次上报前重新收集，面板上的地址与 Host 校验跟着更新
  void refreshAddresses() {
    const std::vector<std::string> fresh = collectAddresses();
    std::lock_guard<std::mutex> lock(mutex);
    ips = fresh;
    allowedIps = ips;
    allowedIps.push_back("127.0.0.1");
    allowedIps.push_back("::1");
  }

  std::vector<std::string> allowed() const {
    std::lock_guard<std::mutex> lock(mutex);
    return allowedIps;
  }

  ReportSnapshot snapshot() const {
    std::lock_guard<std::mutex> lock(mutex);
    return ReportSnapshot{listen, port, target.url, ips};
  }
};

class StopFlag {
 public:
  StopFlag() : event_(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {}
  ~StopFlag() {
    if (event_ != nullptr) CloseHandle(event_);
  }
  StopFlag(const StopFlag&) = delete;
  StopFlag& operator=(const StopFlag&) = delete;

  bool valid() const { return event_ != nullptr; }
  bool requested() const { return event_ != nullptr && WaitForSingleObject(event_, 0) == WAIT_OBJECT_0; }
  // 等 stop 或超时；返回 true 表示已停止
  bool wait(int timeoutMs) const {
    return event_ != nullptr && WaitForSingleObject(event_, static_cast<DWORD>(timeoutMs)) == WAIT_OBJECT_0;
  }
  void set() const {
    if (event_ != nullptr) SetEvent(event_);
  }

 private:
  HANDLE event_ = nullptr;
};

StopFlag* g_stopFlag = nullptr;

// Ctrl+C、关闭控制台窗口、注销：只置一个事件，剩下的交给主线程收尾
BOOL WINAPI consoleHandler(DWORD) {
  if (g_stopFlag == nullptr) return FALSE;
  g_stopFlag->set();
  return TRUE;
}

class ConnectionTable;
void handleConnection(BridgeState* state, ConnectionTable* table, SOCKET downstream);

// 进程退出时要唤起所有还阻塞在 recv 上的连接线程：登记每一条在用的套接字（手机的与插件服务的）。
class ConnectionTable {
 public:
  // 返回 false 表示连接数已达 kMaxConnections：调用方立刻关掉这条 socket，
  // 既不建线程也不把它挂在那里等（慢客户端开一堆连接就不能把进程拖死）。
  // spawn 只在 accept 循环这一个线程上调用，计数不需要更重的同步。
  bool spawn(BridgeState* state, SOCKET client) {
    if (active_.load() >= kMaxConnections) {
      noteRefusal();
      return false;
    }
    track(client);
    ++active_;
    try {
      std::thread(&ConnectionTable::serve, this, state, client).detach();
    } catch (...) {
      // 线程建不出来：这里已经收尾干净，按「已处理」返回，调用方不要再关一次句柄
      untrack(client);
      closesocket(client);
      --active_;
      return true;
    }
    return true;
  }

  void track(SOCKET socket) {
    std::lock_guard<std::mutex> lock(mutex_);
    live_.insert(socket);
  }

  void untrack(SOCKET socket) {
    std::lock_guard<std::mutex> lock(mutex_);
    live_.erase(socket);
  }

  void interruptAll() {
    std::vector<SOCKET> snapshot;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      snapshot.assign(live_.begin(), live_.end());
    }
    for (const SOCKET socket : snapshot) ::shutdown(socket, SD_BOTH);
  }

  void waitIdle(int timeoutMs) {
    const unsigned long long deadline = nowMs() + static_cast<unsigned long long>(timeoutMs);
    while (active_.load() > 0 && nowMs() < deadline) {
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
  }

 private:
  // 达到上限时最多每 5 秒记一条：正在被垃圾连接刷满时，逐条写日志本身就是一种攻击面。
  void noteRefusal() {
    const unsigned long long now = nowMs();
    bool shouldLog = false;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      ++refused_;
      shouldLog = now - lastRefusalLogMs_ >= 5'000ull;
      if (shouldLog) lastRefusalLogMs_ = now;
    }
    if (shouldLog) {
      logf("connection limit reached (%d active, %d refused), dropping new connections", active_.load(), refused_);
    }
  }

  void serve(BridgeState* state, SOCKET client) {
    handleConnection(state, this, client);
    untrack(client);
    --active_;
  }

  std::mutex mutex_;
  std::set<SOCKET> live_;
  std::atomic<int> active_{0};
  int refused_ = 0;
  unsigned long long lastRefusalLogMs_ = 0;
};

// absolute-form 的请求目标（http://host:port/path）拆出 authority，返回 origin-form 的路径；
// 不是这种写法返回空串。
std::string absoluteForm(std::string_view target, std::string* authority) {
  if (!istartsWith(target, kScheme)) return {};
  const std::string_view rest = target.substr(kScheme.size());
  const size_t slash = rest.find_first_of("/?");
  *authority = std::string(rest.substr(0, slash));
  if (authority->empty() || authority->find_first_of("@#") != std::string::npos) return {};
  if (slash == std::string_view::npos) return "/";
  return rest[slash] == '?' ? "/?" + std::string(rest.substr(slash + 1)) : std::string(rest.substr(slash));
}

bool clientKeepAlive(const MessageHead& request, bool http11) {
  const std::string_view connection = request.get("Connection");
  if (hasToken(connection, "close")) return false;
  return http11 || hasToken(connection, "keep-alive");
}

// 应答已经发出但手机的正文没读完：把它还在发的数据读完再关，免得 RST 让手机收不到应答。
void drainAndClose(Reader* reader) {
  const unsigned long long deadline = nowMs() + kDrainMs;
  size_t total = 0;
  for (;;) {
    const size_t available = reader->pending().size();
    total += available;
    reader->take(available);
    if (total > kDrainLimit || !reader->fill(deadline)) return;
  }
}

// 发给插件服务的请求：origin-form 的目标、插件服务的 Host、摘掉逐跳头与 Origin，正文按长度发。
std::string buildUpstreamRequest(const Target& target, const MessageHead& request, std::string_view forwardTarget,
                                 bool declaredLength, std::string_view body, std::string_view upgradeType) {
  std::string wire;
  wire.reserve(512 + body.size());
  wire += request.method;
  wire += ' ';
  wire += forwardTarget;
  wire += " HTTP/1.1\r\nHost: ";
  wire += authorityOf(target.host, target.port);
  wire += "\r\n";
  for (const Header& header : request.headers) {
    if (iequals(header.name, "Host") || isHopByHopHeader(header.name) || isForwardingHeader(header.name)) continue;
    // 插件服务只接受回环 Host 且拒绝带外域 Origin；正文已经读完，Expect 与长度由这里重新给
    if (iequals(header.name, "Origin") || iequals(header.name, "Expect") || iequals(header.name, "Content-Length")) {
      continue;
    }
    if (namedInConnection(request, header.name)) continue;
    if (iequals(header.name, "User-Agent") && header.value.empty()) continue;
    wire += header.name;
    wire += ": ";
    wire += header.value;
    wire += "\r\n";
  }
  // chunked 的请求体也按长度发，插件服务不必再解分块
  if (declaredLength || !body.empty()) {
    wire += "Content-Length: ";
    wire += std::to_string(body.size());
    wire += "\r\n";
  }
  if (upgradeType.empty()) {
    // 每个请求用一条新连接：不必维护连接池
    wire += "Connection: close\r\n";
  } else {
    wire += "Connection: Upgrade\r\nUpgrade: ";
    wire += upgradeType;
    wire += "\r\n";
  }
  wire += "\r\n";
  wire += body;
  return wire;
}

// 读插件服务的响应头，略过 100 Continue 这类中间响应（101 留给调用方）。
bool readResponseHead(Reader* reader, MessageHead* response) {
  const unsigned long long deadline = nowMs() + kResponseHeadTimeoutMs;
  for (;;) {
    std::string head;
    bool tooLarge = false;
    std::string error;
    if (!reader->readHead(deadline, &head, &tooLarge) || !parseHead(head, true, response, &error)) return false;
    if (response->version != "HTTP/1.0" && response->version != "HTTP/1.1") return false;
    if (response->status / 100 != 1 || response->status == 101) return true;
  }
}

// 把插件服务的应答转给手机；*keepAlive 在正文以连接关闭为界或中途断开时置 false。
bool relayResponse(SOCKET downstream, Reader* upstream, const MessageHead& response, bool http11, bool headOnly,
                   bool* keepAlive) {
  const BodyFraming framing = responseBodyFraming(response, headOnly);
  if (framing.kind == BodyKind::untilClose) *keepAlive = false;
  // HTTP/1.0 的手机不懂 chunked：只转数据，以连接关闭为界
  const bool stripChunking = framing.kind == BodyKind::chunked && !http11;
  if (stripChunking) *keepAlive = false;
  // HEAD、204、304 没有正文：插件服务给的 Content-Length 原样保留
  const bool noBody = framing.kind == BodyKind::none;

  std::string wire = http11 ? "HTTP/1.1 " : "HTTP/1.0 ";
  wire += std::to_string(response.status);
  wire += ' ';
  wire += response.reason;
  wire += "\r\n";
  bool hasDate = false;
  for (const Header& header : response.headers) {
    // 逐跳头与 Connection 点名的头不转给手机；长度信息按下面的实际分帧重写
    if (isHopByHopHeader(header.name) || namedInConnection(response, header.name)) continue;
    if (!noBody && (iequals(header.name, "Content-Length") || iequals(header.name, "Transfer-Encoding"))) continue;
    if (iequals(header.name, "Date")) hasDate = true;
    wire += header.name;
    wire += ": ";
    wire += header.value;
    wire += "\r\n";
  }
  if (framing.kind == BodyKind::length) {
    wire += "Content-Length: " + std::to_string(framing.length) + "\r\n";
  } else if (framing.kind == BodyKind::chunked && !stripChunking) {
    wire += "Transfer-Encoding: chunked\r\n";
  }
  if (!hasDate) wire += "Date: " + httpDate() + "\r\n";
  if (!*keepAlive) {
    wire += "Connection: close\r\n";
  } else if (!http11) {
    wire += "Connection: keep-alive\r\n";
  }
  wire += "\r\n";
  if (!sendAll(downstream, wire)) return false;
  if (noBody) return true;
  switch (framing.kind) {
    case BodyKind::length:
      return relayExact(upstream, downstream, framing.length, kBodyIdleTimeoutMs);
    case BodyKind::chunked:
      return relayChunked(upstream, downstream, stripChunking, kBodyIdleTimeoutMs);
    case BodyKind::untilClose:
      relayUntilClose(upstream, downstream, kBodyIdleTimeoutMs);
      return true;
    default:
      return true;
  }
}

// 一个方向的裸转发：读到多少转多少，直到对端关闭或出错。
void relayRaw(SOCKET from, SOCKET to) {
  char buffer[kIoBuffer];
  for (;;) {
    const int received = recv(from, buffer, sizeof(buffer), 0);
    if (received <= 0) return;
    if (!sendAll(to, buffer, static_cast<size_t>(received))) return;
  }
}

// 升级后的连接（WebSocket）：两个方向各自转发。一端断开时把半关闭传给对端；对端通常随即结束
// （回了关闭帧就关连接），kUpgradeGraceMs 内没动静就把两端都关掉，免得连接一直挂着。
void pipeUpgrade(SOCKET downstream, SOCKET upstreamSocket, std::string_view buffered) {
  std::atomic<int> openDirections{2};
  const auto finishDirection = [&](SOCKET peer) {
    // 先结束的一端负责等另一端；等不到就关掉两端的收发，把阻塞在 recv 里的那个线程唤起来。
    // 这里只 shutdown 不 closesocket：句柄仍归各自的线程，由它们返回时关闭。
    ::shutdown(peer, SD_SEND);
    if (--openDirections != 1) return;
    const unsigned long long deadline = nowMs() + kUpgradeGraceMs;
    while (openDirections.load() == 1 && nowMs() < deadline) {
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    if (openDirections.load() == 1) {
      ::shutdown(downstream, SD_BOTH);
      ::shutdown(upstreamSocket, SD_BOTH);
    }
  };
  std::thread toUpstream([&]() {
    relayRaw(downstream, upstreamSocket);
    finishDirection(upstreamSocket);
  });
  if (!buffered.empty()) sendAll(downstream, buffered);
  relayRaw(upstreamSocket, downstream);
  finishDirection(downstream);
  toUpstream.join();
}

// 把插件服务的 101 应答交回手机，然后双向透传。
void relayUpgrade(SOCKET downstream, SOCKET upstreamSocket, Reader* upstream, const MessageHead& response) {
  std::string wire = "HTTP/1.1 101 Switching Protocols\r\n";
  for (const Header& header : response.headers) {
    if (isHopByHopHeader(header.name) || namedInConnection(response, header.name)) continue;
    if (iequals(header.name, "Content-Length")) continue;
    wire += header.name;
    wire += ": ";
    wire += header.value;
    wire += "\r\n";
  }
  wire += "Connection: Upgrade\r\nUpgrade: " + std::string(response.get("Upgrade")) + "\r\n\r\n";
  if (!sendAll(downstream, wire)) return;
  // 响应头之后可能已经跟着来了几帧，先交出去
  const std::string buffered(upstream->take(upstream->pending().size()));
  pipeUpgrade(downstream, upstreamSocket, buffered);
}

// 把一个请求转给插件服务并把应答交回手机；返回这条连接是否还能服务下一个请求。
bool forwardRequest(const BridgeState* state, ConnectionTable* table, SOCKET downstream, const MessageHead& request,
                    std::string_view forwardTarget, const std::string& body, bool declaredLength,
                    std::string_view upgradeType, bool http11, bool headOnly, bool keepAlive) {
  Socket upstream;
  std::string error;
  bool reuse = keepAlive;
  // 插件服务不可达（停止或重启中）：页面显示连接中断并自动重试
  if (!dial(state->target, kDialTimeoutMs, &upstream, &error)) {
    sendReply(downstream, http11, 502, "Bad Gateway", "", {}, keepAlive, headOnly);
    return reuse;
  }
  table->track(upstream.get());
  Reader reader(upstream.get());
  MessageHead response;
  bool connected = sendAll(upstream.get(), buildUpstreamRequest(state->target, request, forwardTarget, declaredLength,
                                                                body, upgradeType));
  connected = connected && readResponseHead(&reader, &response);
  if (connected && response.status == 101) {
    if (!upgradeType.empty() && hasToken(response.get("Connection"), "Upgrade") && !response.get("Upgrade").empty()) {
      relayUpgrade(downstream, upstream.get(), &reader, response);
    } else {
      sendReply(downstream, true, 502, "Bad Gateway", "", {}, false, false);
    }
    reuse = false;
  } else if (!connected) {
    sendReply(downstream, http11, 502, "Bad Gateway", "", {}, keepAlive, headOnly);
  } else if (!relayResponse(downstream, &reader, response, http11, headOnly, &reuse)) {
    reuse = false;
  }
  table->untrack(upstream.get());
  return reuse;
}

// 手机一条连接的整个生命周期：可以连续服务多个请求（keep-alive），返回时连接关闭。
void handleConnection(BridgeState* state, ConnectionTable* table, SOCKET downstream) {
  Socket client(downstream);
  Reader reader(downstream);
  // 解析不出 HTTP 版本的请求按 1.1 应答
  bool http11 = true;
  for (;;) {
    // 两个请求之间允许的空闲时间
    if (!reader.fill(nowMs() + kIdleTimeoutMs)) return;
    std::string head;
    bool tooLarge = false;
    if (!reader.readHead(nowMs() + kHeadTimeoutMs, &head, &tooLarge)) {
      if (tooLarge) {
        sendReply(downstream, true, 431, "Request Header Fields Too Large", "431 request header fields too large\n",
                  kPlainText, false, false);
      }
      return;
    }
    MessageHead request;
    std::string parseError;
    const auto reject = [&](int status, const char* reason, std::string_view text) {
      sendReply(downstream, true, status, reason, std::string(text) + "\n", kPlainText, false, false);
    };
    if (!parseHead(head, false, &request, &parseError)) {
      reject(400, "Bad Request", parseError);
      return;
    }
    if (request.version != "HTTP/1.0" && request.version != "HTTP/1.1") {
      reject(505, "HTTP Version Not Supported", "HTTP Version Not Supported");
      return;
    }
    http11 = request.version == "HTTP/1.1";
    if (http11 && !request.has("Host")) {
      reject(400, "Bad Request", "missing required Host header");
      return;
    }
    if (request.count("Host") > 1) {
      reject(400, "Bad Request", "too many Host headers");
      return;
    }
    std::string authority;
    std::string_view hostHeader = request.get("Host");
    if (!isValidHostHeader(hostHeader)) {
      reject(400, "Bad Request", "malformed Host header");
      return;
    }
    if (request.target == "*") {
      // 同 Go 的服务器：OPTIONS * 由桥接程序自己应答，不转发，也不看 Host
      const bool options = http11 && iequals(request.method, "OPTIONS");
      const bool keepAlive = options && clientKeepAlive(request, http11);
      sendReply(downstream, http11, options ? 200 : 400, options ? "OK" : "Bad Request",
                options ? std::string_view() : std::string_view("malformed HTTP request\n"),
                options ? std::string_view() : kPlainText, keepAlive, false);
      if (!keepAlive) return;
      continue;
    }
    // 请求目标：origin-form（/path?query）或 absolute-form（http://host/path），后者以它自带的 authority 为准
    std::string forwardTarget = request.target;
    if (!forwardTarget.empty() && forwardTarget.front() != '/') {
      forwardTarget = absoluteForm(request.target, &authority);
      if (forwardTarget.empty()) {
        reject(400, "Bad Request", "malformed HTTP request");
        return;
      }
      hostHeader = authority;
    }

    BodyFraming framing;
    if (!requestBodyFraming(request, &framing)) {
      // 两种分帧同时出现时无法确定边界：请求走私的常见入口，直接拒绝
      reject(400, "Bad Request", "ambiguous request body framing (Content-Length and Transfer-Encoding)");
      return;
    }
    const bool headOnly = iequals(request.method, "HEAD");
    // 正文读完之前应答的请求不复用连接，除非它本来就没有正文
    bool keepAlive = clientKeepAlive(request, http11) && framing.kind == BodyKind::none;
    const auto answer = [&](int status, const char* reason, std::string_view text, std::string_view contentType) {
      sendReply(downstream, http11, status, reason, text, contentType, keepAlive, headOnly);
      if (framing.kind != BodyKind::none) {
        drainAndClose(&reader);
        keepAlive = false;
      }
    };

    // Host / Origin 两道门先算出来：转发要用，诊断端点同样要过。
    // 本函数原先在两道门之前就应答 /__info，只看 TCP 对端是否回环——于是把域名 rebinding 到
    // 127.0.0.1 的网页发 `GET /__info` + `Host: evil.example` 就能拿到含插件回环端口的诊断信息，
    // 与文件头和 README 写的「只回应本机的诊断请求」不符。
    const std::vector<std::string> allowed = state->allowed();
    const bool hostOk = hostAllowed(hostHeader, allowed);
    const bool originOk = sameOrigin(request.get("Origin"), hostHeader);

    // 诊断端点只认解码后恰好是 /__info 的路径；/__/ 的其它写法（含 /__info/）一律落到下面按 /__ 拒绝
    if (requestPath(forwardTarget) == "/__info") {
      // 本机回环对端、Host 指向本机、同源三项全过才给；其余按「不存在」处理，不透露这里有桥接
      if (infoAllowed(isLoopbackPeer(downstream), hostOk, originOk)) {
        const std::string body = reportJson(state->snapshot()) + "\n";
        std::string wire = http11 ? "HTTP/1.1 200 OK\r\n" : "HTTP/1.0 200 OK\r\n";
        wire += "Content-Type: ";
        wire += kJson;
        wire += "\r\nCache-Control: no-store\r\nDate: ";
        wire += httpDate();
        wire += "\r\n";
        if (!keepAlive) wire += "Connection: close\r\n";
        wire += "Content-Length: " + std::to_string(body.size()) + "\r\n\r\n";
        sendAll(downstream, wire);
        if (!headOnly) sendAll(downstream, body);
      } else {
        answer(404, "Not Found", "404 page not found\n", kPlainText);
      }
      if (framing.kind != BodyKind::none) {
        drainAndClose(&reader);
        return;
      }
      if (!keepAlive) return;
      continue;
    }

    // Host 不对、跨站、/__ 路径：在转发之前拒掉
    bool refused = false;
    if (!hostOk) {
      answer(403, "Forbidden", "forbidden host\n", kPlainText);
      refused = true;
    } else if (!originOk) {
      answer(403, "Forbidden", "cross-origin request refused\n", kPlainText);
      refused = true;
    } else if (isBridgePath(forwardTarget)) {
      answer(404, "Not Found", "404 page not found\n", kPlainText);
      refused = true;
    }
    if (refused) {
      if (!keepAlive) return;
      continue;
    }

    std::string body;
    if (framing.kind == BodyKind::length && framing.length > kBodyLimit) {
      answer(502, "Bad Gateway", "", {});
      return;
    }
    if (framing.kind != BodyKind::none) {
      // 手机可能等 100 Continue 才发正文
      if (http11 && iequals(request.get("Expect"), "100-continue")) {
        sendAll(downstream, "HTTP/1.1 100 Continue\r\n\r\n");
      }
      bool overLimit = false;
      const bool complete = framing.kind == BodyKind::length
                                ? reader.readToIdle(kBodyIdleTimeoutMs, framing.length, &body)
                                : readChunkedRequest(&reader, &body, kBodyLimit, &overLimit, kBodyIdleTimeoutMs);
      if (overLimit) {
        answer(502, "Bad Gateway", "", {});
        return;
      }
      if (!complete) {
        // 行读超限是明确的协议错误，值得回一句；其余 eof_ 情形是对端提前关断或空闲超时，直接收尾
        if (!reader.atEof() || reader.lineTooLong()) reject(400, "Bad Request", "bad chunked encoding");
        return;
      }
    }
    keepAlive = clientKeepAlive(request, http11);
    const auto reply = [&](int status, const char* reason, std::string_view text, std::string_view contentType) {
      sendReply(downstream, http11, status, reason, text, contentType, keepAlive, headOnly);
    };
    if (iequals(request.method, "CONNECT")) {
      // 不做隧道，同 Go 版回 502
      reply(502, "Bad Gateway", "", {});
      if (!keepAlive) return;
      continue;
    }

    // Connection: Upgrade 且 Upgrade 非空才是升级请求（WebSocket）；协议名必须可打印
    std::string_view upgradeType = trim(request.get("Upgrade"));
    bool printable = true;
    for (const char c : upgradeType) printable = printable && c >= 0x20 && c <= 0x7e;
    if (hasToken(request.get("Connection"), "Upgrade") && !printable) {
      reply(502, "Bad Gateway", "", {});
      if (!keepAlive) return;
      continue;
    }
    if (!hasToken(request.get("Connection"), "Upgrade") || upgradeType.empty()) upgradeType = {};

    if (!forwardRequest(state, table, downstream, request, forwardTarget, body, framing.kind != BodyKind::none,
                        upgradeType, http11, headOnly, keepAlive)) {
      return;
    }
    if (!keepAlive) return;
  }
}

// POST /__bridge-report；插件服务不回 200 就算失败。
bool sendReport(const BridgeState* state, std::string* error) {
  const ReportSnapshot snapshot = state->snapshot();
  const std::string body = reportJson(snapshot);
  Socket upstream;
  std::string dialError;
  if (!dial(state->target, kReportTimeoutMs, &upstream, &dialError)) {
    *error = dialError;
    return false;
  }
  std::string wire = "POST /__bridge-report HTTP/1.1\r\nHost: ";
  wire += authorityOf(state->target.host, state->target.port);
  wire += "\r\nUser-Agent: echo-remote-win-bridge/";
  wire += kVersion;
  wire += "\r\nContent-Type: application/json\r\nContent-Length: " + std::to_string(body.size()) +
          "\r\nConnection: close\r\n\r\n" + body;
  Reader reader(upstream.get());
  std::string line;
  if (!sendAll(upstream.get(), wire) || !reader.readRawLine(nowMs() + kReportTimeoutMs, &line)) {
    *error = "no response within " + std::to_string(kReportTimeoutMs / 1000) + "s";
    return false;
  }
  const std::string_view status = trim(stripLineEnd(line));
  const size_t first = status.find(' ');
  const size_t second = first == std::string_view::npos ? std::string_view::npos : status.find(' ', first + 1);
  const std::string_view code = first == std::string_view::npos ? std::string_view() : status.substr(first + 1, second - first - 1);
  if (code != "200") {
    *error = "plugin server answered " + std::string(status);
    return false;
  }
  return true;
}

// 首次上报每秒重试，最多 kFirstReportRetries 次；之后每 30 秒一次，连续 3 次失败返回 kExitUpstream。
int reportLoop(BridgeState* state, const StopFlag& stop) {
  const std::string what = "POST " + state->target.url + "/__bridge-report";
  bool first = true;
  int attempts = 0;
  for (;;) {
    state->refreshAddresses();
    std::string error;
    if (sendReport(state, &error)) break;
    if (stop.requested()) return 0;
    ++attempts;
    // 首轮也要有尽头：--target 上根本没人应答时（插件服务没起来、宿主没杀掉上一轮进程、
    // target 串对不上），无限重试会让进程常驻占着端口，面板却显示服务在跑，
    // 局域网请求全部拿到 502，用户再点启动只会撞到「端口被占用」。
    if (!firstReportShouldRetry(attempts)) {
      logf("plugin server never accepted the first report: %s: %s", what.c_str(), error.c_str());
      return kExitUpstream;
    }
    if (first) {
      logf("waiting for plugin server: %s: %s", what.c_str(), error.c_str());
      first = false;
    }
    if (stop.wait(kReportRetryMs)) return 0;
  }
  int failures = 0;
  for (;;) {
    if (stop.wait(kReportIntervalMs)) return 0;
    state->refreshAddresses();
    std::string error;
    if (sendReport(state, &error)) {
      failures = 0;
      continue;
    }
    // 连续几次联系不上插件服务：退出让出端口，面板按退出码提示原因
    if (++failures >= kReportFailures) {
      logf("plugin server unreachable: %s: %s", what.c_str(), error.c_str());
      return kExitUpstream;
    }
  }
}

}  // namespace

std::vector<std::string> collectAddresses() {
  AddressGroups groups;
  groups.primary = findPrimaryAddress();
  // 只要 IPv4：桥接只在 0.0.0.0 上监听
  ULONG size = 8 * 1024;
  std::vector<uint8_t> buffer(size);
  auto* adapters = reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buffer.data());
  const ULONG flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
  ULONG result = GetAdaptersAddresses(AF_INET, flags, nullptr, adapters, &size);
  if (result == ERROR_BUFFER_OVERFLOW) {
    buffer.resize(size);
    adapters = reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buffer.data());
    result = GetAdaptersAddresses(AF_INET, flags, nullptr, adapters, &size);
  }
  if (result == NO_ERROR) {
    for (auto* adapter = adapters; adapter != nullptr; adapter = adapter->Next) {
      if (adapter->OperStatus != IfOperStatusUp || !isPhysicalAdapter(adapter->IfIndex)) continue;
      for (auto* unicast = adapter->FirstUnicastAddress; unicast != nullptr; unicast = unicast->Next) {
        const sockaddr* address = unicast->Address.lpSockaddr;
        if (address->sa_family != AF_INET) continue;
        const std::string ip = formatIpv4(
            reinterpret_cast<const uint8_t*>(&reinterpret_cast<const sockaddr_in*>(address)->sin_addr));
        switch (bucketOf(ip)) {
          case Bucket::private4:
            groups.private4.push_back(ip);
            break;
          case Bucket::others4:
            groups.others4.push_back(ip);
            break;
          default:
            // 回环、链路本地、组播等地址对手机没有意义
            break;
        }
      }
    }
  }
  std::sort(groups.private4.begin(), groups.private4.end());
  std::sort(groups.others4.begin(), groups.others4.end());
  return orderAddresses(groups);
}

void logf(const char* format, ...) {
  char message[2048];
  va_list args;
  va_start(args, format);
  std::vsnprintf(message, sizeof(message), format, args);
  va_end(args);
  SYSTEMTIME now{};
  GetLocalTime(&now);
  std::fprintf(stderr, "echo-remote-win-bridge: %04u/%02u/%02u %02u:%02u:%02u %s\n", unsigned(now.wYear),
               unsigned(now.wMonth), unsigned(now.wDay), unsigned(now.wHour), unsigned(now.wMinute),
               unsigned(now.wSecond), message);
}

int runBridge(const Config& config) {
  BridgeState state;
  state.target = config.target;
  Socket listener;
  std::string error;
  if (!listenOn(config.listen, &state.listen, &state.port, &listener, &error)) {
    logf("cannot listen on %s: %s", config.listen.c_str(), error.c_str());
    return kExitListen;
  }
  state.refreshAddresses();
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    // 没有任何可用地址时手机无从访问，启动没有意义。
    // 这不是参数错误：断网、飞行模式、只有虚拟网卡都会走到这里，用独立退出码让面板说清原因。
    if (state.ips.empty()) {
      logf("no usable network interface address");
      return kExitNoAddress;
    }
    logf("listening on %s, proxying to %s, addresses %s", state.listen.c_str(), state.target.url.c_str(),
         formatList(state.ips).c_str());
  }

  StopFlag stop;
  // Ctrl+C / 关闭控制台：通知各处收尾，正常退出码 0
  if (stop.valid()) {
    g_stopFlag = &stop;
    SetConsoleCtrlHandler(consoleHandler, TRUE);
  }
  ConnectionTable table;
  std::atomic<int> exitCode{0};
  std::thread reporter([&]() {
    const int code = reportLoop(&state, stop);
    if (code != 0) {
      exitCode.store(code);
      stop.set();
    }
  });
  while (!stop.requested()) {
    if (!waitReadable(listener.get(), 200)) continue;
    const SOCKET client = accept(listener.get(), nullptr, nullptr);
    if (client == INVALID_SOCKET) continue;
    setNoDelay(client);
    // 手机锁屏、切网、进电梯时往往不发 FIN/RST，两端都开保活才能把失联的连接线程收回来
    setKeepAlive(client);
    if (!table.spawn(&state, client)) {
      // 连接数已满：立刻关掉，不建线程、不把这条连接挂在那里
      closesocket(client);
    }
  }
  listener.close();
  table.interruptAll();
  reporter.join();
  table.waitIdle(5'000);
  g_stopFlag = nullptr;
  SetConsoleCtrlHandler(consoleHandler, FALSE);
  return exitCode.load();
}

}  // namespace bridge

// echo-remote-win 桥接程序的单元测试。
//
// 只测不碰网络的纯函数，外加本机地址收集的不变量；转发与 WebSocket 透传属于对外行为，
// 由 tests/echo-remote-win.test.mjs 拉起真实的 exe 做黑盒断言。
// 由 bridge-src/build.ps1 编译成独立的测试程序并在构建前运行，不进发布的 exe。

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <winsock2.h>

#include <cstdio>
#include <set>
#include <string>
#include <vector>

#include "bridge.hpp"

namespace {

int g_checks = 0;
int g_failures = 0;

void check(bool condition, const char* expression, int line) {
  ++g_checks;
  if (condition) return;
  ++g_failures;
  std::printf("  FAIL (line %d): %s\n", line, expression);
}

#define CHECK(condition) check((condition), #condition, __LINE__)

void checkEqual(const std::string& actual, const std::string& expected, const char* what, int line) {
  ++g_checks;
  if (actual == expected) return;
  ++g_failures;
  std::printf("  FAIL (line %d): %s = \"%s\", want \"%s\"\n", line, what, actual.c_str(), expected.c_str());
}

void checkEqual(const std::vector<std::string>& actual, const std::vector<std::string>& expected, const char* what,
                int line) {
  ++g_checks;
  if (actual == expected) return;
  ++g_failures;
  std::string got;
  std::string want;
  for (const std::string& item : actual) got += item + " ";
  for (const std::string& item : expected) want += item + " ";
  std::printf("  FAIL (line %d): %s = [%s], want [%s]\n", line, what, got.c_str(), want.c_str());
}

#define CHECK_EQ(actual, expected) checkEqual((actual), (expected), #actual, __LINE__)

const std::vector<std::string> kAllowed = {"192.168.6.142", "172.24.64.1", "127.0.0.1", "::1"};

// ---------- 命令行 ----------

void testListen() {
  std::string listen;
  CHECK(bridge::normalizeListen("1987", &listen));
  CHECK_EQ(listen, "0.0.0.0:1987");
  CHECK(bridge::normalizeListen("0.0.0.0:1987", &listen));
  CHECK_EQ(listen, "0.0.0.0:1987");
  CHECK(bridge::normalizeListen("127.0.0.1:0", &listen));
  CHECK_EQ(listen, "127.0.0.1:0");
  CHECK(bridge::normalizeListen("[::1]:1987", &listen));
  CHECK_EQ(listen, "[::1]:1987");
  CHECK(bridge::normalizeListen(":1987", &listen));
  CHECK_EQ(listen, ":1987");
  for (const char* bad : {"", "0", "abc", "99999", "1987x", "::1", "[::1]", "0.0.0.0"}) {
    CHECK(!bridge::normalizeListen(bad, &listen));
  }

  uint16_t port = 0;
  CHECK(bridge::parsePort("1", &port) && port == 1);
  CHECK(bridge::parsePort("65535", &port) && port == 65535);
  CHECK(bridge::parsePort("00080", &port) && port == 80);
  for (const char* bad : {"", "0", "65536", "123456", "-1", "80 ", "8 0", "80x"}) {
    CHECK(!bridge::parsePort(bad, &port));
  }
}

void testTarget() {
  bridge::Target target;
  CHECK(bridge::parseTarget("http://127.0.0.1:54321", &target));
  CHECK_EQ(target.host, "127.0.0.1");
  CHECK(target.port == 54321);
  CHECK_EQ(target.url, "http://127.0.0.1:54321");
  // 整个 127/8 都是回环；scheme 不分大小写，写法统一成小写 http
  CHECK(bridge::parseTarget("http://127.0.0.2:80", &target));
  CHECK_EQ(target.url, "http://127.0.0.2:80");
  CHECK(bridge::parseTarget("HTTP://[::1]:8080", &target));
  CHECK_EQ(target.host, "::1");
  CHECK_EQ(target.url, "http://[::1]:8080");
  CHECK(bridge::parseTarget("http://[0:0:0:0:0:0:0:1]:80", &target));
  CHECK_EQ(target.url, "http://[::1]:80");
  for (const char* bad : {"",
                          "http://example.com:80",
                          "http://localhost:80",
                          "https://127.0.0.1:80",
                          "http://192.168.6.142:80",
                          "http://0.0.0.0:80",
                          "http://[::2]:80",
                          "http://127.0.0.1",
                          "http://127.0.0.1:0",
                          "http://127.0.0.1:99999",
                          "http://127.0.0.1:80/",
                          "http://127.0.0.1:80/api",
                          "http://127.0.0.1:80?x=1",
                          "http://127.0.0.1:80#x",
                          "http://user@127.0.0.1:80",
                          "http://user:pass@127.0.0.1:80",
                          "http://127.0.0.1:80@evil.example",
                          "127.0.0.1:80",
                          "http://::1:80",
                          "http://127.0.0.1:80:90"}) {
    CHECK(!bridge::parseTarget(bad, &target));
  }
}

// ---------- 地址 ----------

void testCanonicalIp() {
  CHECK_EQ(bridge::canonicalIp("192.168.6.142"), "192.168.6.142");
  CHECK_EQ(bridge::canonicalIp("010.1.1.1"), "");
  CHECK_EQ(bridge::canonicalIp("1.2.3.256"), "");
  CHECK_EQ(bridge::canonicalIp("1.2.3"), "");
  CHECK_EQ(bridge::canonicalIp("1.2.3.4.5"), "");
  // RFC 5952：最长的一段 0 压成 ::，单组 0 保留，并列取左边，小写不补零
  CHECK_EQ(bridge::canonicalIp("2409:8a20:fe2:c580:0:0:0:4c4"), "2409:8a20:fe2:c580::4c4");
  CHECK_EQ(bridge::canonicalIp("2409:8A20:0FE2:0C58:0000:0000:0000:04C4"), "2409:8a20:fe2:c58::4c4");
  CHECK_EQ(bridge::canonicalIp("fd48:2e5a:815c:0:901:aa14:a8c6:e76b"), "fd48:2e5a:815c:0:901:aa14:a8c6:e76b");
  CHECK_EQ(bridge::canonicalIp("2409:8a20::"), "2409:8a20::");
  CHECK_EQ(bridge::canonicalIp("::2409:8a20"), "::2409:8a20");
  CHECK_EQ(bridge::canonicalIp("::"), "::");
  CHECK_EQ(bridge::canonicalIp("::1"), "::1");
  CHECK_EQ(bridge::canonicalIp("1:0:0:2:0:0:0:3"), "1:0:0:2::3");
  // 两段一样长时压左边那段
  CHECK_EQ(bridge::canonicalIp("1:0:0:2:0:0:3:4"), "1::2:0:0:3:4");
  CHECK_EQ(bridge::canonicalIp("[::1]"), "::1");
  // IPv4 映射地址写成点分十进制，同 Go
  CHECK_EQ(bridge::canonicalIp("::ffff:192.168.1.1"), "192.168.1.1");
  CHECK_EQ(bridge::canonicalIp("::ffff:c0a8:101"), "192.168.1.1");
  for (const char* bad : {"", "192.168.6", "192.168.6.142.1", "fe80::1%eth0", "fe80:::1", "localhost", "1::2::3",
                          "12345::", "::ffff:192.168.1.256", "gg::1"}) {
    CHECK_EQ(bridge::canonicalIp(bad), "");
  }
}

void testBuckets() {
  const auto bucket = [](const char* ip) { return bridge::bucketOf(bridge::canonicalIp(ip)); };
  CHECK(bucket("192.168.6.142") == bridge::Bucket::private4);
  CHECK(bucket("10.0.0.2") == bridge::Bucket::private4);
  CHECK(bucket("172.16.0.1") == bridge::Bucket::private4);
  CHECK(bucket("172.31.255.255") == bridge::Bucket::private4);
  CHECK(bucket("172.32.0.1") == bridge::Bucket::others4);
  CHECK(bucket("172.15.255.255") == bridge::Bucket::others4);
  CHECK(bucket("8.8.8.8") == bridge::Bucket::others4);
  for (const char* excluded : {"127.0.0.1", "127.8.8.8", "0.0.0.0", "169.254.1.1", "224.0.0.1", "239.255.255.255",
                               "255.255.255.255", "::", "::1", "fe80::1", "ff02::1", "not an ip"}) {
    CHECK(bucket(excluded) == bridge::Bucket::excluded);
  }
  // 桥接只在 IPv4 上监听：IPv6 地址（公网、ULA、站点本地）一律不收
  for (const char* v6 : {"fec0::", "fd48::1", "2409:8a20::1"}) {
    CHECK(bucket(v6) == bridge::Bucket::excluded);
  }
}

void testOrderAddresses() {
  // 另一张网卡的 172.x 字典序小于默认路由网卡的 192.168.x：全局排序会把它排到最前（移植自 Go 版的单测）
  bridge::AddressGroups groups;
  groups.primary = "192.168.6.142";
  groups.private4 = {"172.24.64.1", "192.168.6.142"};
  CHECK_EQ(bridge::orderAddresses(groups), (std::vector<std::string>{"192.168.6.142", "172.24.64.1"}));

  // 默认路由走了没被收集的虚拟网卡（如 VPN）：那个地址不在列表里，不能排第一
  bridge::AddressGroups vpnPrimary;
  vpnPrimary.primary = "10.8.0.6";
  vpnPrimary.private4 = {"192.168.6.142"};
  CHECK_EQ(bridge::orderAddresses(vpnPrimary), std::vector<std::string>{"192.168.6.142"});

  bridge::AddressGroups dedupe;
  dedupe.primary = "10.0.0.2";
  dedupe.private4 = {"10.0.0.1", "10.0.0.2"};
  CHECK_EQ(bridge::orderAddresses(dedupe), (std::vector<std::string>{"10.0.0.2", "10.0.0.1"}));

  // 没有默认路由（primary 为空）时不留空地址，也不凭空产生条目
  bridge::AddressGroups empty;
  CHECK_EQ(bridge::orderAddresses(empty), std::vector<std::string>());
  bridge::AddressGroups noPrimary;
  noPrimary.private4 = {"10.0.0.1"};
  noPrimary.others4 = {"8.8.8.8"};
  CHECK_EQ(bridge::orderAddresses(noPrimary), (std::vector<std::string>{"10.0.0.1", "8.8.8.8"}));
  // 默认路由网卡的公网 IPv4（如光猫直连）排第一，排在私网地址之前
  bridge::AddressGroups publicPrimary;
  publicPrimary.primary = "8.8.8.8";
  publicPrimary.private4 = {"10.0.0.1"};
  publicPrimary.others4 = {"8.8.8.8"};
  CHECK_EQ(bridge::orderAddresses(publicPrimary), (std::vector<std::string>{"8.8.8.8", "10.0.0.1"}));
}

// 本机地址随环境变化，只能断言不变量：全是物理网卡的 IPv4、无重复、不含对手机无意义的地址、组间有序。
void testCollectedAddresses() {
  const std::vector<std::string> ips = bridge::collectAddresses();
  std::set<std::string> seen;
  bridge::Bucket previous = bridge::Bucket::private4;
  for (size_t i = 0; i < ips.size(); ++i) {
    const std::string& ip = ips[i];
    CHECK(!ip.empty() && ip.find(':') == std::string::npos);
    CHECK(seen.insert(ip).second);
    const bridge::Bucket bucket = bridge::bucketOf(ip);
    CHECK(bucket != bridge::Bucket::excluded);
    // 第一项可以是默认路由的 IPv4（私网或公网），其余必须按「私网 IPv4、其它 IPv4」排列
    if (i != 0) CHECK(bucket >= previous);
    previous = bucket;
    CHECK_EQ(bridge::canonicalIp(ip), ip);
  }
}

// ---------- 请求语义 ----------

void testHostAllowed() {
  for (const char* allowed : {"192.168.6.142:1987", "192.168.6.142", "localhost:1987", "localhost", "127.0.0.1:1987",
                              "127.0.0.1", "[::1]:1987", "::1", "[::ffff:192.168.6.142]:1987"}) {
    CHECK(bridge::hostAllowed(allowed, kAllowed));
  }
  // 不解析主机名：指向本机的外部域名、大小写不同的 localhost 都不行
  for (const char* refused : {"192.168.6.143", "192.168.6.1420", "Localhost:1987", "localhost.evil.example:1987",
                              "8.8.8.8", "0.0.0.0:1987", "", "evil.example", "[::2]:1987", "fe80::1"}) {
    CHECK(!bridge::hostAllowed(refused, kAllowed));
  }
}

void testSameOrigin() {
  CHECK(bridge::sameOrigin("", "127.0.0.1:1987"));
  CHECK(bridge::sameOrigin("http://127.0.0.1:1987", "127.0.0.1:1987"));
  CHECK(bridge::sameOrigin("HTTP://127.0.0.1:1987", "127.0.0.1:1987"));
  CHECK(bridge::sameOrigin("http://localhost:1987", "localhost:1987"));
  CHECK(!bridge::sameOrigin("http://127.0.0.1:1988", "127.0.0.1:1987"));
  CHECK(!bridge::sameOrigin("https://127.0.0.1:1987", "127.0.0.1:1987"));
  CHECK(!bridge::sameOrigin("http://localhost:1987", "127.0.0.1:1987"));
  CHECK(!bridge::sameOrigin("http://127.0.0.1:1987/", "127.0.0.1:1987"));
  CHECK(!bridge::sameOrigin("null", "127.0.0.1:1987"));
}

void testPaths() {
  // 诊断端点只认解码后恰好是 /__info 的路径：末尾多一个斜杠、带相对段都不算
  CHECK_EQ(bridge::requestPath("/__info?x=1"), "/__info");
  CHECK_EQ(bridge::requestPath("http://127.0.0.1:1987/__info#y"), "/__info");
  CHECK_EQ(bridge::requestPath("/%5F%5Finfo"), "/__info");
  CHECK_EQ(bridge::requestPath("/__info/"), "/__info/");
  CHECK_EQ(bridge::requestPath("/__info/."), "/__info/.");
  CHECK_EQ(bridge::requestPath("/x/../__info"), "/x/../__info");
  CHECK_EQ(bridge::requestPath("http://127.0.0.1:1987"), "/");

  CHECK_EQ(bridge::normalizedPath("/"), "/");
  CHECK_EQ(bridge::normalizedPath("/api/state?x=1#y"), "/api/state");
  CHECK_EQ(bridge::normalizedPath("/a/./b/../c"), "/a/c");
  CHECK_EQ(bridge::normalizedPath("/../../.."), "/");
  CHECK_EQ(bridge::normalizedPath("//a///b/"), "/a/b");
  CHECK_EQ(bridge::normalizedPath("/%61pi/st%61te"), "/api/state");
  CHECK_EQ(bridge::normalizedPath("http://127.0.0.1:1987/api/state?x=1"), "/api/state");
  CHECK_EQ(bridge::normalizedPath("/x%2F..%2F__bridge-report"), "/__bridge-report");
  CHECK_EQ(bridge::normalizedPath("/%5F%5Finfo"), "/__info");

  for (const char* blocked : {"/__bridge-report", "/__info", "/__info/", "/__x", "/%5F%5Fbridge-report", "/_%5Finfo",
                              "/x/../__info", "/__x/..", "/%2F__info", "/x%2F..%2F__bridge-report", "/a/..%2F__info"}) {
    CHECK(bridge::isBridgePath(blocked));
  }
  for (const char* forwarded : {"/", "/api/state", "/api/__info", "/api/bridge-report", "/x/..", "/a/b/../../c"}) {
    CHECK(!bridge::isBridgePath(forwarded));
  }
}

// ---------- HTTP 报文头 ----------

bridge::MessageHead parseRequest(const std::string& head) {
  bridge::MessageHead message;
  std::string error;
  CHECK(bridge::parseHead(head, false, &message, &error));
  return message;
}

bridge::MessageHead parseResponse(const std::string& head) {
  bridge::MessageHead message;
  std::string error;
  CHECK(bridge::parseHead(head, true, &message, &error));
  return message;
}

void testParseHead() {
  const bridge::MessageHead request = parseRequest(
      "GET /api/state?x=1 HTTP/1.1\r\nHost: 127.0.0.1:1987\r\nOrigin: http://127.0.0.1:1987\r\nX-Multi: a\r\n"
      "x-multi: b\r\nConnection: keep-alive, Upgrade\r\nX-Fold: first\r\n second\r\nEmpty:\r\n");
  CHECK_EQ(request.method, "GET");
  CHECK_EQ(request.target, "/api/state?x=1");
  CHECK_EQ(request.version, "HTTP/1.1");
  CHECK_EQ(std::string(request.get("HOST")), "127.0.0.1:1987");
  CHECK_EQ(std::string(request.get("x-multi")), "a");
  CHECK(request.count("X-Multi") == 2);
  CHECK_EQ(std::string(request.get("x-fold")), "first second");
  CHECK(request.has("Empty") && request.get("Empty").empty());
  CHECK(!request.has("Missing"));
  CHECK(request.headers.size() == 7);

  bridge::MessageHead response = parseResponse("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n");
  CHECK(response.status == 200);
  CHECK_EQ(response.reason, "OK");
  CHECK_EQ(response.version, "HTTP/1.1");
  response = parseResponse("HTTP/1.0 204\r\n");
  CHECK(response.status == 204 && response.reason.empty());
  response = parseResponse("HTTP/1.1 500");
  CHECK(response.status == 500 && response.reason.empty());

  bridge::MessageHead message;
  std::string error;
  for (const char* bad : {"",
                          "\r\n\r\n",
                          "GET\r\nHost: x\r\n",
                          "GET /x\r\n",
                          "GE=T / HTTP/1.1\r\n",
                          "GET  /x HTTP/1.1\r\n",
                          "GET /x HTTP/1.1 extra\r\n",
                          "GET /x HTTP/x\r\n",
                          "GET /x http/1.1\r\n",
                          "GET /x HTTP/11\r\n",
                          "GET /x HTTP/1.1\r\nBad Header: v\r\n",
                          "GET /x HTTP/1.1\r\n novalue\r\n",
                          "GET /x HTTP/1.1\r\nX:\x01y\r\n"}) {
    CHECK(!bridge::parseHead(bad, false, &message, &error));
  }
  for (const char* bad : {"200 OK\r\n", "HTTP/1.1 OK\r\n", "HTTP/1.1 20 OK\r\n", "HTTP/1.1 2000 OK\r\n", "HTTP/x 200\r\n"}) {
    CHECK(!bridge::parseHead(bad, true, &message, &error));
  }
  // 版本号形态合法但不是 1.x：解析交给调用方决定应答（505）
  CHECK(bridge::parseHead("GET /x HTTP/2.0\r\n", false, &message, &error));
  // 只用 LF 的行尾同样接受（同 Go 的 textproto）
  CHECK(bridge::parseHead("GET /x HTTP/1.1\nHost: x\n", false, &message, &error));
  CHECK_EQ(std::string(message.get("host")), "x");
}

void testTokensAndHeaders() {
  CHECK(bridge::hasToken("keep-alive, Upgrade", "upgrade"));
  CHECK(bridge::hasToken("keep-alive,Upgrade", "Upgrade"));
  CHECK(bridge::hasToken(" close ", "close"));
  CHECK(!bridge::hasToken("keep-alive", "upgrade"));
  CHECK(!bridge::hasToken("", "close"));
  CHECK(!bridge::hasToken("close", "clo"));
  for (const char* hop : {"Connection", "proxy-connection", "KEEP-ALIVE", "Proxy-Authenticate", "Proxy-Authorization",
                          "Te", "Trailer", "Transfer-Encoding", "Upgrade"}) {
    CHECK(bridge::isHopByHopHeader(hop));
  }
  for (const char* endToEnd : {"Content-Length", "Set-Cookie", "Content-Type", "X-Custom", "Host"}) {
    CHECK(!bridge::isHopByHopHeader(endToEnd));
  }
}

void testFraming() {
  bridge::BodyFraming framing;
  CHECK(bridge::requestBodyFraming(parseRequest("POST /x HTTP/1.1\r\nContent-Length: 5\r\n"), &framing));
  CHECK(framing.kind == bridge::BodyKind::length && framing.length == 5);
  CHECK(bridge::requestBodyFraming(parseRequest("POST /x HTTP/1.1\r\nContent-Length: 0\r\n"), &framing));
  CHECK(framing.kind == bridge::BodyKind::length && framing.length == 0);
  CHECK(bridge::requestBodyFraming(parseRequest("POST /x HTTP/1.1\r\nTransfer-Encoding: chunked\r\n"), &framing));
  CHECK(framing.kind == bridge::BodyKind::chunked);
  CHECK(bridge::requestBodyFraming(parseRequest("GET /x HTTP/1.1\r\nHost: x\r\n"), &framing));
  CHECK(framing.kind == bridge::BodyKind::none);
  // 请求走私的常见入口：两种分帧并存、长度不是数字、chunked 之外的分块编码
  for (const char* bad : {"POST /x HTTP/1.1\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n",
                          "POST /x HTTP/1.1\r\nContent-Length: abc\r\n",
                          "POST /x HTTP/1.1\r\nContent-Length: -1\r\n",
                          "POST /x HTTP/1.1\r\nContent-Length: 5, 5\r\n",
                          "POST /x HTTP/1.1\r\nContent-Length: 5\r\nContent-Length: 5\r\n",
                          "POST /x HTTP/1.1\r\nTransfer-Encoding: gzip, chunked\r\n",
                          "POST /x HTTP/1.1\r\nTransfer-Encoding: identity\r\n"}) {
    CHECK(!bridge::requestBodyFraming(parseRequest(bad), &framing));
  }

  CHECK(bridge::responseBodyFraming(parseResponse("HTTP/1.1 200 OK\r\nContent-Length: 7\r\n"), false).kind ==
        bridge::BodyKind::length);
  CHECK(bridge::responseBodyFraming(parseResponse("HTTP/1.1 200 OK\r\nContent-Length: 7\r\n"), false).length == 7);
  CHECK(bridge::responseBodyFraming(parseResponse("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n"), false).kind ==
        bridge::BodyKind::chunked);
  // 既没有长度也不分块：以连接关闭为界
  CHECK(bridge::responseBodyFraming(parseResponse("HTTP/1.1 200 OK\r\n"), false).kind == bridge::BodyKind::untilClose);
  // 长度写坏了的响应同样只能以连接关闭为界
  CHECK(bridge::responseBodyFraming(parseResponse("HTTP/1.1 200 OK\r\nContent-Length: x\r\n"), false).kind ==
        bridge::BodyKind::untilClose);
  for (const char* headless : {"HTTP/1.1 204\r\nContent-Length: 7\r\n", "HTTP/1.1 304 Not Modified\r\n",
                               "HTTP/1.1 100 Continue\r\n"}) {
    CHECK(bridge::responseBodyFraming(parseResponse(headless), false).kind == bridge::BodyKind::none);
  }
  CHECK(bridge::responseBodyFraming(parseResponse("HTTP/1.1 200 OK\r\nContent-Length: 7\r\n"), true).kind ==
        bridge::BodyKind::none);
}

void testJson() {
  CHECK_EQ(bridge::jsonEscape(""), "");
  CHECK_EQ(bridge::jsonEscape("plain"), "plain");
  CHECK_EQ(bridge::jsonEscape("a\"b\\c\nd\te\r"), "a\\\"b\\\\c\\nd\\te\\r");
  CHECK_EQ(bridge::jsonEscape("\x01"), "\\u0001");
  CHECK_EQ(bridge::jsonEscape("中文"), "中文");
}

// ---------- 加固判定 ----------

void testHardeningConstants() {
  // 每个退出码互不相同：面板按码给文案，撞码就等于把「没有可用地址」说成「参数错误」。
  CHECK(bridge::kExitUsage != bridge::kExitListen);
  CHECK(bridge::kExitUsage != bridge::kExitUpstream);
  CHECK(bridge::kExitListen != bridge::kExitUpstream);
  CHECK(bridge::kExitNoAddress != bridge::kExitUsage);
  CHECK(bridge::kExitNoAddress != bridge::kExitListen);
  CHECK(bridge::kExitNoAddress != bridge::kExitUpstream);
  // 0 是正常退出，2 / 3 / 4 已被 entry.ts 的 bridgeExitMessage 映射占用；
  // 新增的「本机没有可用的网卡 IPv4 地址」用 5，面板要为它单独给一句文案。
  CHECK(bridge::kExitNoAddress == 5);
}

void testLineLimit() {
  // RFC 9110 建议服务端至少接受 8000 字节的行长，上限必须覆盖它
  CHECK(bridge::kLineLimit >= 8000);
  // 又不能大到让单行吞掉整个请求头 / 正文的预算
  CHECK(bridge::kLineLimit < bridge::kHeadLimit);
  CHECK(bridge::kLineLimit < bridge::kBodyLimit);
  CHECK(!bridge::lineOverLimit(0));
  CHECK(!bridge::lineOverLimit(2));                // 数据块后的 CRLF
  CHECK(!bridge::lineOverLimit(64));               // 合法的 chunk 尺寸行
  CHECK(!bridge::lineOverLimit(8000));             // 建议下限之内
  CHECK(!bridge::lineOverLimit(bridge::kLineLimit));
  CHECK(bridge::lineOverLimit(bridge::kLineLimit + 1));
  CHECK(bridge::lineOverLimit(size_t{1} << 30));   // 永不换行的垃圾流
}

void testIdleExpired() {
  const int idle = bridge::kBodyIdleTimeoutMs;
  const unsigned long long start = 1'000'000ull;
  // 刚开始计时、以及「有字节前进」的时刻都不算超时
  CHECK(!bridge::idleExpired(start, start, idle));
  CHECK(!bridge::idleExpired(start, start + 1'000ull, idle));
  CHECK(!bridge::idleExpired(start + 999'500ull, start + 1'000'000ull, idle));
  // 静默累计到 idle 才算超时
  CHECK(!bridge::idleExpired(start, start + static_cast<unsigned long long>(idle) - 1ull, idle));
  CHECK(bridge::idleExpired(start, start + static_cast<unsigned long long>(idle), idle));
  CHECK(bridge::idleExpired(start, start + 10ull * static_cast<unsigned long long>(idle), idle));
  // 关键语义：只要一直有字节前进就永不超时 —— 慢速下载数 MiB 封面的连接不能被误杀。
  // 模拟 1 字节 / 秒持续 10 倍 idle 的时间，每一步都必须是「没超时」。
  unsigned long long last = start;
  bool timedOut = false;
  for (unsigned long long at = 1; at <= static_cast<unsigned long long>(idle) * 10ull; at += 1'000ull) {
    if (bridge::idleExpired(last, start + at, idle)) timedOut = true;
    last = start + at;  // 收到一个字节，计时起点前移
  }
  CHECK(!timedOut);
  // 对端静默超过 idle 且不再前进：必须判超时（慢客户端占死线程的那条路）
  unsigned long long stalled = start;
  bool expired = false;
  for (unsigned long long at = 1; at <= static_cast<unsigned long long>(idle) * 2ull; at += 1'000ull) {
    if (bridge::idleExpired(stalled, start + at, idle)) expired = true;
  }
  CHECK(expired);
  // now 回退到 lastProgress 之前时不能把无符号减法绕成巨值判成超时
  CHECK(!bridge::idleExpired(start + 10'000ull, start, idle));
}

void testFirstReportRetries() {
  const int limit = bridge::kFirstReportRetries;
  CHECK(limit > 0);
  // 有限次：修复前这里是无限的，进程会常驻占着端口不报错
  CHECK(limit < 10'000);
  // 首次上报的重试窗口：够慢启动的插件服务被接受，又不至于无限
  const long long windowMs = static_cast<long long>(limit) * bridge::kReportRetryMs;
  CHECK(windowMs >= 20'000);
  CHECK(windowMs <= 120'000);
  CHECK(bridge::firstReportShouldRetry(0));
  CHECK(bridge::firstReportShouldRetry(1));
  CHECK(bridge::firstReportShouldRetry(limit - 1));
  CHECK(!bridge::firstReportShouldRetry(limit));
  CHECK(!bridge::firstReportShouldRetry(limit + 1));
  CHECK(!bridge::firstReportShouldRetry(1'000'000));
}

void testInfoAllowed() {
  // 只有「回环对端 + Host 合法 + Origin 同源」三项全过才应答诊断信息
  CHECK(bridge::infoAllowed(true, true, true));
  // 局域网对端无论 Host / Origin 怎样都不给诊断信息
  CHECK(!bridge::infoAllowed(false, true, true));
  CHECK(!bridge::infoAllowed(false, true, false));
  CHECK(!bridge::infoAllowed(false, false, true));
  CHECK(!bridge::infoAllowed(false, false, false));
  // 回环对端但 Host 非法 / 跨源：DNS rebinding 到 127.0.0.1 的网页拿不到诊断信息
  CHECK(!bridge::infoAllowed(true, false, true));
  CHECK(!bridge::infoAllowed(true, true, false));
  CHECK(!bridge::infoAllowed(true, false, false));
}

void testKeepAliveInvariant() {
  // 隐藏不变量：升级态靠保活判定失联，没有空闲超时。健康 WebSocket 的静默上限是
  // 插件侧 20 秒一次的 ping（手机回 pong）。保活空闲必须明显大于它，否则误杀长连接。
  CHECK(bridge::kKeepIdleMs > bridge::kPluginPingIntervalMs * 2);
  CHECK(bridge::kKeepIntervalMs > 0);
  CHECK(bridge::kKeepIntervalMs < bridge::kKeepIdleMs);
  // Windows 默认保活空闲是 2 小时量级，这里必须收紧
  CHECK(bridge::kKeepIdleMs <= 5'000'000);
  CHECK(bridge::kMaxConnections > 0);
  CHECK(bridge::kMaxConnections < 100'000);
}

}  // namespace

int main() {
  WSADATA data;
  if (WSAStartup(MAKEWORD(2, 2), &data) != 0) {
    std::printf("WSAStartup failed\n");
    return 1;
  }
  struct {
    const char* name;
    void (*run)();
  } tests[] = {
      {"command line", testListen},
      {"--target", testTarget},
      {"IP literals", testCanonicalIp},
      {"address buckets", testBuckets},
      {"address order", testOrderAddresses},
      {"collected addresses", testCollectedAddresses},
      {"Host header", testHostAllowed},
      {"Origin", testSameOrigin},
      {"paths", testPaths},
      {"message heads", testParseHead},
      {"tokens and hop-by-hop headers", testTokensAndHeaders},
      {"body framing", testFraming},
      {"JSON escaping", testJson},
      {"exit codes", testHardeningConstants},
      {"line length limit", testLineLimit},
      {"idle timeout semantics", testIdleExpired},
      {"first report retries", testFirstReportRetries},
      {"/__info gating", testInfoAllowed},
      {"keep-alive invariants", testKeepAliveInvariant},
  };
  for (const auto& test : tests) {
    const int before = g_failures;
    test.run();
    std::printf("%-34s %s\n", test.name, g_failures == before ? "ok" : "FAILED");
  }
  WSACleanup();
  std::printf("%d checks, %d failures\n", g_checks, g_failures);
  return g_failures == 0 ? 0 : 1;
}

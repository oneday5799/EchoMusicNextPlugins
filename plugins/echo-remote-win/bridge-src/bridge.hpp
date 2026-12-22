// echo-remote-win 桥接程序：对外行为与可测部分的声明。
// bridge.cpp 实现全部逻辑；main.cpp 是发布的入口，bridge_tests.cpp 是单元测试入口。
#pragma once

#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace bridge {

// 与插件 src/protocol.ts 的 BRIDGE_VERSION 保持一致
inline constexpr char kVersion[] = "1.0.0";

// 请求体上限：手机命令都是很小的 JSON
inline constexpr size_t kBodyLimit = size_t{1} << 20;
// 请求头上限，同 Go net/http 的 MaxHeaderBytes 默认值
inline constexpr size_t kHeadLimit = size_t{1} << 20;
// 单行上限：chunked 的尺寸行、数据块后的 CRLF、上报读的状态行都走按行读。
// 8 KiB 覆盖 RFC 9110 建议服务端至少接受的行长（8000），合法报文远用不到；
// 超限即判协议错误断开，否则一条永不发换行的连接能无界吃内存。
inline constexpr size_t kLineLimit = size_t{8} << 10;

// 并发连接上限：一条连接固定占一个线程 + Reader 缓冲 + 上下游各一条 socket。
// 超出后新连接直接关掉，不建线程也不挂在那里等。
inline constexpr int kMaxConnections = 128;
// 正文读取与响应转发阶段的空闲时限。语义是「连续这么多毫秒没有任何字节前进」才算超时，
// 不是整个请求的总时长：封面正文可达数 MiB，慢但一直在动的连接不该被误杀。
inline constexpr int kBodyIdleTimeoutMs = 30'000;

// 首次上报每秒重试，直到插件服务应答；之后每 30 秒上报一次，
// 连续 3 次失败（约 90 秒联系不上插件服务）就退出，让出端口。
// 首轮同样有上限：正常路径 1-2 秒内就被接受，超过 kFirstReportRetries 次还没成功
// 说明 --target 上根本没人应答，进程不该常驻占着端口。
inline constexpr int kReportIntervalMs = 30'000;
inline constexpr int kReportRetryMs = 1'000;
inline constexpr int kReportFailures = 3;
inline constexpr int kFirstReportRetries = 30;

// 保活。升级后的 WebSocket 长连接不设空闲超时（插件推送是主通道，静默多久都合法），
// 对端失联只能靠 TCP 保活判定，所以这里的阈值必须留够余量：
// 插件每 20 秒（src/service.ts 的 TICK_MS 500 × PING_INTERVAL 40）经桥接向页面发一帧 ping，
// 手机的 WebSocket 栈收到后回 pong，健康连接的静默不会超过这个周期。
// kKeepIdleMs 取 60 秒（须明显大于 ping 周期），探测间隔 5 秒，系统默认再探 5 次，
// 对端失联约 85 秒内判定；Windows 的默认保活空闲是 2 小时量级，等不起。
inline constexpr int kKeepIdleMs = 60'000;
inline constexpr int kKeepIntervalMs = 5'000;
// 上面那条隐藏不变量的来源，bridge_tests.cpp 会断言 kKeepIdleMs > kPluginPingIntervalMs。
inline constexpr int kPluginPingIntervalMs = 20'000;

// 退出码约定（插件面板按码提示原因）
inline constexpr int kExitUsage = 2;
inline constexpr int kExitListen = 3;
inline constexpr int kExitUpstream = 4;
// 本机没有可用的网卡 IPv4 地址（断网、飞行模式、只有虚拟网卡）。
// 这不是参数错误，不能和 kExitUsage 共用一个码，否则面板会引导用户去做无意义的重装。
inline constexpr int kExitNoAddress = 5;

// 插件服务地址：只可能是 http://<回环 IP>:<端口>
struct Target {
  std::string host;  // 回环 IP 字面量，如 127.0.0.1 或 ::1
  uint16_t port = 0;
  std::string url;  // http://<host>:<port>，IPv6 带方括号
};

// ---------- 命令行 ----------

// 全由数字组成且在 1..65535
bool parsePort(std::string_view text, uint16_t* port);
// host:port 原样通过，只写端口时展开成 0.0.0.0:<port>；两种写法都不是返回 false。
bool normalizeListen(std::string_view text, std::string* listen);
// 只接受 http://<回环 IP>:<端口>：不带路径、查询、片段与用户名。
bool parseTarget(std::string_view text, Target* target);

// ---------- 地址 ----------

// IP 字面量的规范写法：IPv4 点分十进制，IPv6 按 RFC 5952 小写压缩。不是字面量返回空串。
std::string canonicalIp(std::string_view text);

enum class Bucket { excluded, private4, others4 };
// 地址归入哪一组。回环、链路本地、组播、未指定与广播地址对手机没有意义，归 excluded；
// 桥接只在 IPv4 上监听，IPv6 地址手机同样连不上，也归 excluded。
Bucket bucketOf(std::string_view canonicalIp);

struct AddressGroups {
  std::string primary;                // 默认路由网卡的 IPv4
  std::vector<std::string> private4;  // 10/8、172.16/12、192.168/16
  std::vector<std::string> others4;
};
// 按手机最可能连得上的顺序排列：默认路由的网卡、私网 IPv4、其它 IPv4，并去重。
// primary 不在两组 IPv4 里时（默认路由走了没被收集的虚拟网卡）不排第一。
std::vector<std::string> orderAddresses(const AddressGroups& groups);
// 本机物理网卡当前的 IPv4 地址，已排好序；空列表表示没有可用的局域网地址。
// 虚拟网卡（Hyper-V、VMware、VPN 的 TAP 等）与 IPv6 地址手机连不上，不收。
std::vector<std::string> collectAddresses();

// ---------- 请求语义 ----------

// Host 头（可带端口）指向的是否是本机：localhost 或 allowedIps 里的地址。不解析主机名。
bool hostAllowed(std::string_view hostHeader, const std::vector<std::string>& allowedIps);
// Origin 为空，或与 http://<Host> 不分大小写相等。
bool sameOrigin(std::string_view origin, std::string_view hostHeader);
// 请求目标里的路径：origin-form 或 absolute-form 去掉 scheme://authority，去掉查询与片段，再百分号解码。
// 不消除 . 与 ..。
std::string requestPath(std::string_view target);
// 在 requestPath 的基础上消除 . 与 .. 之后的路径。
std::string normalizedPath(std::string_view target);
// 请求目标是否落在 /__ 下：这个前缀留给桥接程序自己，永不转发。
bool isBridgePath(std::string_view target);

// ---------- HTTP 报文头 ----------

struct Header {
  std::string name;   // 保留原大小写，原样转发
  std::string value;  // 已去掉首尾空白
};

struct MessageHead {
  std::string version = "HTTP/1.1";
  std::string method;  // 请求
  std::string target;
  int status = 0;  // 响应
  std::string reason;
  std::vector<Header> headers;

  bool has(std::string_view name) const;
  // 第一个同名头的值（名称不分大小写）；没有返回空串。
  std::string_view get(std::string_view name) const;
  // 同名头的个数（名称不分大小写）。
  int count(std::string_view name) const;
};

// 解析请求头（isResponse 为 false）或响应头，head 不含结束空行。失败时 error 说明原因。
bool parseHead(std::string_view head, bool isResponse, MessageHead* out, std::string* error);
// 逗号分隔的头值里是否有某个 token（不分大小写），如 Connection: keep-alive, Upgrade。
bool hasToken(std::string_view value, std::string_view token);
// 逐跳头：两个方向都不转发。Connection 点名的头同样要摘，由调用方另行处理。
bool isHopByHopHeader(std::string_view name);
// 正文分帧：长度、分块、以连接关闭为界（只对响应合法），或没有正文。
enum class BodyKind { none, length, chunked, untilClose };
struct BodyFraming {
  BodyKind kind = BodyKind::none;
  size_t length = 0;  // kind 为 length 时的字节数
};
// 请求体的分帧方式。两种分帧同时出现、长度不是数字等无法确定的情况返回 false。
bool requestBodyFraming(const MessageHead& head, BodyFraming* framing);
// 响应体的分帧方式：既没有长度也不分块的正文以连接关闭为界。
BodyFraming responseBodyFraming(const MessageHead& head, bool headRequest);

std::string jsonEscape(std::string_view text);

// ---------- 加固判定（纯函数，单测在此钉死，生产路径同样调它们） ----------

// 按行读时缓冲里尚未消费的字节数是否已越过 kLineLimit。
bool lineOverLimit(size_t unconsumed);
// 空闲是否已超时：从 lastProgressMs（上一次真有字节前进的时刻）算起，
// 到 now 为止一直没有新字节且已超过 idleMs。有字节前进就不该计时。
bool idleExpired(unsigned long long lastProgressMs, unsigned long long now, int idleMs);
// 首次上报已尝试 attempts 次，是否还应该继续重试。
bool firstReportShouldRetry(int attempts);
// 是否应答 /__info：回环 TCP 对端、Host 合法、Origin 同源三者缺一不可。
bool infoAllowed(bool loopbackPeer, bool hostOk, bool originOk);

// ---------- 运行 ----------

struct Config {
  std::string listen;  // 命令行给的监听地址（已展开）
  Target target;
};

// 往 stderr 写一行带时间戳的日志，前缀与之前的 Go 版一致。
void logf(const char* format, ...);

// 监听并转发，直到控制台发出中断 / 关闭事件，或周期上报判定插件服务失联。
// 返回进程退出码（0 或 kExitListen / kExitUpstream / kExitUsage / kExitNoAddress）。
int runBridge(const Config& config);

}  // namespace bridge

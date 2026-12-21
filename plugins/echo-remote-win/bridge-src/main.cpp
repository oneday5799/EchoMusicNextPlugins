// echo-remote-win 桥接程序的入口：解析命令行，然后把工作交给 bridge.cpp。
//
// 命令行与之前的 Go 版（flag 包）保持一致：
//
//   echo-remote-bridge-x64.exe --listen 0.0.0.0:1987 --target http://127.0.0.1:54321
//   echo-remote-bridge-x64.exe --version

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <winsock2.h>
#include <windows.h>

#include <cstdio>
#include <string>

#include "bridge.hpp"

namespace {

void printUsage(const char* program) {
  std::fprintf(stderr, "Usage of %s:\n", program);
  std::fprintf(stderr, "  -listen string\n\t监听地址 host:port，只写端口等价于 0.0.0.0:port\n");
  std::fprintf(stderr, "  -target string\n\t插件服务地址，形如 http://127.0.0.1:<port>\n");
  std::fprintf(stderr, "  -version\n\t输出版本后退出\n");
}

int usageError(const char* program) {
  printUsage(program);
  return bridge::kExitUsage;
}

}  // namespace

int main(int argc, char** argv) {
  const char* program = argc > 0 ? argv[0] : "echo-remote-bridge-x64.exe";
  std::string listen;
  std::string target;
  bool haveListen = false;
  bool haveTarget = false;
  for (int i = 1; i < argc; ++i) {
    const std::string argument = argv[i];
    // 与 flag 包一致：-- 之后的和不以 - 开头的都是位置参数，这里没有，忽略
    if (argument == "--" || argument.size() < 2 || argument[0] != '-') break;
    const size_t nameStart = argument[1] == '-' ? 2 : 1;
    const size_t equals = argument.find('=');
    const std::string name = argument.substr(nameStart, (equals == std::string::npos ? argument.size() : equals) - nameStart);
    if (name == "version") {
      std::printf("%s\n", bridge::kVersion);
      return 0;
    }
    if (name == "h" || name == "help") {
      printUsage(program);
      return 0;
    }
    if (name != "listen" && name != "target") {
      std::fprintf(stderr, "flag provided but not defined: -%s\n", name.c_str());
      return usageError(program);
    }
    std::string value;
    if (equals == std::string::npos) {
      if (i + 1 >= argc) {
        std::fprintf(stderr, "flag needs an argument: -%s\n", name.c_str());
        return usageError(program);
      }
      value = argv[++i];
    } else {
      value = argument.substr(equals + 1);
    }
    if (name == "listen") {
      listen = value;
      haveListen = true;
    } else {
      target = value;
      haveTarget = true;
    }
  }
  if (!haveListen || listen.empty() || !haveTarget || target.empty()) return usageError(program);

  bridge::Target parsed;
  if (!bridge::parseTarget(target, &parsed)) {
    bridge::logf("--target must be http://127.0.0.1:<port>");
    return bridge::kExitUsage;
  }
  std::string normalized;
  if (!bridge::normalizeListen(listen, &normalized)) {
    bridge::logf("invalid --listen \"%s\"", listen.c_str());
    return bridge::kExitUsage;
  }

  WSADATA data;
  if (WSAStartup(MAKEWORD(2, 2), &data) != 0) {
    bridge::logf("cannot start Winsock");
    return bridge::kExitUsage;
  }
  bridge::Config config;
  config.listen = normalized;
  config.target = parsed;
  const int code = bridge::runBridge(config);
  // 不走 CRT 的退出流程：可能还有没来得及收尾的连接线程，静态对象析构时它们不能再碰任何东西
  ExitProcess(static_cast<UINT>(code));
}

// echo-remote-win 桥接程序（仅 Windows）：把局域网流量反向代理到插件在回环地址上的 webServer。
// 只做转发（含 WebSocket 透传）和上报自己的局域网地址，不含任何播放业务逻辑。
//
// 命令行与上游 echo-remote 的桥接程序兼容：
//
//	echo-remote-bridge-x64.exe --listen 0.0.0.0:1987 --target http://127.0.0.1:54321
//
// 退出码约定（插件按码给用户提示）：2 参数错误；3 监听失败；4 插件服务不可达。
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"sort"
	"strings"
	"syscall"
	"time"
)

const (
	version        = "1.0.0"
	reportInterval = 30 * time.Second
	// 首次上报每秒重试，直到插件服务应答
	reportRetry = time.Second
	// 连续这么多次周期上报失败（约 90 秒联系不上插件服务）就退出，让出端口
	reportFailures = 3
	// 请求体上限：手机命令都是很小的 JSON
	bodyLimit = 1 << 20

	exitUsage    = 2
	exitListen   = 3
	exitUpstream = 4
)

var logger = log.New(os.Stderr, "echo-remote-win-bridge: ", log.LstdFlags)

type bridge struct {
	target *url.URL
	listen string
	port   int
	proxy  *httputil.ReverseProxy
	client *http.Client
	// 允许出现在 Host 头里的地址：本机网卡 IP 与 localhost
	hosts map[string]bool
	ips   []string
}

func main() {
	listenFlag := flag.String("listen", "", "监听地址 host:port，只写端口等价于 0.0.0.0:port")
	targetFlag := flag.String("target", "", "插件服务地址，形如 http://127.0.0.1:<port>")
	showVersion := flag.Bool("version", false, "输出版本后退出")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}
	if *listenFlag == "" || *targetFlag == "" {
		flag.Usage()
		os.Exit(exitUsage)
	}

	target, err := parseTarget(*targetFlag)
	if err != nil {
		logger.Print(err)
		os.Exit(exitUsage)
	}
	listen := *listenFlag
	if _, _, err := net.SplitHostPort(listen); err != nil {
		// 纯数字视为端口
		if !isPort(listen) {
			logger.Printf("invalid --listen %q", listen)
			os.Exit(exitUsage)
		}
		listen = "0.0.0.0:" + listen
	}

	listener, err := net.Listen("tcp", listen)
	if err != nil {
		logger.Printf("cannot listen on %s: %v", listen, err)
		os.Exit(exitListen)
	}
	tcpAddr, ok := listener.Addr().(*net.TCPAddr)
	if !ok {
		logger.Printf("unexpected listener address %v", listener.Addr())
		os.Exit(exitListen)
	}

	b, err := newBridge(target, tcpAddr)
	if err != nil {
		logger.Print(err)
		os.Exit(exitUsage)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	logger.Printf("listening on %s, proxying to %s, addresses %v", b.listen, target, b.ips)
	if err := b.run(ctx, listener); err != nil {
		logger.Print(err)
		os.Exit(exitUpstream)
	}
}

func isPort(text string) bool {
	if text == "" {
		return false
	}
	for _, r := range text {
		if r < '0' || r > '9' {
			return false
		}
	}
	value := 0
	for _, r := range text {
		value = value*10 + int(r-'0')
	}
	return value >= 1 && value <= 65535
}

// 插件服务只会在回环地址上；只认 http 与显式端口，避免被配成任意外部地址。
func parseTarget(raw string) (*url.URL, error) {
	invalid := errors.New("--target must be http://127.0.0.1:<port>")
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "http" || parsed.Host == "" || parsed.Path != "" ||
		parsed.RawQuery != "" || parsed.Fragment != "" || parsed.User != nil {
		return nil, invalid
	}
	host, port, err := net.SplitHostPort(parsed.Host)
	if err != nil || port == "" || !isPort(port) {
		return nil, invalid
	}
	if ip := net.ParseIP(host); ip == nil || !ip.IsLoopback() {
		return nil, invalid
	}
	return parsed, nil
}

// 本机可用的局域网地址：默认路由选出的网卡排第一，其余按「私网 IPv4、其它 IPv4、IPv6」排列。
func collectAddresses() (primary string, ips []string) {
	if conn, err := net.DialTimeout("udp4", "8.8.8.8:80", time.Second); err == nil {
		// UDP 的 Dial 不发数据包，只用来问系统「去外网默认用哪张网卡」
		if addr, ok := conn.LocalAddr().(*net.UDPAddr); ok && addr.IP.To4() != nil {
			primary = addr.IP.To4().String()
		}
		conn.Close()
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		return primary, orderAddresses(primary)
	}
	var private, others, v6 []string
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			netAddr, ok := addr.(*net.IPNet)
			if !ok {
				continue
			}
			ip := netAddr.IP
			// 回环、链路本地（169.254.x.x、fe80::）与组播地址对手机没有意义
			if ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsMulticast() || ip.IsUnspecified() ||
				!ip.IsGlobalUnicast() {
				continue
			}
			if v4 := ip.To4(); v4 != nil {
				if v4.IsPrivate() {
					private = append(private, v4.String())
				} else {
					others = append(others, v4.String())
				}
			} else {
				v6 = append(v6, ip.String())
			}
		}
	}
	sort.Strings(private)
	sort.Strings(others)
	sort.Strings(v6)
	return primary, orderAddresses(primary, private, others, v6)
}

// orderAddresses 按手机最可能连得上的顺序排列：默认路由的网卡、私网 IPv4、其它 IPv4、IPv6。
// 各组内部已排好序，但组与组之间不排：虚拟网卡（Hyper-V、WSL、VMware）的 172.x 往往字典序更小，
// 全局排序会把它排到默认路由的网卡前面，而手机根本连不上那些地址。
func orderAddresses(primary string, groups ...[]string) []string {
	seen := map[string]bool{}
	var ips []string
	add := func(text string) {
		if text == "" || seen[text] {
			return
		}
		seen[text] = true
		ips = append(ips, text)
	}
	add(primary)
	for _, group := range groups {
		for _, text := range group {
			add(text)
		}
	}
	return ips
}

func newBridge(target *url.URL, addr *net.TCPAddr) (*bridge, error) {
	_, ips := collectAddresses()
	if len(ips) == 0 {
		return nil, errors.New("no usable network interface address")
	}
	b := &bridge{
		target: target,
		listen: addr.String(),
		port:   addr.Port,
		ips:    ips,
		hosts:  map[string]bool{"localhost": true, "127.0.0.1": true, "::1": true},
	}
	for _, ip := range ips {
		b.hosts[ip] = true
	}
	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		MaxIdleConns:          32,
		IdleConnTimeout:       60 * time.Second,
		DisableCompression:    true,
		ResponseHeaderTimeout: 35 * time.Second,
	}
	b.client = &http.Client{Transport: transport, Timeout: 3 * time.Second}
	b.proxy = &httputil.ReverseProxy{
		Rewrite: func(request *httputil.ProxyRequest) {
			request.SetURL(target)
			// 插件服务只接受回环 Host 且拒绝带外域 Origin 的请求：SetURL 已改写 Host，这里去掉 Origin
			request.Out.Header.Del("Origin")
		},
		Transport: transport,
		// 每次写完立即下发，代理的小响应不等缓冲
		FlushInterval: -1,
		ErrorHandler: func(writer http.ResponseWriter, _ *http.Request, _ error) {
			// 插件服务不可达（停止或重启中）：页面显示连接中断并自动重试
			writer.WriteHeader(http.StatusBadGateway)
		},
	}
	return b, nil
}

func (b *bridge) run(ctx context.Context, listener net.Listener) error {
	// __info 只回应本机的诊断请求（不向局域网暴露插件服务端口）；其余全部交给反向代理
	mux := http.NewServeMux()
	mux.HandleFunc("/__info", b.info)
	mux.HandleFunc("/", b.proxyRequest)
	server := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       75 * time.Second,
		// 不设 ReadTimeout / WriteTimeout：WebSocket 连接会长时间空闲复用
	}
	done := make(chan error, 1)
	go func() {
		if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			done <- err
			return
		}
		done <- nil
	}()

	reportErr := make(chan error, 1)
	go func() { reportErr <- b.reportLoop(ctx) }()

	select {
	case err := <-done:
		return err
	case err := <-reportErr:
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdownCtx)
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdownCtx)
		return nil
	}
}

// Host 必须是本机网卡 IP 或 localhost：不解析主机名，DNS rebinding 把别的域名解析到本机也会被拒。
func (b *bridge) allowedHost(hostPort string) bool {
	host := hostPort
	if parsed, _, err := net.SplitHostPort(hostPort); err == nil {
		host = parsed
	}
	host = strings.Trim(host, "[]")
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && b.hosts[ip.String()]
}

// 带 Origin 的请求必须与 Host 同源，局域网里的其它网页（以及公网网页对内网的跨站请求）一律拒绝；
// 不带 Origin 的请求来自非浏览器客户端，与上游一致放行。
func sameOrigin(request *http.Request) bool {
	origin := request.Header.Get("Origin")
	return origin == "" || strings.EqualFold(origin, "http://"+request.Host)
}

func (b *bridge) proxyRequest(writer http.ResponseWriter, request *http.Request) {
	if !b.allowedHost(request.Host) {
		http.Error(writer, "forbidden host", http.StatusForbidden)
		return
	}
	if !sameOrigin(request) {
		http.Error(writer, "cross-origin request refused", http.StatusForbidden)
		return
	}
	// /__ 前缀留给桥接程序自己，永远不转发
	if strings.HasPrefix(request.URL.Path, "/__") {
		http.NotFound(writer, request)
		return
	}
	request.Body = http.MaxBytesReader(writer, request.Body, bodyLimit)
	b.proxy.ServeHTTP(writer, request)
}

func (b *bridge) info(writer http.ResponseWriter, request *http.Request) {
	host, _, err := net.SplitHostPort(request.RemoteAddr)
	if err != nil || !net.ParseIP(host).IsLoopback() {
		http.NotFound(writer, request)
		return
	}
	writer.Header().Set("Content-Type", "application/json; charset=utf-8")
	writer.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(writer).Encode(map[string]any{
		"ok":      true,
		"version": version,
		"listen":  b.listen,
		"port":    b.port,
		"target":  b.target.String(),
		"ips":     b.ips,
	})
}

func (b *bridge) reportLoop(ctx context.Context) error {
	// 首次上报重试到成功为止：桥接程序可能先于插件服务就绪
	for attempt := 0; ; attempt++ {
		err := b.report(ctx)
		if err == nil {
			return b.reportPeriodically(ctx)
		}
		if ctx.Err() != nil {
			return nil
		}
		if attempt == 0 {
			logger.Printf("waiting for plugin server: %v", err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(reportRetry):
		}
	}
}

func (b *bridge) reportPeriodically(ctx context.Context) error {
	// 地址可能变（切换 Wi-Fi、插拔网线）：周期上报让插件面板上的地址跟着更新
	ticker := time.NewTicker(reportInterval)
	defer ticker.Stop()
	failures := 0
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
		if err := b.report(ctx); err != nil {
			failures++
			if failures >= reportFailures {
				return fmt.Errorf("plugin server unreachable: %w", err)
			}
			continue
		}
		failures = 0
	}
}

func (b *bridge) report(ctx context.Context) error {
	body, err := json.Marshal(map[string]any{
		"ok":      true,
		"version": version,
		"listen":  b.listen,
		"port":    b.port,
		"target":  b.target.String(),
		"ips":     b.ips,
	})
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, b.target.String()+"/__bridge-report", bytes.NewReader(body))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := b.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("report rejected with status %d", response.StatusCode)
	}
	return nil
}

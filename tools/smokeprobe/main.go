// smokeprobe — 对一条线路做真实的「拨号 + TLS/ALPN + Ping」探测。
//
// 存在理由：GUI 的「测试线路」在桌面机上，部署 relay-server 新版本时需要的
// 是**在服务器本机**验证「直连 / 经 nginx PROXY protocol 前置」两条路径。
// 逻辑与 GUI 完全同源（internal/relayclient.ProbeRoute），不另写一套。
//
// 用法：
//
//	smokeprobe -server 127.0.0.1:28445 -sni magpie.aiweb.xin
//	smokeprobe -server 127.0.0.1:18445 -sni magpie.aiweb.xin   # 走 nginx stream
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/jixoai/reply9842/internal/relayclient"
	"github.com/jixoai/reply9842/internal/route"
)

func main() {
	server := flag.String("server", "", "host:port（必填）")
	sni := flag.String("sni", "", "TLS SNI（证书域名）")
	proxy := flag.String("proxy", "", "可选：经代理拨号（http://… / socks5://…）")
	timeout := flag.Duration("timeout", 10*time.Second, "整体超时")
	flag.Parse()
	if *server == "" {
		fmt.Fprintln(os.Stderr, "-server 必填")
		os.Exit(2)
	}

	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()

	kind := route.KindDirect
	if *proxy != "" {
		kind = route.KindProxy // Validate 规定：填了代理地址就必须是 proxy 类型
	}

	res, err := relayclient.ProbeRoute(ctx, route.Route{
		ID: "smokeprobe", Kind: kind,
		Server: *server, ServerName: *sni, Proxy: *proxy,
	}, false)
	if err != nil {
		fmt.Printf("FAIL  %s: %v\n", *server, err)
		os.Exit(1)
	}
	fmt.Printf("OK    %s  协议=%s  隧道=%v  dcz2=%v  传输=%s  握手=%dms  往返=%dms\n",
		*server, res.Protocol, res.IsTunnel, res.Dcz2, res.Transport, res.HandshakeMS, res.RTTMS)
}

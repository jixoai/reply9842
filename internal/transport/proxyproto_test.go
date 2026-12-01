package transport

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/binary"
	"io"
	"net"
	"strings"
	"testing"
	"time"
)

// ── PROXY protocol v1 ─────────────────────────────────────────────────────
//
// 存在理由：隧道要上 443 就必须让 nginx stream 按 ALPN 分流，而 nginx 把
// http 站点让出 443 之后只能用 proxy_protocol 传真实客户端 IP（magpie 的
// 字典作用域按 IP 划分）。proxy_protocol 是 server 级指令，隧道分支也会被
// 加上这个头，所以服务端必须能剥掉它。

func TestStripProxyV1(t *testing.T) {
	cases := []struct {
		name    string
		in      string
		want    string // 剥完之后剩下的全部字节
		wantErr bool
	}{
		{"无头原样保留", "hello", "hello", false},
		{"不足6字节原样保留", "PRO", "PRO", false},
		{"TLS ClientHello 原样保留", "\x16\x03\x01\x00\x05\x01", "\x16\x03\x01\x00\x05\x01", false},
		{"TCP4", "PROXY TCP4 203.0.113.7 118.26.39.57 51234 443\r\nhello", "hello", false},
		{"TCP6", "PROXY TCP6 2001:db8::1 2001:db8::2 51234 443\r\nX", "X", false},
		{"UNKNOWN", "PROXY UNKNOWN\r\nX", "X", false},
		{"缺 CR", "PROXY TCP4 1.1.1.1 2.2.2.2 1 2\nX", "", true},
		{"字段不足", "PROXY TCP4 1.1.1.1 2.2.2.2 1\r\nX", "", true},
		{"未知协议族", "PROXY SCTP 1 2 3 4\r\nX", "", true},
		{"超长无换行", "PROXY " + strings.Repeat("a", 120), "", true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			br := bufio.NewReader(strings.NewReader(tc.in))
			err := stripProxyV1(br)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("期望报错，实际通过；剩余=%q", mustReadAll(br))
				}
				return
			}
			if err != nil {
				t.Fatalf("不应报错: %v", err)
			}
			if got := mustReadAll(br); got != tc.want {
				t.Fatalf("剩余字节不对\n got=%q\nwant=%q", got, tc.want)
			}
		})
	}
}

func mustReadAll(r io.Reader) string {
	b, _ := io.ReadAll(r)
	return string(b)
}

// TestProxyProtocolServer 验证真实监听路径：带头的连接握手成功、能读回帧，
// 且 NegotiatedProtocol 正确（顺带锁住「握手后读 ALPN」这个修复）。
func TestProxyProtocolServer(t *testing.T) {
	for _, tc := range []struct {
		name   string
		prefix string
	}{
		{"带头", "PROXY TCP4 203.0.113.7 118.26.39.57 51234 443\r\n"},
		{"无头（直连客户端）", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := make(chan string, 1)
			addr, stop := startProtoServerCfg(t, Server{Dcz2: true, ProxyProtocol: true}, func(a Accept) {
				defer a.Conn.Close()
				b, err := a.Conn.Recv()
				if err != nil {
					got <- "ERR:" + err.Error()
					return
				}
				got <- string(b) + "|" + a.Conn.NegotiatedProtocol()
			})
			defer stop()

			tcConn := dialTLSWithPrefix(t, addr, tc.prefix)
			defer tcConn.Close()
			writeTestFrame(t, tcConn, []byte("hello"))

			select {
			case s := <-got:
				if want := "hello|" + ALPNv2; s != want {
					t.Fatalf("服务端收到 %q，期望 %q", s, want)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("服务端 5s 内没收到帧")
			}
		})
	}
}

// TestProxyProtocolOffRejectsHeader 锁住开关的负面：没开剥头时，带 PROXY 头
// 的连接必须握手失败——否则「忘记加 -proxy-protocol」会表现成神秘的上游错误。
func TestProxyProtocolOffRejectsHeader(t *testing.T) {
	addr, stop := startProtoServerCfg(t, Server{}, func(a Accept) { a.Conn.Close() })
	defer stop()

	raw, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer raw.Close()
	if _, err := raw.Write([]byte("PROXY TCP4 203.0.113.7 118.26.39.57 51234 443\r\n")); err != nil {
		t.Fatalf("write header: %v", err)
	}
	tc := tls.Client(raw, &tls.Config{InsecureSkipVerify: true, NextProtos: []string{ALPNv1}})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := tc.HandshakeContext(ctx); err == nil {
		t.Fatal("关闭剥头时，带 PROXY 头的 TLS 握手应当失败")
	}
}

func dialTLSWithPrefix(t *testing.T, addr, prefix string) net.Conn {
	t.Helper()
	raw, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	if prefix != "" {
		if _, err := raw.Write([]byte(prefix)); err != nil {
			raw.Close()
			t.Fatalf("write prefix: %v", err)
		}
	}
	tc := tls.Client(raw, &tls.Config{InsecureSkipVerify: true, NextProtos: []string{ALPNv2}})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := tc.HandshakeContext(ctx); err != nil {
		raw.Close()
		t.Fatalf("handshake: %v", err)
	}
	return tc
}

func writeTestFrame(t *testing.T, w io.Writer, payload []byte) {
	t.Helper()
	var lb [4]byte
	binary.BigEndian.PutUint32(lb[:], uint32(len(payload)))
	if _, err := w.Write(lb[:]); err != nil {
		t.Fatalf("write len: %v", err)
	}
	if _, err := w.Write(payload); err != nil {
		t.Fatalf("write payload: %v", err)
	}
}

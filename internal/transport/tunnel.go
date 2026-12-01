// Package transport — QUIC / TCP+TLS 双栈隧道
//
// 正交意图（3 个，2026-11-12 kzf 需求：「QUIC 和 TCP+TLS 两路同时做，但我记得
// QUIC 是可以优雅回退成 TCP 传输层才对啊」）：
//  1. 统一 Conn 抽象：QUIC stream 与 TCP 连接在帧层面等价
//  2. auto 模式：客户端先试 QUIC（1s 超时），失败降级 TCP+TLS，并记住结果
//  3. 自签/系统根证书双模式（观察期用自签，正式环境用真证书）
//
// 关于「QUIC 优雅回退」的事实澄清：
//
//	HTTP/3 的回退是「HTTP 协议族」的能力（浏览器用 Alt-Svc 探测，失败退回
//	HTTP/2 over TCP），**不是 QUIC 传输层自带**。quic-go 连不上就是连不上。
//	因此回退逻辑必须在本层实现——即下面的 DialAuto。
package transport

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
)

// Kind 传输类型
type Kind string

const (
	KindQUIC Kind = "quic"
	KindTCP  Kind = "tcp"
	KindAuto Kind = "auto"
)

// ALPN 隧道协议标识（QUIC 与 TLS 共用）
//
// 两个版本名同时是**编码协商的载波**：
//
//	reply9842/1  老协议：上行 delta 用私有 dcz（BLAKE3 头 + 私有字典 ID）
//	reply9842/2  新协议：上行 delta 默认用 dcz2（RFC 9842 §5，SHA-256 头 + 无字典 ID）
//
// 为什么编码协商放在 ALPN 而不是帧里（对比"能力位/hello 帧"两条路）：
//
//  1. 能力位只能表达「我支持什么」，表达不了「**对端**支持什么」。客户端要发
//     dcz2，必须先知道服务端能不能解——而第一个请求帧本身就是探针，帧内位
//     来不及帮它。要么加 hello 帧（老服务端 default 分支直接断连），要么让
//     客户端先发错一次再按错误降级（每个连接白付一次 round trip，还把
//     "未知编码"这种硬错误掺进正常路径）。
//  2. ALPN 在握手期就定论，零额外 round trip，且能**被老服务端接受**：
//     老服务端只认 v1，它从我们的 offer 列表里挑 v1 即可，不需要理解 v2。
//  3. 降级语义是硬要求，而 ALPN 的降级语义有坑，必须显式处理：
//     crypto/tls 的 negotiateALPN 在「双方无交集」时直接让握手失败
//     （"tls: client requested unsupported application protocols"），**不是**
//     自动降级。所以新客户端必须同时 offer [v2, v1]——老服务端挑 v1、新服务端
//     挑 v2（Go/quic-go 都按**服务端**偏好列表顺序选，服务端把 v2 放前面即可）。
//     客户端只报 v2 就会对老服务端直接握手失败，这是"新客户端 × 老服务端自动
//     降级"能成立的唯一写法（见 internal/transport/alpn_test.go 的协商矩阵）。
const (
	ALPN = "reply9842/1"
	// ALPNv1 老协议名；ALPN 是本包历史名字（老客户端与既有测试都在用），保留不删。
	ALPNv1 = ALPN
	// ALPNv2 新协议名：双方都支持 dcz2 时协商到它。
	ALPNv2 = "reply9842/2"
)

// clientProtos 客户端 offer 列表。v2 在前只是意图声明，选择权在服务端
// （Go 的 negotiateALPN 按服务端列表顺序取第一个交集）。**v1 必须在列**，
// 否则对老服务端握手失败而不是降级。
// ALPNHTTP1 / ALPNH2 标准 HTTP ALPN，仅用于**识别对端不是隧道**。
//
// 为什么把它们放进 offer（owner 2026-12-01：「自动识别远端服务的类型」）：
// 客户端可能被配到一个 HTTP 上游（如 magpie 网关的 443），而那里只认
// h2/http1.1。原先只 offer reply9842/*，与这类服务端**没有交集**，
// crypto/tls 直接让握手失败，错误是 "tls: client requested unsupported
// application protocols" —— 用户完全看不出「对面根本不是隧道服务」。
//
// 现在 offer 列表包含标准 HTTP 协议，ALPN 的协商结果本身就成了一枚
// 协议类型标签：
//
//	选中 reply9842/2 → 隧道，且支持 dcz2
//	选中 reply9842/1 → 隧道，老编码
//	选中 h2/http1.1  → **不是隧道**（HTTP 上游），上层据此切换或报错
//
// 零额外 RTT：协议在握手期就定了。
//
// 注意顺序：隧道协议必须排前面。ALPN 由**服务端**按自己的偏好选，
// 但部分中间设备会看客户端顺序；把 reply9842 放首位不影响 nginx
// （它不认这两个，只会从它认识的里挑 h2）。
const (
	ALPNH2 = "h2"
	ALPNH1 = "http/1.1"
)

func clientProtos() []string { return []string{ALPNv2, ALPNv1, ALPNH2, ALPNH1} }

// IsTunnelALPN 判断协商结果是不是隧道协议（false 意味着对面是普通 HTTP 上游）。
func IsTunnelALPN(p string) bool { return p == ALPNv2 || p == ALPNv1 }

// serverProtos 服务端 accept 列表。enableDcz2=false 时与今天完全一致
// （只认 v1，老客户端行为、新客户端自动降级都在这一条上成立）。
func serverProtos(enableDcz2 bool) []string {
	if enableDcz2 {
		return []string{ALPNv2, ALPNv1}
	}
	return []string{ALPNv1}
}

// Dialer 客户端连接工厂
type Dialer struct {
	Addr       string        // host:port
	ServerName string        // TLS SNI；留空则从 Addr 推导
	Insecure   bool          // 跳过证书校验（自签观察期）
	Mode       Kind          // auto / quic / tcp
	QuicProbe  time.Duration // auto 模式下 QUIC 探测超时，默认 1s

	// LocalAddr 绑定出站源地址（如 "192.168.1.106:0" 或 "192.168.1.106"）。
	//
	// 存在的理由：代理软件的 TUN 全局模式会整段接管 IPv4 路由
	// （实测 Clash 系：0.0.0.0/1 + 128.0.0.0/1 两条 UGSc 规则指向 utun），
	// 于是到隧道服务器的流量也被导进代理。代理对 28443 这类非标端口没有
	// 正确的直连规则，TLS 握手会被中途切断，客户端只看到
	// "tcp tls: EOF"——看起来像服务端崩了，实际是本地网络劫持。
	//
	// 绑到物理网卡的真实 IP 后，内核直接走该网卡的 ARP/路由，不再进 utun。
	// 这是用户侧「不想改代理配置」时最省事的解法。
	LocalAddr string

	// Proxy 代理链路（http:// / https:// / socks5:// [user:pass@]host:port）。
	//
	// 非空时代理模式生效：先把 TCP 打到代理，再在隧道里跑 TLS。QUIC 走不了
	// 代理（HTTP CONNECT 与 SOCKS5 都是 TCP 隧道），所以 Dial 会强制只走 TCP。
	Proxy string

	// auto 模式的粘性记忆：一旦某模式成功，后续优先该模式
	prefer   atomic.Value // Kind
	lastKind atomic.Value // Kind
}

// Conn 统一连接抽象
type Conn struct {
	kind    Kind
	send    func([]byte) error
	recv    func() ([]byte, error)
	closeFn func() error

	// proto 握手协商出的 ALPN 协议名（ALPNv2=双方支持 dcz2；ALPNv1=老协议）。
	// 由 Dial/Accept 在建连后从 TLS 状态里取出并固化成字段：调用方（relayclient、
	// 服务端）要按它选编码，而 TLS 状态每次读都要加锁。
	// 空串只在「测试里手工构造的 Conn」上出现，按 v1 语义处理。
	proto string
	// reused 表示这条连接是从池里复用的（true）还是本次新建的（false）。
	// 由 PooledDialer 在 Get 时设置，供上层统计「这次请求是否付了握手代价」。
	reused bool
	// handshake 建立这条连接所花的握手时间（新建才有意义；复用时为 0）。
	handshake time.Duration

	// setReadDeadline 给底层流设读超时。QUIC stream 与 tls.Conn 都有这个方法。
	// 只在**探活**时用短超时，正常请求路径绝不设：LLM 首帧可能等 30–50 秒，
	// 一个固定的读超时会把合法请求误杀。
	setReadDeadline  func(time.Time) error
	setWriteDeadline func(time.Time) error
	// idleAt 这条连接最近一次归还到池里的时刻；0 表示正在被使用。
	idleAt time.Time
	// idleFor 本次取出前闲置了多久（Get 时快照）。
	idleFor time.Duration
}

// Reused 这条连接是否来自连接池复用。
func (c *Conn) Reused() bool { return c.reused }

// Handshake 建立连接所花的握手时间；复用连接返回 0。
func (c *Conn) Handshake() time.Duration { return c.handshake }

// SetReadDeadline 给底层流设读超时；传零值清除。
func (c *Conn) SetReadDeadline(t time.Time) error {
	if c.setReadDeadline == nil {
		return nil
	}
	return c.setReadDeadline(t)
}

// SetWriteDeadline 给底层流设写超时；传零值清除。
//
// QUIC 流写在没有对端 ACK 时会一直阻塞（实测服务端被 kill -9 后写不返回），
// 所以探活必须同时设写超时，否则探活本身就挂在写那一行。
func (c *Conn) SetWriteDeadline(t time.Time) error {
	if c.setWriteDeadline == nil {
		return nil
	}
	return c.setWriteDeadline(t)
}

// IdleFor 这条连接在这次使用前闲置了多久。
//
// 由连接池在 Get 时快照（而不是每次现算）：Get 之后 idleAt 就清零了，
// 上层若现算拿到的永远是 0——第一版就是这么写的，探活因此从未触发过。
func (c *Conn) IdleFor() time.Duration { return c.idleFor }

// Kind 当前连接使用的传输
func (c *Conn) Kind() Kind { return c.kind }

// Proto 握手协商出的 ALPN 协议名（ALPNv2 / ALPNv1；空串按 v1 处理）。
func (c *Conn) Proto() string {
	if c.proto == "" {
		return ALPNv1
	}
	return c.proto
}

// SupportsDcz2 这条连接是否协商到了 dcz2（RFC 9842 §5）。
//
// 语义是「双方都能处理 dcz2」：上行用 dcz2 编码的前提，也是下行收到 dcz2
// 编码响应帧的前提。v1 连接上一律 false——这就是「老客户端不会被塞 dcz2、
// 新客户端对老服务端自动降级」在代码里的唯一判据。
func (c *Conn) SupportsDcz2() bool { return c.Proto() == ALPNv2 }

// Send 发送一个完整帧（长度前缀由上层 meta 负责）
func (c *Conn) Send(b []byte) error { return c.send(b) }

// Write 实现 io.Writer，便于把 meta.WriteFrame 直接写到连接上
func (c *Conn) Write(b []byte) (int, error) {
	if err := c.send(b); err != nil {
		return 0, err
	}
	return len(b), nil
}

// Recv 接收一个完整帧
func (c *Conn) Recv() ([]byte, error) { return c.recv() }

// Close 关闭
func (c *Conn) Close() error { return c.closeFn() }

// connectResult 内部结果
type connectResult struct {
	conn *Conn
	err  error
}

// Dial 建立连接。Mode=auto 时按 prefer → quic → tcp 顺序尝试。
func (d *Dialer) Dial(ctx context.Context) (*Conn, error) {
	// 代理只承载 TCP（HTTP CONNECT / SOCKS5 都是 TCP 隧道），显式指定 QUIC
	// 时不能去拨——否则会白等一个 QUIC 握手超时，最终给用户一句误导性的
	// "quic dial: context deadline exceeded"。这里直接给出可操作的错误。
	if d.Proxy != "" && d.Mode == KindQUIC {
		return nil, errors.New("transport: 代理模式不支持 QUIC（HTTP/SOCKS 代理只承载 TCP），请改用 tcp 或 auto")
	}
	// 不要写回 d.QuicProbe：Dial 会被多个请求 goroutine 并发调用，写共享字段
	// 是数据竞争（-race 实测抓到过）。用局部值，语义完全一样。
	probe := d.QuicProbe
	if probe <= 0 {
		probe = time.Second
	}

	var order []Kind
	switch d.Mode {
	case KindQUIC:
		order = []Kind{KindQUIC}
	case KindTCP:
		order = []Kind{KindTCP}
	default: // auto
		order = []Kind{KindQUIC, KindTCP}
		if d.Proxy != "" {
			// 代理只承载 TCP：永不尝试 QUIC。注意这里必须与下面的 prefer
			// 分支互斥——否则「上次 QUIC 失败过」会把刚设好的 [TCP] 又改回
			// [TCP, QUIC]，在代理链路里重新等一次 QUIC 超时。
			order = []Kind{KindTCP}
		} else if p, ok := d.prefer.Load().(Kind); ok && p == KindTCP {
			// 上次 QUIC 失败过，先试 TCP（但仍会给 QUIC 一次机会在下次连接）
			order = []Kind{KindTCP, KindQUIC}
		}
	}

	var lastErr error
	for _, k := range order {
		var (
			c   *Conn
			err error
		)
		switch k {
		case KindQUIC:
			// auto 模式必须给 QUIC 一个明确的探测超时，否则握手失败会无限等
			cctx, cancel := context.WithTimeout(ctx, probe)
			c, err = d.dialQUIC(cctx)
			cancel()
			if err != nil && d.Mode == KindAuto {
				// QUIC 失败不影响后续 TCP 尝试，只记录
				d.prefer.Store(KindTCP)
			}
		case KindTCP:
			c, err = d.dialTCP(ctx)
		}
		if err == nil {
			d.lastKind.Store(c.kind)
			return c, nil
		}
		lastErr = err
	}
	// 直连模式下绑了源地址却连不上时，回退一次「系统路由」。
	//
	// 为什么需要：源地址是探测出来的（见 internal/netif），多网卡/换网络的
	// 情况下可能挑错；挑错的代价不该是「整个服务不可用」，而是「这次退回系统
	// 默认路由」。系统路由若也被 TUN 劫持，那次尝试同样失败，错误照常返回。
	if lastErr != nil && d.LocalAddr != "" && d.Proxy == "" {
		alt := *d
		alt.LocalAddr = ""
		alt.prefer.Store(Kind("")) // 让回退重新走一遍 normal 顺序
		if c, err := alt.Dial(ctx); err == nil {
			return c, nil
		}
	}
	if lastErr == nil {
		lastErr = errors.New("transport: no usable transport")
	}
	return nil, lastErr
}

// LastKind 最近一次成功的传输类型（供统计）
func (d *Dialer) LastKind() Kind {
	if v, ok := d.lastKind.Load().(Kind); ok {
		return v
	}
	return ""
}

func (d *Dialer) dialQUIC(ctx context.Context) (*Conn, error) {
	tlsCfg := &tls.Config{
		NextProtos:         clientProtos(),
		ServerName:         d.serverName(),
		InsecureSkipVerify: d.Insecure,
		MinVersion:         tls.VersionTLS13,
	}
	// 握手计时：只统计到 QUIC 连接建立为止（不含后面的 OpenStreamSync），
	// 因为用户感知的「连接慢」就是这一段。
	hsStart := time.Now()
	// quic-go v0.65 的 *quic.Conn 内部 ctx 派生自 DialAddr 的入参 ctx
	// （connection.go: context.WithCancelCause(context.WithoutCancel(ctx))
	// → 实际用 WithoutCancel 脱钩，但 OpenStreamSync/AcceptStream 等仍吃传进去的 ctx）。
	// 这里 dial 用调用方 ctx（auto 模式的 1s 探测超时），但 stream 操作必须
	// 用连接自身生命周期 ctx，否则探测超时一到就把已建立的连接判死。
	//
	// 需要绑源地址时不能走 DialAddr（它会自己建 UDP socket），改用
	// net.ListenUDP 先拿到绑定好的 PacketConn 再交给 quic.Dial。
	var qc *quic.Conn
	var err error
	if d.LocalAddr != "" {
		la, e := net.ResolveUDPAddr("udp", func() string {
			if _, _, se := net.SplitHostPort(d.LocalAddr); se != nil {
				return net.JoinHostPort(d.LocalAddr, "0")
			}
			return d.LocalAddr
		}())
		if e != nil {
			return nil, fmt.Errorf("quic local addr: %w", e)
		}
		pc, e := net.ListenUDP("udp", la)
		if e != nil {
			return nil, fmt.Errorf("quic listen udp: %w", e)
		}
		ra, e := net.ResolveUDPAddr("udp", d.Addr)
		if e != nil {
			pc.Close()
			return nil, fmt.Errorf("quic remote addr: %w", e)
		}
		qc, err = quic.Dial(ctx, pc, ra, tlsCfg, &quic.Config{
			HandshakeIdleTimeout: 5 * time.Second,
			MaxIdleTimeout:       120 * time.Second,
			KeepAlivePeriod:      30 * time.Second,
		})
		if err != nil {
			pc.Close()
		}
	} else {
		qc, err = quic.DialAddr(ctx, d.Addr, tlsCfg, &quic.Config{
			HandshakeIdleTimeout: 5 * time.Second,
			MaxIdleTimeout:       120 * time.Second,
			KeepAlivePeriod:      30 * time.Second,
		})
	}
	if err != nil {
		return nil, fmt.Errorf("quic dial: %w", err)
	}
	// 建连成功后必须脱钩 dial ctx：auto 模式的 ctx 只带 1s 探测超时，
	// 拿它去做后续 stream 操作会把已建立的连接误判为超时。qc.Context()
	// 是连接自身的生命周期 ctx（quic-go 内部用 context.WithoutCancel
	// 派生，仅在连接关闭时 cancel），既不受探测超时影响，也不会永久悬挂。
	st, err := qc.OpenStreamSync(qc.Context())
	if err != nil {
		qc.CloseWithError(1, "open stream")
		return nil, fmt.Errorf("quic stream: %w", err)
	}
	return &Conn{
		kind:             KindQUIC,
		proto:            qc.ConnectionState().TLS.NegotiatedProtocol,
		handshake:        time.Since(hsStart),
		send:             func(b []byte) error { return writeAll(st, b) },
		recv:             func() ([]byte, error) { return readFrame(st) },
		setReadDeadline:  st.SetReadDeadline,
		setWriteDeadline: st.SetWriteDeadline,
		closeFn: func() error {
			st.Close()
			return qc.CloseWithError(0, "bye")
		},
	}, nil
}

func (d *Dialer) dialTCP(ctx context.Context) (*Conn, error) {
	tlsCfg := &tls.Config{
		NextProtos:         clientProtos(),
		ServerName:         d.serverName(),
		InsecureSkipVerify: d.Insecure,
		MinVersion:         tls.VersionTLS12,
	}
	la, err := d.localAddr()
	if err != nil {
		return nil, fmt.Errorf("tcp local addr: %w", err)
	}
	hsStart := time.Now()
	var raw net.Conn
	if d.Proxy != "" {
		// 代理模式下 LocalAddr 无意义（连的是代理，不是服务器）。
		raw, err = dialViaProxy(ctx, d.Proxy, d.Addr)
		if err != nil {
			return nil, fmt.Errorf("tcp dial: %w", err)
		}
	} else {
		target := d.Addr
		if la != nil {
			// 直连模式：自己解析域名。系统解析器在 TUN 全局模式下会返回
			// fake-IP（实测 198.18.x.x），绑源地址只能修正「发包路径」，
			// 修不了「拿到的 IP 是假的」。见 dns.go 顶部注释。
			host, port, herr := net.SplitHostPort(d.Addr)
			if herr == nil && net.ParseIP(host) == nil {
				bindIP := ""
				if la.IP != nil {
					bindIP = la.IP.String()
				}
				ips, derr := resolveHost(ctx, host, bindIP)
				if derr != nil {
					return nil, fmt.Errorf("tcp dial: 解析 %s: %w", host, derr)
				}
				target = net.JoinHostPort(ips[0].String(), port)
			}
		}
		nd := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second, LocalAddr: la}
		raw, err = nd.DialContext(ctx, "tcp", target)
		if err != nil {
			return nil, fmt.Errorf("tcp dial: %w", err)
		}
	}
	tc := tls.Client(raw, tlsCfg)
	if err := tc.HandshakeContext(ctx); err != nil {
		raw.Close()
		return nil, fmt.Errorf("tcp tls: %w", err)
	}
	return &Conn{
		kind:             KindTCP,
		proto:            tc.ConnectionState().NegotiatedProtocol,
		handshake:        time.Since(hsStart),
		send:             func(b []byte) error { return writeAll(tc, b) },
		recv:             func() ([]byte, error) { return readFrame(tc) },
		setReadDeadline:  tc.SetReadDeadline,
		setWriteDeadline: tc.SetWriteDeadline,
		closeFn:          tc.Close,
	}, nil
}

func (d *Dialer) serverName() string {
	if d.ServerName != "" {
		return d.ServerName
	}
	h, _, err := net.SplitHostPort(d.Addr)
	if err != nil {
		return d.Addr
	}
	return h
}

// localAddr 把 LocalAddr 规整成 *net.TCPAddr（空则返回 nil = 让内核选）。
// 允许只给 IP（自动补 :0），也允许给完整 host:port。
func (d *Dialer) localAddr() (*net.TCPAddr, error) {
	if d.LocalAddr == "" {
		return nil, nil
	}
	s := d.LocalAddr
	if _, _, err := net.SplitHostPort(s); err != nil {
		s = net.JoinHostPort(s, "0")
	}
	return net.ResolveTCPAddr("tcp", s)
}

// ---- 服务端 ----

// Server 双栈监听
type Server struct {
	Addr     string
	CertFile string
	KeyFile  string
	Insecure bool // 自签证书时仍要提供证书；此字段仅记录语义

	// Dcz2 开启 dcz2（RFC 9842 §5）协商：服务端 ALPN 接受 [v2, v1]，
	// 新客户端会被选到 v2、老客户端（只 offer v1）照旧选中 v1。
	//
	// **零值是 false**（零值=只收 v1=今天的行为）：服务端能解 dcz2 是主程序侧
	// 的事实（cmd/server 的 decodeBody 有 EncDcz2 分支），transport 关不掉它，
	// 所以这个开关必须由主程序显式打开——隐式 default-on 会让「忘记接线」的服务端
	// 对外宣称支持 dcz2，然后每个新客户端的请求都死在未知编码上。
	Dcz2 bool

	// ProxyProtocol 表示本端前面还有一层按连接注入 PROXY protocol v1 头的
	// L4 代理（典型：nginx stream + `proxy_protocol on`）。
	//
	// 开启后每条 TCP 连接先嗅探 6 字节：是 "PROXY " 就消费掉整行再握手，
	// 否则原样交给 TLS。TLS ClientHello 首字节固定 0x16，与 "PROXY " 不可能
	// 冲突，所以直连客户端（含 QUIC 侧）行为完全不变。关闭时不做任何嗅探。
	//
	// 为什么需要它：把隧道搬上 443 必须让 nginx stream 按 ALPN 分流，而
	// nginx 一旦对 http 站点关掉 `listen 443 ssl`、改由 stream 转发，就必须
	// 用 proxy_protocol 传真实客户端 IP（magpie 的字典作用域按 IP 划分，
	// 丢了源 IP 会让所有用户共用一个作用域）。proxy_protocol 是 server 级
	// 指令，无法只对 http 分支生效，所以隧道分支也得能吃下这个头。
	ProxyProtocol bool

	tlsCfg *tls.Config
}

// Accept 句柄
type Accept struct {
	Kind Kind
	Conn *Conn
}

// Listen 同时启动 QUIC 与 TCP+TLS 监听，返回统一 accept 通道
//
// 关闭 cancel 即停止两个 listener。
func (s *Server) Listen(ctx context.Context) (<-chan Accept, error) {
	cert, err := tls.LoadX509KeyPair(s.CertFile, s.KeyFile)
	if err != nil {
		return nil, fmt.Errorf("load cert: %w", err)
	}
	s.tlsCfg = &tls.Config{
		Certificates: []tls.Certificate{cert},
		NextProtos:   serverProtos(s.Dcz2),
		MinVersion:   tls.VersionTLS12,
	}

	out := make(chan Accept, 16)

	// QUIC
	ln, err := quic.ListenAddr(s.Addr, s.tlsCfg, &quic.Config{
		HandshakeIdleTimeout: 5 * time.Second,
		MaxIdleTimeout:       120 * time.Second,
		KeepAlivePeriod:      30 * time.Second,
	})
	if err != nil {
		return nil, fmt.Errorf("quic listen: %w", err)
	}
	go func() {
		for {
			qc, err := ln.Accept(ctx)
			if err != nil {
				return
			}
			// 一条 QUIC 连接可承载多个 stream；每个 stream 处理一次请求。
			// 每条连接用自己的生命周期 ctx：AcceptStream 不能被 listener ctx
			// 提前掐断，也不该让某条连接的退出影响其它连接。
			go func(qc *quic.Conn) {
				connCtx, connCancel := context.WithCancel(ctx)
				defer connCancel()
				// 连接被对端关闭时，AcceptStream 会返回错误而退出循环
				defer qc.CloseWithError(0, "done")
				for {
					st, err := qc.AcceptStream(connCtx)
					if err != nil {
						return
					}
					go func(st *quic.Stream) {
						c := &Conn{
							kind:    KindQUIC,
							proto:   qc.ConnectionState().TLS.NegotiatedProtocol,
							send:    func(b []byte) error { return writeAll(st, b) },
							recv:    func() ([]byte, error) { return readFrame(st) },
							closeFn: func() error { st.Close(); return nil },
						}
						select {
						case out <- Accept{Kind: KindQUIC, Conn: c}:
						case <-connCtx.Done():
							st.Close()
						}
					}(st)
				}
			}(qc)
		}
	}()

	// TCP+TLS
	tln, err := net.Listen("tcp", s.Addr)
	if err != nil {
		ln.Close()
		return nil, fmt.Errorf("tcp listen: %w", err)
	}
	go func() {
		for {
			rc, err := tln.Accept()
			if err != nil {
				return
			}
			go func(rc net.Conn) {
				if s.ProxyProtocol {
					rc = &proxyProtoConn{Conn: rc, br: bufio.NewReaderSize(rc, 4096)}
				}
				// 必须显式握手后再读 ConnectionState：tls.Server 返回的 conn
				// 在握手前 NegotiatedProtocol 恒为 ""，懒握手会让服务端永远
				// 记成「未协商 ALPN」。握手有超时，慢连接只占自己的 goroutine。
				tc := tls.Server(rc, s.tlsCfg)
				_ = tc.SetDeadline(time.Now().Add(handshakeTimeout))
				if err := tc.Handshake(); err != nil {
					tc.Close()
					return
				}
				_ = tc.SetDeadline(time.Time{})
				// 与 QUIC 侧对称：用 send/recv 闭包封装，避免半包写入
				cc := &Conn{
					kind:    KindTCP,
					proto:   tc.ConnectionState().NegotiatedProtocol,
					send:    func(b []byte) error { return writeAll(tc, b) },
					recv:    func() ([]byte, error) { return readFrame(tc) },
					closeFn: tc.Close,
				}
				select {
				case out <- Accept{Kind: KindTCP, Conn: cc}:
				case <-ctx.Done():
					tc.Close()
				}
			}(rc)
		}
	}()

	go func() {
		<-ctx.Done()
		ln.Close()
		tln.Close()
	}()

	return out, nil
}

// ---- PROXY protocol v1 ----

const (
	// handshakeTimeout 单条 TCP 连接完成 TLS 握手的上限（含读 PROXY 头）。
	handshakeTimeout = 10 * time.Second
	// proxyV1Max 是 v1 规范的单行上限（含结尾 CRLF）。
	proxyV1Max = 107
	// proxyV1Magic 是 v1 头的前缀；TLS ClientHello 以 0x16 开头，不会撞上。
	proxyV1Magic = "PROXY "
)

// proxyProtoConn 在交给 TLS 之前剥掉 PROXY protocol v1 头。
//
// 剥离做成惰性（首次 Read 时一次）：crypto/tls 的握手正是从 Read 起手，
// 因此无需在 Accept 循环里串行读头，也不会改握手超时语义。
type proxyProtoConn struct {
	net.Conn
	br   *bufio.Reader
	once sync.Once
	err  error
}

func (c *proxyProtoConn) Read(p []byte) (int, error) {
	c.once.Do(func() { c.err = stripProxyV1(c.br) })
	if c.err != nil {
		return 0, c.err
	}
	return c.br.Read(p)
}

// stripProxyV1 若流以 "PROXY " 开头则消费掉一整行，否则一个字节都不动。
//
// 只认 v1 文本头：nginx stream 的 proxy_protocol 发的就是 v1。宁可在这里
// 报错也不要放过去——放过去的表现是 TLS 握手报 "first record does not look
// like a TLS handshake"，排查时完全看不出是 PROXY 头格式问题。
func stripProxyV1(br *bufio.Reader) error {
	head, err := br.Peek(len(proxyV1Magic))
	if err != nil {
		// 连 6 字节都读不满：不是 PROXY 头，把真正的错误留给 TLS 握手
		return nil
	}
	if string(head) != proxyV1Magic {
		return nil
	}
	var line []byte
	for len(line) < proxyV1Max {
		b, err := br.ReadByte()
		if err != nil {
			return fmt.Errorf("proxy protocol: 读头失败: %w", err)
		}
		line = append(line, b)
		if b == '\n' {
			break
		}
	}
	if len(line) == 0 || line[len(line)-1] != '\n' {
		return fmt.Errorf("proxy protocol: 头超过 %d 字节仍未结束", proxyV1Max)
	}
	if len(line) < 2 || line[len(line)-2] != '\r' {
		return errors.New("proxy protocol: 头未以 CRLF 结束")
	}
	text := string(line[:len(line)-2])
	fields := strings.Fields(text)
	if len(fields) < 2 || fields[0] != "PROXY" {
		return fmt.Errorf("proxy protocol: 非法头 %q", text)
	}
	switch fields[1] {
	case "TCP4", "TCP6":
		if len(fields) != 6 {
			return fmt.Errorf("proxy protocol: %s 头应为 6 个字段，实际 %d", fields[1], len(fields))
		}
	case "UNKNOWN":
		// 规范允许 UNKNOWN 后面跟任意内容，直接忽略
	default:
		return fmt.Errorf("proxy protocol: 未知协议族 %q", fields[1])
	}
	return nil
}

// readFrame 读一个长度前缀帧（4 字节大端长度 + payload）
//
// 必须用 io.ReadFull，不能手写「循环 Read，遇 err 立即返回」的等价物：
// io.Reader 允许**同时**返回数据和 io.EOF，QUIC 的 ReceiveStream 在对端
// 写完数据即 FIN 时的最后一帧正是 (n>0, io.EOF)。手写循环遇到 err != nil
// 立刻返回，会把这一次刚读到的 n 字节整段丢掉——这正是 QUIC 回环「服务端
// 明明 write 成功、客户端却读到 EOF」的根因。io.ReadFull 在恰好读满目标
// 长度时忽略 EOF，语义才是「读满或失败」。
func readFrame(r io.Reader) ([]byte, error) {
	var lb [4]byte
	if _, err := io.ReadFull(r, lb[:]); err != nil {
		return nil, err
	}
	n := uint32(lb[0])<<24 | uint32(lb[1])<<16 | uint32(lb[2])<<8 | uint32(lb[3])
	if n > 256<<20 {
		return nil, fmt.Errorf("transport: frame too large: %d", n)
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(r, buf); err != nil {
		return nil, err
	}
	return buf, nil
}

// writeAll 完整写入 b：io.Writer 允许返回 (n < len(b), nil)，只看 err 会把
// 半包当成功。QUIC stream 在设置写 deadline 时就会走这条路径。
func writeAll(w io.Writer, b []byte) error {
	for len(b) > 0 {
		n, err := w.Write(b)
		b = b[n:]
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
	}
	return nil
}

// WriteFrame 写长度前缀帧（meta.WriteFrame 之外的传输层封装）
//
// 头与 payload 合成一次写入：分两次 Write 在对端看来可能落在不同 QUIC
// STREAM 帧里，虽然流内有序不影响正确性，但多一次 syscall/帧开销。
func WriteFrame(c *Conn, payload []byte) error {
	n := len(payload)
	buf := make([]byte, 4+n)
	buf[0], buf[1], buf[2], buf[3] = byte(n>>24), byte(n>>16), byte(n>>8), byte(n)
	copy(buf[4:], payload)
	return c.Send(buf)
}

// NegotiatedProtocol 返回握手协商出的 ALPN 名（可能为空：测试手工构造的连接）。
func (c *Conn) NegotiatedProtocol() string {
	if c == nil {
		return ""
	}
	return c.proto
}

// IsTunnel 这条连接对面是隧道服务端（而不是普通 HTTP 上游）。
//
// 空串按隧道处理：测试里手工构造的 Conn 没有 TLS 状态，历史语义就是 v1 隧道。
func (c *Conn) IsTunnel() bool {
	p := c.NegotiatedProtocol()
	return p == "" || IsTunnelALPN(p)
}

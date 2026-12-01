package relayclient

import "testing"

// 协议标签：ALPN 协商结果是界面上「这条线路用的是什么协议」的唯一依据。
//
// owner 2026-12-01：「我们要能显示线路的协议类型，不然都分不清楚背后用的是
// 什么协议」。同一个 host:port 可能指向 relay-server 或普通 HTTP 上游。
func TestProtocolLabel(t *testing.T) {
	cases := []struct {
		alpn     string
		want     string
		isTunnel bool
	}{
		{"reply9842/2", "隧道 v2（dcz2）", true},
		{"reply9842/1", "隧道 v1（dcz）", true},
		{"h2", "HTTP/2 上游（非隧道）", false},
		{"http/1.1", "HTTP/1.1 上游（非隧道）", false},
		// 空串：测试夹具里手工构造的连接，历史语义按隧道处理
		{"", "未知（未协商 ALPN）", true},
	}
	for _, c := range cases {
		label, isTunnel := protocolLabel(c.alpn)
		if label != c.want || isTunnel != c.isTunnel {
			t.Errorf("protocolLabel(%q) = (%q,%v)，期望 (%q,%v)",
				c.alpn, label, isTunnel, c.want, c.isTunnel)
		}
	}
}

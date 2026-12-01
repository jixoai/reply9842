package main

// serve_flags_test.go — 单值 flag 必须真的落到合成线路上。
//
// 回归背景（2026-12-01 实测）：newServeFlags 为了取默认值先调了一次
// Normalize()，那一次就把 -server/-transport 合成成了一条线路；等 flag 解析
// 完再 Normalize 时线路已经非空，normalizeRoutes 认为「用户显式给了线路」，
// 于是 -transport tcp 被静默忽略，客户端仍按 auto 走 QUIC。表现是「明明指定
// 了 TCP，日志里却是 quic」——不报错，只是行为不对。

import (
	"testing"

	"github.com/jixoai/reply9842/internal/relayclient"
)

func TestServeFlagsApplyToSynthesizedRoute(t *testing.T) {
	c := &relayclient.Config{}
	fs := newServeFlags(c)
	if err := fs.Parse([]string{
		"-server", "example.com:28443", "-transport", "tcp",
		"-server-name", "example.com",
	}); err != nil {
		t.Fatalf("parse: %v", err)
	}
	c.Normalize()

	if len(c.Routes) != 1 {
		t.Fatalf("线路数 = %d，期望 1", len(c.Routes))
	}
	r := c.Routes[0]
	if r.Transport != "tcp" {
		t.Fatalf("线路 Transport = %q，期望 tcp（-transport 必须生效）", r.Transport)
	}
	if r.Server != "example.com:28443" {
		t.Fatalf("线路 Server = %q", r.Server)
	}
	// SNI 不在合成线路上：它留在 Config 里，由 specsFor 按「同主机继承全局」
	// 下发。这里断言的是真实契约，不是某个字段的摆放位置。
	if c.ServerName != "example.com" {
		t.Fatalf("全局 ServerName = %q，期望 example.com", c.ServerName)
	}
}

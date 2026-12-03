package main

import (
	"testing"
	"time"
)

// noHeadTimeoutFor 的分档边界必须精确：<1MB 用 90s，>=1MB 用 180s。
// Owner 2026-12-03 明确给了这两个数字（"不要卡 300s"）。
func TestNoHeadTimeoutFor(t *testing.T) {
	cases := []struct {
		name  string
		upRaw int64
		want  time.Duration
	}{
		{"零字节", 0, noHeadTimeoutSmall},
		{"小请求 16KB", 16 << 10, noHeadTimeoutSmall},
		{"边界前 1MiB-1", largeBodyThreshold - 1, noHeadTimeoutSmall},
		{"恰好 1MiB", largeBodyThreshold, noHeadTimeoutLarge},
		{"大请求 12MB", 12 << 20, noHeadTimeoutLarge},
		{"超大 23MB", 23 << 20, noHeadTimeoutLarge},
	}
	for _, c := range cases {
		if got := noHeadTimeoutFor(c.upRaw); got != c.want {
			t.Errorf("%s: noHeadTimeoutFor(%d)=%v, want %v", c.name, c.upRaw, got, c.want)
		}
	}
}

// 两档都不能超过 180s（Owner 说不要卡 300s）。
func TestNoHeadTimeoutBounded(t *testing.T) {
	if noHeadTimeoutSmall != 90*time.Second {
		t.Errorf("小请求档应为 90s，实际 %v", noHeadTimeoutSmall)
	}
	if noHeadTimeoutLarge != 180*time.Second {
		t.Errorf("大请求档应为 180s，实际 %v", noHeadTimeoutLarge)
	}
}

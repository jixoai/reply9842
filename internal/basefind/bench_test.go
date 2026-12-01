package basefind

// 基线查找的内存基准。存在的理由（2026-12-01 owner：「优化客户端的内存占用，
// 尽量利用磁盘的流式传输替代内存缓存」）：改造前 Pick 每扫一个候选就把基线
// 按 4KB 切块转成 string 建 map，等于把整条基线在堆上复制一遍；Remember 还会
// 再复制一份 body。这两个分配量必须被基准钉死，否则「省内存」只是感觉。

import (
	"math/rand"
	"testing"
)

// benchCorpus 生成 n 条 size 字节的请求体，模拟 agent 会话：
// 相邻两条只差几处小改动（对齐块大部分可复用）。
func benchCorpus(n, size int, similar bool) [][]byte {
	rnd := rand.New(rand.NewSource(20261201))
	prev := make([]byte, size)
	for i := range prev {
		prev[i] = byte('a' + rnd.Intn(26))
	}
	out := make([][]byte, n)
	for i := range out {
		if !similar {
			b := make([]byte, size)
			for j := range b {
				b[j] = byte(rnd.Intn(256))
			}
			out[i] = b
			continue
		}
		b := make([]byte, size)
		copy(b, prev)
		for k := 0; k < 3; k++ {
			off := rnd.Intn(size - 64)
			for j := 0; j < 16; j++ {
				b[off+j] = byte(rnd.Intn(256))
			}
		}
		out[i] = b
		prev = b
	}
	return out
}

func newBenchFinder(b *testing.B, bodies [][]byte) *Finder {
	b.Helper()
	f := New(b.TempDir(), 128)
	for _, body := range bodies {
		f.Remember(body)
	}
	return f
}

// BenchmarkPickHit 真实主路径：最新候选就是好基线，只扫 1 条。
func BenchmarkPickHit(b *testing.B) {
	bodies := benchCorpus(36, 1<<20, true)
	f := newBenchFinder(b, bodies[:35])
	probe := bodies[35]
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if h, _, _ := f.PickWithReuse(probe); h.IsZero() {
			b.Fatal("应当命中")
		}
	}
}

// BenchmarkPickMiss 最坏路径：全都不像，扫完全部候选。
func BenchmarkPickMiss(b *testing.B) {
	bodies := benchCorpus(35, 1<<20, false)
	f := newBenchFinder(b, bodies)
	probe := make([]byte, 1<<20)
	for i := range probe {
		probe[i] = byte(i)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if h, _, _ := f.PickWithReuse(probe); !h.IsZero() {
			b.Fatal("不应命中")
		}
	}
}

// BenchmarkRemember 每次请求的记账成本（含一次复制/落盘）。
func BenchmarkRemember(b *testing.B) {
	bodies := benchCorpus(b.N+1, 1<<20, true)
	f := New(b.TempDir(), 128)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		f.Remember(bodies[i])
	}
}

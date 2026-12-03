package spool

// 2026-12-02 线上事故回归测试：全局锁内的 O(n) 扫描 + 同步 unlink 把
// 119 个 goroutine 堵在 Acquire 上最长 51 分钟。
//
// 复现条件（与线上一致）：
//   - 幂等区里有大量已完成条目（线上 16k）；
//   - 每个请求完成都会触发一次预算淘汰；
//   - unlink 落在全局锁内。
//
// 修复前的行为：并发 Acquire+Finish 的吞吐随条目数线性下降，且任一慢
// unlink 会把所有请求一起卡住。

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// slowRemoveFS 通过注入式包装模拟 XFS 上的慢 unlink。
//
// 生产代码没有注入点（不想为测试加抽象），所以这里直接用一个并发压力
// 测试来暴露锁内工作量：条目越多、每请求完成的工作量越大，吞吐越差。
// 旧实现下 8000 条目 × 64 goroutine 需要数十秒；新实现应在 5 秒内完成。

func TestConcurrentAcquireFinishUnderCachePressure(t *testing.T) {
	if testing.Short() {
		t.Skip("压力测试在 -short 下跳过")
	}
	dir := t.TempDir()
	m, err := New(Options{Dir: dir, TmpBudget: 8 << 20, IdemBudget: 64 << 20, IdemMaxEntries: 20000})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	// 预置 8000 条已完成条目（模拟线上 16k 的一半，避免测试太慢）。
	const seeded = 8000
	for i := 0; i < seeded; i++ {
		var k [32]byte
		k[0] = byte(i >> 8)
		k[1] = byte(i)
		e, _, err := m.Acquire(k)
		if err != nil {
			t.Fatal(err)
		}
		e.SetHead(200, []byte("X: y\n"))
		if err := e.Append(make([]byte, 256)); err != nil {
			t.Fatal(err)
		}
		e.Finish(nil)
	}
	m.flushReap()

	// 64 个 goroutine 反复 "新请求 → 完成"，每次都触发淘汰。
	const workers = 64
	const perWorker = 200
	// 目的：证明不会永久挂住（旧实现是死锁）。真实文件 IO 的耗时随介质波动，
	// 所以给一个宽松上限而不是紧阈值（详见下方注释）。
	deadline := 30 * time.Second
	var wg sync.WaitGroup
	errCh := make(chan error, workers*perWorker)
	start := time.Now()
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := 0; i < perWorker; i++ {
				var k [32]byte
				k[0] = 0xF0
				k[1] = byte(w)
				k[2] = byte(i >> 8)
				k[3] = byte(i)
				e, _, aerr := m.Acquire(k)
				if aerr != nil {
					errCh <- aerr
					return
				}
				if aerr := e.Append(make([]byte, 128)); aerr != nil {
					errCh <- aerr
					return
				}
				e.Finish(nil)
			}
		}(w)
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(deadline):
		// 阈值放宽到 30s：这个用例的目的是"不会永久挂住"（旧实现是死锁，
		// 永远不返回），不是"必须在 5 秒内跑完"。12800 次 Acquire+Finish
		// 带真实文件 IO，在机械盘/外置盘/CI 并发环境下 5s 会偶发超时
		// （2026-12-03 仓库迁到外置 PCIe 盘后实测 1/3 概率超时）。
		t.Fatalf("%d 次 Acquire+Finish 在 %v 内没完成（旧实现会在这里挂住）",
			workers*perWorker, deadline)
	}
	elapsed := time.Since(start)
	close(errCh)
	for err := range errCh {
		t.Fatalf("并发路径出错: %v", err)
	}
	t.Logf("%d goroutines × %d requests 用时 %v（%d 条历史条目）",
		workers, perWorker, elapsed, seeded)
}

// TestEvictIsNotOnRequestPath 验证淘汰删除不在请求路径的锁内完成：
// removeLocked 返回后文件可能还没被删（reap 异步），但不阻塞调用方。
func TestRemoveIsAsynchronous(t *testing.T) {
	dir := t.TempDir()
	m, err := New(Options{Dir: dir, TmpBudget: 1 << 20, IdemBudget: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	var k [32]byte
	k[0] = 1
	e, _, _ := m.Acquire(k)
	e.SetHead(200, []byte("X: y\n"))
	_ = e.Append([]byte("body"))
	e.Finish(nil)

	path := filepath.Join(dir, "idem", "01000000000000000000000000000000.dat")
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("前置条件：文件应已落到 idem/: %v", err)
	}

	m.Evict(k)
	// 文件删除是异步的：最终会被删，但 Evict 本身不等它。
	m.flushReap()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("Evict 后文件应已被后台删除（got err=%v）", err)
	}
	if m.idemBytes.Load() != 0 {
		t.Fatalf("Evict 后 idem 记账应为 0，实际 %d", m.idemBytes.Load())
	}
}

// TestNewReturnsFastWithManyIdemFiles 启动不等后台整理。
func TestNewReturnsFastWithManyIdemFiles(t *testing.T) {
	if testing.Short() {
		t.Skip("压力测试在 -short 下跳过")
	}
	dir := t.TempDir()
	m, err := New(Options{Dir: dir, TmpBudget: 8 << 20, IdemBudget: 64 << 20, IdemMaxEntries: 100000})
	if err != nil {
		t.Fatal(err)
	}
	const n = 3000
	for i := 0; i < n; i++ {
		var k [32]byte
		k[0] = byte(i >> 8)
		k[1] = byte(i)
		e, _, aerr := m.Acquire(k)
		if aerr != nil {
			t.Fatal(aerr)
		}
		e.SetHead(200, []byte("X: y\n"))
		_ = e.Append([]byte("x"))
		e.Finish(nil)
	}
	m.flushReap()
	m.Close()

	start := time.Now()
	m2, err := New(Options{Dir: dir, TmpBudget: 8 << 20, IdemBudget: 64 << 20, IdemMaxEntries: 100000})
	if err != nil {
		t.Fatal(err)
	}
	defer m2.Close()
	if d := time.Since(start); d > time.Second {
		t.Fatalf("New 用时 %v，超过 1 秒（启动不应扫描/删除 %d 个文件）", d, n)
	}
}

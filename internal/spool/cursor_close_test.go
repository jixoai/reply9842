package spool

// 2026-12-03 线上第二起锁堆积事故：全局锁内 closeCursor 永久阻塞。
//
// 现场（155 goroutine 中 138 等锁、RSS 457MB）：
//
//	spool.(*Entry).closeCursor      spool.go:545
//	spool.(*Manager).removeLocked   spool.go:1775
//	spool.(*Manager).evictLocked    spool.go:1849
//	spool.(*Manager).promote        spool.go:1679
//	spool.(*Entry).Finish           spool.go:794
//	main.(*server).startPump.func1
//
// 根因：removeLocked 在持有全局 m.mu 时调用 closeCursor。压缩条目的游标
// 背后是 zstd.Decoder，它的读取端 wireSource.Read 在「条目未完成」时永远
// 停在 WaitMoreFor(200ms) 循环里（等不到 EOF）；Decode 的 Read 与 Close
// 都要过 e.readMu，于是 closeCursor 等 readMu 永不返回，m.mu 被永久持有，
// 所有 Acquire 排队。
//
// 这两个测试锁住修复后的契约：
//  1. Evict 必须立即返回（不因任何读取方/解码器而阻塞全局锁）；
//  2. Evict 期间并发 Acquire 不被拖住；
//  3. 被淘汰条目的解码器仍会被后台回收（不泄漏 goroutine）。

import (
	"bytes"
	"sync"
	"testing"
	"time"
)

// newUnfinishedCompressedEntry 造一个「未完成 + 已压缩 + 有可读字节」的条目。
// 它是事故现场的必要条件：未完成 → wireSource 等不到 EOF；已压缩 → 有游标。
func newUnfinishedCompressedEntry(t *testing.T, m *Manager, key [32]byte) *Entry {
	t.Helper()
	e, existing, err := m.Acquire(key)
	if err != nil || existing {
		t.Fatalf("acquire: %v existing=%v", err, existing)
	}
	if !e.EnableCompression() {
		t.Fatal("条目应仍可申请压缩（尚未写入明文）")
	}
	if err := e.Append(bytes.Repeat([]byte("sse-chunk-"), 1024)); err != nil { // 10KB > downlink.MinUseful
		t.Fatal(err)
	}
	if !e.Compressed() {
		t.Fatal("前置条件：10KB 明文应已触发压缩")
	}
	// 让解码器有东西可解：Append 已因攒够 4KB 而 flush，否则这里补一次。
	if e.readable() <= 0 && !e.FlushDown() {
		t.Fatal("前置条件：条目应有可读明文")
	}
	return e
}

// startBlockedCursorRead 在 readMu 内让解码器请求「远超现有明文」的数据。
//
// 这是线上现场的最小化：zstd 解码器会在 wireSource.Read 里等上游继续写；
// 条目未完成 → 永远等不到 EOF → 该 Read 永不返回，readMu 被长期持有。
// 只有同包测试才能绕过 ReadFrom 的 readable 上限直接驱动解码器。
func startBlockedCursorRead(t *testing.T, e *Entry) (entered chan struct{}, done chan error) {
	t.Helper()
	entered = make(chan struct{})
	done = make(chan error, 1)
	go func() {
		e.readMu.Lock()
		defer e.readMu.Unlock()
		c := e.cur
		if c == nil {
			done <- nil
			return
		}
		close(entered)
		// 反复解码：可读明文有限，drain 完之后下一次 Read 必然阻塞在
		// wireSource.Read（条目未完成 → 等不到 EOF）。
		buf := make([]byte, 4096)
		for {
			if _, err := c.dec.Read(buf); err != nil {
				done <- err
				return
			}
		}
	}()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("读取方没有进入解码（前置条件不成立）")
	}
	// 等它真正卡住（readMu 被持有）。
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if !e.readMu.TryLock() {
			return entered, done
		}
		e.readMu.Unlock()
		time.Sleep(time.Millisecond)
	}
	t.Fatal("读取方 2 秒内没有卡在解码里（前置条件不成立）")
	return nil, nil
}

// TestEvictDoesNotHangOnActiveCompressedCursor 是事故复现 + 并发回归。
//
// 修复前：Evict 在 m.mu 内 closeCursor，而读取方正卡在 wireSource.Read 的
// WaitMoreFor 循环里（条目未完成，永远等不到 EOF），closeCursor 等 readMu
// 永不返回 → Evict 永不返回 → 32 个并发 Acquire 全部排队。这与线上
// 「138/155 goroutine 等 m.mu」的形态一致。
func TestEvictDoesNotHangOnActiveCompressedCursor(t *testing.T) {
	m, err := New(Options{Dir: t.TempDir(), TmpBudget: 8 << 20, IdemBudget: 8 << 20})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	var key [32]byte
	key[0] = 0xE1
	e := newUnfinishedCompressedEntry(t, m, key)
	// 建立游标（ReadFrom 会缓存 cursor）。
	if _, rerr := e.ReadFrom(0, 1); rerr != nil {
		t.Fatalf("建立游标失败: %v", rerr)
	}
	_, readerDone := startBlockedCursorRead(t, e)

	// Evict 必须在 200ms 内返回：它只做内存移除，游标关闭交给后台 reap。
	evictDone := make(chan struct{})
	evictStart := time.Now()
	go func() {
		m.Evict(key)
		close(evictDone)
	}()
	select {
	case <-evictDone:
		t.Logf("Evict 延迟 %v（阈值 200ms）", time.Since(evictStart))
		if d := time.Since(evictStart); d > 200*time.Millisecond {
			t.Fatalf("Evict 用时 %v，超过 200ms", d)
		}
	case <-time.After(200 * time.Millisecond):
		t.Fatal("Evict 200ms 内未返回：removeLocked 仍阻塞在全局锁内的 closeCursor" +
			"（线上 138 goroutine 等锁的形态）")
	}

	// 修复后读取方必须能自行退出：wireSource.Read 要检查 entry.closed，
	// 否则游标的 Close 依然要靠超时兜底才收场（后台接近 5 秒）。
	select {
	case rerr := <-readerDone:
		t.Logf("读取方已退出: err=%v", rerr)
		if rerr == nil {
			t.Fatal("条目已淘汰，读取方却拿到了成功结果")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Evict 后读取方 3 秒未退出：wireSource.Read 未检查 entry.closed")
	}

	// 32 个并发 Acquire（同 key 16 个 + 不同 key 16 个）必须在 1 秒内完成：
	// 修复前它们全被 m.mu 卡住。
	const workers = 32
	start := time.Now()
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for i := 0; i < workers; i++ {
		var k [32]byte
		if i%2 == 0 {
			k = key
		} else {
			k[0], k[1] = 0xE2, byte(i)
		}
		wg.Add(1)
		go func(k [32]byte) {
			defer wg.Done()
			if _, _, aerr := m.Acquire(k); aerr != nil {
				errCh <- aerr
			}
		}(k)
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
		t.Logf("%d 个并发 Acquire 用时 %v（阈值 1s）", workers, time.Since(start))
	case <-time.After(time.Second):
		t.Fatalf("%d 个并发 Acquire 在 1 秒内未完成：全局锁被淘汰路径占住", workers)
	}
	close(errCh)
	for aerr := range errCh {
		t.Fatalf("并发 Acquire 出错: %v", aerr)
	}

	// 游标最终要被后台回收（不泄漏解码 goroutine）。
	waitNoCursor(t, e, 3*time.Second)
}

// TestEvictDoesNotBlockOnSlowCursor 回归：即使游标关闭本身很慢（这里是
// 被读取方长时间持有 readMu 的等价形态），Evict 也不得等它。
func TestEvictDoesNotBlockOnSlowCursor(t *testing.T) {
	m, err := New(Options{Dir: t.TempDir(), TmpBudget: 8 << 20, IdemBudget: 8 << 20})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	var key [32]byte
	key[0] = 0xC1
	e := newUnfinishedCompressedEntry(t, m, key)

	// 建立游标后，用「长时间持锁」模拟一个卡在 wireSource 里的读取方：
	// 它不响应任何信号，dec.Close() 必须等它让出 readMu。
	if _, rerr := e.ReadFrom(0, 1); rerr != nil {
		t.Fatalf("建立游标失败: %v", rerr)
	}
	if e.cur == nil {
		t.Fatal("前置条件：ReadFrom 后应缓存解码游标")
	}
	e.readMu.Lock()
	released := make(chan struct{})
	go func() {
		time.Sleep(300 * time.Millisecond) // 模拟 closeCursor 得很久才能返回
		e.readMu.Unlock()
		close(released)
	}()

	start := time.Now()
	m.Evict(key)
	took := time.Since(start)
	t.Logf("慢游标下 Evict 延迟 %v（阈值 200ms）", took)
	if took > 200*time.Millisecond {
		t.Fatalf("慢游标下 Evict 用时 %v，超过 200ms：淘汰路径又在等游标关闭", took)
	}

	<-released
	// 后台 reap 仍会关闭这个游标。
	waitNoCursor(t, e, 3*time.Second)
}

// waitNoCursor 等后台把条目缓存的解码游标关掉。
func waitNoCursor(t *testing.T, e *Entry, d time.Duration) {
	t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		e.readMu.Lock()
		open := e.cur != nil
		e.readMu.Unlock()
		if !open {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("条目被淘汰后，解码游标一直没有被后台关闭（goroutine 泄漏）")
}

// TestEvictWakesWaiters 淘汰必须立刻唤醒等待者，而不是等下一个 Append。
//
// 依赖这条语义的有两类调用方：wireSource 的等待循环（决定 dec.Close 多久
// 能返回），以及服务端等响应头的 WaitMore（条目被淘汰后不能再挂 120 秒）。
func TestEvictWakesWaiters(t *testing.T) {
	m, err := New(Options{Dir: t.TempDir(), TmpBudget: 8 << 20, IdemBudget: 8 << 20})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	var key [32]byte
	key[0] = 0xE3
	e, existing, aerr := m.Acquire(key)
	if aerr != nil || existing {
		t.Fatalf("acquire: %v existing=%v", aerr, existing)
	}

	woken := make(chan bool, 1)
	go func() {
		// 阻塞等待「有变化/已结束」；Evict 必须让它立刻返回。
		woken <- e.WaitMore(nil, e.Gen())
	}()
	// 给等待者时间真正挂到 notify 上。
	time.Sleep(50 * time.Millisecond)

	start := time.Now()
	m.Evict(key)
	select {
	case <-woken:
		t.Logf("Evict 后等待者在 %v 内被唤醒", time.Since(start))
		if d := time.Since(start); d > 100*time.Millisecond {
			t.Fatalf("等待者过了 %v 才醒：Evict 没有唤醒 notify", d)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("Evict 后等待者 500ms 没醒：淘汰没有 close(notify)")
	}
}

package spool

import (
	"bytes"
	"testing"
	"time"
)

// TestCloseDuringStartupMaintenance 回归 #6：Close 与 startupMaintenance 并发。
//
// 旧实现里 Close 在锁外 close(m.reap)，而 startupMaintenance 末尾的
// evictOutsideLock → removeLocked → enqueueReap 仍可能在锁内把条目投进
// 已关闭的 channel，直接 panic: send on closed channel。CI 的 -short
// 因此 2/2 复现。
//
// 复现手法（确定性，不靠轮次碰运气——复核 M1）：
//   - 用 seedStageHook 的 "after" 点（扫描完成、merge/淘汰之前）把
//     startupMaintenance 钉住；
//   - 在钉住期间写入成品条目并收紧预算，然后 Close()；
//   - Close 返回后再放行 hook → 淘汰必然发生在 Close 之后 → enqueueReap
//     必然进入 m.closed 丢弃分支。
//
// 断言 drop>0 保护两件事：旧代码会 panic；新代码若丢掉 m.closed 检查或
// 淘汰没真正发生，丢弃计数为 0，测试会明确失败而不是静默通过。
func TestCloseDuringStartupMaintenance(t *testing.T) {
	dir := t.TempDir()
	scanDone := make(chan struct{})
	releaseAfter := make(chan struct{})

	m, err := New(Options{
		Dir:        dir,
		TmpBudget:  1 << 20,
		IdemBudget: 1 << 40, // 写条目期间不淘汰
		// 0 = 跳过 prune：避免维护动作干扰交错点。
		IdemMaxEntries: 0,
		seedStageHook: func(phase string) {
			if phase != "after" {
				return
			}
			close(scanDone)
			<-releaseAfter
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	defer closeIfOpen(releaseAfter)

	// 等 maintenance 走到「扫描完成、淘汰之前」，从这里开始完全由测试编排。
	waitSeedTestCh(t, scanDone, "seed 扫描完成点")

	const entries = 2
	for j := 0; j < entries; j++ {
		var k [32]byte
		k[0] = 0xAB
		k[1] = byte(j)
		e, existing, aerr := m.Acquire(k)
		if aerr != nil || existing {
			t.Fatalf("Acquire %d: err=%v existing=%v", j, aerr, existing)
		}
		e.SetHead(200, []byte("X: y\n"))
		if aerr := e.Append([]byte("body")); aerr != nil {
			t.Fatalf("Append %d: %v", j, aerr)
		}
		e.Finish(nil)
	}

	// 收紧预算：放行后的淘汰一定命中这些条目，走 removeLocked → enqueueReap。
	m.mu.Lock()
	m.idemBudget = 1
	m.mu.Unlock()

	// maintenance 仍钉在 hook 上，Close 不会与任何投递竞争。
	if err := m.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// 放行：merge（因 gen 变化放弃 seed）→ 淘汰 → m.closed 丢弃分支。
	close(releaseAfter)
	m.waitMaintenance()

	if dropped := m.reapDropped.Load(); dropped == 0 {
		t.Fatalf("Close 之后淘汰没有进入丢弃分支（drop=0）：" +
			"要么 m.closed 检查失效，要么确定性交错没生效")
	} else {
		t.Logf("确定性交错：Close 后丢弃 %d 个 reapItem", dropped)
	}
}

// TestCloseDropReapsCompressedCursors 覆盖 #6 复核 M3：压缩条目在关闭后被
// 丢弃时，两条游标路径都必须走 reapCursor：
//   - it.cur != nil：游标已从条目摘下（无读取方持 readMu）；
//   - it.e != nil：读取方正持有 readMu，游标仍挂在条目上。
//
// 否则解码器 goroutine 只能等进程退出；这里断言游标最终被置 nil。
func TestCloseDropReapsCompressedCursors(t *testing.T) {
	dir := t.TempDir()
	scanDone := make(chan struct{})
	releaseAfter := make(chan struct{})

	m, err := New(Options{
		Dir:            dir,
		TmpBudget:      1 << 20,
		IdemBudget:     1 << 40,
		IdemMaxEntries: 0,
		seedStageHook: func(phase string) {
			if phase != "after" {
				return
			}
			close(scanDone)
			<-releaseAfter
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeIfOpen(releaseAfter)
	defer m.Close()

	waitSeedTestCh(t, scanDone, "seed 扫描完成点")

	var kA, kB [32]byte
	kA[0], kB[0] = 0xC1, 0xC2
	eA := newCompressedIdemEntry(t, m, kA)
	eB := newCompressedIdemEntry(t, m, kB)

	// eB：让 detachCursor 的 TryLock 失败 → removeLocked 走 it.e 分支。
	eB.readMu.Lock()
	locked := true
	defer func() {
		if locked {
			eB.readMu.Unlock()
		}
	}()

	m.mu.Lock()
	m.idemBudget = 1
	m.mu.Unlock()

	if err := m.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	close(releaseAfter)
	m.waitMaintenance()

	if got := m.reapDropped.Load(); got < 2 {
		t.Fatalf("关闭后丢弃数 = %d，want ≥2（两个压缩条目都应被淘汰）", got)
	}
	if got := m.reapCursorOnDrop.Load(); got < 2 {
		t.Fatalf("丢弃分支启动游标回收的次数 = %d，want ≥2"+
			"（it.cur 与 it.e 两条路径都必须走 reapCursor）", got)
	}

	// eA（it.cur 路径）：游标已被后台关闭。
	waitNoCursor(t, eA, 3*time.Second)

	// eB（it.e 路径）：closeCursor 在等 readMu，释放后应完成并置 nil。
	eB.readMu.Unlock()
	locked = false
	waitNoCursor(t, eB, 3*time.Second)
}

// newCompressedIdemEntry 造一个「已完成、已压缩、带解码游标」的 idem 条目。
func newCompressedIdemEntry(t *testing.T, m *Manager, key [32]byte) *Entry {
	t.Helper()
	e, existing, err := m.Acquire(key)
	if err != nil || existing {
		t.Fatalf("acquire: err=%v existing=%v", err, existing)
	}
	if !e.EnableCompression() {
		t.Fatal("条目应仍可申请压缩（尚未写入明文）")
	}
	if err := e.Append(bytes.Repeat([]byte("sse-chunk-"), 1024)); err != nil { // 10KB > MinUseful
		t.Fatal(err)
	}
	if !e.Compressed() {
		t.Fatal("前置条件：10KB 明文应已触发压缩")
	}
	e.Finish(nil)
	if _, rerr := e.ReadFrom(0, 1); rerr != nil {
		t.Fatalf("建立游标失败: %v", rerr)
	}
	if e.cur == nil {
		t.Fatal("前置条件：ReadFrom 后应缓存解码游标")
	}
	return e
}

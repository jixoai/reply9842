package spool

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// 这两个用例确定性覆盖 #7 的两个方向和 promote 的 rename→记账窗口，
// 不依赖 -count 碰运气。钩子只在包内测试里设置（Options 未导出字段）。

func waitSeedTestCh(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(10 * time.Second):
		t.Fatalf("等待 %s 超时", what)
	}
}

func closeIfOpen(ch chan struct{}) {
	select {
	case <-ch:
	default:
		close(ch)
	}
}

// TestSeedMergeAbandonsOnInFlightPromote 扫描期间有 promote 停在
// 「rename 已完成、记账未提交」的窗口：
//   - 旧实现：扫描把该文件算进 n，Store(n) 后 promote 再记账一遍 → 双计；
//   - 新实现：promoting != 0，mergeIdemSeed 放弃 Store，只保留增量。
func TestSeedMergeAbandonsOnInFlightPromote(t *testing.T) {
	dir := t.TempDir()
	scanStarted := make(chan struct{})
	releaseScan := make(chan struct{})
	promoteInWindow := make(chan struct{})
	releasePromote := make(chan struct{})

	m, err := New(Options{
		Dir:        dir,
		TmpBudget:  1 << 20,
		IdemBudget: 1 << 20,
		seedStageHook: func(phase string) {
			if phase != "before" {
				return
			}
			close(scanStarted)
			<-releaseScan
		},
		promoteWindowHook: func() {
			close(promoteInWindow)
			<-releasePromote
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	// LIFO：先释放钩子，再 Close（后者已先注册）。
	defer closeIfOpen(releaseScan)
	defer closeIfOpen(releasePromote)

	// 扫描尚未开始：先把条目写到 tmp/，再让 promotion 停在 rename 之后。
	waitSeedTestCh(t, scanStarted, "seed 扫描前置点")

	var k [32]byte
	k[0] = 1
	e, _, aerr := m.Acquire(k)
	if aerr != nil {
		t.Fatal(aerr)
	}
	e.SetHead(200, []byte("X: y\n"))
	if aerr := e.Append([]byte("body")); aerr != nil {
		t.Fatal(aerr)
	}

	finished := make(chan struct{})
	go func() {
		e.Finish(nil)
		close(finished)
	}()
	waitSeedTestCh(t, promoteInWindow, "promote rename→记账窗口")

	// 扫描在这里运行：能看到已 rename 的 4 字节文件，但记账还没发生。
	close(releaseScan)
	m.waitMaintenance()

	// 放行 promote，让它完成记账。
	close(releasePromote)
	waitSeedTestCh(t, finished, "promote 完成")

	if got := m.idemBytes.Load(); got != 4 {
		t.Fatalf("在途 promote 期间 seed 重复计入：idemBytes=%d, want 4", got)
	}
}

// TestSeedMergeAbandonsOnConcurrentRemove 扫描算完 n 之后、merge 之前发生
// removeLocked 扣账：
//   - 旧实现：Store(n) 把已扣掉的 4 字节写回 → 残留；
//   - 新实现：扫描期间 idemGen/idemRemovals 变了，放弃 Store，保留扣账后的 0。
func TestSeedMergeAbandonsOnConcurrentRemove(t *testing.T) {
	dir := t.TempDir()
	scanBefore := make(chan struct{})
	scanAfter := make(chan struct{})
	releaseBefore := make(chan struct{})
	releaseAfter := make(chan struct{})

	m, err := New(Options{
		Dir:        dir,
		TmpBudget:  1 << 20,
		IdemBudget: 1 << 20,
		seedStageHook: func(phase string) {
			switch phase {
			case "before":
				close(scanBefore)
				<-releaseBefore
			case "after":
				close(scanAfter)
				<-releaseAfter
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	defer closeIfOpen(releaseBefore)
	defer closeIfOpen(releaseAfter)

	waitSeedTestCh(t, scanBefore, "seed 扫描前置点")

	// 扫描开始前先把一条 4 字节条目完整提升到 idem/（记账已提交）。
	var k [32]byte
	k[0] = 2
	e, _, aerr := m.Acquire(k)
	if aerr != nil {
		t.Fatal(aerr)
	}
	e.SetHead(200, []byte("X: y\n"))
	if aerr := e.Append([]byte("body")); aerr != nil {
		t.Fatal(aerr)
	}
	e.Finish(nil)
	if got := m.idemBytes.Load(); got != 4 {
		t.Fatalf("前置条件：idemBytes=%d, want 4", got)
	}

	// 扫描会读到这个文件（n=4），随后停在 merge 之前。
	close(releaseBefore)
	waitSeedTestCh(t, scanAfter, "seed 扫描完成点")

	// 扫描已算完 n，现在扣账：旧实现的 Store(n) 会把这 4 字节写回。
	m.Evict(k)
	if got := m.idemBytes.Load(); got != 0 {
		t.Fatalf("Evict 后 idemBytes=%d, want 0", got)
	}

	close(releaseAfter)
	m.waitMaintenance()

	if got := m.idemBytes.Load(); got != 0 {
		t.Fatalf("扫描后的 remove 扣账被 seed 写回：idemBytes=%d, want 0", got)
	}
}

// TestSeedSkippedHydrateKeepsAccountingNonNegative 覆盖 #7 复核 B2：
// seed 被放弃后，历史 idem 字节没进 idemBytes；Hydrate 把它们装进内存表时
// 必须补记账，否则随后的 Evict 会把计数扣成负数、字节预算永久失效。
//
// 构造：先用一个 Manager 留下 100 字节历史成品；新 Manager 的 seed 扫描
// 完成前制造一次真实 promote（gen 变化）→ seed 放弃。之后 Hydrate 装入
// 历史条目，再 Evict：正确结果是回到 0（此前的 4 字节新条目），绝不为负。
func TestSeedSkippedHydrateKeepsAccountingNonNegative(t *testing.T) {
	dir := t.TempDir()

	// 1) 遗留 100 字节历史成品（真实 sidecar，可被 hydrateOne 还原）。
	var hk [32]byte
	hk[0] = 0x91
	m0, err := New(Options{Dir: dir, TmpBudget: 1 << 20, IdemBudget: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	e0, _, aerr := m0.Acquire(hk)
	if aerr != nil {
		t.Fatal(aerr)
	}
	e0.SetHead(200, []byte("X: y\n"))
	if aerr := e0.Append(make([]byte, 100)); aerr != nil {
		t.Fatal(aerr)
	}
	e0.Finish(nil)
	m0.waitMaintenance()
	if err := m0.Close(); err != nil {
		t.Fatal(err)
	}

	// 2) 新 Manager：扫描完成后、merge 之前 promote 一条 4 字节新条目，
	//    让 gen 变化 → seed 放弃（seedSkipped=true，历史 100 字节不计预算）。
	scanDone := make(chan struct{})
	releaseAfter := make(chan struct{})
	m, err := New(Options{
		Dir:        dir,
		TmpBudget:  1 << 20,
		IdemBudget: 1 << 20,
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

	waitSeedTestCh(t, scanDone, "seed 扫描完成点")

	var k [32]byte
	k[0] = 0x92
	e, _, aerr := m.Acquire(k)
	if aerr != nil {
		t.Fatal(aerr)
	}
	e.SetHead(200, []byte("X: y\n"))
	if aerr := e.Append([]byte("body")); aerr != nil {
		t.Fatal(aerr)
	}
	e.Finish(nil)
	close(releaseAfter)
	m.waitMaintenance()

	if got := m.idemBytes.Load(); got != 4 {
		t.Fatalf("前置条件：seed 应被放弃，idemBytes=%d, want 4", got)
	}

	// 3) Hydrate 装入历史条目：必须补记 100 字节。
	if n := m.Hydrate(context.Background(), 10, 0); n == 0 {
		t.Fatal("Hydrate 未装入历史条目")
	}
	if got := m.idemBytes.Load(); got != 104 {
		// Errorf 而不是 Fatalf：继续走到淘汰，让旧代码同时暴露负计数。
		t.Errorf("Hydrate 后应补记账：idemBytes=%d, want 104", got)
	}

	// 4) 淘汰历史条目：扣 100 后应为 4，绝不能为负。
	m.Evict(hk)
	if got := m.idemBytes.Load(); got < 0 || got != 4 {
		t.Fatalf("淘汰历史条目后 idemBytes=%d, want 4（不得为负）", got)
	}
}

// TestSeedMergeAbandonsOnRemovalBeforeSnapshot 覆盖 #7 复核 M1：
// 扣账发生在 gen 快照之前、文件仍在磁盘（unlink 尚未完成/失败）。
//
// 此时 gen/removals 在快照后都不再变化，只有 removalsBefore != 0 能识别
// 「扫描值里含已扣账文件」。删掉 removals 检查会得到 idemBytes=4（残留）。
func TestSeedMergeAbandonsOnRemovalBeforeSnapshot(t *testing.T) {
	dir := t.TempDir()
	scanBefore := make(chan struct{})
	releaseBefore := make(chan struct{})

	m, err := New(Options{
		Dir:        dir,
		TmpBudget:  1 << 20,
		IdemBudget: 1 << 20,
		seedStageHook: func(phase string) {
			if phase != "before" {
				return
			}
			close(scanBefore)
			<-releaseBefore
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	defer closeIfOpen(releaseBefore)

	waitSeedTestCh(t, scanBefore, "seed 扫描前置点")

	// 4 字节成品 → idem 记账 4；Evict 扣账到 0，removals/gen 都已 bump。
	var k [32]byte
	k[0] = 0x93
	e, _, aerr := m.Acquire(k)
	if aerr != nil {
		t.Fatal(aerr)
	}
	e.SetHead(200, []byte("X: y\n"))
	if aerr := e.Append([]byte("body")); aerr != nil {
		t.Fatal(aerr)
	}
	e.Finish(nil)
	m.Evict(k)
	m.flushReap() // 等真实 unlink 完成，排除「reap 与写回文件」的竞争

	// 把 .dat 写回去，模拟生产上「扣账已发生、unlink 尚未完成/失败」的
	// 状态（XFS 慢盘、文件被占用）。扫描会看到这 4 字节。
	path := filepath.Join(dir, "idem", fmt.Sprintf("%x.dat", k[:16]))
	if werr := os.WriteFile(path, []byte("body"), 0o600); werr != nil {
		t.Fatal(werr)
	}

	// 放行扫描：gen 快照在 Evict 之后，扫描期间无任何记账变化。
	close(releaseBefore)
	m.waitMaintenance()

	if got := m.idemBytes.Load(); got != 0 {
		t.Fatalf("扫描前已扣账、文件仍在磁盘：seed 不应写回，idemBytes=%d, want 0", got)
	}
}

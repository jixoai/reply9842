package spool

import (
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

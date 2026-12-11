package spool

import (
	"testing"
	"time"
)

// TestSeedCommitExcludesInFlightWrite 覆盖 #7 复核 MAJOR-1：seed 的
// 「最终检查 → 读 cur → Store」与 idem 写入登记必须互斥。
//
// 场景：磁盘上有一条 3000 字节历史成品（seed 扫描值 n=3000，尚未计入），
// 另有一条 0 字节的 in-process idem 条目。merge 读到 cur=0 后暂停，写入方
// 追加 500 字节并完成记账：
//   - 旧实现：记账先完成（cur=500），随后 Store(n=3000) 覆盖掉 500 →
//     idemBytes=3000，磁盘实际 3500；
//   - 新实现：写入登记被 idemCommitMu 写锁挡住，Store 之后才记账 →
//     idemBytes=3500。
func TestSeedCommitExcludesInFlightWrite(t *testing.T) {
	dir := t.TempDir()

	// 1) 造一条 3000 字节历史成品（上一个进程遗留）。
	var hk [32]byte
	hk[0] = 0x81
	m0, err := New(Options{Dir: dir, TmpBudget: 1 << 20, IdemBudget: 8 << 20})
	if err != nil {
		t.Fatal(err)
	}
	h, _, aerr := m0.Acquire(hk)
	if aerr != nil {
		t.Fatal(aerr)
	}
	h.SetHead(200, []byte("X: y\n"))
	if aerr := h.Append(make([]byte, 3000)); aerr != nil {
		t.Fatal(aerr)
	}
	h.Finish(nil)
	m0.waitMaintenance()
	if err := m0.Close(); err != nil {
		t.Fatal(err)
	}

	// 2) 新 Manager：seed 在扫描前停住，先在内存里建一条 0 字节 idem 条目。
	scanBefore := make(chan struct{})
	releaseScan := make(chan struct{})
	commitWindow := make(chan struct{})
	releaseCommit := make(chan struct{})

	m, err := New(Options{
		Dir:            dir,
		TmpBudget:      1 << 20,
		IdemBudget:     8 << 20,
		IdemMaxEntries: 0,
		seedStageHook: func(phase string) {
			if phase != "before" {
				return
			}
			close(scanBefore)
			<-releaseScan
		},
		seedCommitHook: func() {
			close(commitWindow)
			<-releaseCommit
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	defer closeIfOpen(releaseScan)
	defer closeIfOpen(releaseCommit)

	waitSeedTestCh(t, scanBefore, "seed 扫描前置点")

	var k [32]byte
	k[0] = 0x82
	e, _, aerr := m.Acquire(k)
	if aerr != nil {
		t.Fatal(aerr)
	}
	e.SetHead(200, []byte("X: y\n"))
	if err := m.Detach(e); err != nil { // 0 字节也进 idem/，但 n 只来自历史文件
		t.Fatal(err)
	}

	// 3) 放行扫描：n=3000（历史文件），gen 快照包含上面的 promote。
	close(releaseScan)
	waitSeedTestCh(t, commitWindow, "seed 提交窗口（cur 已读、Store 之前）")

	// 4) 在提交窗口内追加 500 字节：旧实现会在这里完成记账。
	appendDone := make(chan error, 1)
	go func() { appendDone <- e.Append(make([]byte, 500)) }()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if m.idemBytes.Load() == 500 {
			break // 旧实现已记账；新实现会一直保持 0（被写锁挡住）
		}
		time.Sleep(time.Millisecond)
	}

	close(releaseCommit)
	m.waitMaintenance()
	if aerr := <-appendDone; aerr != nil {
		t.Fatal(aerr)
	}

	if got := m.idemBytes.Load(); got != 3500 {
		t.Fatalf("seed 提交覆盖了在途写入的增量：idemBytes=%d, want 3500（磁盘 3000+500）", got)
	}
}

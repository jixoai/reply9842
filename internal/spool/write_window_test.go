package spool

import (
	"testing"
)

// TestSeedMergeAbandonsOnInFlightWrite 覆盖 #7 复核 B1：写路径先 WriteAt
// 后记账，扫描落在「文件已变大、gen 尚未 bump」的窗口。
//
// 旧实现（只检查 gen）：扫描读到 1500 字节，Store(1500) 后写侧再记账
// +500 → idemBytes=2000；正确值是 1500。
// 新实现：idemWrites != 0，mergeIdemSeed 放弃 Store，只保留增量。
func TestSeedMergeAbandonsOnInFlightWrite(t *testing.T) {
	dir := t.TempDir()
	scanStarted := make(chan struct{})
	releaseScan := make(chan struct{})
	writeInWindow := make(chan struct{})
	releaseWrite := make(chan struct{})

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
		writeWindowHook: func() {
			close(writeInWindow)
			<-releaseWrite
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	defer closeIfOpen(releaseScan)
	defer closeIfOpen(releaseWrite)

	waitSeedTestCh(t, scanStarted, "seed 扫描前置点")

	// 先把 1000 字节条目提升到 idem/（记账 1000），再发起一次 500 字节
	// 追加，停在「WriteAt 已生效（文件 1500）、记账未提交（计数仍 1000）」。
	var k [32]byte
	k[0] = 3
	e, _, aerr := m.Acquire(k)
	if aerr != nil {
		t.Fatal(aerr)
	}
	e.SetHead(200, []byte("X: y\n"))
	if aerr := e.Append(make([]byte, 1000)); aerr != nil {
		t.Fatal(aerr)
	}
	if err := m.Detach(e); err != nil {
		t.Fatal(err)
	}
	if got := m.idemBytes.Load(); got != 1000 {
		t.Fatalf("前置条件：idemBytes=%d, want 1000", got)
	}

	appendDone := make(chan error, 1)
	go func() { appendDone <- e.Append(make([]byte, 500)) }()
	waitSeedTestCh(t, writeInWindow, "idem 写窗口（WriteAt 后、记账前）")

	// 扫描此刻看到 1500 字节；gen 未变，只能靠 idemWrites 识别在途写。
	close(releaseScan)
	m.waitMaintenance()
	close(releaseWrite)
	if aerr := <-appendDone; aerr != nil {
		t.Fatal(aerr)
	}

	if got := m.idemBytes.Load(); got != 1500 {
		t.Fatalf("写侧在途期间 seed 重复计入：idemBytes=%d, want 1500", got)
	}
}

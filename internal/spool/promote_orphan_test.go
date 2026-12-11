package spool

import (
	"fmt"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

// TestPromoteOrphanCleanupKeepsPrefixCollisionFile 覆盖 #7 复核 m3：
// promote 在 rename 成功后才发现条目已被淘汰，要 best-effort 清理无主文件；
// 但 idem 文件名只由 key[:16] 决定，清理前必须确认 newPath 仍是本次 rename
// 的文件（inode），否则 128-bit 前缀碰撞的另一条会把新文件误删。
func TestPromoteOrphanCleanupKeepsPrefixCollisionFile(t *testing.T) {
	dir := t.TempDir()
	paused := make(chan struct{})
	release := make(chan struct{})
	var first atomic.Bool

	m, err := New(Options{
		Dir:        dir,
		TmpBudget:  1 << 20,
		IdemBudget: 1 << 20,
		promoteWindowHook: func() {
			if first.CompareAndSwap(false, true) {
				close(paused)
				<-release
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	defer closeIfOpen(release)

	// 前 16 字节相同、完整 key 不同：两者映射到同一个 idem 文件名。
	var kA, kB [32]byte
	for i := 0; i < 16; i++ {
		kA[i], kB[i] = 0x33, 0x33
	}
	kA[16], kB[16] = 0x01, 0x02

	// A：promote 停在「rename 完成、记账未提交」窗口。
	eA, _, aerr := m.Acquire(kA)
	if aerr != nil {
		t.Fatal(aerr)
	}
	eA.SetHead(200, []byte("X: y\n"))
	if aerr := eA.Append([]byte("AAAA")); aerr != nil {
		t.Fatal(aerr)
	}
	finishA := make(chan struct{})
	go func() {
		eA.Finish(nil)
		close(finishA)
	}()
	waitSeedTestCh(t, paused, "A 的 promote rename 窗口")

	// A 在窗口内被淘汰；先等它的 reap 项处理完（tmp 路径已不存在，避免它
	// 误删 B 将要创建的同前缀 tmp 文件），随后 B promote 到同一个 idem 路径
	//（覆盖 A 的文件）。
	m.Evict(kA)
	m.flushReap()
	eB, _, aerr := m.Acquire(kB)
	if aerr != nil {
		t.Fatal(aerr)
	}
	eB.SetHead(200, []byte("X: y\n"))
	if aerr := eB.Append([]byte("BBBB")); aerr != nil {
		t.Fatal(aerr)
	}
	eB.Finish(nil)

	// 放行 A：它发现条目已被淘汰，只能在锁外清理「自己的」无主文件。
	close(release)
	waitSeedTestCh(t, finishA, "A 的 promote 收尾")

	path := filepath.Join(dir, "idem", fmt.Sprintf("%x.dat", kA[:16]))
	if _, serr := os.Stat(path); serr != nil {
		t.Fatalf("孤儿清理误删了前缀碰撞新条目的文件（%s）: %v", path, serr)
	}
	if got, rerr := eB.ReadFrom(0, 4); rerr != nil || string(got) != "BBBB" {
		t.Fatalf("B 条目读取失败: got=%q err=%v", got, rerr)
	}
	if _, ok := m.entries[kB]; !ok {
		t.Fatal("B 条目应仍在内存表中")
	}
}

package spool

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// TestCloseDuringStartupMaintenance 回归 #6：Close 与 startupMaintenance 并发。
//
// 旧实现里 Close 在锁外 close(m.reap)，而 startupMaintenance 末尾的
// evictOutsideLock → removeLocked → enqueueReap 仍可能在锁内把条目投进
// 已关闭的 channel，直接 panic: send on closed channel。CI 的 -short
// 因此 2/2 复现。
//
// 复现手法：
//   - 预置少量 idem 文件，稍微拖慢 startupMaintenance 的启动扫描，让「New
//     后立刻写条目再 Close」稳定落在扫描/淘汰窗口内（实测无预置也能命中，
//     预置只是让窗口更宽）；
//   - 条目先按充足预算写完，再在 Close 前收紧预算，保证 maintenance 的
//     淘汰阶段一定还有内存条目可删（淘汰路径才会走到 enqueueReap）；
//   - 每轮 Close 后等 maintenance 收尾，避免后台 goroutine 跨轮堆积，
//     同时使淘汰一定发生在 Close 之后（panic 发生在测试 goroutine 之外，
//     不 wait 的话最后几轮可能来不及执行）。
//   - 每条断言 drop>0：不能只以「不 panic」为判据。若本环境 200 轮都没走到
//     enqueueReap 的 m.closed 丢弃分支，测试会 t.Fatalf 说明「无保护力」，
//     而不是静默通过（复核 M1）。
func TestCloseDuringStartupMaintenance(t *testing.T) {
	dir := t.TempDir()
	idemDir := filepath.Join(dir, "idem")
	if err := os.MkdirAll(idemDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// 预置文件只用于拖慢 seedIdemBytesFromDisk 的目录扫描；
	// 不建 sidecar，Acquire 不会命中它们。
	const seedFiles = 64
	for i := 0; i < seedFiles; i++ {
		name := fmt.Sprintf("zzseed%06d.dat", i)
		if err := os.WriteFile(filepath.Join(idemDir, name), []byte("seed"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	const rounds = 200
	const perRound = 2
	var dropped uint64
	for iter := 0; iter < rounds; iter++ {
		m, err := New(Options{
			Dir:        dir,
			TmpBudget:  1 << 20,
			IdemBudget: 1 << 40, // 写条目期间不淘汰
			// 0 = 跳过 prune：pruneIdemTo 会把预置的旧文件删光。
			IdemMaxEntries: 0,
		})
		if err != nil {
			t.Fatalf("第 %d 轮 New: %v", iter, err)
		}

		// 写若干 4 字节的成品条目（Finish → promote 到 idem/）。
		// 此时预算充足，请求路径的 evictOutsideLock 不会删任何东西。
		for j := 0; j < perRound; j++ {
			var k [32]byte
			k[0] = 0xAB // 与预置文件名（zzseed...，非十六进制 key 路径）区分
			k[1] = byte(iter)
			k[2] = byte(iter >> 8)
			k[3] = byte(j)
			e, _, aerr := m.Acquire(k)
			if aerr != nil {
				t.Fatalf("第 %d 轮 Acquire: %v", iter, aerr)
			}
			e.SetHead(200, []byte("X: y\n"))
			if aerr := e.Append([]byte("body")); aerr != nil {
				t.Fatalf("第 %d 轮 Append: %v", iter, aerr)
			}
			e.Finish(nil)
		}

		// 收紧预算：让仍在跑启动整理的 maintenance 在 Close 之后命中淘汰，
		// 从而走 removeLocked → enqueueReap。
		m.mu.Lock()
		m.idemBudget = 1
		m.mu.Unlock()

		if err := m.Close(); err != nil {
			t.Fatalf("第 %d 轮 Close: %v", iter, err)
		}
		// 旧实现会在这里 panic（maintenance 的 enqueueReap 撞上已关闭的
		// reap channel）。
		m.waitMaintenance()
		dropped += m.reapDropped.Load()
	}
	// 关键断言：确实有一轮让 Close 之后的淘汰走到丢弃分支。没有它，
	// 本测试只能证明「没 panic」，可能因为 maintenance 抢先跑完而假绿。
	if dropped == 0 {
		t.Fatalf("本环境 %d 轮都未触发 Close 后的 enqueueReap 丢弃分支，"+
			"测试对此环境无保护力（需加大预置条目/轮次）", rounds)
	}
	t.Logf("%d 轮中累计丢弃 %d 个 reapItem（关闭后淘汰）", rounds, dropped)
}

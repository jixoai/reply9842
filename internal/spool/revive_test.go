package spool

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// 前置：用一个 Manager 留下一条 4 字节历史成品，返回第二个 Manager（seed
// 已采纳 n=4）。这些用例都要求 seedDone && !seedSkipped，否则 Hydrate/冷
// 加载本来就会补记账，掩盖「插入已淘汰条目」的问题。
func seedOneHistorical(t *testing.T, dir string, hk [32]byte) *Manager {
	t.Helper()
	m0, err := New(Options{Dir: dir, TmpBudget: 1 << 20, IdemBudget: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	e, _, aerr := m0.Acquire(hk)
	if aerr != nil {
		t.Fatal(aerr)
	}
	e.SetHead(200, []byte("X: y\n"))
	if aerr := e.Append([]byte("body")); aerr != nil {
		t.Fatal(aerr)
	}
	e.Finish(nil)
	m0.waitMaintenance()
	if err := m0.Close(); err != nil {
		t.Fatal(err)
	}

	m, err := New(Options{Dir: dir, TmpBudget: 1 << 20, IdemBudget: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	m.waitMaintenance()
	if got := m.idemBytes.Load(); got != 4 {
		t.Fatalf("前置条件：seed 应采纳 4 字节，got %d", got)
	}
	return m
}

// TestHydrateDoesNotReviveEvictedEntry 覆盖 #7/#8 复核 MAJOR-2：
// Hydrate 锁外读文件、锁内插入；期间若某 key 被淘汰（且 reap 已清掉 tomb），
// 旧实现会把幽灵条目插回表里，之后再次淘汰会把记账扣成负数。
func TestHydrateDoesNotReviveEvictedEntry(t *testing.T) {
	dir := t.TempDir()
	var hk [32]byte
	hk[0] = 0x91
	m := seedOneHistorical(t, dir, hk)
	defer m.Close()

	hydrateReady := make(chan struct{})
	releaseHydrate := make(chan struct{})
	hydrateDone := make(chan struct{})
	m.hydrateInsertHook = func() {
		close(hydrateReady)
		<-releaseHydrate
	}
	go func() {
		m.Hydrate(context.Background(), 10, 0)
		close(hydrateDone)
	}()
	defer closeIfOpen(releaseHydrate)

	waitSeedTestCh(t, hydrateReady, "Hydrate 读文件完成、插表之前")

	// 请求路径冷加载同一个 key，然后淘汰并等 reap 清掉 tomb。
	if _, existing, aerr := m.Acquire(hk); aerr != nil || !existing {
		t.Fatalf("冷加载应命中历史条目: err=%v existing=%v", aerr, existing)
	}
	m.Evict(hk)
	m.flushReap()
	if got := m.idemBytes.Load(); got != 0 {
		t.Fatalf("前置条件：淘汰后 idemBytes=%d, want 0", got)
	}

	close(releaseHydrate)
	<-hydrateDone

	if _, ok := m.entries[hk]; ok {
		// 旧代码会走到这里：幽灵条目被插回，再淘汰一次扣成 -4。
		m.Evict(hk)
		t.Fatalf("Hydrate 复活了已淘汰条目：再次淘汰后 idemBytes=%d（旧代码 -4）",
			m.idemBytes.Load())
	}
	if got := m.idemBytes.Load(); got != 0 {
		t.Fatalf("Hydrate 跳过后 idemBytes=%d, want 0", got)
	}
}

// TestColdLoadDoesNotReviveEvictedEntry 覆盖 MAJOR-2 冷加载路径：
// loadIdemByKey 读文件与插表之间若发生淘汰（tomb 已被 reap 清掉），
// 旧实现会把幽灵条目插回表里；新实现检测 epoch 变化后按 miss 处理，
// 继续创建新的 tmp 条目。
func TestColdLoadDoesNotReviveEvictedEntry(t *testing.T) {
	dir := t.TempDir()
	var hk [32]byte
	hk[0] = 0x92
	m := seedOneHistorical(t, dir, hk)
	defer m.Close()

	paused := make(chan struct{})
	releaseCold := make(chan struct{})
	var first atomic.Bool
	m.coldLoadHook = func() {
		if first.CompareAndSwap(false, true) {
			close(paused)
			<-releaseCold
		}
	}
	defer closeIfOpen(releaseCold)

	type result struct {
		e        *Entry
		existing bool
		err      error
	}
	resCh := make(chan result, 1)
	go func() {
		e, existing, err := m.Acquire(hk)
		resCh <- result{e, existing, err}
	}()
	waitSeedTestCh(t, paused, "冷加载读文件完成、插表之前")

	// 第二个请求正常插入并淘汰该 key，reap 完成后 tomb 被清掉。
	if _, existing, aerr := m.Acquire(hk); aerr != nil || !existing {
		t.Fatalf("第二个 Acquire 应命中: err=%v existing=%v", aerr, existing)
	}
	m.Evict(hk)
	m.flushReap()
	if got := m.idemBytes.Load(); got != 0 {
		t.Fatalf("前置条件：淘汰后 idemBytes=%d, want 0", got)
	}

	close(releaseCold)
	res := <-resCh
	if res.err != nil {
		t.Fatal(res.err)
	}
	if res.existing {
		// 旧代码：把已淘汰的条目插回表里，再淘汰扣成 -4。
		m.Evict(hk)
		t.Fatalf("冷加载复活了已淘汰条目：existing=true，再次淘汰后 idemBytes=%d（旧代码 -4）",
			m.idemBytes.Load())
	}
	res.e.mu.Lock()
	inIdem := res.e.inIdem
	res.e.mu.Unlock()
	if inIdem {
		t.Fatal("epoch 变化后应新建 tmp 条目，而不是复用已淘汰的 idem 条目")
	}
	m.Evict(hk)
	if got := m.idemBytes.Load(); got < 0 {
		t.Fatalf("idemBytes 不应为负：%d", got)
	}
}

// TestHydrateOneBadSidecarSignalsRemovalOnlyWhenDatExists 覆盖复核 m2：
// sidecar 存在但 key 损坏时，只有 .dat 真的存在才算一次 idem 摘除；
// 陈旧 .meta / 冷查 miss 不应让 seed 误判为有并发变更。
func TestHydrateOneBadSidecarSignalsRemovalOnlyWhenDatExists(t *testing.T) {
	dir := t.TempDir()
	m, err := New(Options{Dir: dir, TmpBudget: 1 << 20, IdemBudget: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	idem := filepath.Join(dir, "idem")
	// 只有坏 .meta、没有 .dat：不算摘除。
	if werr := os.WriteFile(filepath.Join(idem, "aa.meta"), []byte(`{"key":"zz"}`), 0o600); werr != nil {
		t.Fatal(werr)
	}
	before := m.idemRemovals.Load()
	if _, ok := m.hydrateOne("aa.dat"); ok {
		t.Fatal("坏 sidecar 不应水合成功")
	}
	if got := m.idemRemovals.Load(); got != before {
		t.Fatalf("没有 .dat 时不应计摘除：removals=%d, want %d", got, before)
	}

	// .dat 存在 + 坏 key：应计一次摘除。
	if werr := os.WriteFile(filepath.Join(idem, "bb.dat"), []byte("xxxx"), 0o600); werr != nil {
		t.Fatal(werr)
	}
	if werr := os.WriteFile(filepath.Join(idem, "bb.meta"), []byte(`{"key":"zz"}`), 0o600); werr != nil {
		t.Fatal(werr)
	}
	if _, ok := m.hydrateOne("bb.dat"); ok {
		t.Fatal("坏 key 不应水合成功")
	}
	if got := m.idemRemovals.Load(); got != before+1 {
		t.Fatalf(".dat 存在时应计一次摘除：removals=%d, want %d", got, before+1)
	}
}

// TestHydrateDoesNotRevivePreSnapshotEvictedEntry 覆盖最终复核 BLOCKER：
// 淘汰发生在 Hydrate 的 epoch 快照之前，且 reap 在「Hydrate 读完文件、
// 装表之前」完成 unlink+clearTomb。此时 epoch 复查看不出变化、插入点 tomb
// 也已为空，只有 hydrateOne 在解出完整 key 后、stat 前复查 tomb 能拦住。
func TestHydrateDoesNotRevivePreSnapshotEvictedEntry(t *testing.T) {
	dir := t.TempDir()
	var hk [32]byte
	hk[0] = 0x94
	m := seedOneHistorical(t, dir, hk)
	defer m.Close()

	// 先冷加载进内存表，之后才能 Evict。
	if _, existing, aerr := m.Acquire(hk); aerr != nil || !existing {
		t.Fatalf("冷加载应命中历史条目: err=%v existing=%v", aerr, existing)
	}

	// reaper 在 A 的 unlink 之前挡住：文件仍在磁盘、tomb 仍在。
	reapEntered := make(chan struct{})
	releaseReap := make(chan struct{})
	var blocked atomic.Bool
	m.reapHook = func(it reapItem) {
		if it.key == hk && blocked.CompareAndSwap(false, true) {
			close(reapEntered)
			<-releaseReap
		}
	}
	defer closeIfOpen(releaseReap)

	m.Evict(hk)
	waitSeedTestCh(t, reapEntered, "A 的 reap 在 unlink 之前")

	// Hydrate 在 Evict 之后才开始：epoch 快照已是淘汰后的值。
	hydrateReady := make(chan struct{})
	releaseHydrate := make(chan struct{})
	m.hydrateInsertHook = func() {
		close(hydrateReady)
		<-releaseHydrate
	}
	defer closeIfOpen(releaseHydrate)
	hydrateDone := make(chan struct{})
	go func() {
		m.Hydrate(context.Background(), 10, 0)
		close(hydrateDone)
	}()
	waitSeedTestCh(t, hydrateReady, "Hydrate 读完文件、装表之前")

	// 放行 reaper：unlink 成功并 clearTomb，插入点已经没有 tomb 可查。
	close(releaseReap)
	path := filepath.Join(dir, "idem", fmt.Sprintf("%x.dat", hk[:16]))
	deadline := time.Now().Add(3 * time.Second)
	for {
		m.mu.Lock()
		_, stillTomb := m.tomb[hk]
		m.mu.Unlock()
		if !stillTomb {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("等待 reap 清理 tomb 超时")
		}
		time.Sleep(time.Millisecond)
	}
	if _, serr := os.Stat(path); !os.IsNotExist(serr) {
		t.Fatalf("前置条件：reap 应已 unlink，stat err=%v", serr)
	}

	close(releaseHydrate)
	<-hydrateDone

	if _, ok := m.entries[hk]; ok {
		m.Evict(hk)
		t.Fatalf("Hydrate 复活了 epoch 快照之前已淘汰的条目：再淘汰后 idemBytes=%d（旧代码 -4）",
			m.idemBytes.Load())
	}
	if got := m.idemBytes.Load(); got != 0 {
		t.Fatalf("idemBytes=%d, want 0", got)
	}
}

// TestColdLoadRetriesWhenOtherEntryEvicted 覆盖最终复核 MINOR-2：
// 全局 epoch 会因**无关** key 的淘汰而变化；冷加载不应因此把完好的 idem
// 文件误判成 miss、回落到空 tmp 条目。新实现在 epoch 变化但本 key tomb
// 为空时刷新快照重试一次。
func TestColdLoadRetriesWhenOtherEntryEvicted(t *testing.T) {
	dir := t.TempDir()
	m0, err := New(Options{Dir: dir, TmpBudget: 1 << 20, IdemBudget: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	var kA, kB [32]byte
	kA[0], kB[0] = 0x95, 0x96
	for _, k := range [][32]byte{kA, kB} {
		e, _, aerr := m0.Acquire(k)
		if aerr != nil {
			t.Fatal(aerr)
		}
		e.SetHead(200, []byte("X: y\n"))
		if aerr := e.Append([]byte("body")); aerr != nil {
			t.Fatal(aerr)
		}
		e.Finish(nil)
	}
	m0.waitMaintenance()
	if err := m0.Close(); err != nil {
		t.Fatal(err)
	}

	m, err := New(Options{Dir: dir, TmpBudget: 1 << 20, IdemBudget: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	m.waitMaintenance()

	paused := make(chan struct{})
	releaseCold := make(chan struct{})
	var first atomic.Bool
	m.coldLoadHook = func() {
		if first.CompareAndSwap(false, true) {
			close(paused)
			<-releaseCold
		}
	}
	defer closeIfOpen(releaseCold)

	type result struct {
		e        *Entry
		existing bool
		err      error
	}
	resCh := make(chan result, 1)
	go func() {
		e, existing, aerr := m.Acquire(kA)
		resCh <- result{e, existing, aerr}
	}()
	waitSeedTestCh(t, paused, "A 冷加载读完、插表前")

	// 插入并淘汰无关的 B：全局 epoch +1，但 A 的 tomb 仍为空。
	if _, existing, aerr := m.Acquire(kB); aerr != nil || !existing {
		t.Fatalf("B 冷加载应命中: err=%v existing=%v", aerr, existing)
	}
	m.Evict(kB)
	m.flushReap()

	close(releaseCold)
	res := <-resCh
	if res.err != nil {
		t.Fatal(res.err)
	}
	if !res.existing {
		t.Fatalf("无关条目淘汰误伤了 A 的冷加载：回落到空 tmp（existing=false, written=%d）",
			res.e.Written())
	}
	if !res.e.IsComplete() {
		t.Fatal("A 应命中完整的 idem 条目，而不是 new tmp")
	}
}

// TestReapFailureKeepsTomb 覆盖最终复核 MINOR-1：unlink 失败时必须保留
// tomb，否则「clearTomb ⇒ 文件已 unlink」被破坏，仍留在磁盘上的文件会被
// Hydrate/冷加载当成品复活。
func TestReapFailureKeepsTomb(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root 会绕过目录写权限，无法模拟 unlink 失败")
	}
	dir := t.TempDir()
	m, err := New(Options{Dir: dir, TmpBudget: 1 << 20, IdemBudget: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	var k [32]byte
	k[0] = 0x97
	e, _, aerr := m.Acquire(k)
	if aerr != nil {
		t.Fatal(aerr)
	}
	e.SetHead(200, []byte("X: y\n"))
	if aerr := e.Append([]byte("body")); aerr != nil {
		t.Fatal(aerr)
	}
	e.Finish(nil)

	idemDir := filepath.Join(dir, "idem")
	if cerr := os.Chmod(idemDir, 0o500); cerr != nil {
		t.Fatal(cerr)
	}
	defer os.Chmod(idemDir, 0o700)

	m.Evict(k)
	m.flushReap()

	m.mu.Lock()
	_, tomb := m.tomb[k]
	m.mu.Unlock()
	if !tomb {
		t.Fatal("unlink 失败后 tomb 应保留（旧代码会无条件 clearTomb，随后可被冷加载复活）")
	}
	path := filepath.Join(idemDir, fmt.Sprintf("%x.dat", k[:16]))
	if _, serr := os.Stat(path); serr != nil {
		t.Fatalf("前置条件：unlink 失败、文件应仍在: %v", serr)
	}
	if _, ok := m.loadIdemByKey(k); ok {
		t.Fatal("tomb 保留时 loadIdemByKey 不应复活该文件")
	}
}

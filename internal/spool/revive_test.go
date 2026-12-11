package spool

import (
	"context"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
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

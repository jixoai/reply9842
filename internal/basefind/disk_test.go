package basefind

// 磁盘化改造（2026-12-01）的验收测试，四类证据：
//  1. 等价性：指纹版 Pick 与逐字节参考实现给出同样的 reused
//  2. 内存上限：记住 N MB 历史后，Go 堆增长必须远小于历史体积
//  3. 磁盘生命周期：淘汰/Forget/Close 都要真的删文件
//  4. 退化路径：落盘不可用、文件被删，都不能崩也不能选错

import (
	"bytes"
	"math/rand"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

// randBody 造一条可控的请求体。
func randBody(seed int64, size int) []byte {
	rnd := rand.New(rand.NewSource(seed))
	b := make([]byte, size)
	for i := range b {
		b[i] = byte(rnd.Intn(256))
	}
	return b
}

// mutate 复制 base，并在若干位置写随机字节（模拟 agent 请求的小改动）。
func mutate(base []byte, seed int64, edits int) []byte {
	rnd := rand.New(rand.NewSource(seed))
	b := make([]byte, len(base))
	copy(b, base)
	for k := 0; k < edits; k++ {
		off := rnd.Intn(len(b) - 64)
		for j := 0; j < 16; j++ {
			b[off+j] = byte(rnd.Intn(256))
		}
	}
	return b
}

// TestSketchMatchesReference 指纹版与逐字节版必须给出完全相同的 reused。
//
// 这是整个改造的正确性底线：换索引实现不能改变「选哪条基线」。
func TestSketchMatchesReference(t *testing.T) {
	rnd := rand.New(rand.NewSource(7))
	for trial := 0; trial < 30; trial++ {
		size := 64<<10 + rnd.Intn(256<<10)
		base := randBody(int64(trial), size)
		newBody := mutate(base, int64(1000+trial), 1+rnd.Intn(6))

		f := New(t.TempDir(), 64)
		f.Remember(base)

		seed := f.seed
		wins := windowHashes(seed, newBody)
		sketch := sketchFor(seed, base)
		got := scanReuse(wins, sketch, len(base))

		_, want := blockReuse(newBody, base)
		// 参考实现按基线长度截断；scanReuse 在 reused >= baseSize 时 break，
		// 两者都受同一上限约束。
		if got != want {
			t.Fatalf("trial %d: sketch reused=%d, reference=%d (base=%d, new=%d)",
				trial, got, want, len(base), len(newBody))
		}
	}
}

// TestDiskBackedDoesNotRetainBodies 历史体积必须落在磁盘，堆增长要有上界。
func TestDiskBackedDoesNotRetainBodies(t *testing.T) {
	dir := t.TempDir()
	f := New(dir, 128)

	const (
		n    = 16
		size = 2 << 20
	)
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)

	for i := 0; i < n; i++ {
		body := make([]byte, size)
		for j := 0; j < 256; j++ { // 内容随 i 变化，避免 dedup
			body[j] = byte(i)
		}
		f.Remember(body)
		body = nil
	}
	runtime.GC()
	runtime.ReadMemStats(&after)

	if got := f.Bytes(); got != n*size {
		t.Fatalf("Bytes()=%d，期望 %d（磁盘占用）", got, n*size)
	}
	// 内存里只应剩指纹：16 条 × 2MB/4K × 8B = 64KB，加容器开销几十 KB。
	// 给 4MB 余量，防止把「真的把 body 留在堆上」放过去。
	growth := int64(after.HeapAlloc) - int64(before.HeapAlloc)
	if growth > 4<<20 {
		t.Fatalf("堆增长 %.1f MB，历史应当只占磁盘（%d MB）", float64(growth)/(1<<20), n*size>>20)
	}

	// 每条都应有实体文件
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("readdir: %v", err)
	}
	if len(entries) != n {
		t.Fatalf("目录里 %d 个文件，期望 %d", len(entries), n)
	}
}

// TestEvictRemovesFiles 预算淘汰必须同步删文件，否则磁盘会无限涨。
func TestEvictRemovesFiles(t *testing.T) {
	dir := t.TempDir()
	f := New(dir, 1) // 1MB
	bodies := [][]byte{randBody(1, 600<<10), randBody(2, 600<<10), randBody(3, 600<<10)}
	for _, b := range bodies {
		f.Remember(b)
	}
	// 1MB 预算装不下两条 600KB：每加一条就挤掉最旧的，最终只剩 1 条。
	if f.Len() != 1 {
		t.Fatalf("应保留 1 条，实际 %d", f.Len())
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("淘汰后应剩 1 个文件，实际 %d", len(entries))
	}
	// 最旧的（bodies[0]）应被淘汰
	if h, _ := f.Pick(mutate(bodies[0], 9, 1)); !h.IsZero() {
		// 可能被 bodies[1] 命中？内容随机，不会
		t.Fatalf("被淘汰的基线不应还能被选中")
	}
}

// TestForgetRemovesFile Forget 也要删文件。
func TestForgetRemovesFile(t *testing.T) {
	dir := t.TempDir()
	f := New(dir, 64)
	b := randBody(11, 256<<10)
	h := f.Remember(b)
	if !f.Forget(h) {
		t.Fatal("Forget 应返回 true")
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 0 {
		t.Fatalf("Forget 后目录应为空，实际 %d", len(entries))
	}
	if f.Bytes() != 0 {
		t.Fatalf("Bytes() 应归零，实际 %d", f.Bytes())
	}
}

// TestPickToleratesMissingFile 文件被外部删掉时，Pick 跳过它而不是报错。
func TestPickToleratesMissingFile(t *testing.T) {
	dir := t.TempDir()
	f := New(dir, 64)
	base := randBody(21, 256<<10)
	f.Remember(base)
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("应有 1 个文件，实际 %d", len(entries))
	}
	if err := os.Remove(filepath.Join(dir, entries[0].Name())); err != nil {
		t.Fatalf("remove: %v", err)
	}
	if h, b, _ := f.PickWithReuse(mutate(base, 22, 1)); !h.IsZero() || b != nil {
		t.Fatal("文件缺失时应返回零哈希（交给上层发全量）")
	}
	if f.Len() != 1 {
		t.Fatal("Len 反映候选表，不因文件缺失而变")
	}
}

// TestCloseRemovesDir Close 要把落盘目录整个删掉。
func TestCloseRemovesDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "baselines")
	f := New(dir, 64)
	f.Remember(randBody(31, 128<<10))
	f.Close()
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("Close 后目录应不存在，err=%v", err)
	}
}

// TestFallbackWhenDiskUnavailable 落盘不可用时退化为内存模式，功能不降级。
func TestFallbackWhenDiskUnavailable(t *testing.T) {
	parent := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(parent, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	f := New(filepath.Join(parent, "baselines"), 64)
	if f.Err() == nil {
		t.Fatal("期望落盘不可用（父路径是文件）")
	}
	base := randBody(41, 128<<10)
	f.Remember(base)
	if f.Len() != 1 {
		t.Fatal("内存退化模式下仍应记住基线")
	}
	h, b, reused := f.PickWithReuse(mutate(base, 42, 0))
	if h.IsZero() || reused == 0 {
		t.Fatal("内容完全一致时应命中")
	}
	if !bytes.Equal(b, base) {
		t.Fatal("取回的 body 必须与原始一致")
	}
}

// TestConcurrentRememberPick Forget 与 Pick 并发不能崩（配合 -race）。
func TestConcurrentRememberPick(t *testing.T) {
	f := New(t.TempDir(), 8)
	base := randBody(51, 128<<10)
	f.Remember(base)

	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				b := mutate(base, int64(i*100+j), 1)
				f.Remember(b)
				f.PickWithReuse(b)
			}
		}(i)
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for j := 0; j < 20; j++ {
			f.Forget(f.Remember(mutate(base, int64(9000+j), 2)))
			_ = f.Len()
			_ = f.Bytes()
		}
	}()
	wg.Wait()

	// 预算 8MB、每条 128KB，最终不超过预算
	if f.Bytes() > 8<<20 {
		t.Fatalf("超预算: %d", f.Bytes())
	}
}

// TestShortBodiesNeverBecomeCandidates 0/1KB 的 body 不能进候选。
//
// 回归背景（独立复核用 overlay 用例实证）：0 长度基线的比率是 0/0=NaN，
// `NaN < 0.5` 为 false，于是它会被当成「命中」返回空字典，让编码报错并
// 退回全量——而历史里其实有可用的大基线。旧实现靠 `len(base) < blockSize`
// 跳过，改造时漏掉了这个守卫。
func TestShortBodiesNeverBecomeCandidates(t *testing.T) {
	f := New(t.TempDir(), 64)
	f.Remember(nil)
	f.Remember(make([]byte, 1024))
	if f.Len() != 0 {
		t.Fatalf("短 body 不应进候选，实际 %d 条", f.Len())
	}
	big := randBody(61, 256<<10)
	f.Remember(big)
	if f.Len() != 1 {
		t.Fatalf("大 body 应进候选，实际 %d 条", f.Len())
	}
	h, b, reused := f.PickWithReuse(mutate(big, 62, 0))
	if h.IsZero() || len(b) != len(big) || reused == 0 {
		t.Fatalf("应选中大基线：hash=%v len=%d reused=%d", h.IsZero(), len(b), reused)
	}
	// 再来一次空 body，确认不会挤到队首影响后续选择
	f.Remember(nil)
	if h2, b2, _ := f.PickWithReuse(mutate(big, 63, 0)); h2.IsZero() || len(b2) == 0 {
		t.Fatal("空 body 之后仍应选中大基线")
	}
}

// TestTruncatedFileSkipped 文件被截断时不能拿半截字典去编码。
func TestTruncatedFileSkipped(t *testing.T) {
	dir := t.TempDir()
	f := New(dir, 64)
	base := randBody(71, 128<<10)
	f.Remember(base)
	ents, _ := os.ReadDir(dir)
	if len(ents) != 1 {
		t.Fatalf("应有 1 个文件，实际 %d", len(ents))
	}
	path := filepath.Join(dir, ents[0].Name())
	if err := os.Truncate(path, 1000); err != nil {
		t.Fatalf("truncate: %v", err)
	}
	if h, b, _ := f.PickWithReuse(mutate(base, 72, 0)); !h.IsZero() || b != nil {
		t.Fatal("截断的文件应被跳过（返回零哈希）")
	}
}

// TestForeignFilesSurvive 目录里不属于本包的文件不能被清理动作删掉。
func TestForeignFilesSurvive(t *testing.T) {
	dir := t.TempDir() // 已存在的目录：created=false
	foreign := filepath.Join(dir, "keep-me.txt")
	if err := os.WriteFile(foreign, []byte("用户自己的东西"), 0o600); err != nil {
		t.Fatal(err)
	}
	// 放一个符合命名规则的残留，应被清掉
	stale := filepath.Join(dir, strings.Repeat("a", 64)+".bin")
	if err := os.WriteFile(stale, []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}

	f := New(dir, 64)
	f.Remember(randBody(81, 64<<10))
	f.Close()

	if _, err := os.Stat(foreign); err != nil {
		t.Fatalf("外部文件被删了: %v", err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("本包命名规则的残留应被清掉，err=%v", err)
	}
	// Close 不能删别人建的目录
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("预存在的目录被删了: %v", err)
	}
}

// TestOwnDirRemovedOnClose 自己创建的目录在 Close 后应消失。
func TestOwnDirRemovedOnClose(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "baselines") // 不存在 → created=true
	f := New(dir, 64)
	f.Remember(randBody(82, 64<<10))
	f.Close()
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("自己建的目录应被删除，err=%v", err)
	}
}

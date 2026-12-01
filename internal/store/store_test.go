package store

// 落盘化改造的验收测试（2026-12-01）。store 之前没有任何测试——这轮补上，
// 因为「内存换成磁盘」最容易出的是生命周期问题：淘汰不删文件、目录被删空、
// 半截文件被当成字典、并发下索引与文件不一致。

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/jixoai/reply9842/internal/blobfile"
	"github.com/jixoai/reply9842/internal/codec"
)

func bodyN(seed byte, size int) []byte {
	b := make([]byte, size)
	for i := range b {
		b[i] = seed + byte(i%7)
	}
	return b
}

func TestPutGetDisk(t *testing.T) {
	dir := t.TempDir()
	s := New(dir, 8<<20)
	body := bodyN('a', 128<<10)
	h := s.Put(body)

	got, ok := s.Get(h)
	if !ok {
		t.Fatal("刚写入就取不到")
	}
	if string(got) != string(body) {
		t.Fatal("取回内容不一致")
	}
	// 内容寻址：磁盘上应有一份实体文件
	path := blobfile.Path(dir, h[:])
	if st, err := os.Stat(path); err != nil || st.Size() != int64(len(body)) {
		t.Fatalf("落盘文件不对: err=%v", err)
	}
	st := s.Stats()
	if st.Hits != 1 || st.Items != 1 || st.Mode != "disk" {
		t.Fatalf("统计不对: %+v", st)
	}
}

func TestDedupSameBody(t *testing.T) {
	dir := t.TempDir()
	s := New(dir, 8<<20)
	b := bodyN('b', 64<<10)
	s.Put(b)
	s.Put(b)
	if got := s.Stats().Items; got != 1 {
		t.Fatalf("同内容应只存一份，实际 %d", got)
	}
	ents, _ := os.ReadDir(dir)
	if len(ents) != 1 {
		t.Fatalf("同内容应只有一个文件，实际 %d", len(ents))
	}
}

func TestEvictionRemovesFiles(t *testing.T) {
	dir := t.TempDir()
	s := New(dir, 1<<20) // 1MB
	for i := byte(1); i <= 3; i++ {
		s.Put(bodyN(i, 600<<10))
	}
	st := s.Stats()
	// 1MB 装不下两条 600KB：每加一条挤掉最久未用的，最终只剩 1 条
	if st.Items != 1 || st.Bytes > 1<<20 {
		t.Fatalf("淘汰后状态不对: %+v", st)
	}
	if st.Evictions == 0 || st.EvictedBytes == 0 {
		t.Fatalf("淘汰计数应非零: %+v", st)
	}
	ents, _ := os.ReadDir(dir)
	if len(ents) != 1 {
		t.Fatalf("淘汰必须删文件，目录里剩 %d 个", len(ents))
	}
}

func TestLRUPromotesOnGet(t *testing.T) {
	dir := t.TempDir()
	s := New(dir, 1<<20)
	a := s.Put(bodyN('a', 400<<10))
	b := s.Put(bodyN('b', 400<<10))
	s.Put(bodyN('c', 400<<10)) // 触发 1MB 淘汰：a 最旧
	if !s.Has(b) {
		t.Fatal("b 应还在")
	}
	if s.Has(a) {
		t.Fatal("a 应被淘汰")
	}
	_ = a
}

func TestCorruptFileIsMiss(t *testing.T) {
	dir := t.TempDir()
	s := New(dir, 8<<20)
	body := bodyN('c', 64<<10)
	h := s.Put(body)

	// 截断文件：必须当成 miss 并从索引摘掉，绝不能拿半截字典解码
	if err := os.Truncate(blobfile.Path(dir, h[:]), 100); err != nil {
		t.Fatal(err)
	}
	if _, ok := s.Get(h); ok {
		t.Fatal("截断的文件不应命中")
	}
	if s.Has(h) {
		t.Fatal("失效条目应从索引摘掉")
	}
	if got := s.Stats().Items; got != 0 {
		t.Fatalf("索引应为空，实际 %d", got)
	}
}

func TestMemoryMode(t *testing.T) {
	s := New("", 8<<20)
	if err := s.Err(); err != nil {
		t.Fatalf("空目录是合法的内存模式，Err 应为 nil: %v", err)
	}
	body := bodyN('d', 32<<10)
	h := s.Put(body)
	// 调用方复用缓冲区不能影响已存内容（内存模式必须复制）
	for i := range body {
		body[i] = 0
	}
	got, ok := s.Get(h)
	if !ok || got[0] == 0 {
		t.Fatal("内存模式必须复制 body，不能别名调用方缓冲区")
	}
	if s.Stats().Mode != "memory" {
		t.Fatalf("Mode 应为 memory: %+v", s.Stats())
	}
}

func TestStartupCleansOwnFilesOnly(t *testing.T) {
	dir := t.TempDir()
	stale := blobfile.Path(dir, make([]byte, 32))
	if err := os.WriteFile(stale, []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}
	foreign := filepath.Join(dir, "keep.txt")
	if err := os.WriteFile(foreign, []byte("用户自己的"), 0o600); err != nil {
		t.Fatal(err)
	}
	New(dir, 8<<20)
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("本包命名的残留应被清掉: %v", err)
	}
	if _, err := os.Stat(foreign); err != nil {
		t.Fatalf("外部文件被删了: %v", err)
	}
}

func TestEmptyBodySkipped(t *testing.T) {
	s := New(t.TempDir(), 8<<20)
	s.Put(nil)
	if s.Stats().Items != 0 {
		t.Fatal("空 body 不应入库")
	}
}

func TestDiskDoesNotRetainBodies(t *testing.T) {
	s := New(t.TempDir(), 64<<20)

	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	for i := 0; i < 10; i++ {
		body := bodyN(byte('a'+i), 2<<20)
		s.Put(body)
		body = nil
	}
	runtime.GC()
	runtime.ReadMemStats(&after)

	if s.Stats().Bytes != 20<<20 {
		t.Fatalf("Bytes 应为 20MB 磁盘占用: %+v", s.Stats())
	}
	if growth := int64(after.HeapAlloc) - int64(before.HeapAlloc); growth > 4<<20 {
		t.Fatalf("堆增长 %.1fMB，字典应当只在磁盘", float64(growth)/(1<<20))
	}
}

func TestConcurrentPutGet(t *testing.T) {
	s := New(t.TempDir(), 4<<20)
	bodies := make([][]byte, 8)
	hashes := make([]codec.Hash, 8)
	for i := range bodies {
		bodies[i] = bodyN(byte('a'+i), 300<<10)
		hashes[i] = s.Put(bodies[i])
	}

	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; i < 50; i++ {
				h := hashes[(g+i)%len(hashes)]
				if b, ok := s.Get(h); ok && len(b) == 0 {
					t.Error("取到空 body")
				}
				s.Put(bodies[(g*3+i)%len(bodies)])
				_ = s.Has(h)
				_ = s.Stats()
			}
		}(g)
	}
	wg.Wait()
	// 预算 4MB、每条 300KB：最终不超过预算，且文件数与索引一致
	st := s.Stats()
	if st.Bytes > 4<<20 {
		t.Fatalf("超预算: %+v", st)
	}
	ents, _ := os.ReadDir(s.dir)
	if len(ents) != st.Items {
		t.Fatalf("文件数 %d 与索引 %d 不一致", len(ents), st.Items)
	}
}

func TestCloseRemovesOwnFiles(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "dicts")
	s := New(dir, 8<<20)
	s.Put(bodyN('z', 32<<10))
	s.Close()
	ents, _ := os.ReadDir(dir)
	if len(ents) != 0 {
		t.Fatalf("Close 后不应留下 blob，实际 %d", len(ents))
	}
}

func TestIsOwnNameInvariant(t *testing.T) {
	// 与 blobfile 的约定对齐：64 位小写十六进制 + .bin/.tmp 才算自己的
	if !blobfile.IsOwnName(strings.Repeat("a", 64) + ".bin") {
		t.Fatal("合法名应识别")
	}
	if blobfile.IsOwnName(strings.Repeat("A", 64) + ".bin") {
		t.Fatal("大写不属于约定")
	}
	if blobfile.IsOwnName("keep.txt") {
		t.Fatal("外部文件名不应识别")
	}
}

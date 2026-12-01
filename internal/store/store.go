// Package store — 内容寻址的基版本存储（服务端字典缓存）
//
// 正交意图（3 个）：
//  1. hash → body 的 KV，纯内容寻址（无目录、无版本号、无会话状态）
//  2. 字节上限 LRU：淘汰后自然 miss，客户端收到 DeltaMiss 后重发全量
//  3. 内存有界：body 落盘（internal/blobfile 的统一约定），堆上只留索引
//
// 为什么落盘（2026-12-01 owner：服务端峰值内存 ≤200MB、理想 ~100MB）：
// 改造前 256MB 的字典缓存全在堆上，叠加 GOGC 的 2 倍预留，进程常驻
// 480–770MB。字典是**可重建缓存**——删掉只会让下一次 delta miss、客户端
// 重发全量，不会丢数据，这正是可以拿磁盘换内存的前提。落盘后字典文件由
// 页缓存兜热：读一次就是一次 memcpy，CPU 代价远低于一次全量重发。
//
// 设计立场（调研结论，勿改）：一致性靠「哈希相等」而非「版本号对齐」。
// RFC 9842 §2.1.3 明文要求服务端必须校验字典哈希、不得信任 ID。
// 因此本 store 没有任何协商协议——查得到就用，查不到就 miss。
package store

import (
	"container/list"
	"os"
	"sync"

	"github.com/jixoai/reply9842/internal/blobfile"
	"github.com/jixoai/reply9842/internal/codec"
)

// Store 内容寻址字节上限 LRU
type Store struct {
	mu      sync.Mutex
	maxByte int64
	curByte int64
	dir     string // 空=内存模式（落盘不可用时的退路）
	items   map[codec.Hash]*list.Element
	lru     *list.List // front = 最近使用

	dirErr error // 落盘不可用的原因（仅供启动日志）

	// 统计
	hits, misses, evictions, evictedBytes, writeErrors int64
}

// entry 一个字典条目。path 与 body 互斥：
//
//	dir 非空 → 只有 path（body 在磁盘）
//	dir 为空 → 只有 body（内存退化模式）
type entry struct {
	hash codec.Hash
	size int
	path string
	body []byte
}

// New 打开字典缓存。maxByte<=0 时用默认 512MB。
//
// dir 为空或不可写时退化为内存模式（功能不变，只是回到「body 留在堆上」的
// 旧行为），原因记在 Err() 里供启动日志提示。启动时清掉上一次运行的残留：
// 字典是进程内状态，重启后 store 为空，旧文件没有任何引用。
func New(dir string, maxByte int64) *Store {
	if maxByte <= 0 {
		maxByte = 512 << 20
	}
	s := &Store{
		maxByte: maxByte,
		items:   make(map[codec.Hash]*list.Element),
		lru:     list.New(),
	}
	if dir == "" {
		return s
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		s.dirErr = err
		return s
	}
	blobfile.CleanOwn(dir)
	s.dir = dir
	return s
}

// Err 返回落盘不可用的原因（nil 表示正常或调用方本来就用内存模式）。
func (s *Store) Err() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dirErr
}

// Put 存入一份 body，返回其哈希。
//
// 同一内容只落一份。写盘在锁外：1.8MB 的写不能挡住其它请求的 Get/Put——
// 服务端是并发热路径，锁内做 I/O 会把所有请求串成一条。
func (s *Store) Put(body []byte) codec.Hash {
	h := codec.Sum(body)
	if len(body) == 0 {
		// 空字典无意义（解码端必然报错），落盘还会产生 0 字节文件
		return h
	}

	s.mu.Lock()
	if el, ok := s.items[h]; ok {
		s.lru.MoveToFront(el)
		s.mu.Unlock()
		return h
	}
	dir := s.dir
	s.mu.Unlock()

	if dir != "" {
		if err := blobfile.Write(dir, h[:], body); err != nil {
			s.mu.Lock()
			s.writeErrors++
			s.mu.Unlock()
			return h
		}
	}

	var evicted []string
	s.mu.Lock()
	// 写盘期间别人可能已经插入同一内容（同 key 并发是常态）
	if el, ok := s.items[h]; ok {
		s.lru.MoveToFront(el)
		s.mu.Unlock()
		return h
	}
	e := &entry{hash: h, size: len(body)}
	if dir != "" {
		e.path = blobfile.Path(dir, h[:])
	} else {
		// 内存模式：复制一份，避免别名调用方的缓冲区（旧行为）
		e.body = append([]byte(nil), body...)
	}
	s.items[h] = s.lru.PushFront(e)
	s.curByte += int64(e.size)

	// 字节预算淘汰：从尾部（最久未用）丢
	for s.curByte > s.maxByte && s.lru.Len() > 1 {
		back := s.lru.Back()
		be := back.Value.(*entry)
		s.lru.Remove(back)
		delete(s.items, be.hash)
		s.curByte -= int64(be.size)
		s.evictions++
		s.evictedBytes += int64(be.size)
		if be.path != "" {
			evicted = append(evicted, be.path)
		}
	}
	s.mu.Unlock()

	// 删文件同样在锁外
	for _, p := range evicted {
		_ = os.Remove(p)
	}
	return h
}

// Get 按哈希取 body。返回的切片由调用方独占（磁盘模式每次都是新读的缓冲）。
//
// 读文件在锁外；文件读不到或长度不符（被并发淘汰/损坏）时，把条目从索引里
// 摘掉并当成 miss——宁可让客户端重发一次全量，也不能拿半截字典去解出
// 「能解码但内容错」的明文。
func (s *Store) Get(h codec.Hash) ([]byte, bool) {
	s.mu.Lock()
	el, ok := s.items[h]
	if !ok {
		s.misses++
		s.mu.Unlock()
		return nil, false
	}
	s.lru.MoveToFront(el)
	e := el.Value.(*entry)
	body, path, size := e.body, e.path, e.size
	s.mu.Unlock()

	if body != nil {
		s.mu.Lock()
		s.hits++
		s.mu.Unlock()
		return body, true
	}

	b, err := os.ReadFile(path)
	if err != nil || len(b) != size {
		s.invalidate(h, path)
		s.mu.Lock()
		s.misses++
		s.mu.Unlock()
		return nil, false
	}
	s.mu.Lock()
	s.hits++
	s.mu.Unlock()
	return b, true
}

// invalidate 摘掉一个已失效的条目（只摘自己看到的那一代路径）。
func (s *Store) invalidate(h codec.Hash, path string) {
	s.mu.Lock()
	if el, ok := s.items[h]; ok {
		if e := el.Value.(*entry); e.path == path {
			s.lru.Remove(el)
			delete(s.items, h)
			s.curByte -= int64(e.size)
		}
	}
	s.mu.Unlock()
	_ = os.Remove(path)
}

// Has 判断索引里是否存在（不保证磁盘文件仍在；仅供诊断）。
func (s *Store) Has(h codec.Hash) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.items[h]
	return ok
}

// Stats 快照
type Stats struct {
	Items        int    `json:"items"`
	Bytes        int64  `json:"bytes"`
	MaxBytes     int64  `json:"max_bytes"`
	Hits         int64  `json:"hits"`
	Misses       int64  `json:"misses"`
	Evictions    int64  `json:"evictions"`
	EvictedBytes int64  `json:"evicted_bytes"`
	WriteErrors  int64  `json:"write_errors"`
	Mode         string `json:"mode"` // disk | memory
	Dir          string `json:"dir,omitempty"`
}

// Stats 返回当前统计
func (s *Store) Stats() Stats {
	s.mu.Lock()
	defer s.mu.Unlock()
	mode := "memory"
	if s.dir != "" {
		mode = "disk"
	}
	return Stats{
		Items: s.lru.Len(), Bytes: s.curByte, MaxBytes: s.maxByte,
		Hits: s.hits, Misses: s.misses,
		Evictions: s.evictions, EvictedBytes: s.evictedBytes,
		WriteErrors: s.writeErrors, Mode: mode, Dir: s.dir,
	}
}

// Close 清空缓存并删掉自己管理的 blob 文件（不删目录本身）。
func (s *Store) Close() {
	s.mu.Lock()
	var paths []string
	for el := s.lru.Front(); el != nil; el = el.Next() {
		if p := el.Value.(*entry).path; p != "" {
			paths = append(paths, p)
		}
	}
	s.items = make(map[codec.Hash]*list.Element)
	s.lru.Init()
	s.curByte = 0
	s.mu.Unlock()
	for _, p := range paths {
		_ = os.Remove(p)
	}
}

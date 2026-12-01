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
	"encoding/hex"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/jixoai/reply9842/internal/blobfile"
	"github.com/jixoai/reply9842/internal/codec"
)

// MinBodySize 小于这个体积的 body 不入库。
//
// 客户端 basefind 至少要一个 4KB 块才可能把它选为基线，所以更小的 body
// 永远不会被引用；落盘只会把它变成 4KB 文件块，海量小请求（探针/OPTIONS）
// 会把 -cache-mb 的预算换成几万个 inode。
const MinBodySize = 4096

// maxEntries 是索引条目数上限（内存护栏）。
//
// 每条约 100 字节，但「大量 4KB 小 body」能把 256MB 预算换成 6 万条；
// 按条数再封一层，索引内存就不会随请求形态漂移。
const maxEntries = 20000

// Store 内容寻址字节上限 LRU
type Store struct {
	mu      sync.Mutex
	maxByte int64
	curByte int64
	dir     string // 空=内存模式（落盘不可用时的退路）
	items   map[codec.Hash]*list.Element
	lru     *list.List // front = 最近使用

	dirErr error       // 落盘不可用的原因（nil=正常）
	onErr  func(error) // 运行期降级回调（可选，服务端接日志）
	gen    uint64      // 条目代号：失效删除时用它区分「同一 hash 的新旧两代」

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
	gen  uint64 // 创建时的代号；失效路径只允许删自己看到的那一代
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
	// MkdirAll 对「已存在但只读/无权限」的目录返回 nil，必须真实写一次才能
	// 判断可用性。不探测的后果：Err()=nil、日志显示磁盘模式，但每次 Put 都
	// 失败、每次 Get 都 miss——缓存永久失效且没有任何对外信号。
	if err := probeWritable(dir); err != nil {
		s.dirErr = err
		return s
	}
	// 只清崩溃残留的 .tmp；.bin 是**持久缓存**，重启后直接重建索引。
	// 这样客户端的历史基线在服务重启后仍然有效，不会出现「重启一次、
	// 所有会话各吃一次 delta-miss」的带宽尖峰。
	blobfile.CleanTemp(dir)
	s.dir = dir
	s.loadExisting(dir)
	return s
}

// loadExisting 用文件名（= 内容哈希）与 stat 重建索引，不读 body。
//
// 顺序按 mtime 从新到旧；超出预算或条目上限的旧文件直接删掉（它们已经
// 不可能被淘汰路径回收——没进索引就没人管）。内容损坏由解码端的字典
// 哈希校验兜底。
func (s *Store) loadExisting(dir string) {
	type file struct {
		hash codec.Hash
		size int
		path string
		mod  time.Time
	}
	var files []file
	f, err := os.Open(dir)
	if err != nil {
		return
	}
	for {
		des, derr := f.ReadDir(4096)
		for _, de := range des {
			if de.IsDir() || !strings.HasSuffix(de.Name(), blobfile.Ext) {
				continue
			}
			var h codec.Hash
			raw, herr := hex.DecodeString(strings.TrimSuffix(de.Name(), blobfile.Ext))
			if herr != nil || len(raw) != len(h) {
				continue
			}
			copy(h[:], raw)
			info, ierr := de.Info()
			if ierr != nil {
				continue
			}
			files = append(files, file{hash: h, size: int(info.Size()), path: filepath.Join(dir, de.Name()), mod: info.ModTime()})
		}
		if derr != nil || len(des) == 0 {
			break
		}
	}
	f.Close()
	sort.Slice(files, func(i, j int) bool { return files[i].mod.After(files[j].mod) })

	s.mu.Lock()
	defer s.mu.Unlock()
	for _, x := range files {
		drop := x.size < MinBodySize || s.curByte+int64(x.size) > s.maxByte || len(s.items) >= maxEntries
		if _, dup := s.items[x.hash]; dup {
			drop = true
		}
		if drop {
			_ = os.Remove(x.path)
			continue
		}
		s.gen++
		e := &entry{hash: x.hash, size: x.size, gen: s.gen, path: x.path}
		s.items[x.hash] = s.lru.PushBack(e) // 新→旧依次 PushBack：front 最新
		s.curByte += int64(x.size)
	}
}

// probeWritable 用一次临时文件创建/删除判断目录是否可写。
func probeWritable(dir string) error {
	f, err := os.CreateTemp(dir, ".probe-*")
	if err != nil {
		return err
	}
	name := f.Name()
	if _, err := f.Write([]byte("x")); err != nil {
		f.Close()
		_ = os.Remove(name)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(name)
		return err
	}
	return os.Remove(name)
}

// SetErrorHook 注册运行期降级回调（最多触发一次）。
//
// 典型用法：服务端接 log.Printf。没有它的话，「磁盘在运行中坏掉」会退化成
// 一场静悄悄的降级——store 自己知道，但没人看得到。New 阶段的失败由调用方
// 检查 Err() 处理（启动日志），不会经过这里。
func (s *Store) SetErrorHook(fn func(error)) {
	s.mu.Lock()
	s.onErr = fn
	s.mu.Unlock()
}

// Err 返回落盘不可用的原因（nil 表示磁盘模式正常）。调用方显式选择内存
// 模式（dir 为空）时也返回 nil——那是设计选择，不是故障。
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
	if len(body) < MinBodySize {
		// 空 body 与 <4KB 的 body 都不会被客户端选为基线（见 MinBodySize）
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

	path := ""
	if dir != "" {
		if err := blobfile.Write(dir, h[:], body); err != nil {
			// 运行期落盘失败（ENOSPC/EPERM/目录被删）：真正降级到内存模式，
			// 而不是继续「假装有磁盘」。缓存必须可用——它是 delta 的命脉。
			s.degrade(err)
		} else {
			path = blobfile.Path(dir, h[:])
		}
	}

	s.mu.Lock()
	// 写盘期间别人可能已经插入同一内容（同 key 并发是常态）
	if el, ok := s.items[h]; ok {
		s.lru.MoveToFront(el)
		s.mu.Unlock()
		return h
	}
	e := &entry{hash: h, size: len(body)}
	if path != "" {
		e.path = path
	} else {
		// 内存模式：复制一份，避免别名调用方的缓冲区
		e.body = append([]byte(nil), body...)
	}
	s.gen++
	e.gen = s.gen
	s.items[h] = s.lru.PushFront(e)
	s.curByte += int64(e.size)

	// 字节预算淘汰：从尾部（最久未用）丢。unlink 必须在锁内：
	// 放到锁外时，另一个 Put(h) 可能已经重插同路径的新文件，延迟删除
	// 会把它带走（unlink 只是元数据操作，真正的开销是上面的 body 写盘）。
	for s.curByte > s.maxByte && s.lru.Len() > 1 {
		back := s.lru.Back()
		be := back.Value.(*entry)
		s.lru.Remove(back)
		delete(s.items, be.hash)
		s.curByte -= int64(be.size)
		s.evictions++
		s.evictedBytes += int64(be.size)
		if be.path != "" {
			_ = os.Remove(be.path)
		}
	}
	s.mu.Unlock()
	return h
}

// degrade 把 store 切换到内存模式并记录原因（只通知一次）。
func (s *Store) degrade(err error) {
	if err == nil {
		return
	}
	s.mu.Lock()
	first := s.dirErr == nil
	s.dirErr = err
	s.dir = ""
	s.writeErrors++
	hook := s.onErr
	s.mu.Unlock()
	if first && hook != nil {
		hook(err)
	}
}

// Get 按哈希取 body。返回的切片**调用方不得修改**（内存模式下它就是内部
// 缓冲区；磁盘模式下每次是新读的，但不要依赖这个差异）。
//
// 读文件在锁外；文件读不到或长度不符（被并发淘汰/损坏）时，把条目从索引里
// 摘掉并当成 miss——宁可让客户端重发一次全量，也不能拿半截字典去解出
// 「能解码但内容错」的明文。内容完整性最终由解码端的字典哈希复核兜底。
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
	body, path, size, gen := e.body, e.path, e.size, e.gen
	s.mu.Unlock()

	if body != nil {
		s.mu.Lock()
		s.hits++
		s.mu.Unlock()
		return body, true
	}

	b, err := blobfile.ReadFile(path, size)
	if err != nil {
		s.invalidate(h, gen)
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

// invalidate 摘掉一个已失效的条目。
//
// 必须按代号匹配：同一个 hash 的新旧两代路径完全相同，只比路径会把并发
// 重插的新条目连同它刚写好的文件一起删掉。unlink 放在锁内，保证「摘索引」
// 与「删文件」原子——否则延迟删除会带走新条目。
func (s *Store) invalidate(h codec.Hash, gen uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	el, ok := s.items[h]
	if !ok {
		return
	}
	e := el.Value.(*entry)
	if e.gen != gen {
		return
	}
	s.lru.Remove(el)
	delete(s.items, h)
	s.curByte -= int64(e.size)
	if e.path != "" {
		_ = os.Remove(e.path)
	}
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
// Close 释放索引。落盘的 .bin 是持久缓存，不删除——下次启动直接重建索引。
func (s *Store) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.items = make(map[codec.Hash]*list.Element)
	s.lru.Init()
	s.curByte = 0
}

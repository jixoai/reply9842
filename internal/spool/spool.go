// Package spool — 磁盘承载的流式响应缓冲（双区域 + 字节预算淘汰）
//
// 正交意图（3 个，2026-11-13 kzf 需求：「默认分两个磁盘区域，默认是临时区域
// 一个是幂等缓存区域。正常请求就是走临时区域……当发现客户端断开，那么就进入到
// 幂等缓存区域，继续接受 serverResponse。等客户端接上来，如果幂等缓存区域有，
// 那么就继续」「不要拷时间了，而是靠磁盘预算」）：
//  1. 双区域：tmp（活跃）/ idem（断线继续收 + 可复用），各自独立字节预算
//  2. 流式落盘：上游 chunk 边收边写，不占内存；客户端从文件按偏移读
//  3. 状态机：Active → Detached → Complete，迁移时 tmp→idem 原子 rename
//
// 关键修正（2026-11-13 实测 bug 修复）：
//
//	迁移必须由「上游结束」也触发，不能只由「客户端断开」触发。原实现只在
//	Detach 里 rename，而正常请求（客户端全程在线）从来不走 Detach，于是完成的
//	响应永远留在 tmp/：既进不了幂等区、也不被 restartIdem 扫到，重启即丢。
//	线上实证：/var/lib/reply9842/spool/{tmp,idem} 中 idem 为空，三个已完成
//	响应全躺在 tmp/。
//
// 持久化：每个 .dat 旁有同名 .meta sidecar，保存完整 32 字节 key 与响应头。
// 仅靠文件名（key 前 16 字节 hex）恢复不够——恢复出的 key 尾部补零，与真实
// sha256 永远不等，重启后同 key 请求必然 miss（日志里的 written=1588 复用
// 只发生在同一进程生命周期内）。
package spool

import (
	"bytes"
	"container/list"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jixoai/reply9842/internal/downlink"

	"github.com/klauspost/compress/zstd"
)

// State 条目状态
type State uint8

const (
	StateActive   State = iota + 1 // 客户端挂载中，文件在 tmp/
	StateDetached                  // 客户端已断，上游仍在收，文件在 idem/
	StateComplete                  // 上游完成，文件在 idem/，可复用
)

func (s State) String() string {
	switch s {
	case StateActive:
		return "active"
	case StateDetached:
		return "detached"
	case StateComplete:
		return "complete"
	}
	return "unknown"
}

// sidecar 与 .dat 同名的元信息文件（.meta），用于重启后精确恢复。
type sidecar struct {
	Key     string `json:"key"` // 完整 32 字节 hex
	Status  int    `json:"status"`
	Headers []byte `json:"headers,omitempty"`
	Written int64  `json:"written"`
	// Compressed .dat 里存的是 zstd 流（下行压缩），恢复后必须按压缩解读，
	// 否则会把压缩字节当明文推给客户端。
	Compressed bool `json:"compressed,omitempty"`
	// Uncacheable / Err 必须持久化：重启后若把它们当正常条目恢复，
	// 失败响应又会被重放——同 key 的重试永远拿到同一份失败。
	Uncacheable bool   `json:"uncacheable,omitempty"`
	Err         string `json:"err,omitempty"`
}

// Entry 一次请求的响应缓冲
type Entry struct {
	Key [32]byte

	mgr  *Manager
	path string
	file *os.File
	// closed 与 file==nil 的语义分开：file==nil 也可能是「还没打开」。
	// 重启后水合的条目默认不持有 fd（28k 条目 = 28k 个句柄，还会撞 ulimit），
	// 第一次真正读取时才按 path 打开。
	closed bool

	mu       sync.Mutex
	state    State
	inIdem   bool // 文件是否已在 idem/（避免重复 rename）
	written  int64
	complete bool
	err      error
	notify   chan struct{} // 每次 Append/Finish 时 close 并替换

	// ---- 下行压缩（2026-11-13）----
	//
	// compressed=true 时 .dat 里存的是**一条连续 zstd 流**；written 等对外
	// API 全部保持「明文字节」语义，续传偏移、事件索引都不必换单位。
	// 代价：从明文偏移 from>0 读取时要先解压丢弃前缀（实测 695KB 全量 0.46ms）。
	compressed bool
	cmpr       *downlink.Compressor
	wire       int64 // .dat 实际字节数（压缩后）

	// wantCompress 客户端声明支持下行压缩 → 希望压缩
	// decided      是否已做出「压 / 不压」的决定（跨过 MinUseful 门槛时拍板）
	// pending      决定前暂存的明文（上限 ≈ MinUseful）
	wantCompress bool
	decided      bool
	pending      []byte

	// readMu 串行化压缩解码游标（cur）。锁序固定 readMu → mu，绝不反向。
	readMu sync.Mutex
	cur    *cursor

	headStatus  int
	headHeaders []byte
	headSet     bool
	createdAt   time.Time
	lastAccess  time.Time

	// events SSE 事件边界索引（offset → event id），用于按 event id 续传。
	//
	// 索引重建分两种时机：活跃条目在写入时顺手就建好了（eventsReady=true）；
	// 重启恢复的条目只在「真的收到按 event id 的续传」时才扫一遍（惰性）。
	// 启动时全量扫是灾难：2GB idem 区要顺序读 2.1GB 并解压，实测端口
	// 90 秒才起来（2026-11-16），而绝大多数恢复条目永远不会被续传。
	events      []EventMark
	eventsOnce  sync.Once
	eventsReady bool

	// gen 单调递增的「内容版本号」，WaitMore 用它判断是否有新数据
	gen uint64

	// uncacheable 标记「这条记录不该被复用」（上游失败/非 2xx）
	uncacheable bool

	// elem 在 Manager 的 LRU 列表中的位置
	elem *list.Element
}

// EventMark SSE 事件分隔点
type EventMark struct {
	Offset int64
	ID     string
}

// errEntryClosed 条目已被淘汰/关闭。读取方（含解码器的 wireSource）看到它
// 必须立刻退出，不能在「等上游继续写」的循环里继续等。
var errEntryClosed = errors.New("spool: entry closed")

// ensureFileLocked 返回数据文件句柄。水合条目（重启后按 key 恢复）第一次
// 真正读/写时才打开文件——启动阶段绝不 open 2 万个 fd。
// 调用方必须持有 e.mu。
func (e *Entry) ensureFileLocked() (*os.File, error) {
	if e.closed {
		return nil, errEntryClosed
	}
	if e.file != nil {
		return e.file, nil
	}
	if e.path == "" {
		return nil, errors.New("spool: entry has no path")
	}
	f, err := os.OpenFile(e.path, os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	e.file = f
	return f, nil
}

// ReadFrom 从 offset 开始读取已落盘的 body 字节，最多 n 字节。
// 返回实际读取的字节数；若 offset 已到末尾返回 (0, nil)。
//
// offset 与 n 都是**明文**单位（压缩条目的调用方不需要知道压缩的存在）。
// 未压缩条目走 ReadAt（无状态、无游标）；压缩条目走顺序解码游标——客户端
// 消费偏移单调递增，游标命中时零重复解码；续传跳转时重建游标。
func (e *Entry) ReadFrom(offset int64, n int) ([]byte, error) {
	if !e.Compressed() {
		e.mu.Lock()
		written := e.written
		f, ferr := e.ensureFileLocked()
		e.mu.Unlock()
		if ferr != nil {
			return nil, ferr
		}
		if offset >= written {
			return nil, nil
		}
		if int64(n) > written-offset {
			n = int(written - offset)
		}
		buf := make([]byte, n)
		got, err := f.ReadAt(buf, offset)
		if err != nil && err != io.EOF {
			return buf[:got], err
		}
		return buf[:got], nil
	}

	// ---- 压缩条目 ----
	// readable 是「已推出压缩器本体的明文量」：还攒在压缩器内缓冲里的字节
	// 客户端此刻读不到，必须由 FlushDown 推出来（读取方按空闲超时调用）。
	readable := e.readable()
	if offset >= readable || n <= 0 {
		return nil, nil
	}
	if int64(n) > readable-offset {
		n = int(readable - offset)
	}

	e.readMu.Lock()
	defer e.readMu.Unlock()

	if e.cur == nil || e.cur.pos != offset {
		if err := e.seek(offset); err != nil {
			return nil, err
		}
	}
	buf := make([]byte, n)
	got := 0
	for got < n {
		m, err := e.cur.dec.Read(buf[got:])
		got += m
		if err != nil {
			if err == io.EOF {
				break
			}
			e.cur.pos += int64(got)
			return buf[:got], err
		}
		if m == 0 {
			break
		}
	}
	e.cur.pos += int64(got)
	return buf[:got], nil
}

// ReleaseCursor 释放压缩条目的解码游标。
//
// 每个游标背后是一个 zstd.Decoder，它的 history 环形缓冲按帧窗口分配
// （实测约 4MB/个）。游标若跟着条目一直缓存——idem 区能留上万条——内存就会
// 随请求数线性增长：2026-11-14 生产环境跑 5 小时涨到 993MB，heap profile
// 里 95% 在 zstd.(*history).ensureBlockRing。
//
// 读完就释放，代价是下次续传要重新 seek（695KB 实测 0.46ms），换来的是
// 阶数级的内存下降。
func (e *Entry) ReleaseCursor() {
	e.readMu.Lock()
	if e.cur != nil {
		e.cur.dec.Close()
		e.cur = nil
	}
	e.readMu.Unlock()
}

// readable 已推出压缩器、可从 .dat 解出的明文字节数。
func (e *Entry) readable() int64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.readableLocked()
}

func (e *Entry) readableLocked() int64 {
	flushed := e.written
	if e.cmpr != nil {
		flushed -= int64(e.cmpr.Pending())
	}
	return flushed
}

// seek 在明文偏移 from 处建立解码游标。压缩流无法从中间偏移直接解码，
// 只能从头解压并丢弃前缀——这是「spool 存压缩流」方案的确定成本。
func (e *Entry) seek(from int64) error {
	if e.cur != nil {
		e.cur.dec.Close()
		e.cur = nil
	}
	e.mu.Lock()
	_, ferr := e.ensureFileLocked()
	e.mu.Unlock()
	if ferr != nil {
		return ferr
	}

	// decoder 会立刻起后台 goroutine 读 src，而 src 的 Read 要取 e.mu，
	// 所以必须在创建 decoder 之前放锁（否则自锁）。
	src := &wireSource{e: e}
	dec, err := zstd.NewReader(src, zstd.WithDecoderConcurrency(1))
	if err != nil {
		return err
	}
	c := &cursor{dec: dec, pos: 0}
	if from > 0 {
		var buf [16 << 10]byte
		skipped := int64(0)
		for skipped < from {
			want := int64(len(buf))
			if from-skipped < want {
				want = from - skipped
			}
			n, rerr := dec.Read(buf[:want])
			skipped += int64(n)
			if rerr != nil {
				dec.Close()
				return fmt.Errorf("spool: seek %d: %w", from, rerr)
			}
			if n == 0 {
				dec.Close()
				return fmt.Errorf("spool: seek %d: short prefix", from)
			}
		}
		c.pos = skipped
	}
	e.mu.Lock()
	e.cur = c
	e.mu.Unlock()
	return nil
}

// FlushDown 把压缩器内缓冲的明文推成可读字节（空闲超时时由读取方调用）。
// 返回是否产生了新的可读字节。未压缩条目是空操作。
func (e *Entry) FlushDown() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.cmpr == nil || e.closed {
		return false
	}
	before := e.readableLocked()
	if err := e.cmpr.Flush(); err != nil {
		return false
	}
	if e.readableLocked() == before {
		return false
	}
	e.gen++
	close(e.notify)
	e.notify = make(chan struct{})
	return true
}

// EnableCompression 允许后续 Append 走下行压缩（.dat 存 zstd 流）。
//
// 这是「请求压缩」而非「立即压缩」：真正的压缩器在累计明文达到
// downlink.MinUseful 时才创建。原因：响应头到达时还不知道 body 总量，而
// 小于 MinUseful 的响应压缩后反而更大（实测线上 401 错误体 172B → 333B）。
//
// 返回 false 表示该条目已开始写明文、不会再压缩。
func (e *Entry) EnableCompression() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.written != 0 || e.cmpr != nil || e.compressed {
		return false
	}
	e.wantCompress = true
	return true
}

// settleCompressionLocked 按「累计明文是否够大」决定压缩或落明文。
// 调用方持有 e.mu，且仅在该条目尚未决定（decided=false）时调用。
// 返回 true 表示已启用压缩。
// settleCompressionLocked 拍板并（在需要时）创建压缩器。
// 调用方必须先把待压明文从 pending 取出，并以 amount 传入总量。
//
// 门槛判断集中在这里：所有拍板路径（攒够、结束、超时）都走同一个判断，
// 否则「超时拍板」这类旁路会让小响应被压缩（实测 180B 错误体 → 328B）。
func (e *Entry) settleCompressionLocked(amount int) bool {
	e.decided = true
	if !e.wantCompress || e.compressed {
		return false
	}
	if amount < downlink.MinUseful {
		return false
	}
	c, err := downlink.New(sinkWriter{e: e})
	if err != nil {
		// 压缩器创建失败：退回明文，请求本身仍然成功
		e.wantCompress = false
		return false
	}
	e.compressed = true
	e.cmpr = c
	return true
}

// Decided 压缩决策是否已作出，以及是否选择压缩。
//
// 读取方（streamToClient）必须在**发响应头之前**拿到确定答案，因为线上
// 编码要在头帧里声明一次；头发出后再翻转会让客户端按错误编码解析 body。
//
// 未申请压缩的条目（旧客户端 / 未声明能力）视为立即已决定（且不压缩）：
// 否则读方会为一个永远不会发生的决策空等超时。
func (e *Entry) Decided() (bool, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.wantCompress {
		return true, e.compressed
	}
	return e.decided, e.compressed
}

// ForceDecide 立刻拍板（读方超时后调用）：够大就压，否则落明文。
//
// 为什么需要它：延迟决策依赖「攒够 MinUseful」，但上游可能长时间只吐几十
// 字节（慢速小响应）。一直等会把响应头也扣住，用户看不到任何响应。超时后
// 按当前量拍板，宁可小响应不压，也不能拖住首字节。
func (e *Entry) ForceDecide() (bool, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.decided {
		return true, e.compressed
	}
	if !e.wantCompress {
		// 未申请压缩：直接标记已决定，无需拍板
		e.decided = true
		return true, false
	}
	// 超时拍板同样要过门槛：等不到更多数据 ≠ 数据够大。
	// 无条件压缩会让小响应膨胀（实测 180B 错误体 → 328B wire）。
	if e.settleCompressionLocked(len(e.pending)) {
		buf := e.pending
		e.pending = nil
		if _, werr := e.cmpr.Write(buf); werr != nil {
			if e.err == nil {
				e.err = werr
			}
		} else {
			e.written += int64(len(buf))
		}
		return true, true
	}
	e.decided = true
	if len(e.pending) > 0 {
		if err := e.writePlainLocked(e.pending); err != nil {
			if e.err == nil {
				e.err = err
			}
		}
		e.pending = nil
	}
	return true, e.compressed
}

// Compressed 该条目的 .dat 是否为 zstd 流
func (e *Entry) Compressed() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.compressed
}

// WireBytes .dat 实际占用字节（压缩后；未压缩时等于 Written）
func (e *Entry) WireBytes() int64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.compressed {
		return e.written
	}
	return e.wire
}

// sinkWriter 压缩器的输出端：写到 .dat 当前尾部。调用方必须持有 e.mu。
type sinkWriter struct{ e *Entry }

func (s sinkWriter) Write(p []byte) (int, error) {
	e := s.e
	f, ferr := e.ensureFileLocked()
	if ferr != nil {
		return 0, ferr
	}
	// 在途写标记先于 WriteAt：见 Manager.idemWrites（B1）。只对 idem 区
	// 有意义（tmp 区不参与 seed 合并），但统一标记成本可忽略。
	mgr := e.mgr
	inIdem := e.inIdem
	if mgr != nil && inIdem {
		mgr.beginIdemWrite()
		defer mgr.endIdemWrite()
	}
	n, err := f.WriteAt(p, e.wire)
	e.wire += int64(n)
	if mgr != nil && n > 0 {
		// 仅测试用：停在「WriteAt 已生效、记账未提交」的窗口（B1 回归）。
		if inIdem && mgr.writeWindowHook != nil {
			mgr.writeWindowHook()
		}
		mgr.accountLocked(inIdem, int64(n))
	}
	return n, err
}

// wireSource 把 .dat 的 wire 字节喂给流式解码器。
//
// 返回 io.EOF 的时机必须严格是「条目已完成且字节读尽」：zstd 解码器读到
// io.EOF 会永久结束该流，若把「暂时没新数据」当 EOF，续传就再也解不出东西。
type wireSource struct {
	e   *Entry
	off int64
}

func (s *wireSource) Read(p []byte) (int, error) {
	for {
		if len(p) == 0 {
			return 0, nil
		}
		s.e.mu.Lock()
		if s.e.closed {
			// 条目已被淘汰：解码器必须尽快结束，否则 zstd.Decoder.Close()
			// 会一直等这个 Read 返回（2026-12-03 线上锁堆积事故的根因）。
			s.e.mu.Unlock()
			return 0, errEntryClosed
		}
		f, ferr := s.e.ensureFileLocked()
		wire, complete := s.e.wire, s.e.complete
		if ferr != nil {
			s.e.mu.Unlock()
			return 0, ferr
		}
		if s.off < wire {
			if int64(len(p)) > wire-s.off {
				p = p[:wire-s.off]
			}
			n, err := f.ReadAt(p, s.off)
			s.off += int64(n)
			s.e.mu.Unlock()
			if n > 0 {
				return n, nil
			}
			if err != nil {
				return 0, err
			}
			continue
		}
		s.e.mu.Unlock()
		if complete {
			return 0, io.EOF
		}
		// 等上游继续写，或等空闲超时把缓冲推出来。
		// 条目被淘汰时 WaitMoreFor 立即返回（closed 会唤醒 waiter），
		// 下一轮循环开头就能看到 closed —— Close 不再等一个完整的空闲周期。
		gen := s.e.Gen()
		if !s.e.WaitMoreFor(downlink.DefaultFlushIdle, gen) {
			s.e.FlushDown()
		}
	}
}

// cursor 压缩条目的顺序解码游标（由 readMu 保护）
type cursor struct {
	dec *zstd.Decoder
	pos int64 // 已消费的明文字节
}

// closeCursor 关闭解码游标（回收其后台 goroutine）。可重复调用。
func (e *Entry) closeCursor() {
	e.readMu.Lock()
	defer e.readMu.Unlock()
	if e.cur != nil {
		e.cur.dec.Close()
		e.cur = nil
	}
}

// Gen 当前内容版本号（每次 Append / Finish 递增）
func (e *Entry) Gen() uint64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.gen
}

// WaitMore 等待「内容版本号相对 observedGen 有变化」或「已完成」，或 ctx 关闭。
//
// 必须传观察到的 gen 而非依赖 channel 快照——否则会出现「Append 发生在
// 调用 WaitMore 之前」导致永久等待的竞态。
//
// ctx 为 nil 时等价于「无限等待」。服务端会传入定时器通道做心跳，以便在
// 客户端静默断开时及时感知（写失败 → Detach）。
func (e *Entry) WaitMore(ctx <-chan struct{}, observedGen uint64) bool {
	for {
		e.mu.Lock()
		if e.complete || e.gen != observedGen {
			e.mu.Unlock()
			return true
		}
		ch := e.notify
		e.mu.Unlock()

		if ctx == nil {
			<-ch
			continue
		}
		select {
		case <-ch:
			continue
		case <-ctx:
			return false
		}
	}
}

// WaitMoreFor 与 WaitMore 相同，但最多等 d（d<=0 等价于不限时）。
//
// 下行压缩需要它：压缩器攒够阈值才输出，客户端只能靠「空闲超时强制 flush」
// 拿到最后一小段数据。返回 false 只表示「这段时间内没有新数据」，不表示断开
// ——断开仍由后续写失败感知（与 WaitMore 的语义一致）。
func (e *Entry) WaitMoreFor(d time.Duration, observedGen uint64) bool {
	if d <= 0 {
		return e.WaitMore(nil, observedGen)
	}
	deadline := time.After(d)
	for {
		e.mu.Lock()
		if e.complete || e.gen != observedGen {
			e.mu.Unlock()
			return true
		}
		ch := e.notify
		e.mu.Unlock()

		select {
		case <-ch:
		case <-deadline:
			return false
		}
	}
}

// Written 当前已落盘字节数
func (e *Entry) Written() int64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.written
}

// IsComplete 上游是否已完成
func (e *Entry) IsComplete() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.complete
}

// Err 上游错误（若有）
func (e *Entry) Err() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.err
}

// State 当前状态
func (e *Entry) State() State {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.state
}

// Head 响应头（status + 扁平化 headers）
func (e *Entry) Head() (int, []byte, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.headStatus, e.headHeaders, e.headSet
}

// Append 追加一段 body 到文件末尾，并唤醒所有等待者。
//
// 压缩条目（EnableCompression 后）这里写的是**明文**：压缩器负责压成 wire
// 字节并直接落到 .dat。written 因此天然保持明文语义，SSE 事件索引也不用改。
//
// 压缩决策是「延迟」的：EnableCompression 只是表达意愿，真正的压缩器在累计
// 明文达到 downlink.MinUseful 时才创建。跨过门槛前那段明文暂存在 pending
// （上限就是一个门槛的量，可忽略），所以 .dat 里不会出现「半明文半压缩流」。
func (e *Entry) Append(p []byte) error {
	if len(p) == 0 {
		return nil
	}
	e.mu.Lock()
	if _, ferr := e.ensureFileLocked(); ferr != nil {
		e.mu.Unlock()
		return ferr
	}

	// 尚未拍板：先攒在 pending，攒够门槛再一次性决定。
	// 这样做是因为响应头必须在拍板后才发（线上编码要一次声明），而小响应
	// 压缩反而更大。pending 上限 ≈ MinUseful(512B)，可忽略。
	//
	// written 语义是「已落盘（含压缩器内）的明文」，pending 里的还没落盘，
	// 所以这里**不能**加 written——否则 Finish 落盘时会重复计数并重写一遍。
	if e.wantCompress && !e.decided {
		e.pending = append(e.pending, p...)
		base := e.written
		// 门槛看「pending 累计量」，不看 written（pending 尚未落盘）
		if len(e.pending) >= downlink.MinUseful {
			buf := e.pending
			e.pending = nil
			if e.settleCompressionLocked(len(buf)) {
				if _, werr := e.cmpr.Write(buf); werr != nil {
					e.written += int64(len(buf))
					e.failLocked(werr)
					return werr
				}
				e.written += int64(len(buf))
			} else if werr := e.writePlainLocked(buf); werr != nil {
				e.failLocked(werr)
				return werr
			}
		}
		e.scanEventsLocked(p, base)
		e.finishAppendLocked()
		return nil
	}

	var err error
	if e.cmpr != nil {
		var n int
		n, err = e.cmpr.Write(p)
		e.written += int64(n)
	} else {
		err = e.writePlainLocked(p)
	}
	if err != nil {
		e.failLocked(err)
		return err
	}
	e.scanEventsLocked(p, e.written-int64(len(p)))
	e.finishAppendLocked()
	return nil
}

// writePlainLocked 把明文直接写到 .dat 尾部（未压缩路径）。调用方持有 e.mu。
func (e *Entry) writePlainLocked(p []byte) error {
	f, ferr := e.ensureFileLocked()
	if ferr != nil {
		return ferr
	}
	// 在途写标记先于 WriteAt：见 Manager.idemWrites（B1）。
	mgr := e.mgr
	inIdem := e.inIdem
	if mgr != nil && inIdem {
		mgr.beginIdemWrite()
		defer mgr.endIdemWrite()
	}
	if _, err := f.WriteAt(p, e.wire); err != nil {
		return err
	}
	e.wire += int64(len(p))
	e.written += int64(len(p))
	if mgr != nil {
		// 仅测试用：停在「WriteAt 已生效、记账未提交」的窗口（B1 回归）。
		if inIdem && mgr.writeWindowHook != nil {
			mgr.writeWindowHook()
		}
		mgr.accountLocked(inIdem, int64(len(p)))
	}
	return nil
}

// failLocked 记录写入错误并结束条目。调用方持有 e.mu。
func (e *Entry) failLocked(err error) {
	e.err = err
	e.finishLocked()
	mgr := e.mgr
	e.mu.Unlock()
	if mgr != nil {
		mgr.promote(e, StateComplete)
	}
}

// finishAppendLocked 追加成功后的收尾（唤醒等待者）。调用方持有 e.mu。
func (e *Entry) finishAppendLocked() {
	e.lastAccess = time.Now()
	e.gen++
	close(e.notify)
	e.notify = make(chan struct{})
	e.mu.Unlock()
}

// scanEventsLocked 在新增字节里找 SSE 事件边界与 id 行。
//
// SSE 事件块以空行分隔；id 行形如 "id: xxx"。为避免跨 chunk 误判，
// 只在完整的 "\n\n" 之后记一个 mark，并把该块内的 id 行取出。
func (e *Entry) scanEventsLocked(p []byte, base int64) {
	// 简化实现：按行扫描，遇到空行即认为事件结束
	lineStart := 0
	var pendingID string
	for i := 0; i < len(p); i++ {
		if p[i] != '\n' {
			continue
		}
		line := p[lineStart:i]
		lineStart = i + 1
		if len(line) == 0 {
			// 空行 → 事件结束
			if pendingID != "" {
				e.events = append(e.events, EventMark{Offset: base + int64(lineStart), ID: pendingID})
				pendingID = ""
			}
			continue
		}
		if len(line) > 3 && (line[0] == 'i' && line[1] == 'd' && line[2] == ':') {
			v := line[3:]
			for len(v) > 0 && v[0] == ' ' {
				v = v[1:]
			}
			pendingID = string(v)
		}
	}
}

// Finish 标记完成（上游正常结束或出错），并把条目提升到幂等区。
//
// 这是修复「完成响应滞留 tmp/」的核心：客户端一直在线时没有 Detach，
// 若这里不迁移，幂等区永远是空的。
func (e *Entry) Finish(err error) {
	e.mu.Lock()
	if err != nil {
		e.err = err
	}
	already := e.complete
	e.finishLocked()
	mgr := e.mgr
	e.mu.Unlock()
	if !already && mgr != nil {
		mgr.promote(e, StateComplete)
	}
}

func (e *Entry) finishLocked() {
	if e.complete {
		return
	}
	// 还没拍板就结束（小响应：总量没到 MinUseful）→ 待定明文直接落盘。
	// 漏掉这步会丢掉整个 body（实测：4 字节响应读回空）。
	if !e.decided && e.wantCompress && len(e.pending) > 0 {
		buf := e.pending
		e.pending = nil
		if e.settleCompressionLocked(len(buf)) {
			if _, werr := e.cmpr.Write(buf); werr != nil {
				if e.err == nil {
					e.err = werr
				}
			} else {
				e.written += int64(len(buf))
			}
		} else {
			e.decided = true
			if werr := e.writePlainLocked(buf); werr != nil && e.err == nil {
				e.err = werr
			}
		}
	}
	if e.cmpr != nil {
		// 结束 zstd 流：写出帧尾，让最后一段数据能被解出。
		// 必须先关压缩器再置 complete，否则读取方可能先看到 complete 却解不到尾部。
		if err := e.cmpr.Close(); err != nil && e.err == nil {
			e.err = err
		}
		e.cmpr = nil
	}
	e.complete = true
	e.gen++
	close(e.notify)
	e.notify = make(chan struct{})
}

// Reusable 这条**已完成**条目能否被同 key 的新请求直接复用。
//
// 失败与异常响应绝不能固化（2026-12-01 owner 线上报告「一直在重试」）：
// 上游 5xx、中途断开（Finish err）、成功但空 body——复用它们会让客户端每次
// 重试都原样拿到同一份失败。不可复用 ≠ 立即删除：正在续传的客户端仍可继续
// 读取（Drop 只发生在同 key 的新请求到来时）。
func (e *Entry) Reusable() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.complete || e.uncacheable || e.err != nil {
		return false
	}
	if e.headSet && (e.headStatus < 200 || e.headStatus >= 300) {
		return false
	}
	return e.written > 0
}

// MarkUncacheable 标记该条目不可复用。
//
// 场景：上游连接失败（0 字节 + error）或返回 4xx/5xx。这类结果如果留在
// idem 区，同一个 key 之后会永远命中这个失败响应，客户端再也拿不到正确结果。
func (e *Entry) MarkUncacheable() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.uncacheable = true
}

// Uncacheable 是否已标记为不可复用
func (e *Entry) Uncacheable() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.uncacheable
}

// SetHead 记录响应头（仅首次生效），并写入 sidecar 供重启后恢复。
func (e *Entry) SetHead(status int, headers []byte) {
	e.mu.Lock()
	if e.headSet {
		e.mu.Unlock()
		return
	}
	e.headStatus = status
	e.headHeaders = headers
	e.headSet = true
	mgr := e.mgr
	e.mu.Unlock()
	if mgr != nil {
		mgr.persistHead(e)
	}
}

// EventsFrom 返回 offset 之后的第一个事件标记（用于验证 event id 续传）
func (e *Entry) EventsFrom(offset int64) []EventMark {
	e.ensureEventsIndex()
	e.mu.Lock()
	defer e.mu.Unlock()
	for i, m := range e.events {
		if m.Offset >= offset {
			return e.events[i:]
		}
	}
	return nil
}

// EventOffset 按 event id 找续传偏移；找不到返回 -1
func (e *Entry) EventOffset(id string) int64 {
	e.ensureEventsIndex()
	e.mu.Lock()
	defer e.mu.Unlock()
	for i := len(e.events) - 1; i >= 0; i-- {
		if e.events[i].ID == id {
			return e.events[i].Offset
		}
	}
	return -1
}

// ensureEventsIndex 惰性重建事件索引（仅对重启恢复的条目真的会扫盘）。
// 用 sync.Once 保证并发续传最多扫一次。
func (e *Entry) ensureEventsIndex() {
	e.eventsOnce.Do(func() {
		e.mu.Lock()
		ready := e.eventsReady
		e.mu.Unlock()
		if !ready {
			e.scanEventsLockedFile()
		}
	})
}

// Close 关闭文件句柄
func (e *Entry) Close() error {
	// 先置 closed 再关游标：wireSource.Read 每轮都检查它，否则 dec.Close()
	// 可能永久等一个「条目未完成、在等上游写入」的读取方（2026-12-03 事故）。
	e.mu.Lock()
	e.closed = true
	e.mu.Unlock()
	e.closeCursor()
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.file != nil {
		err := e.file.Close()
		e.file = nil
		return err
	}
	return nil
}

// ---- Manager ----

// Manager 管理双区域与预算
type Manager struct {
	dir            string
	tmpBudget      int64
	idemBudget     int64
	idemMaxEntries int

	mu      sync.Mutex
	entries map[[32]byte]*Entry
	tmpLRU  *list.List
	idemLRU *list.List

	// 增量字节记账（2026-12-02 线上事故）。
	//
	// 旧实现每次请求完成都调 evictLocked，而 evictLocked 里的
	// regionBytesLocked 是 O(entries) 且逐个拿 e.mu——17k 条目 × 每请求 ×
	// 2 个区域，把 O(n) 变成了事实上的 O(n²)，再叠加锁内 unlink（XFS 上
	// 实测卡住 51 分钟），最终 119 个 goroutine 全部堵在 Acquire 上。
	//
	// 现在字节数由写入/删除处增量维护，读取是 O(1) 原子读。所有增减都发生在
	// e.mu 内（inIdem/wire 也在 e.mu 下），因此归属区不会错乱。
	tmpBytes  atomic.Int64
	idemBytes atomic.Int64

	// reap 队列：已从索引移除、等待在锁外 close/unlink 的条目。
	//
	// 单缓冲 + 非阻塞投递：投递失败（缓冲满）也不阻塞请求，文件留在磁盘上由
	// 下一次维护扫描补删（pruneIdemTo / resetTmp 都会兜底）。
	reap     chan reapItem
	reapOnce sync.Once

	// 启动快照：New 时同步读出的 tmp/ 文件名，后台只删这些（见 startupMaintenance）。
	orphanTmp       []string
	maintenanceDone chan struct{}
	// reapDone 在 reapLoop 退出时关闭。
	//
	// Close() 必须等它：reap 是异步删除，Close 返回时 delete 可能还在进行。
	// 2026-12-04 实测后果是测试的 TempDir 清理撞上未完成的 unlinkat
	// （`directory not empty`），生产侧则意味着「Close 返回」不等于
	// 「文件已释放」——蓝绿重启会在新进程里看到上一代残留的 idem 文件。
	reapDone chan struct{}

	// staleActive 僵尸条目阈值（见 Options.StaleActiveTimeout）。
	staleActive time.Duration

	// tomb 已从索引移除、但磁盘文件尚未被后台删除的 key。
	//
	// 没有它的话，异步删除会打开一个正确性缺口：Evict 之后紧接着的 Acquire
	// 走冷查（loadIdemByKey），文件还在磁盘上 → 刚淘汰的条目被原地复活。
	// 线上后果就是「失败响应被重放」：同 key 重试拿回同一份空/错误响应
	// （TestEmptySuccessNotReplayed 抓到的正是这个）。
	// 条目不在这里持久化：后台 reap 完成即摘除，进程重启后墓碑自然清空
	//（重启后文件已不存在或已被 prune 清掉）。
	tomb map[[32]byte]struct{}

	closed bool

	// idemGen idem 记账代数：idemBytes 每发生一次非零变更就 +1。
	//
	// 启动 seed 扫描前后各读一次；扫描期间有任何并发的 promote 记账、
	// removeLocked 扣账、或已 detach 条目继续写入，代数都会变，扫描值
	// 与增量计数就不可合并（issue #7）。
	idemGen atomic.Uint64

	// promoting 在途 tmp→idem 迁移数：rename 前 +1，记账完成/放弃后 -1。
	//
	// 光靠 idemGen 不够：promote 先 rename（文件立刻对扫描可见）后记账
	//（gen 此时才变）。扫描可能读到「已可见、尚未记账」的文件，若只比较
	// 代数就会 Store 后又被记账加一遍。seed 结束时看到 promoting != 0
	// 即放弃 Store。
	promoting atomic.Int64

	// idemRemovals 自 Manager 创建以来从 idem 区摘除的条目数（只增不减）。
	//
	// removeLocked 先扣账、后异步 unlink：seed 扫描可能在扣账之后仍看到
	// 文件。若把该文件计入 n，reap 完成后不会再有扣账事件，就会留下永久
	// 残留（issue #7 的 4 字节正是此形态）。因此扫描前/期间只要发生过
	// idem 摘除，就放弃这次 Store（低估只会让淘汰偏晚，不会提前删响应）。
	idemRemovals atomic.Uint64

	// idemWrites 在途的「已 WriteAt、尚未记账」idem 写入数（issue #7 复核 B1）。
	//
	// 写路径（sinkWriter.Write / writePlainLocked）是**先 WriteAt 后
	// accountLocked**：文件在 WriteAt 返回后立刻变大、对启动扫描可见，但
	// gen 要等记账才 bump。快照若落在两者之间，只检查 gen 就会 Store 后
	// 又被记账加一遍。因此 WriteAt 前 +1、记账完成后 -1；merge 要求为 0。
	idemWrites atomic.Int64

	// idemCommitMu 串行化「idem 写入登记」与「seed 最终提交」（#7 复核 MAJOR-1）。
	//
	// 写路径只在登记/注销 idemWrites 时取读锁，**不包 WriteAt 的 IO**；
	// merge 在「最终检查 + 读 cur + Store」整个提交段取写锁。论证：
	//   - 写方若在 merge 取写锁前完成登记，idemWrites>0 会被检查看到；
	//   - 若在登记前就被写锁挡住，它的 WriteAt/记账都发生在 Store 之后，
	//     字节不在扫描值 n 里，记账只会加在 Store 之上；
	//   - 若登记后又注销，说明记账已完成（gen 已 bump），检查会失败。
	// 因此不存在「检查通过后写方完成记账、Store 再覆盖增量」的窗口。
	idemCommitMu sync.RWMutex

	// idemEpoch 幂等区淘汰代数：removeLocked 每摘除一个 idem 条目 +1。
	//
	// Hydrate / 冷加载在锁外读文件，插入前若发现 epoch 变了，说明期间有
	// 淘汰发生：读到的可能是已扣账的条目（tomb 在异步 reap 后已清除，
	// 单查 tomb 不够），必须放弃插入，否则会复活幽灵条目（#7/#8 MAJOR-2）。
	idemEpoch atomic.Uint64

	// seedDone/seedSkipped 启动 seed 的结算结果（受 m.mu 保护）。
	//
	// 放弃 seed 后历史 idem 字节没有进入 idemBytes。Hydrate / 冷加载随后把
	// 这些条目装进内存表时若不补记账，removeLocked 的无条件扣账会把计数扣成
	// 负数，字节预算（regionBytes(true) > idemBudget）就永远为假（B2）。
	//
	// 装表路径的规则（同样在 m.mu 下）：
	//   - !seedDone 或 seedSkipped：补记 entry.wire，但**不 bump idemGen**
	//     （扫描期间的插表不能反过来把 seed 逼成放弃；若 seed 随后成功，
	//     Store(n) 会用包含该文件的一致快照覆盖，不会双计）；
	//   - seedDone && !seedSkipped：不补记（n 已覆盖磁盘上的历史文件）。
	seedDone    bool
	seedSkipped bool

	// 测试钩子（生产恒为 nil；由 Options 的未导出字段注入）。
	writeWindowHook   func() // 仅测试用：idem 写的 WriteAt→记账窗口
	seedStageHook     func(phase string)
	promoteWindowHook func()
	seedCommitHook    func()            // 仅测试用：merge 读完 cur、Store 之前
	hydrateInsertHook func()            // 仅测试用：Hydrate 装表提交之前
	coldLoadHook      func()            // 仅测试用：冷加载读完、插表之前
	reapHook          func(it reapItem) // 仅测试用：reapOne unlink 之前

	// reapDropped 因 m.closed 而丢弃的 reapItem 数（issue #6 的丢弃分支）。
	//
	// 仅测试读取：用来断言「Close 之后 maintenance 真的走到了丢弃分支」，
	// 而不是靠轮次碰运气（复核 M1）。生产不读它，但保留计数成本可忽略。
	reapDropped atomic.Uint64

	// reapCursorOnDrop 丢弃分支里实际启动游标回收（reapCursor）的次数。
	//
	// 仅测试读取：压缩条目的 it.cur / it.e 两条路径在关闭丢弃时都必须走
	// reapCursor，否则解码器 goroutine 全靠进程退出回收（复核 M3）。
	reapCursorOnDrop atomic.Uint64
}

// reapItem 一次延迟删除。
//
// cur 只能在**锁外**关闭：压缩游标背后是 zstd.Decoder，它的读端
// wireSource.Read 可能正阻塞在等上游写入（条目未完成时永远等不到 EOF），
// dec.Close() 要等该 Read 返回。把 closeCursor 留在 m.mu 内就是 2026-12-03
// 线上第二起锁堆积的直接原因（138/155 goroutine 等锁，RSS 457MB）。
//
// 两种形态互斥：
//   - cur != nil：游标已从条目摘下，后台直接关闭即可；
//   - e != nil：读取方正持有 readMu，游标仍挂在条目上，后台调 closeCursor
//     兜底（wireSource 在条目 closed 后会立刻退出，等待有界）。
type reapItem struct {
	key  [32]byte
	path string
	f    *os.File
	cur  *cursor
	e    *Entry
	done chan struct{} // 测试用：处理完关闭；生产路径为 nil
}

// enqueueReap 把删除工作交给后台。绝不阻塞调用方。**调用方必须持有 m.mu**
// （当前唯一调用点 removeLocked 满足）。
//
// 关闭竞态（issue #6）：m.reap 由 Close 在 m.mu 内关闭，本函数也在 m.mu 内
// 检查 m.closed 并投递，两者被同一把锁串行化，不存在「发送方通过 closed
// 检查后、Close 立刻关 channel」的窗口：
//   - 看到 closed=false：Close 还没拿到锁，channel 必然未关闭；
//   - 看到 closed=true：Close 已置位，直接丢弃，绝不发送。
//
// 旧实现在锁外 close(m.reap)，而 startupMaintenance 的淘汰（按分片拿锁、
// 不整体持有 m.mu）恰好在 close 之后走到这里 → panic: send on closed channel。
// 丢弃是安全的：条目已从索引/预算中移除，tomb 也已在 removeLocked 里留下。
// 文件不会被定向删除——tmp/ 的由下次启动的孤儿快照清理；idem/ 的会作为普通
// 成品缓存留在原地（下次启动计入预算、可被同 key 复用），只有条数超过
// IdemMaxEntries 时才会按 mtime 剪掉最旧的一批（pruneIdemTo）。
//
// 丢弃时仍要对齐队列满分支的资源回收：游标交给 reapCursor（带 5s 兜底），
// 否则解码器 goroutine 只能等进程退出；fd 不在这里 close，依赖进程退出/
// GC（Close 的取舍：不逐条 close 以免拖长关停）。
func (m *Manager) enqueueReap(it reapItem) {
	if it.path == "" && it.f == nil && it.cur == nil && it.e == nil {
		return
	}
	if m.closed {
		m.reapDropped.Add(1)
		if it.cur != nil || it.e != nil {
			m.reapCursorOnDrop.Add(1)
			go reapCursor(it)
		}
		return
	}
	select {
	case m.reap <- it:
	default:
		// 队列满：不就地删除（那会把 unlink 又拖回锁内，正是本次事故的形态），
		// 也不能就地关游标（同一个阻塞风险）。文件留给下次维护扫描/重启清理，
		// 墓碑保留使条目不被复活；游标单独起 goroutine 关闭（仍受 5s 兜底），
		// 保证解码器 goroutine 不会因为队列满而永久泄漏。
		if it.cur != nil || it.e != nil {
			go reapCursor(it)
		}
	}
}

// beginIdemWrite / endIdemWrite 登记「idem 文件体写入在途」。
//
// 读锁只包住 idemWrites 的增减，不包 WriteAt 的 IO；seed 提交段持写锁，
// 保证提交期间不会有新写入完成登记（MAJOR-1）。
func (m *Manager) beginIdemWrite() {
	m.idemCommitMu.RLock()
	m.idemWrites.Add(1)
	m.idemCommitMu.RUnlock()
}

func (m *Manager) endIdemWrite() {
	m.idemCommitMu.RLock()
	m.idemWrites.Add(-1)
	m.idemCommitMu.RUnlock()
}

// reapOne 执行一次真实的 close + unlink（锁外）。返回该条目的文件是否
// 已确认不存在（unlink 成功或本来就不存在）。
//
// 删除失败（如被占用）返回 false：调用方必须**保留 tomb**，否则
// 「clearTomb ⇒ 文件已 unlink」的不变量被破坏，Hydrate/冷加载会把仍留在
// 磁盘上的文件当成可用成品复活（最终复核 MINOR-1）。失败的文件留给下次
// 启动快照/prune 兜底。
func reapOne(it reapItem) bool {
	if it.done != nil {
		defer close(it.done)
	}
	reapCursor(it)
	if it.f != nil {
		_ = it.f.Close()
	}
	if it.path == "" {
		return true
	}
	if err := os.Remove(it.path); err != nil && !os.IsNotExist(err) {
		return false
	}
	_ = os.Remove(strings.TrimSuffix(it.path, ".dat") + ".meta")
	return true
}

// closeCursorTimeout 单次游标关闭的兜底上限。
//
// wireSource.Read 已经在条目 closed 后立即返回（最迟一个空闲周期 200ms），
// 正常路径是有界的；这条超时只防 zstd 内部异常把 reap 队列堵死——
// 单个坏游标宁可泄漏一个 goroutine，也不能让淘汰停摆。
const closeCursorTimeout = 5 * time.Second

// reapCursor 在锁外关闭解码游标，带超时兜底。
//
// 绝不阻塞 reap 队列：关闭本身已在独立 goroutine 里执行，队列立即继续处理
// 后续条目——一个坏游标最多泄漏它自己的 goroutine，不会让淘汰停摆。
// closeCursor 会等 readMu（读取方要先看到 entry.closed 才退出），这段等待
// 同样受 closeCursorTimeout 约束。
func reapCursor(it reapItem) {
	if it.cur == nil && it.e == nil {
		return
	}
	go func() {
		closed := make(chan struct{})
		go func() {
			if it.cur != nil {
				it.cur.dec.Close() // 已摘下：无竞争，毫秒级
			} else {
				it.e.closeCursor()
			}
			close(closed)
		}()
		select {
		case <-closed:
		case <-time.After(closeCursorTimeout):
			log.Printf("spool: 关闭解码游标超时（%v），放弃该游标（key=%x）",
				closeCursorTimeout, it.key[:4])
		}
	}()
}

// clearTomb 后台删除完成后摘除墓碑。文件已不在磁盘上，冷查自然会 miss。
func (m *Manager) clearTomb(key [32]byte) {
	m.mu.Lock()
	delete(m.tomb, key)
	m.mu.Unlock()
}

// reapLoop 后台删除器，随 Close 退出。
func (m *Manager) reapLoop() {
	defer close(m.reapDone)
	const batch = 64
	for it := range m.reap {
		if m.reapHook != nil {
			m.reapHook(it) // 仅测试用：unlink 前的确定性交错点
		}
		if reapOne(it) {
			m.clearTomb(it.key)
		}
		for i := 1; i < batch; i++ {
			select {
			case more, ok := <-m.reap:
				if !ok {
					return
				}
				if m.reapHook != nil {
					m.reapHook(more)
				}
				if reapOne(more) {
					m.clearTomb(more.key)
				}
			case <-time.After(20 * time.Millisecond):
				i = batch // 空闲时尽快回到阻塞收包
			}
		}
	}
}

// Options 构造参数
type Options struct {
	Dir        string // 根目录，内部建 tmp/ 与 idem/
	TmpBudget  int64  // 活跃区字节上限
	IdemBudget int64  // 幂等区字节上限

	// StaleActiveTimeout 活跃条目的僵尸阈值（0 = 用默认 120s）。
	//
	// 从未产出任何字节、且超过该时长的 Active 条目会在同 key 的新请求
	// 到来时被回收重建——它的 pump 已经死了，留着只会让新请求无限等头。
	StaleActiveTimeout time.Duration

	// IdemMaxEntries 幂等区条目数上限（0=不限）。
	//
	// 为什么需要它（2026-12-01 owner：服务端峰值内存 ≤200MB）：幂等区的每条
	// 索引（Entry + LRU 元素 + 响应头）约 1KB，磁盘预算 2GB 能装下 10 万条以上，
	// 光索引就吃掉 100MB+——字节预算约束不住条目数。按条数封顶后，
	// 「很多很小的响应」这种形态也不会把索引撑爆。
	IdemMaxEntries int

	// seedStageHook / promoteWindowHook / writeWindowHook 仅测试用，
	// 见 startupMaintenance/promote/writePlainLocked。未导出：只有包内测试能
	// 设置，生产调用方无法注入。
	seedStageHook     func(phase string)
	promoteWindowHook func()
	writeWindowHook   func()
	seedCommitHook    func()
	hydrateInsertHook func()
	coldLoadHook      func()
	reapHook          func(it reapItem)
}

// defaultStaleActive 活跃条目的僵尸阈值。
//
// 与 noHeadTimeout（服务端 120s 等响应头上限）对齐：pump 在那之前就该有头，
// 过了这个点还一字节没有，只能是 pump 已死。
const defaultStaleActive = 120 * time.Second

// New 创建 Manager
func New(opt Options) (*Manager, error) {
	if opt.Dir == "" {
		return nil, errors.New("spool: dir required")
	}
	if opt.TmpBudget <= 0 {
		opt.TmpBudget = 512 << 20
	}
	if opt.IdemBudget <= 0 {
		opt.IdemBudget = 2 << 30
	}
	for _, sub := range []string{"tmp", "idem"} {
		if err := os.MkdirAll(filepath.Join(opt.Dir, sub), 0o700); err != nil {
			return nil, fmt.Errorf("spool: mkdir: %w", err)
		}
	}
	staleActive := opt.StaleActiveTimeout
	if staleActive <= 0 {
		staleActive = defaultStaleActive
	}
	m := &Manager{
		dir: opt.Dir, tmpBudget: opt.TmpBudget, idemBudget: opt.IdemBudget,
		staleActive:    staleActive,
		idemMaxEntries: opt.IdemMaxEntries,
		entries:        make(map[[32]byte]*Entry),
		tmpLRU:         list.New(), idemLRU: list.New(),
		reap:              make(chan reapItem, 4096),
		maintenanceDone:   make(chan struct{}),
		reapDone:          make(chan struct{}),
		tomb:              make(map[[32]byte]struct{}),
		seedStageHook:     opt.seedStageHook,
		promoteWindowHook: opt.promoteWindowHook,
		writeWindowHook:   opt.writeWindowHook,
		seedCommitHook:    opt.seedCommitHook,
		hydrateInsertHook: opt.hydrateInsertHook,
		coldLoadHook:      opt.coldLoadHook,
		reapHook:          opt.reapHook,
	}
	go m.reapLoop()
	// 启动阶段不碰幂等区（2026-11-16 重写）。
	//
	// 旧实现逐条读 sidecar + open .dat + stat，28k 条目 / 11.8MB sidecar 实测
	// 9.5 秒才把端口拉起来，还常驻 28,503 个 fd。这些元信息写的时候就已知，
	// 启动时重算一遍纯属浪费；而且「可用」根本不需要它们：
	//   - 续传按 key 找条目 → 路径可推导（Acquire 冷查，O(1)）；
	//   - 字节预算收敛 → 纯后台策略，晚几秒无害。
	// 目录维护（填充热表、清孤儿、预算收敛）交给 Hydrate，在监听就绪后跑。
	//
	// tmp/ 是「活跃请求」区，活跃请求不会跨进程存活——上一个进程留下的
	// 文件必然是孤儿（客户端连接早已断、上游 pump 已死）。不清理会永久
	// 占用磁盘且永不被引用。这是设计语义，不是数据丢失。
	//
	// 2026-12-02：清理与剪枝移到后台。但**名单必须在 New 里同步快照**：
	// 后台任务启动时监听已经就绪，新请求会立刻建出新的 tmp 文件；若后台
	// 直接 ReadDir 再删除，会把在途请求的文件一起删掉（实测 rename 失败）。
	startedAt := time.Now()
	m.orphanTmp = m.snapshotNames("tmp")
	go m.startupMaintenance(startedAt)
	return m, nil
}

// snapshotNames 同步读一个子目录的文件名快照（只读，不删）。
//
// tmp/ 只有几十个文件，O(n) 可忽略；idem/ 的扫描不在这里做。
func (m *Manager) snapshotNames(sub string) []string {
	des, err := os.ReadDir(filepath.Join(m.dir, sub))
	if err != nil {
		return nil
	}
	names := make([]string, 0, len(des))
	for _, de := range des {
		if de.IsDir() || filepath.Ext(de.Name()) != ".dat" {
			continue
		}
		names = append(names, de.Name())
	}
	return names
}

// startupMaintenance 启动后的后台整理：清 tmp 孤儿（只删启动快照里的）、
// 按条目上限剪枝、把预算计数初始化到磁盘真实占用，最后唤醒一次淘汰。
func (m *Manager) startupMaintenance(startedAt time.Time) {
	defer close(m.maintenanceDone)
	for _, name := range m.orphanTmp {
		os.Remove(filepath.Join(m.dir, "tmp", name))
		os.Remove(filepath.Join(m.dir, "tmp", strings.TrimSuffix(name, ".dat")+".meta"))
	}
	m.orphanTmp = nil
	if m.idemMaxEntries > 0 {
		pruneIdemTo(filepath.Join(m.dir, "idem"), m.idemMaxEntries, startedAt)
	}
	// seed 扫描与记账代数的配合见 mergeIdemSeed。
	// hook 仅测试用：在扫描前后提供确定性交错点。
	if m.seedStageHook != nil {
		m.seedStageHook("before")
	}
	gen := m.idemGen.Load()
	removals := m.idemRemovals.Load()
	n := m.seedIdemBytesFromDisk()
	if m.seedStageHook != nil {
		m.seedStageHook("after")
	}
	m.mergeIdemSeed(n, gen, removals)
	// 分片淘汰，不持锁：重启后 idem 区可能有上万条历史条目，一次 evictLocked
	// 会把 m.mu 按住分钟级（2026-12-03 事故的形态）。
	m.evictOutsideLock()
}

// waitMaintenance 等后台整理结束（测试用；生产不调用）。
func (m *Manager) waitMaintenance() { <-m.maintenanceDone }

// waitReap 等到 reapLoop 处理完队列里剩余条目后退出。
//
// 只有在 Close() 已经 close(m.reap) 之后调用才有意义：channel 关闭后
// `for it := range m.reap` 会把缓冲里剩下的全部取完再跳出循环，
// 所以这里等待的是「真正删完」而不是「立刻返回」。
func (m *Manager) waitReap() { <-m.reapDone }

// seedIdemBytesFromDisk 扫描 idem/ 统计磁盘占用（仅启动时调用一次）。
//
// 为什么必须扫描一次：增量计数从 0 开始，而重启后磁盘上已有 241MB 历史
// 成品；不先播种，预算看起来永远富余，淘汰器不会工作。扫描在后台执行，
// 不阻塞端口。
func (m *Manager) seedIdemBytesFromDisk() int64 {
	dir := filepath.Join(m.dir, "idem")
	f, err := os.Open(dir)
	if err != nil {
		return 0
	}
	defer f.Close()
	var sum int64
	for {
		des, derr := f.ReadDir(4096)
		for _, de := range des {
			if de.IsDir() || filepath.Ext(de.Name()) != ".dat" {
				continue
			}
			if info, ierr := de.Info(); ierr == nil {
				sum += info.Size()
			}
		}
		if derr != nil || len(des) == 0 {
			break
		}
	}
	return sum
}

// mergeIdemSeed 把启动扫描值合并进 idemBytes。genBefore / removalsBefore
// 必须是扫描开始前的 idemGen / idemRemovals 快照（issue #7）。
//
// 为什么不能用 Store(max)：扫描是一个移动快照，与增量记账并发时有三类
// 重叠——
//  1. promote 先 rename 后记账：扫描可能读到「文件已可见、字节尚未记账」
//     的中间态，Store(n) 后 promote 再 Add 一遍 → 双计；
//  2. removeLocked 先扣账、后异步 unlink：扫描可能看到「已扣账、文件还在」
//     的条目，Store(n) 后不会再有扣账事件 → 永久残留；
//  3. 写路径先 WriteAt 后记账（B1）：扫描可能读到「文件已变大、gen 未变」
//     的中间态，只比 gen 仍会双计。
//
// 所以只在「扫描期间没有任何 idem 记账变更、且没有在途写入/迁移」时才采纳
// 扫描值：
//   - gen 变了：promote/remove/续写至少发生了一次，n 与增量计数口径不可比，
//     放弃 Store，保留增量（对已跟踪条目是精确的）；
//   - removalsBefore != 0 或扫描期间 removals 变了：有（或曾有）扣账跑在
//     异步 unlink 前面，扫描值可能包含已不在预算里的文件，放弃；
//   - promoting / idemWrites 非 0：有文件处在「已对扫描可见、尚未记账」的
//     窗口里，放弃，等记账完成后由增量覆盖。
//
// 最终检查 + 读 cur + Store 放进一次 m.mu（m1）：remove/promote/写记账的
// 最后一次 bump 都在 m.mu 下，锁内复查能封掉「检查通过、Store 之前刚好
// 发生扣账」的 TOCTOU；持锁段无 IO，不会重现锁堆积。
//
// 写方向用 idemCommitMu 封口（MAJOR-1）：写路径只在登记/注销 idemWrites 时
// 取读锁（不包 WriteAt 的 IO），这里整个检查+提交段取写锁。写方要么在检查
// 前完成登记（idemWrites>0 → 放弃），要么被写锁挡到 Store 之后（字节不在 n
// 里，记账只会加在 Store 之上），不存在「检查通过后完成记账、Store 覆盖
// 增量」的窗口。
//
// 无论采纳还是放弃，都在 m.mu 内结算 seedDone/seedSkipped：Hydrate/冷加载
// 的插表检查与这里串行化，不会出现「已决定放弃、插表却没补记账」的窗口
// （B2）。代价是启动 seed 在负载并发时可能被放弃：历史 idem 字节这次不计
// 预算，淘汰会偏晚（低估），而不是偏早（高估会提前删掉可复用响应）。
func (m *Manager) mergeIdemSeed(n int64, genBefore, removalsBefore uint64) {
	m.mu.Lock()
	m.idemCommitMu.Lock()
	defer m.mu.Unlock()
	defer m.idemCommitMu.Unlock()
	ok := n > 0 &&
		removalsBefore == 0 && m.idemRemovals.Load() == removalsBefore &&
		m.idemGen.Load() == genBefore &&
		m.promoting.Load() == 0 && m.idemWrites.Load() == 0
	if !ok {
		m.seedDone = true
		m.seedSkipped = true
		return
	}
	// 仍保留 n > cur 的下限：只抬高、不压低。扫描期间没有记账变更时 n 就是
	// 一致快照；即使个别文件被外部删除，压低计数会丢掉已跟踪条目的字节。
	cur := m.idemBytes.Load()
	// 仅测试用：精确停在「读完 cur、尚未 Store」的提交窗口。
	if m.seedCommitHook != nil {
		m.seedCommitHook()
	}
	if n > cur {
		m.idemBytes.Store(n)
	}
	m.seedDone = true
	m.seedSkipped = false
}

// resetTmp 清空活跃区（仅启动时调用）。
func (m *Manager) resetTmp() {
	dir := filepath.Join(m.dir, "tmp")
	des, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, de := range des {
		if de.IsDir() {
			continue
		}
		os.Remove(filepath.Join(dir, de.Name()))
	}
}

// Hydrate 后台补水：把 idem/ 里「上个进程留下的成品」逐步装进内存表。
//
// 启动可用性不依赖它（续传按 key 冷查就够），它做三件只能异步做的事：
// 填充热表（让重复续传零 syscall）、清理孤儿、按预算收敛。
//
// 速率限制不是为了省 CPU，而是不与请求抢磁盘 IO：每 batch 条让路 pause。
// ctx 取消（进程退出）即停止，已装表的条目继续有效。
//
// 不 open 数据文件：Entry.file 保持 nil，第一次真正读时才打开。旧实现为
// 每条 open 一个 fd（28k 条目 = 28,503 个常驻句柄，还会撞 ulimit）。
// pruneIdemTo 只保留幂等区最新的 max 条（按 mtime），其余连同 sidecar 一起删。
//
// 前提：调用时还没有开始服务（spool.New 早于监听），所以不会与请求并发。
func pruneIdemTo(dir string, max int, keepAfter time.Time) {
	type file struct {
		mod  time.Time
		name string
	}
	files := make([]file, 0, 4096)
	f, err := os.Open(dir)
	if err != nil {
		return
	}
	for {
		des, derr := f.ReadDir(4096)
		for _, de := range des {
			if de.IsDir() || filepath.Ext(de.Name()) != ".dat" {
				continue
			}
			if info, ierr := de.Info(); ierr == nil {
				files = append(files, file{mod: info.ModTime(), name: de.Name()})
			}
		}
		if derr != nil || len(des) == 0 {
			break
		}
	}
	f.Close()
	if len(files) <= max {
		return
	}
	sort.Slice(files, func(i, j int) bool { return files[i].mod.After(files[j].mod) })
	for _, old := range files[max:] {
		// 后台剪枝与在途请求并发：只删启动之前就存在的文件。启动后新落盘的
		// 文件可能正被请求引用（刚 rename 进 idem/），删掉会让读取失败。
		if !keepAfter.IsZero() && old.mod.After(keepAfter) {
			continue
		}
		p := filepath.Join(dir, old.name)
		_ = os.Remove(p)
		_ = os.Remove(strings.TrimSuffix(p, ".dat") + ".meta")
	}
}

func (m *Manager) Hydrate(ctx context.Context, batch int, pause time.Duration) int {
	if batch <= 0 {
		batch = 200
	}
	dir := filepath.Join(m.dir, "idem")

	// 上限先把「最多装多少条」定下来：装表阶段就要截断。
	//
	// 为什么不能只靠 evictLocked（2026-12-01 实测）：装表 103,379 条时索引
	// 常驻 100MB+，随后的淘汰只是把条目删掉——峰值已经付过了。
	limit := m.idemMaxEntries

	type cand struct {
		mod  time.Time
		name string
	}
	cands := make([]cand, 0, 4096)

	// 分块读目录：os.ReadDir 一次读 20 万个 dirent 会占 ~27MB 堆。
	f, err := os.Open(dir)
	if err != nil {
		return 0
	}
	for {
		des, derr := f.ReadDir(4096)
		for _, de := range des {
			if de.IsDir() || filepath.Ext(de.Name()) != ".dat" {
				continue
			}
			if info, ierr := de.Info(); ierr == nil {
				cands = append(cands, cand{mod: info.ModTime(), name: de.Name()})
			}
		}
		if derr != nil || len(des) == 0 {
			break
		}
		if ctx.Err() != nil {
			break
		}
	}
	f.Close()

	// 按 mtime 从新到旧：LRU 尾部就是最久没被访问的，预算收敛先淘汰它们。
	sort.Slice(cands, func(i, j int) bool { return cands[i].mod.After(cands[j].mod) })
	// 只水合最新的 limit 条；更旧的留在磁盘（下次启动同样排在后面，
	// 除非期间被访问过——那时它们的 mtime 会更新）。
	if limit > 0 && len(cands) > limit {
		cands = cands[:limit]
	}

	type hydrated struct {
		e     *Entry
		epoch uint64
	}
	loaded := make([]hydrated, 0, len(cands))
	for i, c := range cands {
		if ctx.Err() != nil {
			break
		}
		// epoch 必须在读文件前取：读文件与插表之间若发生淘汰，说明这份
		// 快照可能已经扣过账（tomb 也可能被 reap 清掉），不能插入（MAJOR-2）。
		epoch := m.idemEpoch.Load()
		if e, ok := m.hydrateOne(c.name); ok {
			loaded = append(loaded, hydrated{e, epoch})
		}
		if pause > 0 && (i+1)%batch == 0 {
			select {
			case <-ctx.Done():
				return len(loaded)
			case <-time.After(pause):
			}
		}
	}

	// 仅测试用：装表提交之前的确定性交错点（MAJOR-2 回归）。
	if m.hydrateInsertHook != nil {
		m.hydrateInsertHook()
	}

	m.mu.Lock()
	for _, h := range loaded {
		e := h.e
		if m.closed {
			break
		}
		if m.idemEpoch.Load() != h.epoch {
			continue // 读文件期间发生过 idem 淘汰：放弃这份预热快照
		}
		if _, dead := m.tomb[e.Key]; dead {
			continue // 已淘汰、异步 unlink 尚未完成
		}
		if _, ok := m.entries[e.Key]; ok {
			continue // 补水期间请求路径已水合（或新建了同名 tmp），不覆盖
		}
		m.entries[e.Key] = e
		e.elem = m.idemLRU.PushFront(e)
		// seed 未被成功采纳时，历史 idem 字节没有进 idemBytes（B2）：装表
		// 时按 entry 的 wire 补记，否则后续 removeLocked 会把计数扣成负数。
		// 这里**不 bump idemGen**：扫描期间插表不该把本来干净的 seed 逼成
		// 放弃；若 seed 随后采纳，Store(n) 的扫描值已包含该文件，只会覆盖
		// 成同一份字节，不会双计。
		if !m.seedDone || m.seedSkipped {
			if e.wire > 0 {
				m.idemBytes.Add(e.wire)
			}
		}
	}
	m.mu.Unlock()
	// 补水可能塞入上千条，淘汰必须分片且不持锁（同 startupMaintenance）。
	m.evictOutsideLock()
	return len(loaded)
}

// hydrateOne 读一条 sidecar + stat 数据文件，构造「未打开 fd」的条目。
// 不持 m.mu（I/O 在锁外），插入由调用方统一做。
func (m *Manager) hydrateOne(name string) (*Entry, bool) {
	path := filepath.Join(m.dir, "idem", name)
	metaPath := strings.TrimSuffix(path, ".dat") + ".meta"

	var sc sidecar
	raw, rerr := os.ReadFile(metaPath)
	if rerr != nil || json.Unmarshal(raw, &sc) != nil {
		// 没有 sidecar 的 .dat 是旧版本遗留（只有 key 前 16 字节），既还原不出
		// 正确 key 也没有响应头，属于不可用残骸：删除，别永久占预算。
		//
		// 删除前记一次 idem 摘除（m2）：启动扫描若并发看到该文件，会把它
		// 算进 n；不留下信号就会永久高估。只有 .dat 真的存在时才计——
		// 普通冷查 miss（文件不存在）也会走到这里，那不是「摘除」，不能
		// 让 seed 误判为有并发变更而放弃播种。
		if _, serr := os.Stat(path); serr == nil {
			m.idemRemovals.Add(1)
		}
		os.Remove(path)
		os.Remove(metaPath)
		return nil, false
	}
	rawKey, kerr := hex.DecodeString(sc.Key)
	if kerr != nil || len(rawKey) != 32 {
		// 能读到 sidecar 但 key 损坏：只有 .dat 真的存在时才计一次摘除，
		// 否则陈旧 .meta 会让 seed 误判为有并发变更而放弃播种（复核 m2）。
		if _, serr := os.Stat(path); serr == nil {
			m.idemRemovals.Add(1)
		}
		os.Remove(path)
		os.Remove(metaPath)
		return nil, false
	}
	var key [32]byte
	copy(key[:], rawKey)
	// 墓碑优先：淘汰可能发生在 Hydrate 取 epoch 快照**之前**，此时插入点的
	// epoch 复查看不出变化；唯一剩下的守卫是 tomb，而异步 reap 又可能在
	// 「本函数读完文件、装表之前」完成 unlink 并清掉 tomb。只靠插入点查
	// tomb 不够，必须在解出完整 key 后、stat .dat 之前再查一次（与
	// loadIdemByKey 同型，最终复核 BLOCKER）。
	m.mu.Lock()
	_, dead := m.tomb[key]
	m.mu.Unlock()
	if dead {
		return nil, false
	}
	st, serr := os.Stat(path) // stat 而不是 open：不占 fd
	if serr != nil {
		return nil, false
	}

	e := &Entry{
		Key: key, mgr: m, path: path,
		state: StateComplete, inIdem: true, // 重启后不知上游状态，保守标记 Complete
		written: sc.Written, complete: true,
		compressed: sc.Compressed, wire: st.Size(),
		uncacheable: sc.Uncacheable,
		headStatus:  sc.Status, headHeaders: sc.Headers, headSet: true,
		notify:    make(chan struct{}),
		createdAt: st.ModTime(), lastAccess: st.ModTime(),
	}
	// 老 sidecar 没有 Written 字段（旧版本写入 0）：退回文件大小。
	// 压缩条目不能这么退——文件大小是 wire 字节，当明文长度会让续传多读。
	if e.written == 0 && !e.compressed {
		e.written = st.Size()
	}
	if sc.Err != "" {
		e.err = errors.New(sc.Err)
	}
	return e, true
}

// scanEventsLockedFile 从文件内容重建 SSE 事件索引（仅恢复路径使用）。
func (e *Entry) scanEventsLockedFile() {
	e.mu.Lock()
	if e.written <= 0 {
		e.mu.Unlock()
		return
	}
	f, ferr := e.ensureFileLocked()
	compressed, wire, written := e.compressed, e.wire, e.written
	e.mu.Unlock()
	if ferr != nil {
		return
	}
	var plain []byte
	if compressed {
		// 读 wire 字节并解压；不够解满 written 时按实际解出的部分建索引，
		// 大不了少几个事件标记（续传会退回按字节偏移，仍有正确性）。
		raw := make([]byte, wire)
		n, err := f.ReadAt(raw, 0)
		if err != nil && err != io.EOF {
			return
		}
		dec, derr := zstd.NewReader(bytes.NewReader(raw[:n]),
			zstd.WithDecoderConcurrency(1))
		if derr != nil {
			return
		}
		plain, derr = dec.DecodeAll(raw[:n], nil)
		dec.Close()
		if derr != nil {
			return
		}
	} else {
		plain = make([]byte, written)
		n, err := f.ReadAt(plain, 0)
		if err != nil && err != io.EOF {
			return
		}
		plain = plain[:n]
	}
	e.mu.Lock()
	e.scanEventsLocked(plain, 0)
	e.mu.Unlock()
}

// Acquire 取得（或创建）一个条目。
//
// existing=true 表示该 key 已有条目（可能已 complete，也可能仍在接收），
// 调用方应走「重放 + 挂载」路径；existing=false 表示新建，调用方需启动上游 pump。
//
// 重启后内存表是空的：这里先按 key 到幂等区**冷查**（文件名可推导，O(1)），
// 命中就水合成 Entry。只有冷查也落空才新建 tmp 条目——启动时不再需要把
// 两万多个条目全扫进内存（见 New 的注释）。
func (m *Manager) Acquire(key [32]byte) (*Entry, bool, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, false, errors.New("spool: manager closed")
	}
	if e, ok := m.hitLocked(key); ok {
		// 僵尸回收（2026-12-02 线上：21 个 written=0 的空条目挂 19.5 小时）。
		//
		// 成因：pump goroutine 异常退出（上游永远不返回、或进程级调度问题），
		// 既没 Finish 也没 Detach，条目永远停在 Active+written=0；同 key 的
		// 新请求会「复用」这个空条目，然后无限等待响应头。
		//
		// 判据用 createdAt（不清零、不随访问更新）而不是 lastAccess：一个
		// 正在被持续读取的长响应会被 lastAccess 刷新，不能用它判死。
		// 只有「从来没有过任何字节且超过阈值」才回收——已经有字节的条目
		// 即使 pump 死了也能被续传读取，不能删。
		if m.staleActive > 0 && e.staleActive(m.staleActive) {
			m.removeLocked(e)
			m.mu.Unlock()
			// 重新走一遍完整 Acquire（会新建 tmp 条目）。
			return m.Acquire(key)
		}
		m.mu.Unlock()
		return e, true, nil
	}
	m.mu.Unlock()

	// 冷查要读 sidecar + stat 数据文件，不持 m.mu（否则会串行化所有并发 Acquire）。
	epoch := m.idemEpoch.Load()
	for attempt := 0; ; attempt++ {
		e, ok := m.loadIdemByKey(key)
		if !ok {
			break
		}
		// 仅测试用：读文件后、插表前的确定性交错点（MAJOR-2 回归）。
		if m.coldLoadHook != nil {
			m.coldLoadHook()
		}
		m.mu.Lock()
		if m.closed {
			m.mu.Unlock()
			e.Close()
			return nil, false, errors.New("spool: manager closed")
		}
		if cur, ok := m.hitLocked(key); ok { // 冷查期间别人已水合
			m.mu.Unlock()
			e.Close()
			return cur, true, nil
		}
		_, dead := m.tomb[key]
		epochChanged := m.idemEpoch.Load() != epoch
		if !epochChanged && !dead {
			m.entries[key] = e
			e.elem = m.idemLRU.PushFront(e)
			// seed 未被成功采纳时冷加载也要补记账，理由同 Hydrate（B2）。
			if !m.seedDone || m.seedSkipped {
				if e.wire > 0 {
					m.idemBytes.Add(e.wire)
				}
			}
			m.mu.Unlock()
			return e, true, nil
		}
		m.mu.Unlock()
		e.Close()
		if dead {
			break // 本 key 真的被淘汰：按 miss 处理，回落新建 tmp
		}
		if attempt > 0 {
			break // 只重试一次，避免连续无关淘汰时反复读盘
		}
		// epoch 是全局代数：无关 key 的淘汰也会让它变化。本 key 的 tomb 为空，
		// 说明它很可能没被淘汰；刷新快照后重试一次冷加载，避免误判 miss 后
		// 建出空 tmp 遮挡完好的 idem 文件（最终复核 MINOR-2）。
		epoch = m.idemEpoch.Load()
	}

	// 锁内只查表；OpenFile 在锁外（2026-12-04 审计发现）。
	//
	// 原来 os.OpenFile 在 m.mu 内 —— 这是**请求路径最热**的位置（每个新请求
	// 都要建一个 tmp 文件）。三起锁堆积事故的同一根因：锁内做 IO。
	// 文件创建在锁外做，然后重新拿锁复查是否有人抢先建了同 key（双建则丢弃
	// 自己那个、复用对方的），保证「一个 key 只有一个 Entry」的不变量。
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, false, errors.New("spool: manager closed")
	}
	if cur, ok := m.hitLocked(key); ok { // 冷查期间别人刚建
		m.mu.Unlock()
		return cur, true, nil
	}
	m.mu.Unlock()

	// 锁外创建文件
	path := filepath.Join(m.dir, "tmp", fmt.Sprintf("%x.dat", key[:16]))
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, false, fmt.Errorf("spool: create: %w", err)
	}

	// 重新拿锁提交。若期间有人建了同 key，关闭自己的 fd 并复用对方的
	//（对方的可能已经在写数据，不能覆盖）。
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		_ = f.Close()
		return nil, false, errors.New("spool: manager closed")
	}
	if cur, ok := m.hitLocked(key); ok {
		m.mu.Unlock()
		_ = f.Close()
		// 自己刚创建的空文件会覆盖对方的进度，必须删掉。
		// 不删也没人引用，但会在 tmp/ 里留垃圾，靠启动快照兜底。
		_ = os.Remove(path)
		return cur, true, nil
	}
	e := &Entry{
		Key: key, mgr: m, path: path, file: f,
		state: StateActive, notify: make(chan struct{}),
		createdAt: time.Now(), lastAccess: time.Now(),
		eventsReady: true, // 活跃条目的索引是边写边建的，不需要扫盘
	}
	m.entries[key] = e
	e.elem = m.tmpLRU.PushFront(e)
	m.mu.Unlock()
	return e, false, nil
}

// staleActive 判断条目是不是「从未产出字节且已超龄」的僵尸。
func (e *Entry) staleActive(maxAge time.Duration) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.complete || e.written > 0 || e.wire > 0 {
		return false
	}
	return time.Since(e.createdAt) > maxAge
}

// hitLocked 命中内存表并刷新 LRU。调用方持有 m.mu。
func (m *Manager) hitLocked(key [32]byte) (*Entry, bool) {
	e, ok := m.entries[key]
	if !ok {
		return nil, false
	}
	e.mu.Lock()
	e.lastAccess = time.Now()
	e.mu.Unlock()
	if e.elem != nil {
		if e.inIdem {
			m.idemLRU.MoveToFront(e.elem)
		} else {
			m.tmpLRU.MoveToFront(e.elem)
		}
	}
	return e, true
}

// loadIdemByKey 按 key 直接定位幂等区里的成品（不依赖内存表、不持锁）。
//
// promote 只做同名 rename，所以路径是可推导的：`idem/<key[:16]>.dat`。
// 成本 = 一次 sidecar 读 + 一次 stat，且只为「真的被引用」的 key 付费。
// sidecar 里的 key 必须与请求 key 完全一致：不一致说明是哈希前缀碰撞或残骸，
// 宁可当 miss（客户端重发），也不能把别人的响应喂给这个请求。
func (m *Manager) loadIdemByKey(key [32]byte) (*Entry, bool) {
	// 墓碑优先：已淘汰但文件还没被后台删掉的 key 绝不能从磁盘复活。
	m.mu.Lock()
	_, dead := m.tomb[key]
	m.mu.Unlock()
	if dead {
		return nil, false
	}
	// 与启动补水共用同一实现：字段（尤其 uncacheable/err 这类「失败标记」）
	// 只在 hydrateOne 里维护一处，避免两份代码漂移。
	base := fmt.Sprintf("%x", key[:16])
	e, ok := m.hydrateOne(base + ".dat")
	if !ok {
		return nil, false
	}
	if e.Key != key {
		// 文件名只有 16 字节前缀；完整 key 不符说明是另一条（或碰撞）
		return nil, false
	}
	return e, true
}

// Detach 客户端断开：状态转 Detached，并把文件从 tmp/ 移到 idem/。
//
// 上游 pump 不受影响，继续 Append。若上游已结束（Complete），只做迁移，
// 状态保持 Complete（已完成的内容不会因为客户端走开而“降级”）。
func (m *Manager) Detach(e *Entry) error {
	return m.promote(e, StateDetached)
}

// promote 把条目提升到幂等区：tmp/ → idem/ 原子 rename，状态单调递进。
//
// 锁序固定为 m.mu → e.mu（与 Acquire/Stats/evict 一致），Entry 侧方法绝不
// 反过来持 e.mu 再取 m.mu，避免死锁。
func (m *Manager) promote(e *Entry, to State) error {
	// 锁内只做内存状态迁移与记账；所有文件操作（sidecar 写、rename）在锁外。
	//
	// 2026-12-03 线上第三起锁堆积即源于此处：原实现 `defer m.mu.Unlock()`
	// 覆盖整个函数，把 writeSidecar + 两次 os.Rename + evictLocked 全包在
	// m.mu 内。7970 条目的 idem 目录上两次 rename 是毫秒级，但批量淘汰叠加
	// 后变成分钟级，reapLoop 的 clearTomb 与 49 个 Acquire 全部排队
	//（goroutine 22 等锁 49 分钟、RSS 400MB、请求全 409）。
	// 这是 docs/concurrency-invariants.md I1「锁内不做文件系统 IO」的违规。
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil
	}
	if cur, ok := m.entries[e.Key]; !ok || cur != e {
		m.mu.Unlock()
		return nil
	}

	e.mu.Lock()
	cur := e.state
	if cur == StateComplete {
		to = StateComplete // 不允许降级
	}
	already := e.inIdem
	oldPath := e.path
	closed := e.closed
	e.mu.Unlock()

	if closed {
		m.mu.Unlock()
		return nil
	}
	if already && cur == to {
		m.mu.Unlock()
		return nil // 已在该状态
	}

	// 目标路径先在锁内算好（纯字符串操作）
	newPath := filepath.Join(m.dir, "idem", filepath.Base(oldPath))
	if already {
		newPath = oldPath
	}
	m.mu.Unlock()

	// ---- 以下全部在锁外：sidecar 写 + rename ----
	//
	// 与 removeLocked 的竞争：条目可能在释放锁的瞬间被另一个 goroutine 淘汰。
	// rename 失败即说明它已不在原位，直接返回让淘汰方主导；不重试、不回滚
	//（文件可能已被删，回滚只会制造新的半状态）。
	m.writeSidecarOutsideLock(e)

	if !already {
		// rename 之后文件立刻对启动扫描可见，但记账要等重新拿锁。扫描可能
		// 读到这个「已可见、未记账」的文件，因此必须在 rename 前标记在途，
		// 让 mergeIdemSeed 放弃 Store（issue #7）。defer 到函数结束才减，
		// 只会让 seed 更保守（多放弃一次播种），不影响正确性。
		m.promoting.Add(1)
		defer m.promoting.Add(-1)
		// 记下旧文件的身份，孤儿清理时用它确认 newPath 仍是本次 rename 的文件。
		oldInfo, oldStatErr := os.Stat(oldPath)
		if err := os.Rename(oldPath, newPath); err != nil {
			return fmt.Errorf("spool: rename: %w", err)
		}
		os.Rename(strings.TrimSuffix(oldPath, ".dat")+".meta",
			strings.TrimSuffix(newPath, ".dat")+".meta")
		if m.promoteWindowHook != nil {
			m.promoteWindowHook()
		}

		// 重新拿锁提交状态迁移。必须在锁内复查条目仍在表里且未被淘汰，
		// 否则会把一个已 closed 的条目重新标成 idem（幻影条目）。
		m.mu.Lock()
		if m.closed || !m.entryStillLiveLocked(e) {
			m.mu.Unlock()
			// 条目已被淘汰/关闭：我们刚 rename 进来的文件不再被它引用，成了
			// 无主文件（m3）。锁外 best-effort 删掉，避免永久占预算。
			//
			// 但 newPath 只由 key[:16] 决定：同前缀的另一条（或同 key 新条目）
			// 可能已经 rename 到同一个路径。删除前用 inode 确认目标仍是本次
			// rename 的文件（os.SameFile）；否则跳过，误删会把别人的成品文件
			// 删掉（复核者用 128-bit 前缀碰撞 10/10 复现）。
			if oldStatErr == nil {
				if info, serr := os.Stat(newPath); serr == nil && os.SameFile(oldInfo, info) {
					os.Remove(newPath)
					os.Remove(strings.TrimSuffix(newPath, ".dat") + ".meta")
				}
			}
			return nil
		}
		e.mu.Lock()
		e.path = newPath
		e.inIdem = true
		// 记账随归属区一起迁移
		billable := e.wire
		if !e.compressed {
			billable = e.written
		}
		m.accountLocked(false, -billable)
		m.accountLocked(true, billable)
		e.state = to
		// 移动 LRU 列表
		if e.elem != nil {
			m.tmpLRU.Remove(e.elem)
			e.elem = m.idemLRU.PushFront(e)
		}
		e.mu.Unlock()
		m.mu.Unlock()
	} else {
		m.mu.Lock()
		if m.closed {
			m.mu.Unlock()
			return nil
		}
		e.mu.Lock()
		e.state = to
		e.mu.Unlock()
		m.mu.Unlock()
	}

	// 淘汰在锁外触发：evictLocked 自己会加锁，且可能淘汰多条 ——
	// 绝不能在调用方已持锁时进入（原实现即在 m.mu 内调用，放大了持锁时长）。
	m.evictOutsideLock()
	return nil
}

// entryStillLiveLocked 条目仍在内存表里且就是它本身（调用方持有 m.mu）。
// promote 的二次提交用它判断自己的迁移是否还有效。
func (m *Manager) entryStillLiveLocked(e *Entry) bool {
	cur, ok := m.entries[e.Key]
	return ok && cur == e
}

// evictOutsideLock 在不持有 m.mu 的前提下跑一轮淘汰，并按小批量分片，
// 让请求路径能在片间插入。
//
// 为什么要分片：历史上 evictLocked 一次可能淘汰上千条（7970 条目的 idem 区
// 收紧预算时），单次持锁时间是 O(淘汰数)，把 clearTomb/Acquire 全部堵住
// （2026-12-03 事故）。分片后单次持锁上限固定。
func (m *Manager) evictOutsideLock() {
	const sliceSize = 64
	for i := 0; i < 1000; i++ { // 上限 1000 片，防失控
		m.mu.Lock()
		n := m.evictLockedN(sliceSize)
		m.mu.Unlock()
		if n < sliceSize {
			return // 本轮已淘汰干净
		}
		// 让出调度，给 Acquire / clearTomb 插入的机会
		time.Sleep(0)
	}
}

// evictLockedN 与 evictLocked 同义，但最多淘汰 limit 条，返回实际条数。
// 调用方必须持有 m.mu。
func (m *Manager) evictLockedN(limit int) int {
	n := 0
	for n < limit {
		// tmp 区
		if m.regionBytes(false) > m.tmpBudget {
			victim := m.pickVictim(m.tmpLRU)
			if victim == nil {
				break
			}
			before := m.regionBytes(false)
			m.removeLocked(victim)
			n++
			if m.regionBytes(false) >= before {
				break
			}
			continue
		}
		// idem 区：条数上限
		if m.idemMaxEntries > 0 && m.idemLRU.Len() > m.idemMaxEntries {
			el := m.idemLRU.Back()
			if el == nil {
				break
			}
			m.removeLocked(el.Value.(*Entry))
			n++
			continue
		}
		// idem 区：字节预算
		if m.regionBytes(true) > m.idemBudget {
			el := m.idemLRU.Back()
			if el == nil {
				break
			}
			before := m.regionBytes(true)
			m.removeLocked(el.Value.(*Entry))
			n++
			if m.regionBytes(true) >= before {
				break
			}
			continue
		}
		break // 都满足预算
	}
	return n
}

// writeSidecarOutsideLock 与 writeSidecar 相同，但断言调用方**不持有** m.mu。
// 实际写文件逻辑共用 writeSidecar 的主体，这里只做一次显式命名，避免误用。
func (m *Manager) writeSidecarOutsideLock(e *Entry) {
	// writeSidecar 的注释说"调用方必须持有 m.mu"，但它内部只动 e.mu 与文件，
	// 不依赖 m.mu 保护的任何字段 —— 唯一共享的是 e.path，由 e.mu 保护。
	// 因此锁外调用是安全的；这一点在 2026-12-03 事故修复中核实过。
	m.writeSidecar(e)
}

// persistHead 记录响应头到 sidecar（重启后可继续按原状态码/头部重放）。
//
// 不持 m.mu：writeSidecar 只读 e 的字段（由 e.mu 保护）并写文件，不碰
// m.mu 保护的任何状态。原实现 `m.mu.Lock(); defer Unlock()` 把
// os.WriteFile + os.Rename 包在锁内 —— 2026-12-04 锁内 IO 审计发现，
// 与三起事故同一根因。
func (m *Manager) persistHead(e *Entry) {
	m.writeSidecar(e)
}

// writeSidecar 写出 .meta。**调用方不得持有 m.mu**（它做文件 IO）。
// 它只依赖 e.mu 保护 e 的字段，与 m.mu 无关。
func (m *Manager) writeSidecar(e *Entry) {
	e.mu.Lock()
	path := e.path
	errStr := ""
	if e.err != nil {
		errStr = e.err.Error()
	}
	sc := sidecar{Key: hex.EncodeToString(e.Key[:]), Status: e.headStatus,
		Headers: e.headHeaders, Written: e.written, Compressed: e.compressed,
		Uncacheable: e.uncacheable, Err: errStr}
	headSet := e.headSet
	e.mu.Unlock()

	// 没有头就没有可重放的内容，不写 sidecar（避免留下“看似可用”的残骸）
	if !headSet || path == "" {
		return
	}
	b, err := json.Marshal(sc)
	if err != nil {
		return
	}
	metaPath := strings.TrimSuffix(path, ".dat") + ".meta"
	tmp := metaPath + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return
	}
	os.Rename(tmp, metaPath) // 原子替换
}

// Evict 主动释放一个条目（客户端确认收完后调用）。
//
// 删除是异步的（reap 队列），这里额外返回一个 done 通道供测试/调用方确认
// 文件已真正删除；正常请求路径不需要等待。
func (m *Manager) Evict(key [32]byte) {
	m.mu.Lock()
	e, ok := m.entries[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	m.removeLocked(e)
	m.mu.Unlock()
}

// evictAndWait 同步等待删除完成（仅测试使用）。
func (m *Manager) evictAndWait(key [32]byte) {
	m.mu.Lock()
	e, ok := m.entries[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	m.removeLocked(e)
	m.mu.Unlock()
	m.flushReap()
}

// flushReap 等待 reap 队列排空（测试用）。
//
// 与 Close 用同一把锁串行化：Close 在 m.mu 内关闭 m.reap，这里也在 m.mu 内
// 投递，避免测试在 Close 之后/并发调用时同样撞上 send on closed channel。
// 发送是 select/default 非阻塞的，持锁投递不会等 reapLoop；等 done 前必须先
// 释放锁，否则 reapLoop 的 clearTomb 会与这里互等。
func (m *Manager) flushReap() {
	done := make(chan struct{})
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	select {
	case m.reap <- reapItem{done: done}:
		m.mu.Unlock()
		<-done
	default:
		m.mu.Unlock()
	}
}

// detachCursor 尝试把解码游标从条目上摘走（只在没有读取方持锁时成功）。
//
// 绝不阻塞：TryLock 失败即说明读取方正在用游标——此时游标仍留在 e.cur，
// 由后台 closeCursor 兜底（它要等 readMu，而 wireSource 看得到 e.closed，
// 等待有界）。可从 m.mu 内调用。
func (e *Entry) detachCursor() (*cursor, bool) {
	if !e.readMu.TryLock() {
		return nil, true // 读取方在用：交给后台 closeCursor
	}
	c := e.cur
	e.cur = nil
	e.readMu.Unlock()
	return c, false
}

func (m *Manager) removeLocked(e *Entry) {
	e.mu.Lock()
	path := e.path
	f := e.file
	inIdem := e.inIdem
	// 从预算里扣掉这条记录的占用。
	//
	// 必须用 e.wire（磁盘实际占用），不能用 e.written（逻辑明文长度）：
	// 记账侧（sinkWriter.Write / writePlainLocked）全部按实际落盘字节增减，
	// 而压缩时 e.written 累加明文长度、e.wire 只随解码器输出增长，两者不等。
	// 用 written 扣账会扣多或扣少 —— 实测 4 字节 body 的压缩路径残留 4 字节
	// 记账（TestRemoveIsAsynchronous 偶发失败，2026-12-03）。
	billable := e.wire
	if inIdem {
		// 见 mergeIdemSeed：扣账先于异步 unlink，seed 扫描必须知道
		// 「曾经/正在有 idem 文件待删」，不能把磁盘上还看得见的它计入。
		m.idemRemovals.Add(1)
		// 淘汰代数：Hydrate/冷加载用它识别「读文件期间发生了淘汰」（MAJOR-2）。
		m.idemEpoch.Add(1)
	}
	m.accountLocked(inIdem, -billable)
	e.file = nil
	e.closed = true
	// 立刻唤醒所有等待者：读取方（wireSource 的等待循环、以及别处等头的
	// goroutine）必须马上看到 closed，不能等下一个 Append/Finish 才醒。
	e.gen++
	close(e.notify)
	e.notify = make(chan struct{})
	e.mu.Unlock()

	// 压缩条目的解码游标持有后台 goroutine（zstd 流解码器），条目被淘汰时
	// 必须显式关闭，否则每个被淘汰的压缩条目泄漏一个 goroutine。
	//
	// 但关闭**不能在这里做**：dec.Close() 要等它的读端 wireSource.Read 返回，
	// 而该 Read 在条目未完成时一直等上游写入。2026-12-03 线上就是它把 m.mu
	// 永久占住（138/155 goroutine 等锁）。这里只摘指针 / 记下待关闭对象，
	// 真正关闭交给 reap 队列在锁外执行（带 5s 兜底）。
	cur, busy := e.detachCursor()

	delete(m.entries, e.Key)
	m.tomb[e.Key] = struct{}{}
	if e.elem != nil {
		if inIdem {
			m.idemLRU.Remove(e.elem)
		} else {
			m.tmpLRU.Remove(e.elem)
		}
		e.elem = nil
	}
	// fd 与文件删除都**不在这里做**：close 是系统调用，unlink 在 XFS 上可能
	// 阻塞数十秒（2026-12-02 实测 51 分钟），放在 m.mu 里会把所有请求串死。
	// 交给异步淘汰器（m.reap 队列）在锁外执行。
	it := reapItem{key: e.Key, path: path, f: f}
	if busy {
		it.e = e // 游标还在条目上：后台 closeCursor 兜底
	} else {
		it.cur = cur
	}
	m.enqueueReap(it)
}

// regionBytes 读取某区域的**磁盘占用**（O(1)，原子读，不持锁）。
//
// 用 wire 而非 written：预算是磁盘预算，压缩条目 written 是明文长度（远大于
// 实际占用），按它记账会让压缩响应提前被淘汰。未压缩时 wire == written。
//
// 2026-12-02 事故后改为增量记账：计数在每次写入/删除时同步维护（见
// Manager.tmpBytes / idemBytes 与 accountLocked）。旧的 O(entries) 汇总在
// 每个请求完成时被调用两次，把锁内工作量变成了 O(n²)。
func (m *Manager) regionBytes(inIdem bool) int64 {
	if inIdem {
		return m.idemBytes.Load()
	}
	return m.tmpBytes.Load()
}

// accountLocked 调整某个区域的字节计数。调用方必须持有 e.mu（inIdem 与
// wire/written 都在 e.mu 下维护，因此归属不会错乱）。
func (m *Manager) accountLocked(inIdem bool, delta int64) {
	if delta == 0 {
		return
	}
	if inIdem {
		m.idemBytes.Add(delta)
		// 记账代数：seed 用它在扫描期间检测并发变更（issue #7）。
		m.idemGen.Add(1)
	} else {
		m.tmpBytes.Add(delta)
	}
}

// evictLocked 按预算淘汰（调用方持有 m.mu）。
//
// 2026-12-02 事故后：只做内存移除，真正的 close/unlink 交给异步淘汰器
// （Manager.reap）。请求路径不再执行任何文件系统删除，也不会被慢盘卡住。
// evictLocked 已移除：它把"淘汰多少条"当成一次原子操作，在 7970 条目的 idem 区
// 上单次持锁可达分钟级（2026-12-03 事故）。所有调用点改用 evictOutsideLock()，
// 它按 64 条分片、每片释放锁。需要持锁语义时用 evictLockedN(limit)。

// pickVictim 从 LRU 尾部向前找一个非 Active 条目
func (m *Manager) pickVictim(l *list.List) *Entry {
	for el := l.Back(); el != nil; el = el.Prev() {
		e := el.Value.(*Entry)
		if e.State() != StateActive {
			return e
		}
	}
	return nil
}

// Stats 快照
type Stats struct {
	Entries    int   `json:"entries"`
	TmpBytes   int64 `json:"tmp_bytes"`
	TmpBudget  int64 `json:"tmp_budget"`
	IdemBytes  int64 `json:"idem_bytes"`
	IdemBudget int64 `json:"idem_budget"`
	Active     int   `json:"active"`
	Detached   int   `json:"detached"`
	Complete   int   `json:"complete"`
}

// Stats 返回统计
func (m *Manager) Stats() Stats {
	m.mu.Lock()
	defer m.mu.Unlock()
	s := Stats{
		Entries: len(m.entries), TmpBudget: m.tmpBudget, IdemBudget: m.idemBudget,
		TmpBytes: m.regionBytes(false), IdemBytes: m.regionBytes(true),
	}
	for _, e := range m.entries {
		switch e.State() {
		case StateActive:
			s.Active++
		case StateDetached:
			s.Detached++
		case StateComplete:
			s.Complete++
		}
	}
	return s
}

// Close 关闭全部条目
func (m *Manager) Close() error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil
	}
	m.closed = true
	// 关停不能逐条 close fd（2026-12-02：旧实现在 16k 条目 + 一个卡住的
	// 请求路径锁上会等几十秒）。进程退出时 OS 会自动回收 fd；这里只把
	// closed 标记打上，让在途请求尽快看到错误并退出，然后关闭删除队列。
	for _, e := range m.entries {
		e.mu.Lock()
		e.closed = true
		e.mu.Unlock()
	}
	// close 必须在 m.mu 内：enqueueReap 由 removeLocked 在 m.mu 内调用并先
	// 检查 m.closed。两者共用这把锁，才不会出现「发送方刚通过检查、Close
	// 就关闭 channel」的窗口（issue #6：startupMaintenance 的淘汰在 Close
	// 之后投递 → panic: send on closed channel）。投递都是 select/default
	// 非阻塞的，持锁 close 不会等待任何发送方。
	close(m.reap)
	m.mu.Unlock()
	// 等 reap 队列真正排空：channel 关闭后 `for it := range m.reap` 会把
	// 已入队的条目全部处理完才退出。语义边界要说清——Close 保证的只是
	// 「Close 之前已入队的 unlink / fd close 会等完」；游标回收是异步的
	//（reapCursor 起独立 goroutine、5s 兜底），不在 waitReap 内等待。
	// Close 之后才进入淘汰的条目按 #6 的规则在 enqueueReap 里丢弃。丢弃的
	// 文件不会被定向删除：tmp/ 由下次启动的孤儿快照清理；idem/ 会作为普通
	// 成品缓存留下（下次启动计入预算、可被同 key 复用），只有条数超过
	// IdemMaxEntries 时才按 mtime 剪掉最旧的一批。所以 Close 返回不代表
	// 目录必然为空。不逐条 close fd 的取舍仍然成立（上面那段注释讲的卡顿
	// 风险没变）。
	m.waitReap()
	return nil
}

// Package basefind — 客户端基线选择：在最近的历史请求里找一个当 dcz 字典
//
// 正交意图（3 个）：
//  1. 历史表：保留最近若干「唯一」请求体，按字节预算淘汰最旧的
//  2. 选基线：从新到旧扫，第一个块命中复用率达标的就用
//  3. 内存有界：body 落盘，堆上只留「块指纹草图」（约 0.2% 体积）
//
// 刻意不做的事（越简单越有效）：
//   - 不做评分函数：前缀占比是唯一决定因素。LZ77 的压缩率主要由「匹配到多少
//     历史字节」决定，体积接近度、时间远近都是噪音。
//   - 不做 LRU：会话单调推进，新请求天然更可能当基线。FIFO 就够。
//   - 不做多基线投票：实测（调研）块级方案比整文档 delta 差 13 倍，多候选同理无收益。
//   - 不区分 Agent：历史里同时存各 Agent 请求，靠前缀匹配自然分流。
//
// 为什么 body 要落盘（2026-12-01 owner：「优化客户端的内存占用，尽量利用磁盘的
// 流式传输替代内存缓存」）：
//
//	改造前 Finder 把 64MB 请求体常驻堆上；更糟的是每次 Pick 都要把候选基线
//	「按 4KB 切块 → 转 string 建 map」来估算复用率，等于把整条基线在堆上再
//	复制一遍。实测基准（1MB × 35 条）：命中路径 1.06MB/op，全扫路径 37MB/op。
//	改成「磁盘存 body + 内存存块哈希草图」后，Pick 的分配只剩 O(新请求) 的
//	窗口哈希数组（1MB 请求约 16KB），body 只在真正选中时读一次（页缓存命中
//	时就是一次 memcpy）。
package basefind

import (
	"encoding/hex"
	"hash/maphash"
	"math/bits"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/jixoai/reply9842/internal/codec"
)

// blockSize 对齐块大小。
//
// 实测（14 条真实 agent 请求，56 组配对）：4K/8K/16K 的判别力几乎相同
// （区分度 87.5% / 87.2% / 86.9%），说明变化点稀疏、块大小不敏感。取 4K
// 是因为它对齐粒度最细，且在 1MB 级请求上索引开销可忽略。
const blockSize = 4096

// chunkSize 是未命中时的滑动步长（blockSize/4，历史实现如此）。
//
// 块索引只建在基线的 4K 对齐块上；新请求按 1K 步长滑动去找这些块——
// 这样基线里插入/删除一段内容导致的整体错位，仍能在 1K 精度内重新对齐。
const chunkSize = blockSize / 4

// minReuseRatio 块命中复用率下限：复用字节 / 基线总字节。
//
// 实测数据（26 组值得 vs 30 组不值得）：
//
//	值得组复用率均值 89.4%，最低 84%
//	不值得组均值 1.8%，最高 2.2%
//
// 中间是巨大空档，阈值取 0.3~0.6 等价。取 0.5 居中。
const minReuseRatio = 0.5

// Finder 客户端历史窗口
type Finder struct {
	mu      sync.Mutex
	dir     string // body 落盘目录；空串=落盘不可用，退化为内存
	budget  int64  // 总字节预算
	used    int64
	items   []*candidate // 新→旧
	seed    maphash.Seed // 块哈希种子（同一 Finder 内自洽即可）
	err     error        // 落盘不可用的原因（仅供启动日志）
	created bool         // 目录是否由本实例创建（Close 只删自己建的）
}

type candidate struct {
	hash   codec.Hash
	size   int
	path   string   // body 文件路径；空=在 body 字段
	body   []byte   // 仅落盘不可用时的退路
	sketch []uint64 // 4K 对齐块的窗口哈希，升序
}

// New 打开历史表。dir 为空时用系统临时目录；dir 非空时先清空——历史是
// 进程内状态，上一次运行留下的文件不再可信（服务端 store 可能已经换了）。
//
// 落盘失败不阻止客户端启动：Finder 自动退化为「body 留在内存」的旧行为，
// 原因记在 Err() 里供启动日志提示。
func New(dir string, budgetMB int64) *Finder {
	if budgetMB <= 0 {
		budgetMB = 64
	}
	f := &Finder{budget: budgetMB << 20, seed: maphash.MakeSeed()}
	if dir == "" {
		d, err := os.MkdirTemp("", "reply9842-baselines-")
		if err != nil {
			f.err = err
			return f
		}
		f.dir, f.created = d, true
		return f
	}
	// 只清理「本包命名规则」的文件，绝不 RemoveAll。
	//
	// 这个目录是日志目录旁的公共位置：GUI 与 CLI 可能指向同一处，用户也可能
	// 在里面放别的东西。清理范围严格限定为 64 位十六进制命名的 *.bin/*.tmp，
	// 且只删文件、不删目录。
	if st, err := os.Stat(dir); err == nil && st.IsDir() {
		cleanOwnFiles(dir)
		f.dir = dir
		return f
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		f.err = err
		return f
	}
	f.dir, f.created = dir, true
	return f
}

// cleanOwnFiles 删掉目录里符合本包命名规则的文件。
func cleanOwnFiles(dir string) {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range ents {
		if e.IsDir() || !isOwnName(e.Name()) {
			continue
		}
		_ = os.Remove(filepath.Join(dir, e.Name()))
	}
}

// isOwnName 判断文件名是否是 basefind 的产物：64 个十六进制字符 + .bin/.tmp。
func isOwnName(name string) bool {
	base, ok := strings.CutSuffix(name, ".bin")
	if !ok {
		base, ok = strings.CutSuffix(name, ".tmp")
	}
	if !ok || len(base) != 64 {
		return false
	}
	for i := 0; i < len(base); i++ {
		c := base[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// Err 返回落盘不可用的原因（nil 表示正常）。
func (f *Finder) Err() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.err
}

// Remember 记录一次已发出的 body。同一内容只存一份。
func (f *Finder) Remember(body []byte) codec.Hash {
	h := codec.Sum(body)
	// 小于一个块的 body 永远不可能被选中（Pick 至少要一个 4KB 窗口）。
	// 旧实现留在内存里几乎免费；落盘后每条至少占一个 4KB 文件块，海量小
	// 请求（探针/OPTIONS）会把预算换成几万个文件。直接不记。
	if len(body) < blockSize {
		return h
	}
	f.mu.Lock()
	defer f.mu.Unlock()

	for _, c := range f.items {
		if c.hash == h {
			return h
		}
	}

	c := &candidate{hash: h, size: len(body), sketch: sketchFor(f.seed, body)}
	if f.dir != "" {
		name := hex.EncodeToString(h[:]) + ".bin"
		path := filepath.Join(f.dir, name)
		if err := writeAtomic(path, body); err != nil {
			f.err = err
			f.dir = "" // 后续一律走内存，避免每次请求都失败一次
			// 落盘不可用时保留副本：调用方的 body 缓冲区生命周期不由这里控制，
			// 旧实现也是复制一份（见改造前的 Remember）。
			c.body = append([]byte(nil), body...)
		} else {
			c.path = path
		}
	} else {
		c.body = append([]byte(nil), body...)
	}

	f.items = append([]*candidate{c}, f.items...)
	f.used += int64(len(body))

	// 字节预算淘汰：从尾部（最旧）丢
	for f.used > f.budget && len(f.items) > 1 {
		last := f.items[len(f.items)-1]
		f.items = f.items[:len(f.items)-1]
		f.used -= int64(last.size)
		removeFile(last.path)
	}
	return h
}

// Forget 丢掉某条基线。
//
// 用途（跨 server 场景，真实 e2e 抓出的缺陷）：服务端回 FrameDeltaMiss
// 说明**那台 server 的 store 里没有这份基线**。此时客户端若仍把它记在
// finder 里，下一次请求还会选中它、再吃一次 miss、再全量重发——形成
// 「每次都 miss」的稳定劣化。
//
// 基线是**按 server 隔离的服务端状态**（store 是进程内的纯 KV），而客户端
// 的 finder 是全局的。跨 server 线路共存时，这条不一致必然出现；丢掉它
// 让客户端下一轮重新找基线（大概率改选一个对端也有的）。
func (f *Finder) Forget(h codec.Hash) bool {
	if h.IsZero() {
		return false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for i, c := range f.items {
		if c.hash == h {
			f.used -= int64(c.size)
			f.items = append(f.items[:i], f.items[i+1:]...)
			removeFile(c.path)
			return true
		}
	}
	return false
}

// Pick 为 newBody 选基线：从新到旧，第一个块命中复用率 >= minReuseRatio 的。
// 返回零哈希表示「无合适基线，应发全量」。
//
// 为什么不用「从头的最长公共前缀」：实测 56 组配对里，prefix 对「是否值得
// 做 delta」的区分度是 **0%** —— 真实 agent 请求的第 43 字节起就是变化的
// （如 JSON 中段的数值字段），但第 64 字节之后有 90% 内容完全相同。
// 块命中率能跨过变化点，实测区分度 87.5%。
func (f *Finder) Pick(newBody []byte) (codec.Hash, []byte) {
	h, b, _ := f.PickWithReuse(newBody)
	return h, b
}

// PickWithReuse 与 Pick 相同，但额外返回**基线实际被复用的字节数**。
//
// 为什么需要这个数（对抗审查指出的缺陷）：
// blockReuseRatio 的分母是**基线长度**，扫到 reused >= len(base) 就提前退出。
// 于是「64 KB 旧基线 + 1.4 MB 新增内容」的 1.5 MB 请求复用率算出 100%（命中），
// 但真正被字典覆盖的只有 64 KB，剩下 1.4 MB 仍要按普通 zstd 压——实际 wire
// 约 200–400 KB，而不是「几百字节」。
//
// 择路需要一个正确的量级估计：`est ≈ 0.2 × (len(body) − reused)`。
// 没有 reused 这个数就只能猜，猜小了会把大请求塞进窄带线路。
func (f *Finder) PickWithReuse(newBody []byte) (codec.Hash, []byte, int) {
	if len(newBody) == 0 {
		return codec.Hash{}, nil, 0
	}

	f.mu.Lock()
	items := make([]*candidate, len(f.items))
	copy(items, f.items)
	seed := f.seed
	f.mu.Unlock()

	// 新请求的窗口哈希只算一次，供所有候选复用。
	// 这一步是整个 Pick 唯一的 O(len(newBody)) 分配（约 16 字节/1KB）。
	wins := windowHashes(seed, newBody)
	if len(wins) == 0 {
		return codec.Hash{}, nil, 0
	}

	for _, c := range items {
		if c.size < blockSize {
			continue // 与旧实现一致：不足一个块的基线永不参与
		}
		reused := scanReuse(wins, c.sketch, c.size)
		if float64(reused)/float64(c.size) < minReuseRatio {
			continue
		}
		body, ok := c.loadBody()
		if !ok {
			// 文件被并发淘汰/损坏：跳过它，继续看下一条更旧的候选。
			continue
		}
		return c.hash, body, reused
	}
	return codec.Hash{}, nil, 0
}

// scanReuse 估算新请求能复用基线多少字节。
//
// 与改造前的逐字节实现逐位对齐：命中前进 4K、未命中前进 1K，复用量达到
// 基线长度即提前结束（历史实现就在此处提前 break，语义必须保留——否则
// reused 会超过基线长度，择路估计随之偏大）。
func scanReuse(wins []uint64, sketch []uint64, baseSize int) int {
	if len(sketch) == 0 {
		return 0
	}
	reused := 0
	for k := 0; k < len(wins); {
		if _, ok := slices.BinarySearch(sketch, wins[k]); ok {
			reused += blockSize
			k += blockSize / chunkSize
		} else {
			k++
		}
		if reused >= baseSize {
			break
		}
	}
	return reused
}

// loadBody 取出候选的 body：落盘时读文件（页缓存命中即一次 memcpy）。
func (c *candidate) loadBody() ([]byte, bool) {
	if c.body != nil {
		return c.body, true
	}
	if c.path == "" {
		return nil, false
	}
	b, err := os.ReadFile(c.path)
	if err != nil {
		return nil, false
	}
	// 截断/被替换成别的内容：宁可不选，也不要拿错字典去编码
	// （dcz 会报 hash mismatch，dcz2 要等服务端回 delta-miss 才发现）。
	if len(b) != c.size {
		return nil, false
	}
	return b, true
}

// Len 当前候选数
func (f *Finder) Len() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.items)
}

// Bytes 当前历史占用字节（落盘后是磁盘占用）
func (f *Finder) Bytes() int64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.used
}

// Clear 清空历史
func (f *Finder) Clear() {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.items {
		removeFile(c.path)
	}
	f.items = nil
	f.used = 0
}

// Close 清空历史并删掉自己创建的落盘目录。
func (f *Finder) Close() {
	f.Clear()
	f.mu.Lock()
	dir, created := f.dir, f.created
	f.dir = ""
	f.mu.Unlock()
	// 只删自己创建的目录，且只在它为空时成功（os.Remove 不递归）。
	// 目录若原本就存在（别人建的），连同别人的内容一起删是越权。
	if created && dir != "" {
		_ = os.Remove(dir)
	}
}

// ---- 块指纹 ----

// chunkHashes 把 body 按 1KB 切块，逐块算 64 位哈希（一次线性扫描）。
func chunkHashes(seed maphash.Seed, b []byte) []uint64 {
	n := len(b) / chunkSize
	hs := make([]uint64, n)
	for i := 0; i < n; i++ {
		hs[i] = maphash.Bytes(seed, b[i*chunkSize:(i+1)*chunkSize])
	}
	return hs
}

// mix4 把 4 个相邻 1KB 块哈希折成一个 4KB 窗口指纹。
func mix4(a, b, c, d uint64) uint64 {
	return a ^ bits.RotateLeft64(b, 13) ^ bits.RotateLeft64(c, 29) ^ bits.RotateLeft64(d, 47)
}

// windowHashes 返回新请求在所有 1KB 边界上的 4KB 窗口指纹（顺序与偏移一致）。
func windowHashes(seed maphash.Seed, b []byte) []uint64 {
	hs := chunkHashes(seed, b)
	n := len(hs) - blockSize/chunkSize + 1
	if n <= 0 {
		return nil
	}
	out := make([]uint64, n)
	for k := 0; k < n; k++ {
		out[k] = mix4(hs[k], hs[k+1], hs[k+2], hs[k+3])
	}
	return out
}

// sketchFor 基线的块索引：只收 4KB 对齐块，升序排列供二分查找。
func sketchFor(seed maphash.Seed, b []byte) []uint64 {
	hs := chunkHashes(seed, b)
	out := make([]uint64, 0, len(hs)/4)
	for k := 0; k+4 <= len(hs); k += 4 {
		out = append(out, mix4(hs[k], hs[k+1], hs[k+2], hs[k+3]))
	}
	slices.Sort(out)
	return out
}

// writeAtomic 先写临时文件再 rename，避免崩溃留下半截 body 被后续当成基线。
func writeAtomic(path string, body []byte) error {
	tmp := strings.TrimSuffix(path, ".bin") + ".tmp"
	if err := os.WriteFile(tmp, body, 0o600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// removeFile 删掉候选的落盘 body。
//
// 只删文件、不改 candidate：Pick 会在锁外拷走候选表，并发淘汰时它可能
// 正在 loadBody。字段保持不可变，读到的 path 即使已被删除也只会 open 失败
// （Pick 跳过该候选），不会产生数据竞争。
func removeFile(path string) {
	if path != "" {
		_ = os.Remove(path)
	}
}

// ---- 参考实现（仅用于测试对照）----

// blockReuseRatio 是改造前算法的参考实现，realdata_test 用它做数据分析，
// finder_test 用它验证「指纹版 Pick 与逐字节版结果一致」。
func blockReuseRatio(base, newBody []byte) float64 {
	r, _ := blockReuse(newBody, base)
	return r
}

// blockReuse 返回（复用率, 复用字节数）。
//
// 复用率的分母是**基线长度**（「基线有多少被用上」），复用字节数的上限
// 因此是 len(base)——这正是 PickWithReuse 需要它的原因。
func blockReuse(newBody, base []byte) (float64, int) {
	if len(base) < blockSize || len(newBody) < blockSize {
		return 0, 0
	}
	idx := make(map[string]struct{}, len(base)/blockSize+1)
	for i := 0; i+blockSize <= len(base); i += blockSize {
		idx[string(base[i:i+blockSize])] = struct{}{}
	}

	const missStep = blockSize / 4 // 未命中时小步滑动，重新对齐到真实块边界
	reused := 0
	for j := 0; j+blockSize <= len(newBody); {
		if _, ok := idx[string(newBody[j:j+blockSize])]; ok {
			reused += blockSize
			j += blockSize // 命中后再尝试整块前进（连续命中很快）
		} else {
			j += missStep
		}
		if reused >= len(base) {
			break
		}
	}
	r := float64(reused) / float64(len(base))
	if r > 1 {
		r = 1
	}
	return r, reused
}

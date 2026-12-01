// Package blobfile — 内容寻址 blob 的落盘约定。
//
// 客户端基线（internal/basefind）与服务端字典（internal/store）共用同一套
// 规则。只有三条，但每条都对应过真实故障：
//
//  1. 文件名 = 64 位十六进制摘要 + ".bin"：同名即同内容，去重不需要额外索引；
//     也正因为如此，任何「按名字清理」都只会碰到自己的产物。
//  2. 先写 <摘要>.tmp 再 rename：崩溃不会留下半截文件被下一次当成有效字典。
//  3. 清理只认这个命名，绝不 RemoveAll：目录可能是多个实例共用的，也可能
//     混着用户自己的文件。
package blobfile

import (
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	// Ext 是 blob 文件后缀。
	Ext = ".bin"
	// TmpExt 是写入中的临时文件后缀。
	TmpExt = ".tmp"
	// DigestLen 是内容摘要的固定长度（BLAKE3 / SHA-256 都是 32 字节）。
	// 长度不符的文件名永远不会被 CleanOwn 识别，等于制造无法回收的泄漏，
	// 所以写入前必须拦住。
	DigestLen = 32
)

// Name 返回摘要对应的文件名。
func Name(digest []byte) string { return hex.EncodeToString(digest) + Ext }

// Path 返回摘要对应的完整路径。
func Path(dir string, digest []byte) string { return filepath.Join(dir, Name(digest)) }

// Write 原子写入：先写临时文件再 rename 到目标路径。
//
// 不 fsync：这些 blob 是**可重建的缓存**（服务端的字典、客户端的基线），
// 掉电后宁可下次 delta miss 重发，也不值得为每次请求付一次 fsync 的延迟。
//
// 临时文件名带 pid + 纳秒后缀：同一 hash 的并发写入各自有独立的 tmp，
// 不会互相截断（共用 <hash>.tmp 时，后写者会把先写者的文件截成半截，
// rename 出来的 .bin 长度不符，并发 Get 会误判「缓存损坏」）。
func Write(dir string, digest []byte, b []byte) error {
	if len(digest) != DigestLen {
		return fmt.Errorf("blobfile: digest must be %d bytes, got %d", DigestLen, len(digest))
	}
	hexs := hex.EncodeToString(digest)
	tmp := filepath.Join(dir, fmt.Sprintf("%s.%d.%d%s", hexs, os.Getpid(), time.Now().UnixNano(), TmpExt))
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, filepath.Join(dir, hexs+Ext)); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// Read 读取 blob 并校验长度。
//
// 长度不符（截断、被替换）必须由调用方当成「这份 blob 不可用」处理——
// 绝不把半截内容当字典/基线去解码。内容完整性由使用方的哈希校验负责
// （zstd 字典哈希 / codec.Hash），这里只做廉价的前置过滤。
func Read(dir string, digest []byte, wantSize int) ([]byte, error) {
	if len(digest) != DigestLen {
		return nil, fmt.Errorf("blobfile: digest must be %d bytes, got %d", DigestLen, len(digest))
	}
	return ReadFile(Path(dir, digest), wantSize)
}

// ReadFile 读一个已知路径的 blob 并校验长度。
func ReadFile(path string, wantSize int) ([]byte, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if len(b) != wantSize {
		return nil, fmt.Errorf("blobfile: %s: size %d != %d", filepath.Base(path), len(b), wantSize)
	}
	return b, nil
}

// IsOwnName 判断文件名是否由本包产生。
//
// 两种形态：<64 位小写 hex>.bin 与 <64 位小写 hex>[.<唯一后缀>].tmp。
// 后缀只允许出现在 .tmp 上（写入中的临时文件），.bin 必须是纯摘要。
func IsOwnName(name string) bool {
	if base, ok := strings.CutSuffix(name, Ext); ok {
		return isHex64(base)
	}
	base, ok := strings.CutSuffix(name, TmpExt)
	if !ok {
		return false
	}
	if i := strings.IndexByte(base, '.'); i >= 0 {
		base = base[:i]
	}
	return isHex64(base)
}

func isHex64(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// CleanTemp 只清理残留的 .tmp（写入中途崩溃的产物），保留 .bin。
//
// 与 CleanOwn 分开：blob 目录可能被当作持久缓存使用（服务端字典），
// 启动时要删的只是半截临时文件。
func CleanTemp(dir string) {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range ents {
		if e.IsDir() || !IsOwnName(e.Name()) {
			continue
		}
		if strings.HasSuffix(e.Name(), TmpExt) {
			_ = os.Remove(filepath.Join(dir, e.Name()))
		}
	}
}

// CleanOwn 删除目录里符合本包命名规则的文件（含残留的 .tmp）。
//
// 只删文件、不删目录、不递归：目录本身可能不属于调用方。
func CleanOwn(dir string) {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range ents {
		if e.IsDir() || !IsOwnName(e.Name()) {
			continue
		}
		_ = os.Remove(filepath.Join(dir, e.Name()))
	}
}

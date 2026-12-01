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
	"os"
	"path/filepath"
	"strings"
)

const (
	// Ext 是 blob 文件后缀。
	Ext = ".bin"
	// TmpExt 是写入中的临时文件后缀。
	TmpExt = ".tmp"
)

// Name 返回摘要对应的文件名。
func Name(digest []byte) string { return hex.EncodeToString(digest) + Ext }

// Path 返回摘要对应的完整路径。
func Path(dir string, digest []byte) string { return filepath.Join(dir, Name(digest)) }

// Write 原子写入：先写临时文件再 rename 到目标路径。
//
// 不 fsync：这些 blob 是**可重建的缓存**（服务端的字典、客户端的基线），
// 掉电后宁可下次 delta miss 重发，也不值得为每次请求付一次 fsync 的延迟。
func Write(dir string, digest []byte, b []byte) error {
	hex := hex.EncodeToString(digest)
	tmp := filepath.Join(dir, hex+TmpExt)
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, filepath.Join(dir, hex+Ext)); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// IsOwnName 判断文件名是否由本包产生：64 个小写十六进制字符 + .bin/.tmp。
func IsOwnName(name string) bool {
	base, ok := strings.CutSuffix(name, Ext)
	if !ok {
		base, ok = strings.CutSuffix(name, TmpExt)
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

package blobfile

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNameAndPath(t *testing.T) {
	d := make([]byte, 32)
	d[0] = 0xde
	d[31] = 0xad
	name := Name(d)
	if !strings.HasPrefix(name, "de"+strings.Repeat("0", 60)) || !strings.HasSuffix(name, ".bin") {
		t.Fatalf("命名不符合约定: %s", name)
	}
	if got, want := Path("/x", d), filepath.Join("/x", name); got != want {
		t.Fatalf("Path=%q want %q", got, want)
	}
}

func TestWriteAtomicNoTempLeft(t *testing.T) {
	dir := t.TempDir()
	d := make([]byte, 32) // 真实摘要固定 32 字节（64 个十六进制字符）
	body := []byte("hello")
	if err := Write(dir, d, body); err != nil {
		t.Fatal(err)
	}
	ents, _ := os.ReadDir(dir)
	if len(ents) != 1 || ents[0].Name() != Name(d) {
		t.Fatalf("应只剩一个 .bin，实际 %v", ents)
	}
	got, err := os.ReadFile(Path(dir, d))
	if err != nil || string(got) != "hello" {
		t.Fatalf("内容不对: %v %q", err, got)
	}
}

func TestCleanOwnKeepsForeign(t *testing.T) {
	dir := t.TempDir()
	own := Path(dir, make([]byte, 32))
	tmp := filepath.Join(dir, strings.Repeat("b", 64)+".tmp")
	foreign := filepath.Join(dir, "notes.txt")
	for _, p := range []string{own, tmp, foreign} {
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	CleanOwn(dir)
	for _, p := range []string{own, tmp} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("%s 应被清理", p)
		}
	}
	if _, err := os.Stat(foreign); err != nil {
		t.Fatalf("外部文件被删了: %v", err)
	}
}

func TestIsOwnName(t *testing.T) {
	cases := map[string]bool{
		strings.Repeat("0", 64) + ".bin": true,
		strings.Repeat("f", 64) + ".tmp": true,
		strings.Repeat("A", 64) + ".bin": false, // 大写不属于约定
		strings.Repeat("0", 63) + ".bin": false,
		"notes.txt":                      false,
		"":                               false,
	}
	for name, want := range cases {
		if got := IsOwnName(name); got != want {
			t.Errorf("IsOwnName(%q)=%v want %v", name, got, want)
		}
	}
}

package spool

// 幂等复用语义：失败与异常响应不得固化。
//
// 2026-12-01 owner 线上报告「有些请求一直重试」：上游偶发 500 / 空响应后，
// 同幂等键的重试被服务端从幂等区原样重放，客户端每次重试都拿到同一份失败。

import (
	"errors"
	"testing"
)

func seedFinished(t *testing.T, m *Manager, key [32]byte, status int, body []byte, ferr error, head bool) *Entry {
	t.Helper()
	e, existing, err := m.Acquire(key)
	if err != nil || existing {
		t.Fatalf("acquire: %v existing=%v", err, existing)
	}
	if head {
		e.SetHead(status, []byte("Content-Type: application/json\n"))
	}
	if len(body) > 0 {
		if err := e.Append(body); err != nil {
			t.Fatal(err)
		}
	}
	e.Finish(ferr)
	return e
}

func TestReusableMatrix(t *testing.T) {
	m, err := New(Options{Dir: t.TempDir(), TmpBudget: 1 << 20, IdemBudget: 8 << 20})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	cases := []struct {
		name   string
		status int
		body   []byte
		ferr   error
		head   bool
		want   bool
	}{
		{"200 有 body", 200, []byte(`{"ok":true}`), nil, true, true},
		{"200 空 body", 200, nil, nil, true, false},
		{"500", 500, []byte("boom"), nil, true, false},
		{"302", 302, []byte("moved"), nil, true, false},
		{"200 中途出错", 200, []byte(`{"partial":`), errors.New("upstream EOF"), true, false},
		{"无响应头", 0, nil, errors.New("upstream finished without headers"), false, false},
	}
	for i, c := range cases {
		var key [32]byte
		key[0] = byte(i + 1)
		e := seedFinished(t, m, key, c.status, c.body, c.ferr, c.head)
		if got := e.Reusable(); got != c.want {
			t.Errorf("%s: Reusable=%v want %v", c.name, got, c.want)
		}
	}
}

// TestUncacheableSurvivesRestart 重启后失败条目仍不可复用（sidecar 持久化了标记）。
func TestUncacheableSurvivesRestart(t *testing.T) {
	dir := t.TempDir()
	m, err := New(Options{Dir: dir, TmpBudget: 1 << 20, IdemBudget: 8 << 20})
	if err != nil {
		t.Fatal(err)
	}
	var key [32]byte
	key[0] = 0x7f
	seedFinished(t, m, key, 500, []byte("boom"), nil, true)

	var key2 [32]byte
	key2[0] = 0x7e
	seedFinished(t, m, key2, 200, []byte(`{"partial":`), errors.New("upstream EOF"), true)
	m.Close()

	m2, err := New(Options{Dir: dir, TmpBudget: 1 << 20, IdemBudget: 8 << 20})
	if err != nil {
		t.Fatal(err)
	}
	defer m2.Close()
	for _, k := range [][32]byte{key, key2} {
		e, existing, err := m2.Acquire(k)
		if err != nil || !existing {
			t.Fatalf("应从磁盘冷查到条目: err=%v existing=%v", err, existing)
		}
		if e.Reusable() {
			t.Fatalf("失败条目重启后仍被判为可复用（key=%x）", k[:1])
		}
	}
}

// TestNormalEntryStillReusableAfterRestart 正常条目重启后仍可复用。
func TestNormalEntryStillReusableAfterRestart(t *testing.T) {
	dir := t.TempDir()
	m, err := New(Options{Dir: dir, TmpBudget: 1 << 20, IdemBudget: 8 << 20})
	if err != nil {
		t.Fatal(err)
	}
	var key [32]byte
	key[0] = 0x11
	seedFinished(t, m, key, 200, []byte(`{"ok":true}`), nil, true)
	m.Close()

	m2, err := New(Options{Dir: dir, TmpBudget: 1 << 20, IdemBudget: 8 << 20})
	if err != nil {
		t.Fatal(err)
	}
	defer m2.Close()
	e, existing, err := m2.Acquire(key)
	if err != nil || !existing {
		t.Fatalf("应冷查到条目: %v %v", err, existing)
	}
	if !e.Reusable() {
		t.Fatal("正常 200 条目重启后应仍可复用")
	}
}

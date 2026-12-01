package main

// 幂等复用不得固化失败（2026-12-01 owner 报告「有些请求一直重试」）。
//
// 线上现象：上游偶发 500/空响应后，同一个请求体（同幂等键）的重试会被
// 服务端从幂等区原样重放——agent 每次重试都拿到同一份失败，表现为
// 「一直在重试、永远好不了」。
//
// 期望语义：
//   - 非 2xx、上游中途出错、成功但空 body → 条目不可复用；
//   - 同 key 的新请求发现旧条目不可复用时，丢弃它并重新请求上游。

import (
	"io"
	"net/http"
	"sync/atomic"
	"testing"

	"github.com/jixoai/reply9842/internal/meta"
)

func TestRetryAfterUpstreamErrorHitsUpstreamAgain(t *testing.T) {
	g := newTestRig(t)
	var calls int32
	g.setReply(func(w http.ResponseWriter, _ *http.Request) {
		if atomic.AddInt32(&calls, 1) == 1 {
			http.Error(w, "upstream boom", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	})

	body := patternedBody(32 << 10)
	if st, _, _ := g.post("/v1/messages", body, nil); st != 500 {
		t.Fatalf("首次应拿到上游 500，实际 %d", st)
	}
	st, _, got := g.post("/v1/messages", body, nil)
	if st != 200 {
		t.Fatalf("重试仍拿到缓存的上游错误：status=%d body=%q", st, got)
	}
	if n := atomic.LoadInt32(&calls); n != 2 {
		t.Fatalf("重试必须重新请求上游，上游实际被请求 %d 次", n)
	}
}

func TestEmptySuccessNotReplayed(t *testing.T) {
	g := newTestRig(t)
	var calls int32
	g.setReply(func(w http.ResponseWriter, _ *http.Request) {
		if atomic.AddInt32(&calls, 1) == 1 {
			w.WriteHeader(200) // 空 200：典型的上游异常
			return
		}
		_, _ = io.WriteString(w, `{"ok":true}`)
	})

	body := patternedBody(32 << 10)
	st1, _, got1 := g.post("/v1/messages", body, nil)
	if st1 != 200 || len(got1) != 0 {
		t.Fatalf("首次应为空 200，实际 %d len=%d", st1, len(got1))
	}
	st2, _, got2 := g.post("/v1/messages", body, nil)
	if st2 != 200 || string(got2) != `{"ok":true}` {
		t.Fatalf("空响应不应被复用：status=%d body=%q", st2, got2)
	}
	if n := atomic.LoadInt32(&calls); n != 2 {
		t.Fatalf("空响应后重试必须重新请求上游，实际 %d 次", n)
	}
}

// 正常完成的响应仍必须复用（不能把修复做成「一律不缓存」）。
func TestCompletedSuccessStillReused(t *testing.T) {
	g := newTestRig(t)
	var calls int32
	g.setReply(func(w http.ResponseWriter, _ *http.Request) {
		atomic.AddInt32(&calls, 1)
		_, _ = io.WriteString(w, `{"ok":true}`)
	})

	body := patternedBody(32 << 10)
	for i := 0; i < 3; i++ {
		if st, _, got := g.post("/v1/messages", body, nil); st != 200 || string(got) != `{"ok":true}` {
			t.Fatalf("第 %d 次: status=%d body=%q", i+1, st, got)
		}
	}
	if n := atomic.LoadInt32(&calls); n != 1 {
		t.Fatalf("相同请求应只打一次上游，实际 %d 次", n)
	}
}

// 旧客户端不带 IdemKey 时，服务端派生的键必须做到「同请求同键、异请求异键」。
// 修复前一律退化成全零键：所有旧客户端请求共享一条幂等记录，后到的请求
// 会直接拿到第一个请求的响应（串台）。
func TestDerivedIdemKeyIsolatesRequests(t *testing.T) {
	mk := func(path string, hdr http.Header, body string) [32]byte {
		h := &meta.RequestHead{Method: http.MethodPost, Path: path}
		return derivedIdemKey(h, meta.EncodeHeaders(hdr), []byte(body))
	}
	auth := func(v string) http.Header {
		if v == "" {
			return http.Header{}
		}
		return http.Header{"Authorization": []string{v}}
	}

	base := mk("/v1/messages", auth("Bearer a"), `{"q":1}`)
	if base == ([32]byte{}) {
		t.Fatal("派生键不能是全零")
	}
	again := mk("/v1/messages", auth("Bearer a"), `{"q":1}`)
	if base != again {
		t.Fatal("同请求必须得到同一个键（重试要去重）")
	}
	if other := mk("/v1/messages", auth("Bearer a"), `{"q":2}`); other == base {
		t.Fatal("不同请求体不能共享键（会互相重放响应）")
	}
	if other := mk("/v1/messages?beta=1", auth("Bearer a"), `{"q":1}`); other == base {
		t.Fatal("不同 query 不能共享键")
	}
	if other := mk("/v1/messages", auth("Bearer b"), `{"q":1}`); other == base {
		t.Fatal("不同调用方（Authorization）不能共享键")
	}
}

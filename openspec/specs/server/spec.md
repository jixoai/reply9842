# server Specification

## Purpose

隧道服务端 `reply9842-server`：接受 QUIC/TCP 连接、解帧解压、校验 `ResultHash`、
转发上游、把响应流式落盘并推回客户端。它是隧道的远端终点，也是唯一持有字典缓存与
幂等区的一方。

## Requirements

### Requirement: 启动参数集合与默认值

服务端 SHALL 支持且仅支持以下参数（默认值以代码为准，README / DEPLOY.md 必须与之一致）：
`-listen`(0.0.0.0:28443) `-upstream`(http://127.0.0.1:3425)
`-uphost`(magpie.aiweb.xin) `-cert`/`-key`(必填) `-cache-mb`(256)
`-spool-dir`(/var/lib/reply9842/spool) `-store-dir`(<spool-dir>/dicts)
`-tmp-mb`(512) `-idem-mb`(512) `-idem-max`(8000)
`-upstream-timeout`(10m) `-log` `-stats` `-health-addr`(空) `-health-probe`(false)
`-dcz2`(true) `-proxy-protocol`(false)。

缺 `-cert` / `-key` 必须启动即失败（`log.Fatalf`），不得降级为明文监听。

落地证据：`cmd/server/main.go:56`（`main` 里的 flag 定义）、
`cmd/server/main.go:105`（证书缺失时 Fatalf）、`cmd/server/main.go:108`（日志默认路径）。

#### Scenario: 缺证书直接拒绝启动

- **WHEN** 未提供 `-cert` 或 `-key`
- **THEN** 进程以非零码退出并打印「必须提供 -cert 与 -key」

#### Scenario: 服务端日志按日滚动

- **WHEN** 未指定 `-log`
- **THEN** 默认写 `~/.reply9842/server-<date>.jsonl`，统计写同目录
  `server-stats.json`

### Requirement: PROXY protocol v1 前置兼容

服务端 SHALL 提供 `-proxy-protocol`（默认 `false`）。开启后每条 TCP 连接先嗅探
首 6 字节：等于 `PROXY ` 时消费掉整行（≤107 字节、CRLF 结尾、字段数按协议族校验）
再进入 TLS 握手；不匹配则一字节不动。QUIC 侧不经过此逻辑。

动机：把隧道搬到站点共用的 443 必须由 nginx stream 按 ALPN 分流，而
`proxy_protocol` 是 nginx 的 **server 级**指令，隧道分支也会被加上这个头；
服务端不先剥掉，TLS 握手只会报 `first record does not look like a TLS handshake`。

握手 SHALL 显式执行后再读 `ConnectionState().NegotiatedProtocol`——懒握手时
该字段恒为空，服务端会把所有连接记成「未协商 ALPN」。

落地证据：`internal/transport/tunnel.go`（`proxyProtoConn`、`stripProxyV1`、
`handshakeTimeout`）、`cmd/server/main.go`（flag 与 `transport.Server.ProxyProtocol`）、
`internal/transport/proxyproto_test.go`。

#### Scenario: 直连客户端不受影响

- **WHEN** 开启 `-proxy-protocol`，客户端直接连 28443 且不发 PROXY 头
- **THEN** 握手与请求行为与关闭时完全一致（TLS ClientHello 首字节 0x16，不会误判）

#### Scenario: 前置 nginx 发头

- **WHEN** nginx stream 配置 `proxy_protocol on`，把连接转发到 28443
- **THEN** 服务端剥掉头部后握手成功，ALPN 协商结果与直连一致（v2 或 v1）

#### Scenario: 忘记开开关

- **WHEN** nginx 发了 PROXY 头但服务端没开 `-proxy-protocol`
- **THEN** 握手必然失败（客户端看到 `tcp tls: EOF`），而不是静默连到错误的上游

### Requirement: 字典缓存落盘，内存只留索引

基版本字典 SHALL 存放在 `-store-dir`（默认 `<spool-dir>/dicts`），内存里只保留
hash→文件 的 LRU 索引；`-cache-mb` 是**磁盘预算**而不是堆预算。字典文件是**持久缓存**：
重启时按文件名（= 内容哈希）与 stat 重建索引，不读 body；只清理本包命名的 `.tmp`
残留，绝不删除外部文件。落盘不可用（含「目录已存在但只读」）时退化为内存模式，
并在启动日志明确写出原因。

动机（2026-12-01 owner：服务端峰值内存 ≤200MB、理想 ~100MB）：改造前 256MB
字典全在堆上，叠加 GOGC 的 2 倍预留，进程常驻 480–770MB。字典是**可重建缓存**
——删掉只影响下一次 delta 命中，不丢数据，这是能拿磁盘换内存的前提。

验收基准（本机 relay-server + 假上游）：200 条 1.8MB 请求峰值 469MB→29MB；
并发 8 路 52MB；16MB 大 body × 2 路 202MB（合成极端值，生产最大 6.2MB、均值
1.48MB）。delta 命中率不变（198/200）。

落地证据：`internal/store/store.go`（线索外 I/O、损坏即 miss）、
`internal/blobfile/blobfile.go`（命名/原子写/清理契约）、
`internal/store/store_test.go`。

#### Scenario: 淘汰必须删文件

- **WHEN** 预算 1MB、连续写入 3 条 600KB
- **THEN** 索引只剩 1 条，目录里也只剩 1 个文件（否则磁盘会无限涨）

#### Scenario: 损坏的文件不能当字典

- **WHEN** 落盘文件被截断或替换
- **THEN** `Get` 返回 miss 并从索引摘掉，客户端重发全量；不得拿半截字典解出
  「能解码但内容错」的明文

#### Scenario: 落盘不可用

- **WHEN** `-store-dir` 无法创建，或目录已存在但只读/无权限
- **THEN** 启动时用真实写探针发现，`Err()` 返回原因，启动日志标注「已退化为内存模式」，
  Put 走内存（缓存仍可用）；运行期写失败同样降级并触发一次错误回调

#### Scenario: 服务重启不丢客户端基线

- **WHEN** relay-server 重启
- **THEN** 已落盘的字典按文件名重建索引，客户端的既有基线继续命中，
  不出现「重启一次、所有会话各吃一次 delta-miss」的带宽尖峰

### Requirement: 上游必须是同机回环地址

上游 base URL SHALL 指向 `127.0.0.1` 或同机内网地址。若填公网域名，流量会绕一整圈公网
（实测某云主机公网 IP 不在网卡上，`172.17.61.35` 才是真实内网地址）。

落地证据：`README.md` 快速开始章节的加粗警告、
`cmd/server/main.go:59`（flag 说明「同机回环最优」）。

#### Scenario: 误填公网域名

- **WHEN** `-upstream` 填了公网域名
- **THEN** 功能仍可用但延迟显著上升（文档已警告；这是使用约束不是代码强制）

### Requirement: 上游请求改写与 hop-by-hop 头剥离

转发上游时 SHALL：用 `-uphost` 覆盖 `Host` 头（同时设 `req.Host`）、删除
`Accept-Encoding`（避免上游压缩后再由本层压缩）、丢弃 hop-by-hop 头
（connection / keep-alive / proxy-authenticate / proxy-authorization / te / trailer /
transfer-encoding / upgrade / content-length / host）。

落地证据：`cmd/server/main.go:557`（`startPump` 里的头处理）、
`cmd/server/main.go:752`（`isHopByHop`）、`cmd/server/main.go:569`（遍历
`meta.DecodeHeaders` 并跳过 hop-by-hop）。

#### Scenario: 上游不返回 gzip

- **WHEN** 客户端原始请求带 `Accept-Encoding: gzip`
- **THEN** 转发上游时该头被删除，上游返回明文，下行压缩由本层统一负责

#### Scenario: Host 被改写

- **WHEN** `-uphost magpie.aiweb.xin` 且客户端请求的 Host 是 127.0.0.1:18899
- **THEN** 上游收到 `Host: magpie.aiweb.xin`，网关正常路由

### Requirement: 健康检查端点与 fail-fast 端口占用

启用 `-health-addr` 时 SHALL 提供 `GET /healthz` 返回 `ok`（text/plain）。端口占用必须
**同步先 Listen 再起 goroutine**，冲突即 fatal——原实现「打日志继续跑」会让探活打到别人
端口并返回 200，编排层看到假绿。

`-health-probe` 为探针模式：GET 自己的 `/healthz`，成功 exit 0、失败 exit 1。
这是给 scratch 镜像的 HEALTHCHECK 用的（容器内无 shell、无 curl）。

落地证据：`cmd/server/main.go:167`（`healthAddr` 的 mux 与 `net.Listen` fail-fast 注释）、
`cmd/server/main.go:68`（`-health-probe` flag 与说明）、
`Dockerfile.server`（`HEALTHCHECK CMD ["/reply9842-server", "--health-probe", ...]`）。

#### Scenario: 端口被占时不装绿

- **WHEN** `-health-addr` 指定的端口已被别的进程占用
- **THEN** 进程 fatal 退出，不启动一个没有健康端点的服务

#### Scenario: scratch 容器能自探活

- **WHEN** 容器内执行 `/reply9842-server --health-probe -health-addr 127.0.0.1:8080`
- **THEN** 健康时 exit 0、不健康时 exit 1，无需 curl

### Requirement: 上游超时独立于客户端断开

上游请求超时 SHALL 由 `-upstream-timeout` 控制（默认 10m）且**不随客户端断开取消**，
派生自 `context.WithoutCancel`。这是断线续传能成立的前提。

落地证据：`cmd/server/main.go:558`（`WithTimeout(WithoutCancel(...), upstreamTimout)`）、
`cmd/server/main.go:131`（启动日志明确打印「不随客户端断开取消」）。

#### Scenario: 客户端走开后上游仍受控

- **WHEN** 客户端断开且上游迟迟不返回
- **THEN** 满 10 分钟后上游请求被取消，条目以错误结束并被驱逐（不占用预算）

### Requirement: 解码校验与 DeltaMiss 分支

服务端 SHALL 在转发前完成：解帧 → 按 `reqHead.BaseHash` 从 store 取字典 → 解 dcz/zstd →
校验 `ResultHash`。任何一步失败都必须返回错误帧（`FrameError`）而不是把可疑数据转发上游。

落地证据：`cmd/server/main.go:640`（`handleResume`）、
`cmd/server/main.go:228`（`serveOne` 的主解码流程）、
`cmd/server/main.go:296` 附近（`ResultHash` 校验与 422 记录）、
`cmd/server/main.go:733`（`s.store.Get(declared)`）。

#### Scenario: 哈希不匹配不转发上游

- **WHEN** 解码得到的 body 与 `ResultHash` 不符
- **THEN** 返回错误帧、记为 422、不上游、不写缓存

### Requirement: 服务端统计与逐请求日志

服务端 SHALL 与服务端采集器共用同一套 `stats` 结构：逐请求 JSONL（append）+
汇总快照（覆盖写），字段含 `transport`（quic/tcp）、`up_raw`/`up_wire`、
`down_raw`/`down_wire`、`enc`、`status`。

落地证据：`cmd/server/main.go:116`（`stats.New(c.logPath, c.statsPath)`）、
`internal/stats/stats.go:46`（`Record` 字段定义）、
`internal/stats/stats.go:171`（`Open`：先流式重建聚合再打开追加）。

#### Scenario: 服务端重启后统计不清零

- **WHEN** 服务端进程重启
- **THEN** `Open` 先从当日 JSONL 流式重建聚合，再继续追加，历史不被清零

### Requirement: 上游失败必须给下游真实的 5xx

服务端在**响应头尚未产生**时判定失败（上游不可达、上游 120 秒未给头），SHALL 向
客户端发送一个完整响应：`FrameResponse` 头（状态 502/504，identity 编码）+ JSON
错误体 + `FrameDone`，而不是只发 `FrameError`。

理由：`FrameError` 是帧级信号，客户端 HTTP handler 此时一个字节都没写，`net/http`
会在 Handler 返回时自动补 `200` + 空 body。调用方看到的是「空返回」，真实原因
（例如上游端口配错）完全丢失。

错误体形状固定为 `{"error":{"type":"upstream_error","message":"<原因>"}}`，
`Content-Type: application/json; charset=utf-8`。

#### Scenario: 上游端口配错

- **WHEN** 上游 base URL 指向一个没人监听的端口
- **THEN** 下游收到 `502` 与含 `connection refused` 的 JSON 错误体，而不是 200 空 body

#### Scenario: 上游两分钟不给响应头

- **WHEN** 上游既没有返回头也没有结束，超过 120 秒
- **THEN** 下游收到 `504` 与说明超时的 JSON 错误体

### Requirement: 上游支持候选列表与拨号期故障转移

`-upstream` SHALL 接受逗号分隔的多个 base URL。请求 URL 按首选候选拼接；建立连接时
按顺序尝试各候选，第一个连通的生效。故障转移只发生在拨号阶段——请求字节一旦发出，
不得重试（POST 不可重放）。

配置非法（缺 scheme/host、空列表）必须启动即失败，不得留到第一个请求才在运行期
变成「上游失败」。

默认值 SHALL 为 `http://127.0.0.1:3425,http://127.0.0.1:3426`（magpie 蓝绿网关双槽）。

#### Scenario: 首选槽 down

- **WHEN** 候选为 `127.0.0.1:3425`（没人监听）与 `127.0.0.1:3426`（活跃）
- **THEN** 请求落到 3426，下游拿到正常响应，而不是 502

#### Scenario: 配置写错

- **WHEN** `-upstream` 只写了 `127.0.0.1:3425`（无 scheme）
- **THEN** 进程启动即报错退出

### Requirement: 启动恢复不得全量扫盘

`spool.New` SHALL 在启动阶段对 idem 区**不做**任何逐条目工作：不 `ReadDir`、不
`Stat`、不 `OpenFile`、不读 `.meta`。启动成本必须与幂等条目数量无关（O(1)），
只允许 `MkdirAll` 与清空 tmp/ 活跃区。

冷条目按 key 惰性水合：`Acquire(key)` 未命中内存表时，按可推导的
`idem/<key[:16]>.dat` + 同名 `.meta` 直接读取（≤ 2 次文件打开）；命中则水合成
`Entry`（`state=Complete`、`inIdem=true`）；未命中则维持「新建 tmp 条目、由调用方
回 409 delta-miss」的既有语义。

索引与预算是后台工作：监听就绪之后由后台协程分批补水（填充热表、删除无 sidecar
的孤儿、按 mtime 收敛字节预算），可被 `Close` 取消。允许预算在补水完成前处于
软超状态。

任何加速索引（如 `idem/index.ndjson`）都只允许作为 hint，且必须可缺省：
末尾半行忽略、与目录列表及文件实际大小对账，不符即丢弃该条并退回冷查。
索引错误只允许造成 409（多一次重传），不得产出错误字节。

#### Scenario: 大幂等区重启

- **WHEN** idem 区有 2.2GB / 28k 条目，进程重启
- **THEN** 监听端口在 1 秒内可用，且启动阶段未打开任何 `.dat`

#### Scenario: 重启后按 key 续传

- **WHEN** 客户端带着重启前的 key 发起续传
- **THEN** 冷查在 ≤ 2 次文件打开内水合该条目，返回与重启前一致的偏移与响应头

#### Scenario: 重启后按 event id 续传

- **WHEN** 客户端带着重启前的 event id 发起续传
- **THEN** 服务端惰性重建索引并返回与重启前一致的偏移

#### Scenario: 冷查未命中

- **WHEN** 客户端用重启后已不存在（被淘汰）的 key 发起续传
- **THEN** 服务端回 409 delta-miss，客户端重发完整请求

#### Scenario: 加速索引缺失或损坏

- **WHEN** 索引文件不存在、末尾是半行，或记录的 wire 与文件实际大小不符
- **THEN** 退回冷查/全量扫描路径，不影响启动可用性与续传正确性

### Requirement: 转发必须保真到字节

服务端转发上游请求时 SHALL 保留：同名头的**全部值**（每值一行，不得只留首值）、
请求行里的 query string（含百分号编码原样）、以及上游响应的真实状态码。

#### Scenario: 多值头

- **WHEN** 请求携带两个同名头（如两行 `X-Magpie-Kept-Body`）
- **THEN** 上游收到两个值；响应方向同理，下游收到两个值

#### Scenario: 请求带 query

- **WHEN** 下游请求 `/v1/messages?beta=true&alt=sse&x=%2Fslash`
- **THEN** 上游收到的 RequestURI 与之一致；且不同 query 的同一路径不共享幂等键

#### Scenario: 上游 4xx 如实记录

- **WHEN** 上游返回 400
- **THEN** 服务端逐请求日志（server-<date>.jsonl）的 `status` 为 400，不得记成 200

## 并发不变量（两次线上事故后固化）

> 背景：2026-12-02 与 2026-12-03 两次线上请求完全卡死，goroutine dump 都显示
> 100+ goroutine 阻塞在 `Manager.mu` 上，持有者在文件系统调用里（`unlinkat`、
> `zstd.Decoder.Close`）。修复见 `5f07220`、`69de942`。以下不变量是这两次事故
> 的直接产物，任何改动 spool/字典缓存的 PR 都必须逐条对照。

### Requirement: 全局锁内不得做文件系统 IO

`Manager.mu` 的临界区只允许内存操作：查表、改计数、移动指针、入队。禁止在持锁
期间调用 `unlink`/`rename`/`fsync`/`close`/`ReadDir`/`Stat`/`OpenFile`，也禁止
持锁等待任何可能长时间不返回的外部解码器关闭。

- **WHEN** 淘汰一个 2.2GB 区域的条目
- **THEN** 锁内只做「内存标记 + 入 reap 队列」，`unlink` 在锁外的 `reapLoop` 完成
- **WHEN** 关闭一个仍被 active 游标引用的压缩条目
- **THEN** 锁内不得调用 `zstd.Decoder.Close`；须先标记 `closed` 并广播等待者退出，
  由后台 goroutine 关闭（`closeCursorTimeout = 5s` 兜底）

#### Scenario: 回归测试

- **WHEN** 跑 `go test ./internal/spool/ -run 'LockPressure|CursorClose' -count=1`
- **THEN** `TestConcurrentAcquireFinishUnderCachePressure`、
  `TestEvictDoesNotHangOnActiveCompressedCursor`、`TestEvictDoesNotBlockOnSlowCursor`
  全部在 5s 内通过

### Requirement: 请求路径上不得 O(n)

请求路径（`Acquire`/`wireSource.Read`/`Commit`）只允许 O(1) 计数读取与单条目
操作。区域字节总量 SHALL 由原子计数维护，禁止逐条目累加或逐条目加锁。

- **WHEN** 16k 条目、10 并发持续请求
- **THEN** 每次请求不触碰超过常数个条目；`regionBytes` 为 `atomic.Int64` 读

### Requirement: 启动不得阻塞监听

`spool.New` 只做 `MkdirAll` 与 tmp 区清理，随后异步补水/裁剪；`New` 的耗时与
幂等条目数量无关。就绪后允许预算暂时软超。

- **WHEN** 28k 条目 / 2.2GB 幂等区重启
- **THEN** `New` 返回 < 1s，端口立即可用（`TestNewReturnsFastWithManyIdemFiles`）

### Requirement: 淘汰后不得复活

异步删除窗口内，已被移出索引的 key 不得因磁盘上文件尚在而被冷查重新水合。

- **WHEN** 条目已淘汰、`unlink` 尚未完成，客户端带旧 key 续传
- **THEN** 冷查拒绝（tombstone 命中），回 409 delta-miss，不得返回不完整字节
  （`TestEmptySuccessNotReplayed`）

## 已知边界

- 服务端**不做调用方鉴权**：没有 API key 白名单、没有租户概念，靠网络边界（只暴露
  TLS 端口 + 上游同机）隔离。见 changes/`add-server-auth-and-tenant-isolation`。
- 字典缓存与幂等区都是**进程内/单机**：没有多实例共享，也无法水平扩展（README 第
  3 条设计决策里「服务端完全无状态，可水平扩展」的说法与实现不符，见 changes/
  `fix-stateless-claim-vs-implementation`）。
- `internal/store` 有 `Stats()`（hits/misses/evictions）但**未接到任何观测出口**，见
  changes/`expose-store-cache-metrics`。

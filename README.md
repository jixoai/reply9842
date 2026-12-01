# reply9842

**基于内容寻址基版本的增量压缩隧道，把 AI Agent 的上行带宽砍掉 99.8%。**

Agent 每请求要重传 1.3–2.2 MB 的完整上下文，日请求 2 万+，日上行 20–44 GB。
本项目把同一份请求压到**几百字节**——因为相邻请求里 90% 以上的字节，上一轮已经传过了。

```
279.8 MB  ──▶  659 KB     （215 条真实请求，压缩比 0.225%）
单条中位数：1.4 MB  ──▶  1,052 B
```

> 数据来自生产环境连续观测，含推理型模型的完整上下文。见[实测](#实测)。
>
> 它对协议本身不做任何假设：只是一个 HTTP 正向转发，任何「请求体大且相邻请求高度相似」
> 的流量都适用。不绑定任何服务商，也不需要客户端侧改协议。

---

## 它解决什么问题

自建 Agent 跑 LLM 请求时，每一次调用都要把完整上下文重新上传：system prompt + tools schema + 全部多轮历史。
上下文越长，重复传的字节越多。实测某生产 Agent 的负载：

| 指标 | 实测值 |
|---|---|
| 日请求量 | 22,000+ |
| 单请求上行 | 1.3–2.2 MB |
| 日上行 | 20–44 GB |
| 日下行 | 3 GB（上行/下行 ≈ 14.8:1）|
| 相邻请求体积比 p50 | **1.003**（几乎完全相同）|

**关键洞察**：相邻请求的体积极少变化，说明绝大部分内容是重复传输。

而 gzip 只能压到 **32%**（实测 gzip -9：1.32 MB → 471 KB）——因为 gzip 是**无状态**的，
每个请求都从零开始找重复，永远看不到「上一轮刚传过的 1.3 MB」。

## 方案：内容寻址的整文档 delta

```
relay-client (本地)                    relay-server (远端)
──────────────────                     ──────────────────
Agent → :18899
  │
  ├─ 1. 选基线：在历史请求里找「块哈希命中率」最高的
  ├─ 2. zstd delta：把基线当字典压缩新请求
  ├─ 3. 40 字节 dcz 头（magic + BLAKE3 哈希）+ zstd 流
  └─ QUIC/TCP 隧道发出
                                        │
                                        ├─ 按哈希从 store 取字典
                                        ├─ 解 delta + 校验 ResultHash
                                        ├─ 转发到上游（同机回环）
                                        └─ 存本次 body 供后续当基线
```

Agent 完全无感：只是把 `base_url` 指向 `http://127.0.0.1:18899`。
隧道两端都是有状态的压缩器——**上一轮的请求体就是这一轮的字典**。

**两种线格式（同一 magic，靠协商区分）**。上行 delta 的两种头都是 40 字节、magic
完全相同，因此**不能靠嗅探分辨**，只能由连接协商显式声明：

| 连接（ALPN） | 上行编码 | 40 字节头里的哈希 | zstd 字典 ID |
|---|---|---|---|
| `reply9842/2`（新） | `dcz2`（RFC 9842 §5） | **SHA-256(字典)** | 不写（ID 0） |
| `reply9842/1`（旧） | `dcz`（私有变体） | BLAKE3(基线) | 私有 `RF98` |

版本在 TLS/QUIC 的 ALPN 握手里定：新客户端同时 offer `[reply9842/2, reply9842/1]`，
新服务端选 `/2`、老服务端只会选中 `/1`（**自动降级，不报错**）；老客户端只 offer `/1`，
新服务端照常接受（老客户端行为一字不变）。服务端 `-dcz2=false` 可一键回到只收 `/1` 的
旧行为。两种格式的内部寻址始终是 BLAKE3（store 的 key 不变，缓存不冷启动），SHA-256
只出现在 dcz2 的线格式头里。

## 实测效果

### 14 条连续真实请求（生产日志）

| 时间 | 请求体 | 线宽 | 压缩比 | 编码 |
|---|---:|---:|---:|---|
| 10:51:02 | 111 | 111 | 100.000% | identity |
| 10:53:29 | 1,316,641 | 250 | 0.019% | resend-full † |
| 10:53:35 | 2,022,098 | 343 | 0.017% | resend-full † |
| 10:54:10 | 1,319,782 | 960 | 0.073% | dcz(L19) |
| 10:54:11 | 2,027,965 | 1,777 | 0.088% | dcz(L19) |
| 10:54:32 | 2,035,095 | 2,521 | 0.124% | dcz(L19) |
| 10:54:36 | 1,330,887 | 3,024 | 0.227% | dcz(L19) |
| 10:54:44 | 2,036,158 | 655 | 0.032% | dcz(L19) |
| 10:55:03 | 1,337,093 | 1,724 | 0.129% | dcz(L19) |
| 10:55:13 | 2,041,295 | 1,874 | 0.092% | dcz(L19) |
| 10:55:13 | 1,345,230 | 2,190 | 0.163% | dcz(L19) |
| 10:55:28 | 2,053,162 | 3,414 | 0.166% | dcz(L19) |
| 10:55:30 | 1,346,946 | 461 | 0.034% | dcz(L19) |
| 10:55:46 | 2,060,805 | 1,607 | 0.078% | dcz(L19) |
| **合计** | **22,273,268** | **20,911** | **0.094%** | 省 **99.9%** |

† 这 2 条首次 delta 未命中（服务端此时还没有可用的基线），触发了全量重发。
上表 `线宽` 列只计首次尝试，**不含**该次重发的约 762 KB。这是冷启动的真实代价。

### 生产环境全量观测（同一日志，215 条 dcz 命中）

**293,343,255 字节 → 659,452 字节 = 0.225%**（省 99.78%）。

单条线宽分布：p50 **1,052 字节**、p90 4,860 字节、最大 91,469 字节。

其中 11:04–11:06 连续 14 条（基线完全就位、无冷启动）：
**24,798,163 字节 → 10,241 字节 = 0.041%**。

> 同一份日志里更早的 199 条（旧基线算法，公共前缀判定）压缩比是 1.738%。
> 换成块哈希判定后降到 0.225%，改善 7.7 倍。两组都保留在日志里，可复算。

### 与无状态压缩对比（同一批真实请求体，本机实测）

| 方案 | 14 条累计线宽 | 占原体积 | 相对本项目 |
|---|---:|---:|---:|
| 原始请求体 | 22,273,268 | 100% | — |
| gzip -9 | 7,049,305 | 31.65% | 慢 337× |
| zstd -19（无字典） | 5,045,979 | 22.65% | 慢 241× |
| **dcz delta** | **20,911** | **0.094%** | — |

单条 1.35 MB 请求上差距更明显：gzip -9 = 471,780 B，dcz = 461 B，**相差 1023 倍**。

### 全量样本（含冷启动）

生产日志里 332 条成功走 delta 的请求，合计 **346,857,922 B → 3,042,281 B = 0.88%**（省 99.1%）。
逐条中位数 0.25%，p90 为 3.7%——冷启动与基线淘汰会拉低平均值，这是有状态压缩的固有特性。

## 快速开始

### 1. 服务端（部署在能直连上游的那台机器）

```bash
go build -o reply9842-server ./cmd/server

./reply9842-server \
  -listen 0.0.0.0:28443 \
  -upstream http://127.0.0.1:3425 \
  -uphost magpie.aiweb.xin \
  -cert /path/to/fullchain.pem \
  -key  /path/to/privkey.pem
```

**`-upstream` 必须是 `127.0.0.1`（或同机内网地址）。** 若填公网域名，流量会绕一整圈公网
（实测：某云主机公网 IP 不在网卡上，`172.17.61.35` 才是真实内网地址）。
QUIC 与 TCP/TLS 共用同一个端口。

### 2. 客户端（和 Agent 同机）

```bash
go build -o relay-cli ./cmd/cli

./relay-cli \
  -listen    127.0.0.1:18899 \
  -server    magpie.aiweb.xin:28443 \
  -transport auto
```

> **用域名连就不必填 `-server-name`**：SNI 就是那个域名本身。只有目标是 **IP**
> 时才需要额外给 `-server-name`（证书上的域名）。

然后把 Agent 的 `base_url` 指向 `http://127.0.0.1:18899`。其余不变。

> **用 IP 直连时必须给 `-server-name`。** 服务端证书的 SAN 只有 DNS 没有 IP，
> 留空会按 `-server` 的 host（那个 IP）推导 SNI，必然 `x509: cannot validate
> certificate ... doesn't contain any IP SANs`。用域名连则不需要显式指定。

#### 连不上？先怀疑本机代理

如果本机开着代理的 **TUN / 增强模式**（Clash 系常见），它用
`0.0.0.0/1` + `128.0.0.0/1` 两条路由把整个 IPv4 空间导进 utun，隧道流量也被吞进去；
代理对 `28443` 这类非标端口没有正确规则，TLS 握手会被中途切断，表现为
`tcp tls: EOF` 或 `quic ... no application protocol`——看起来像服务端崩了。

三条解法，任选其一：

1. 在代理里把服务器 IP 加进**直连规则**（推荐）
2. 加 `-local-addr <本机网卡 IP>` 绑定出站源地址，让内核直接走物理网卡：

```bash
ipconfig getifaddr en0          # macOS 取网卡 IP
./relay-cli -local-addr 192.168.1.106 ...
```

3. 如果代理**只放行 443**（机场节点常见），让隧道也走 443 —— 见下节
   「让隧道走 443」。

#### 让隧道走 443（机场只放行 443 时）

很多机场节点**只放行 443**：`CONNECT host:28443` 会被直接掐断（实测 28443 /
8443 / 2053 全在 CONNECT 阶段 `SSL_ERROR_SYSCALL`，而 443 正常）。这时把隧道
挂到站点共用的 443 上，用 **ALPN** 和普通 HTTPS 分流——不需要新域名，也不需要
新证书：

```nginx
stream {
    map $ssl_preread_alpn_protocols $backend {
        ~*reply9842  127.0.0.1:28443;   # 隧道：relay-server 自己终结 TLS
        default      127.0.0.1:18443;   # 其他：本机 http 站点（ssl + proxy_protocol）
    }
    server {
        listen 443;
        ssl_preread on;
        proxy_protocol on;
        proxy_pass $backend;
        proxy_timeout 1h;               # 隧道是长连接
    }
}
```

配套改动：

- 原 `listen 443 ssl;` 的站点全部改成
  `listen 127.0.0.1:18443 ssl proxy_protocol;`，并在该 server 里加
  `set_real_ip_from 127.0.0.1; real_ip_header proxy_protocol;`
- relay-server 必须加 `-proxy-protocol`：`proxy_protocol` 是 nginx 的 server 级
  指令，隧道分支也会被加上这个头，服务端要先剥掉才能握手。直连 28443 的客户端
  不发这个头，行为完全不变。

为什么按 ALPN 而不是 SNI：隧道与站点复用同一张 `magpie.aiweb.xin` 证书，按 SNI
分反而要额外签一张证书；而客户端的 ALPN 列表（`reply9842/2`、`reply9842/1`）
本来就是协议声明，`$ssl_preread_alpn_protocols` 是零 RTT 的判据。

为什么 http 站点必须迁到回环：同一个 nginx 实例里 stream 和 http 不能同时
`listen 443`。迁走后真实客户端 IP 只能靠 PROXY 头传递——magpie 的字典作用域按
IP 划分，丢了源 IP 会让所有用户共用一个作用域。

客户端只需把该线路的 `server` 写成 `magpie.aiweb.xin:443`，`transport` 用 `tcp`
（QUIC 跑在 UDP 上，HTTP CONNECT / SOCKS5 都没有标准承载方式）。


### 客户端参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `-listen` | `127.0.0.1:18899` | 本地 HTTP 入口 |
| `-server` | `magpie.aiweb.xin:28443` | 目标机器 host:port（域名或 IP 都行）|
| `-server-name` | 空 | 仅当目标填的是 **IP** 时才需要：证书上的域名（SAN 一般只有 DNS）|
| `-local-addr` | 空 | 绑定出站源地址，绕过代理 TUN 劫持 |
| `-transport` | `auto` | `auto` / `quic` / `tcp` |
| `-route` | 空 | **新增一条线路**（可重复，顺序即优先级）：`名称:类型:server[:代理或源地址[:证书域名]]`，类型 `direct`/`proxy`/`relay` |
| `-routes-file` | 空 | 从 JSON 读线路列表（与 `settings.json` 的 `routes` 段同构）；与 `-route` 取并集 |
| `-insecure` | `false` | 跳过证书校验（自签观察期）|
| `-min-delta` | `16384` | 小于此值的请求体不做 delta |
| `-history-mb` | `64` | 基线历史总字节预算（MB，约 35 条 1.8MB 请求）。body 落盘到日志同目录的 `baselines/`，内存只留约 0.2% 体积的块指纹 |
| `-max-resume` | `3` | 断线后最大续传重试次数（`0` = 不续传）|
| `-capture-dir` | 空 | 采样目录：把请求体原样落盘供离线分析 |
| `-capture-n` | `30` | 最多采样多少条 |
| `-log` / `-stats` | `~/.reply9842/` | 日志与统计路径 |

> **内存画像**（2026-12-01 实测，1.8 MB × 60 条连续请求）：基线历史常驻磁盘
> `baselines/`（默认 64 MB 预算），堆上只留块指纹（约体积的 0.2%）；增量编码的
> 峰值堆约 24 MB。客户端进程 RSS 峰值约 98 MB（改造前 357 MB）。代价是每请求
> 一次 body 落盘、选中基线时一次读盘（页缓存命中即 memcpy）。

### 服务端参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `-listen` | `0.0.0.0:28443` | 隧道监听（QUIC + TCP 同端口）|
| `-proxy-protocol` | `false` | 剥掉连接开头的 PROXY protocol v1 头。前置 nginx stream（`proxy_protocol on`）时必须打开；直连客户端不受影响（见「让隧道走 443」）|
| `-upstream` | `http://127.0.0.1:3425,http://127.0.0.1:3426` | 上游 base URL；逗号分隔多个候选，按序拨号、第一个连通的生效（适配蓝绿双槽轮转）|
| `-uphost` | `magpie.aiweb.xin` | 转发时覆盖的 Host 头（等价于 `-header 'Host: …'`）|
| `-header` | 空 | 转发到上游时附加/覆盖的请求头，可重复：`-header 'Host: x' -header 'X-Foo: bar'` |
| `-cert` / `-key` | 必填 | TLS 证书 |
| `-cache-mb` | `256` | 基版本缓存上限（MB，**字典落盘**，内存只留索引）。删掉只会让下一次 delta miss，不会丢数据 |
| `-store-dir` | `<spool-dir>/dicts` | 字典落盘目录。**持久缓存**：重启时用文件名重建索引（只清 `.tmp` 残留），客户端基线不会因重启失效 |
| `-spool-dir` | `/var/lib/reply9842/spool` | 流式响应 spool 根目录 |
| `-tmp-mb` | `512` | 活跃区字节预算 |
| `-idem-mb` | `512` | 幂等区字节预算 |
| `-idem-max` | `8000` | 幂等区条目数上限（0=不限）。每条索引约 1KB，直接决定常驻内存；超出上限的旧条目启动时删除 |
| `-spool-hydrate` | `true` | 监听就绪后后台补水幂等区（填充热表/清孤儿/预算收敛）；启动可用性不依赖它 |
| `-spool-hydrate-batch` | `200` | 后台补水每批条数（批间让路 10ms，避免抢请求磁盘 IO） |
| `-upstream-timeout` | `10m` | 上游请求超时（不随客户端断开取消）|
| `-health-addr` | 空 | 健康检查监听（如 `127.0.0.1:8080`）；留空不启用 |
| `-health-probe` | `false` | 探针模式：GET 自己的 `/healthz`，成功 exit 0。给 scratch 镜像的 HEALTHCHECK 用（容器内无 curl）|

## 图形界面

CLI 与 GUI 是同一套逻辑的两条外壳：托盘常驻、关窗不退出、单实例。
面板把压缩率与上下行流量画成两张图，底栏一行给出实时速率、握手延迟与累计节省；
设置页管连接参数、开机自启与自动更新。

<p>
  <img src="site/img/panel.png" width="380" alt="面板：压缩率与流量/延迟双图，底栏实时速率" />
  <img src="site/img/settings.png" width="380" alt="设置：连接参数与自动更新开关" />
</p>

截图不是画上去的：`cmd/gui/site_shots_test.go` 读真实的 `client-<date>.jsonl`，
用 `stats.Open` 把最近两小时的日志流式重放成时间桶，再离屏渲染成 PNG。

```bash
SITE_SHOTS_DIR=/tmp/site go test ./cmd/gui -run TestSiteShots -v
```

### 多线路：直连 / 代理 / 中继，按「预计完成时间」择路

一条线路不够。服务器在香港，直连通常最快，但偶尔丢包时段会整体劣化；此时
代理或中继线路能兜底。三种线路可**任意混搭、数量不限**（`settings.json` 的
`routes` 数组，或 CLI 的 `-route` / `-routes-file`）：

| 类型 | 出站方式 | 典型用途 |
|---|---|---|
| `direct` | 绑源地址直连 server（绕 TUN） | 日常最快的那条 |
| `proxy` | 先 CONNECT 到 `http/https/socks5` 代理，隧道内跑 TLS | 直连丢包时的兜底；可配多个 |
| `relay` | 直连**另一台** server（服务端再转发给上游） | 本机到香港这段劣化时，换一条到上海/其它机房的路径 |

`relay` **不是**「不依赖本机网络」——中继只是让服务端再转发一跳，**本机到中继这
一跳仍然是本机发起的外连**，TUN 全局代理照样会劫持它。所以中继线路同样需要绑
源地址，规则与 `direct` 完全一致。

中继还有一个必填项：**证书域名**（`server_name`）。中继通常指向另一台 IP，但
复用同一张证书（证书 SAN 只有域名，没有 IP），不填就会
`x509: cannot validate certificate for <ip> ... no IP SANs`。GUI 的线路「编辑」
里有这一栏；CLI 的 `-routes-file` 用 JSON 的 `server_name` 字段。

**择路不看延迟，看「请求传完要多久」**。因为本地 Agent 必须等数据传完才开始
工作——一条 RTT 50ms 但带宽 200 KB/s 的线路，传 2 MB 要 10 秒；而一条 RTT
200ms 但 4 MB/s 的线路只要 0.7 秒。所以每条线路维护一个两参数吞吐模型
`预计耗时 = 固定开销 + 字节/带宽`，用**真实请求的 (wire 字节, 隧道耗时)** 拟合，
按本次请求的预估体积选预计耗时最小的那条。

三条保护：

- **自动降权，不熔断**：连续失败按比例放大其预计耗时（有上限），排到后面但
  永不踢出候选——三条线同时瞬断时仍能选「最不差」的那条。
- **自动回升**：失败计数按 2 分钟半衰期做时间衰减，线路恢复后自动回到候选前列，
  不需要重启客户端。
- **主动探测**：从未成功过的线路按 `30s × 2^失败次数` 指数退避去真实试一次
  （封顶 10 分钟），拿到样本即汇入评分。
- **跨 server 的代价**：delta 基线是 **server 侧状态**，不同 server 不共享。
  跨 server 切换会偶发一次 `delta-miss` → 客户端全量重发（数据正确，只是多一次
  带宽）。GUI 会在多 server 时显式标注这一点。

代理软件的 TUN 全局模式会接管整个 IPv4 路由（macOS 实测
`route get <服务器IP>` → `198.18.0.1 / utun5`），连隧道服务器的包也被导进代理；
代理对 28443 这类非标端口没有正确规则，TLS 被切断——客户端只看到
`tcp tls: EOF`。若代理只放行 443，可让隧道也走 443（见「让隧道走 443」）。
`direct` 与 `relay` 线路都会自动探测物理网卡 IP
（跳过 utun/tun/docker/vmnet…）并绑成出站源地址来绕过它；探测失败或绑定后
连不上时会退回系统路由一次。`proxy` 线路不绑源地址——CONNECT 由代理进程发起，
绑本机网卡反而会和代理自己的路由选择打架。

代理线路只承载 TCP（HTTP CONNECT 与 SOCKS5 都是 TCP 隧道，QUIC 没有标准承载
方式）。`proxy` + `transport=quic` 不是「稍后失败」的组合，会在配置校验阶段直接
报错——GUI 里这条线路的「添加」会置灰并说明原因。旧配置若存过这个组合，
迁移时会自动改成 `auto`（否则升级后客户端起不来）。

### 在 GUI 里管理线路

设置页的「线路」区默认折叠成一行概览（几条、几条启用、最快的是哪条）。
点「展开」看到列表，每行有 `编辑 / 停用 / 删除`。

**新增线路走草稿流程**：点「＋直连 / ＋代理 / ＋中继」不会立刻落盘，而是展开
一张待填表单。填好后可以先点「测试连接」——它会真实拨号并 Ping 一次，把
握手耗时、往返、以及**实际协商到的传输方式**（你以为在跑 QUIC，可能早已
退回 TCP）报给你。确认无误再点「添加」；不想要就「取消」，什么都不会留下。

必填项没填全时「添加」是灰的，旁边会写明还缺哪一项（例如「还需填写：代理地址」）。

**改了线路不用先停客户端**。运行中也能编辑，改动先落入「未应用」状态，
列表下方会出现「上面这些线路有改动，尚未生效」+「立即应用」。点它才真正
生效：隧道会优雅重启（先关掉在途请求，最多等 5 秒，再重新监听），所以
正在传输的请求不会被粗暴掐断，但会重连一次。没在运行时点应用只保存、
不会顺带启动——手动停止是明确的表态。

### 线路配置的 JSON 形态

`settings.json` 的 `routes` 段与 `-routes-file` 读的文件**同构**（顶层是数组）：

```json
[
  {
    "id": "香港",
    "kind": "direct",
    "server": "magpie.aiweb.xin:28443",
    "server_name": "magpie.aiweb.xin",
    "transport": "tcp",
    "local_addr": "192.168.1.106"
  },
  {
    "id": "上海",
    "kind": "relay",
    "server": "47.117.152.3:28443",
    "server_name": "magpie.aiweb.xin",
    "transport": "tcp",
    "local_addr": "192.168.1.106"
  },
  {
    "id": "代理甲",
    "kind": "proxy",
    "server": "magpie.aiweb.xin:28443",
    "proxy": "http://127.0.0.1:7890"
  }
]
```

字段说明：

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 线路名，唯一；日志与面板都用它标识线路 |
| `kind` | 是 | `direct` / `proxy` / `relay` |
| `server` | 是 | `host:port`；只写 host 时由 Normalize 补默认端口 |
| `server_name` | 目标为 IP 时必填 | TLS SNI（证书上的域名）。填 IP 会被拒绝——等于没填 |
| `local_addr` | 否 | 绑定的出站源地址。`direct` 与 `relay` 可用，`proxy` 不可填 |
| `proxy` | `kind=proxy` 必填 | `http://` / `https://` / `socks5://`；须带协议头 |
| `transport` | 否 | `auto`（默认）/ `quic` / `tcp`；`proxy` 不可为 `quic` |
| `enabled` | 否 | 省略视为启用 |

`kind` 不只是标签，它决定哪些字段生效，填错会被校验拒绝（例如 direct 填了
`proxy`、relay 填了 `proxy`）。这是刻意的：否则「以为在直连、实际走了代理」
这种配置错误在日志里完全看不出来。

旧配置（`network_mode` + `proxy_url` + `server` 那一组单值字段）在读取时自动
合成一条等价线路，迁移幂等；旧字段在落盘时**保留不删**，旧版本回退仍能读到。

### 运行状态与自恢复

运行/停止是**可继承**的状态，写在 `settings.json` 的 `running` 里：

- 开着隧道退出（含登录启动、更新后重启）→ 下次启动自动接着跑；
- 手动点过停止 → 下次启动保持停止（用户明确表态过，不该被悄悄推翻）。

服务可用性分三层兜：

| 层 | 机制 | 覆盖什么 |
|---|---|---|
| 进程内 | 监听 goroutine 被 supervisor 守住，`Serve` 意外返回时按 200ms→5s 退避重开 | accept 出错、瞬时 EMFILE |
| 进程外 | macOS 登录项 `KeepAlive={SuccessfulExit=false}` | 未捕获 panic / 运行时致命错误 |
| 崩溃现场 | `debug.SetCrashOutput` + main 的 recover → `~/.reply9842/crash.log` | 让「闪退」留下时间戳与完整栈 |

`SuccessfulExit=false` 是刻意的：崩溃才拉起，用户主动「退出」不会被复活。

### 自动更新（默认关闭）

设置页里是一个开关，默认**关**。打开后按与 npm 引导器完全一致的镜像链下载
（`REPLY9842_MIRROR` 同一个环境变量、同样的 CSV 规则、同样的直连兜底），
并强制校验 `SHA256SUMS.txt`。替换前会先试跑新二进制：能启动、退出码 0、
输出里含产品标识 `reply9842`——三条都过才在同一目录内原子替换，旧版本留成
`.old-<version>` 供回滚，随后重启并恢复更新前的运行/停止状态。

检查版本同样会受 GitHub API 限流影响（未认证 60 次/小时/IP）。token 解析顺序为
`Options.Token` → `GH_TOKEN` → `GITHUB_TOKEN` → 本机 `gh auth token`；直连失败
（含限流）时再把 `api.github.com` 拼到已配置的镜像前缀后重试，但**绝不把 token
发给镜像**。直连 404 是权威结论（仓库没有 release），不会回落到镜像。

源码构建（版本为 `dev` / `git describe` 形态 / 带 `-dirty`）**一律不参与**自动替换，
连下载都不会发生——避免开发机上把自己编译的二进制换成发布版。

## 三个关键设计决策

### 1. 不做块级去重，做整文档 delta

调研实测（FastCDC，min 2KB / avg 8KB / max 64KB，292 KB agent 请求）：

| 方案 | 成本 |
|---|---:|
| FastCDC 块级去重 | **17 KB**（23 块，19 块可复用）|
| **整文档 zstd delta** | **1,297 B** |

**差 13 倍。** 原因：LLM 会话是**尾部追加**为主，LZ77 的变长 match 天然对「未变的前缀」
只编码 2–3 字节；块级去重则把未变的 12.7 KB 当成不可分割的原子。

唯一例外是跨会话的固定前缀（system + tools schema），这个用共享字典
（`-D` / `WithEncoderDictRaw`）即可，仍然不需要 CDC。

### 2. 基线判定用「块哈希命中率」而不是「公共前缀」

40 条真实请求体、1,560 组配对实测（`go test ./internal/basefind -run TestBlockReuseOnRealSamples -v` 可复现）：

| 指标 | 同簇复用率 | 跨簇复用率 | 区分度 |
|---|---:|---:|---:|
| 从头的最长公共前缀 | **0%** | 0% | **0%（完全失效）** |
| 4 KB 块哈希命中率 | **91.5%** | **1.6%** | **+90 个百分点** |

根因：真实请求从**第 45 字节**起就不同——

```
{"model":"deepseek-v4.1-flash","max_tokens":343755,…
{"model":"deepseek-v4.1-flash","max_tokens":160014,…
                                          ↑ 第 45 字节
```

平均公共前缀只有 **45 字节**，但第 64 字节之后有 **93%** 的字节逐字节相同。
「从头算前缀」永远只看得到前 45 字节，于是判定「不值得做 delta」，白扔 1.3 MB。

块哈希命中率能跨过变化点：基线切 4 KB 块建索引，新请求滑动匹配，统计可复用字节占比。
实测区分度 ~90 个百分点，阈值取 0.5（值得组 84–93%，不值得组 1.4–2.2%，中间是空档）。

### 3. 一致性靠内容哈希，不需要「字典目录」

```
client: BaseHash = blake3(上一轮 body)   ← 32 字节
server: store[BaseHash] 存在 → 解码；不存在 → DeltaMiss → 客户端重发全量
```

- **没有目录**：`store` 是纯 `hash → body` 的 KV
- **没有版本号**：不存在「第几版」这种需要双向同步的可变状态
- **没有会话 ID**：服务端完全无状态，可水平扩展
- **协商成本固定 32 字节**，不随缓存规模增长

这与 RFC 9842 §2.1.3 一致：**服务端 ID 不得用于保证字典内容，必须校验哈希**。

#### 历史教训：SDCH 为什么死了

Chrome 59 移除 SDCH，原因是字典老化太快，压缩率退化到不如 gzip，维持字典新鲜度的成本超过收益。
RFC 9842 之所以存活，是把「字典老化」转成了 HTTP 缓存问题。

**启示**：不要设计「客户端块缓存 + 服务端块缓存 + 一致性协议」——那是 SDCH 的坑。
「上一轮 body 当字典」天然随会话推进而更新，不存在老化。

## 防静默损坏（三道防线，不可关闭）

这是本方案最危险的地方。zstd 的 frame checksum 可以关闭（`--no-check`），一旦关闭 +
字典错误 + 内容仍可解码，就会得到**语义正确但内容错乱**的 LLM 请求——模型不报错，
只给出奇怪回答，几天后才发现。

1. `zstd.WithEncoderCRC(true)` —— 帧级 checksum
2. dcz 头里的 BLAKE3 哈希 —— 解压前与提供的字典校验
3. `ResultHash` —— 客户端声明「解码后应得到的 body 哈希」，服务端解压后验证

任一失败都返回错误帧，客户端重发全量。三道全部强制开启，没有关闭开关。

## 断线续传

网络抖动时，Agent 侧的请求重试不该导致「上游白跑一遍」。

- 上游请求用 `context.WithoutCancel` 派生 —— **客户端断开不影响上游继续接收**
- 响应流边收边落盘（磁盘双区域 spool：`tmp/` 活跃 + `idem/` 幂等，按字节预算淘汰）
- 客户端重连带 `IdemKey` + `ResumeFrom`（字节偏移）或 SSE `event id`
- `FrameDone` 终止帧区分「上游正常完成」与「连接断了需要续传」

实测：60 个 SSE 事件的响应在断开后重连，拼接**连贯无重复**。

## 传输层：QUIC / TCP 双栈

```
-transport=auto|quic|tcp     默认 auto
```

**关于「QUIC 能否优雅回退」的澄清**：HTTP/3 的自动回退是 **HTTP 协议族**的能力
（浏览器用 `Alt-Svc` 探测，失败退回 HTTP/2 over TCP），**不是 QUIC 传输层自带**。
`quic-go` 连不上就是连不上。

因此回退逻辑实现在应用层（`transport.DialAuto`）：先试 QUIC（默认 1 s 超时），
失败降级 TCP+TLS，并记住结果用于后续连接的优先级。

### 连接复用：把每个请求的握手成本摊掉

本机→香港实测单次 TCP+TLS 握手 **747 / 2330 / 2821 / 773 / 3188 ms**（均值约 2 s），
而最早的实现每个请求都新建连接、用完即关——等于每个请求白扔一到三秒，
比隧道省下的带宽更值钱。

现在走**串行复用池**（`internal/transport/pool.go`）：LIFO 取用、空闲 90 秒淘汰、
最多 4 条常驻，同一个请求的出入口仍是「一条连接上一问一答」。选串行而不做多路复用，
是因为多路复用要引入请求 ID、乱序重组与流量控制，改动面覆盖帧格式、双端流控和
服务端 accept 循环，出错就是数据串台；而串行复用已经吃掉绝大部分收益。

两条安全边界：**续传不归还连接**（`FrameResume` 之后连接状态未知），
**响应没读完只丢弃不归还**（否则下一个请求会读到上一个的残留帧）。

握手耗时进逐请求统计（`ms_handshake`），复用命中时记为 0——池子有没有生效是可观测的，
不靠一次性基准测试。

## 观测

### `~/.reply9842/client-stats.json`（每次请求后覆盖）

```json
{
  "requests": 66,
  "errors": 4,
  "base_hits": 63,
  "up_raw": 116780185,
  "up_wire": 923234,
  "up_ratio": 0.0079,
  "p50_ms": 14801,
  "p90_ms": 39423,
  "encodings": {"dcz(L19)": 39, "dcz(L12)": 20, "identity": 1},
  "transport": {"tcp": 66}
}
```

### `~/.reply9842/client-<date>.jsonl`（逐请求追加）

字段：`t` `method` `path` `status` `enc` `base_hit` `up_raw` `up_wire`
`down_raw` `down_wire` `ms_total` `ms_encode` `ms_wire` `ms_decode`
`ms_upstream` `up_bps` `down_bps` `transport` `err`

```bash
tail -f ~/.reply9842/client-$(date +%F).jsonl | \
  jq -c '{path,status,enc,up_raw,up_wire,ms_total}'
```

## 自适应压缩 level

实测（1.86 MB → 1.89 MB 增量）：

| level | delta 大小 | 耗时 |
|---|---:|---:|
| -1 | 11,651 B | ~0 s |
| -9 | 2,615 B | 0.01 s |
| **-19** | **1,297 B** | **1.51 s** |

从 -9 到 -19，**体积降 2 倍，时间涨 150 倍**。且 41 MB 文档用 -19 需 34.5 s / 328 MB RSS。
因此按体积自适应（`codec.PickLevel`）：

| 请求体 | level |
|---|---|
| ≤ 2 MB | 19 |
| ≤ 8 MB | 12 |
| > 8 MB | 9 |

## 目录结构

```
cmd/
├── cli/              本地 HTTP 入口 + 基线选择 + delta 编码 + 续传（命令行）
├── gui/              同一套逻辑的图形界面（mygo native UI + 系统托盘）
└── server/           隧道服务端 + 解码校验 + 上游转发 + spool
internal/
├── meta/             隧道帧格式（magic + 版本 + 类型 + 长度前缀）
├── codec/            dcz 编解码、自适应 level、静默损坏防护
├── downlink/         下行响应压缩
├── store/            内容寻址 LRU（零协商）
├── basefind/         客户端基线选择（4KB 块哈希命中率）
├── transport/        QUIC + TCP 双栈 + auto 回退 + 源地址绑定 + 连接池
├── update/           版本检查 / 镜像下载 / sha256 / 原子替换 / 重启恢复
├── relayclient/      客户端运行时（配置归一化、runner、设置持久化）
├── spool/            磁盘双区域流式缓冲（tmp / idem + 字节预算淘汰）
├── idem/             幂等键（callerKeyId + 请求指纹）
├── clientstream/     帧 → HTTP 响应 + 续传游标
├── autostart/        开机自启（launchd / HKCU Run）
├── glass/            GUI 玻璃材质调色板与 Surface
├── e2e/              断线续传端到端测试
└── stats/            逐请求与汇总统计（JSONL 为事实来源，重启不清零）
npm/                  纯启动器：镜像链 + 断点续传 + 校验，按需下载平台二进制
site/                 官网（单文件 HTML + CSS + 两张真实 GUI 截图）
tools/probe-proxy/    测上游各阶段耗时的透明流式代理（排障用，不参与构建）
```

### 多线路示例

```bash
# 直连最快，代理兜底：三条线路同时可用，自动挑「传完最快」的那条
relay-cli -route "直连:direct:magpie.aiweb.xin:28443" \
          -route "代理甲:proxy:magpie.aiweb.xin:28443:http://127.0.0.1:7890" \
          -route "代理乙:proxy:magpie.aiweb.xin:28443:socks5://127.0.0.1:1081"

# 中继兜底：第四段是源地址，第五段是证书域名（指向 IP 时**必须**给）
relay-cli -route "香港:direct:magpie.aiweb.xin:28443:192.168.1.106" \
          -route "上海:relay:47.117.152.3:28443:192.168.1.106:magpie.aiweb.xin"

# 复杂配置（多条带认证的代理、中继）走 JSON
relay-cli -routes-file routes.json
```

`status` 子命令会按线路列出请求数、错误数、平均耗时与上下行量。

## 已知限制

1. **`resend-full` 的线宽统计只计首次尝试**。DeltaMiss 后的全量重发不计入该行
   `up_wire`，所以含冷启动的窗口其真实占比会高于表格数字（见上文 † 注）。
2. **冷启动无收益**。服务端首次见到某基线时必然 miss，第一次重发是全量成本（约 20–35%）。
3. **QUIC 生产未启用**。有回环端到端测试（`TestQUICRoundTrip`）通过，但生产链路仍走
   TCP/TLS；启用需放通 UDP 端口并验证中间设备。
4. **大文档内存**。30 MB 级请求的 delta 需要显著内存，需靠 `PickLevel` 降级。
5. **单请求体全量缓冲**。客户端与服务端都会把 body 读进内存（为统计与压缩）。
6. **跨用户字典隔离**。若将来共享字典，必须按租户隔离——混合公私数据的字典存在
   CRIME/BREACH 类攻击面（RFC 9842 §9.2）。
7. **GUI 无 Linux 后端**。mygo 的 native UI 只支持 macOS / Windows，Linux 只有 cli 与 server。
8. **Windows 缺进程级自恢复**。登录项写在 HKCU Run 里，没有 launchd 那种 KeepAlive
   语义：进程内 supervisor 与 `crash.log` 照常生效，但进程整体崩溃后要用户手动重开
   （后续可换计划任务 + 失败重启）。macOS 侧已由 `KeepAlive={SuccessfulExit=false}` 兜住。
9. **跨 server 的 delta 基线不共享**。基线是服务端状态，中继与主服务器各存各的，
   跨 server 切换必然偶发一次 `delta-miss` → 全量重发。数据正确，只多一次带宽
   （约 20–35% 的该请求体积）。同 server 的多条线路（直连 + 多个代理）没有这个代价。
10. **线路不支持拖拽排序**。列表顺序即优先级、会被持久化，但调整顺序要编辑
    `settings.json` 的数组（GUI 只能增删启停与改字段）。
11. **应用线路改动会重连一次**。运行中改线路后点「立即应用」会优雅重启隧道
    （等在途请求最多 5 秒），所以正在传输的请求会重连；数据不会错（有断线续传），
    但该请求会慢一些。

## 规范参考

| 规范 | 用途 | 采纳程度 |
|---|---|---|
| RFC 9842 (Compression Dictionary Transport) | dcz2 线格式、内容哈希协商 | dcz2 与 §5 逐字节一致（`reply9842/2` 连接）；`reply9842/1` 为私有变体（BLAKE3 头 + 私有字典 ID） |
| RFC 8878 (Zstandard) | raw content dictionary | 直接用 |
| RFC 9530 (Repr-Digest) | 表示身份摘要 | 语义参考 |
| RFC 7694 (Client-Initiated Content-Encoding) | 请求方向编码协商 | 语义参考 |
| RFC 8785 (JCS) | JSON 规范化 | 若做块哈希则必需（本方案未用）|

## 官网

<https://reply9842.jixoai.com>（源码在 [`site/`](./site)，纯 HTML + CSS，无框架、
无外部字体、无图片资源）。

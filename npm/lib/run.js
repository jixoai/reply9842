#!/usr/bin/env node
// reply9842 — npm 引导器
//
// 设计（2026-11-13 Owner 裁决）：这个 npm 包不含任何二进制，只有一个启动器和
// 下载脚本。首次运行时按「当前平台 + 想要的产品形态」从 GitHub Release 下载
// 对应文件，缓存到本地后直接执行。
//
// 为什么这样更好：
//   - 包体从 136MB 降到几 KB，npm 安装秒级完成
//   - 用户只为自己的平台付一次下载，而不是装一次拿到 13 个二进制
//   - 缓存按版本隔离，换版本不会串
//
// 国内加速：GitHub Release 直连在国内经常超时。按前缀顺序尝试（社区惯例的
// gh-proxy 系列），任一成功即用；全部失败才回退直连。前缀列表可用
// REPLY9842_MIRROR 环境变量覆盖，见 lib/mirror.js 的契约说明。
//
// 断点续传：见 lib/download.js —— 边收边写 .part，中断后下次启动带 Range 续上，
// 并在 rename 前核对字节数与 SHA256（防「半截二进制跑出 SEGV」）。

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const PKG = require("../package.json");
const { MIRROR_ENV, mirrorLabel, resolveMirrors } = require("./mirror");
const { downloadArtifact, fetchChecksums, tempPath } = require("./download");

const REPO = "jixoai/reply9842";
const KINDS = ["cli", "gui", "server"];

// ---- Rust 金丝雀通道（--rs）常量 ----
//
// 金丝雀二进制镜像在公开的 Go 仓库，tag 为 rs-v<version>，资产名与 Go 版相同
// （cli-darwin-arm64 等），所以通道必须贯穿缓存路径与下载 URL，不能只换 tag。
//
// 为什么不用 jixoai/reply9842-rs：那个仓库是私有的，匿名访问 releases/download
// 返回 404，npm 用户没有凭据，公开包不能从它下载。
const RS_RELEASE_REPO = "jixoai/reply9842";
const RS_TAG_PREFIX = "rs-v";
// per_page=100：默认一页 30 条，rs-v* 混在大量 Go release 里时可能翻不到；
// 版本发现失败会静默退回默认版本，所以宁可一次拿全。
const RS_RELEASES_API = `https://api.github.com/repos/${RS_RELEASE_REPO}/releases?per_page=100`;
const RS_VERSION_ENV = "REPLY9842_RS_VERSION";
// 兜底版本：GitHub API 不可达且无本地缓存时用它。国内 api.github.com 常被墙，
// 这条路径会长期生效，所以必须与公开镜像上真实存在的 rs-v<version> 对齐
// （当前对应 rs 仓库 v0.2.1，镜像为公开 Go 仓库的 rs-v0.2.1），并随金丝雀版本
// 一起往前推——钉在旧版会让用户永远跑不到新二进制。
const RS_DEFAULT_VERSION = "0.2.1";
const RS_CACHE_TTL_MS = 60 * 60 * 1000;
// API 超时必须覆盖响应体：只计时响应头的话，body 卡住会让 --rs 无限等待
const RS_API_TIMEOUT_MS = 2000;
// 版本与资产名都会拼进 URL / 缓存路径，来自网络或环境变量时必须先过白名单
const RS_NAME_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;

// ---- 平台解析 ----

function goos() {
  switch (process.platform) {
    case "darwin":
      return "darwin";
    case "linux":
      return "linux";
    case "win32":
      return "windows";
    default:
      return null;
  }
}

function goarch() {
  switch (process.arch) {
    case "x64":
      return "amd64";
    case "arm64":
      return "arm64";
    default:
      return null;
  }
}

/** 产物名，与 release.yml 的命名严格一致 */
function artifactName(kind, channel = "go") {
  // Rust GUI 是 nsh 的 .app 包，不是单文件可执行，rs 通道任何平台都没有 GUI 产物
  if (channel === "rs" && kind === "gui") return null;
  const o = goos();
  const a = goarch();
  if (!o || !a) return null;
  // GUI 只有 darwin / windows（mygo native UI 无 Linux 后端）
  if (kind === "gui" && o === "linux") return null;
  const ext = o === "windows" ? ".exe" : "";
  return `${kind}-${o}-${a}${ext}`;
}

// ---- 缓存 ----

/** 缓存根：Windows 用 LOCALAPPDATA，其它走 XDG_CACHE_HOME 或 ~/.cache */
function cacheRoot() {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA ||
      path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "reply9842");
  }
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(base, "reply9842");
}

function binaryPath(kind, version, channel = "go") {
  const name = artifactName(kind, channel);
  if (!name) return null;
  // go：<cacheRoot>/<version>/<name>；rs：<cacheRoot>/rs/<version>/<name>。
  // 必须隔离：两个仓库的资产文件名完全相同，共用路径会静默执行错的二进制。
  const base = channel === "rs"
    ? path.join(cacheRoot(), "rs", version)
    : path.join(cacheRoot(), version);
  return path.join(base, name);
}

/**
 * Go 通道实际要下载的版本。
 *
 * 金丝雀 npm 包（如 0.7.4-next.0）对应的 Go release 可能尚不存在，此时在
 * package.json 里用 binaryVersion 锚定到最近的真实 release，避免 404；
 * 正常 tag 发布没有这个字段，行为与「跟随 npm 包版本」完全一致。
 */
function binaryVersion() {
  return PKG.binaryVersion || PKG.version;
}

// ---- 下载 ----

function repoForChannel(channel) {
  // rs 二进制镜像在公开 Go 仓库；rs 仓库私有，匿名下载 404
  return channel === "rs" ? RS_RELEASE_REPO : REPO;
}

/** release tag 段：rs 通道是 rs-v<version>，Go 通道是 v<version>。 */
function releaseTag(version, channel = "go") {
  return channel === "rs" ? `${RS_TAG_PREFIX}${version}` : `v${version}`;
}

function releaseUrl(version, name, channel = "go") {
  return `https://github.com/${repoForChannel(channel)}/releases/download/${releaseTag(version, channel)}/${name}`;
}

function checksumsUrl(version, channel = "go") {
  return `https://github.com/${repoForChannel(channel)}/releases/download/${releaseTag(version, channel)}/SHA256SUMS.txt`;
}

function rsReleaseTagUrl(version) {
  return `https://github.com/${RS_RELEASE_REPO}/releases/tag/${RS_TAG_PREFIX}${version}`;
}

/** 进度条（stderr，10% 一档，避免刷屏拖慢传输） */
function makeProgress(name) {
  let lastPct = -1;
  let drawn = false;
  const clear = () => {
    if (drawn) process.stderr.write("\r" + " ".repeat(52) + "\r");
    drawn = false;
  };
  return {
    onProgress(ev) {
      if (ev.phase === "info") {
        process.stderr.write(`    ${ev.message}\n`);
        return;
      }
      if (ev.phase === "start" && ev.resumed) {
        process.stderr.write(
          `    续传：从 ${(ev.written / 1048576).toFixed(1)}MB / ${(ev.total / 1048576).toFixed(1)}MB 继续\n`,
        );
        lastPct = -1;
      }
      if (ev.phase !== "progress" || !ev.total) return;
      const pct = Math.floor((ev.written / ev.total) * 100);
      if (pct === lastPct) return;
      if (pct % 10 !== 0 && pct !== 100) return;
      lastPct = pct;
      drawn = true;
      process.stderr.write(
        `\r    下载 ${name} ${String(pct).padStart(3)}% (${(ev.written / 1048576).toFixed(1)}MB)`,
      );
    },
    clear,
  };
}

/** 依次尝试镜像下载，返回实际使用的镜像前缀 */
async function downloadWithMirrors(url, dest, { prefixes, expectedSha256 } = {}) {
  const list = prefixes || resolveMirrors();
  const prog = makeProgress(path.basename(dest));
  try {
    const { bytes, prefix } = await downloadArtifact({
      url,
      dest,
      prefixes: list,
      expectedSha256,
      onProgress: prog.onProgress,
      log: (line) => process.stderr.write(line + "\n"),
    });
    return { bytes, prefix, mirrors: list };
  } finally {
    prog.clear();
  }
}

// ---- Rust 金丝雀版版本解析 ----

function rsLatestPath(root = cacheRoot()) {
  return path.join(root, "rs", "latest.json");
}

/** 接受 0.1.0 / v0.1.0 / rs-v0.1.0，统一成裸版本号（环境变量与缓存用）。 */
function normalizeRsVersion(value) {
  return String(value == null ? "" : value).trim().replace(/^(?:rs-v|v)/, "");
}

function validRsName(value) {
  return typeof value === "string" && RS_NAME_RE.test(value);
}

/**
 * 只保留合法的资产名：整份 assets 来自网络，不能直接拼进路径。
 * 同时接受 API 的 [{name}] 与缓存里的 ["name"] 两种形态。
 */
function normalizeRsAssets(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((a) => {
      if (typeof a === "string") return a;
      return a && typeof a.name === "string" ? a.name : null;
    })
    .filter((name) => name && validRsName(name));
}

async function readRsCache(file) {
  try {
    const data = JSON.parse(await fs.promises.readFile(file, "utf8"));
    const version = normalizeRsVersion(data && data.version);
    if (!validRsName(version)) return null;
    const checkedAt = Number(data.checkedAt);
    return {
      version,
      assets: normalizeRsAssets(data.assets),
      checkedAt: Number.isFinite(checkedAt) ? checkedAt : 0,
      source: typeof data.source === "string" ? data.source : "cache",
    };
  } catch {
    return null;
  }
}

async function writeRsCache(file, value) {
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    // pid + 随机后缀：并发启动的多个 --rs 不能同时写同一个 tmp inode，
    // 否则 rename 后可能互相覆盖出半截/错位内容。
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(value) + "\n");
    await fs.promises.rename(tmp, file); // 原子替换，并发启动不会读到半截 JSON
  } catch {
    /* 缓存只是优化，写不进去不影响本次运行 */
  }
}

/** 从异常里取一句人话：优先 message，其次异常类型，最后兜底。 */
function errorReason(cause) {
  if (!cause) return "未知错误";
  if (typeof cause.message === "string" && cause.message.trim()) return cause.message;
  if (typeof cause.name === "string" && cause.name) return cause.name;
  return typeof cause;
}

/**
 * 解析 Rust 金丝雀版版本号。
 *
 * 优先级：REPLY9842_RS_VERSION > rs/latest.json（1 小时 TTL）> GitHub Releases
 * 列表 > RS_DEFAULT_VERSION。版本来自公开 Go 仓库里 rs-v* 前缀的 release；
 * 必须用列表接口而不是 /releases/latest：后者不返回 prerelease，而金丝雀版
 * 恰恰全是 prerelease。
 *
 * fetchImpl / now / cacheRoot 可注入，测试零网络。
 *
 * 失败不抛：退回缓存或默认版本，并通过返回值的 warning 字段让 main 打印
 * 一行可操作提示。静默钉死默认版本会让用户以为「最新版就是这样」。
 */
async function resolveRsVersion({
  fetchImpl = globalThis.fetch,
  now = Date.now,
  cacheRoot: root = cacheRoot(),
} = {}) {
  const fromEnv = normalizeRsVersion(process.env[RS_VERSION_ENV]);
  if (validRsName(fromEnv)) {
    // assets 未知：环境变量只钉版本，不提供 Release 元数据
    return { version: fromEnv, assets: null, source: "env" };
  }

  const file = rsLatestPath(root);
  const cached = await readRsCache(file);
  const nowMs = now();
  // checkedAt 在未来（时钟回拨 / 缓存被改）视为过期：负年龄绝不能算新鲜
  if (
    cached &&
    cached.checkedAt <= nowMs &&
    nowMs - cached.checkedAt < RS_CACHE_TTL_MS
  ) {
    return cached;
  }

  try {
    // AbortSignal.timeout 连 body 一起管：json() 卡住同样会在 2 秒后中止
    const res = await fetchImpl(RS_RELEASES_API, {
      headers: {
        "User-Agent": `reply9842-npm/${PKG.version}`,
        Accept: "application/vnd.github+json",
      },
      signal: AbortSignal.timeout(RS_API_TIMEOUT_MS),
    });
    if (!res || res.ok === false || (typeof res.status === "number" && res.status >= 400)) {
      throw new Error(`HTTP ${res && res.status}`);
    }

    // 响应是不可信数据：只读 tag_name 与 assets[].name，其余字段一概不碰。
    // GitHub 列表按发布时间倒序，第一个匹配 rs-v* 的非 draft 条目即最新；
    // 普通 Go release（如 v0.7.3）不匹配前缀，绝不能被当成 rs 版本。
    const releases = await res.json();
    if (!Array.isArray(releases)) throw new Error("响应不是 release 列表");
    const release = releases.find((r) => {
      if (!r || r.draft !== false || typeof r.tag_name !== "string") return false;
      if (!r.tag_name.startsWith(RS_TAG_PREFIX)) return false;
      // 非法版本号直接跳过、继续找下一条：一条脏 tag 不该让整次解析失败
      return validRsName(r.tag_name.slice(RS_TAG_PREFIX.length));
    }); // prerelease 允许
    if (!release) throw new Error(`没有合法的 ${RS_TAG_PREFIX}* 非 draft release`);

    const version = release.tag_name.slice(RS_TAG_PREFIX.length);

    const fresh = {
      version,
      assets: normalizeRsAssets(release.assets),
      checkedAt: now(),
      source: "github",
    };
    await writeRsCache(file, fresh);
    return fresh;
  } catch (e) {
    // 刷新失败不能让 --rs 不可用：国内 api.github.com 常被墙，过期缓存也比没有强
    if (cached) {
      // 把 checkedAt 推到当前时间：失败结果也缓存一个 TTL，避免每次 --rs
      // 都白等 2 秒；version/assets/source 语义保持不变。
      const stale = { ...cached, checkedAt: now() };
      await writeRsCache(file, stale);
      return {
        ...stale,
        warning: `reply9842: 版本发现失败，沿用缓存 v${cached.version}（可能不是最新）。`,
      };
    }

    const fallback = {
      version: RS_DEFAULT_VERSION,
      assets: [],
      checkedAt: now(),
      source: "fallback",
    };
    // 把 fallback 也写进缓存，避免每次 --rs 都白等 2 秒；下次成功刷新会覆盖
    await writeRsCache(file, fallback);
    return {
      ...fallback,
      warning:
        `reply9842: 无法获取 Rust 金丝雀版的最新版本（${errorReason(e)}），` +
        `本次使用默认 v${RS_DEFAULT_VERSION}；可用 ${RS_VERSION_ENV} 指定。`,
    };
  }
}

/**
 * 「已知 Release 资产列表且不含该文件」的预检提示。
 *
 * 只允许在 assets 可信（来自环境变量之外的 Release 元数据）时调用；下载阶段的
 * 任何异常都不能走这里，否则网络失败/磁盘满会被误报成「没有这个产物」。
 */
function rsMissingArtifact(name, version, assets) {
  const lines = [`reply9842: Rust 金丝雀版 v${version} 没有 ${name}。`];
  if (Array.isArray(assets) && assets.length > 0) {
    lines.push(`  可用产物：${assets.join(", ")}（来自 Release 元数据）`);
  }
  lines.push("  或改用 Go 版：去掉 --rs");
  lines.push(`  Release: ${rsReleaseTagUrl(version)}`);
  return lines.join("\n") + "\n";
}

/**
 * 下载阶段失败的提示：真实原因 + 手动兜底路径。
 *
 * 必须把 catch 到的错误传进来。否则用户会把网络不通、镜像全挂、SHA256
 * 不匹配、磁盘满统统理解成「这个版本没有产物」而放弃。
 */
function rsDownloadFailed({ name, version, url, dest, cause }) {
  const lines = [`reply9842: 下载失败：Rust 金丝雀版 v${version} 的 ${name}。`];
  // 404/410 且 assets 未知时，缺产物只是可能性之一，措辞保留「可能」
  if (cause && (cause.status === 404 || cause.status === 410)) {
    lines.push(`  可能原因：该版本可能没有此产物（HTTP ${cause.status}）。`);
  }
  lines.push(`  错误：${errorReason(cause)}`);
  lines.push(`  手动下载：${url}`);
  lines.push(`  放到：${dest}`);
  lines.push(`  镜像加速：${MIRROR_ENV}=https://gh-proxy.com/ npx reply9842 --rs`);
  lines.push(`  Release: ${rsReleaseTagUrl(version)}`);
  return lines.join("\n") + "\n";
}

// ---- 主流程 ----

/**
 * 解析镜像列表，失败时给出可操作提示并退出（不甩栈：这是配置错误，不是程序缺陷）。
 * @returns {string[]|null} 且在出错时已 process.exit
 */
function effectiveMirrors() {
  try {
    return resolveMirrors();
  } catch (e) {
    process.stderr.write(
      `reply9842: ${MIRROR_ENV} 配置有误 —— ${e.message}\n` +
        `  示例: ${MIRROR_ENV}=https://gh-proxy.com/  或  ${MIRROR_ENV}=direct\n`,
    );
    process.exit(1);
  }
}

function usage(kind, channel = "go") {
  const bins = {
    cli: "reply9842 [参数...]",
    gui: "reply9842-gui [参数...]",
    server: "reply9842-server [参数...]",
  };
  const lines = [
    `reply9842 ${PKG.version} — RFC 9842 增量压缩隧道`,
    // 金丝雀 npm 包用 binaryVersion 锚定真实 Go release；不提示的话用户会
    // 看到 0.7.4-next.0 却实际跑 0.7.3 的二进制
    ...(channel === "go" && binaryVersion() !== PKG.version
      ? [`Go 二进制版本: ${binaryVersion()}`]
      : []),
    "",
    `通道: ${channel === "rs"
      ? `rs（Rust 金丝雀版，https://github.com/${RS_RELEASE_REPO} 的 ${RS_TAG_PREFIX}* release）`
      : `go（稳定版，https://github.com/${REPO}）`}`,
    "",
    "用法:",
    `  ${bins[kind] || "reply9842 <cli|gui|server> [参数...]"}`,
    "  reply9842 --rs [cli|server] [参数...]    # Rust 金丝雀版",
    "",
    "首次运行会从 GitHub Release 下载对应平台的二进制（8-17MB），",
    "缓存后不再重复下载。中断后再次运行会从断点续传（.part 落盘）。",
    "",
    "Rust 金丝雀通道（--rs）:",
    `  仓库: https://github.com/${RS_RELEASE_REPO}（tag 前缀 ${RS_TAG_PREFIX}）`,
    `  版本来源: ${RS_VERSION_ENV} > 本地缓存（1 小时）> GitHub Releases 列表 > ${RS_DEFAULT_VERSION}`,
    `  缓存路径: ${path.join(cacheRoot(), "rs", "<版本>")}`,
    "  注意: 金丝雀版允许破坏性变更；目前只有 darwin-arm64 产物",
    "",
    "镜像（加速前缀）配置:",
    `  ${MIRROR_ENV}=<前缀>[,<前缀>...]`,
    "",
    "  - 逗号分隔，顺序即优先级（回退链）；每项两侧空白会被忽略，空项跳过",
    "  - 前缀末尾的 / 可省略，会自动补全",
    "  - 写 direct 表示直连（如 REPLY9842_MIRROR=direct）；整串留空同样视为直连",
    "  - 只写前缀，程序会在后面拼完整 URL：<前缀>https://github.com/...",
    "  - 不设置该变量时使用下面内置的默认顺序",
    "",
    "  例:",
    `    ${MIRROR_ENV}=https://gh-proxy.com/ npx reply9842`,
    `    ${MIRROR_ENV}="https://my.mirror/,https://gh-proxy.com/,direct" npx reply9842`,
    "",
    "  当前生效顺序:",
    ...effectiveMirrors().map((p, i) => `    ${i + 1}. ${mirrorLabel(p)}${p ? `  (${p})` : ""}`),
    "",
    `缓存目录: ${cacheRoot()}`,
    "",
  ];
  process.stderr.write(lines.join("\n"));
}

/** 根据调用名或首参数决定 kind */
function resolveKind(argv, argv1 = process.argv[1]) {
  const invoked = path.basename(argv1 || "");
  if (invoked === "reply9842-gui") return { kind: "gui", args: argv };
  if (invoked === "reply9842-server") return { kind: "server", args: argv };
  if (argv.length > 0 && KINDS.includes(argv[0])) {
    return { kind: argv[0], args: argv.slice(1) };
  }
  return { kind: "cli", args: argv };
}

/**
 * 解析完整命令行，决定走 Go 稳定版还是 --rs 金丝雀版。
 *
 * --rs 只认第一个位置：底层二进制没有这个 flag，位置不对时盲目转发只会得到
 * 一句莫名其妙的 Go flag 报错，所以这里直接拦下并给可操作提示。
 */
function parseArgs(argv, argv1 = process.argv[1]) {
  // --rs=xxx 不是受支持的写法：底层二进制没有 --rs，静默当普通参数转发只会
  // 得到一句莫名其妙的 Go flag 报错。
  const rsEq = argv.find((a) => typeof a === "string" && a.startsWith("--rs="));
  if (rsEq) {
    return {
      error: `不支持 ${rsEq} 这种 = 形式，请写 --rs（如 reply9842 --rs cli）。`,
    };
  }

  const rsIndex = argv.indexOf("--rs");
  if (rsIndex === -1) {
    const { kind, args } = resolveKind(argv, argv1);
    return { kind, args, channel: "go" };
  }
  if (rsIndex !== 0) {
    return {
      error: "--rs 必须放在第一个参数（如 reply9842 --rs cli），不会转发给二进制。",
    };
  }

  const rest = argv.slice(1);
  if (rest.includes("--rs")) {
    return { error: "--rs 必须放在第一个参数，且只能出现一次。" };
  }

  const { kind, args } = resolveKind(rest, argv1);
  if (kind === "gui") {
    return {
      error:
        "Rust 金丝雀版的 GUI 是 nsh 的 .app 包，不是单文件可执行，npm 引导器不分发。\n" +
        "  请改用 CLI 或 server：reply9842 --rs cli / reply9842 --rs server",
    };
  }
  return { kind, args, channel: "rs" };
}

/**
 * 确认缓存的二进制真的有执行位；没有就补一次 chmod。
 *
 * 下载路径（lib/download.js）是 rename 成功后才 chmod，所以「文件存在但不可执行」
 * 是可达状态。这里返回 false 表示补权限也失败，调用方应当退回重新下载——
 * 比 spawn EACCES 卡死要好。
 */
async function ensureExecutable(file) {
  if (process.platform === "win32") return true;
  try {
    const st = await fs.promises.stat(file);
    if (st.mode & 0o111) return true;
    await fs.promises.chmod(file, 0o755);
    return true;
  } catch {
    return false;
  }
}

async function ensureBinary(kind, version, options = {}) {
  // 第三参兼容两种写法：字符串 channel，或 { channel, assets }（rs 错误提示要用）
  const channel = typeof options === "string" ? options : options.channel || "go";
  const assets = options && typeof options === "object" ? options.assets : null;

  const name = artifactName(kind, channel);
  if (!name) {
    if (channel === "rs") {
      process.stderr.write(
        `reply9842: 当前平台（${process.platform}/${process.arch}）没有 Rust 金丝雀版的 ${kind} 产物。\n` +
          `请到 https://github.com/${RS_RELEASE_REPO}/releases 查看可用平台。\n`,
      );
    } else {
      process.stderr.write(
        `reply9842: 当前平台（${process.platform}/${process.arch}）没有 ${kind} 的预编译产物。\n` +
          (kind === "gui"
            ? "GUI 只提供 macOS 与 Windows 版本；Linux 请用 CLI 或从源码构建。\n"
            : `请到 https://github.com/${REPO}/releases 下载，或用 go install 安装。\n`),
      );
    }
    process.exit(1);
  }

  // 已知 Release 资产列表且其中没有该文件：提前给出可操作信息，不做无谓下载
  if (channel === "rs" && Array.isArray(assets) && assets.length > 0 && !assets.includes(name)) {
    process.stderr.write(rsMissingArtifact(name, version, assets));
    process.exit(1);
  }

  const dest = binaryPath(kind, version, channel);
  try {
    const st = await fs.promises.stat(dest);
    // 不能只看大小：下载器是「rename 之后才 chmod」，中间被杀、或被
    // cp/解压/备份搬到别处丢了 mode，都会留下「大小非 0 但没有执行位」的
    // 文件。只按 size 判定命中的话，spawn 永远 EACCES 且不会自愈。
    if (st.size > 0 && (await ensureExecutable(dest))) return dest; // 已缓存，零网络开销
  } catch {
    /* 未缓存，继续下载 */
  }

  const url = releaseUrl(version, name, channel);
  const prefixes = effectiveMirrors();
  const partialBytes = await fs.promises
    .stat(tempPath(dest))
    .then((s) => s.size)
    .catch(() => 0);

  process.stderr.write(
    `reply9842: 首次运行，下载 ${name}（v${version}${channel === "rs" ? "，Rust 金丝雀版" : ""}）` +
      (partialBytes > 0
        ? `，检测到未完成的下载 ${(partialBytes / 1048576).toFixed(1)}MB，将续传\n`
        : "\n"),
  );

  // SHA256SUMS.txt 是 best-effort：取不到就只靠字节数校验，不阻塞下载
  let expectedSha256 = null;
  const sums = await fetchChecksums({ url: checksumsUrl(version, channel), prefixes });
  if (sums) expectedSha256 = sums.get(name) || null;

  try {
    const { bytes, prefix } = await downloadWithMirrors(url, dest, {
      prefixes,
      expectedSha256,
    });
    process.stderr.write(
      `  已缓存到 ${dest}（${(bytes / 1048576).toFixed(1)}MB，来源 ${mirrorLabel(prefix)}` +
        `${expectedSha256 ? "，SHA256 已校验" : ""}）\n`,
    );
    return dest;
  } catch (e) {
    if (channel === "rs") {
      process.stderr.write("\n" + rsDownloadFailed({ name, version, url, dest, cause: e }));
    } else {
      process.stderr.write(
        `\nreply9842: 下载失败。\n` +
          `  手动下载：${url}\n` +
          `  放到：${dest}\n` +
          `  或源码构建：go install github.com/${REPO}/cmd/${kind}@v${version}\n` +
          `  镜像加速：${MIRROR_ENV}=https://gh-proxy.com/ npx reply9842\n`,
      );
    }
    process.exit(1);
  }
}

async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`reply9842: ${parsed.error}\n`);
    process.exit(1);
  }
  const { kind, args, channel } = parsed;

  if (args[0] === "-h" || args[0] === "--help") {
    usage(kind, channel);
    return;
  }

  // Go 通道版本跟随 binaryVersion（缺省等于 npm 包版本）：包升级即视为「想要
  // 新版本二进制」，缓存按版本隔离。金丝雀 npm 包用 binaryVersion 锚定到已存在
  // 的 Go release；rs 通道则按金丝雀仓库自己的版本解析。
  let version = binaryVersion();
  let rsInfo = null;
  if (channel === "rs") {
    rsInfo = await resolveRsVersion();
    version = rsInfo.version;
    // 版本发现降级时必须让用户看见：静默用默认/旧版本会让人误以为已是最新
    if (rsInfo.warning) process.stderr.write(rsInfo.warning + "\n");
  }

  const bin = await ensureBinary(kind, version, {
    channel,
    assets: rsInfo ? rsInfo.assets : null,
  });

  let child = spawn(bin, args, { stdio: "inherit" });
  let spawnErr = await waitSpawn(child);
  if (spawnErr && spawnErr.code === "EACCES" && process.platform !== "win32") {
    // 缓存命中的文件可能在「rename 之后、chmod 之前」被中断，或被外部工具
    // 搬走执行位。补一次权限再启，不让用户看到永久 EACCES。
    await fs.promises.chmod(bin, 0o755).catch(() => {});
    child = spawn(bin, args, { stdio: "inherit" });
    spawnErr = await waitSpawn(child);
  }
  if (spawnErr) {
    process.stderr.write(`reply9842: 启动失败：${spawnErr.message}\n`);
    process.exit(1);
  }

  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      if (!child.killed) child.kill(sig);
    });
  }

  child.on("error", (err) => {
    process.stderr.write(`reply9842: 启动失败：${err.message}\n`);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      const n = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 }[signal] || 0;
      process.exit(128 + n);
    }
    process.exit(code == null ? 1 : code);
  });
}

/** 等 spawn 有结论：成功 resolve(null)，失败 resolve(error)（不 reject，方便重试） */
function waitSpawn(child) {
  return new Promise((resolve) => {
    child.once("spawn", () => resolve(null));
    child.once("error", (err) => resolve(err));
  });
}

/** 只有被 bin/*.js 或直接 node lib/run.js 启动时才跑主流程，测试里 require 保持纯函数可测 */
function invokedAsEntry() {
  if (require.main === module) return true;
  const name = path.basename((require.main && require.main.filename) || "");
  return (
    name === "reply9842.js" ||
    name === "reply9842-gui.js" ||
    name === "reply9842-server.js"
  );
}

if (invokedAsEntry()) {
  main().catch((e) => {
    process.stderr.write(`reply9842: ${e.stack || e.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  RS_DEFAULT_VERSION,
  RS_RELEASE_REPO,
  RS_RELEASES_API,
  RS_TAG_PREFIX,
  RS_VERSION_ENV,
  artifactName,
  binaryPath,
  binaryVersion,
  cacheRoot,
  checksumsUrl,
  ensureBinary,
  ensureExecutable,
  goarch,
  goos,
  main,
  parseArgs,
  releaseUrl,
  resolveKind,
  resolveRsVersion,
  rsDownloadFailed,
  rsLatestPath,
  rsMissingArtifact,
  usage,
};

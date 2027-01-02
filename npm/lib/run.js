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
// 版本发现同样走这条镜像链（含 api.github.com 与 releases.atom 的镜像访问），
// 避免下载能走镜像、版本发现却卡死在直连 api.github.com 上。
//
// 断点续传：见 lib/download.js —— 边收边写 .part，中断后下次启动带 Range 续上，
// 并在 rename 前核对字节数与 SHA256（防「半截二进制跑出 SEGV」）。

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");

const PKG = require("../package.json");
const { MIRROR_ENV, mirrorLabel, resolveMirrors } = require("./mirror");
const { downloadArtifact, fetchChecksums, tempPath } = require("./download");

const REPO = "jixoai/reply9842";
const KINDS = ["cli", "gui", "server"];

// ---- Rust 通道（默认）常量 ----
//
// npm @latest 默认提供 Rust 版；Go 版退到 @go 与 `--go`。
// Rust 版直接在 rs 仓库（已公开）发布，tag 是 v<version>。
// rs 仓库已转为 public，releases/download 可匿名下载；因此不再需要跨仓镜像。
// 历史上的 rs-v* 镜像 release 仍保留在 Go 仓库，仅供已发布到 npm 的旧版 launcher
// 使用（它们自带旧常量），本包不再读取。
//
// 资产名与 Go 版相同（cli-darwin-arm64 等），所以通道必须贯穿缓存路径与下载 URL，
// 不能只换 tag。
const RS_RELEASE_REPO = "jixoai/reply9842-rs";
const RS_TAG_PREFIX = "v";
// Rust GUI 以 zip 分发：macOS 内是 .app bundle，Windows 内是 .exe。
// 只有 darwin-arm64 与 windows-amd64 有产物；zip 顶层结构由 nsh 打包决定，
// Windows 的 exe 可能直接位于解压根，也可能在一层/两层子目录里。
const RS_GUI_ASSET = "gui-darwin-arm64.zip"; // 兼容旧导出：macOS 资产名
const RS_GUI_ASSET_WINDOWS = "gui-windows-amd64.zip";
const RS_GUI_BUNDLE = "reply9842.app";
const RS_GUI_EXE = "reply9842.exe";
// Windows zip 允许带顶层目录；最多向下两层找 exe，再深就视为打包错误
const RS_GUI_EXE_MAX_DEPTH = 2;
// 只打印解析到的 GUI 路径、不真的启动：手工烟测与 CI 用
const GUI_DRY_RUN_ENV = "REPLY9842_GUI_DRY_RUN";
// per_page=100：rs 仓库的 release 全是 v*，但版本推得勤，一页 30 条容易
// 翻不到旧版；版本发现失败会静默退回默认版本，所以宁可一次拿全。
const RS_RELEASES_API = `https://api.github.com/repos/${RS_RELEASE_REPO}/releases?per_page=100`;
// /releases/latest 与 Atom feed 只用来兜底发现版本号（assets 未知）：
// rs 仓库的 release 全是 prerelease，GitHub 的 /releases/latest 会 302 到
// /releases（没有 tag），这时再退到 releases.atom 里找第一个合法 v* tag。
const RS_RELEASES_LATEST = `https://github.com/${RS_RELEASE_REPO}/releases/latest`;
const RS_RELEASES_ATOM = `https://github.com/${RS_RELEASE_REPO}/releases.atom`;
const RS_VERSION_ENV = "REPLY9842_RS_VERSION";
// 通道覆盖：REPLY9842_CHANNEL=go 等价于 --go（rs 是默认，无需显式指定）
const CHANNEL_ENV = "REPLY9842_CHANNEL";
// 兜底版本：GitHub API 不可达且无本地缓存时用它。国内 api.github.com 常被墙，
// 这条路径会长期生效，所以必须与 rs 仓库上真实存在的 v<version> 对齐
// （当前对应 rs 仓库的 v0.2.14），并随版本一起往前推——钉在旧版会让用户
// 永远跑不到新二进制。
const RS_DEFAULT_VERSION = "0.2.19";
const RS_CACHE_TTL_MS = 60 * 60 * 1000;
// 失败后写回的缓存只保活很短时间：既避免每次启动都白等超时，又不会像
// 旧实现那样把旧缓存续成 1 小时「新鲜」，让新启动器一直跳过版本发现。
const RS_FAILURE_TTL_MS = 5 * 60 * 1000;
// 每个发现尝试的超时必须覆盖响应体：只计时响应头的话，body 卡住会让默认
// 通道无限等待。版本发现是多段回退链，每段各自短超时，避免一个挂死的端点
// 拖垮整次启动；gh CLI 可能启动慢一点，单独放宽到 4 秒。
const RS_API_TIMEOUT_MS = 2500;
const RS_GH_TIMEOUT_MS = 4000;
const RS_GH_ARGS = ["api", `repos/${RS_RELEASE_REPO}/releases?per_page=100`];
// 版本与资产名都会拼进 URL / 缓存路径，来自网络或环境变量时必须先过白名单
const RS_NAME_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;

// ---- 平台解析 ----

function goos(platform = process.platform) {
  switch (platform) {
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

function goarch(arch = process.arch) {
  switch (arch) {
    case "x64":
      return "amd64";
    case "arm64":
      return "arm64";
    default:
      return null;
  }
}

/**
 * Rust GUI 资产名：只有 darwin-arm64 与 windows-amd64 有产物。
 * Windows 使用 amd64（x64）命名，与 nsh 的打包输出及 Go 产物保持一致。
 */
function rsGuiAsset(platform = process.platform, arch = process.arch) {
  const o = goos(platform);
  const a = goarch(arch);
  if (o === "darwin" && a === "arm64") return RS_GUI_ASSET;
  if (o === "windows" && a === "amd64") return RS_GUI_ASSET_WINDOWS;
  return null;
}

/**
 * 产物名，与 release.yml 的命名严格一致。
 *
 * platform/arch 可注入：默认 kind 选择与「非 darwin 平台报错」的测试需要
 * 在不启动子进程的情况下模拟其它平台。
 */
function artifactName(kind, channel = "rs", platform = process.platform, arch = process.arch) {
  const o = goos(platform);
  const a = goarch(arch);
  // Rust GUI 是 zip 分发的 .app/.exe，只有 darwin-arm64 与 windows-amd64 有；
  // 其它平台显式返回 null（Linux GUI 仍不支持）
  if (channel === "rs" && kind === "gui") {
    return rsGuiAsset(platform, arch);
  }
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

/**
 * Rust GUI 的缓存布局：
 *   <cacheRoot>/rs/<version>/gui/reply9842.app    macOS 解压后的 bundle（目录）
 *   <cacheRoot>/rs/<version>/gui/reply9842.exe    Windows 解压后的可执行文件
 *   <cacheRoot>/rs/<version>/gui-<os>-<arch>.zip  原始 zip（失败可复用/排查）
 *
 * Windows 的 exe 可能位于 gui/ 的子目录（zip 带顶层目录时），实际可执行路径
 * 由 ensureRsGui 定位后返回；rsGuiAppPath 给的是最常见的根层路径。
 */
function rsGuiDir(version, root = cacheRoot()) {
  return path.join(root, "rs", version, "gui");
}

function rsGuiAppPath(version, root = cacheRoot(), platform = process.platform) {
  const name = goos(platform) === "windows" ? RS_GUI_EXE : RS_GUI_BUNDLE;
  return path.join(rsGuiDir(version, root), name);
}

function rsGuiZipPath(version, root = cacheRoot(), platform = process.platform, arch = process.arch) {
  const name = rsGuiAsset(platform, arch);
  // 不支持的平台没有 zip 路径；调用方应先通过 artifactName 拒绝
  if (!name) return null;
  return path.join(root, "rs", version, name);
}

function binaryPath(kind, version, channel = "rs", options = {}) {
  const root = options.cacheRoot || cacheRoot();
  // rs GUI 需要先解压 zip 才能启动，不是直接下载的单文件二进制
  if (channel === "rs" && kind === "gui") {
    if (!artifactName("gui", "rs", options.platform, options.arch)) return null;
    return rsGuiAppPath(version, root, options.platform);
  }
  const name = artifactName(kind, channel);
  if (!name) return null;
  // go：<cacheRoot>/<version>/<name>；rs：<cacheRoot>/rs/<version>/<name>。
  // 必须隔离：两个仓库的资产文件名完全相同，共用路径会静默执行错的二进制。
  const base = channel === "rs"
    ? path.join(root, "rs", version)
    : path.join(root, version);
  return path.join(base, name);
}

/**
 * Go 通道实际要下载的版本。
 *
 * @go 引导器（如 0.7.4）或带 binaryVersion 的包对应的 Go release 可能不是
 * 包版本本身，此时在 package.json 里用 binaryVersion 锚定到最近的真实 Go
 * release，避免 404；正常 tag 发布没有这个字段，行为与「跟随 npm 包版本」完全一致。
 */
function binaryVersion() {
  return PKG.binaryVersion || PKG.version;
}

// ---- 下载 ----

function repoForChannel(channel) {
  // rs 通道直接读公开的 rs 仓库；Go 通道读本仓库（公开 Go 仓库）
  return channel === "rs" ? RS_RELEASE_REPO : REPO;
}

/** release tag 段：rs 通道是 v<version>（在 rs 仓库），Go 通道也是 v<version>（在本仓库）。 */
function releaseTag(version, channel = "rs") {
  return channel === "rs" ? `${RS_TAG_PREFIX}${version}` : `v${version}`;
}

function releaseUrl(version, name, channel = "rs") {
  return `https://github.com/${repoForChannel(channel)}/releases/download/${releaseTag(version, channel)}/${name}`;
}

function checksumsUrl(version, channel = "rs") {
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
async function downloadWithMirrors(url, dest, { prefixes, expectedSha256, fetchImpl } = {}) {
  const list = prefixes || resolveMirrors();
  const prog = makeProgress(path.basename(dest));
  try {
    const { bytes, prefix } = await downloadArtifact({
      url,
      dest,
      prefixes: list,
      expectedSha256,
      fetchImpl,
      onProgress: prog.onProgress,
      log: (line) => process.stderr.write(line + "\n"),
    });
    return { bytes, prefix, mirrors: list };
  } finally {
    prog.clear();
  }
}

// ---- Rust 版版本解析 ----

function rsLatestPath(root = cacheRoot()) {
  return path.join(root, "rs", "latest.json");
}

/** 接受 0.1.0 / v0.1.0 / rs-v0.1.0，统一成裸版本号（环境变量与缓存用）。
 *  仍容忍 rs-v 写法：用户可能沿用手写脚本或旧缓存里的值。 */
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
      // 失败写回的缓存只保活 RS_FAILURE_TTL_MS；旧缓存没有这个字段，按成功缓存处理
      stale: data.stale === true || data.source === "fallback",
    };
  } catch {
    return null;
  }
}

async function writeRsCache(file, value) {
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    // pid + 随机后缀：并发启动的多个进程不能同时写同一个 tmp inode，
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

/** 只比较主/次/修订号的数值部分：用于判断缓存版本是否落后于内置兜底版本。 */
function compareRsVersions(a, b) {
  const parse = (v) => String(v == null ? "" : v).split(/[-+]/)[0]
    .split(".");
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const nx = /^\d+$/.test(x[i] || "") ? Number(x[i]) : 0;
    const ny = /^\d+$/.test(y[i] || "") ? Number(y[i]) : 0;
    if (nx !== ny) return nx < ny ? -1 : 1;
  }
  return 0;
}

/** 默认的 gh CLI 调用：`gh api ...`，由 gh 自己处理认证，绝不打印凭据。 */
function defaultGhRunner() {
  // shell: false：参数是固定数组，不经过 shell 拼接，杜绝注入/引号问题；
  // Windows 上 libuv 按 PATH/PATHEXT 找到 gh.exe。gh 不存在时返回 error 而非抛错。
  return spawnSync("gh", RS_GH_ARGS, {
    encoding: "utf8",
    timeout: RS_GH_TIMEOUT_MS,
    windowsHide: true,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** 从 gh 输出里取 stdout：失败/缺失/非零退出都返回 null，静默走后续回退。 */
function ghOutputText(result) {
  if (!result || result.error) return null;
  if (typeof result === "string") return result;
  if (result.status !== 0) return null;
  return typeof result.stdout === "string" ? result.stdout : null;
}

/** 从 release 列表里挑第一条合法 v* 非 draft release；没有则返回 null。 */
function pickRsRelease(releases) {
  if (!Array.isArray(releases)) return null;
  // 响应是不可信数据：只读 tag_name 与 assets[].name，其余字段一概不碰。
  // GitHub 列表按发布时间倒序，第一个匹配 v* 的非 draft 条目即最新。
  // rs 仓库不发布 Go release，没有前缀混淆；被后端意外挪进 rs 的历史
  // rs-v* 镜像 tag 也不以 "v" 开头，会被 startsWith 过滤掉。
  const release = releases.find((r) => {
    if (!r || r.draft !== false || typeof r.tag_name !== "string") return false;
    if (!r.tag_name.startsWith(RS_TAG_PREFIX)) return false;
    // 非法版本号直接跳过、继续找下一条：一条脏 tag 不该让整次解析失败
    return validRsName(r.tag_name.slice(RS_TAG_PREFIX.length));
  });
  if (!release) return null;
  return {
    version: release.tag_name.slice(RS_TAG_PREFIX.length),
    assets: normalizeRsAssets(release.assets),
  };
}

/**
 * 把「直连 + 镜像前缀」展开成去重后的尝试顺序：
 * 用户配置包含直连（默认列表末尾的 ""）时先试直连一次，再按配置顺序试镜像；
 * 显式只配了镜像时不会偷偷直连。REPLY9842_MIRROR 语义与下载完全一致。
 */
function rsDiscoveryUrls(baseUrl, prefixes) {
  const list = Array.isArray(prefixes) ? prefixes : resolveMirrors();
  const urls = [];
  if (list.includes("")) urls.push(baseUrl);
  for (const prefix of list) {
    if (prefix === "") continue;
    urls.push(`${prefix}${baseUrl}`);
  }
  if (urls.length === 0) urls.push(baseUrl);
  return urls;
}

/** 解析 GitHub API 的 release 列表 JSON，成功返回 { version, assets }。 */
async function fetchRsReleasesApi(fetchImpl, url) {
  const res = await fetchImpl(url, {
    headers: {
      "User-Agent": `reply9842-npm/${PKG.version}`,
      Accept: "application/vnd.github+json",
    },
    signal: AbortSignal.timeout(RS_API_TIMEOUT_MS),
  });
  if (!res || res.ok === false || (typeof res.status === "number" && res.status >= 400)) {
    throw new Error(`HTTP ${res && res.status}`);
  }
  const releases = await res.json();
  if (!Array.isArray(releases)) throw new Error("响应不是 release 列表");
  const picked = pickRsRelease(releases);
  if (!picked) throw new Error(`没有合法的 ${RS_TAG_PREFIX}* 非 draft release`);
  return picked;
}

/** 从 Location / Atom 文本里取第一个合法的 releases/tag/v<version>。 */
function rsTagVersionFromText(text) {
  if (typeof text !== "string" || !text) return null;
  const re = /releases\/tag\/(v[0-9A-Za-z.+_-]+)/g;
  let m;
  while ((m = re.exec(text))) {
    const version = m[1].slice(RS_TAG_PREFIX.length);
    if (validRsName(version)) return version;
  }
  return null;
}

/**
 * /releases/latest 重定向发现：解析 Location 里的 /releases/tag/v<version>。
 * 代理可能把 Location 改写成 `/#https://github.com/...` 这类怪形态，所以正则
 * 在整个 Location 里找 tag 片段；找不到 tag（rs 全是 prerelease，GitHub 会
 * 302 到 /releases）时返回 null，由调用方继续 Atom feed。
 */
async function fetchRsLatestRedirect(fetchImpl, url) {
  const res = await fetchImpl(url, {
    redirect: "manual",
    headers: { "User-Agent": `reply9842-npm/${PKG.version}` },
    signal: AbortSignal.timeout(RS_API_TIMEOUT_MS),
  });
  // redirect: "manual" 下 302 的 res.ok 是 false，不能按 ok 判失败：只有 4xx/5xx 才算错
  const status = res && typeof res.status === "number" ? res.status : (res && res.ok === false ? 500 : 200);
  if (!res || status >= 400) throw new Error(`HTTP ${res && res.status}`);
  const location = res.headers && typeof res.headers.get === "function"
    ? res.headers.get("location")
    : null;
  return rsTagVersionFromText(location);
}

/** Atom feed 发现：取第一个含合法 releases/tag/v<version> 链接的 <entry>。 */
async function fetchRsAtomVersion(fetchImpl, url) {
  const res = await fetchImpl(url, {
    headers: {
      "User-Agent": `reply9842-npm/${PKG.version}`,
      Accept: "application/atom+xml, application/xml, text/xml",
    },
    signal: AbortSignal.timeout(RS_API_TIMEOUT_MS),
  });
  if (!res || res.ok === false || (typeof res.status === "number" && res.status >= 400)) {
    throw new Error(`HTTP ${res && res.status}`);
  }
  const text = typeof res.text === "function" ? await res.text() : "";
  if (typeof text !== "string" || !text.trim()) throw new Error("Atom 响应为空");
  // 按 <entry> 分段而非全文找第一个：保证「首个 entry 优先」，脏 entry 不会
  // 盖过后面的合法 entry。
  const entries = text.split(/<entry(?:\s|>)/).slice(1);
  const chunks = entries.length > 0 ? entries : [text];
  for (const entry of chunks) {
    const version = rsTagVersionFromText(entry);
    if (version) return version;
  }
  throw new Error("Atom 响应里没有合法的 v* release 链接");
}

const RS_FALLBACK_WARNING_PREFIX = "reply9842: 无法获取 Rust 版的最新版本";

/**
 * 解析 Rust 版版本号。
 *
 * 优先级：REPLY9842_RS_VERSION > 本地缓存（1 小时 TTL，且版本 >= 内置兜底）>
 * 版本发现回退链 > RS_DEFAULT_VERSION。发现回退链按顺序：
 *   1. 本机 gh CLI（gh api ...，已登录时最快、不受 api.github.com 限流影响）
 *   2. 直连 GitHub Releases API（v* 前缀非 draft，prerelease 允许）
 *   3. 镜像前缀下的 GitHub Releases API（REPLY9842_MIRROR 语义与下载一致）
 *   4. /releases/latest 重定向里的 /releases/tag/vX.Y.Z（直连 + 镜像）
 *   5. releases.atom feed 第一个合法 v* tag（直连 + 镜像；rs 全是 prerelease，
 *      /releases/latest 往往只 302 到 /releases，没有 tag）
 *
 * 后两条只能确定版本号、拿不到资产列表，assets 置 null；ensureBinary/ensureRsGui
 * 只在 Array.isArray(assets) && assets.length > 0 时做缺产物预检，不会误报。
 *
 * 缓存规则：
 *  - 新鲜成功缓存（1 小时）且版本 >= RS_DEFAULT_VERSION：直接命中，零网络。
 *  - 缓存版本落后于 RS_DEFAULT_VERSION：视为过期，立即尝试发现；全部失败时
 *    抬到 RS_DEFAULT_VERSION 并写回缓存，绝不启动旧版二进制。
 *  - 失败后写回的 checkedAt 只有 RS_FAILURE_TTL_MS（5 分钟）的保鲜期，下次
 *    启动会重新尝试发现，而不是把旧缓存续成 1 小时「新鲜」。
 *
 * fetchImpl / ghRunner / now / cacheRoot / env 可注入，测试零网络、零真实 gh。
 * 失败不抛：退回缓存或默认版本，并通过返回值 warning 让 main 打印提示。
 */
async function resolveRsVersion({
  fetchImpl = globalThis.fetch,
  ghRunner = defaultGhRunner,
  now = Date.now,
  cacheRoot: root = cacheRoot(),
  env = process.env,
} = {}) {
  const fromEnv = normalizeRsVersion(env && env[RS_VERSION_ENV]);
  if (validRsName(fromEnv)) {
    // assets 未知：环境变量只钉版本，不提供 Release 元数据
    return { version: fromEnv, assets: null, source: "env" };
  }

  const file = rsLatestPath(root);
  const cached = await readRsCache(file);
  const nowMs = now();
  // 落后于内置兜底版本的缓存视为过期：旧启动器可能把 v0.2.4 的 checkedAt
  // 续成「新鲜」，新启动器若信它就会永远跳过版本发现、启动旧 GUI。
  const cacheUsable = cached && compareRsVersions(cached.version, RS_DEFAULT_VERSION) >= 0;
  if (cacheUsable) {
    const ttl = cached.stale ? RS_FAILURE_TTL_MS : RS_CACHE_TTL_MS;
    // checkedAt 在未来（时钟回拨 / 缓存被改）视为过期：负年龄绝不能算新鲜
    if (cached.checkedAt <= nowMs && nowMs - cached.checkedAt < ttl) {
      return cached;
    }
  }

  // 镜像配置可能非法（下载阶段会明确报错退出）：发现阶段不因此崩溃，退回直连
  let prefixes;
  try {
    prefixes = resolveMirrors(env);
  } catch {
    prefixes = [""];
  }

  const errors = [];
  const remember = (e) => { errors.push(e); };
  const succeeded = async (version, assets, source) => {
    const fresh = {
      version,
      assets: assets == null ? [] : assets,
      checkedAt: now(),
      source,
      stale: false,
    };
    await writeRsCache(file, fresh);
    return { ...fresh, assets };
  };

  // 1. 本机 gh CLI：跳过网络限流，gh 自己处理认证；缺失或失败静默继续
  try {
    const text = ghOutputText(ghRunner(RS_GH_ARGS));
    if (text && text.trim()) {
      let releases;
      try {
        releases = JSON.parse(text);
      } catch {
        releases = null;
      }
      const picked = pickRsRelease(releases);
      if (picked) return await succeeded(picked.version, picked.assets, "github");
    }
  } catch (e) {
    remember(e);
  }

  // 2/3. GitHub Releases API：直连一次，再按镜像前缀顺序尝试
  for (const url of rsDiscoveryUrls(RS_RELEASES_API, prefixes)) {
    try {
      const picked = await fetchRsReleasesApi(fetchImpl, url);
      return await succeeded(picked.version, picked.assets, "github");
    } catch (e) {
      remember(e);
    }
  }

  // 4. /releases/latest 重定向：Location 含 releases/tag/vX.Y.Z 时可用；
  //    302 到 /releases 等无 tag 结果直接转入 Atom（不再浪费其余 latest 尝试）
  let needAtom = false;
  for (const url of rsDiscoveryUrls(RS_RELEASES_LATEST, prefixes)) {
    try {
      const version = await fetchRsLatestRedirect(fetchImpl, url);
      if (version) return await succeeded(version, null, "latest");
      needAtom = true;
      break; // 有响应但没有 tag：rs 全是 prerelease，换镜像结局相同，直接 Atom
    } catch (e) {
      remember(e);
    }
  }

  // 5. Atom feed：直连一次，再按镜像顺序；entries 里第一个合法 v* tag
  if (needAtom || errors.length > 0) {
    for (const url of rsDiscoveryUrls(RS_RELEASES_ATOM, prefixes)) {
      try {
        const version = await fetchRsAtomVersion(fetchImpl, url);
        if (version) return await succeeded(version, null, "atom");
      } catch (e) {
        remember(e);
      }
    }
  }

  // 全部发现路径失败，走降级：只允许使用不落后于内置兜底的缓存
  const lastError = errors.length > 0 ? errors[errors.length - 1] : new Error("版本发现失败");
  if (cacheUsable) {
    // 失败结果只缓存 RS_FAILURE_TTL_MS：既避免每次启动都白等超时，又让下次
    // 启动在几分钟后重新尝试发现；version/assets/source 语义保持不变。
    const stale = { ...cached, checkedAt: now(), stale: true };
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
    stale: true,
  };
  // 旧缓存（如 v0.2.4）直接忽略并覆盖为内置兜底；fallback 也写缓存，避免
  // 每次启动都重复等待整条发现链，下次成功刷新会覆盖。
  await writeRsCache(file, fallback);
  return {
    ...fallback,
    warning:
      `${RS_FALLBACK_WARNING_PREFIX}（${errorReason(lastError)}），` +
      `本次使用默认 v${RS_DEFAULT_VERSION}；可用 ${RS_VERSION_ENV} 指定。`,
  };
}

/**
 * 「已知 Release 资产列表且不含该文件」的预检提示。
 *
 * 只允许在 assets 可信（来自环境变量之外的 Release 元数据）时调用；下载阶段的
 * 任何异常都不能走这里，否则网络失败/磁盘满会被误报成「没有这个产物」。
 */
function rsMissingArtifact(name, version, assets) {
  const lines = [`reply9842: Rust 版 v${version} 没有 ${name}。`];
  if (Array.isArray(assets) && assets.length > 0) {
    lines.push(`  可用产物：${assets.join(", ")}（来自 Release 元数据）`);
  }
  lines.push("  或改用 Go 版：加 --go");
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
  const lines = [`reply9842: 下载失败：Rust 版 v${version} 的 ${name}。`];
  // 404/410 且 assets 未知时，缺产物只是可能性之一，措辞保留「可能」
  if (cause && (cause.status === 404 || cause.status === 410)) {
    lines.push(`  可能原因：该版本可能没有此产物（HTTP ${cause.status}）。`);
  }
  lines.push(`  错误：${errorReason(cause)}`);
  lines.push(`  手动下载：${url}`);
  lines.push(`  放到：${dest}`);
  lines.push(`  镜像加速：${MIRROR_ENV}=https://gh-proxy.com/ npx reply9842`);
  lines.push(`  Release: ${rsReleaseTagUrl(version)}`);
  return lines.join("\n") + "\n";
}

// ---- Rust GUI（.app zip） ----

/** 已排版好的多行错误：main 直接打印，不再套 `reply9842: ` 前缀。 */
function cliError(message) {
  return Object.assign(new Error(message), { formatted: message });
}

/** 非 darwin-arm64 / windows-amd64 的明确报错；措辞固定，便于用户搜索与测试断言。 */
function rsGuiUnsupportedMessage(platform, arch) {
  return [
    `Rust GUI 目前只有 macOS 与 Windows 版本（darwin-arm64 / windows-amd64），当前平台 ${platform}/${arch}。`,
    "  请改用 CLI 或 server：reply9842 cli / reply9842 server",
  ].join("\n");
}

/**
 * 跑一个子命令并等它结束（解压用）。
 * ditto/unzip 的输出不转发到终端，失败时只取最后一行 stderr 拼进错误。
 */
function runCommand(cmd, args) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    } catch (e) {
      reject(e);
      return;
    }
    let stderr = "";
    if (child.stderr) child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const detail = stderr.trim().split("\n").filter(Boolean).pop();
      reject(new Error(
        `${cmd} 退出码 ${code == null ? signal : code}${detail ? `：${detail}` : ""}`,
      ));
    });
  });
}

/** PowerShell 单引号字符串：内部单引号要写成两个，否则路径里的 ' 会截断参数。 */
function psSingleQuote(value) {
  return String(value).replace(/'/g, "''");
}

/**
 * 解压 GUI zip 到 dir。
 *
 * macOS 优先 `ditto -x -k`：保留 bundle 结构、符号链接与权限（codesign 依赖这些）。
 * ditto 失败（旧系统/损坏的中途状态）回退 `unzip -o`，清空目标后重来，避免半套
 * bundle 与 unzip 结果混在一起。
 *
 * Windows 优先 `tar -xf`（Windows 10 1803+ 自带 bsdtar，能解 zip）；失败回退
 * PowerShell 的 Expand-Archive。路径用单引号包住并转义内部单引号，避免空格与
 * 引号把 -Command 脚本截断。
 */
async function extractZip(zipPath, dest, options = {}) {
  const platform = options.platform || process.platform;
  const run = options.run || runCommand;

  if (platform === "win32") {
    // tar -C 要求目标目录已存在
    await fs.promises.mkdir(dest, { recursive: true });
    try {
      await run("tar", ["-xf", zipPath, "-C", dest]);
      return;
    } catch (e) {
      process.stderr.write(
        `  tar 解压失败（${e.message}），改用 PowerShell Expand-Archive 重试\n`,
      );
      // tar 可能留下半套文件；清空后让 Expand-Archive 从干净目录开始
      await fs.promises.rm(dest, { recursive: true, force: true });
      await fs.promises.mkdir(dest, { recursive: true });
      const script =
        `Expand-Archive -LiteralPath '${psSingleQuote(zipPath)}' ` +
        `-DestinationPath '${psSingleQuote(dest)}' -Force`;
      await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]);
      return;
    }
  }

  if (platform === "darwin") {
    try {
      await run("ditto", ["-x", "-k", zipPath, dest]);
      return;
    } catch (e) {
      process.stderr.write(`  ditto 解压失败（${e.message}），改用 unzip 重试\n`);
      await fs.promises.rm(dest, { recursive: true, force: true });
      await fs.promises.mkdir(dest, { recursive: true });
    }
  }
  // 非 darwin/win32 理论上到不了这里（ensureRsGui 已提前拒绝），保留 unzip 作为
  // 显式注入平台时的兜底路径。
  await run("unzip", ["-o", zipPath, "-d", dest]);
}

/**
 * 在解压目录里找 Windows GUI 的 exe：先查根层，再最多向下两层，排除 __MACOSX。
 * 返回所有命中路径；调用方要求恰好一个。
 */
async function findRsGuiExe(dir) {
  const found = [];
  async function walk(current, depth) {
    let entries;
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return; // 目录不存在/读不了：按「没找到」处理，调用方会给出可操作错误
    }
    for (const entry of entries) {
      if (entry.name === "__MACOSX") continue;
      const full = path.join(current, entry.name);
      if (entry.isFile() && entry.name === RS_GUI_EXE) {
        found.push(full);
      } else if (entry.isDirectory() && depth < RS_GUI_EXE_MAX_DEPTH) {
        await walk(full, depth + 1);
      }
    }
  }
  await walk(dir, 0);
  return found;
}

/**
 * 在成品目录里定位可启动的 GUI 产物。
 * macOS 要求 reply9842.app 目录；Windows 要求恰好一个 reply9842.exe。
 * 返回 null 表示缓存不完整/损坏。
 */
async function locateRsGuiPayload(guiDir, platform = process.platform) {
  if (goos(platform) === "windows") {
    const found = await findRsGuiExe(guiDir);
    return found.length === 1 ? found[0] : null;
  }
  const appPath = path.join(guiDir, RS_GUI_BUNDLE);
  const st = await fs.promises.stat(appPath).catch(() => null);
  return st && st.isDirectory() ? appPath : null;
}

/**
 * 确保 Rust GUI 已缓存：下载 zip → 解压到临时目录 → 定位 .app / .exe →
 * 整个解压根目录原子 rename 成 `<cacheRoot>/rs/<version>/gui`。返回可启动产物的
 * 最终路径（Windows 的 exe 可能在 gui/ 子目录内）。
 *
 * 已存在且含可启动产物直接复用（零网络、零解压）。fetchImpl / platform / arch /
 * cacheRoot / prefixes / run 可注入，测试零网络。
 */
async function ensureRsGui(version, options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const root = options.cacheRoot || cacheRoot();
  const name = artifactName("gui", "rs", platform, arch);
  if (!name) throw cliError(rsGuiUnsupportedMessage(platform, arch));

  const guiDir = rsGuiDir(version, root);
  const cached = await locateRsGuiPayload(guiDir, platform);
  if (cached) return cached;

  // gui/ 存在但没有可启动产物（上次中断/坏 zip）：清掉，否则整目录 rename
  // 会因目标已存在而失败。删之前再查一次，容忍并发进程刚刚完成解压。
  const stale = await fs.promises.stat(guiDir).catch((e) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (stale) {
    const raced = await locateRsGuiPayload(guiDir, platform);
    if (raced) return raced;
    await fs.promises.rm(guiDir, { recursive: true, force: true });
  }

  // 已知 Release 资产列表且不含 zip：提前报缺产物，不做无谓下载
  const assets = options.assets;
  if (Array.isArray(assets) && assets.length > 0 && !assets.includes(name)) {
    throw cliError(rsMissingArtifact(name, version, assets));
  }

  const zipPath = rsGuiZipPath(version, root, platform, arch);
  const url = releaseUrl(version, name, "rs");
  const prefixes = options.prefixes || effectiveMirrors();
  const fetchImpl = options.fetchImpl;
  const versionDir = path.dirname(zipPath);
  await fs.promises.mkdir(versionDir, { recursive: true });

  process.stderr.write(
    `reply9842: 首次运行，下载 ${name}（v${version}，Rust 版 GUI）\n`,
  );

  // SHA256SUMS.txt 与单文件通道同源：best-effort，取不到就只靠字节数校验
  let expectedSha256 = null;
  const sums = await fetchChecksums({
    url: checksumsUrl(version, "rs"),
    prefixes,
    fetchImpl,
  });
  if (sums) expectedSha256 = sums.get(name) || null;

  try {
    const { bytes, prefix } = await downloadWithMirrors(url, zipPath, {
      prefixes,
      expectedSha256,
      fetchImpl,
    });
    process.stderr.write(
      `  已缓存到 ${zipPath}（${(bytes / 1048576).toFixed(1)}MB，来源 ${mirrorLabel(prefix)}` +
        `${expectedSha256 ? "，SHA256 已校验" : ""}）\n`,
    );
  } catch (e) {
    throw cliError(
      rsDownloadFailed({ name, version, url, dest: zipPath, cause: e }) +
        "  下载完成后重新运行 reply9842，即可自动解压并打开。\n",
    );
  }

  // 解压到同卷临时目录再 rename：用户永远看不到半套产物
  const tmpDir = await fs.promises.mkdtemp(path.join(versionDir, ".gui-extract-"));
  try {
    try {
      await extractZip(zipPath, tmpDir, { platform, run: options.run });
    } catch (e) {
      throw cliError(
        `解压 ${name} 失败：${e.message}\n` +
          `  可删除缓存后重试：${zipPath}\n`,
      );
    }

    if (goos(platform) === "windows") {
      const found = await findRsGuiExe(tmpDir);
      if (found.length === 0) {
        throw cliError(
          `解压 ${name} 后没有找到 ${RS_GUI_EXE}（${zipPath}）。\n` +
            "  zip 可能不完整或不是 Windows GUI 产物；删除后重新运行即可重新下载。\n",
        );
      }
      if (found.length > 1) {
        const candidates = found.map((p) => path.relative(tmpDir, p)).join(", ");
        throw cliError(
          `解压 ${name} 后找到多个 ${RS_GUI_EXE}（${candidates}），无法确定要启动哪一个。\n` +
            `  zip 打包可能有误；删除缓存后重试：${zipPath}\n`,
        );
      }
    } else {
      const extracted = path.join(tmpDir, RS_GUI_BUNDLE);
      const st = await fs.promises.stat(extracted).catch(() => null);
      if (!st || !st.isDirectory()) {
        throw cliError(
          `解压 ${name} 后没有找到 ${RS_GUI_BUNDLE} 目录（${zipPath}）。\n` +
            "  zip 可能不完整；删除后重新运行即可重新下载。\n",
        );
      }
    }

    await fs.promises.mkdir(versionDir, { recursive: true });
    try {
      await fs.promises.rename(tmpDir, guiDir);
    } catch (e) {
      // 并发启动时另一个进程可能已经解压完成：目标目录存在即视为成功，
      // 下面会重新定位产物确认它真的可用。
      const raced = await fs.promises.stat(guiDir).catch(() => null);
      if (!raced || !raced.isDirectory()) throw e;
    }
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }

  const launched = await locateRsGuiPayload(guiDir, platform);
  if (!launched) {
    throw cliError(
      `解压 ${name} 后在 ${guiDir} 没有找到可启动的 GUI 产物。\n` +
        `  请删除缓存后重试：${zipPath}\n`,
    );
  }
  process.stderr.write(`  已解压到 ${launched}\n`);
  return launched;
}

function envFlag(name) {
  const value = process.env[name];
  return value != null && /^(?:1|true|yes|on)$/i.test(String(value).trim());
}

// ---- OS application installation ----
//
// npx reply9842 installs the GUI as a native application at a fixed,
// versionless path and launches that installed copy:
//   macOS   /Applications/reply9842.app
//   Windows %LOCALAPPDATA%\Programs\reply9842\reply9842.exe
// A versioned cache path was wrong for two reasons: macOS Launch Services
// treats a new bundle path as a different app, so an upgrade could leave the
// old process holding port 18901; and the NSH updater replaces the installed
// app in place, so it must run from the path it updates. The download cache
// remains versioned under cacheRoot, but the installed application never is.

const RS_APP_DIR_NAME = "reply9842";

function rsInstallBase(options = {}) {
  const platform = options.platform || process.platform;
  if (platform === "darwin") {
    const env = options.env || process.env;
    return options.applicationsDir || env.REPLY9842_APPLICATIONS_DIR || "/Applications";
  }
  const env = options.env || process.env;
  const local = env.LOCALAPPDATA ||
    path.join(env.USERPROFILE || os.homedir(), "AppData", "Local");
  return path.join(local, "Programs");
}

/** The fixed versionless installation path for the GUI. */
function rsInstalledAppPath(options = {}) {
  const platform = options.platform || process.platform;
  const base = rsInstallBase(options);
  if (platform === "darwin") return path.join(base, RS_GUI_BUNDLE);
  return path.join(base, RS_APP_DIR_NAME, RS_GUI_EXE);
}

/** The installed application root directory (the .app on macOS, the program folder on Windows). */
function rsInstalledRoot(options = {}) {
  const platform = options.platform || process.platform;
  const target = rsInstalledAppPath(options);
  if (platform === "darwin") return target;
  return path.dirname(target);
}

/** Reads the packaged `nsh/app.json` (id + version) under a bundle/program root. */
async function readRsAppManifest(root, platform = process.platform) {
  const resources = platform === "darwin"
    ? path.join(root, "Contents", "Resources", "nsh")
    : path.join(root, "nsh");
  try {
    const raw = await fs.promises.readFile(path.join(resources, "app.json"), "utf8");
    const info = JSON.parse(raw);
    return info && typeof info === "object" ? info : null;
  } catch {
    return null;
  }
}

function compareAppVersions(a, b) {
  return compareRsVersions(a, b);
}

async function copyAppTree(source, dest) {
  await fs.promises.rm(dest, { recursive: true, force: true });
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  await fs.promises.cp(source, dest, {
    recursive: true,
    force: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
  });
  // Keep the launchable executable runnable even if an archive's mode was
  // stripped by a transport step.
  const macExe = path.join(dest, "Contents", "MacOS", "reply9842");
  try {
    await fs.promises.chmod(macExe, 0o755);
  } catch {
    // Not a macOS bundle (Windows tree); the .exe needs no mode bit.
  }
}

async function pathExists(target) {
  try {
    await fs.promises.stat(target);
    return true;
  } catch {
    return false;
  }
}

/** UTF-16LE base64 for powershell.exe -EncodedCommand (avoids quoting problems). */
function psEncodedCommand(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

/** The Apps & Features uninstall command for a fixed Windows install. */
function windowsUninstallCommand(installedRoot, env = process.env) {
  const appdata = env.APPDATA ||
    path.join(env.USERPROFILE || os.homedir(), "AppData", "Roaming");
  const lnk = path.join(appdata, "Microsoft", "Windows", "Start Menu", "Programs", `${RS_APP_DIR_NAME}.lnk`);
  const script =
    "$ErrorActionPreference='SilentlyContinue'; " +
    `Get-Process -Name '${RS_APP_DIR_NAME}' | Stop-Process -Force; ` +
    "Start-Sleep -Milliseconds 300; " +
    `Remove-Item -LiteralPath '${psSingleQuote(installedRoot)}' -Recurse -Force; ` +
    `Remove-Item -LiteralPath '${psSingleQuote(lnk)}' -Force; ` +
    "Remove-Item -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\reply9842.exe' -Recurse -Force; " +
    "Remove-Item -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\com.jixoai.reply9842' -Recurse -Force";
  return `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${psEncodedCommand(script)}`;
}

/** Updates an existing launch-at-login value to point at the fixed install. */
async function syncWindowsRunLoginItem(installedRoot, options = {}) {
  const env = options.env || process.env;
  const run = options.run || runCommand;
  const exe = path.join(installedRoot, RS_GUI_EXE);
  const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  let existing = "";
  try {
    const result = await run("reg", ["query", runKey, "/v", "com.jixoai.reply9842"]);
    existing = typeof result === "string" ? result : (result && (result.stdout || "")) || "";
  } catch {
    return; // no login item configured (or reg unavailable)
  }
  if (!existing) return;
  if (existing.toLowerCase().includes(exe.toLowerCase())) return;
  try {
    await run("reg", ["add", runKey, "/v", "com.jixoai.reply9842", "/t", "REG_SZ", "/d", `"${exe}"`, "/f"]);
  } catch {
    // Best effort: the app's own registration will correct it on next launch.
  }
}

/** Registers the Windows application: Start Menu shortcut + App Paths +
 *  Apps & Features uninstall entry (+ updates launch-at-login if present). */
async function registerWindowsApp(installedRoot, options = {}) {
  const env = options.env || process.env;
  const run = options.run || runCommand;
  const appdata = env.APPDATA ||
    path.join(env.USERPROFILE || os.homedir(), "AppData", "Roaming");
  const startMenu = path.join(appdata, "Microsoft", "Windows", "Start Menu", "Programs");
  const lnk = path.join(startMenu, `${RS_APP_DIR_NAME}.lnk`);
  const exe = path.join(installedRoot, RS_GUI_EXE);
  const icon = path.join(installedRoot, "nsh", "icon.ico");
  const manifest = await readRsAppManifest(installedRoot, "win32");
  const version = manifest && typeof manifest.version === "string" ? manifest.version : "";
  await fs.promises.mkdir(startMenu, { recursive: true });
  const script =
    "$ws = New-Object -ComObject WScript.Shell; " +
    `$s = $ws.CreateShortcut('${psSingleQuote(lnk)}'); ` +
    `$s.TargetPath = '${psSingleQuote(exe)}'; ` +
    `$s.WorkingDirectory = '${psSingleQuote(installedRoot)}'; ` +
    (await pathExists(icon) ? `$s.IconLocation = '${psSingleQuote(icon)},0'; ` : "") +
    "$s.Description = 'reply9842'; " +
    "$s.Save()";
  try {
    await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]);
  } catch (e) {
    throw cliError(
      `reply9842 已安装到 ${installedRoot}，但注册开始菜单快捷方式失败：${errorReason(e)}\n` +
        `  手动创建快捷方式指向：${exe}`,
    );
  }
  // App Paths lets Win+R / ShellExecute("reply9842.exe") find the installed app
  // without adding the program directory to PATH.
  const appPathsKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\reply9842.exe";
  try {
    await run("reg", ["add", appPathsKey, "/ve", "/t", "REG_SZ", "/d", exe, "/f"]);
    await run("reg", ["add", appPathsKey, "/v", "Path", "/t", "REG_SZ", "/d", installedRoot, "/f"]);
  } catch (e) {
    throw cliError(
      `reply9842 已安装到 ${installedRoot}，但注册应用路径失败：${errorReason(e)}\n` +
        `  手动运行：${exe}`,
    );
  }
  // Apps & Features (Settings → Installed apps): fixed uninstall command that
  // also removes the shortcut, App Paths key and this registration entry.
  const uninstallKey =
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\com.jixoai.reply9842";
  const displayIcon = (await pathExists(icon)) ? `${icon},0` : exe;
  const entries = [
    ["DisplayName", "reply9842"],
    ["DisplayVersion", version],
    ["Publisher", "jixoai"],
    ["InstallLocation", installedRoot],
    ["DisplayIcon", displayIcon],
    ["UninstallString", windowsUninstallCommand(installedRoot, env)],
    ["NoModify", "1", "REG_DWORD"],
    ["NoRepair", "1", "REG_DWORD"],
  ];
  try {
    for (const [name, value, type = "REG_SZ"] of entries) {
      await run("reg", ["add", uninstallKey, "/v", name, "/t", type, "/d", value, "/f"]);
    }
  } catch (e) {
    throw cliError(
      `reply9842 已安装到 ${installedRoot}，但注册“已安装的应用”卸载项失败：${errorReason(e)}`,
    );
  }
  await syncWindowsRunLoginItem(installedRoot, options);
}

/** Removes outdated versioned GUI cache trees after a fixed-path install. */
async function cleanupLegacyRsInstalls(options = {}) {
  const platform = options.platform || process.platform;
  const root = options.cacheRoot || cacheRoot();
  const env = options.env || process.env;
  const base = platform === "win32"
    ? path.join(env.LOCALAPPDATA || path.join(env.USERPROFILE || os.homedir(), "AppData", "Local"), RS_APP_DIR_NAME)
    : path.join(env.XDG_CACHE_HOME || path.join(env.HOME || os.homedir(), ".cache"), RS_APP_DIR_NAME);
  const roots = new Set([path.join(base, "rs"), path.join(root, "rs")]);
  for (const rs of roots) {
    let versions;
    try {
      versions = await fs.promises.readdir(rs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of versions) {
      if (!entry.isDirectory()) continue;
      const gui = path.join(rs, entry.name, "gui");
      try {
        await fs.promises.rm(gui, { recursive: true, force: true });
      } catch {
        // Windows may still hold the old executable while it exits; retry next launch.
      }
    }
  }
}

/**
 * Best-effort quit of a running installed GUI before an in-place upgrade.
 * macOS asks the app by bundle id (Launch Services will otherwise activate
 * the old running process after Contents changed); Windows closes the
 * process named reply9842.exe. A failure or timeout is ignored: the swap
 * below still reports the real failure if the old process holds files.
 */
async function stopRunningGuiForUpgrade(installedTarget, options = {}) {
  const platform = options.platform || process.platform;
  const run = options.run || runCommand;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  if (platform === "darwin") {
    // Quit through Launch Services first (the normal, clean exit path), then
    // wait until no packaged executable remains — including a legacy versioned
    // install (`.../rs/<version>/gui/reply9842.app`) left running by an old
    // launcher.
    try {
      await run("osascript", [
        "-e",
        'if application id "com.jixoai.reply9842" is running then tell application id "com.jixoai.reply9842" to quit',
      ]);
    } catch {
      // no accessibility for the script, or app not scriptable: kill below
    }
    const executableNeedle = path.join("Contents", "MacOS", "reply9842");
    for (let i = 0; i < 50; i++) {
      try {
        await run("pgrep", ["-f", executableNeedle]);
      } catch {
        return; // pgrep found nothing: no running copy remains
      }
      await sleep(100);
    }
    // A stubborn tray-only process: terminate it directly (only packaged
    // copies match this executable path).
    try {
      await run("pkill", ["-TERM", "-f", executableNeedle]);
    } catch {
      // already gone
    }
    for (let i = 0; i < 25; i++) {
      try {
        await run("pgrep", ["-f", executableNeedle]);
      } catch {
        return;
      }
      await sleep(100);
    }
    try {
      await run("pkill", ["-KILL", "-f", executableNeedle]);
    } catch {
      // already gone
    }
    await sleep(300);
    let stillRunning = false;
    try {
      await run("pgrep", ["-f", executableNeedle]);
      stillRunning = true;
    } catch {
      stillRunning = false;
    }
    if (stillRunning) {
      throw cliError(
        "reply9842 仍在运行，无法安全升级安装。\n" +
          "  请先退出应用（菜单栏 → 退出）后重新运行 npx reply9842。",
      );
    }
    return;
  }
  if (platform === "win32") {
    // Ask the app's windows to close, then force-end the tray process: the
    // GUI keeps running with no window (`quitMode: "explicit"`), so a
    // graceful window close alone would leave reply9842.exe holding the old
    // directory and the fixed port.
    try {
      await run("taskkill", ["/IM", RS_GUI_EXE]);
    } catch {
      // no running process or taskkill unavailable
    }
    await sleep(500);
    try {
      await run("taskkill", ["/IM", RS_GUI_EXE, "/F"]);
    } catch {
      // already exited
    }
    await sleep(200);
  }
}

/**
 * Installs a downloaded GUI payload at the fixed OS path and returns the
 * launchable installed path. Existing installs are upgraded in place; the
 * target path never contains a version segment.
 *
 * `payloadPath` is what `ensureRsGui` returned (the .app on macOS, the exe on
 * Windows). `options` injects platform/arch/dirs/run for tests.
 */
async function installRsGui(payloadPath, version, options = {}) {
  const platform = options.platform || process.platform;
  const dryRun = options.dryRun !== undefined
    ? Boolean(options.dryRun)
    : envFlag(GUI_DRY_RUN_ENV);
  const log = options.log || ((line) => process.stderr.write(line));
  const target = rsInstalledAppPath(options);
  if (dryRun) {
    log(`reply9842: [dry-run] 将安装到 ${target}（来源 ${payloadPath}）\n`);
    return target;
  }

  if (platform === "darwin") {
    const source = payloadPath;
    const st = await fs.promises.stat(source).catch(() => null);
    if (!st || !st.isDirectory()) {
      throw cliError(`GUI 产物不是可安装的 .app 目录：${source}`);
    }
    const sourceManifest = await readRsAppManifest(source, platform);
    const installedManifest = await readRsAppManifest(target, platform);
    const installedExe = path.join(target, "Contents", "MacOS", "reply9842");
    const sameAppId = installedManifest && sourceManifest &&
      installedManifest.id === sourceManifest.id;
    if (
      sameAppId &&
      installedManifest.version &&
      sourceManifest.version &&
      compareAppVersions(installedManifest.version, sourceManifest.version) >= 0 &&
      await pathExists(installedExe)
    ) {
      // A fixed copy is already current. Still stop any legacy copy running
      // from an old versioned path so it cannot hold port 18901.
      await stopRunningGuiForUpgrade(target, options).catch(() => {});
      await cleanupLegacyRsInstalls(options).catch(() => {});
      return target;
    }

    await stopRunningGuiForUpgrade(target, options);

    const parent = path.dirname(target);
    try {
      await fs.promises.mkdir(parent, { recursive: true });
    } catch (e) {
      throw cliError(
        `无法写入应用目录 ${parent}（${errorReason(e)}）。\n` +
          `  macOS 需要管理员权限才能安装到 ${target}；请以管理员账户运行，或手动复制 .app 到 ${target}。`,
      );
    }
    const stamp = `${process.pid}-${Date.now()}`;
    const stage = path.join(parent, `.${path.basename(target)}.install-${stamp}`);
    try {
      await copyAppTree(source, stage);
    } catch (e) {
      throw cliError(
        `无法把 GUI 安装到 ${target}（${errorReason(e)}）。\n` +
          `  请检查 ${parent} 的写权限后重试。`,
      );
    }
    try {
      const existing = await fs.promises.stat(target).catch(() => null);
      if (!existing) {
        await fs.promises.rename(stage, target);
      } else if (existing.isDirectory()) {
        // Swap Contents, keeping the .app directory inode: Dock pins and
        // Launch Services identify the bundle by its path, and the NSH
        // updater itself swaps Contents for the same reason.
        const oldContents = path.join(target, "Contents");
        const newContents = path.join(stage, "Contents");
        const backup = path.join(parent, `.${path.basename(target)}.old-${stamp}`);
        await fs.promises.rename(oldContents, backup);
        try {
          await fs.promises.rename(newContents, oldContents);
        } catch (e) {
          await fs.promises.rename(backup, oldContents).catch(() => {});
          throw e;
        }
        await fs.promises.rm(backup, { recursive: true, force: true }).catch(() => {});
      } else {
        // A file or symlink left at the app path: move it aside, install, clean.
        const backup = path.join(parent, `.${path.basename(target)}.old-${stamp}`);
        await fs.promises.rename(target, backup);
        await fs.promises.rename(stage, target).catch(async (e) => {
          await fs.promises.rename(backup, target).catch(() => {});
          throw e;
        });
        await fs.promises.rm(backup, { recursive: true, force: true }).catch(() => {});
      }
    } finally {
      await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => {});
    }
    log(`  已安装到 ${target}\n`);
    await cleanupLegacyRsInstalls(options).catch(() => {});
    return target;
  }

  // Windows (or injected win32): layout is <root>/reply9842.exe + <root>/nsh.
  const sourceRoot = path.dirname(payloadPath);
  const st = await fs.promises.stat(payloadPath).catch(() => null);
  if (!st || !st.isFile()) {
    throw cliError(`GUI 产物不是可安装的可执行文件：${payloadPath}`);
  }
  const sourceManifest = await readRsAppManifest(sourceRoot, platform);
  const installedRoot = path.dirname(target);
  const installedManifest = await readRsAppManifest(installedRoot, platform);
  const sameAppId = installedManifest && sourceManifest &&
    installedManifest.id === sourceManifest.id;
  if (
    sameAppId &&
    installedManifest.version &&
    sourceManifest.version &&
    compareAppVersions(installedManifest.version, sourceManifest.version) >= 0 &&
    await pathExists(target)
  ) {
    await stopRunningGuiForUpgrade(installedRoot, options).catch(() => {});
    await registerWindowsApp(installedRoot, options);
    await cleanupLegacyRsInstalls(options).catch(() => {});
    return target;
  }

  await stopRunningGuiForUpgrade(installedRoot, options);

  await fs.promises.mkdir(path.dirname(installedRoot), { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const stage = path.join(path.dirname(installedRoot), `.${path.basename(installedRoot)}.install-${stamp}`);
  await copyAppTree(sourceRoot, stage);
  try {
    const existing = await pathExists(installedRoot);
    if (!existing) {
      await fs.promises.rename(stage, installedRoot);
    } else {
      const backup = path.join(path.dirname(installedRoot), `.${path.basename(installedRoot)}.old-${stamp}`);
      try {
        await fs.promises.rename(installedRoot, backup);
      } catch (e) {
        throw cliError(
          `无法更新 ${installedRoot}：应用可能正在运行（${errorReason(e)}）。\n` +
            `  请退出 reply9842 后重新运行 npx reply9842。`,
        );
      }
      try {
        await fs.promises.rename(stage, installedRoot);
      } catch (e) {
        await fs.promises.rename(backup, installedRoot).catch(() => {});
        throw cliError(`安装到 ${installedRoot} 失败：${errorReason(e)}`);
      }
      await fs.promises.rm(backup, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
  await registerWindowsApp(installedRoot, options);
  log(`  已安装到 ${target}\n`);
  await cleanupLegacyRsInstalls(options).catch(() => {});
  return target;
}

/**
 * 打开 Rust GUI。
 *
 * macOS：用 `open` 打开 .app，spawn 成功即返回（open 会立刻退出，应用独立运行，
 * 不需要等它退出，也不需要转发信号）。
 *
 * Windows：直接 spawn 解压出的 .exe，detached + unref，GUI 独立于启动器进程。
 */
async function launchRsGui(appPath, options = {}) {
  const log = options.log || ((line) => process.stderr.write(line));
  const platform = options.platform || process.platform;
  const dryRun = options.dryRun !== undefined
    ? Boolean(options.dryRun)
    : envFlag(GUI_DRY_RUN_ENV);
  if (dryRun) {
    log(`reply9842: [dry-run] 将打开 ${appPath}\n`);
    return;
  }

  const spawnImpl = options.spawnImpl || spawn;
  if (platform === "win32") {
    let child;
    try {
      child = spawnImpl(appPath, [], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
    } catch (e) {
      throw new Error(
        `无法打开 GUI：${errorReason(e)}\n  手动打开：${appPath}`,
      );
    }
    const err = await waitSpawn(child);
    if (err) {
      throw new Error(
        `无法打开 GUI：${err.message}\n  手动打开：${appPath}`,
      );
    }
    // 让 GUI 脱离启动器继续运行；不能等它退出，否则 npm 进程会一直被占用
    if (typeof child.unref === "function") child.unref();
    return;
  }

  let child;
  try {
    child = spawnImpl("open", [appPath], { stdio: "ignore" });
  } catch (e) {
    throw new Error(
      `无法打开 GUI：${errorReason(e)}\n  手动打开：open ${JSON.stringify(appPath)}`,
    );
  }
  const err = await waitSpawn(child);
  if (err) {
    throw new Error(
      `无法打开 GUI：${err.message}\n  手动打开：open ${JSON.stringify(appPath)}`,
    );
  }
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

function usage(kind, channel = "rs") {
  const bins = {
    cli: "reply9842 cli [参数...]",
    gui: "reply9842 [参数...]",
    server: "reply9842 server [参数...]",
  };
  const lines = [
    `reply9842 ${PKG.version} — RFC 9842 增量压缩隧道`,
    // Go 通道由 binaryVersion 锚定真实 Go release（@go 引导器的包版本与 Go
    // release 版本不必相等）；不提示的话用户会看到 0.8.0 却实际跑 0.7.3 的二进制
    ...(channel === "go" && binaryVersion() !== PKG.version
      ? [`Go 二进制版本: ${binaryVersion()}`]
      : []),
    "",
    `通道: ${channel === "rs"
      ? `rs（Rust 版，默认；https://github.com/${RS_RELEASE_REPO} 的 ${RS_TAG_PREFIX}* release）`
      : `go（Go 版；https://github.com/${REPO}）`}`,
    "",
    "用法:",
    `  ${bins[kind] || "reply9842 [参数...]"}`,
    "  reply9842                    # 打开 GUI（GUI 内含 daemon；darwin-arm64 / windows-amd64）",
    "  reply9842 cli [flags]        # 无界面隧道",
    "  reply9842 server [flags]     # 服务端",
    "  reply9842 gui                # 下载并打开 GUI（darwin-arm64 为 .app；windows-amd64 为 .exe）",
    "  reply9842 --go [cli|server|gui] [参数...]   # 改用 Go 版（等价 REPLY9842_CHANNEL=go）",
    "",
    "首次运行会从 GitHub Release 下载对应平台的二进制（8-17MB），",
    "GUI 以 zip 分发（macOS 解压为 .app，Windows 解压为 .exe）；缓存命中后不再重复下载。",
    "中断后再次运行会从断点续传（.part 落盘）。",
    "",
    "Rust 通道（默认）:",
    `  仓库: https://github.com/${RS_RELEASE_REPO}（公开仓库，tag 为 ${RS_TAG_PREFIX}<版本>）`,
    `  版本来源: ${RS_VERSION_ENV} > 本地缓存（1 小时）> gh CLI > GitHub Releases API（直连优先，再走镜像）> releases/latest 重定向 / Atom feed > ${RS_DEFAULT_VERSION}`,
    `  缓存路径: ${path.join(cacheRoot(), "rs", "<版本>")}`,
    "  GUI: 以 zip 分发（macOS 为 reply9842.app，Windows 为 reply9842.exe），",
    "       下载后安装到固定系统路径再启动：macOS /Applications/reply9842.app，",
    "       Windows %LOCALAPPDATA%\\Programs\\reply9842\\reply9842.exe（并注册开始菜单与 App Paths）；",
    "       仅 darwin-arm64 / windows-amd64 可用，且不接受额外参数。",
    "",
    "Go 通道（--go）:",
    `  仓库: https://github.com/${REPO}`,
    "  兼容旧版；npm 上对应 @go dist-tag（`npm i -g reply9842@go`）",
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

/**
 * 默认形态：有 GUI 产物就启动 GUI（GUI 内含 daemon），否则回退 CLI。
 * platform/arch 可注入，测试用它跑 darwin/linux 矩阵而不启动子进程。
 */
function defaultKind(channel = "rs", platform = process.platform, arch = process.arch) {
  return artifactName("gui", channel, platform, arch) ? "gui" : "cli";
}

/** 根据调用名或首参数决定 kind；无显式 kind 时按通道+平台选择默认形态 */
function resolveKind(argv, argv1 = process.argv[1], options = {}) {
  const invoked = path.basename(argv1 || "");
  if (invoked === "reply9842-gui") return { kind: "gui", args: argv };
  if (invoked === "reply9842-server") return { kind: "server", args: argv };
  if (argv.length > 0 && KINDS.includes(argv[0])) {
    return { kind: argv[0], args: argv.slice(1) };
  }
  const channel = options.channel || "rs";
  return {
    kind: defaultKind(channel, options.platform, options.arch),
    args: argv,
  };
}

/** 解析 REPLY9842_CHANNEL：返回 "rs" / "go" / null（未设置）；非法值抛错。 */
function channelFromEnv() {
  const raw = process.env[CHANNEL_ENV];
  if (raw == null || String(raw).trim() === "") return null;
  const value = String(raw).trim().toLowerCase();
  if (value === "rs" || value === "rust") return "rs";
  if (value === "go" || value === "golang") return "go";
  throw new Error(`${CHANNEL_ENV} 不支持 "${raw}"（可选 rs / go）`);
}

/**
 * 解析完整命令行，决定走 Rust 版（默认）还是 Go 版（--go）。
 *
 * 通道参数（--go / --rs，后者为兼容别名）只认第一个位置：底层二进制没有这些
 * flag，位置不对时盲目转发只会得到一句莫名其妙的 flag 报错，所以这里直接拦下
 * 并给可操作提示。
 *
 * 优先级：命令行 flag > REPLY9842_CHANNEL > 默认 rs。
 *
 * options.platform / options.arch 仅用于测试注入；默认取当前进程平台。
 */
function parseArgs(argv, argv1 = process.argv[1], options = {}) {
  const FLAGS = { "--go": "go", "--rs": "rs" };

  // --go=xxx / --rs=xxx 不是受支持的写法：底层二进制没有这些 flag，静默当普通
  // 参数转发只会得到一句莫名其妙的 flag 报错。
  for (const flag of Object.keys(FLAGS)) {
    const eq = argv.find((a) => typeof a === "string" && a.startsWith(`${flag}=`));
    if (eq) {
      return {
        error: `不支持 ${eq} 这种 = 形式，请写 ${flag}（如 reply9842 ${flag} cli）。`,
      };
    }
  }

  const flagIndex = argv.findIndex(
    (a) => typeof a === "string" && Object.prototype.hasOwnProperty.call(FLAGS, a),
  );
  let channel;
  let rest = argv;
  if (flagIndex !== -1) {
    const flag = argv[flagIndex];
    if (flagIndex !== 0) {
      return {
        error: `${flag} 必须放在第一个参数（如 reply9842 ${flag} cli），不会转发给二进制。`,
      };
    }
    rest = argv.slice(1);
    const second = rest.find(
      (a) => typeof a === "string" && Object.prototype.hasOwnProperty.call(FLAGS, a),
    );
    if (second) {
      return { error: `${flag} 必须放在第一个参数，且只能出现一次。` };
    }
    channel = FLAGS[flag];
  } else {
    try {
      channel = options.channel || channelFromEnv() || "rs";
    } catch (e) {
      return { error: e.message };
    }
  }

  const { kind, args } = resolveKind(rest, argv1, {
    channel,
    platform: options.platform,
    arch: options.arch,
  });
  if (channel === "rs" && kind === "gui") {
    // Rust GUI 目前没有 CLI 参数；启动器也没有可转发的 open 参数，直接拦下。
    // -h/--help 例外：主流程需要在下载前打印通道说明。
    const help = args.length === 1 && (args[0] === "-h" || args[0] === "--help");
    if (args.length > 0 && !help) {
      return {
        error:
          `Rust GUI 不接受参数（收到：${args.join(" ")}）。\n` +
          "  用法：reply9842 gui（或 reply9842 cli / reply9842 server）",
      };
    }
  }
  return { kind, args, channel };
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
  const channel = typeof options === "string" ? options : options.channel || "rs";
  const assets = options && typeof options === "object" ? options.assets : null;

  const name = artifactName(kind, channel);
  if (!name) {
    if (channel === "rs") {
      process.stderr.write(
        `reply9842: 当前平台（${process.platform}/${process.arch}）没有 Rust 版的 ${kind} 产物。\n` +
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
    `reply9842: 首次运行，下载 ${name}（v${version}${channel === "rs" ? "，Rust 版" : ""}）` +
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
  // 新版本二进制」，缓存按版本隔离。@go 引导器用 binaryVersion 锚定到已存在的
  // Go release；rs 通道（默认）按 rs 仓库自己的最新 release 解析。
  let version = binaryVersion();
  let rsInfo = null;
  if (channel === "rs") {
    rsInfo = await resolveRsVersion();
    version = rsInfo.version;
    // 版本发现降级时必须让用户看见：静默用默认/旧版本会让人误以为已是最新
    if (rsInfo.warning) process.stderr.write(rsInfo.warning + "\n");
  }

  // Rust GUI 需要先解压 zip（macOS 为 .app，Windows 为 .exe），再启动。
  // GUI 内部会启动 r9842-client kernel，所以这里只起一个进程。
  if (channel === "rs" && kind === "gui") {
    try {
      const payloadPath = await ensureRsGui(version, {
        assets: rsInfo ? rsInfo.assets : null,
      });
      const appPath = await installRsGui(payloadPath, version);
      await launchRsGui(appPath);
    } catch (e) {
      process.stderr.write(
        (e && e.formatted) || `reply9842: ${errorReason(e)}\n`,
      );
      process.exit(1);
    }
    return;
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
  CHANNEL_ENV,
  GUI_DRY_RUN_ENV,
  RS_API_TIMEOUT_MS,
  RS_CACHE_TTL_MS,
  RS_DEFAULT_VERSION,
  RS_FAILURE_TTL_MS,
  RS_GH_ARGS,
  RS_GH_TIMEOUT_MS,
  RS_GUI_ASSET,
  RS_GUI_ASSET_WINDOWS,
  RS_GUI_BUNDLE,
  RS_GUI_EXE,
  RS_RELEASES_API,
  RS_RELEASES_ATOM,
  RS_RELEASES_LATEST,
  RS_RELEASE_REPO,
  RS_TAG_PREFIX,
  RS_VERSION_ENV,
  artifactName,
  binaryPath,
  binaryVersion,
  cacheRoot,
  checksumsUrl,
  compareRsVersions,
  defaultKind,
  ensureBinary,
  ensureExecutable,
  ensureRsGui,
  extractZip,
  findRsGuiExe,
  goarch,
  goos,
  installRsGui,
  launchRsGui,
  main,
  parseArgs,
  releaseUrl,
  resolveKind,
  resolveRsVersion,
  rsDiscoveryUrls,
  rsDownloadFailed,
  rsGuiAppPath,
  rsGuiAsset,
  rsGuiDir,
  rsGuiUnsupportedMessage,
  rsGuiZipPath,
  rsInstallBase,
  rsInstalledAppPath,
  rsInstalledRoot,
  rsLatestPath,
  rsMissingArtifact,
  runCommand,
  usage,
  registerWindowsApp,
  windowsUninstallCommand,
  syncWindowsRunLoginItem,
  cleanupLegacyRsInstalls,
};

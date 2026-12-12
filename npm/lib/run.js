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
// Rust GUI 是 nsh 的 .app bundle，以 zip 分发；只有 Apple Silicon macOS 版本。
// zip 内顶层目录名固定，解压后按这个名字找 bundle。
const RS_GUI_ASSET = "gui-darwin-arm64.zip";
const RS_GUI_BUNDLE = "reply9842.app";
// 只打印解析到的 app 路径、不真的 open：手工烟测与 CI 用
const GUI_DRY_RUN_ENV = "REPLY9842_GUI_DRY_RUN";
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
 * 产物名，与 release.yml 的命名严格一致。
 *
 * platform/arch 可注入：默认 kind 选择与「非 darwin 平台报错」的测试需要
 * 在不启动子进程的情况下模拟其它平台。
 */
function artifactName(kind, channel = "go", platform = process.platform, arch = process.arch) {
  const o = goos(platform);
  const a = goarch(arch);
  // Rust GUI 是 .app bundle 的 zip，只有 darwin-arm64 有；其它平台显式返回 null
  if (channel === "rs" && kind === "gui") {
    return o === "darwin" && a === "arm64" ? RS_GUI_ASSET : null;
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
 *   <cacheRoot>/rs/<version>/gui/reply9842.app   解压后的 bundle（目录）
 *   <cacheRoot>/rs/<version>/gui-darwin-arm64.zip 原始 zip（失败可复用/排查）
 */
function rsGuiDir(version, root = cacheRoot()) {
  return path.join(root, "rs", version, "gui");
}

function rsGuiAppPath(version, root = cacheRoot()) {
  return path.join(rsGuiDir(version, root), RS_GUI_BUNDLE);
}

function rsGuiZipPath(version, root = cacheRoot()) {
  return path.join(root, "rs", version, RS_GUI_ASSET);
}

function binaryPath(kind, version, channel = "go", options = {}) {
  const root = options.cacheRoot || cacheRoot();
  // rs GUI 的「产物」是解压后的 .app 目录，不是单文件
  if (channel === "rs" && kind === "gui") {
    if (!artifactName("gui", "rs", options.platform, options.arch)) return null;
    return rsGuiAppPath(version, root);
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

// ---- Rust GUI（.app zip） ----

/** 已排版好的多行错误：main 直接打印，不再套 `reply9842: ` 前缀。 */
function cliError(message) {
  return Object.assign(new Error(message), { formatted: message });
}

/** 非 darwin-arm64 的明确报错；措辞固定，便于用户搜索与测试断言。 */
function rsGuiUnsupportedMessage(platform, arch) {
  return [
    `Rust GUI 目前只有 macOS 版本（darwin-arm64 / Apple Silicon），当前平台 ${platform}/${arch}。`,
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

/**
 * 解压 .app zip 到 dir。
 *
 * macOS 优先 `ditto -x -k`：保留 bundle 结构、符号链接与权限（codesign 依赖这些）。
 * ditto 失败（旧系统/损坏的中途状态）回退 `unzip -o`，清空目标后重来，避免半套
 * bundle 与 unzip 结果混在一起。
 */
async function extractZip(zipPath, dest, options = {}) {
  const platform = options.platform || process.platform;
  const run = options.run || runCommand;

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
  // 非 darwin 理论上到不了这里（ensureRsGui 已提前拒绝），保留 unzip 作为
  // 显式注入平台时的兜底路径。
  await run("unzip", ["-o", zipPath, "-d", dest]);
}

/**
 * 确保 Rust GUI 的 .app 已缓存：下载 zip → 解压到临时目录 → 原子 rename 成
 * `<cacheRoot>/rs/<version>/gui/reply9842.app`。返回 app 路径。
 *
 * 已存在且是目录直接复用（零网络、零解压）。fetchImpl / platform / arch /
 * cacheRoot / prefixes 可注入，测试零网络。
 */
async function ensureRsGui(version, options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const root = options.cacheRoot || cacheRoot();
  const name = artifactName("gui", "rs", platform, arch);
  if (!name) throw cliError(rsGuiUnsupportedMessage(platform, arch));

  const appPath = rsGuiAppPath(version, root);
  const existing = await fs.promises.stat(appPath).catch((e) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (existing) {
    if (existing.isDirectory()) return appPath;
    // 同名路径不是目录（上次解压残留的坏文件）：清掉重来
    await fs.promises.rm(appPath, { recursive: true, force: true });
  }

  // 已知 Release 资产列表且不含 zip：提前报缺产物，不做无谓下载
  const assets = options.assets;
  if (Array.isArray(assets) && assets.length > 0 && !assets.includes(name)) {
    throw cliError(rsMissingArtifact(name, version, assets));
  }

  const zipPath = rsGuiZipPath(version, root);
  const url = releaseUrl(version, name, "rs");
  const prefixes = options.prefixes || effectiveMirrors();
  const fetchImpl = options.fetchImpl;
  const versionDir = path.dirname(zipPath);
  await fs.promises.mkdir(versionDir, { recursive: true });

  process.stderr.write(
    `reply9842: 首次运行，下载 ${name}（v${version}，Rust 金丝雀版 GUI）\n`,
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
        "  下载完成后重新运行 reply9842 --rs，即可自动解压并打开。\n",
    );
  }

  // 解压到同卷临时目录再 rename：用户永远看不到半套 .app
  const tmpDir = await fs.promises.mkdtemp(path.join(versionDir, ".gui-extract-"));
  try {
    try {
      await extractZip(zipPath, tmpDir, { platform });
    } catch (e) {
      throw cliError(
        `解压 ${name} 失败：${e.message}\n` +
          `  可删除缓存后重试：${zipPath}\n`,
      );
    }

    const extracted = path.join(tmpDir, RS_GUI_BUNDLE);
    const st = await fs.promises.stat(extracted).catch(() => null);
    if (!st || !st.isDirectory()) {
      throw cliError(
        `解压 ${name} 后没有找到 ${RS_GUI_BUNDLE} 目录（${zipPath}）。\n` +
          "  zip 可能不完整；删除后重新运行即可重新下载。\n",
      );
    }

    await fs.promises.mkdir(path.dirname(appPath), { recursive: true });
    try {
      await fs.promises.rename(extracted, appPath);
    } catch (e) {
      // 并发启动时另一个进程可能已经解压完成：目录存在即视为成功
      const raced = await fs.promises.stat(appPath).catch(() => null);
      if (!raced || !raced.isDirectory()) throw e;
    }
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }

  process.stderr.write(`  已解压到 ${appPath}\n`);
  return appPath;
}

function envFlag(name) {
  const value = process.env[name];
  return value != null && /^(?:1|true|yes|on)$/i.test(String(value).trim());
}

/**
 * 用 `open` 打开 .app。spawn 成功即返回：open 会立刻退出，应用独立运行，
 * 不需要等它退出，也不需要转发信号。
 */
async function launchRsGui(appPath, options = {}) {
  const log = options.log || ((line) => process.stderr.write(line));
  const dryRun = options.dryRun !== undefined
    ? Boolean(options.dryRun)
    : envFlag(GUI_DRY_RUN_ENV);
  if (dryRun) {
    log(`reply9842: [dry-run] 将打开 ${appPath}\n`);
    return;
  }

  const spawnImpl = options.spawnImpl || spawn;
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

function usage(kind, channel = "go") {
  const bins = {
    cli: "reply9842 cli [参数...]",
    gui: "reply9842 [参数...]",
    server: "reply9842 server [参数...]",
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
    `  ${bins[kind] || "reply9842 [参数...]"}`,
    "  reply9842                    # 打开 GUI（GUI 内含 daemon；darwin/win32 可用）",
    "  reply9842 cli [flags]        # 无界面隧道",
    "  reply9842 server [flags]     # 服务端",
    "  reply9842 --rs [cli|server] [参数...]    # Rust 金丝雀版",
    "  reply9842 --rs               # darwin-arm64：打开 GUI；其它平台：CLI",
    "  reply9842 --rs gui           # 下载并打开 macOS .app（darwin-arm64）",
    "",
    "首次运行会从 GitHub Release 下载对应平台的二进制（8-17MB），",
    "GUI 是 .app bundle（zip，下载后解压到缓存）；缓存命中后不再重复下载。",
    "中断后再次运行会从断点续传（.part 落盘）。",
    "",
    "Rust 金丝雀通道（--rs）:",
    `  仓库: https://github.com/${RS_RELEASE_REPO}（tag 前缀 ${RS_TAG_PREFIX}）`,
    `  版本来源: ${RS_VERSION_ENV} > 本地缓存（1 小时）> GitHub Releases 列表 > ${RS_DEFAULT_VERSION}`,
    `  缓存路径: ${path.join(cacheRoot(), "rs", "<版本>")}`,
    "  注意: 金丝雀版允许破坏性变更；目前只有 darwin-arm64 产物",
    "  GUI: rs GUI 是 reply9842.app（zip 分发），下载并解压后用 open 启动；",
    "       仅 darwin-arm64 可用，且不接受额外参数。",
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
function defaultKind(channel = "go", platform = process.platform, arch = process.arch) {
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
  const channel = options.channel || "go";
  return {
    kind: defaultKind(channel, options.platform, options.arch),
    args: argv,
  };
}

/**
 * 解析完整命令行，决定走 Go 稳定版还是 --rs 金丝雀版。
 *
 * --rs 只认第一个位置：底层二进制没有这个 flag，位置不对时盲目转发只会得到
 * 一句莫名其妙的 Go flag 报错，所以这里直接拦下并给可操作提示。
 *
 * options.platform / options.arch 仅用于测试注入；默认取当前进程平台。
 */
function parseArgs(argv, argv1 = process.argv[1], options = {}) {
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
    const { kind, args } = resolveKind(argv, argv1, {
      channel: "go",
      platform: options.platform,
      arch: options.arch,
    });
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

  const { kind, args } = resolveKind(rest, argv1, {
    channel: "rs",
    platform: options.platform,
    arch: options.arch,
  });
  if (kind === "gui") {
    // Rust GUI 目前没有 CLI 参数；open 的 --args 也用不上，直接拦下。
    // -h/--help 例外：主流程需要在下载前打印通道说明。
    const help = args.length === 1 && (args[0] === "-h" || args[0] === "--help");
    if (args.length > 0 && !help) {
      return {
        error:
          `rs GUI 不接受参数（收到：${args.join(" ")}）。\n` +
          "  用法：reply9842 --rs gui",
      };
    }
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

  // Rust GUI 不是单文件：下载 .app zip、解压，再用 open 启动。
  // GUI 内部会启动 r9842-client kernel，所以这里只起一个进程。
  if (channel === "rs" && kind === "gui") {
    try {
      const appPath = await ensureRsGui(version, {
        assets: rsInfo ? rsInfo.assets : null,
      });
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
  GUI_DRY_RUN_ENV,
  RS_DEFAULT_VERSION,
  RS_GUI_ASSET,
  RS_GUI_BUNDLE,
  RS_RELEASE_REPO,
  RS_RELEASES_API,
  RS_TAG_PREFIX,
  RS_VERSION_ENV,
  artifactName,
  binaryPath,
  binaryVersion,
  cacheRoot,
  checksumsUrl,
  defaultKind,
  ensureBinary,
  ensureExecutable,
  ensureRsGui,
  extractZip,
  goarch,
  goos,
  launchRsGui,
  main,
  parseArgs,
  releaseUrl,
  resolveKind,
  resolveRsVersion,
  rsDownloadFailed,
  rsGuiAppPath,
  rsGuiDir,
  rsGuiUnsupportedMessage,
  rsGuiZipPath,
  rsLatestPath,
  rsMissingArtifact,
  runCommand,
  usage,
};

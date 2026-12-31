// Rust 通道（默认）与 Go 通道（--go）测试：全部注入 fetchImpl / now / 临时 cacheRoot，零网络。

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { spawnSync } = require("node:child_process");

const {
  CHANNEL_ENV,
  GUI_DRY_RUN_ENV,
  RS_DEFAULT_VERSION,
  RS_FAILURE_TTL_MS,
  RS_GH_ARGS,
  RS_GUI_ASSET,
  RS_GUI_ASSET_WINDOWS,
  RS_GUI_EXE,
  RS_RELEASE_REPO,
  RS_RELEASES_API,
  RS_RELEASES_ATOM,
  RS_RELEASES_LATEST,
  RS_TAG_PREFIX,
  RS_VERSION_ENV,
  artifactName,
  binaryPath,
  binaryVersion,
  cacheRoot,
  checksumsUrl,
  defaultKind,
  ensureRsGui,
  extractZip,
  installRsGui,
  launchRsGui,
  parseArgs,
  releaseUrl,
  resolveRsVersion,
  rsDownloadFailed,
  rsGuiAppPath,
  rsGuiAsset,
  rsGuiZipPath,
  rsInstalledAppPath,
  rsLatestPath,
  rsMissingArtifact,
} = require("../lib/run");
const PKG = require("../package.json");

const NOW = Date.parse("2026-12-11T00:00:00Z");
const HOUR = 60 * 60 * 1000;

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "reply9842-rs-"));
}

function rmDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

const DARWIN_ARM64 = { platform: "darwin", arch: "arm64" };
const WIN32_X64 = { platform: "win32", arch: "x64" };

/** 用 ditto 造一个与真实资产结构一致的小 zip：顶层 reply9842.app/。 */
function makeGuiZip(dir) {
  const staging = path.join(dir, "staging");
  const contents = path.join(staging, "reply9842.app", "Contents");
  fs.mkdirSync(contents, { recursive: true });
  fs.writeFileSync(path.join(contents, "Info.plist"), "<plist>reply9842</plist>\n");
  const zipPath = path.join(dir, RS_GUI_ASSET);
  const r = spawnSync("ditto", ["-c", "-k", "--keepParent", "reply9842.app", zipPath], {
    cwd: staging,
    encoding: "utf8",
  });
  assert.strictEqual(r.status, 0, `构造测试 zip 失败：${r.stderr || r.error}`);
  return zipPath;
}

/** 最小 Response 替身：下载器只用 status / headers.get / body / text。 */
function httpResponse({ status = 200, headers = {}, body = null, text } = {}) {
  const lower = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower.get(String(name).toLowerCase()) ?? null },
    body: body == null ? null : (async function* () { yield body; })(),
    text: async () => text,
  };
}

/** 记录 spawn 调用的假实现；spawn 成功用 nextTick 模拟。 */
function recordingSpawn(spawned) {
  return (cmd, args, options) => {
    spawned.push({ cmd, args, options });
    const child = new EventEmitter();
    process.nextTick(() => child.emit("spawn"));
    return child;
  };
}

/**
 * 假解压：记录命令，并在 tar 的目标目录里写入指定相对路径的 exe。
 * files 为空表示 zip 里没有 exe；传多个相对路径用来模拟「找到多个 exe」。
 */
function fakeExtractRun(calls, files = [RS_GUI_EXE]) {
  return async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd !== "tar") return;
    const dest = args[args.length - 1];
    for (const rel of files) {
      const file = path.join(dest, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "MZ fake reply9842");
    }
  };
}

/** 假 fetch：checksums 404（best-effort），zip 返回给定字节。 */
function winZipFetch(zipBytes, onFetch = () => {}) {
  return async (url) => {
    onFetch(url);
    if (url.endsWith("/SHA256SUMS.txt")) {
      return { ok: false, status: 404, text: async () => "" };
    }
    if (url.endsWith(`/${RS_GUI_ASSET_WINDOWS}`)) {
      return httpResponse({
        headers: { "content-length": zipBytes.length },
        body: zipBytes,
      });
    }
    throw new Error(`unexpected URL: ${url}`);
  };
}

function writeCache(root, data) {
  const file = rsLatestPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

function readCache(root) {
  return JSON.parse(fs.readFileSync(rsLatestPath(root), "utf8"));
}

/** 临时设置 REPLY9842_RS_VERSION，结束后恢复原值。 */
async function withEnv(value, fn) {
  const old = process.env[RS_VERSION_ENV];
  if (value === undefined) delete process.env[RS_VERSION_ENV];
  else process.env[RS_VERSION_ENV] = value;
  try {
    return await fn();
  } finally {
    if (old === undefined) delete process.env[RS_VERSION_ENV];
    else process.env[RS_VERSION_ENV] = old;
  }
}

function apiResponse(releases) {
  return {
    ok: true,
    status: 200,
    json: async () => releases,
  };
}

/** 假的 gh 调用：模拟未安装 / 退出非零，保证测试不碰本机 gh。 */
function noGh() {
  return { status: 1, stdout: "", stderr: "gh: command not found" };
}

/** 假的 gh 调用：模拟可执行文件不存在（spawnSync 的 error 形态）。 */
function missingGh() {
  return { error: Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }), stdout: "", stderr: "" };
}

function ghOk(releases) {
  return () => ({ status: 0, stdout: JSON.stringify(releases), stderr: "" });
}

function atomFeed(entries) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<feed xmlns="http://www.w3.org/2005/Atom">\n' +
    entries.join("\n") +
    "\n</feed>\n"
  );
}

function atomEntry(tag, href) {
  return (
    "<entry>" +
    `<title>${tag}</title>` +
    `<link rel="alternate" type="text/html" href="${href}"/>` +
    "</entry>"
  );
}

// ---- 参数解析 ----

test("--rs 在第一位：剥离后 kind/args 不变", () => {
  assert.deepStrictEqual(parseArgs(["--rs", "server", "-listen", "x"]), {
    kind: "server",
    args: ["-listen", "x"],
    channel: "rs",
  });
  // 显式 cli 后，后面的 flag 原样转发
  assert.deepStrictEqual(parseArgs(["--rs", "cli", "--cert", "c.pem"]), {
    kind: "cli",
    args: ["--cert", "c.pem"],
    channel: "rs",
  });
});

test("无通道 flag：默认走 Rust 通道", () => {
  assert.deepStrictEqual(parseArgs(["cli", "-h"]), {
    kind: "cli",
    args: ["-h"],
    channel: "rs",
  });
  assert.deepStrictEqual(parseArgs(["server", "x"]), {
    kind: "server",
    args: ["x"],
    channel: "rs",
  });
});

test("--go 在第一位：切到 Go 通道并剥离 flag", () => {
  assert.deepStrictEqual(parseArgs(["--go", "server", "-listen", "x"]), {
    kind: "server",
    args: ["-listen", "x"],
    channel: "go",
  });
  assert.deepStrictEqual(parseArgs(["--go", "cli", "--cert", "c.pem"]), {
    kind: "cli",
    args: ["--cert", "c.pem"],
    channel: "go",
  });
  assert.deepStrictEqual(parseArgs(["--go"], "reply9842", { platform: "darwin", arch: "arm64" }), {
    kind: "gui",
    args: [],
    channel: "go",
  });
});

test("--go 位置不对 / 重复 / = 形式 → 报错，不转发给二进制", () => {
  const late = parseArgs(["cli", "--go"]);
  assert.match(late.error, /第一个参数/);
  assert.strictEqual(late.channel, undefined);
  assert.match(parseArgs(["--go", "--go", "cli"]).error, /第一个参数/);
  assert.match(parseArgs(["--go", "--rs", "cli"]).error, /第一个参数/);
  assert.match(parseArgs(["--go=cli"]).error, /= 形式/);
});

test("--rs 出现在后面 → 报错，不盲目转发给底层二进制", () => {
  const r = parseArgs(["cli", "--rs"]);
  assert.match(r.error, /第一个参数/);
  assert.strictEqual(r.channel, undefined);
});

test("--rs 重复出现 → 报错", () => {
  assert.match(parseArgs(["--rs", "--rs", "cli"]).error, /第一个参数/);
});

test("--rs=cli 这种 = 形式 → 明确报错，不转发给二进制", () => {
  for (const argv of [["--rs=cli"], ["cli", "--rs=gui"]]) {
    const r = parseArgs(argv);
    assert.match(r.error, /= 形式/);
    assert.match(r.error, /--rs/);
    assert.strictEqual(r.channel, undefined);
  }
});

test("--rs gui / reply9842-gui --rs → 走 rs GUI 通道", () => {
  assert.deepStrictEqual(parseArgs(["--rs", "gui"]), {
    kind: "gui",
    args: [],
    channel: "rs",
  });
  assert.deepStrictEqual(parseArgs(["--rs"], "reply9842-gui"), {
    kind: "gui",
    args: [],
    channel: "rs",
  });
  // -h 例外：需要在下载前打印 rs 通道说明
  assert.deepStrictEqual(parseArgs(["--rs", "gui", "-h"]), {
    kind: "gui",
    args: ["-h"],
    channel: "rs",
  });
});

test("--rs gui 的多余参数 → 报错（Rust GUI 没有 CLI 参数）", () => {
  for (const argv of [["--rs", "gui", "--foo"], ["--rs", "gui", "-server", "x"], ["--rs", "--cert", "c.pem"]]) {
    const r = parseArgs(argv);
    assert.match(r.error, /Rust GUI 不接受参数/);
    assert.match(r.error, /reply9842 gui/);
    assert.strictEqual(r.channel, undefined);
  }
});

// ---- 默认 kind 选择矩阵 ----

test("默认 kind：go/darwin→gui，go/linux→cli，rs/darwin 与 rs/win32→gui，rs/linux→cli", () => {
  assert.strictEqual(defaultKind("go", "darwin", "arm64"), "gui");
  assert.strictEqual(defaultKind("go", "darwin", "x64"), "gui");
  assert.strictEqual(defaultKind("go", "win32", "x64"), "gui");
  assert.strictEqual(defaultKind("go", "linux", "x64"), "cli");
  assert.strictEqual(defaultKind("rs", "darwin", "arm64"), "gui");
  assert.strictEqual(defaultKind("rs", "darwin", "x64"), "cli");
  assert.strictEqual(defaultKind("rs", "win32", "x64"), "gui");
  assert.strictEqual(defaultKind("rs", "win32", "arm64"), "cli");
  assert.strictEqual(defaultKind("rs", "linux", "x64"), "cli");

  const opts = (platform, arch) => ({ platform, arch });
  assert.deepStrictEqual(parseArgs([], "reply9842", opts("darwin", "arm64")), {
    kind: "gui",
    args: [],
    channel: "rs",
  });
  assert.deepStrictEqual(parseArgs([], "reply9842", opts("linux", "x64")), {
    kind: "cli",
    args: [],
    channel: "rs",
  });
  assert.deepStrictEqual(parseArgs(["--go"], "reply9842", opts("darwin", "arm64")), {
    kind: "gui",
    args: [],
    channel: "go",
  });
  assert.deepStrictEqual(parseArgs(["--go"], "reply9842", opts("win32", "x64")), {
    kind: "gui",
    args: [],
    channel: "go",
  });
  assert.deepStrictEqual(parseArgs(["--go"], "reply9842", opts("linux", "x64")), {
    kind: "cli",
    args: [],
    channel: "go",
  });
  assert.deepStrictEqual(parseArgs(["--rs"], "reply9842", opts("darwin", "arm64")), {
    kind: "gui",
    args: [],
    channel: "rs",
  });
  assert.deepStrictEqual(parseArgs(["--rs"], "reply9842", opts("linux", "x64")), {
    kind: "cli",
    args: [],
    channel: "rs",
  });
});

test("REPLY9842_CHANNEL 环境变量：未设置默认 rs，go 切 Go，flag 优先于环境变量，非法值报错", async () => {
  const old = process.env[CHANNEL_ENV];
  try {
    const withChannel = (value, fn) => {
      if (value === undefined) delete process.env[CHANNEL_ENV];
      else process.env[CHANNEL_ENV] = value;
      return fn();
    };
    withChannel(undefined, () => {
      assert.deepStrictEqual(parseArgs(["cli"]), { kind: "cli", args: [], channel: "rs" });
    });
    withChannel("go", () => {
      assert.deepStrictEqual(parseArgs(["cli"]), { kind: "cli", args: [], channel: "go" });
      assert.deepStrictEqual(parseArgs(["--rs", "cli"]), { kind: "cli", args: [], channel: "rs" });
    });
    withChannel("rs", () => {
      assert.deepStrictEqual(parseArgs(["cli"]), { kind: "cli", args: [], channel: "rs" });
    });
    withChannel("rust", () => {
      assert.deepStrictEqual(parseArgs(["cli"]), { kind: "cli", args: [], channel: "rs" });
    });
    withChannel("bogus", () => {
      const r = parseArgs(["cli"]);
      assert.match(r.error, /REPLY9842_CHANNEL/);
      assert.match(r.error, /bogus/);
    });
    withChannel("go", () => {
      assert.match(parseArgs(["--go=cli"]).error, /= 形式/);
    });
  } finally {
    if (old === undefined) delete process.env[CHANNEL_ENV];
    else process.env[CHANNEL_ENV] = old;
  }
});

test("显式 cli/server/gui 覆盖默认 kind", () => {
  const darwin = { platform: "darwin", arch: "arm64" };
  assert.deepStrictEqual(parseArgs(["cli", "-server", "x"], "reply9842", darwin), {
    kind: "cli",
    args: ["-server", "x"],
    channel: "rs",
  });
  assert.deepStrictEqual(parseArgs(["--go", "server"], "reply9842", darwin), {
    kind: "server",
    args: [],
    channel: "go",
  });
  assert.deepStrictEqual(parseArgs(["gui"], "reply9842", darwin), {
    kind: "gui",
    args: [],
    channel: "rs",
  });
  assert.deepStrictEqual(parseArgs(["--rs", "cli", "-h"], "reply9842", darwin), {
    kind: "cli",
    args: ["-h"],
    channel: "rs",
  });
});

// ---- 缓存隔离 ----

test("rs 缓存路径含 /rs/，Go 路径保持原样", (t) => {
  const name = artifactName("cli", "go");
  if (!name) return t.skip("当前平台没有 cli 产物");
  const go = binaryPath("cli", "1.2.3", "go");
  const rs = binaryPath("cli", "0.1.0", "rs");
  assert.strictEqual(go, path.join(cacheRoot(), "1.2.3", name));
  assert.strictEqual(rs, path.join(cacheRoot(), "rs", "0.1.0", name));
  assert.ok(rs.includes(`${path.sep}rs${path.sep}`), "rs 必须单独一层，避免同名资产串包");
  assert.ok(!go.includes(`${path.sep}rs${path.sep}`), "Go 缓存路径不得混入 rs");
});

test("rs 通道的 gui 资产名：darwin-arm64 / windows-amd64，其它平台 null", () => {
  assert.strictEqual(RS_GUI_ASSET, "gui-darwin-arm64.zip");
  assert.strictEqual(RS_GUI_ASSET_WINDOWS, "gui-windows-amd64.zip");
  assert.strictEqual(rsGuiAsset("darwin", "arm64"), RS_GUI_ASSET);
  assert.strictEqual(rsGuiAsset("win32", "x64"), RS_GUI_ASSET_WINDOWS);
  assert.strictEqual(artifactName("gui", "rs", "darwin", "arm64"), "gui-darwin-arm64.zip");
  assert.strictEqual(artifactName("gui", "rs", "win32", "x64"), "gui-windows-amd64.zip");
  assert.strictEqual(artifactName("gui", "rs", "darwin", "x64"), null);
  assert.strictEqual(artifactName("gui", "rs", "win32", "arm64"), null);
  assert.strictEqual(artifactName("gui", "rs", "linux", "arm64"), null);
  // Go 通道的 GUI 命名不受影响
  assert.strictEqual(artifactName("gui", "go", "darwin", "arm64"), "gui-darwin-arm64");
  assert.strictEqual(artifactName("gui", "go", "win32", "x64"), "gui-windows-amd64.exe");
  assert.strictEqual(artifactName("gui", "go", "linux", "arm64"), null);
});

test("rs GUI 缓存路径：macOS 是 app 目录，Windows 是 exe（与 cli/server 同层隔离）", () => {
  const root = path.join("/tmp", "reply9842-cache");
  assert.strictEqual(
    rsGuiAppPath("0.2.4", root, "darwin"),
    path.join(root, "rs", "0.2.4", "gui", "reply9842.app"),
  );
  assert.strictEqual(
    rsGuiZipPath("0.2.4", root, "darwin", "arm64"),
    path.join(root, "rs", "0.2.4", "gui-darwin-arm64.zip"),
  );
  assert.strictEqual(
    binaryPath("gui", "0.2.4", "rs", { cacheRoot: root, ...DARWIN_ARM64 }),
    rsGuiAppPath("0.2.4", root, "darwin"),
  );
  assert.strictEqual(
    rsGuiAppPath("0.2.4", root, "win32"),
    path.join(root, "rs", "0.2.4", "gui", "reply9842.exe"),
  );
  assert.strictEqual(
    rsGuiZipPath("0.2.4", root, "win32", "x64"),
    path.join(root, "rs", "0.2.4", "gui-windows-amd64.zip"),
  );
  assert.strictEqual(
    binaryPath("gui", "0.2.4", "rs", { cacheRoot: root, ...WIN32_X64 }),
    rsGuiAppPath("0.2.4", root, "win32"),
  );
  assert.strictEqual(
    binaryPath("gui", "0.2.4", "rs", { cacheRoot: root, platform: "linux", arch: "x64" }),
    null,
  );
});

test("ensureRsGui：非 darwin-arm64 / windows-amd64 明确报「Rust GUI 目前只有 macOS 与 Windows 版本」且不联网", async () => {
  const dir = mkTmpDir();
  try {
    for (const [platform, arch] of [["linux", "x64"], ["win32", "arm64"], ["darwin", "x64"]]) {
      let fetched = 0;
      await assert.rejects(
        ensureRsGui("0.2.4", {
          cacheRoot: dir,
          platform,
          arch,
          fetchImpl: async () => {
            fetched++;
            throw new Error("不应联网");
          },
        }),
        /Rust GUI 目前只有 macOS 与 Windows 版本/,
        `${platform}/${arch} 必须明确拒绝`,
      );
      assert.strictEqual(fetched, 0, "平台不支持时不能发任何请求");
    }
  } finally {
    rmDir(dir);
  }
});

test("ensureRsGui：已有 .app 目录直接复用，零网络零解压", async () => {
  const dir = mkTmpDir();
  try {
    const appPath = rsGuiAppPath("0.2.4", dir, "darwin");
    const marker = path.join(appPath, "Contents", "Info.plist");
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, "<plist/>");

    let fetched = 0;
    const got = await ensureRsGui("0.2.4", {
      cacheRoot: dir,
      ...DARWIN_ARM64,
      prefixes: [""],
      fetchImpl: async () => {
        fetched++;
        throw new Error("缓存命中不应联网");
      },
    });
    assert.strictEqual(got, appPath);
    assert.strictEqual(fetched, 0);
    assert.ok(fs.existsSync(marker), "缓存命中不能破坏已有 bundle");
    assert.ok(!fs.existsSync(rsGuiZipPath("0.2.4", dir, "darwin", "arm64")), "缓存命中不应产生 zip");
  } finally {
    rmDir(dir);
  }
});

test("ensureRsGui：已知 assets 不含 gui zip → 报缺产物，不下载", async () => {
  const dir = mkTmpDir();
  try {
    let fetched = 0;
    await assert.rejects(
      ensureRsGui("0.2.4", {
        cacheRoot: dir,
        ...DARWIN_ARM64,
        assets: ["cli-darwin-arm64", "server-darwin-arm64"],
        prefixes: [""],
        fetchImpl: async () => {
          fetched++;
          throw new Error("不应联网");
        },
      }),
      /Rust 版 v0\.2\.4 没有 gui-darwin-arm64\.zip/,
    );
    assert.strictEqual(fetched, 0);
  } finally {
    rmDir(dir);
  }
});

test("ensureRsGui（windows）：tar 解压 → 定位 exe → 成品目录；二次调用零网络零解压", async () => {
  const dir = mkTmpDir();
  try {
    const calls = [];
    const zipBytes = Buffer.from("PK fake windows gui zip");
    let fetches = 0;
    const got = await ensureRsGui("0.2.4", {
      cacheRoot: dir,
      ...WIN32_X64,
      prefixes: [""],
      fetchImpl: winZipFetch(zipBytes, () => { fetches++; }),
      run: fakeExtractRun(calls),
    });

    const guiDir = path.join(dir, "rs", "0.2.4", "gui");
    assert.strictEqual(got, path.join(guiDir, RS_GUI_EXE));
    assert.ok(fs.statSync(got).isFile(), "成品目录里必须有 exe");
    assert.strictEqual(calls.length, 1, "只解压一次（tar）");
    assert.deepStrictEqual(calls[0].slice(0, 3), [
      "tar",
      "-xf",
      rsGuiZipPath("0.2.4", dir, "win32", "x64"),
    ]);
    assert.strictEqual(calls[0][3], "-C");
    assert.ok(
      calls[0][4].startsWith(path.join(dir, "rs", "0.2.4", ".gui-extract-")),
      "必须先解压到同卷临时目录",
    );
    assert.ok(
      fs.existsSync(rsGuiZipPath("0.2.4", dir, "win32", "x64")),
      "zip 应留作缓存",
    );
    assert.ok(
      !fs.readdirSync(path.join(dir, "rs", "0.2.4"))
        .some((n) => n.startsWith(".gui-extract-")),
      "临时解压目录必须清理",
    );

    const before = fetches;
    let runCalls = 0;
    const again = await ensureRsGui("0.2.4", {
      cacheRoot: dir,
      ...WIN32_X64,
      prefixes: [""],
      fetchImpl: async () => {
        fetches++;
        throw new Error("缓存命中不应联网");
      },
      run: async () => {
        runCalls++;
        throw new Error("缓存命中不应解压");
      },
    });
    assert.strictEqual(again, got);
    assert.strictEqual(fetches, before, "二次调用零网络");
    assert.strictEqual(runCalls, 0, "二次调用零解压");
  } finally {
    rmDir(dir);
  }
});

test("ensureRsGui（windows）：exe 在顶层子目录内也能定位，成品保留相对结构", async () => {
  const dir = mkTmpDir();
  try {
    const calls = [];
    const nested = path.join("reply9842-windows-amd64", RS_GUI_EXE);
    const got = await ensureRsGui("0.2.4", {
      cacheRoot: dir,
      ...WIN32_X64,
      prefixes: [""],
      fetchImpl: winZipFetch(Buffer.from("PK fake windows gui zip")),
      run: fakeExtractRun(calls, [nested]),
    });
    assert.strictEqual(
      got,
      path.join(dir, "rs", "0.2.4", "gui", "reply9842-windows-amd64", RS_GUI_EXE),
    );
    assert.ok(fs.existsSync(got), "子目录里的 exe 必须能从成品目录定位到");
  } finally {
    rmDir(dir);
  }
});

test("ensureRsGui（windows）：zip 里没有 exe → 报可操作错误并清理临时目录", async () => {
  const dir = mkTmpDir();
  try {
    const calls = [];
    await assert.rejects(
      ensureRsGui("0.2.4", {
        cacheRoot: dir,
        ...WIN32_X64,
        prefixes: [""],
        fetchImpl: winZipFetch(Buffer.from("PK fake empty zip")),
        run: fakeExtractRun(calls, []),
      }),
      /解压 gui-windows-amd64\.zip 后没有找到 reply9842\.exe/,
    );
    assert.deepStrictEqual(calls.map((c) => c[0]), ["tar"]);
    assert.ok(
      !fs.existsSync(path.join(dir, "rs", "0.2.4", "gui")),
      "失败时不能留下半成品 gui/",
    );
    assert.ok(
      !fs.readdirSync(path.join(dir, "rs", "0.2.4"))
        .some((n) => n.startsWith(".gui-extract-")),
      "临时解压目录必须清理",
    );
  } finally {
    rmDir(dir);
  }
});

test("ensureRsGui（windows）：找到多个 exe → 报错并列出候选", async () => {
  const dir = mkTmpDir();
  try {
    const calls = [];
    await assert.rejects(
      ensureRsGui("0.2.4", {
        cacheRoot: dir,
        ...WIN32_X64,
        prefixes: [""],
        fetchImpl: winZipFetch(Buffer.from("PK fake windows gui zip")),
        run: fakeExtractRun(calls, [RS_GUI_EXE, path.join("nested", RS_GUI_EXE)]),
      }),
      (e) => {
        assert.match(e.message, /找到多个 reply9842\.exe/);
        assert.match(e.message, /nested/);
        return true;
      },
    );
    assert.ok(
      !fs.existsSync(path.join(dir, "rs", "0.2.4", "gui")),
      "有歧义时不能把半成品 rename 成 gui/",
    );
  } finally {
    rmDir(dir);
  }
});

test("extractZip（windows）：tar 失败回退 PowerShell Expand-Archive，并转义单引号", async () => {
  const dir = mkTmpDir();
  try {
    const dest = path.join(dir, "out'put");
    const zip = path.join(dir, "gui'zip.zip");
    const calls = [];
    const run = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "tar") throw new Error("tar unavailable");
    };
    await extractZip(zip, dest, { platform: "win32", run });
    const quote = (s) => s.replace(/'/g, "''");
    assert.deepStrictEqual(calls, [
      ["tar", "-xf", zip, "-C", dest],
      [
        "powershell",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Expand-Archive -LiteralPath '${quote(zip)}' ` +
          `-DestinationPath '${quote(dest)}' -Force`,
      ],
    ]);
    assert.ok(fs.statSync(dest).isDirectory(), "回退前应重建目标目录");
  } finally {
    rmDir(dir);
  }
});

test(
  "ensureRsGui：下载 zip → 解压成 gui/reply9842.app（SHA256 校验）",
  { skip: process.platform !== "darwin" },
  async () => {
    const dir = mkTmpDir();
    try {
      const fixture = makeGuiZip(dir);
      const zipBytes = fs.readFileSync(fixture);
      const sha = crypto.createHash("sha256").update(zipBytes).digest("hex");
      const urls = [];
      const fetchImpl = async (url) => {
        urls.push(url);
        if (url.endsWith("/SHA256SUMS.txt")) {
          return { ok: true, status: 200, text: async () => `${sha}  ${RS_GUI_ASSET}\n` };
        }
        if (url.endsWith(`/${RS_GUI_ASSET}`)) {
          return httpResponse({
            headers: { "content-length": zipBytes.length },
            body: zipBytes,
          });
        }
        throw new Error(`unexpected URL: ${url}`);
      };

      const appPath = await ensureRsGui("0.2.4", {
        cacheRoot: dir,
        ...DARWIN_ARM64,
        prefixes: [""],
        fetchImpl,
      });

      assert.strictEqual(
        appPath,
        path.join(dir, "rs", "0.2.4", "gui", "reply9842.app"),
      );
      assert.ok(fs.statSync(appPath).isDirectory());
      assert.ok(
        fs.existsSync(path.join(appPath, "Contents", "Info.plist")),
        "bundle 结构必须完整保留",
      );
      assert.ok(
        fs.existsSync(rsGuiZipPath("0.2.4", dir, "darwin", "arm64")),
        "zip 应留作缓存",
      );
      assert.ok(urls.some((u) => u.endsWith(`/${RS_GUI_ASSET}`)));
      assert.ok(urls.some((u) => u.endsWith("/SHA256SUMS.txt")));
      assert.ok(!fs.readdirSync(path.join(dir, "rs", "0.2.4")).some((n) => n.startsWith(".gui-extract-")),
        "临时解压目录必须清理");
    } finally {
      rmDir(dir);
    }
  },
);

test("extractZip：ditto 失败回退 unzip -o（先清空半成品目录）", async () => {
  const dir = mkTmpDir();
  try {
    const dest = path.join(dir, "out");
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "half-bundle"), "x");
    const calls = [];
    const run = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "ditto") throw new Error("ditto failed");
    };

    await extractZip("/tmp/gui.zip", dest, { platform: "darwin", run });

    assert.deepStrictEqual(calls, [
      ["ditto", "-x", "-k", "/tmp/gui.zip", dest],
      ["unzip", "-o", "/tmp/gui.zip", "-d", dest],
    ]);
    assert.ok(fs.statSync(dest).isDirectory(), "回退前应重建目标目录");
    assert.ok(!fs.existsSync(path.join(dest, "half-bundle")), "半成品必须清掉");
  } finally {
    rmDir(dir);
  }
});

test("launchRsGui（darwin）：spawn open <app>，等 spawn 成功即返回", async () => {
  const spawned = [];
  await launchRsGui("/tmp/reply9842.app", {
    platform: "darwin",
    spawnImpl: recordingSpawn(spawned),
  });
  assert.deepStrictEqual(spawned, [
    { cmd: "open", args: ["/tmp/reply9842.app"], options: { stdio: "ignore" } },
  ]);
});

test("launchRsGui（darwin）：dry-run 只打印解析到的 app 路径，不 spawn", async () => {
  const spawned = [];
  const lines = [];
  await launchRsGui("/tmp/reply9842.app", {
    platform: "darwin",
    spawnImpl: recordingSpawn(spawned),
    dryRun: true,
    log: (line) => lines.push(line),
  });
  assert.strictEqual(spawned.length, 0);
  assert.match(lines.join(""), /\[dry-run\] 将打开 \/tmp\/reply9842\.app/);
});

test("launchRsGui（windows）：detached spawn exe 并 unref，不经过 open", async () => {
  const spawned = [];
  let unrefs = 0;
  const exe = "C:\\Users\\me\\AppData\\Local\\reply9842\\rs\\0.2.4\\gui\\reply9842.exe";
  const spawnImpl = (cmd, args, options) => {
    spawned.push({ cmd, args, options });
    const child = new EventEmitter();
    child.unref = () => { unrefs++; };
    process.nextTick(() => child.emit("spawn"));
    return child;
  };
  await launchRsGui(exe, { platform: "win32", spawnImpl });
  assert.deepStrictEqual(spawned, [{
    cmd: exe,
    args: [],
    options: { detached: true, stdio: "ignore", windowsHide: false },
  }]);
  assert.strictEqual(unrefs, 1, "GUI 必须脱离启动器进程");
});

test("launchRsGui（windows）：spawn 失败报错并给出手动打开路径", async () => {
  const exe = "C:\\cache\\reply9842.exe";
  const spawnImpl = (cmd, args, options) => {
    const child = new EventEmitter();
    process.nextTick(() => {
      child.emit("error", Object.assign(new Error("EACCES"), { code: "EACCES" }));
    });
    return child;
  };
  await assert.rejects(
    launchRsGui(exe, { platform: "win32", spawnImpl }),
    (e) => {
      assert.match(e.message, /无法打开 GUI：EACCES/);
      assert.ok(e.message.includes(exe), "必须给出手动打开路径");
      return true;
    },
  );
});

test("launchRsGui（windows）：dry-run 只打印 exe 路径，不 spawn", async () => {
  const spawned = [];
  const lines = [];
  const exe = "C:\\cache\\reply9842.exe";
  await launchRsGui(exe, {
    platform: "win32",
    spawnImpl: recordingSpawn(spawned),
    dryRun: true,
    log: (line) => lines.push(line),
  });
  assert.strictEqual(spawned.length, 0);
  assert.match(lines.join(""), /\[dry-run\] 将打开 .*reply9842\.exe/);
});

test(
  "CLI 集成：--rs 裸跑（darwin-arm64）默认 GUI；dry-run 不 open",
  { skip: process.platform !== "darwin" || process.arch !== "arm64" },
  () => {
    const dir = mkTmpDir();
    try {
      const root = path.join(dir, "reply9842");
      const appPath = rsGuiAppPath("0.2.4", root);
      fs.mkdirSync(appPath, { recursive: true });
      const bin = path.join(__dirname, "..", "bin", "reply9842.js");
      const r = spawnSync(process.execPath, [bin, "--rs"], {
        encoding: "utf8",
        env: {
          ...process.env,
          XDG_CACHE_HOME: dir,
          REPLY9842_APPLICATIONS_DIR: path.join(dir, "Applications"),
          [RS_VERSION_ENV]: "0.2.4",
          [GUI_DRY_RUN_ENV]: "1",
        },
      });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.match(r.stderr, /\[dry-run\] 将安装到 /);
      assert.ok(r.stderr.includes(path.join(dir, "Applications", "reply9842.app")), "应打印固定安装路径");
    } finally {
      rmDir(dir);
    }
  },
);

test(
  "CLI 集成：--rs gui -h 显示「下载并打开 GUI（darwin-arm64 为 .app；windows-amd64 为 .exe）」",
  { skip: process.platform !== "darwin" || process.arch !== "arm64" },
  () => {
    const dir = mkTmpDir();
    try {
      const bin = path.join(__dirname, "..", "bin", "reply9842.js");
      const r = spawnSync(process.execPath, [bin, "--rs", "gui", "-h"], {
        encoding: "utf8",
        env: { ...process.env, XDG_CACHE_HOME: dir },
      });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.match(r.stderr, /下载并打开 GUI（darwin-arm64 为 \.app；windows-amd64 为 \.exe）/);
      assert.match(r.stderr, /reply9842 gui\s+# 下载并打开 GUI（darwin-arm64 为 \.app；windows-amd64 为 \.exe）/);
    } finally {
      rmDir(dir);
    }
  },
);

test(
  "CLI 集成：--go 无参启动 Go GUI（darwin 上不再默认 CLI）",
  { skip: process.platform !== "darwin" || !["x64", "arm64"].includes(process.arch) },
  () => {
    const dir = mkTmpDir();
    try {
      const name = artifactName("gui", "go");
      assert.ok(name, "darwin 必须有 GUI 产物");
      const binPath = path.join(dir, "reply9842", binaryVersion(), name);
      fs.mkdirSync(path.dirname(binPath), { recursive: true });
      fs.writeFileSync(binPath, "#!/bin/sh\necho GUI_OK\n");
      fs.chmodSync(binPath, 0o755);

      const r = spawnSync(
        process.execPath,
        [path.join(__dirname, "..", "bin", "reply9842.js"), "--go"],
        {
          encoding: "utf8",
          env: { ...process.env, XDG_CACHE_HOME: dir, [CHANNEL_ENV]: undefined },
        },
      );
      assert.strictEqual(r.status, 0, r.stderr);
      assert.match(r.stdout, /GUI_OK/, "--go 无参必须执行 Go GUI，而不是 CLI");
    } finally {
      rmDir(dir);
    }
  },
);

test("rs 下载/校验 URL 直连 rs 仓库的 v<version> tag，Go 通道仍用本仓库 v<version>", () => {
  assert.strictEqual(RS_RELEASE_REPO, "jixoai/reply9842-rs");
  assert.strictEqual(RS_TAG_PREFIX, "v");
  assert.strictEqual(
    RS_RELEASES_API,
    "https://api.github.com/repos/jixoai/reply9842-rs/releases?per_page=100",
  );
  assert.match(RS_RELEASES_API, /\?per_page=100$/, "必须一次拿够 release，避免翻页漏掉更早的 v*");
  assert.strictEqual(
    releaseUrl("0.1.0", "cli-darwin-arm64", "rs"),
    "https://github.com/jixoai/reply9842-rs/releases/download/v0.1.0/cli-darwin-arm64",
  );
  assert.strictEqual(
    checksumsUrl("0.1.0", "rs"),
    "https://github.com/jixoai/reply9842-rs/releases/download/v0.1.0/SHA256SUMS.txt",
  );
  assert.strictEqual(
    releaseUrl("0.7.3", "cli-darwin-arm64", "go"),
    "https://github.com/jixoai/reply9842/releases/download/v0.7.3/cli-darwin-arm64",
  );
  assert.strictEqual(
    checksumsUrl("0.7.3", "go"),
    "https://github.com/jixoai/reply9842/releases/download/v0.7.3/SHA256SUMS.txt",
  );
});

// ---- 固定路径安装（OS 应用） ----

test("rsInstalledAppPath：固定且不含版本号的系统应用路径", () => {
  assert.strictEqual(
    rsInstalledAppPath({ platform: "darwin" }),
    "/Applications/reply9842.app",
  );
  assert.strictEqual(
    rsInstalledAppPath({
      platform: "win32",
      env: { LOCALAPPDATA: path.join("/Users", "me", "AppData", "Local") },
    }),
    path.join("/Users", "me", "AppData", "Local", "Programs", "reply9842", "reply9842.exe"),
  );
  // 目标路径与 version 无关：升级不能换目录。
  assert.strictEqual(rsInstalledAppPath({ platform: "darwin", version: "0.2.16" }), rsInstalledAppPath({ platform: "darwin" }));
});

test("installRsGui（darwin）：安装到 Applications 固定路径，结构完整且可执行", async () => {
  const dir = mkTmpDir();
  try {
    const apps = path.join(dir, "Applications");
    const payload = path.join(dir, "cache");
    const bundle = path.join(payload, "reply9842.app");
    const appJson = JSON.stringify({ id: "com.jixoai.reply9842", version: "1.0.8" });
    fs.mkdirSync(path.join(bundle, "Contents", "Resources", "nsh"), { recursive: true });
    fs.mkdirSync(path.join(bundle, "Contents", "MacOS"), { recursive: true });
    fs.writeFileSync(path.join(bundle, "Contents", "Resources", "nsh", "app.json"), appJson);
    const exe = path.join(bundle, "Contents", "MacOS", "reply9842");
    fs.writeFileSync(exe, "#!/bin/sh\n");
    fs.chmodSync(exe, 0o644);
    const lines = [];
    const got = await installRsGui(bundle, "0.2.16", {
      platform: "darwin",
      applicationsDir: apps,
      log: (l) => lines.push(l),
    });
    assert.strictEqual(got, path.join(apps, "reply9842.app"));
    assert.ok(fs.statSync(path.join(got, "Contents", "Resources", "nsh", "app.json")).isFile());
    assert.strictEqual(fs.statSync(path.join(got, "Contents", "MacOS", "reply9842")).mode & 0o111, 0o111);
    assert.ok(lines.some((l) => l.includes("已安装到")));
  } finally {
    rmDir(dir);
  }
});

test("installRsGui（darwin）：同版本或旧版不降级，升级原地替换 Contents 并保留 .app 目录", async () => {
  const dir = mkTmpDir();
  try {
    const apps = path.join(dir, "Applications");
    const makePayload = (version, marker) => {
      const bundle = path.join(dir, `cache-${version}`);
      const nsh = path.join(bundle, "reply9842.app", "Contents", "Resources", "nsh");
      fs.mkdirSync(path.join(bundle, "reply9842.app", "Contents", "MacOS"), { recursive: true });
      fs.mkdirSync(nsh, { recursive: true });
      fs.writeFileSync(path.join(nsh, "app.json"), JSON.stringify({ id: "com.jixoai.reply9842", version }));
      fs.writeFileSync(path.join(nsh, marker), marker);
      fs.writeFileSync(path.join(bundle, "reply9842.app", "Contents", "MacOS", "reply9842"), "x");
      return path.join(bundle, "reply9842.app");
    };
    const oldPayload = makePayload("1.0.7", "old");
    const newPayload = makePayload("1.0.8", "new");
    const target = await installRsGui(oldPayload, "0.2.16", { platform: "darwin", applicationsDir: apps });
    const beforeIno = fs.statSync(target).ino;
    const upgradeOpts = {
      platform: "darwin",
      applicationsDir: apps,
      run: async () => { throw new Error("not running"); },
      sleep: async () => {},
    };
    const upgraded = await installRsGui(newPayload, "0.2.16", upgradeOpts);
    assert.strictEqual(upgraded, target);
    assert.strictEqual(fs.statSync(target).ino, beforeIno, ".app 目录本身应保留（Dock/Launch Services 身份）");
    assert.ok(fs.existsSync(path.join(target, "Contents", "Resources", "nsh", "new")));
    assert.ok(!fs.existsSync(path.join(target, "Contents", "Resources", "nsh", "old")));
    // 用旧 payload 再装：不应把已安装的新版本降级回去。
    await installRsGui(oldPayload, "0.2.16", upgradeOpts);
    assert.ok(fs.existsSync(path.join(target, "Contents", "Resources", "nsh", "new")));
    assert.ok(!fs.existsSync(path.join(target, "Contents", "Resources", "nsh", "old")));
  } finally {
    rmDir(dir);
  }
});

test("installRsGui（windows）：安装到 LOCALAPPDATA/Programs/reply9842 并注册快捷方式与 App Paths", async () => {
  const dir = mkTmpDir();
  try {
    const local = path.join(dir, "LocalAppData");
    const appdata = path.join(dir, "RoamingAppData");
    const payloadRoot = path.join(dir, "cache", "gui");
    fs.mkdirSync(path.join(payloadRoot, "nsh"), { recursive: true });
    fs.writeFileSync(path.join(payloadRoot, "nsh", "app.json"), JSON.stringify({ id: "com.jixoai.reply9842", version: "1.0.8" }));
    fs.writeFileSync(path.join(payloadRoot, "nsh", "icon.ico"), "ico");
    const payloadExe = path.join(payloadRoot, "reply9842.exe");
    fs.writeFileSync(payloadExe, "MZ fake");
    const calls = [];
    const got = await installRsGui(payloadExe, "0.2.16", {
      platform: "win32",
      env: { LOCALAPPDATA: local, APPDATA: appdata },
      run: async (cmd, args) => { calls.push([cmd, ...args]); },
      log: () => {},
    });
    const expectedRoot = path.join(local, "Programs", "reply9842");
    assert.strictEqual(got, path.join(expectedRoot, "reply9842.exe"));
    assert.ok(fs.existsSync(path.join(expectedRoot, "nsh", "app.json")));
    const lnk = path.join(appdata, "Microsoft", "Windows", "Start Menu", "Programs", "reply9842.lnk");
    assert.ok(fs.existsSync(path.dirname(lnk)));
    const ps = calls.find((c) => c[0] === "powershell");
    assert.ok(ps, "应创建开始菜单快捷方式");
    const script = ps.join(" ");
    assert.ok(script.includes(lnk), "快捷方式路径应传给 PowerShell");
    assert.ok(script.includes(got), "快捷方式目标应指向安装后的 exe");
    const regs = calls.filter((c) => c[0] === "reg");
    const appPathRegs = regs.filter((c) => c.join(" ").includes("App Paths\\reply9842.exe"));
    const uninstallRegs = regs.filter((c) => c.join(" ").includes("Uninstall\\com.jixoai.reply9842"));
    assert.strictEqual(appPathRegs.length, 2);
    assert.ok(appPathRegs[0].join(" ").includes(got));
    assert.equal(uninstallRegs.length, 8, "应写入应用列表卸载项");
    const fields = uninstallRegs.map((c) => c[4]).join(" ");
    for (const field of ["DisplayName", "DisplayVersion", "Publisher", "InstallLocation", "DisplayIcon", "UninstallString", "NoModify", "NoRepair"]) {
      assert.ok(fields.includes(field), `缺少 ${field}`);
    }
    assert.ok(uninstallRegs.some((c) => c.join(" ").includes("EncodedCommand")), "卸载命令应为无引号问题的 EncodedCommand");
    assert.ok(
      uninstallRegs.some((c) => c.includes("InstallLocation") && c.join(" ").includes(expectedRoot)),
      "卸载项应记录固定安装路径",
    );
    const uninstallArg = uninstallRegs.find((c) => c.join(" ").includes("EncodedCommand")).find((a) => a.includes("EncodedCommand"));
    const decoded = Buffer.from(uninstallArg.split(" ").pop(), "base64").toString("utf16le");
    assert.ok(decoded.includes(expectedRoot), "卸载脚本应删除固定安装目录");
    assert.ok(decoded.includes("App Paths\\reply9842.exe"), "卸载脚本应清理 App Paths");
    assert.ok(decoded.includes("Uninstall\\com.jixoai.reply9842"), "卸载脚本应清理应用列表项");
  } finally {
    rmDir(dir);
  }
});

test("installRsGui（windows）：升级原地替换且同版本不重复拷贝", async () => {
  const dir = mkTmpDir();
  try {
    const local = path.join(dir, "LocalAppData");
    const appdata = path.join(dir, "RoamingAppData");
    const makePayload = (version, marker) => {
      const root = path.join(dir, `cache-${version}`);
      fs.mkdirSync(path.join(root, "nsh"), { recursive: true });
      fs.writeFileSync(path.join(root, "nsh", "app.json"), JSON.stringify({ id: "com.jixoai.reply9842", version }));
      fs.writeFileSync(path.join(root, "nsh", marker), marker);
      fs.writeFileSync(path.join(root, "reply9842.exe"), "MZ " + version);
      return path.join(root, "reply9842.exe");
    };
    const oldExe = makePayload("1.0.7", "old");
    const newExe = makePayload("1.0.8", "new");
    const opts = {
      platform: "win32",
      env: { LOCALAPPDATA: local, APPDATA: appdata },
      run: async () => {},
      sleep: async () => {},
      log: () => {},
    };
    const target = await installRsGui(oldExe, "0.2.16", opts);
    await installRsGui(newExe, "0.2.16", opts);
    const root = path.dirname(target);
    assert.ok(fs.existsSync(path.join(root, "nsh", "new")));
    assert.ok(!fs.existsSync(path.join(root, "nsh", "old")));
    // Same version: target file untouched (no rewrite) but registration still happens.
    let rewrites = 0;
    const before = fs.readFileSync(target);
    const sameOpts = { ...opts, run: async (cmd) => { if (cmd === "reg") rewrites++; } };
    await installRsGui(newExe, "0.2.16", sameOpts);
    assert.deepStrictEqual(fs.readFileSync(target), before);
    assert.ok(rewrites >= 1, "命中已安装版本时仍应确保注册存在");
  } finally {
    rmDir(dir);
  }
});

test("installRsGui：dry-run 只报告目标路径，不写盘", async () => {
  const dir = mkTmpDir();
  try {
    const lines = [];
    const apps = path.join(dir, "Applications");
    const got = await installRsGui(path.join(dir, "source.app"), "0.2.16", {
      platform: "darwin",
      applicationsDir: apps,
      dryRun: true,
      log: (l) => lines.push(l),
    });
    assert.strictEqual(got, path.join(apps, "reply9842.app"));
    assert.match(lines.join(""), /\[dry-run\] 将安装到 .*reply9842\.app/);
    assert.ok(!fs.existsSync(apps));
  } finally {
    rmDir(dir);
  }
});

// ---- 兜底版本 ----

test("RS_DEFAULT_VERSION 与 rs 仓库真实存在的 v0.2.16 对齐", () => {
  // 兜底版本只在「API 不可达且无缓存」时生效，国内这条路径会长期存在：
  // 钉在旧版会让用户永远下载到旧二进制，所以必须跟着金丝雀版本推进。
  assert.strictEqual(RS_DEFAULT_VERSION, "0.2.16");
  assert.strictEqual(
    releaseUrl(RS_DEFAULT_VERSION, "cli-darwin-arm64", "rs"),
    "https://github.com/jixoai/reply9842-rs/releases/download/v0.2.16/cli-darwin-arm64",
  );
});

// ---- binaryVersion ----

test("binaryVersion：无字段跟随包版本，有字段用锚定值", () => {
  const had = Object.prototype.hasOwnProperty.call(PKG, "binaryVersion");
  const old = PKG.binaryVersion;
  try {
    delete PKG.binaryVersion;
    assert.strictEqual(binaryVersion(), PKG.version);
    PKG.binaryVersion = "0.7.3";
    assert.strictEqual(binaryVersion(), "0.7.3");
  } finally {
    if (had) PKG.binaryVersion = old;
    else delete PKG.binaryVersion;
  }
});

// ---- resolveRsVersion ----

test("REPLY9842_RS_VERSION 优先：接受裸版本/v-/rs-v- 三种写法且不发请求", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "9.9.9",
      assets: ["cli-darwin-arm64"],
      checkedAt: NOW,
      source: "github",
    });
    let calls = 0;
    let ghCalls = 0;
    for (const input of ["0.3.0", "v0.3.0", "rs-v0.3.0"]) {
      await withEnv(input, async () => {
        const r = await resolveRsVersion({
          cacheRoot: dir,
          now: () => NOW,
          ghRunner: () => {
            ghCalls++;
            throw new Error("不应调用 gh");
          },
          fetchImpl: async () => {
            calls++;
            throw new Error("不应发请求");
          },
        });
        assert.strictEqual(r.version, "0.3.0", `${input} 应归一化成裸版本号`);
        assert.strictEqual(r.assets, null, "环境变量不提供 Release 元数据");
        assert.strictEqual(r.warning, undefined, "env 钉版本是正常路径，不打印 warning");
      });
    }
    assert.strictEqual(calls, 0);
    assert.strictEqual(ghCalls, 0, "环境变量覆盖优先于 gh CLI");
  } finally {
    rmDir(dir);
  }
});

test("缓存未过期：直接命中，不发请求", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "0.2.16",
      assets: ["cli-darwin-arm64", "server-darwin-arm64"],
      checkedAt: NOW - 60_000,
      source: "github",
    });
    let calls = 0;
    let ghCalls = 0;
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner: () => {
          ghCalls++;
          throw new Error("不应调用 gh");
        },
        fetchImpl: async () => {
          calls++;
          throw new Error("不应发请求");
        },
      });
      assert.strictEqual(r.version, "0.2.16");
      assert.deepStrictEqual(r.assets, ["cli-darwin-arm64", "server-darwin-arm64"]);
      assert.strictEqual(r.warning, undefined, "新鲜缓存命中是正常路径，不打印 warning");
    });
    assert.strictEqual(calls, 0);
    assert.strictEqual(ghCalls, 0);
  } finally {
    rmDir(dir);
  }
});

test("API 成功：只认 v* 前缀，取最新非 draft（prerelease 允许）并写缓存", async () => {
  const dir = mkTmpDir();
  const calls = [];
  try {
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner: noGh,
        env: {},
        fetchImpl: async (url, init) => {
          calls.push({ url, init });
          return apiResponse([
            // 历史镜像 tag 在前且非 draft：首字符不是 v，必须被前缀过滤掉
            { draft: false, tag_name: "rs-v9.9.9", assets: [{ name: "cli-linux-amd64" }] },
            { draft: true, tag_name: "v0.9.9", assets: [{ name: "cli-linux-amd64" }] },
            {
              draft: false,
              prerelease: true,
              tag_name: "v0.1.0",
              assets: [
                { name: "cli-darwin-arm64" },
                { name: "server-darwin-arm64" },
                { name: "../../evil" }, // 非法名称必须被丢弃
                { name: "" },
                null,
              ],
            },
          ]);
        },
      });
      assert.strictEqual(r.version, "0.1.0", "API tag 的 v 前缀必须被剥掉");
      assert.deepStrictEqual(r.assets, ["cli-darwin-arm64", "server-darwin-arm64"]);
      assert.strictEqual(r.warning, undefined, "正常路径不打印 warning");
    });

    assert.strictEqual(calls.length, 1, "直连成功不应再走镜像");
    assert.strictEqual(calls[0].url, RS_RELEASES_API);
    assert.strictEqual(calls[0].init.headers.Accept, "application/vnd.github+json");
    assert.ok(calls[0].init.headers["User-Agent"], "GitHub API 要求 User-Agent");
    assert.ok(calls[0].init.signal, "必须带超时 AbortSignal");

    const cached = readCache(dir);
    assert.strictEqual(cached.version, "0.1.0");
    assert.deepStrictEqual(cached.assets, ["cli-darwin-arm64", "server-darwin-arm64"]);
    assert.strictEqual(cached.checkedAt, NOW);
    assert.strictEqual(cached.source, "github");
  } finally {
    rmDir(dir);
  }
});

test("API 失败 + 过期缓存（>= 默认版本）：继续用旧值并给出 warning，checkedAt 只按失败短 TTL 保鲜", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "0.2.16",
      assets: ["cli-darwin-arm64"],
      checkedAt: NOW - 2 * HOUR,
      source: "github",
    });
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner: noGh,
        env: {},
        fetchImpl: async () => {
          throw new Error("api.github.com timeout");
        },
      });
      assert.strictEqual(r.version, "0.2.16");
      assert.deepStrictEqual(r.assets, ["cli-darwin-arm64"]);
      assert.strictEqual(r.source, "github");
      assert.match(r.warning, /^reply9842: 版本发现失败，沿用缓存 v0\.2\.16/);
      assert.match(r.warning, /可能不是最新/);

      // 失败也只缓存一个短 TTL：不能把旧缓存继续当成 1 小时的「新鲜」结果
      const cached = readCache(dir);
      assert.strictEqual(cached.checkedAt, NOW);
      assert.strictEqual(cached.version, "0.2.16");
      assert.strictEqual(cached.source, "github");
      assert.deepStrictEqual(cached.assets, ["cli-darwin-arm64"]);
    });
  } finally {
    rmDir(dir);
  }
});

test("API 失败 + 无缓存 → version = 0.2.9，写 fallback 缓存，短 TTL 内不再等网络", async () => {
  const dir = mkTmpDir();
  try {
    await withEnv(undefined, async () => {
      let calls = 0;
      const failed = async () => {
        calls++;
        throw new Error("network down");
      };

      const first = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner: noGh,
        env: {},
        fetchImpl: failed,
      });
      assert.strictEqual(first.version, RS_DEFAULT_VERSION);
      // 写死字面量：兜底版本必须与 rs 仓库真实存在的 v* tag 对齐，
      // 只跟着常量走的话，常量被改回旧版测试依然全绿。
      assert.strictEqual(first.version, "0.2.16");
      assert.match(first.warning, /^reply9842: 无法获取 Rust 版的最新版本（network down）/);
      assert.match(first.warning, new RegExp(`默认 v${RS_DEFAULT_VERSION.replace(/\./g, "\\.")}`));
      assert.match(first.warning, /默认 v0\.2\.16/);
      assert.match(first.warning, /REPLY9842_RS_VERSION 指定/);
      assert.ok(calls >= 1, "必须至少尝试一次 API 发现");

      const cached = readCache(dir);
      assert.strictEqual(cached.version, RS_DEFAULT_VERSION);
      assert.strictEqual(cached.version, "0.2.16");
      assert.strictEqual(cached.source, "fallback");
      assert.strictEqual(cached.checkedAt, NOW);

      // 失败缓存只在短 TTL 内命中，不重新等整条发现链
      const callsBefore = calls;
      const second = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW + 1000,
        ghRunner: noGh,
        env: {},
        fetchImpl: failed,
      });
      assert.strictEqual(second.version, RS_DEFAULT_VERSION);
      assert.strictEqual(second.warning, undefined, "新鲜缓存命中不再重复提示");
      assert.strictEqual(calls, callsBefore, "短 TTL 内不重新请求");

      // 超过失败 TTL 必须重试发现
      await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW + RS_FAILURE_TTL_MS + 1,
        ghRunner: noGh,
        env: {},
        fetchImpl: failed,
      });
      assert.ok(calls > callsBefore, "超过失败 TTL 后必须重新尝试发现");
    });
  } finally {
    rmDir(dir);
  }
});

test("非法 tag_name 被拒绝 → fallback", async () => {
  const dir = mkTmpDir();
  try {
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner: noGh,
        env: {},
        fetchImpl: async (url) => {
          if (url === RS_RELEASES_API) {
            return apiResponse([
              { draft: false, prerelease: true, tag_name: "v../etc/passwd", assets: [] },
            ]);
          }
          throw new Error("not found");
        },
      });
      assert.strictEqual(r.version, RS_DEFAULT_VERSION);
      assert.strictEqual(readCache(dir).source, "fallback");
    });
  } finally {
    rmDir(dir);
  }
});

test("历史 rs-v* 镜像 tag 不会被新前缀误判为版本 → fallback", async () => {
  const dir = mkTmpDir();
  try {
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner: noGh,
        env: {},
        fetchImpl: async (url) => {
          if (url === RS_RELEASES_API) {
            return apiResponse([
              // "rs-v0.2.4" 首字符是 r，不以 "v" 开头 → startsWith("v") 不匹配
              { draft: false, tag_name: "rs-v0.2.4", assets: [{ name: "cli-darwin-arm64" }] },
              // 同理：其它非 v 前缀的 tag 也不能被当成版本
              { draft: false, tag_name: "nightly", assets: [{ name: "cli-darwin-arm64" }] },
            ]);
          }
          throw new Error("not found");
        },
      });
      assert.strictEqual(r.version, RS_DEFAULT_VERSION);
      assert.strictEqual(r.version, "0.2.16");
      assert.strictEqual(readCache(dir).source, "fallback");
    });
  } finally {
    rmDir(dir);
  }
});

// ---- 版本发现降级（复核 M2） ----

test("API 403/500 → fallback 且不抛，warning 说明原因", async () => {
  for (const status of [403, 500]) {
    const dir = mkTmpDir();
    try {
      await withEnv(undefined, async () => {
        const r = await resolveRsVersion({
          cacheRoot: dir,
          now: () => NOW,
          ghRunner: noGh,
          env: {},
          fetchImpl: async (url) => {
            if (url === RS_RELEASES_API) {
              return {
                ok: false,
                status,
                json: async () => {
                  throw new Error("错误响应不应读取 body");
                },
              };
            }
            throw new Error(`HTTP ${status}`);
          },
        });
        assert.strictEqual(r.version, RS_DEFAULT_VERSION);
        assert.strictEqual(r.version, "0.2.16");
        assert.ok(r.warning, "降级必须有可见 warning");
        assert.match(r.warning, new RegExp(`HTTP ${status}`));
        assert.match(r.warning, /REPLY9842_RS_VERSION/);
        assert.match(r.warning, new RegExp(`本次使用默认 v${RS_DEFAULT_VERSION.replace(/\./g, "\\.")}`));
      });
      assert.strictEqual(readCache(dir).source, "fallback");
    } finally {
      rmDir(dir);
    }
  }
});

test("API 返回非数组或非法 JSON → fallback，不抛", async () => {
  const impls = [
    async () => ({ ok: true, status: 200, json: async () => ({ message: "rate limited" }) }),
    async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token < in JSON");
      },
    }),
  ];
  for (const impl of impls) {
    const dir = mkTmpDir();
    try {
      await withEnv(undefined, async () => {
        const r = await resolveRsVersion({
          cacheRoot: dir,
          now: () => NOW,
          ghRunner: noGh,
          env: {},
          fetchImpl: async (url) => (url === RS_RELEASES_API ? impl() : Promise.reject(new Error("down"))),
        });
        assert.strictEqual(r.version, RS_DEFAULT_VERSION);
        assert.match(r.warning, /无法获取 Rust 版的最新版本/);
      });
      assert.strictEqual(readCache(dir).source, "fallback");
    } finally {
      rmDir(dir);
    }
  }
});

test("过期缓存刷新失败：checkedAt 重写为当前时间，失败短 TTL 内不重复请求，TTL 后重试", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "0.2.16",
      assets: ["cli-darwin-arm64"],
      checkedAt: NOW - 2 * HOUR,
      source: "github",
    });
    let calls = 0;
    const failed = async () => {
      calls++;
      throw new Error("network down");
    };
    await withEnv(undefined, async () => {
      await resolveRsVersion({ cacheRoot: dir, now: () => NOW, ghRunner: noGh, env: {}, fetchImpl: failed });
      const after = calls;
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW + 1000,
        ghRunner: noGh,
        env: {},
        fetchImpl: failed,
      });
      assert.strictEqual(calls, after, "失败结果只在短 TTL 内缓存");
      assert.strictEqual(r.version, "0.2.16");
      assert.strictEqual(r.warning, undefined, "缓存命中不再重复提示");

      const retry = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW + RS_FAILURE_TTL_MS + 1,
        ghRunner: noGh,
        env: {},
        fetchImpl: failed,
      });
      assert.ok(calls > after, "超过失败 TTL 必须重新请求");
      assert.strictEqual(retry.version, "0.2.16");
      assert.match(retry.warning, /版本发现失败/);
    });
  } finally {
    rmDir(dir);
  }
});

test("缓存 TTL 恰好 1 小时 → 视为过期并重新请求", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "0.2.16",
      assets: ["cli-darwin-arm64"],
      checkedAt: NOW - HOUR,
      source: "github",
    });
    let calls = 0;
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner: noGh,
        env: {},
        fetchImpl: async (url) => {
          if (url === RS_RELEASES_API) {
            calls++;
            return apiResponse([{ draft: false, tag_name: "v0.2.16", assets: [] }]);
          }
          throw new Error("down");
        },
      });
      assert.strictEqual(calls, 1, "恰好 1 小时的缓存必须重新请求");
      assert.strictEqual(r.version, "0.2.16");
      assert.strictEqual(r.warning, undefined);
    });
  } finally {
    rmDir(dir);
  }
});

test("缓存 version 投毒（../../x）→ 拒绝并重新解析", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "../../x",
      assets: ["../../etc/passwd"],
      checkedAt: NOW,
      source: "github",
    });
    let calls = 0;
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner: noGh,
        env: {},
        fetchImpl: async (url) => {
          if (url === RS_RELEASES_API) {
            calls++;
            return apiResponse([
              { draft: false, tag_name: "v0.3.0", assets: [{ name: "cli-darwin-arm64" }] },
            ]);
          }
          throw new Error("down");
        },
      });
      assert.strictEqual(calls, 1, "被投毒的缓存不能命中");
      assert.strictEqual(r.version, "0.3.0");
      assert.deepStrictEqual(r.assets, ["cli-darwin-arm64"]);
    });
  } finally {
    rmDir(dir);
  }
});

test("缓存 checkedAt 在未来 → 视为过期并重新请求", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "0.2.16",
      assets: [],
      checkedAt: NOW + HOUR,
      source: "github",
    });
    let calls = 0;
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner: noGh,
        env: {},
        fetchImpl: async (url) => {
          if (url === RS_RELEASES_API) {
            calls++;
            return apiResponse([{ draft: false, tag_name: "v0.4.0", assets: [] }]);
          }
          throw new Error("down");
        },
      });
      assert.strictEqual(calls, 1);
      assert.strictEqual(r.version, "0.4.0");
    });
  } finally {
    rmDir(dir);
  }
});

test("draft 缺失（undefined）→ 跳过，不误选", async () => {
  const dir = mkTmpDir();
  try {
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner: noGh,
        env: {},
        fetchImpl: async (url) => {
          if (url === RS_RELEASES_API) {
            return apiResponse([
              { tag_name: "v9.9.9", assets: [{ name: "cli-linux-amd64" }] },
              { draft: false, tag_name: "v0.1.0", assets: [] },
            ]);
          }
          throw new Error("down");
        },
      });
      assert.strictEqual(r.version, "0.1.0");
    });
  } finally {
    rmDir(dir);
  }
});

test("非法 v<版本> tag → 跳过并继续找下一条", async () => {
  const dir = mkTmpDir();
  try {
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner: noGh,
        env: {},
        fetchImpl: async (url) => {
          if (url === RS_RELEASES_API) {
            return apiResponse([
              { draft: false, tag_name: "v../etc/passwd", assets: [] },
              { draft: false, tag_name: "v0.5.0", assets: [{ name: "cli-darwin-arm64" }] },
            ]);
          }
          throw new Error("down");
        },
      });
      assert.strictEqual(r.version, "0.5.0");
      assert.deepStrictEqual(r.assets, ["cli-darwin-arm64"]);
    });
  } finally {
    rmDir(dir);
  }
});

// ---- 版本发现回退链（gh CLI → API → 镜像 API → releases/latest → Atom） ----

test("版本发现：gh CLI 成功时优先采用，fetch 完全不调用", async () => {
  const dir = mkTmpDir();
  try {
    const ghCalls = [];
    const r = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: (args) => {
        ghCalls.push(args);
        return ghOk([
          { draft: false, prerelease: true, tag_name: "v0.2.16", assets: [{ name: "cli-darwin-arm64" }] },
        ])();
      },
      env: {},
      fetchImpl: async () => {
        throw new Error("gh 成功时不应调用 fetch");
      },
    });
    assert.strictEqual(r.version, "0.2.16");
    assert.deepStrictEqual(r.assets, ["cli-darwin-arm64"]);
    assert.strictEqual(r.source, "github");
    assert.strictEqual(r.warning, undefined);
    assert.deepStrictEqual(ghCalls, [RS_GH_ARGS], "应调用 gh api repos/jixoai/reply9842-rs/releases?per_page=100");
    assert.deepStrictEqual(RS_GH_ARGS, ["api", "repos/jixoai/reply9842-rs/releases?per_page=100"]);
    const cached = readCache(dir);
    assert.strictEqual(cached.version, "0.2.16");
    assert.strictEqual(cached.checkedAt, NOW);
  } finally {
    rmDir(dir);
  }
});

test("版本发现：gh 缺失 / 非零退出 / 输出非 JSON 都静默回落到直连 API", async () => {
  for (const ghRunner of [
    noGh,
    missingGh,
    () => {
      throw new Error("spawn ENOENT");
    },
    () => ({ status: 0, stdout: "not json", stderr: "" }),
    () => ({ status: 0, stdout: JSON.stringify({ message: "rate limited" }), stderr: "" }),
  ]) {
    const dir = mkTmpDir();
    try {
      const calls = [];
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner,
        env: {},
        fetchImpl: async (url) => {
          calls.push(url);
          if (url === RS_RELEASES_API) {
            return apiResponse([
              { draft: false, prerelease: true, tag_name: "v0.2.16", assets: [{ name: "cli-darwin-arm64" }] },
            ]);
          }
          throw new Error("direct 已成功，不应再请求镜像");
        },
      });
      assert.strictEqual(r.version, "0.2.16");
      assert.deepStrictEqual(calls, [RS_RELEASES_API]);
      assert.strictEqual(r.warning, undefined);
    } finally {
      rmDir(dir);
    }
  }
});

test("版本发现：直连 API 失败 → 按默认镜像顺序尝试，gh-proxy 镜像 API 成功即用", async () => {
  const dir = mkTmpDir();
  try {
    const calls = [];
    const mirrorUrl = `https://gh-proxy.com/${RS_RELEASES_API}`;
    const r = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: noGh,
      env: {},
      fetchImpl: async (url) => {
        calls.push(url);
        if (url === RS_RELEASES_API) throw new Error("api.github.com unreachable");
        if (url === mirrorUrl) {
          return apiResponse([
            { draft: false, prerelease: true, tag_name: "v0.2.16", assets: [{ name: "cli-darwin-arm64" }] },
          ]);
        }
        throw new Error(`unexpected URL: ${url}`);
      },
    });
    assert.strictEqual(r.version, "0.2.16");
    assert.deepStrictEqual(r.assets, ["cli-darwin-arm64"]);
    assert.strictEqual(r.source, "github");
    assert.strictEqual(calls[0], RS_RELEASES_API, "默认列表含直连，先试直连一次");
    assert.strictEqual(calls[1], mirrorUrl);
    assert.strictEqual(calls.length, 2, "镜像成功即停止回退");
  } finally {
    rmDir(dir);
  }
});

test("版本发现：REPLY9842_MIRROR 只配镜像时不偷偷直连，配置非法时退回直连不崩", async () => {
  const dir = mkTmpDir();
  try {
    const calls = [];
    const mirrorUrl = `https://my.mirror/${RS_RELEASES_API}`;
    const r = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: noGh,
      env: { REPLY9842_MIRROR: "https://my.mirror/" },
      fetchImpl: async (url) => {
        calls.push(url);
        if (url === mirrorUrl) {
          return apiResponse([{ draft: false, tag_name: "v0.2.16", assets: [] }]);
        }
        throw new Error(`unexpected URL: ${url}`);
      },
    });
    assert.strictEqual(r.version, "0.2.16");
    assert.deepStrictEqual(calls, [mirrorUrl], "显式只配镜像时不得访问直连 URL");

    const dir2 = mkTmpDir();
    try {
      const directCalls = [];
      const r2 = await resolveRsVersion({
        cacheRoot: dir2,
        now: () => NOW,
        ghRunner: noGh,
        env: { REPLY9842_MIRROR: "not-a-url" },
        fetchImpl: async (url) => {
          directCalls.push(url);
          if (url === RS_RELEASES_API) {
            return apiResponse([{ draft: false, tag_name: "v0.2.16", assets: [] }]);
          }
          throw new Error("unexpected");
        },
      });
      assert.strictEqual(r2.version, "0.2.16");
      assert.deepStrictEqual(directCalls, [RS_RELEASES_API], "镜像配置非法时退回直连，不抛异常");
    } finally {
      rmDir(dir2);
    }
  } finally {
    rmDir(dir);
  }
});

test("版本发现：releases/latest 302 Location 含 /releases/tag/v0.2.6 → 版本 0.2.6，assets 未知", async () => {
  const dir = mkTmpDir();
  try {
    const calls = [];
    const r = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: noGh,
      env: {},
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        if (url === RS_RELEASES_API || url.endsWith(`/${RS_RELEASES_API.replace(/^https:\/\//, "")}`)) {
          throw new Error("API blocked");
        }
        if (url === RS_RELEASES_LATEST) {
          return httpResponse({
            status: 302,
            headers: {
              location:
                `https://github.com/${RS_RELEASE_REPO}/releases/tag/v0.2.6`,
            },
          });
        }
        throw new Error(`unexpected URL: ${url}`);
      },
    });
    assert.strictEqual(r.version, "0.2.6");
    assert.strictEqual(r.assets, null, "重定向只给版本号，assets 未知");
    assert.strictEqual(r.source, "latest");
    assert.strictEqual(r.warning, undefined);
    const latestCall = calls.find((c) => c.url === RS_RELEASES_LATEST);
    assert.ok(latestCall, "应请求 releases/latest（直连）");
    assert.strictEqual(latestCall.init.redirect, "manual");
    assert.strictEqual(readCache(dir).version, "0.2.6");
  } finally {
    rmDir(dir);
  }
});

test("版本发现：gh-proxy 改写 Location（/#https://github.com/...）仍能正则取出 tag", async () => {
  const dir = mkTmpDir();
  try {
    const r = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: noGh,
      env: {},
      fetchImpl: async (url) => {
        if (url === RS_RELEASES_API) throw new Error("API blocked");
        if (url === `https://gh-proxy.com/${RS_RELEASES_API}`) throw new Error("mirror API blocked");
        if (url === `https://gh-proxy.com/${RS_RELEASES_LATEST}`) {
          return httpResponse({
            status: 302,
            headers: { location: "/#https://github.com/jixoai/reply9842-rs/releases/tag/v0.2.16" },
          });
        }
        throw new Error(`unexpected URL: ${url}`);
      },
    });
    assert.strictEqual(r.version, "0.2.16");
    assert.strictEqual(r.source, "latest");
    assert.strictEqual(r.assets, null);
  } finally {
    rmDir(dir);
  }
});

test("版本发现：releases/latest 302 到 /releases（prerelease 仓库无 latest tag）→ 回落 Atom feed 取第一个合法 v tag", async () => {
  const dir = mkTmpDir();
  try {
    const atomUrl = `https://github.com/${RS_RELEASE_REPO}/releases.atom`;
    const calls = [];
    const feed = atomFeed([
      atomEntry("v0.2.16", `https://github.com/${RS_RELEASE_REPO}/releases/tag/v0.2.16`),
      atomEntry("v0.2.16", `https://github.com/${RS_RELEASE_REPO}/releases/tag/v0.2.16`),
    ]);
    const r = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: noGh,
      env: {},
      fetchImpl: async (url) => {
        calls.push(url);
        if (url === RS_RELEASES_API) throw new Error("API blocked");
        if (url === RS_RELEASES_LATEST) {
          return httpResponse({
            status: 302,
            headers: { location: `https://github.com/${RS_RELEASE_REPO}/releases` },
          });
        }
        if (url === RS_RELEASES_ATOM) {
          return { ok: true, status: 200, text: async () => feed };
        }
        throw new Error(`unexpected URL: ${url}`);
      },
    });
    assert.strictEqual(r.version, "0.2.16", "取第一个 entry，而不是最后一个");
    assert.strictEqual(r.assets, null, "Atom 只给版本号，assets 未知");
    assert.strictEqual(r.source, "atom");
    assert.ok(calls.includes(RS_RELEASES_LATEST));
    assert.ok(calls.includes(RS_RELEASES_ATOM));
    assert.ok(!calls.some((u) => u === `https://gh-proxy.com/${RS_RELEASES_ATOM}`), "直连 Atom 成功即止");
  } finally {
    rmDir(dir);
  }
});

test("版本发现：直连 Atom 失败 → gh-proxy 的 Atom feed 兜底成功", async () => {
  const dir = mkTmpDir();
  try {
    const atomProxyUrl = `https://gh-proxy.com/${RS_RELEASES_ATOM}`;
    const calls = [];
    const feed = atomFeed([
      atomEntry("v0.2.16", `https://github.com/${RS_RELEASE_REPO}/releases/tag/v0.2.16`),
    ]);
    const r = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: noGh,
      env: {},
      fetchImpl: async (url) => {
        calls.push(url);
        if (url === RS_RELEASES_API) throw new Error("API blocked");
        if (url === `https://gh-proxy.com/${RS_RELEASES_API}`) throw new Error("mirror API blocked");
        if (url === RS_RELEASES_LATEST) {
          return httpResponse({
            status: 302,
            headers: { location: `https://github.com/${RS_RELEASE_REPO}/releases` },
          });
        }
        if (url === RS_RELEASES_ATOM) throw new Error("direct atom blocked");
        if (url === atomProxyUrl) {
          return { ok: true, status: 200, text: async () => feed };
        }
        throw new Error(`unexpected URL: ${url}`);
      },
    });
    assert.strictEqual(r.version, "0.2.16");
    assert.strictEqual(r.source, "atom");
    assert.ok(calls.includes(atomProxyUrl), "应尝试 gh-proxy 的 Atom feed");
  } finally {
    rmDir(dir);
  }
});

test("版本发现：所有路径都失败且缓存版本 0.2.4 落后于内置 0.2.9 → 抬到 0.2.9 并写缓存，warning 提示", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "0.2.4",
      assets: ["cli-darwin-arm64"],
      checkedAt: NOW - 60_000, // 旧启动器可能刚把 checkedAt 续新，不能信它
      source: "github",
    });
    const r = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: noGh,
      env: {},
      fetchImpl: async () => {
        throw new Error("network down");
      },
    });
    assert.strictEqual(r.version, RS_DEFAULT_VERSION);
    assert.strictEqual(r.version, "0.2.16");
    assert.strictEqual(r.source, "fallback");
    assert.match(r.warning, /版本发现失败|无法获取 Rust 版的最新版本/);
    assert.match(r.warning, /默认 v0\.2\.16/);
    const cached = readCache(dir);
    assert.strictEqual(cached.version, "0.2.16");
    assert.strictEqual(cached.source, "fallback");
    assert.strictEqual(cached.checkedAt, NOW);
  } finally {
    rmDir(dir);
  }
});

test("版本发现：落后缓存的 checkedAt 很新也必须重新发现；发现成功则用新版本", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "0.2.4",
      assets: ["cli-darwin-arm64"],
      checkedAt: NOW - 60_000,
      source: "github",
    });
    const r = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: noGh,
      env: {},
      fetchImpl: async (url) => {
        if (url === RS_RELEASES_API) {
          return apiResponse([
            { draft: false, prerelease: true, tag_name: "v0.3.0", assets: [{ name: "cli-darwin-arm64" }] },
          ]);
        }
        throw new Error("unexpected");
      },
    });
    assert.strictEqual(r.version, "0.3.0");
    assert.strictEqual(readCache(dir).version, "0.3.0");
  } finally {
    rmDir(dir);
  }
});

test("版本发现：全部失败 + 缓存 >= 默认版本 → 用缓存，checkedAt 只按失败短 TTL 保鲜，之后重试", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "0.2.16",
      assets: ["cli-darwin-arm64"],
      checkedAt: NOW - 2 * HOUR,
      source: "github",
    });
    let fetches = 0;
    const fail = async () => {
      fetches++;
      throw new Error("offline");
    };
    const first = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: noGh,
      env: {},
      fetchImpl: fail,
    });
    assert.strictEqual(first.version, "0.2.16");
    assert.deepStrictEqual(first.assets, ["cli-darwin-arm64"]);
    assert.match(first.warning, /^reply9842: 版本发现失败，沿用缓存 v0\.2\.16（可能不是最新）。$/);
    const cached = readCache(dir);
    assert.strictEqual(cached.checkedAt, NOW);

    const fetchesAfterFirst = fetches;
    const within = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW + 60_000,
      ghRunner: noGh,
      env: {},
      fetchImpl: fail,
    });
    assert.strictEqual(within.version, "0.2.16");
    assert.strictEqual(within.warning, undefined, "失败短 TTL 内命中缓存不重复提示");
    assert.strictEqual(fetches, fetchesAfterFirst, "NOW+1min 不应重试");

    const afterTtl = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW + 6 * 60_000,
      ghRunner: noGh,
      env: {},
      fetchImpl: fail,
    });
    assert.ok(fetches > fetchesAfterFirst, "NOW+6min 超过 5 分钟失败 TTL，必须重试");
    assert.strictEqual(afterTtl.version, "0.2.16");
  } finally {
    rmDir(dir);
  }
});

test("版本发现：非法 tag 在所有路径都跳过（gh / API / latest / Atom）", async () => {
  // gh：非法 tag 在前，合法 tag 在后
  {
    const dir = mkTmpDir();
    try {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner: ghOk([
          { draft: false, tag_name: "v../etc/passwd", assets: [] },
          { draft: false, tag_name: "rs-v0.9.9", assets: [] },
          { draft: true, tag_name: "v0.9.8", assets: [] },
          { draft: false, tag_name: "v0.2.16", assets: [] },
        ]),
        env: {},
        fetchImpl: async () => {
          throw new Error("gh 已成功不应 fetch");
        },
      });
      assert.strictEqual(r.version, "0.2.16");
    } finally {
      rmDir(dir);
    }
  }
  // gh 列表全是非法 tag → 回落到 API，API 也全是非法 → 走到 Atom
  {
    const dir = mkTmpDir();
    try {
      const feed = atomFeed([
        atomEntry("v../bad", `https://github.com/${RS_RELEASE_REPO}/releases/tag/v../bad`),
        atomEntry("v0.3.1", `https://github.com/${RS_RELEASE_REPO}/releases/tag/v0.3.1`),
      ]);
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        ghRunner: ghOk([{ draft: false, tag_name: "v../etc/passwd", assets: [] }]),
        env: {},
        fetchImpl: async (url) => {
          if (url.endsWith(RS_RELEASES_API)) {
            return apiResponse([
              { draft: false, tag_name: "v../etc/passwd", assets: [] },
              { draft: false, tag_name: "nightly", assets: [] },
            ]);
          }
          if (url.endsWith(RS_RELEASES_LATEST)) {
            return httpResponse({
              status: 302,
              headers: { location: `https://github.com/${RS_RELEASE_REPO}/releases/tag/v../etc` },
            });
          }
          if (url.endsWith(RS_RELEASES_ATOM)) {
            return { ok: true, status: 200, text: async () => feed };
          }
          throw new Error(`unexpected URL: ${url}`);
        },
      });
      assert.strictEqual(r.version, "0.3.1", "首个合法 tag 来自第二个 Atom entry");
      assert.strictEqual(r.source, "atom");
    } finally {
      rmDir(dir);
    }
  }
});

test("版本发现：Atom 里没有合法 v* tag → fallback 到内置默认版本", async () => {
  const dir = mkTmpDir();
  try {
    const feed = atomFeed([
      atomEntry("nightly", `https://github.com/${RS_RELEASE_REPO}/releases/tag/nightly`),
      atomEntry("v../bad", `https://github.com/${RS_RELEASE_REPO}/releases/tag/v../bad`),
    ]);
    const r = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: noGh,
      env: {},
      fetchImpl: async (url) => {
        if (url.endsWith(RS_RELEASES_API)) throw new Error("API blocked");
        if (url.endsWith(RS_RELEASES_LATEST)) {
          return httpResponse({
            status: 302,
            headers: { location: `https://github.com/${RS_RELEASE_REPO}/releases` },
          });
        }
        if (url.endsWith(RS_RELEASES_ATOM)) {
          return { ok: true, status: 200, text: async () => feed };
        }
        throw new Error(`unexpected URL: ${url}`);
      },
    });
    assert.strictEqual(r.version, RS_DEFAULT_VERSION);
    assert.strictEqual(r.source, "fallback");
    assert.match(r.warning, /无法获取 Rust 版的最新版本/);
  } finally {
    rmDir(dir);
  }
});

test("版本发现：assets 未知（Atom 发现）时 ensureBinary/ensureRsGui 不误报缺产物", async () => {
  const dir = mkTmpDir();
  try {
    const r = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: noGh,
      env: {},
      fetchImpl: async (url) => {
        if (url.endsWith(RS_RELEASES_API)) throw new Error("API blocked");
        if (url.endsWith(RS_RELEASES_LATEST)) {
          return httpResponse({
            status: 302,
            headers: { location: `https://github.com/${RS_RELEASE_REPO}/releases` },
          });
        }
        if (url.endsWith(RS_RELEASES_ATOM)) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              atomFeed([
                atomEntry("v0.2.16", `https://github.com/${RS_RELEASE_REPO}/releases/tag/v0.2.16`),
              ]),
          };
        }
        throw new Error(`unexpected URL: ${url}`);
      },
    });
    assert.strictEqual(r.version, "0.2.16");
    // ensureRsGui 的预检条件是 Array.isArray(assets) && assets.length > 0；
    // assets 为 null 时不应因「列表里没有 zip」提前报错，而应进入下载阶段。
    let downloaded = false;
    const fetchImpl = async (url) => {
      if (url.endsWith("/SHA256SUMS.txt")) return { ok: false, status: 404, text: async () => "" };
      if (url.endsWith(`/${RS_GUI_ASSET_WINDOWS}`)) {
        downloaded = true;
        return { ok: false, status: 500, text: async () => "" };
      }
      throw new Error(`unexpected URL: ${url}`);
    };
    await assert.rejects(
      ensureRsGui(r.version, {
        cacheRoot: dir,
        ...WIN32_X64,
        prefixes: [""],
        assets: r.assets,
        fetchImpl,
      }),
      /下载失败/,
    );
    assert.ok(downloaded, "assets 未知时应尝试下载，而不是误报「没有此产物」");
  } finally {
    rmDir(dir);
  }
});

test("版本发现：镜像回退链按默认顺序尝试，且直连只出现一次", async () => {
  const dir = mkTmpDir();
  try {
    const calls = [];
    const r = await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: noGh,
      env: {},
      fetchImpl: async (url) => {
        calls.push(url);
        if (url.endsWith(RS_RELEASES_API)) throw new Error("blocked");
        if (url.endsWith(RS_RELEASES_LATEST)) throw new Error("latest blocked");
        if (url.endsWith(RS_RELEASES_ATOM)) throw new Error("atom blocked");
        throw new Error(`unexpected URL: ${url}`);
      },
    });
    assert.strictEqual(r.version, RS_DEFAULT_VERSION);
    const apiUrls = calls.filter((u) => u.endsWith(RS_RELEASES_API));
    assert.deepStrictEqual(apiUrls, [
      RS_RELEASES_API,
      `https://gh-proxy.com/${RS_RELEASES_API}`,
      `https://ghfast.top/${RS_RELEASES_API}`,
      `https://ghproxy.net/${RS_RELEASES_API}`,
    ]);
    const latestUrls = calls.filter((u) => u.endsWith(RS_RELEASES_LATEST));
    assert.strictEqual(new Set(latestUrls).size, latestUrls.length, "直连不得重复尝试");
    assert.strictEqual(latestUrls[0], RS_RELEASES_LATEST, "直连排在镜像之前");
  } finally {
    rmDir(dir);
  }
});

test("版本发现：fetch 收到 AbortSignal 且每次尝试都不复用同一个过期 Signal", async () => {
  const dir = mkTmpDir();
  try {
    const signals = [];
    await resolveRsVersion({
      cacheRoot: dir,
      now: () => NOW,
      ghRunner: noGh,
      env: {},
      fetchImpl: async (url, init) => {
        signals.push(init && init.signal);
        throw new Error(`fail ${url}`);
      },
    });
    assert.ok(signals.length > 1);
    assert.ok(signals.every((s) => s && typeof s.aborted === "boolean"), "每个请求都要带 AbortSignal 超时");
  } finally {
    rmDir(dir);
  }
});

// ---- 错误提示纯函数（复核 M1） ----

test("rsMissingArtifact：仅描述已知 assets 里缺该文件", () => {
  const out = rsMissingArtifact("cli-darwin-arm64", "0.1.0", [
    "server-darwin-arm64",
    "cli-linux-amd64",
  ]);
  assert.match(out, /Rust 版 v0\.1\.0 没有 cli-darwin-arm64/);
  assert.match(out, /可用产物：server-darwin-arm64, cli-linux-amd64/);
  assert.match(out, /加 --go/);
  assert.match(out, /releases\/tag\/v0\.1\.0/);
  assert.doesNotMatch(out, /下载失败/, "缺产物预检不能说成下载失败");
});

test("rsDownloadFailed：真实 cause + 手动下载 + 目标路径 + 镜像 + Release", () => {
  const url = releaseUrl("0.1.0", "cli-darwin-arm64", "rs");
  const dest = "/tmp/reply9842-rs/cli-darwin-arm64";
  const out = rsDownloadFailed({
    name: "cli-darwin-arm64",
    version: "0.1.0",
    url,
    dest,
    cause: Object.assign(new Error("HTTP 404"), { status: 404 }),
  });
  assert.match(out, /下载失败/);
  assert.match(out, /错误：HTTP 404/);
  assert.match(out, /可能没有此产物（HTTP 404）/);
  assert.ok(out.includes(`手动下载：${url}`));
  assert.ok(out.includes(`放到：${dest}`));
  assert.match(out, /REPLY9842_MIRROR=https:\/\/gh-proxy\.com\//);
  assert.match(out, /releases\/tag\/v0\.1\.0/);
  assert.doesNotMatch(out, /可用产物/, "assets 未知时不能假装知道可用产物");

  // 没有 message 时给类型，网络错误不能被说成缺产物
  const netErr = rsDownloadFailed({
    name: "cli-darwin-arm64",
    version: "0.1.0",
    url,
    dest,
    cause: new TypeError(),
  });
  assert.match(netErr, /错误：TypeError/);
  assert.doesNotMatch(netErr, /可能没有此产物/);

  const unknown = rsDownloadFailed({ name: "x", version: "0.1.0", url, dest, cause: null });
  assert.match(unknown, /错误：未知错误/);
});

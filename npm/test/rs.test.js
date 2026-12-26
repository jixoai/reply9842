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
  RS_GUI_ASSET,
  RS_GUI_ASSET_WINDOWS,
  RS_GUI_EXE,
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
  ensureRsGui,
  extractZip,
  launchRsGui,
  parseArgs,
  releaseUrl,
  resolveRsVersion,
  rsDownloadFailed,
  rsGuiAppPath,
  rsGuiAsset,
  rsGuiZipPath,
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
          [RS_VERSION_ENV]: "0.2.4",
          [GUI_DRY_RUN_ENV]: "1",
        },
      });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.match(r.stderr, /\[dry-run\] 将打开 /);
      assert.ok(r.stderr.includes(appPath), "应打印解析到的 app 路径");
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

// ---- 兜底版本 ----

test("RS_DEFAULT_VERSION 与 rs 仓库真实存在的 v0.2.5 对齐", () => {
  // 兜底版本只在「API 不可达且无缓存」时生效，国内这条路径会长期存在：
  // 钉在旧版会让用户永远下载到旧二进制，所以必须跟着金丝雀版本推进。
  assert.strictEqual(RS_DEFAULT_VERSION, "0.2.5");
  assert.strictEqual(
    releaseUrl(RS_DEFAULT_VERSION, "cli-darwin-arm64", "rs"),
    "https://github.com/jixoai/reply9842-rs/releases/download/v0.2.5/cli-darwin-arm64",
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
    for (const input of ["0.3.0", "v0.3.0", "rs-v0.3.0"]) {
      await withEnv(input, async () => {
        const r = await resolveRsVersion({
          cacheRoot: dir,
          now: () => NOW,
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
  } finally {
    rmDir(dir);
  }
});

test("缓存未过期：直接命中，不发请求", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "0.2.4",
      assets: ["cli-darwin-arm64", "server-darwin-arm64"],
      checkedAt: NOW - 60_000,
      source: "github",
    });
    let calls = 0;
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        fetchImpl: async () => {
          calls++;
          throw new Error("不应发请求");
        },
      });
      assert.strictEqual(r.version, "0.2.4");
      assert.deepStrictEqual(r.assets, ["cli-darwin-arm64", "server-darwin-arm64"]);
      assert.strictEqual(r.warning, undefined, "新鲜缓存命中是正常路径，不打印 warning");
    });
    assert.strictEqual(calls, 0);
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

    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].url, RS_RELEASES_API);
    assert.strictEqual(calls[0].init.headers.Accept, "application/vnd.github+json");
    assert.ok(calls[0].init.headers["User-Agent"], "GitHub API 要求 User-Agent");
    assert.ok(calls[0].init.signal, "必须带 2 秒超时的 AbortSignal");

    const cached = readCache(dir);
    assert.strictEqual(cached.version, "0.1.0");
    assert.deepStrictEqual(cached.assets, ["cli-darwin-arm64", "server-darwin-arm64"]);
    assert.strictEqual(cached.checkedAt, NOW);
    assert.strictEqual(cached.source, "github");
  } finally {
    rmDir(dir);
  }
});

test("API 失败 + 过期缓存：继续用旧值并给出 warning，checkedAt 刷新避免反复等超时", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "0.0.9",
      assets: ["cli-darwin-arm64"],
      checkedAt: NOW - 2 * HOUR,
      source: "github",
    });
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        fetchImpl: async () => {
          throw new Error("api.github.com timeout");
        },
      });
      assert.strictEqual(r.version, "0.0.9");
      assert.deepStrictEqual(r.assets, ["cli-darwin-arm64"]);
      assert.strictEqual(r.source, "github");
      assert.match(r.warning, /^reply9842: 版本发现失败，沿用缓存 v0\.0\.9/);
      assert.match(r.warning, /可能不是最新/);

      // 失败也缓存一个 TTL：下次不能再次白等网络超时
      const cached = readCache(dir);
      assert.strictEqual(cached.checkedAt, NOW);
      assert.strictEqual(cached.version, "0.0.9");
      assert.strictEqual(cached.source, "github");
      assert.deepStrictEqual(cached.assets, ["cli-darwin-arm64"]);
    });
  } finally {
    rmDir(dir);
  }
});

test("API 失败 + 无缓存 → version = 0.2.5，写 fallback 缓存，第二次不再等网络", async () => {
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
        fetchImpl: failed,
      });
      assert.strictEqual(first.version, RS_DEFAULT_VERSION);
      // 写死字面量：兜底版本必须与 rs 仓库真实存在的 v* tag 对齐，
      // 只跟着常量走的话，常量被改回旧版测试依然全绿。
      assert.strictEqual(first.version, "0.2.5");
      assert.match(first.warning, /^reply9842: 无法获取 Rust 版的最新版本（network down）/);
      assert.match(first.warning, new RegExp(`默认 v${RS_DEFAULT_VERSION.replace(/\./g, "\\.")}`));
      assert.match(first.warning, /默认 v0\.2\.5/);
      assert.match(first.warning, /REPLY9842_RS_VERSION 指定/);
      assert.strictEqual(calls, 1);

      const cached = readCache(dir);
      assert.strictEqual(cached.version, RS_DEFAULT_VERSION);
      assert.strictEqual(cached.version, "0.2.5");
      assert.strictEqual(cached.source, "fallback");

      // 缓存新鲜期内直接命中，不重新等 2 秒超时
      const second = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW + 1000,
        fetchImpl: failed,
      });
      assert.strictEqual(second.version, RS_DEFAULT_VERSION);
      assert.strictEqual(second.warning, undefined, "新鲜缓存命中不再重复提示");
      assert.strictEqual(calls, 1);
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
        fetchImpl: async () =>
          apiResponse([
            { draft: false, prerelease: true, tag_name: "v../etc/passwd", assets: [] },
          ]),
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
        fetchImpl: async () =>
          apiResponse([
            // "rs-v0.2.4" 首字符是 r，不以 "v" 开头 → startsWith("v") 不匹配
            { draft: false, tag_name: "rs-v0.2.4", assets: [{ name: "cli-darwin-arm64" }] },
            // 同理：其它非 v 前缀的 tag 也不能被当成版本
            { draft: false, tag_name: "nightly", assets: [{ name: "cli-darwin-arm64" }] },
          ]),
      });
      assert.strictEqual(r.version, RS_DEFAULT_VERSION);
      assert.strictEqual(r.version, "0.2.5");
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
          fetchImpl: async () => ({
            ok: false,
            status,
            json: async () => {
              throw new Error("错误响应不应读取 body");
            },
          }),
        });
        assert.strictEqual(r.version, RS_DEFAULT_VERSION);
        assert.strictEqual(r.version, "0.2.5");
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
        const r = await resolveRsVersion({ cacheRoot: dir, now: () => NOW, fetchImpl: impl });
        assert.strictEqual(r.version, RS_DEFAULT_VERSION);
        assert.match(r.warning, /无法获取 Rust 版的最新版本/);
      });
      assert.strictEqual(readCache(dir).source, "fallback");
    } finally {
      rmDir(dir);
    }
  }
});

test("过期缓存刷新失败：checkedAt 重写为当前时间，TTL 内不重复请求", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "0.0.9",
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
      await resolveRsVersion({ cacheRoot: dir, now: () => NOW, fetchImpl: failed });
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW + 1000,
        fetchImpl: failed,
      });
      assert.strictEqual(calls, 1, "失败结果也要缓存一个 TTL");
      assert.strictEqual(r.version, "0.0.9");
      assert.strictEqual(r.warning, undefined, "缓存命中不再重复提示");
    });
  } finally {
    rmDir(dir);
  }
});

test("缓存 TTL 恰好 1 小时 → 视为过期并重新请求", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "0.0.1",
      assets: ["cli-darwin-arm64"],
      checkedAt: NOW - HOUR,
      source: "github",
    });
    let calls = 0;
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        fetchImpl: async () => {
          calls++;
          return apiResponse([{ draft: false, tag_name: "v0.2.4", assets: [] }]);
        },
      });
      assert.strictEqual(calls, 1, "恰好 1 小时的缓存必须重新请求");
      assert.strictEqual(r.version, "0.2.4");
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
        fetchImpl: async () => {
          calls++;
          return apiResponse([
            { draft: false, tag_name: "v0.3.0", assets: [{ name: "cli-darwin-arm64" }] },
          ]);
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
      version: "0.0.1",
      assets: [],
      checkedAt: NOW + HOUR,
      source: "github",
    });
    let calls = 0;
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        fetchImpl: async () => {
          calls++;
          return apiResponse([{ draft: false, tag_name: "v0.4.0", assets: [] }]);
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
        fetchImpl: async () =>
          apiResponse([
            { tag_name: "v9.9.9", assets: [{ name: "cli-linux-amd64" }] },
            { draft: false, tag_name: "v0.1.0", assets: [] },
          ]),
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
        fetchImpl: async () =>
          apiResponse([
            { draft: false, tag_name: "v../etc/passwd", assets: [] },
            { draft: false, tag_name: "v0.5.0", assets: [{ name: "cli-darwin-arm64" }] },
          ]),
      });
      assert.strictEqual(r.version, "0.5.0");
      assert.deepStrictEqual(r.assets, ["cli-darwin-arm64"]);
    });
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

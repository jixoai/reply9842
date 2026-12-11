// Rust 金丝雀通道（--rs）测试：全部注入 fetchImpl / now / 临时 cacheRoot，零网络。

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  RS_DEFAULT_VERSION,
  RS_RELEASES_API,
  RS_VERSION_ENV,
  artifactName,
  binaryPath,
  binaryVersion,
  cacheRoot,
  parseArgs,
  resolveRsVersion,
  rsLatestPath,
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
  // 没有显式 kind 时仍按 cli，转发参数保持原样
  assert.deepStrictEqual(parseArgs(["--rs", "--cert", "c.pem"]), {
    kind: "cli",
    args: ["--cert", "c.pem"],
    channel: "rs",
  });
});

test("没有 --rs：Go 通道解析与以前完全一致", () => {
  assert.deepStrictEqual(parseArgs(["cli", "-h"]), {
    kind: "cli",
    args: ["-h"],
    channel: "go",
  });
  assert.deepStrictEqual(parseArgs(["server", "x"]), {
    kind: "server",
    args: ["x"],
    channel: "go",
  });
});

test("--rs 出现在后面 → 报错，不盲目转发给底层二进制", () => {
  const r = parseArgs(["cli", "--rs"]);
  assert.match(r.error, /第一个参数/);
  assert.strictEqual(r.channel, undefined);
});

test("--rs 重复出现 → 报错", () => {
  assert.match(parseArgs(["--rs", "--rs", "cli"]).error, /第一个参数/);
});

test("--rs gui / reply9842-gui --rs → 报错并建议 CLI/server", () => {
  const a = parseArgs(["--rs", "gui"]);
  assert.match(a.error, /\.app/);
  assert.match(a.error, /CLI 或 server/);

  const b = parseArgs(["--rs"], "reply9842-gui");
  assert.match(b.error, /\.app/);
});

// ---- 缓存隔离 ----

test("rs 缓存路径含 /rs/，Go 路径保持原样", (t) => {
  const name = artifactName("cli");
  if (!name) return t.skip("当前平台没有 cli 产物");
  const go = binaryPath("cli", "1.2.3");
  const rs = binaryPath("cli", "0.1.0", "rs");
  assert.strictEqual(go, path.join(cacheRoot(), "1.2.3", name));
  assert.strictEqual(rs, path.join(cacheRoot(), "rs", "0.1.0", name));
  assert.ok(rs.includes(`${path.sep}rs${path.sep}`), "rs 必须单独一层，避免同名资产串包");
  assert.ok(!go.includes(`${path.sep}rs${path.sep}`), "Go 缓存路径不得混入 rs");
});

test("rs 通道的 gui 在任何平台都没有产物", () => {
  assert.strictEqual(artifactName("gui", "rs"), null);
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

test("REPLY9842_RS_VERSION 优先：去掉前导 v，且完全不发请求", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "9.9.9",
      assets: ["cli-darwin-arm64"],
      checkedAt: NOW,
      source: "github",
    });
    let calls = 0;
    await withEnv("v0.3.0", async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        fetchImpl: async () => {
          calls++;
          throw new Error("不应发请求");
        },
      });
      assert.strictEqual(r.version, "0.3.0");
      assert.strictEqual(r.assets, null, "环境变量不提供 Release 元数据");
    });
    assert.strictEqual(calls, 0);
  } finally {
    rmDir(dir);
  }
});

test("缓存未过期：直接命中，不发请求", async () => {
  const dir = mkTmpDir();
  try {
    writeCache(dir, {
      version: "0.2.0",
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
      assert.strictEqual(r.version, "0.2.0");
      assert.deepStrictEqual(r.assets, ["cli-darwin-arm64", "server-darwin-arm64"]);
    });
    assert.strictEqual(calls, 0);
  } finally {
    rmDir(dir);
  }
});

test("API 成功：取第一个非 draft（prerelease 允许），只保留合法资产名并写缓存", async () => {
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
            { draft: true, tag_name: "v9.9.9", assets: [{ name: "cli-linux-amd64" }] },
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
      assert.strictEqual(r.version, "0.1.0");
      assert.deepStrictEqual(r.assets, ["cli-darwin-arm64", "server-darwin-arm64"]);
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

test("API 失败 + 过期缓存：继续用旧值，不让 --rs 因 API 被墙而不可用", async () => {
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
    });
  } finally {
    rmDir(dir);
  }
});

test("API 失败 + 无缓存：写 fallback 缓存，第二次不再等网络", async () => {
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
      assert.strictEqual(calls, 1);

      const cached = readCache(dir);
      assert.strictEqual(cached.version, RS_DEFAULT_VERSION);
      assert.strictEqual(cached.source, "fallback");

      // 缓存新鲜期内直接命中，不重新等 2 秒超时
      const second = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW + 1000,
        fetchImpl: failed,
      });
      assert.strictEqual(second.version, RS_DEFAULT_VERSION);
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
            { draft: false, prerelease: true, tag_name: "../etc/passwd", assets: [] },
          ]),
      });
      assert.strictEqual(r.version, RS_DEFAULT_VERSION);
      assert.strictEqual(readCache(dir).source, "fallback");
    });
  } finally {
    rmDir(dir);
  }
});

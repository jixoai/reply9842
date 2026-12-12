// Rust 金丝雀通道（--rs）测试：全部注入 fetchImpl / now / 临时 cacheRoot，零网络。

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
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
  parseArgs,
  releaseUrl,
  resolveRsVersion,
  rsDownloadFailed,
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

test("--rs=cli 这种 = 形式 → 明确报错，不转发给二进制", () => {
  for (const argv of [["--rs=cli"], ["cli", "--rs=gui"]]) {
    const r = parseArgs(argv);
    assert.match(r.error, /= 形式/);
    assert.match(r.error, /--rs/);
    assert.strictEqual(r.channel, undefined);
  }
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

test("rs 下载/校验 URL 用 rs-v<version> tag，Go 通道仍用 v<version>", () => {
  assert.strictEqual(RS_RELEASE_REPO, "jixoai/reply9842");
  assert.strictEqual(RS_TAG_PREFIX, "rs-v");
  assert.strictEqual(
    RS_RELEASES_API,
    "https://api.github.com/repos/jixoai/reply9842/releases?per_page=100",
  );
  assert.match(RS_RELEASES_API, /\?per_page=100$/, "必须一次拿够 release，避免翻页漏掉 rs-v*");
  assert.strictEqual(
    releaseUrl("0.1.0", "cli-darwin-arm64", "rs"),
    "https://github.com/jixoai/reply9842/releases/download/rs-v0.1.0/cli-darwin-arm64",
  );
  assert.strictEqual(
    checksumsUrl("0.1.0", "rs"),
    "https://github.com/jixoai/reply9842/releases/download/rs-v0.1.0/SHA256SUMS.txt",
  );
  assert.strictEqual(
    releaseUrl("0.7.3", "cli-darwin-arm64"),
    "https://github.com/jixoai/reply9842/releases/download/v0.7.3/cli-darwin-arm64",
  );
});

// ---- 兜底版本 ----

test("RS_DEFAULT_VERSION 与公开镜像 rs-v0.2.1 对齐", () => {
  // 兜底版本只在「API 不可达且无缓存」时生效，国内这条路径会长期存在：
  // 钉在旧版会让用户永远下载到旧二进制，所以必须跟着金丝雀版本推进。
  assert.strictEqual(RS_DEFAULT_VERSION, "0.2.1");
  assert.strictEqual(
    releaseUrl(RS_DEFAULT_VERSION, "cli-darwin-arm64", "rs"),
    "https://github.com/jixoai/reply9842/releases/download/rs-v0.2.1/cli-darwin-arm64",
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
      version: "0.2.1",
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
      assert.strictEqual(r.version, "0.2.1");
      assert.deepStrictEqual(r.assets, ["cli-darwin-arm64", "server-darwin-arm64"]);
      assert.strictEqual(r.warning, undefined, "新鲜缓存命中是正常路径，不打印 warning");
    });
    assert.strictEqual(calls, 0);
  } finally {
    rmDir(dir);
  }
});

test("API 成功：过滤 rs-v* 前缀，取最新非 draft（prerelease 允许）并写缓存", async () => {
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
            // 普通 Go release 在前：不能因为它是第一个非 draft 就被当成 rs 版本
            { draft: false, tag_name: "v0.7.3", assets: [{ name: "cli-darwin-arm64" }] },
            { draft: true, tag_name: "rs-v9.9.9", assets: [{ name: "cli-linux-amd64" }] },
            {
              draft: false,
              prerelease: true,
              tag_name: "rs-v0.1.0",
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
      assert.strictEqual(r.version, "0.1.0", "API tag 的 rs-v 前缀必须被剥掉");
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

test("API 失败 + 无缓存 → version = 0.2.1，写 fallback 缓存，第二次不再等网络", async () => {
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
      // 写死字面量：兜底版本必须与公开镜像真实存在的 rs-v* tag 对齐，
      // 只跟着常量走的话，常量被改回旧版测试依然全绿。
      assert.strictEqual(first.version, "0.2.1");
      assert.match(first.warning, /^reply9842: 无法获取 Rust 金丝雀版的最新版本（network down）/);
      assert.match(first.warning, new RegExp(`默认 v${RS_DEFAULT_VERSION.replace(/\./g, "\\.")}`));
      assert.match(first.warning, /默认 v0\.2\.1/);
      assert.match(first.warning, /REPLY9842_RS_VERSION 指定/);
      assert.strictEqual(calls, 1);

      const cached = readCache(dir);
      assert.strictEqual(cached.version, RS_DEFAULT_VERSION);
      assert.strictEqual(cached.version, "0.2.1");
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
            { draft: false, prerelease: true, tag_name: "rs-v../etc/passwd", assets: [] },
          ]),
      });
      assert.strictEqual(r.version, RS_DEFAULT_VERSION);
      assert.strictEqual(readCache(dir).source, "fallback");
    });
  } finally {
    rmDir(dir);
  }
});

test("只有普通 Go release（无 rs-v* tag）→ fallback，不误用 v0.7.3", async () => {
  const dir = mkTmpDir();
  try {
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        fetchImpl: async () =>
          apiResponse([
            { draft: false, tag_name: "v0.7.3", assets: [{ name: "cli-darwin-arm64" }] },
          ]),
      });
      assert.strictEqual(r.version, RS_DEFAULT_VERSION);
      assert.strictEqual(r.version, "0.2.1");
      assert.notStrictEqual(r.version, "0.7.3");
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
        assert.strictEqual(r.version, "0.2.1");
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
        assert.match(r.warning, /无法获取 Rust 金丝雀版的最新版本/);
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
          return apiResponse([{ draft: false, tag_name: "rs-v0.2.1", assets: [] }]);
        },
      });
      assert.strictEqual(calls, 1, "恰好 1 小时的缓存必须重新请求");
      assert.strictEqual(r.version, "0.2.1");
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
            { draft: false, tag_name: "rs-v0.3.0", assets: [{ name: "cli-darwin-arm64" }] },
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
          return apiResponse([{ draft: false, tag_name: "rs-v0.4.0", assets: [] }]);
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
            { tag_name: "rs-v9.9.9", assets: [{ name: "cli-linux-amd64" }] },
            { draft: false, tag_name: "rs-v0.1.0", assets: [] },
          ]),
      });
      assert.strictEqual(r.version, "0.1.0");
    });
  } finally {
    rmDir(dir);
  }
});

test("非法 rs-v 版本 tag → 跳过并继续找下一条", async () => {
  const dir = mkTmpDir();
  try {
    await withEnv(undefined, async () => {
      const r = await resolveRsVersion({
        cacheRoot: dir,
        now: () => NOW,
        fetchImpl: async () =>
          apiResponse([
            { draft: false, tag_name: "rs-v../etc/passwd", assets: [] },
            { draft: false, tag_name: "rs-v0.5.0", assets: [{ name: "cli-darwin-arm64" }] },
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
  assert.match(out, /Rust 金丝雀版 v0\.1\.0 没有 cli-darwin-arm64/);
  assert.match(out, /可用产物：server-darwin-arm64, cli-linux-amd64/);
  assert.match(out, /去掉 --rs/);
  assert.match(out, /releases\/tag\/rs-v0\.1\.0/);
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
  assert.match(out, /releases\/tag\/rs-v0\.1\.0/);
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

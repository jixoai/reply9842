#!/usr/bin/env python3
"""扫描 internal/spool 里所有 m.mu 临界区，追踪调用链，标记其中的 IO。

第一版只看直接调用，漏了 persistHead → writeSidecar → os.WriteFile 这种
间接链（2026-12-04 实测漏报）。本版做两层：
  1. 收集每个函数的"直接 IO"
  2. 传播：函数 A 调用 B，若 A 在锁内调 B 且 B 有 IO，则 A 也标记

用法：python3 tools/audit-lock-io.py [--verbose]
"""
import re
import sys

PATH = "internal/spool/spool.go"
src = open(PATH, encoding="utf-8").read()

DIRECT_IO = [
    r"\bos\.WriteFile\b", r"\bos\.Rename\b", r"\bos\.Remove\b",
    r"\bos\.Open\b", r"\bos\.ReadDir\b", r"\bos\.ReadFile\b",
    r"\bos\.Stat\b", r"\bos\.MkdirAll\b", r"\.WriteAt\b",
    r"\bfs\.", r"\bzstd\.", r"\btime\.Sleep\b",
    r"\bfilepath\.Walk",
]
# 明确安全的：纯内存操作，出现这些名字不算 IO
SAFE = [r"\bm\.accountLocked\b", r"\bm\.regionBytes\b", r"\bm\.pickVictim\b",
        r"\bm\.hitLocked\b", r"\bm\.evictLockedN\b",
        r"\bhex\.EncodeToString\b", r"\bjson\.Marshal\b", r"\bfmt\.Sprintf\b"]

lines = src.splitlines()

# 1) 找到所有函数定义及其行范围
funcs = {}
for i, line in enumerate(lines, 1):
    m = re.match(r"func (?:\([^)]*\) )?(\w+)\(", line)
    if m:
        funcs[m.group(1)] = i  # 起始行；结束行后面算

func_starts = sorted(funcs.values())
func_ranges = {}
for idx, name in enumerate(funcs):
    start = funcs[name]
    end = func_starts[idx + 1] - 1 if idx + 1 < len(func_starts) else len(lines)
    func_ranges[name] = (start, end)

def code_only(line):
    """去掉注释部分，避免把注释里的 os.WriteFile 当成代码。"""
    stripped = line.strip()
    if stripped.startswith("//"):
        return ""
    # 行尾注释
    idx = line.find("//")
    if idx >= 0 and line[:idx].count('"') % 2 == 0:
        return line[:idx]
    return line


def body(name):
    s, e = func_ranges[name]
    return [code_only(l) for l in lines[s - 1:e]]

# 2) 每个函数是否有直接 IO
has_io = {}
for name in funcs:
    b = "\n".join(body(name))
    has_io[name] = any(re.search(p, b) for p in DIRECT_IO)

# 3) 传播：函数调用了有 IO 的函数，也算有 IO（迭代到不动点）
CHANGED = True
while CHANGED:
    CHANGED = False
    for name in funcs:
        if has_io[name]:
            continue
        b = "\n".join(body(name))
        for other in funcs:
            if other == name or not has_io[other]:
                continue
            # 只匹配函数调用形式，避免误伤同名字符串
            if re.search(rf"\b{other}\s*\(", b):
                has_io[name] = True
                CHANGED = True
                break

# 4) 扫描每个 m.mu 临界区，检查它调用了哪些"有 IO"的函数
report = []
lock_lines = [i for i, l in enumerate(lines, 1) if "m.mu.Lock()" in l]

def func_of(line_no):
    for name, (s, e) in func_ranges.items():
        if s <= line_no <= e:
            return name, e
    return None, len(lines)


def find_unlock(lock_line):
    """找配对 Unlock。defer 形式覆盖到**本函数**末尾，不跨函数。"""
    name, fend = func_of(lock_line)
    for j in range(lock_line, min(lock_line + 5, fend + 1)):
        if "defer m.mu.Unlock()" in code_only(lines[j - 1]):
            return fend
    for j in range(lock_line, fend + 1):
        if "m.mu.Unlock()" in code_only(lines[j - 1]):
            return j
    return fend

for L in lock_lines:
    U = find_unlock(L)
    # 锁内区域文本
    region = "\n".join(code_only(l) for l in lines[L - 1:U])
    # 直接 IO
    for p in DIRECT_IO:
        if re.search(p, region):
            report.append((L, f"直接 IO: {p}", "direct"))
    # 间接：锁内调用了 has_io 的函数
    for name in funcs:
        if not has_io[name] or name == "New":
            continue
        if re.search(rf"\b{name}\s*\(", region):
            report.append((L, f"间接 IO: 调用 {name}()", name))

print(f"m.mu 临界区: {len(lock_lines)} 个")
if report:
    print(f"\n⚠️  发现 {len(report)} 处锁内 IO:\n")
    seen = set()
    for ln, desc, tag in report:
        key = (ln, desc)
        if key in seen:
            continue
        seen.add(key)
        print(f"  L{ln:<5} {desc}")
else:
    print("\n✅ 未发现锁内 IO")

if "--verbose" in sys.argv:
    print("\n=== 各函数是否含 IO ===")
    for name in sorted(funcs):
        if has_io[name]:
            print(f"  {name}: IO")

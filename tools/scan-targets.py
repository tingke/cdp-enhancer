#!/usr/bin/env python3
"""列出本机 Chromium 内核（Electron / CEF）应用，用于挑选 CDP 注入目标。

判定依据（任一命中即候选，并打印具体证据）：
  - Contents/Frameworks/Electron Framework.framework（含被改名的变体）
  - Contents/Resources/*.asar          Electron 的打包格式，最可靠的旁证
  - Contents/Frameworks/* Helper (Renderer).app
  - 框架二进制内的 "Chrome/x.y.z Electron/a.b.c" 特征串
  - Chromium Embedded Framework.framework → CEF（同为 Chromium 内核，CDP 可用）

用法:
  python3 tools/scan-targets.py           # 表格
  python3 tools/scan-targets.py --json    # JSON，便于喂给其他脚本
"""
import glob
import json
import os
import plistlib
import subprocess
import sys

ROOTS = [
    "/Applications",
    "/Applications/Utilities",
    "/Applications/Setapp",
    os.path.expanduser("~/Applications"),
]


def sh(args):
    try:
        return subprocess.run(args, capture_output=True, text=True).stdout.strip()
    except Exception:
        return ""


def collect_apps():
    found = []
    for r in ROOTS:
        found += glob.glob(os.path.join(r, "*.app"))
        found += glob.glob(os.path.join(r, "*", "*.app"))
    return sorted(set(found))


def running_apps():
    """按 '进程命令行包含 <app>/Contents/' 判定运行状态，能正确处理带空格的路径。"""
    out = sh(["ps", "-Ao", "command"])
    lines = out.splitlines()
    run = set()
    for app in collect_apps():
        needle = app + "/Contents/"
        if any(needle in ln for ln in lines):
            run.add(app)
    return run


def inspect(app):
    fr = os.path.join(app, "Contents", "Frameworks")
    res = os.path.join(app, "Contents", "Resources")
    ev, chrome, electron, arch = [], "", "", ""

    fws = [os.path.basename(p)[: -len(".framework")] for p in glob.glob(os.path.join(fr, "*.framework"))]

    if "Chromium Embedded Framework" in fws:
        v = ""
        try:
            v = plistlib.load(open(os.path.join(fr, "Chromium Embedded Framework.framework/Resources/Info.plist"), "rb")).get("CFBundleShortVersionString", "")
        except Exception:
            pass
        return "CEF", v, "", "?", ["CEF 框架"]

    if glob.glob(os.path.join(res, "*.asar")):
        ev.append(f"app.asar×{len(glob.glob(os.path.join(res, '*.asar')))}")
    if os.path.isdir(os.path.join(fr, "Electron Framework.framework")):
        ev.append("Electron Framework")
    if glob.glob(os.path.join(fr, "* Helper (Renderer).app")):
        ev.append("Renderer Helper")

    for fw in glob.glob(os.path.join(fr, "*.framework")):
        base = os.path.basename(fw)[: -len(".framework")]
        for rel in (f"Versions/A/{base}", f"Versions/Current/{base}"):
            p = os.path.join(fw, rel)
            if not os.path.isfile(p):
                continue
            hit = sh(["grep", "-a", "-o", "-m1", "-E", r"Chrome/[0-9]+\.[0-9.]+ Electron/[0-9.]+", p])
            if hit:
                chrome = hit.split("Chrome/")[1].split(" ")[0]
                electron = hit.split("Electron/")[1]
                ev.append(f"特征串({base})")
                return "Electron", electron, chrome, sh(["lipo", "-archs", p]) or "?", ev

    if not ev:
        return "", "", "", "", []

    # 框架被改名（如 ChatGPT 的 Codex Framework）时，用版本目录名兜底 Chromium 版本
    for fw in glob.glob(os.path.join(fr, "*.framework")):
        vers = os.path.join(fw, "Versions")
        if not os.path.isdir(vers):
            continue
        for d in os.listdir(vers):
            if d != "Current" and d[:1].isdigit():
                chrome = chrome or d
                arch = arch or (sh(["lipo", "-archs", os.path.join(vers, d, os.path.basename(fw)[: -len(".framework")])]) or "?")
    return "Electron", electron or "?", chrome or "-", arch or "-", ev


def scan():
    run = running_apps()
    items = []
    for app in collect_apps():
        kind, e, c, arch, ev = inspect(app)
        if not kind:
            continue
        pl = {}
        try:
            pl = plistlib.load(open(os.path.join(app, "Contents", "Info.plist"), "rb"))
        except Exception:
            pass
        items.append(
            {
                "name": pl.get("CFBundleName") or os.path.basename(app)[:-4],
                "kind": kind,
                "electron": e,
                "chromium": c,
                "arch": arch,
                "bundleId": pl.get("CFBundleIdentifier", "-"),
                "running": app in run,
                "path": app,
                "evidence": ev,
            }
        )
    items.sort(key=lambda r: (r["kind"] != "Electron", not r["running"], r["name"].lower()))
    return items


def main():
    items = scan()
    if "--json" in sys.argv:
        print(json.dumps(items, ensure_ascii=False, indent=2))
        return
    print(f"命中 {len(items)} 个 Chromium 内核应用\n")
    print(f"{'':2}{'名称':<22}{'内核':<10}{'Electron':<11}{'Chromium':<16}{'架构':<16}BundleID")
    print("-" * 118)
    for r in items:
        print(
            f"{'●' if r['running'] else '':2}{r['name'][:20]:<22}{r['kind']:<10}"
            f"{r['electron']:<11}{r['chromium']:<16}{r['arch']:<16}{r['bundleId']}"
        )
    print("\n判定依据：")
    for r in items:
        print(f"  {r['name']:<22} {', '.join(r['evidence'])}")


if __name__ == "__main__":
    main()

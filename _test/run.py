"""直接跑 scripts/pix.py 的冒烟测试（不经 Node 层）。

用现场合成的 fixture.png，断言都是写死的常量，不依赖任何用户文件。

用法：python _test/run.py
"""

import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PIX = os.path.join(ROOT, "scripts", "pix.py")
FIXTURE = os.path.join(HERE, "fixture.png")
OUT = os.path.join(HERE, "out")


def run(cmd, args):
    p = subprocess.run(
        [sys.executable, "-X", "utf8", PIX, cmd],
        input=json.dumps(args, ensure_ascii=False).encode("utf-8"),
        capture_output=True,
    )
    out = p.stdout.decode("utf-8", "replace").strip()
    err = p.stderr.decode("utf-8", "replace").strip()
    return p.returncode, out, err


def load(cmd, args):
    rc, out, err = run(cmd, args)
    if rc != 0:
        raise SystemExit(f"{cmd} 退出码 {rc}\n{err[:800]}")
    return json.loads(out)


def main():
    if not os.path.exists(FIXTURE):
        subprocess.run([sys.executable, os.path.join(HERE, "make_fixture.py"), FIXTURE], check=True)
    os.makedirs(OUT, exist_ok=True)

    failures = 0

    def check(label, cond, detail=""):
        nonlocal failures
        print(("  ok  " if cond else "  FAIL") + "  " + label + ("" if cond else f"   ← {detail}"))
        if not cond:
            failures += 1

    info = load("info", {"image": FIXTURE})
    check("info 尺寸 240x120", info.get("width") == 240 and info.get("height") == 120, info)

    crop = load("crop", {"image": FIXTURE, "region": "170,60,219,79", "scale": 2,
                         "out": os.path.join(OUT, "c1.png")})
    check("crop 闭区间 50x20 @2x = 100x40",
          crop.get("width") == 100 and crop.get("height") == 40, crop)

    one = load("crop", {"image": FIXTURE, "region": "0,0,0,0", "scale": 1,
                        "out": os.path.join(OUT, "one.png")})
    check("crop 单像素 = 1x1", one.get("width") == 1 and one.get("height") == 1, one)

    edge = load("crop", {"image": FIXTURE, "region": "238,118,999,999", "scale": 1,
                         "out": os.path.join(OUT, "edge.png")})
    check("crop 越界夹紧 = 2x2", edge.get("width") == 2 and edge.get("height") == 2, edge)

    scan = load("scan", {"image": FIXTURE, "minLen": 20})
    hs = scan.get("h") or []
    vs = scan.get("v") or []
    check("scan 找到水平线 y=40",
          any(s[2] == 40 and s[0] <= 25 and s[1] >= 215 for s in hs), hs[:5])
    check("scan 找到竖直线 x=60",
          any(s[2] == 60 and s[0] <= 45 and s[1] >= 95 for s in vs), vs[:5])

    colors = load("colors", {"image": FIXTURE, "top": 3})
    top = (colors.get("colors") or [{}])[0]
    # 底色是白，量化后会落到 #f8f8f8 这类近白，断言「最亮且占比最高」而不是精确色值。
    check("colors 主色是近白且占比最高",
          int(top.get("rgb", [0])[0]) >= 240 and top.get("pct", 0) > 50, colors)

    diff = load("diff", {"a": FIXTURE, "b": FIXTURE, "out": os.path.join(OUT, "d1.png")})
    check("diff 同图 = 0", diff.get("changedPct") == 0, diff)

    grid = load("grid", {"image": FIXTURE, "region": "10,30,230,110", "cell": 20, "scale": 3,
                         "out": os.path.join(OUT, "g1.png")})
    check("grid 221x81 @3x = 663x243",
          grid.get("width") == 663 and grid.get("height") == 243, grid)

    trace = load("trace", {"image": FIXTURE, "region": "160,50,230,90", "epsilon": 1.0,
                           "out": os.path.join(OUT, "t1.svg")})
    check("trace 写出 svg", os.path.exists(os.path.join(OUT, "t1.svg")), trace)

    # 错误路径。注意 sha256: 这种附件 id 在 Python 层会被当成相对路径，
    # 于是报 NOT_FOUND；拒绝它的是 Node 层的 resolveImage（见 offline.mjs）。
    for cmd, args, want in [
        ("info", {"image": "C:/definitely/not/here.png"}, "NOT_FOUND"),
        ("crop", {"image": FIXTURE, "region": "1,2,3"}, "BAD_REGION"),
        ("crop", {"image": ""}, "NO_IMAGE"),
    ]:
        rc, out, _err = run(cmd, args)
        try:
            payload = json.loads(out)
            got = payload.get("code")
        except Exception:
            got = "<非 JSON>"
        check(f"{cmd} 错误码 {want}", got == want, got)

    print(f"\n失败数：{failures}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())

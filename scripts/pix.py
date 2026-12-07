#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
pix.py — dsh-vision-tools 的图像后端。

设计约定（改代码前先读）：

1. 命令行只传「子命令」，所有参数走 stdin 的 UTF-8 JSON。
   原因：Windows 下中文路径/空格路径放进 argv 会被 code page 吃掉。
2. stdout 只输出一行 JSON（ensure_ascii=False）。诊断信息一律走 stderr。
3. 坐标一律是「原图像素坐标，左上角原点，x 向右、y 向下」，闭区间。
   region 写法统一为 "x1,y1,x2,y2"（与 vision-router 的 vision_crop 一致，避免模型混淆）。
4. 所有落盘都写调用方给的绝对路径（out），本脚本不自己挑目录。
5. 不依赖 scipy。连通域/形态学只用 numpy 手写（本机没有 scipy）。

子命令：
  info    基本信息（尺寸/模式/格式）
  crop    裁剪 + 缩放（默认自动放大到长边 1200，省一次往返）
  grid    裁剪 + 叠坐标网格 + 放大（读工程图最关键的一步）
  scan    二值化后做水平/竖直线段扫描，输出线段坐标表（代替手写 PIL 脚本）
  colors  主色统计
  diff    两图逐像素差 + 热力图
  trace   二值化轮廓 → 简化 SVG
"""

import json
import os
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter, ImageOps


# ---------------------------------------------------------------- 基础设施

def emit(obj):
    """把结果写成一行 JSON 到 stdout。"""
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")))
    sys.stdout.write("\n")
    sys.stdout.flush()


def die(code, message, **extra):
    """失败也要是合法 JSON，且退出码非零，方便调用方区分。"""
    payload = {"ok": False, "code": code, "message": message}
    payload.update(extra)
    emit(payload)
    sys.exit(1)


def read_args():
    raw = sys.stdin.buffer.read()
    if not raw.strip():
        return {}
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception as exc:  # noqa: BLE001
        die("BAD_ARGS", "stdin 不是合法 JSON：%s" % exc)
    return {}


def load_image(path):
    """打开图片，统一成 RGB/RGBA（保留 alpha 给抠图用），并转正 EXIF 方向。"""
    if not path:
        die("NO_IMAGE", "缺少 image 参数")
    if not os.path.isabs(path):
        path = os.path.abspath(path)
    if not os.path.exists(path):
        die("NOT_FOUND", "文件不存在：%s" % path)
    try:
        im = Image.open(path)
        im = ImageOps.exif_transpose(im)
        im.load()
    except Exception as exc:  # noqa: BLE001
        die("DECODE_FAIL", "无法解码图片：%s" % exc)
    return im, path


def parse_region(text, width, height):
    """解析 "x1,y1,x2,y2"，返回**闭区间**坐标（四个数都是落在图上的像素下标）。

    越界就夹紧而不是报错 —— 读图时经常凭估算给框。
    闭区间的含义：x2、y2 那一列/行**包含在内**，所以宽 = x2-x1+1。
    PIL 的 crop 用半开区间，调用方一律走 crop_box() 转换，不要直接传这四个数。
    """
    if not text:
        return 0, 0, width - 1, height - 1
    parts = [p.strip() for p in str(text).replace("，", ",").split(",")]
    if len(parts) != 4:
        die("BAD_REGION", 'region 必须是 "x1,y1,x2,y2"，收到：%s' % text)
    try:
        x1, y1, x2, y2 = (int(float(p)) for p in parts)
    except Exception:  # noqa: BLE001
        die("BAD_REGION", "region 里有非数字：%s" % text)
    if x2 < x1:
        x1, x2 = x2, x1
    if y2 < y1:
        y1, y2 = y2, y1
    # 闭区间：合法下标范围是 0..width-1
    x1 = max(0, min(x1, width - 1))
    y1 = max(0, min(y1, height - 1))
    x2 = max(x1, min(x2, width - 1))
    y2 = max(y1, min(y2, height - 1))
    return x1, y1, x2, y2


def crop_box(x1, y1, x2, y2):
    """闭区间 → PIL 半开区间 box。宽 = x2-x1+1，高 = y2-y1+1。"""
    return (x1, y1, x2 + 1, y2 + 1)


def get_font(size):
    """找一个能用的字体；找不到就用 PIL 内置位图字体。"""
    for name in ("msyh.ttc", "msyhbd.ttc", "simhei.ttf", "arial.ttf", "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except Exception:  # noqa: BLE001
            continue
    try:
        return ImageFont.load_default(size=size)
    except Exception:  # noqa: BLE001
        return ImageFont.load_default()


def to_gray_array(im):
    """RGB/RGBA/P → 灰度 numpy 数组。透明像素按白底处理。"""
    if im.mode in ("RGBA", "LA", "P"):
        rgba = im.convert("RGBA")
        bg = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        bg.alpha_composite(rgba)
        im = bg.convert("L")
    elif im.mode != "L":
        im = im.convert("L")
    return np.asarray(im, dtype=np.uint8)


def otsu_threshold(gray):
    """Otsu 自适应阈值；返回 0~255。"""
    hist = np.bincount(gray.ravel(), minlength=256).astype(np.float64)
    total = gray.size
    sum_all = float(np.dot(np.arange(256), hist))
    sum_b = 0.0
    w_b = 0.0
    best_var = -1.0
    best_t = 128
    for t in range(256):
        w_b += hist[t]
        if w_b == 0:
            continue
        w_f = total - w_b
        if w_f == 0:
            break
        sum_b += t * hist[t]
        m_b = sum_b / w_b
        m_f = (sum_all - sum_b) / w_f
        var = w_b * w_f * (m_b - m_f) ** 2
        if var > best_var:
            best_var = var
            best_t = t
    return int(best_t)


def morphological(mask, op, radius):
    """
    用 numpy 手写形态学（本机没有 scipy）。
    op = "close"（先膨胀后腐蚀，接断线）/ "open"（先去噪点）/ "dilate" / "erode"。
    radius 以像素为单位，方形结构元。
    """
    if radius <= 0:
        return mask

    def shift_or(arr):
        out = arr.copy()
        for dy in range(-radius, radius + 1):
            for dx in range(-radius, radius + 1):
                if dy == 0 and dx == 0:
                    continue
                out |= np.roll(np.roll(arr, dy, axis=0), dx, axis=1)
        return out

    def shift_and(arr):
        out = arr.copy()
        for dy in range(-radius, radius + 1):
            for dx in range(-radius, radius + 1):
                if dy == 0 and dx == 0:
                    continue
                out &= np.roll(np.roll(arr, dy, axis=0), dx, axis=1)
        return out

    if op == "dilate":
        return shift_or(mask)
    if op == "erode":
        return shift_and(mask)
    if op == "close":
        return shift_and(shift_or(mask))
    if op == "open":
        return shift_or(shift_and(mask))
    return mask


# ---------------------------------------------------------------- 子命令

def cmd_info(args):
    im, path = load_image(args.get("image"))
    info = {
        "ok": True,
        "path": path,
        "width": im.width,
        "height": im.height,
        "mode": im.mode,
        "format": (im.format or os.path.splitext(path)[1].lstrip(".")).upper(),
        "bytes": os.path.getsize(path),
        "megapixels": round(im.width * im.height / 1e6, 2),
    }
    gray = to_gray_array(im)
    info["grayMean"] = int(gray.mean())
    info["grayMin"] = int(gray.min())
    info["grayMax"] = int(gray.max())
    info["otsuThreshold"] = otsu_threshold(gray)
    emit(info)


def cmd_crop(args):
    im, path = load_image(args.get("image"))
    x1, y1, x2, y2 = parse_region(args.get("region"), im.width, im.height)
    scale = args.get("scale")
    out = args.get("out")
    if not out:
        die("NO_OUT", "缺少 out 参数（绝对输出路径）")

    crop = im.crop(crop_box(x1, y1, x2, y2))
    src_w, src_h = crop.size

    # 默认策略：小图放大到长边约 1200，让导线从 2px 变成看得清的 10px 以上。
    if scale is None:
        longest = max(src_w, src_h)
        if longest < 1200:
            scale = min(16.0, max(1.0, 1200.0 / max(1, longest)))
        else:
            scale = 1.0
    scale = float(scale)

    if scale != 1.0:
        new_w = max(1, int(round(src_w * scale)))
        new_h = max(1, int(round(src_h * scale)))
        # 放大用 NEAREST：读工程图要的是像素边界清楚，不要抗锯齿糊掉细线。
        method = args.get("resample", "nearest")
        resample = Image.NEAREST if method == "nearest" else Image.LANCZOS
        crop = crop.resize((new_w, new_h), resample)

    os.makedirs(os.path.dirname(out), exist_ok=True)
    crop.save(out)
    emit({
        "ok": True,
        "path": out,
        "width": crop.width,
        "height": crop.height,
        "sourceRegion": [x1, y1, x2, y2],
        "sourceWidth": src_w,
        "sourceHeight": src_h,
        "scale": round(scale, 3),
        "bytes": os.path.getsize(out),
        "hint": "看图时记住：图上的 (px,py) 换算回原图是 x=%d+px/%.3f, y=%d+py/%.3f"
                % (x1, scale, y1, scale),
    })


def cmd_grid(args):
    im, path = load_image(args.get("image"))
    x1, y1, x2, y2 = parse_region(args.get("region"), im.width, im.height)
    cell = int(args.get("cell") or 50)
    scale = args.get("scale")
    out = args.get("out")
    if not out:
        die("NO_OUT", "缺少 out 参数（绝对输出路径）")
    if cell < 5:
        die("BAD_CELL", "cell 至少 5 像素")

    crop = im.convert("RGB").crop(crop_box(x1, y1, x2, y2))
    src_w, src_h = crop.size
    if scale is None:
        longest = max(src_w, src_h)
        scale = min(12.0, max(1.0, 1100.0 / max(1, longest))) if longest < 1100 else 1.0
    scale = float(scale)
    if scale != 1.0:
        crop = crop.resize(
            (max(1, int(round(src_w * scale))), max(1, int(round(src_h * scale)))),
            Image.NEAREST,
        )

    draw = ImageDraw.Draw(crop, "RGBA")
    font = get_font(max(11, int(13 * min(scale, 3))))
    line_color = (0, 120, 255, 90)
    major_color = (255, 60, 60, 130)

    # 竖线 + 顶部标原图 x 坐标
    gx = 0
    while gx <= src_w:
        px = int(round(gx * scale))
        is_major = (gx % (cell * 5) == 0)
        draw.line([(px, 0), (px, crop.height)], fill=major_color if is_major else line_color, width=1)
        if gx % cell == 0:
            label = str(x1 + gx)
            tw = draw.textlength(label, font=font)
            draw.rectangle([px, 0, px + tw + 3, int(14 * min(scale, 2.2))], fill=(255, 255, 255, 210))
            draw.text((px + 1, 0), label, fill=(180, 0, 0, 255), font=font)
        gx += cell

    # 横线 + 左侧标原图 y 坐标
    gy = 0
    while gy <= src_h:
        py = int(round(gy * scale))
        is_major = (gy % (cell * 5) == 0)
        draw.line([(0, py), (crop.width, py)], fill=major_color if is_major else line_color, width=1)
        if gy % cell == 0:
            label = str(y1 + gy)
            tw = draw.textlength(label, font=font)
            draw.rectangle([0, py, tw + 3, py + int(14 * min(scale, 2.2))], fill=(255, 255, 255, 210))
            draw.text((1, py), label, fill=(180, 0, 0, 255), font=font)
        gy += cell

    os.makedirs(os.path.dirname(out), exist_ok=True)
    crop.save(out)
    emit({
        "ok": True,
        "path": out,
        "width": crop.width,
        "height": crop.height,
        "sourceRegion": [x1, y1, x2, y2],
        "scale": round(scale, 3),
        "cell": cell,
        "gridOrigin": [x1, y1],
        "bytes": os.path.getsize(out),
        "hint": "网格线上标的数字就是原图坐标；报位置时直接念这个数。",
    })


def _row_runs(row, min_len):
    """一行里所有长度 >= min_len 的暗像素连续段，返回 [(x1, x2)] 闭区间。"""
    d = np.diff(np.concatenate(([0], row.astype(np.int8), [0])))
    starts = np.flatnonzero(d == 1)
    ends = np.flatnonzero(d == -1) - 1
    return [(int(s), int(e)) for s, e in zip(starts, ends) if e - s + 1 >= min_len]


def _group_runs(runs, tol):
    """
    把逐行 run 合并成「线带」。
    runs: [(pos, a, b)]，pos 是扫描方向的行号，a/b 是另一轴上的起止。
    返回 [{a, b, pos0, pos1}]。
    """
    groups = []
    for pos, a, b in runs:
        target = None
        for g in groups:
            if g["pos1"] >= pos - 2 and abs(g["am"] - a) <= tol and abs(g["bm"] - b) <= tol:
                target = g
                break
        if target is None:
            groups.append({"am": float(a), "bm": float(b), "pos0": pos, "pos1": pos, "n": 1})
        else:
            n = target["n"] + 1
            target["am"] = (target["am"] * target["n"] + a) / n
            target["bm"] = (target["bm"] * target["n"] + b) / n
            target["n"] = n
            target["pos1"] = pos
    return groups


def cmd_scan(args):
    im, path = load_image(args.get("image"))
    x1, y1, x2, y2 = parse_region(args.get("region"), im.width, im.height)
    axis = str(args.get("axis") or "both").lower()
    min_len = int(args.get("minLen") or 18)
    close_r = int(args.get("close") or 0)
    open_r = int(args.get("open") or 0)
    merge_tol = int(args.get("mergeTol") or 3)
    max_lines = int(args.get("maxLines") or 120)
    invert = bool(args.get("invert"))

    gray = to_gray_array(im.crop(crop_box(x1, y1, x2, y2)))
    threshold = args.get("threshold")
    if threshold is None:
        threshold = otsu_threshold(gray)
    threshold = int(threshold)

    # 默认「暗的是线」；invert=true 用于白线深底。
    mask = (gray <= threshold) if not invert else (gray > threshold)
    if open_r > 0:
        mask = morphological(mask, "open", open_r)
    if close_r > 0:
        mask = morphological(mask, "close", close_r)

    result = {
        "ok": True,
        "size": [im.width, im.height],
        "region": [x1, y1, x2, y2],
        "threshold": threshold,
        "minLen": min_len,
        "axes": {},
    }

    if axis in ("both", "h", "horizontal"):
        runs = []
        for y in range(mask.shape[0]):
            for a, b in _row_runs(mask[y], min_len):
                runs.append((y, a, b))
        groups = _group_runs(runs, merge_tol)
        groups.sort(key=lambda g: (-(g["bm"] - g["am"]), g["pos0"]))
        lines = []
        for g in groups[:max_lines]:
            lines.append([
                int(round(g["am"])) + x1,
                int(round(g["bm"])) + x1,
                g["pos0"] + y1,
                g["pos1"] + y1,
                g["pos1"] - g["pos0"] + 1,
            ])
        result["axes"]["h"] = lines
        result["hCount"] = len(groups)
        # 顶层也给一份：工具描述与 README 都把 h/v 写成顶层字段，
        # 模型照文档去读 result.h 时不该落空。axes 保留给旧调用方。
        result["h"] = lines

    if axis in ("both", "v", "vertical"):
        runs = []
        for x in range(mask.shape[1]):
            for a, b in _row_runs(mask[:, x], min_len):
                runs.append((x, a, b))
        groups = _group_runs(runs, merge_tol)
        groups.sort(key=lambda g: (-(g["bm"] - g["am"]), g["pos0"]))
        lines = []
        for g in groups[:max_lines]:
            lines.append([
                int(round(g["am"])) + y1,
                int(round(g["bm"])) + y1,
                g["pos0"] + x1,
                g["pos1"] + x1,
                g["pos1"] - g["pos0"] + 1,
            ])
        result["axes"]["v"] = lines
        result["vCount"] = len(groups)
        result["v"] = lines

    result["format"] = {
        "h": "[x1, x2, yTop, yBottom, thickness] 一条水平线（原图坐标）",
        "v": "[y1, y2, xLeft, xRight, thickness] 一条竖直线（原图坐标）",
    }
    result["coverage"] = round(float(mask.mean()), 4)
    emit(result)


def cmd_colors(args):
    im, path = load_image(args.get("image"))
    x1, y1, x2, y2 = parse_region(args.get("region"), im.width, im.height)
    top = int(args.get("top") or 8)

    region = im.convert("RGB").crop(crop_box(x1, y1, x2, y2))
    # 缩到 160px 再统计：既快又能抹掉细线噪声。
    region.thumbnail((160, 160), Image.NEAREST)
    arr = np.asarray(region, dtype=np.uint8).reshape(-1, 3)
    # 量化到 4bit/通道，避免同色被拆成一堆近似值。
    quant = (arr >> 3) << 3
    keys, counts = np.unique(quant, axis=0, return_counts=True)
    order = np.argsort(-counts)[:top]
    total = counts.sum()
    colors = []
    for i in order:
        rgb = [int(v) for v in keys[i]]
        colors.append({
            "hex": "#%02x%02x%02x" % tuple(rgb),
            "rgb": rgb,
            "pct": round(float(counts[i]) / float(total) * 100, 2),
        })
    emit({
        "ok": True,
        "region": [x1, y1, x2, y2],
        "sampled": int(total),
        "colors": colors,
    })


def cmd_diff(args):
    a, path_a = load_image(args.get("a"))
    b, path_b = load_image(args.get("b"))
    out = args.get("out")
    if not out:
        die("NO_OUT", "缺少 out 参数（绝对输出路径）")

    if a.size != b.size:
        b = b.convert(a.mode).resize(a.size, Image.LANCZOS)
    region = args.get("region")
    x1, y1, x2, y2 = parse_region(region, a.width, a.height)

    ga = to_gray_array(a).astype(np.int16)
    gb = to_gray_array(b).astype(np.int16)
    sub = slice(y1, y2), slice(x1, x2)
    delta = np.abs(ga[sub] - gb[sub]).astype(np.uint8)

    tol = int(args.get("tol") or 24)
    changed = delta > tol
    changed_pct = round(float(changed.mean()) * 100, 3)

    bbox = None
    if changed.any():
        ys, xs = np.nonzero(changed)
        bbox = [int(xs.min()) + x1, int(ys.min()) + y1, int(xs.max()) + x1 + 1, int(ys.max()) + y1 + 1]

    # 热力图：底色用原图压暗，差异处上色（越大越红）。
    base = a.convert("RGB").crop(crop_box(x1, y1, x2, y2))
    base = Image.eval(base, lambda v: int(v * 0.35 + 150))
    heat = np.zeros((delta.shape[0], delta.shape[1], 4), dtype=np.uint8)
    heat[..., 0] = 255
    heat[..., 1] = np.clip(200 - delta.astype(np.int16) * 2, 0, 255).astype(np.uint8)
    heat[..., 2] = 0
    heat[..., 3] = np.clip(delta.astype(np.int16) * 3, 0, 230).astype(np.uint8)
    overlay = Image.fromarray(heat, "RGBA")
    merged = base.convert("RGBA")
    merged.alpha_composite(overlay)
    merged = merged.convert("RGB")

    os.makedirs(os.path.dirname(out), exist_ok=True)
    merged.save(out)

    emit({
        "ok": True,
        "path": out,
        "changedPct": changed_pct,
        "changedPixels": int(changed.sum()),
        "totalPixels": int(changed.size),
        "bbox": bbox,
        "maxDelta": int(delta.max()),
        "meanDelta": round(float(delta.mean()), 2),
        "tol": tol,
        "size": [a.width, a.height],
    })


def _douglas_peucker(points, epsilon):
    """折线简化；points 是 (N,2) 的 numpy 数组。"""
    if len(points) < 3:
        return points
    start, end = points[0], points[-1]
    line = end - start
    norm = float(np.hypot(line[0], line[1]))
    if norm < 1e-9:
        dists = np.hypot(*(points - start).T)
    else:
        # 手算叉积，避免 np.cross 对二维向量的弃用警告（numpy 2.x）。
        rel = points - start
        dists = np.abs(line[0] * rel[:, 1] - line[1] * rel[:, 0]) / norm
    idx = int(np.argmax(dists))
    if dists[idx] > epsilon:
        left = _douglas_peucker(points[: idx + 1], epsilon)
        right = _douglas_peucker(points[idx:], epsilon)
        return np.vstack((left[:-1], right))
    return np.vstack((start, end))


def _trace_contour(mask):
    """Marching-squares 的简化版：沿边界像素走一圈，返回闭合点列。"""
    h, w = mask.shape
    ys, xs = np.nonzero(mask)
    if len(xs) == 0:
        return None
    # 从最上面的点开始，顺时针沿边界走。
    start = (int(ys[np.argmin(ys * w + xs)]), int(xs[np.argmin(ys * w + xs)]))
    dirs = [(0, 1), (1, 0), (0, -1), (-1, 0)]
    d = 0
    y, x = start
    path = [(x, y)]
    limit = h * w * 4
    for _ in range(limit):
        moved = False
        for k in range(4):
            nd = (d + k) % 4
            dy, dx = dirs[nd]
            ny, nx = y + dy, x + dx
            if 0 <= ny < h and 0 <= nx < w and mask[ny, nx]:
                # 右手法则：能走就转右，保持贴边
                y, x, d = ny, nx, (nd - 1) % 4
                path.append((x, y))
                moved = True
                break
        if not moved:
            break
        if (x, y) == start and len(path) > 2:
            break
    return np.array(path, dtype=np.float64)


def cmd_trace(args):
    im, path = load_image(args.get("image"))
    x1, y1, x2, y2 = parse_region(args.get("region"), im.width, im.height)
    out = args.get("out")
    if not out:
        die("NO_OUT", "缺少 out 参数（绝对输出路径）")
    epsilon = float(args.get("epsilon") or 1.5)

    gray = to_gray_array(im.crop(crop_box(x1, y1, x2, y2)))
    threshold = args.get("threshold")
    if threshold is None:
        threshold = otsu_threshold(gray)
    mask = gray <= int(threshold)
    mask = morphological(mask, "close", 1)

    contour = _trace_contour(mask)
    if contour is None:
        die("EMPTY", "二值化后没有任何前景像素，检查 threshold/invert")

    simplified = _douglas_peucker(contour, epsilon)
    pts = " ".join("%.1f,%.1f" % (p[0] + x1, p[1] + y1) for p in simplified)

    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d" '
        'viewBox="%d %d %d %d">'
        '<polygon points="%s" fill="none" stroke="#000" stroke-width="1"/>'
        "</svg>"
    ) % (im.width, im.height, x1, y1, x2 - x1, y2 - y1, pts)

    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf-8") as fh:
        fh.write(svg)
    emit({
        "ok": True,
        "path": out,
        "points": int(len(simplified)),
        "sourcePoints": int(len(contour)),
        "bytes": os.path.getsize(out),
        "threshold": int(threshold),
        "note": "只追踪了最大的一个轮廓；需要多个对象时按区域分别 trace。",
    })


COMMANDS = {
    "info": cmd_info,
    "crop": cmd_crop,
    "grid": cmd_grid,
    "scan": cmd_scan,
    "colors": cmd_colors,
    "diff": cmd_diff,
    "trace": cmd_trace,
}


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        die("BAD_COMMAND", "用法：pix.py <%s>" % "|".join(COMMANDS))
    args = read_args()
    try:
        COMMANDS[sys.argv[1]](args)
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001
        import traceback
        traceback.print_exc(file=sys.stderr)
        die("INTERNAL", "%s: %s" % (type(exc).__name__, exc))


if __name__ == "__main__":
    main()

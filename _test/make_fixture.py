"""生成测试用的小图，避免测试依赖任何真实照片或用户文件。

画一个「一眼能验证」的合成图：白底 + 黑框 + 几条已知坐标的直线 +
一个已知主色块。坐标都是写死的常量，测试断言可以精确对得上。

用法：
    python make_fixture.py            # 写到 _test/fixture.png
    python make_fixture.py <输出路径>
"""

import os
import sys

from PIL import Image, ImageDraw

# 写死的几何：宽 240、高 120。测试里断言 pix_info 的尺寸就是这两个数。
W, H = 240, 120

# 一条水平线、一条竖直线，用来验证 pix_scan 找得到线段。
HLINE_Y = 40
HLINE_X1, HLINE_X2 = 20, 220
VLINE_X = 60
VLINE_Y1, VLINE_Y2 = 40, 100

# 一个纯色块，用来验证 pix_colors 的主色统计与 crop 的闭区间。
BLOCK = (170, 60, 219, 79)  # x1, y1, x2, y2（闭区间，宽 50 高 20）
BLOCK_RGB = (200, 40, 40)


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "fixture.png"
    )
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)

    im = Image.new("RGB", (W, H), (255, 255, 255))
    d = ImageDraw.Draw(im)

    # 黑色水平线（2px 粗，闭区间 y = HLINE_Y..HLINE_Y+1）
    d.rectangle([HLINE_X1, HLINE_Y, HLINE_X2, HLINE_Y + 1], fill=(0, 0, 0))
    # 黑色竖直线
    d.rectangle([VLINE_X, VLINE_Y1, VLINE_X + 1, VLINE_Y2], fill=(0, 0, 0))
    # 红色块（内部用半开区间画，便于和 crop 的闭区间对照）
    x1, y1, x2, y2 = BLOCK
    d.rectangle([x1, y1, x2 - 1, y2 - 1], fill=BLOCK_RGB)

    im.save(out)
    print(out)


if __name__ == "__main__":
    main()

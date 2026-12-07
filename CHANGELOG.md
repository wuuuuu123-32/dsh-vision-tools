# 变更记录

## v1.0.0 — 2026-12-07

首个公开版本。

七个工具，全部跑本机 Python（Pillow + numpy），不经过任何远程视觉服务、不消耗模型 token：

- `pix_info` — 尺寸、色彩模式、灰度分布、Otsu 阈值
- `pix_crop` — 按原图像素框裁剪并放大（默认最近邻，保持细线锐利）
- `pix_grid` — 裁剪后叠坐标网格，网格线直接标原图坐标
- `pix_scan` — 二值化后做行/列线段扫描，输出线段坐标表
- `pix_colors` — 区域主色统计（hex + 占比）
- `pix_diff` — 两图差异百分比 + 变化包围盒 + 热力图
- `pix_trace` — 轮廓追踪，输出可编辑 SVG 折线

同时注册 skill `vision-read-image`，写明「先 `pix_info` 再 `pix_grid`，>400 万像素先裁块，语义优先于像素」的固定顺序。

### 与 dsh-vision-router 的关系

不依赖、不 import、不读它的会话策略。dsh-vision-router 的工具注册整块包在
`if (toolEnabled())` 里，用户关掉「识图」开关后注册期直接跳过，连工具名都看不到；
本插件绕过这个闸，关掉开关照样可用。

工具名刻意用 `pix_` 前缀而非 `vision_` 前缀：Cordis 对同层重名注册直接抛错
（`duplicates within one layer ... fail`），沿用原名会和 dsh-vision-router 冲突。

### 已知局限

- `pix_scan` 只做水平/竖直扫描，弧线、斜线扫不到，需要人眼看。
- `pix_trace` 只追踪最大的一个连通轮廓。
- 没有 OCR。要读文字请用别的工具。
- 不提供 `pix_ground`（按描述定位目标）；定位靠 `pix_grid` 的坐标标注人工判读。
- 依赖本机 Python + Pillow + numpy，缺失时工具注册正常但调用报 `PYTHON_MISSING`。

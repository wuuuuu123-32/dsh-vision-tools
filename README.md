# dsh-vision-tools

像素级读图工具，**不受「识图」开关影响**。

给 DSH 注册 7 个工具：`pix_info` / `pix_crop` / `pix_grid` / `pix_scan` / `pix_colors` / `pix_diff` / `pix_trace`，
外加一个常驻技能 `vision-read-image`。

---

## 为什么要有这个插件

`dsh-vision-router` 的 `vision_*` 工具整块被一个 `if (toolEnabled())` 包住
（`index.js:2819`），而 `toolEnabled()` 读的是会话级 vision policy。
用户在界面上关掉「识图」开关之后，policy 写成 `enabled: false`，
于是所有 `vision_*` **在注册期就被跳过**——模型连工具名都看不到，子代理也一样。

但那些工具里有一半是纯本地像素操作（裁剪、取色、线段扫描、矢量化），
跟「要不要调用远程视觉模型」毫无关系，不该被一起关掉。

本插件的做法是**另起一个插件**，注册路径上不读任何 vision policy、
也不 import `dsh-vision-router`，所以开关关不关都照常工作。

---

## 安装

```powershell
dsh plugin --profile <你在用的 profile> add github:wuuuuu123-32/dsh-vision-tools
```

装完重启 DSH。插件是 Host 插件，没有界面，装好之后 7 个 `pix_*` 工具直接出现在工具列表里。

想锁版本就带 tag：`add github:wuuuuu123-32/dsh-vision-tools#v1.0.0`。
不带 tag 时跟的是默认分支的最新提交，**可能比最近一次验收的版本新**。

本机开发时也可以直接链目录：`dsh plugin --profile <profile> add link:D:\path\to\dsh-vision-tools`。

### 依赖

只需要**本机 Python 3.9+ 且装了 Pillow 与 numpy**。插件会自动探测解释器：

1. `config.pythonPath`
2. 环境变量 `DSH_VISION_PYTHON`
3. `PATH` 里的 `python` / `python3` / `py`
4. `D:\anaconda3\python.exe`（Windows 上装了 Anaconda 的常见位置）
5. `%LOCALAPPDATA%\Programs\Python\Python313\python.exe`

每个候选都会跑一次 `import PIL, numpy` 验证，第一个通过的才用。

装依赖：

```powershell
python -m pip install pillow numpy
```

**不需要**：sharp、Node 原生模块、任何 API key、任何网络。

**探测失败的报错**：七个工具都会返回
`{"ok": false, "code": "PYTHON_MISSING", "message": "找不到可用的 Python（需要 Pillow + numpy）"}`
并在 `tried` 字段里列出试过的解释器。看到这个就装依赖，或者用 `pythonPath` 指一个。
探测失败的结果只缓存 30 秒，装完依赖不必重启 DSH。

---

## 配置

`cordis.patch.yml` 里那段 `config:` 全部可选：

| 键 | 默认 | 说明 |
|---|---|---|
| `pythonPath` | 自动探测 | 指定解释器 |
| `outDir` | `<会话工作区>/.vision-tools` | 产物目录 |
| `timeoutMs` | `300000` | 单次调用超时 |
| `enabled` | `true` | 本插件自己的开关，`false` 时整个插件不注册 |

注意 `enabled` 是**本插件**的开关，跟「识图」开关没有关系。

---

## 工具

所有坐标都是**原图像素坐标**（左上角原点，x 向右、y 向下，**闭区间**：`x2`、`y2` 那一列/行包含在内）。
`region` 统一写 `"x1,y1,x2,y2"`，所以宽 = `x2-x1+1`、高 = `y2-y1+1`。
`region="0,0,0,0"` 表示左上角那**一个**像素（输出 1×1），不是空图。

### `pix_info`

先看尺寸、色彩模式、灰度分布、Otsu 阈值。

```jsonc
{ "image": "D:\\x\\scan.png" }
```

返回里的 `otsuThreshold` 决定后面 `pix_scan` 要不要 `invert`：
底色白、线是黑的 → 不用 invert；黑底白线 → `invert: true`。

### `pix_crop`

裁剪 + 放大。不传 `scale` 时自动放大到长边约 1200（NEAREST，保持细线锐利）。

```jsonc
{ "image": "...", "region": "855,290,1140,420", "scale": 6 }
```

返回的 `hint` 里有「图上坐标 → 原图坐标」的换算公式。

### `pix_grid`

裁剪 + 叠坐标网格，**网格线上标的数字就是原图坐标**。

```jsonc
{ "image": "...", "region": "855,290,1140,420", "cell": 20, "scale": 6 }
```

这是读接线图最关键的一步：看一眼就知道「那个与非门在 (1020,355)」，
不用靠盲猜坐标反复试。`cell` 是原图像素间距，细部用 10 到 20。

### `pix_scan`

二值化后做行/列扫描，输出**线段坐标表**。

```jsonc
{ "image": "...", "region": "...", "axis": "both", "minLen": 25 }
```

返回：

- `h`: `[x1, x2, yTop, yBottom, 厚度]` —— 水平线
- `v`: `[y1, y2, xLeft, xRight, 厚度]` —— 竖直线

**局限**：只对**直线**有效。门体的圆弧会被拆成很多条短横线（弧线在每一行只有几个像素宽），
所以扫描结果适合判断「导线怎么连」，不适合判断「这个门是 AND 还是 OR」——
后者要用 `pix_grid` 放大看。

`open` / `close` 是形态学去噪/接断线半径（numpy 手写，不需要 scipy）。

### `pix_colors`

统计主色（hex + 占比）。先缩到 160px 再量化到 4bit/通道，
避免同色被拆成一堆近似值。用来判断扫描件底色、区分彩色标记。

### `pix_diff`

两张图的像素差异：差异百分比、变化区域包围盒、热力图 PNG。

```jsonc
{ "a": "...", "b": "...", "tol": 24 }
```

### `pix_trace`

二值轮廓 → SVG 折线（Douglas-Peucker）。只追踪**最大的一个**连通轮廓；
需要多个对象时按区域分别 trace。

---

## 错误处理

失败一律返回结构化 JSON，不静默失败：

```jsonc
{ "ok": false, "code": "NOT_FOUND", "message": "文件不存在：..." }
```

`code` 取值：`NOT_FOUND` / `BAD_REGION` / `INPUT` / `PYTHON_MISSING` /
`SCRIPT_MISSING` / `TIMEOUT` / `SPAWN_FAIL` / `BAD_OUTPUT`。

`INPUT` 里最常见的一种：传了 `sha256:...` 这种附件 id。
`pix_*` 只接受**本地文件路径**，要先把附件存成文件再传路径。

---

## 实现要点

- **参数走 stdin 的 UTF-8 JSON**，不走 argv —— Windows 下中文/空格路径放进命令行会被 code page 吃掉。
- **stdout 只输出一行 JSON**，诊断走 stderr。
- 并发上限 4，超出排队，避免一次扇出起几十个 Python。
- 超时 `SIGKILL` 并返回 `TIMEOUT`。

---

## 测试

```powershell
python _test\run.py     # 直接打 pix.py，13 条断言
node _test\offline.mjs  # 用假 cordis ctx 加载插件，逐个调工具
```

两条都会先用 `_test/make_fixture.py` 合成一张 240×120 的测试图
（白底 + 一条已知坐标的横线、一条竖线、一个红色块），
**不依赖任何真实照片**，所以仓库里不放图片。退出码 0 表示全过。

---

## 已知局限

1. `pix_scan` 对弧线无效（见上）。
2. `pix_trace` 只追最大轮廓。
3. 没有 OCR。要读文字用 `pix_crop` 放大后交给模型自己看。
4. 不提供 `pix_ground`（「这句话在图里哪个位置」）。这个能力依赖视觉模型，
   本地做不了，需要时用 `pix_grid` 目视定位。

---

## License

MIT

---

## 变更记录

- 2026-12-07 交付前会审（GPT）后修正三处：
  1. **坐标契约 bug**：`region` 文档写闭区间，实现却把 x2,y2 当半开区间（pix.py 里直接 im.crop((x1,y1,x2,y2))），
     实际少裁一列一行。现在统一走 crop_box()，宽 = x2-x1+1。已补边界用例：
     `0,0,0,0` → 1×1、5,5,5,5 → 1×1、1360,585,1362,600 → 2×2（夹紧到 1360,585,1361,586）、
     855,290,1140,420 → 286×131、无 region → 原图 1362×587。
  2. **skill 静默跳过**：ctx.get('skills') 拿不到服务时原来什么都不说，模型只看到工具、
     不知道什么时候该用。现在 console.warn 一条可查的告警。
  3. **探测失败永久缓存**：pythonProbe 原来只存一次结果，用户装完 Pillow 重试也永远报
     PYTHON_MISSING。现在成功结果按 config.pythonPath 分别缓存，失败结果只缓存 30 秒。
  4. **skill 正文的「固定顺序」改成「按需选工具」**：原来写成 pix_info → pix_grid → pix_scan → pix_crop
     像必经流程，简单情形会白调三次。现在按「卡在哪一步就调哪个」组织。
/**
 * dsh-vision-tools — 像素级读图工具，独立于任何「识图」开关。
 *
 * 为什么单独做这个插件（2026-12-07 事故驱动）：
 *   dsh-vision-router 的 vision_* 工具整块被 `if (toolEnabled())` 包住
 *   （index.js:2819），而 toolEnabled 读的是 session 级 vision policy。
 *   用户在界面上关掉「识图」开关后，policy 写成 enabled:false，于是
 *   所有 vision_* 在注册期就被跳过 —— 模型连工具名都看不到，子代理也一样。
 *   但那些工具里有一半是纯本地像素操作（裁剪/取色/扫描/矢量化），
 *   跟「要不要调用远程视觉模型」毫无关系，不该被一起关掉。
 *
 * 本插件的原则：
 *   1. 注册路径上不读任何 vision policy，也不 import dsh-vision-router。
 *   2. 图像处理走本机 Python（Pillow + numpy），不依赖 sharp（实测插件目录
 *      里 require 不到 sharp，只有 asar.unpacked 里的原生二进制）。
 *   3. 参数走 stdin 的 UTF-8 JSON，不走 argv —— Windows 下中文/空格路径
 *      放进命令行会被 code page 吃掉。
 *   4. 所有失败都返回结构化错误（code + message + stderr 摘要），
 *      不静默失败。
 *
 * @module dsh-vision-tools
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 插件名（cordis.patch.yml 里的 id 必须与之一致）。 */
export const name = 'dsh-vision-tools'

/** 需要的宿主服务。 */
export const inject = ['tools']

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'scripts', 'pix.py')

/** 默认超时：读图操作都是本地的，5 分钟够跑完任何一张 A4 扫描件。 */
const DEFAULT_TIMEOUT_MS = 300_000

/** 同时在跑的子进程上限，防止一次扇出把机器打满。 */
const MAX_CONCURRENT = 4

let running = 0
const queue = []

/**
 * 解释器候选。先看配置，再看环境变量，最后是 PATH 里的 python。
 * 每个候选都会被 `-c "import PIL,numpy"` 验一次，验不过就换下一个。
 */
function pythonCandidates(config) {
  const list = []
  if (config?.pythonPath) list.push(config.pythonPath)
  if (process.env.DSH_VISION_PYTHON) list.push(process.env.DSH_VISION_PYTHON)
  list.push('python', 'python3', 'py')
  list.push('D:\\anaconda3\\python.exe')
  list.push(join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Python', 'Python313', 'python.exe'))
  return list.filter((p) => typeof p === 'string' && p.length > 0)
}

function execOnce(exe, args, { input, timeoutMs = 60_000 } = {}) {
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(exe, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
    } catch (error) {
      resolvePromise({ code: -1, stdout: '', stderr: String(error?.message ?? error), spawnError: true })
      return
    }
    const out = []
    const err = []
    let settled = false
    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(payload)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* 进程可能已经退出 */
      }
      finish({ code: -2, stdout: Buffer.concat(out).toString('utf8'), stderr: 'TIMEOUT', timedOut: true })
    }, timeoutMs)

    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => err.push(chunk))
    child.on('error', (error) => {
      finish({ code: -1, stdout: '', stderr: String(error?.message ?? error), spawnError: true })
    })
    child.on('close', (code) => {
      finish({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
    })

    if (input !== undefined) {
      child.stdin.on('error', () => {
        /* 子进程提前退出时 stdin 会 EPIPE，忽略即可，close 事件才是判据 */
      })
      child.stdin.end(input)
    } else {
      child.stdin.end()
    }
  })
}

/**
 * 找到第一个能 import PIL + numpy 的解释器。
 *
 * 缓存规则（都踩过）：
 * - 成功结果按 config.pythonPath 分别缓存 —— 改了配置要重新探测，不能吃旧结果。
 * - 失败结果只缓存 FAILURE_TTL_MS（30 秒）。用户可能刚装完 Pillow 就来重试，
 *   永久缓存会让「环境已经修好了」永远报 PYTHON_MISSING。
 */
const FAILURE_TTL_MS = 30_000
let pythonProbe // 见上方缓存规则

async function detectPython(config) {
  const key = String(config.pythonPath ?? '')
  if (pythonProbe !== undefined && pythonProbe.key === key) {
    const fresh = pythonProbe.exe !== undefined || Date.now() - pythonProbe.at < FAILURE_TTL_MS
    if (fresh) return pythonProbe
  }
  const probeCode = 'import sys,PIL,numpy;print(sys.version.split()[0],PIL.__version__,numpy.__version__)'
  const tried = []
  for (const exe of pythonCandidates(config)) {
    const res = await execOnce(exe, ['-X', 'utf8', '-c', probeCode], { timeoutMs: 20_000 })
    if (res.spawnError) {
      tried.push({ exe, error: res.stderr })
      continue
    }
    if (res.code === 0 && res.stdout.trim()) {
      pythonProbe = { key, at: Date.now(), exe, version: res.stdout.trim() }
      return pythonProbe
    }
    tried.push({ exe, error: (res.stderr || res.stdout || 'exit ' + res.code).trim().slice(0, 300) })
  }
  pythonProbe = { key, at: Date.now(), error: '找不到可用的 Python（需要 Pillow + numpy）', tried }
  return pythonProbe
}

/**
 * 跑一次 pix.py 子命令。
 * @returns {Promise<object>} 解析后的 JSON；失败时 ok:false 并带 code。
 */
async function runPix(subcommand, args, config) {
  const py = await detectPython(config)
  if (py.error) {
    return { ok: false, code: 'PYTHON_MISSING', message: py.error, tried: py.tried }
  }
  if (!existsSync(SCRIPT)) {
    return { ok: false, code: 'SCRIPT_MISSING', message: '找不到后端脚本：' + SCRIPT }
  }

  const timeoutMs = Number(config?.timeoutMs) > 0 ? Number(config.timeoutMs) : DEFAULT_TIMEOUT_MS
  const payload = JSON.stringify(args ?? {})

  const res = await execOnce(py.exe, ['-X', 'utf8', SCRIPT, subcommand], {
    input: Buffer.from(payload, 'utf8'),
    timeoutMs,
  })

  if (res.timedOut) {
    return { ok: false, code: 'TIMEOUT', message: `pix.py ${subcommand} 超过 ${timeoutMs}ms 未返回` }
  }
  if (res.spawnError) {
    return { ok: false, code: 'SPAWN_FAIL', message: res.stderr }
  }

  const text = (res.stdout || '').trim()
  let parsed
  if (text) {
    try {
      parsed = JSON.parse(text.split('\n').filter(Boolean).pop())
    } catch {
      parsed = undefined
    }
  }
  if (parsed === undefined) {
    return {
      ok: false,
      code: 'BAD_OUTPUT',
      message: `pix.py ${subcommand} 退出码 ${res.code}，stdout 不是 JSON`,
      stderr: (res.stderr || '').slice(-1500),
      stdout: text.slice(-800),
    }
  }
  if (parsed.ok === false) {
    return { ...parsed, stderr: (res.stderr || '').slice(-1200) || undefined }
  }
  return parsed
}

/** 限制并发：超出上限就排队，避免一次扇出起几十个 Python。 */
async function withSlot(fn) {
  if (running >= MAX_CONCURRENT) {
    await new Promise((r) => queue.push(r))
  }
  running += 1
  try {
    return await fn()
  } finally {
    running -= 1
    const next = queue.shift()
    if (next) next()
  }
}

/** 输出目录：配置优先，否则放在工作区的 .vision-tools 下。 */
function outDir(config, exec) {
  const configured = config?.outDir
  if (typeof configured === 'string' && configured.length > 0) {
    return isAbsolute(configured) ? configured : resolve(process.cwd(), configured)
  }
  const cwd = exec?.agent?.session?.cwd ?? process.cwd()
  return join(cwd, '.vision-tools')
}

/** 把相对/附件式路径解析成绝对路径。 */
function resolveImage(input, exec) {
  if (typeof input !== 'string' || input.length === 0) {
    throw new Error('image 参数不能为空')
  }
  // 附件 id（sha256:...）不是文件路径，直接拒绝并给出可执行的替代方案。
  if (input.startsWith('sha256:')) {
    throw new Error(
      'pix_* 只接受本地文件路径，不接受附件 id。先把它存成文件（例如 read_image 之后用 pwsh 复制到工作区），再传路径。',
    )
  }
  if (isAbsolute(input)) return input
  const cwd = exec?.agent?.session?.cwd ?? process.cwd()
  return resolve(cwd, input)
}

/** 生成一个带时间戳的产物文件名。 */
function artifactPath(config, exec, stem, ext) {
  const dir = outDir(config, exec)
  mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const rand = Math.random().toString(36).slice(2, 7)
  return join(dir, `${stem}-${stamp}-${rand}.${ext}`)
}

/** 统一的结果渲染：成功给路径+尺寸，失败给 code + 可读原因。 */
const jsonOutput = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => {
    if (value && value.ok === false) {
      const lines = [`失败：${value.code ?? 'UNKNOWN'}`]
      if (value.message) lines.push(value.message)
      if (value.stderr) lines.push('--- stderr ---\n' + value.stderr)
      return [{ type: 'text', text: lines.join('\n') }]
    }
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  },
}

/** 所有工具共用的前置检查与错误包装。 */
async function guarded(exec, config, args, fn) {
  try {
    const image = resolveImage(args.image, exec)
    return await withSlot(() => fn(image))
  } catch (error) {
    return { ok: false, code: 'INPUT', message: String(error?.message ?? error) }
  }
}

/** 供工具描述复用的一句话：说明它不受开关影响。 */
const LOCAL_NOTE =
  '纯本地像素操作（本机 Python + Pillow/numpy），不调用任何远程视觉模型，不消耗模型 token，也不需要打开「识图」开关。'

/**
 * 注册全部工具。
 * @param ctx - cordis 上下文
 * @param config - 插件配置（见 README）
 */
export function apply(ctx, config = {}) {
  // 独立的 kill switch：用户仍能整体停用本插件，但那是本插件自己的开关，
  // 与 vision-router 的「识图」开关互不影响。
  if (config.enabled === false) return

  // ---------------------------------------------------------------- info
  ctx.tools.register({
    name: 'pix_info',
    description:
      '读取图片的基本信息：尺寸、色彩模式、灰度分布、Otsu 二值化阈值。' +
      '读扫描件/工程图之前先调它，用返回的 otsuThreshold 判断底图是深色线还是浅色线，再决定 scan 的 invert。' +
      LOCAL_NOTE,
    parameters: {
      type: 'object',
      properties: {
        image: { type: 'string', description: '本地图片路径（绝对路径，或相对会话工作区）' },
      },
      required: ['image'],
      additionalProperties: false,
    },
    output: jsonOutput,
    execute: (args, exec) =>
      guarded(exec, config, args, (image) => runPix('info', { image }, config)),
  })

  // ---------------------------------------------------------------- crop
  ctx.tools.register({
    name: 'pix_crop',
    description:
      '按原图像素坐标裁剪一块并放大，写出 PNG。region 用 "x1,y1,x2,y2"（原图坐标，闭区间）。' +
      '不传 scale 时自动放大到长边约 1200（细线从 2px 变到 10px 以上）；放大用最近邻，保持像素边界锐利。' +
      '返回的 hint 里有「图上坐标 → 原图坐标」的换算公式。' +
      '⚠️ 这是读图任务的第一步：不要为了裁一块图去写 PIL 脚本。' +
      LOCAL_NOTE,
    parameters: {
      type: 'object',
      properties: {
        image: { type: 'string', description: '本地图片路径' },
        region: { type: 'string', description: '原图像素框 "x1,y1,x2,y2"，越界会自动夹紧' },
        scale: { type: 'number', description: '放大倍数；省略则自动放大到长边约 1200' },
        resample: {
          type: 'string',
          enum: ['nearest', 'lanczos'],
          description: '重采样方式，默认 nearest（读线图用）；照片类可用 lanczos',
        },
        out: { type: 'string', description: '输出 PNG 绝对路径；省略则自动写到工作区 .vision-tools/' },
      },
      required: ['image'],
      additionalProperties: false,
    },
    output: jsonOutput,
    execute: (args, exec) =>
      guarded(exec, config, args, (image) => {
        const out = args.out ?? artifactPath(config, exec, 'crop', 'png')
        return runPix('crop', { ...args, image, out }, config)
      }),
  })

  // ---------------------------------------------------------------- grid
  ctx.tools.register({
    name: 'pix_grid',
    description:
      '裁剪一块并叠上坐标网格，网格线上标的数字就是**原图坐标**，再放大输出 PNG。' +
      '读电路图/表格/接线时用它：看一眼就知道「那个门在 (1020,355)」，不用再靠盲猜坐标反复试。' +
      'cell 是网格间距（原图像素），默认 50；细部可用 10~20。' +
      LOCAL_NOTE,
    parameters: {
      type: 'object',
      properties: {
        image: { type: 'string', description: '本地图片路径' },
        region: { type: 'string', description: '原图像素框 "x1,y1,x2,y2"；省略则整图' },
        cell: { type: 'integer', description: '网格间距（原图像素），默认 50' },
        scale: { type: 'number', description: '放大倍数；省略则自动放大到长边约 1100' },
        out: { type: 'string', description: '输出 PNG 绝对路径；省略则自动写到工作区 .vision-tools/' },
      },
      required: ['image'],
      additionalProperties: false,
    },
    output: jsonOutput,
    execute: (args, exec) =>
      guarded(exec, config, args, (image) => {
        const out = args.out ?? artifactPath(config, exec, 'grid', 'png')
        return runPix('grid', { ...args, image, out }, config)
      }),
  })

  // ---------------------------------------------------------------- scan
  ctx.tools.register({
    name: 'pix_scan',
    description:
      '二值化后做水平/竖直线段扫描，直接输出**线段坐标表**（原图坐标）。' +
      '这是代替「手写 PIL 脚本逐行扫像素」的核心工具：读电路接线、表格线、PCB 走线时，' +
      '一次调用就能拿到所有横线 [x1,x2,yTop,yBottom,厚度] 和竖线 [y1,y2,xLeft,xRight,厚度]，' +
      '再据此判断哪根线接哪个引脚。' +
      '参数：axis=both|h|v；minLen 最短线段（默认 18）；open/close 是形态学去噪/接断线半径；' +
      'threshold 省略则自动 Otsu；invert=true 用于白线深底。' +
      LOCAL_NOTE,
    parameters: {
      type: 'object',
      properties: {
        image: { type: 'string', description: '本地图片路径' },
        region: { type: 'string', description: '只扫描这块区域 "x1,y1,x2,y2"；省略则整图' },
        axis: { type: 'string', enum: ['both', 'h', 'v'], description: '扫描方向，默认 both' },
        minLen: { type: 'integer', description: '最短线段长度（像素），默认 18；小字/密线可降到 8' },
        threshold: { type: 'integer', description: '二值化阈值 0~255；省略用 Otsu' },
        invert: { type: 'boolean', description: 'true = 亮的是线（深底白线）' },
        open: { type: 'integer', description: '开运算半径，去孤立噪点' },
        close: { type: 'integer', description: '闭运算半径，接断线' },
        mergeTol: { type: 'integer', description: '同一条线的合并容差，默认 3' },
        maxLines: { type: 'integer', description: '每个方向最多返回多少条，默认 120' },
      },
      required: ['image'],
      additionalProperties: false,
    },
    output: jsonOutput,
    execute: (args, exec) =>
      guarded(exec, config, args, (image) => runPix('scan', { ...args, image }, config)),
  })

  // ---------------------------------------------------------------- colors
  ctx.tools.register({
    name: 'pix_colors',
    description:
      '统计一块区域的主色（hex + 占比）。用于判断扫描件底色、区分彩色标记、取设计稿配色。' +
      '先缩到 160px 再量化到 4bit/通道，避免同色被拆成一堆近似值。' +
      LOCAL_NOTE,
    parameters: {
      type: 'object',
      properties: {
        image: { type: 'string', description: '本地图片路径' },
        region: { type: 'string', description: '统计区域 "x1,y1,x2,y2"；省略则整图' },
        top: { type: 'integer', description: '返回前 N 个颜色，默认 8' },
      },
      required: ['image'],
      additionalProperties: false,
    },
    output: jsonOutput,
    execute: (args, exec) =>
      guarded(exec, config, args, (image) => runPix('colors', { ...args, image }, config)),
  })

  // ---------------------------------------------------------------- diff
  ctx.tools.register({
    name: 'pix_diff',
    description:
      '比较两张图的像素差异，输出差异百分比、变化区域的包围盒、以及一张热力图 PNG。' +
      '用于「改完的图和原图差在哪」「两个版本的扫描件是否同一张」。tol 是灰度容差（默认 24）。' +
      LOCAL_NOTE,
    parameters: {
      type: 'object',
      properties: {
        a: { type: 'string', description: '图 A 的本地路径' },
        b: { type: 'string', description: '图 B 的本地路径（尺寸不同会自动缩放到 A）' },
        region: { type: 'string', description: '只比较这块区域 "x1,y1,x2,y2"' },
        tol: { type: 'integer', description: '灰度容差，默认 24' },
        out: { type: 'string', description: '热力图 PNG 绝对路径；省略则自动写到工作区 .vision-tools/' },
      },
      required: ['a', 'b'],
      additionalProperties: false,
    },
    output: jsonOutput,
    execute: async (args, exec) => {
      try {
        const a = resolveImage(args.a, exec)
        const b = resolveImage(args.b, exec)
        const out = args.out ?? artifactPath(config, exec, 'diff', 'png')
        return await withSlot(() => runPix('diff', { ...args, a, b, out }, config))
      } catch (error) {
        return { ok: false, code: 'INPUT', message: String(error?.message ?? error) }
      }
    },
  })

  // ---------------------------------------------------------------- trace
  ctx.tools.register({
    name: 'pix_trace',
    description:
      '把一块区域的二值轮廓简化成 SVG 折线（Douglas-Peucker）。用于把扫描图里的符号/图标矢量化，' +
      '或把「手画的草图」变成可编辑路径。只追踪最大的一个连通轮廓。' +
      LOCAL_NOTE,
    parameters: {
      type: 'object',
      properties: {
        image: { type: 'string', description: '本地图片路径' },
        region: { type: 'string', description: '追踪区域 "x1,y1,x2,y2"' },
        epsilon: { type: 'number', description: '简化容差，默认 1.5；越大点越少' },
        threshold: { type: 'integer', description: '二值化阈值；省略用 Otsu' },
        out: { type: 'string', description: '输出 SVG 绝对路径；省略则自动写到工作区 .vision-tools/' },
      },
      required: ['image'],
      additionalProperties: false,
    },
    output: jsonOutput,
    execute: (args, exec) =>
      guarded(exec, config, args, (image) => {
        const out = args.out ?? artifactPath(config, exec, 'trace', 'svg')
        return runPix('trace', { ...args, image, out }, config)
      }),
  })

  // ---------------------------------------------------------------- skill
  // 光有工具不够：模型还得知道「什么时候该用、按什么顺序用」。
  // 这里注册一个常驻 skill，把读图的固定顺序写进技能目录。
  const skills = ctx.get('skills')
  if (skills === undefined || typeof skills.register !== 'function') {
    // 静默跳过会让模型只看到工具、不知道什么时候该用。留一条可查的告警。
    console.warn(
      '[dsh-vision-tools] skills 服务不可用，vision-read-image 技能未注册；' +
        '7 个 pix_* 工具仍可正常调用，但缺少「什么时候该用」的引导。',
    )
  } else {
    ctx.effect(() =>
      skills.register({
        name: 'vision-read-image',
        title: '读图（像素级）· Read Images Pixel-Precisely',
        description:
          '读扫描件、电路图、表格、截图时用的本地工具链：pix_crop / pix_grid / pix_scan / pix_info / pix_colors / pix_diff / pix_trace，按需选用。' +
          '不需要识图开关，不消耗 token。' +
          'Use for reading scanned diagrams, circuit schematics, tables and screenshots locally.',
        whenToUse:
          '任务里要看清一张图的具体细节时使用：读电路接线、核对表格数字、定位界面元素、比较两张图差异、' +
          '把符号矢量化。特别是「图里的细线/小字看不清」的时候 —— 先用这套工具，不要先写 PIL 脚本。',
        source: 'dsh-vision-tools',
        content: [
          '# 读图：先查工具，再写代码',
          '',
          '这套工具是**纯本地**的（本机 Python + Pillow/numpy），不调用远程视觉模型、不消耗 token，',
          '也**不需要**打开界面上的「识图」开关。',
          '',
          '## 按需选工具（不是必经流程）',
          '',
          '先判断这张图卡在哪一步，只调对应的那个：',
          '',
          '- **不知道图多大、底色是深是浅** → `pix_info`。一次就够，后面不用重复。',
          '- **知道大致位置，但不知道确切坐标** → `pix_grid`。裁一块并叠坐标网格，',
          '  网格线上标的数字就是原图坐标，看一眼就知道「那个与非门在 (1020,355)」，',
          '  不用再靠盲猜坐标反复试。**读接线图时这一步最省时间。**',
          '- **图里是直线/导线，想知道「哪根线接哪个引脚」** → `pix_scan` 拿线段坐标表，',
          '  比自己逐行扫像素快一个数量级。**注意它只对直线有效**：门体的圆弧会被拆成',
          '  一堆短横线，所以门型（AND 还是 OR、有没有取反小圈）不要指望 scan，要放大看。',
          '- **只需要更高倍率确认单个符号**（有没有取反小圈、是实心点还是交叉） → `pix_crop`。',
          '- **要判断两张图差在哪** → `pix_diff`。**要取设计稿配色/扫描件底色** → `pix_colors`。',
          '- **要把符号变成可编辑路径** → `pix_trace`。',
          '',
          '简单情形（只看某个数字、某一行文字）直接 `pix_crop` 放大就够，不要为了走流程全调一遍。',
          '',
          '## 硬规矩',
          '',
          '- 单张图超过约 400 万像素（2048×2048）时，DSH 会把图压下来，细节在进入模型前就丢了。',
          '  ⇒ **读接线/表格/小字，必须先用 `pix_crop` 或 `pix_grid` 裁块**，不要直接把整页大图丢进来。',
          '- 缩略图只能看版式，不能读细节。拿着 800px 宽的整页图读 2px 宽的导线，一定会读错。',
          '- 语义优先于像素：先看器件型号（74160 是十进制计数器 ⇒ 置数值必在 0~9），',
          '  用芯片语义一句话排除不可能的读数，再回去看像素。',
          '- 想写 PIL/numpy 裁剪或扫描脚本之前，先问一句：`pix_crop` / `pix_scan` / `pix_grid` 能不能直接做？',
          '  能就不写。',
          '',
          '## 输出约定',
          '',
          '所有坐标都是**原图像素坐标**（左上角原点，x 向右、y 向下，闭区间）。',
          '`pix_scan` 的返回里 `h` 是 `[x1, x2, yTop, yBottom, 厚度]`，`v` 是 `[y1, y2, xLeft, xRight, 厚度]`。',
          '产物默认写到会话工作区的 `.vision-tools/` 下，可用 `out` 指定别处。',
        ].join('\n'),
      }),
    )
  }
}

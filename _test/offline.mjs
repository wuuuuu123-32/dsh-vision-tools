/**
 * 离线自测：用一个假的 cordis ctx 加载插件，逐个调用工具。
 * 不依赖 DSH 运行时，也不需要任何真实照片 —— 测试图由 make_fixture.py 现场合成。
 *
 * 用法：node _test/offline.mjs
 * 退出码 0 = 全过。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, 'out')
const FIXTURE = join(HERE, 'fixture.png')

// 合成测试图：白底 240×120 + 一条水平线(y=40..41, x=20..220) + 一条竖直线
// (x=60..61, y=40..100) + 一个红色块 (170,60)-(219,79)。坐标都写死在 make_fixture.py。
function ensureFixture() {
  if (existsSync(FIXTURE)) return
  const py = process.env.DSH_VISION_PYTHON || 'python'
  execFileSync(py, [join(HERE, 'make_fixture.py'), FIXTURE], { stdio: 'inherit' })
}

const registered = new Map()
const skills = []

const ctx = {
  tools: {
    register(def) {
      if (registered.has(def.name)) throw new Error('duplicate tool ' + def.name)
      registered.set(def.name, def)
      return () => registered.delete(def.name)
    },
  },
  get(name) {
    if (name === 'skills') {
      return {
        register(def) {
          skills.push(def)
          return () => {}
        },
      }
    }
    return undefined
  },
  effect(fn) {
    fn()
  },
}

ensureFixture()
mkdirSync(OUT, { recursive: true })

apply(ctx, { outDir: OUT })

console.log('注册的工具：', [...registered.keys()].join(', '))
console.log('注册的 skill：', skills.map((s) => s.name).join(', '))

const exec = { agent: { session: { cwd: OUT } } }

async function call(toolName, args) {
  const def = registered.get(toolName)
  if (!def) throw new Error('未注册：' + toolName)
  const value = await def.execute(args, exec)
  const rendered = def.output.render(args, value)
  return { value, text: rendered.map((r) => r.text).join('\n') }
}

// 断言：任何一条不满足都算失败，最后一起报。
const checks = []
function expect(label, condition, detail) {
  checks.push({ label, ok: Boolean(condition), detail })
  console.log(`${condition ? '  ✓' : '  ✗'} ${label}${condition ? '' : '  ← ' + JSON.stringify(detail)}`)
}

const cases = [
  ['pix_info', { image: FIXTURE }],
  ['pix_crop', { image: FIXTURE, region: '170,60,219,79', scale: 2, out: join(OUT, 'c1.png') }],
  ['pix_grid', { image: FIXTURE, region: '10,30,230,110', cell: 20, scale: 3, out: join(OUT, 'g1.png') }],
  ['pix_scan', { image: FIXTURE, minLen: 20 }],
  ['pix_colors', { image: FIXTURE, top: 3 }],
  ['pix_diff', { a: FIXTURE, b: FIXTURE, out: join(OUT, 'd1.png') }],
  ['pix_trace', { image: FIXTURE, region: '160,50,230,90', epsilon: 1.0, out: join(OUT, 't1.svg') }],
]

let failures = 0
for (const [tool, args] of cases) {
  const started = Date.now()
  const { value, text } = await call(tool, args)
  const ms = Date.now() - started
  const ok = value.ok !== false
  if (!ok) failures += 1
  console.log(`\n=== ${tool} ${ok ? 'OK' : 'FAIL'} ${ms}ms`)
  console.log(text.slice(0, 700))

  if (tool === 'pix_info' && ok) {
    expect('pix_info 尺寸 = 240×120', value.width === 240 && value.height === 120, value)
  }
  if (tool === 'pix_crop' && ok) {
    // region 是闭区间 (170,60)-(219,79) ⇒ 宽 50、高 20；scale=2 ⇒ 100×40
    expect('pix_crop 闭区间 50×20 @2x = 100×40', value.width === 100 && value.height === 40, value)
  }
  if (tool === 'pix_scan' && ok) {
    // h: [x1, x2, yTop, yBottom, 厚度]，v: [y1, y2, xLeft, xRight, 厚度]
    const h = Array.isArray(value.h) ? value.h : []
    const v = Array.isArray(value.v) ? value.v : []
    expect('pix_scan 找到水平线 y=40', h.some((s) => s[2] === 40 && s[0] <= 25 && s[1] >= 215), h)
    expect('pix_scan 找到竖直线 x=60', v.some((s) => s[2] === 60 && s[0] <= 45 && s[1] >= 95), v)
  }
  if (tool === 'pix_colors' && ok) {
    const top = Array.isArray(value.colors) ? value.colors[0] : undefined
    expect('pix_colors 主色是近白且占比最高', top && top.rgb[0] >= 240 && top.pct > 50, value.colors)
  }
  if (tool === 'pix_diff' && ok) {
    expect('pix_diff 同图差异 = 0', value.changedPct === 0, value.changedPct)
  }
}

// 反向用例：确认错误路径也是结构化的，而不是崩掉。
console.log('\n=== 错误路径')
for (const [tool, args, wantCode] of [
  ['pix_info', { image: 'C:/definitely/not/here.png' }, 'NOT_FOUND'],
  ['pix_info', { image: 'sha256:abc' }, 'INPUT'],
  ['pix_crop', { image: FIXTURE, region: '1,2,3' }, 'BAD_REGION'],
]) {
  const { value, text } = await call(tool, args)
  const ok = value.ok === false && value.code === wantCode
  if (!ok) failures += 1
  console.log(`${ok ? '  ✓' : '  ✗'} ${tool} → code=${value.code}（期望 ${wantCode}）`)
  if (!ok) console.log('    ' + text.split('\n').slice(0, 2).join(' '))
}

// 边界：闭区间退化成一个像素，不能是空图。
{
  const { value } = await call('pix_crop', { image: FIXTURE, region: '0,0,0,0', scale: 1, out: join(OUT, 'one.png') })
  const ok = value.ok !== false && value.width === 1 && value.height === 1
  if (!ok) failures += 1
  console.log(`${ok ? '  ✓' : '  ✗'} region="0,0,0,0" → 1×1（实得 ${value.width}×${value.height}）`)
}

// 越界要夹紧，不是报错。
{
  const { value } = await call('pix_crop', { image: FIXTURE, region: '238,118,999,999', scale: 1, out: join(OUT, 'edge.png') })
  const ok = value.ok !== false && value.width === 2 && value.height === 2
  if (!ok) failures += 1
  console.log(`${ok ? '  ✓' : '  ✗'} 越界夹紧 238,118,999,999 → 2×2（实得 ${value.width}×${value.height}）`)
}

const badChecks = checks.filter((c) => !c.ok)
console.log('\n断言：', checks.length, '条，失败', badChecks.length)
console.log('工具级失败数：', failures)
process.exit(failures > 0 || badChecks.length > 0 ? 1 : 0)

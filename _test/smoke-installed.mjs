// 冒烟：从「干净 profile 安装后的 node_modules」加载插件，跑七个工具 + 失败边界。
// 用法：node smoke-installed.mjs <已安装的包目录>
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'

const pkgDir = path.resolve(process.argv[2])
const out = path.join(pkgDir, '_smoke')
mkdirSync(out, { recursive: true })

// 现场合成测试图
const fixture = path.join(out, 'fixture.png')
execFileSync(process.env.DSH_VISION_PYTHON || 'python', [path.join(pkgDir, '_test', 'make_fixture.py'), fixture], {
  stdio: 'inherit',
})

const registered = new Map()
const skills = []
const ctx = {
  tools: {
    register(def) {
      if (registered.has(def.name)) throw new Error('duplicate ' + def.name)
      registered.set(def.name, def)
      return () => {}
    },
  },
  get: (n) => (n === 'skills' ? { register: (d) => (skills.push(d), () => {}) } : undefined),
  effect: (fn) => fn(),
}

const mod = await import(pathToFileURL(path.join(pkgDir, 'index.js')).href)
mod.apply(ctx, { outDir: out })

let bad = 0
const say = (ok, msg) => {
  if (!ok) bad += 1
  console.log((ok ? '  OK  ' : '  FAIL') + '  ' + msg)
}

say(registered.size === 7, '注册 7 个工具 → ' + [...registered.keys()].join(', '))
say(skills.length === 1, '注册 1 个 skill → ' + skills.map((s) => s.name).join(', '))

const exec = { agent: { session: { cwd: out } } }
async function call(name, args) {
  const def = registered.get(name)
  const value = await def.execute(args, exec)
  return value
}

const plan = [
  ['pix_info', { image: fixture }],
  ['pix_crop', { image: fixture, region: '170,60,219,79', scale: 2, out: path.join(out, 'c.png') }],
  ['pix_grid', { image: fixture, region: '10,30,230,110', cell: 20, scale: 3, out: path.join(out, 'g.png') }],
  ['pix_scan', { image: fixture, minLen: 20 }],
  ['pix_colors', { image: fixture, top: 3 }],
  ['pix_diff', { a: fixture, b: fixture, out: path.join(out, 'd.png') }],
  ['pix_trace', { image: fixture, region: '160,50,230,90', out: path.join(out, 't.svg') }],
]

for (const [name, args] of plan) {
  const t0 = Date.now()
  const v = await call(name, args)
  const ok = v.ok !== false
  say(ok, `${name} ${ok ? 'ok' : 'FAIL ' + v.code} ${Date.now() - t0}ms`)
}

// 失败边界：文件不存在、region 格式错、sha256 附件 id
for (const [name, args, want] of [
  ['pix_info', { image: 'C:/no/such/file.png' }, 'NOT_FOUND'],
  ['pix_crop', { image: fixture, region: 'x,y' }, 'BAD_REGION'],
  ['pix_info', { image: 'sha256:deadbeef' }, 'INPUT'],
]) {
  const v = await call(name, args)
  say(v.ok === false && v.code === want, `${name} 失败边界 → ${v.code}（期望 ${want}）`)
}

// 关键：pix.py 必须从安装后的包内被找到（scripts/ 有没有被打进包）
say(existsSync(path.join(pkgDir, 'scripts', 'pix.py')), '安装后 scripts/pix.py 存在')

console.log('\n失败项：' + bad)
process.exit(bad ? 1 : 0)

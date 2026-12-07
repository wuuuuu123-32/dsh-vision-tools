// 校验发布包：exports 完整性、元数据可加载、图标/预览图合规、入口可 import。
// 用法：node verify-package.mjs <解包目录>
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(process.argv[2] || '.')
process.chdir(root)

let bad = 0
const say = (ok, msg) => {
  if (!ok) bad += 1
  console.log((ok ? '  OK  ' : '  FAIL') + '  ' + msg)
}

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'))
say(!!pkg.exports && pkg.exports['.'] === './index.js', 'exports 保留根入口 → ' + pkg.exports?.['.'])
say(!!pkg.exports?.['./icon'], 'exports ./icon → ' + pkg.exports?.['./icon'])
say(!!pkg.exports?.['./locale/*.json'], 'exports ./locale/*.json')

for (const f of ['icon.svg', 'docs/preview.svg', 'locale/en.json', 'locale/zh.json', 'docs/DETAIL.md', 'docs/DETAIL.zh.md', 'scripts/pix.py']) {
  say(fs.existsSync(f), '文件存在 ' + f)
}

for (const lang of ['en', 'zh']) {
  const raw = JSON.parse(fs.readFileSync('locale/' + lang + '.json', 'utf8'))
  const meta = raw.meta || raw
  say(!!meta.title, 'locale/' + lang + ' meta.title = ' + JSON.stringify(meta.title))
  say(!!meta.description, 'locale/' + lang + ' meta.description 长度 ' + String(meta.description || '').length)
  say(!!meta.detail, 'locale/' + lang + ' meta.detail = ' + JSON.stringify(meta.detail))
  say(!!meta.detail && fs.existsSync(meta.detail), '  → detail 指向的文件存在')
}

const icon = fs.statSync('icon.svg')
say(icon.size <= 256 * 1024, 'icon.svg 大小 ' + icon.size + ' B ≤ 256 KiB')
const iconSvg = fs.readFileSync('icon.svg', 'utf8')
say(
  /width="36"/.test(iconSvg) && /height="36"/.test(iconSvg) && /viewBox="0 0 36 36"/.test(iconSvg),
  'icon.svg 是 36×36 画布',
)

const prev = fs.readFileSync('docs/preview.svg', 'utf8')
say(/viewBox="0 0 640 300"/.test(prev), 'preview.svg 是 640×300 画布')
say(!/<text|<image|<foreignObject|<style|<animate/i.test(prev), 'preview.svg 不含 text/image/style/foreignObject/动画')

for (const [lang, file] of [['en', 'docs/DETAIL.md'], ['zh', 'docs/DETAIL.zh.md']]) {
  const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/)
  say(lines.length === 1 && /^!\[.*\]\(preview\.svg\)$/.test(lines[0]), 'DETAIL.' + lang + ' 只有一行且是 preview.svg 图注')
}

const mod = await import(pathToFileURL(path.join(root, 'index.js')).href)
say(typeof mod.apply === 'function', 'index.js 导出 apply')
say(typeof mod.name === 'string' && mod.name === 'dsh-vision-tools', 'index.js 导出 name = ' + mod.name)

console.log('\n失败项：' + bad)
process.exit(bad ? 1 : 0)

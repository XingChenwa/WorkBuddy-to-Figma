// 项目约定索引：扫描目标项目目录，提取框架、组件、token、约定。
// 这是 design-to-code 的「读项目约定」环节 —— 让生成的代码贴合项目真实约定，
// 而不是凭空套模板。参考 DSH-to-Figma 的 project_index / project_match 思路。

import { readFileSync, readdirSync, statSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, extname, basename, relative, resolve, dirname } from 'node:path'

const MAX_FILES = 500
const MAX_FILE_BYTES = 200_000

// 框架探测：按标志性文件/依赖识别
const FRAMEWORK_MARKERS = [
  { name: 'React', files: ['package.json'], check: (pkg) => pkg.dependencies?.react || pkg.devDependencies?.react },
  { name: 'Vue', files: ['package.json'], check: (pkg) => pkg.dependencies?.vue || pkg.devDependencies?.vue },
  { name: 'Next.js', files: ['package.json'], check: (pkg) => pkg.dependencies?.next },
  { name: 'Vite', files: ['vite.config.js', 'vite.config.ts'] },
  { name: 'TypeScript', files: ['tsconfig.json'] },
  { name: 'Tailwind', files: ['tailwind.config.js', 'tailwind.config.ts', 'postcss.config.js'] },
  { name: '微信小程序', files: ['app.json'], check: () => true, marker: 'miniprogram' },
  { name: 'SwiftUI', files: [], check: () => false }, // 靠 .swift 文件判断
]

// 组件文件模式：按扩展名/约定识别
const COMPONENT_PATTERNS = [
  { ext: ['.tsx', '.jsx'], hint: 'React 组件' },
  { ext: ['.vue'], hint: 'Vue 组件' },
  { ext: ['.wxml'], hint: '小程序组件' },
  { ext: ['.swift'], hint: 'SwiftUI 视图' },
  { ext: ['.css', '.scss', '.less'], hint: '样式文件' },
]

// token/变量 识别：CSS 变量、design token 文件
const TOKEN_PATTERNS = [
  /tokens?/i, /variables?/i, /theme/i, /colors?/i, /_?variables\.(scss|css|less|ts|js)/i,
]

function isIgnored(path) {
  const base = basename(path)
  return base === 'node_modules' || base === '.git' || base === 'dist' || base === 'build' || base.startsWith('.')
}

function walk(dir, out = [], depth = 0) {
  if (depth > 8 || out.length >= MAX_FILES) return out
  let entries
  try { entries = readdirSync(dir) } catch { return out }
  for (const entry of entries) {
    const full = join(dir, entry)
    if (isIgnored(entry)) continue
    let st
    try { st = statSync(full) } catch { continue }
    if (st.isDirectory()) walk(full, out, depth + 1)
    else out.push(full)
  }
  return out
}

/** 读取 package.json，识别框架与依赖 */
function readFramework(root) {
  const pkgPath = join(root, 'package.json')
  if (!existsSync(pkgPath)) return { framework: 'unknown', dependencies: {}, markers: [] }
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const markers = []
    for (const m of FRAMEWORK_MARKERS) {
      if (m.files.some((f) => existsSync(join(root, f))) && (!m.check || m.check(pkg))) {
        markers.push(m.name)
      }
    }
    // SwiftUI 靠 .swift 文件存在性补充判断
    const hasSwift = walk(root).some((f) => extname(f) === '.swift')
    if (hasSwift && !markers.includes('SwiftUI')) markers.push('SwiftUI')
    return { framework: markers[0] || 'unknown', dependencies: { ...pkg.dependencies, ...pkg.devDependencies }, markers }
  } catch { return { framework: 'unknown', dependencies: {}, markers: [] } }
}

/** 扫描组件与 token 文件 */
function scanComponents(root) {
  const files = walk(root)
  const components = []
  const tokens = []
  for (const file of files) {
    const ext = extname(file).toLowerCase()
    const rel = relative(root, file)
    const name = basename(file, ext)

    // token 文件优先
    if (TOKEN_PATTERNS.some((re) => re.test(name)) && ['.css', '.scss', '.less', '.ts', '.js'].includes(ext)) {
      tokens.push({ path: rel, kind: 'token' })
      continue
    }
    for (const p of COMPONENT_PATTERNS) {
      if (p.ext.includes(ext)) {
        components.push({ path: rel, name, kind: p.hint })
        break
      }
    }
  }
  return { components: components.slice(0, 100), tokens: tokens.slice(0, 50) }
}

/** 读取某组件的源码（有界） */
function readSource(root, relPath) {
  const full = resolve(root, relPath)
  if (!full.startsWith(resolve(root))) return null // 路径穿越防护
  try {
    const st = statSync(full)
    if (st.size > MAX_FILE_BYTES) return { truncated: true, size: st.size, content: '' }
    return { content: readFileSync(full, 'utf8'), size: st.size }
  } catch { return null }
}

/** project_index：返回项目约定摘要 */
export function projectIndex(root) {
  const r = resolve(root)
  if (!existsSync(r)) throw new Error('项目目录不存在：' + root)
  const { framework, dependencies, markers } = readFramework(r)
  const { components, tokens } = scanComponents(r)
  return {
    root: r,
    framework,
    markers,
    dependencies,
    componentCount: components.length,
    components,
    tokens,
  }
}

// 常见中英组件名映射：让中文设计节点名能匹配英文组件文件
const ZH_EN = {
  '按钮': 'button', '卡片': 'card', '输入框': 'input', '输入': 'input', '列表': 'list',
  '标签': 'tag', '标签页': 'tab', '弹窗': 'modal', '对话框': 'dialog', '提示': 'toast',
  '导航': 'nav', '导航栏': 'navbar', '头部': 'header', '页头': 'header', '底部': 'footer',
  '侧边栏': 'sidebar', '菜单': 'menu', '表格': 'table', '表单': 'form', '图片': 'image',
  '头像': 'avatar', '图标': 'icon', '图标按钮': 'iconbutton', '开关': 'switch',
  '复选框': 'checkbox', '单选框': 'radio', '下拉': 'select', '选择器': 'picker',
  '分页': 'pagination', '进度条': 'progress', '加载': 'loading', '空状态': 'empty',
  '搜索': 'search', '搜索框': 'search', '登录': 'login', '注册': 'register', '标题': 'title',
  '文本': 'text', '链接': 'link', '按钮组': 'buttongroup', '走马灯': 'carousel',
  '轮播': 'carousel', '面包屑': 'breadcrumb', '步骤条': 'steps', '评分': 'rate',
  '滑块': 'slider', '折叠': 'collapse', '抽屉': 'drawer', '上传': 'upload', '日历': 'calendar',
  '日期': 'date', '时间': 'time', '级联': 'cascader', '树': 'tree', '图表': 'chart',
}

/** project_match：把 Figma 节点名/描述匹配到项目组件（模糊匹配，含中英映射） */
export function projectMatch(root, designNode) {
  const r = resolve(root)
  const { components } = scanComponents(r)
  const query = String(designNode?.name || designNode?.type || '').toLowerCase()
  if (!query) return { matches: [], ambiguous: false }

  // 归一化：去掉空格、下划线、连字符
  const norm = (s) => s.toLowerCase().replace(/[\s_\-./]/g, '')

  // 生成查询关键词：原文 + 中英映射 + 英文子串
  const q = norm(query)
  const keywords = new Set([q])
  for (const [zh, en] of Object.entries(ZH_EN)) {
    if (q.includes(norm(zh))) keywords.add(en)
  }
  // 若查询里含英文单词，也加入
  const enWords = query.match(/[a-z]+/g) || []
  for (const w of enWords) if (w.length > 1) keywords.add(w)

  const matches = components
    .map((c) => {
      const cn = norm(c.name)
      let score = 0
      for (const kw of keywords) {
        if (!kw) continue
        if (cn === kw) score = Math.max(score, 100)
        else if (cn.includes(kw) || kw.includes(cn)) score = Math.max(score, 60)
        else if (cn.includes(kw.slice(0, 3)) && kw.length >= 4) score = Math.max(score, 30)
      }
      return { ...c, score }
    })
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10)

  const exact = matches.filter((m) => m.score === 100)
  return {
    query: designNode?.name || '',
    matches,
    ambiguous: exact.length === 0 && matches.length > 1,
    stale: matches.length === 0,
  }
}

/** 读取某个已匹配组件的源码，供 LLM 复用其真实实现 */
export function readComponentSource(root, relPath) {
  return readSource(root, relPath)
}

// —— 组件映射存储：项目根目录下 .workbuddy-figma/mappings.json ——
function mappingsFile(root) {
  return join(resolve(root), '.workbuddy-figma', 'mappings.json')
}

/** project_mappings：读取/写入项目组件映射（Figma 组件名 ↔ 代码组件路径） */
export function projectMappings(root, action, mappings) {
  const file = mappingsFile(root)
  let current = []
  try { current = JSON.parse(readFileSync(file, 'utf8')) } catch {}
  if (action === 'get') return { mappings: current, count: current.length }
  if (action === 'set') {
    if (!Array.isArray(mappings)) throw new Error('mappings must be an array')
    try { mkdirSync(join(resolve(root), '.workbuddy-figma'), { recursive: true }) } catch {}
    writeFileSync(file, JSON.stringify(mappings, null, 2), 'utf8')
    return { ok: true, count: mappings.length }
  }
  throw new Error('action must be get or set')
}

/** design_diff：对比两次设计读取的语义差异（按节点 id/name 对比类型与关键属性） */
export function designDiff(baseline, current) {
  const b = baseline?.node || baseline || {}
  const c = current?.node || current || {}
  const flatten = (node, out = []) => {
    if (!node) return out
    out.push({ id: node.id, name: node.name, type: node.type, children: node.children || [] })
    for (const child of node.children || []) flatten(child, out)
    return out
  }
  const bNodes = flatten(b)
  const cNodes = flatten(c)
  const bMap = new Map(bNodes.map((n) => [n.id, n]))
  const cMap = new Map(cNodes.map((n) => [n.id, n]))

  const added = []
  const removed = []
  const changed = []
  for (const n of cNodes) if (!bMap.has(n.id)) added.push({ id: n.id, name: n.name, type: n.type })
  for (const n of bNodes) if (!cMap.has(n.id)) removed.push({ id: n.id, name: n.name, type: n.type })
  for (const [id, bn] of bMap) {
    const cn = cMap.get(id)
    if (!cn) continue
    if (bn.type !== cn.type || bn.name !== cn.name) {
      changed.push({ id, before: { name: bn.name, type: bn.type }, after: { name: cn.name, type: cn.type } })
    }
  }
  return { added, removed, changed, summary: { added: added.length, removed: removed.length, changed: changed.length } }
}

/** code_connect_template：为 React Code Connect 生成组件映射模板文件 */
export function codeConnectTemplate(root, { componentName, sourcePath, exportName, properties = [] }) {
  const outPath = join(resolve(root), componentName + '.figma.ts')
  const propLines = (properties || []).map((p) =>
    `    '${p.name}': figma.${p.type === 'BOOLEAN' ? 'boolean' : p.type === 'NUMBER' ? 'number' : 'string'}('${p.name}'),`
  ).join('\n')
  const content = `import figma from '@figma/code-connect'
import { ${exportName || componentName} } from '${sourcePath}'

figma.connect(${exportName || componentName}, {
  props: {
${propLines || '    // 在此声明组件属性映射'}
  },
  example: (props) => <${exportName || componentName} {...props} />,
})
`
  try { mkdirSync(dirname(outPath), { recursive: true }) } catch {}
  writeFileSync(outPath, content, 'utf8')
  return { path: relative(root, outPath), content }
}

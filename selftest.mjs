#!/usr/bin/env node
// 端到端自检：验证 bridge + 协议链路（无需打开 Figma，模拟一个插件连接）。
// 用法：node selftest.mjs

import { Bridge } from './lib/bridge.mjs'
import { mcpToolList } from './lib/catalog.mjs'
import { projectIndex, projectMatch, readComponentSource, projectMappings, designDiff, codeConnectTemplate } from './lib/project.mjs'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

let passed = 0
let failed = 0
function check(name, cond) {
  if (cond) { passed++; console.log('  ✓ ' + name) }
  else { failed++; console.log('  ✗ ' + name) }
}

const token = 'selftest-' + Math.random().toString(36).slice(2)
const bridge = new Bridge({ token, port: 0, host: '127.0.0.1' })
const port = await bridge.start()
const base = `http://127.0.0.1:${port}`

async function post(path, body, extraHeaders = {}) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-workbuddy-token': token, origin: 'https://www.figma.com', ...extraHeaders },
    body: JSON.stringify(body),
  })
  return res.json()
}

console.log('1. 工具目录')
const tools = mcpToolList()
check('工具数量 > 0', tools.length > 0)
check('包含 use_figma', tools.some((t) => t.name === 'use_figma'))
check('包含 get_design_context', tools.some((t) => t.name === 'get_design_context'))

console.log('2. 连接')
const conn = await post('/connect', { fileKey: 'fk', name: '自检文档', version: '1.0.0' })
check('连接成功', conn.ok === true && !!conn.connectionId)

console.log('3. 请求-响应流转')
const connectionId = conn.connectionId
const pollPromise = post('/poll', { connectionId })
const reqPromise = bridge.request(connectionId, 'get_selection', {})
const pollRes = await pollPromise
check('插件 poll 拿到完整请求', pollRes.method === 'get_selection')
if (pollRes.method) {
  await post('/result', { requestId: pollRes.requestId, result: { selection: [], count: 0 } })
}
const result = await reqPromise
check('server 收到结果', result && result.count === 0)

console.log('4. 安全')
const healthNoToken = await fetch(base + '/health').then((r) => r.status)
check('无 token 拒绝 (401)', healthNoToken === 401)
const badOrigin = await fetch(base + '/poll', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-workbuddy-token': token, origin: 'https://evil.com' },
  body: JSON.stringify({ connectionId }),
}).then((r) => r.status)
check('非法 Origin 拒绝 (401)', badOrigin === 401)

console.log('5. 未连接请求')
try { await bridge.request('nonexistent', 'get_selection', {}); check('未知连接报错', false) }
catch (e) { check('未知连接报错', /unknown connection/.test(e.message)) }

console.log('6. 读项目约定')
const tmpRoot = join(process.cwd(), '.selftest-proj')
rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(join(tmpRoot, 'src', 'components'), { recursive: true })
writeFileSync(join(tmpRoot, 'package.json'), JSON.stringify({ dependencies: { react: '^18' } }))
writeFileSync(join(tmpRoot, 'src', 'components', 'Button.tsx'), 'export default function Button() {}')
const idx = projectIndex(tmpRoot)
check('project_index 识别框架', idx.framework === 'React')
check('project_index 列出组件', idx.components.some((c) => c.name === 'Button'))
const m = projectMatch(tmpRoot, { name: '按钮', type: 'FRAME' })
check('project_match 中英映射', m.matches.some((c) => c.name === 'Button' && c.score === 100))
const src = readComponentSource(tmpRoot, 'src/components/Button.tsx')
check('read_component_source 读源码', src && src.content.includes('Button'))

console.log('7. 组件映射 / diff / code-connect')
const setRes = projectMappings(tmpRoot, 'set', [{ figma: 'Button', code: 'src/components/Button.tsx' }])
check('project_mappings 写入', setRes.ok === true && setRes.count === 1)
const getRes = projectMappings(tmpRoot, 'get')
check('project_mappings 读取', getRes.count === 1 && getRes.mappings[0].figma === 'Button')

const diff = designDiff(
  { node: { id: '1', name: 'A', type: 'FRAME', children: [{ id: '2', name: 'B', type: 'TEXT', children: [] }] } },
  { node: { id: '1', name: 'A', type: 'FRAME', children: [{ id: '2', name: 'B改', type: 'TEXT', children: [] }, { id: '3', name: 'C', type: 'RECTANGLE', children: [] }] } }
)
check('design_diff 检测变更', diff.summary.changed === 1 && diff.summary.added === 1)

const tpl = codeConnectTemplate(tmpRoot, { componentName: 'Button', sourcePath: './Button', exportName: 'Button', properties: [{ name: 'label', type: 'STRING' }] })
check('code_connect_template 生成', tpl.content.includes('figma.connect'))

rmSync(tmpRoot, { recursive: true, force: true })

await bridge.stop()
console.log('')
console.log(`结果：${passed} 通过，${failed} 失败`)
process.exit(failed ? 1 : 0)

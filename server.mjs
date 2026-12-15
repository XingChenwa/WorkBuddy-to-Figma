// MCP 服务端（stdio）：让 WorkBuddy 作为 MCP 客户端自动调用 Figma 工具。
// 链路：WorkBuddy → (JSON-RPC/stdio) → server.mjs → (HTTP 长轮询) → Figma 插件 → Figma 文档。
// 核心：把 use_figma（画 UI）、get_design_context（读回设计）等能力暴露给 WorkBuddy，
// 从而打通「画 Figma → 读回设计 → LLM 生成代码」的闭环。

import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Bridge } from './lib/bridge.mjs'
import { mcpToolList } from './lib/catalog.mjs'
import { projectIndex, projectMatch, readComponentSource, projectMappings, designDiff, codeConnectTemplate } from './lib/project.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STATE_DIR = process.env.WORKBUDDY_FIGMA_STATE || join(homedir(), '.workbuddy', 'workbuddy-figma')
const STATE_FILE = join(STATE_DIR, 'state.json')

function loadState() {
  try {
    if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  } catch {}
  return { token: null, port: null, activeConnectionId: null }
}

function saveState(state) {
  try { mkdirSync(STATE_DIR, { recursive: true }) } catch {}
  try { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)) } catch {}
}

const state = loadState()
const token = state.token || randomBytes(32).toString('hex')
const port = state.port || 3055
if (!state.token) { state.token = token; saveState(state) }

const bridge = new Bridge({ token, port })
let selectedConnectionId = state.activeConnectionId || null

// 当前是否有连接的文档
function currentConnection() {
  const list = bridge.listConnections()
  if (!list.length) return null
  if (selectedConnectionId) {
    const c = list.find((x) => x.connectionId === selectedConnectionId)
    if (c) return c
  }
  return list[list.length - 1] // 默认最近连接
}

// 工具分发：method -> 处理函数
async function dispatch(method, args = {}) {
  const conn = currentConnection()
  switch (method) {
    case 'figma_status': {
      return {
        connected: !!conn,
        connections: bridge.listConnections(),
        selectedConnectionId,
        pluginVersion: conn?.version || null,
      }
    }
    case 'figma_select_document': {
      const list = bridge.listConnections()
      const c = list.find((x) => x.connectionId === args.connectionId)
      if (!c) throw new Error('未知 connectionId：' + args.connectionId)
      selectedConnectionId = args.connectionId
      state.activeConnectionId = args.connectionId
      saveState(state)
      return { ok: true, selected: c }
    }
    // —— 读项目约定（本地执行，不经过 Figma 插件）——
    case 'project_index': {
      return projectIndex(args.root)
    }
    case 'project_match': {
      return projectMatch(args.root, { name: args.name, type: args.type })
    }
    case 'read_component_source': {
      return readComponentSource(args.root, args.path)
    }
    case 'project_mappings': {
      return projectMappings(args.root, args.action, args.mappings)
    }
    case 'design_diff': {
      return designDiff(args.baseline, args.current)
    }
    case 'code_connect_template': {
      return codeConnectTemplate(args.root, args)
    }
    // —— 会话（本地记录，不经过插件）——
    case 'create_session': {
      const id = 's' + randomBytes(16).toString('hex')
      state.session = { id, description: args.description || '', createdAt: Date.now() }
      saveState(state)
      return { sessionId: id, description: args.description || '' }
    }
    // —— 管理 ——
    case 'figma_setup': {
      return { manifestPath: join(homedir(), 'Documents', 'workbuddy-figma-plugin', 'manifest.json'), hint: '运行 node install.mjs 重新生成配对插件' }
    }
    case 'figma_reconnect': {
      // 插件侧无活动连接时提示；实际重连由插件 poll 自动重试
      const list = bridge.listConnections()
      return { connected: list.length > 0, connections: list, hint: '若未连接，请在 Figma 中重新运行插件' }
    }
    default: {
      // 画布工具 → 转发给插件
      if (!conn) throw new Error('未连接 Figma 插件。请在目标文件运行插件并保持窗口打开。')
      return await bridge.request(conn.connectionId, method, args)
    }
  }
}

// —— MCP stdio 协议 ——
async function main() {
  await bridge.start()
  const tools = mcpToolList()

  // 从 stdin 读 JSON-RPC
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      handleMessage(JSON.parse(line)).catch((e) => send({ jsonrpc: '2.0', id: null, error: { code: -32603, message: String(e.message) } }))
    }
  })

  function send(msg) {
    process.stdout.write(JSON.stringify(msg) + '\n')
  }

  async function handleMessage(msg) {
    if (msg.method === 'initialize') {
      return send({
        jsonrpc: '2.0', id: msg.id, result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'workbuddy-figma', version: '1.0.0' },
        },
      })
    }
    if (msg.method === 'notifications/initialized') return
    if (msg.method === 'tools/list') {
      return send({ jsonrpc: '2.0', id: msg.id, result: { tools } })
    }
    if (msg.method === 'tools/call') {
      const { name, arguments: args } = msg.params
      try {
        const result = await dispatch(name, args || {})
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } })
      } catch (e) {
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: String(e.message) }], isError: true } })
      }
      return
    }
    if (msg.method === 'ping') return send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }

  process.on('SIGINT', async () => { await bridge.stop(); process.exit(0) })
  process.on('SIGTERM', async () => { await bridge.stop(); process.exit(0) })
}

main().catch((e) => { console.error('server fatal:', e); process.exit(1) })

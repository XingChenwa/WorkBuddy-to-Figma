// MCP 服务端（stdio）：让 WorkBuddy 作为 MCP 客户端自动调用 Figma 工具。
// 链路：WorkBuddy → (JSON-RPC/stdio) → server.mjs → (HTTP) → bridge-server.mjs → (HTTP 长轮询) → Figma 插件 → Figma 文档。
//
// 关键改动：bridge 不再内嵌在 MCP 进程里，而是由独立的 bridge-server.mjs 常驻。
// 这样 WorkBuddy 空闲回收 MCP stdio 进程时，bridge 依然存活，Figma 插件不会断连。

import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { mcpToolList } from './lib/catalog.mjs'
import { projectIndex, projectMatch, readComponentSource, projectMappings, designDiff, codeConnectTemplate } from './lib/project.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STATE_DIR = process.env.WORKBUDDY_FIGMA_STATE || join(homedir(), '.workbuddy', 'workbuddy-figma')
const STATE_FILE = join(STATE_DIR, 'state.json')
const BRIDGE_SERVER = join(__dirname, 'bridge-server.mjs')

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

const BRIDGE_BASE = `http://localhost:${port}`
let selectedConnectionId = state.activeConnectionId || null

// —— 确保独立 bridge 进程存活 ——
async function ensureBridge() {
  // 先探测是否已有健康 bridge
  try {
    const res = await fetch(`${BRIDGE_BASE}/health`, {
      headers: { 'x-workbuddy-token': token },
      signal: AbortSignal.timeout(1500),
    })
    if (res.ok) return true
  } catch {}
  // 没有则 detach 拉起一个常驻 bridge
  try {
    const child = spawn(process.execPath, [BRIDGE_SERVER], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
  } catch (e) {
    // 拉起失败不致命，后续调用会报"未连接"
  }
  // 等待 bridge 启动（最多 2s）
  for (let i = 0; i < 20; i++) {
    try {
      const res = await fetch(`${BRIDGE_BASE}/health`, {
        headers: { 'x-workbuddy-token': token },
        signal: AbortSignal.timeout(1000),
      })
      if (res.ok) return true
    } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

// —— 通过 HTTP 调用独立 bridge ——
async function bridgeInvoke(connectionId, method, args = {}) {
  const res = await fetch(`${BRIDGE_BASE}/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-workbuddy-token': token },
    body: JSON.stringify({ connectionId, method, args }),
  })
  const data = await res.json()
  if (!data.ok) throw new Error(data.error || 'bridge 调用失败')
  return data.result
}

async function bridgeConnections() {
  const res = await fetch(`${BRIDGE_BASE}/connections`, {
    headers: { 'x-workbuddy-token': token },
  })
  const data = await res.json()
  return data.connections || []
}

// 当前是否有连接的文档
async function currentConnection() {
  const list = await bridgeConnections()
  if (!list.length) return null
  if (selectedConnectionId) {
    const c = list.find((x) => x.connectionId === selectedConnectionId)
    if (c) return c
  }
  return list[list.length - 1] // 默认最近连接
}

// 工具分发：method -> 处理函数
async function dispatch(method, args = {}) {
  switch (method) {
    case 'figma_status': {
      const conn = await currentConnection()
      return {
        connected: !!conn,
        connections: await bridgeConnections(),
        selectedConnectionId,
        pluginVersion: conn?.version || null,
      }
    }
    case 'figma_select_document': {
      const list = await bridgeConnections()
      const c = list.find((x) => x.connectionId === args.connectionId)
      if (!c) throw new Error('未知 connectionId：' + args.connectionId)
      selectedConnectionId = args.connectionId
      state.activeConnectionId = args.connectionId
      saveState(state)
      return { ok: true, selected: c }
    }
    // —— 读项目约定（本地执行，不经过 Figma 插件）——
    case 'project_index': return projectIndex(args.root)
    case 'project_match': return projectMatch(args.root, { name: args.name, type: args.type })
    case 'read_component_source': return readComponentSource(args.root, args.path)
    case 'project_mappings': return projectMappings(args.root, args.action, args.mappings)
    case 'design_diff': return designDiff(args.baseline, args.current)
    case 'code_connect_template': return codeConnectTemplate(args.root, args)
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
      const list = await bridgeConnections()
      return { connected: list.length > 0, connections: list, hint: '若未连接，请在 Figma 中重新运行插件' }
    }
    default: {
      // 画布工具 → 转发给独立 bridge，由它投递给插件
      const conn = await currentConnection()
      if (!conn) throw new Error('未连接 Figma 插件。请在目标文件运行插件并保持窗口打开。')
      return await bridgeInvoke(conn.connectionId, method, args)
    }
  }
}

// —— MCP stdio 协议 ——
async function main() {
  await ensureBridge()
  const tools = mcpToolList()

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

  // MCP 进程退出时，不关闭独立 bridge（让它继续常驻）
  process.on('SIGINT', () => process.exit(0))
  process.on('SIGTERM', () => process.exit(0))
}

main().catch((e) => { console.error('server fatal:', e); process.exit(1) })

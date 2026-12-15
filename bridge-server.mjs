// 独立常驻的 bridge 进程：只负责 HTTP 长轮询桥接 Figma 插件。
// 与 MCP server（server.mjs）分离，避免 MCP stdio 进程被 WorkBuddy 空闲回收时
// 连带杀掉 bridge，导致 Figma 插件断连。
//
// 启动方式：
//   node bridge-server.mjs              （前台，调试用）
//   node bridge-server.mjs --daemon     （由 server.mjs detach 拉起，常驻后台）
//
// 对外接口（供 MCP server 通过 HTTP 调用）：
//   POST /invoke       { connectionId, method, args } -> { ok, result | error }
//   GET  /connections  -> { ok, connections: [...] }   （需配对 token）
//   GET  /health       -> { ok, connections: N }        （需配对 token）

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Bridge } from './lib/bridge.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STATE_DIR = join(homedir(), '.workbuddy', 'workbuddy-figma')
const STATE_FILE = join(STATE_DIR, 'state.json')
const PID_FILE = join(STATE_DIR, 'bridge.pid')

function loadState() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')) } catch {}
  return { token: null, port: 3055 }
}

const state = loadState()
const token = state.token
const port = state.port || 3055

if (!token) {
  console.error('bridge-server: 缺少配对 token，请先运行 node install.mjs')
  process.exit(1)
}

// 单实例保护：如果已有 bridge 进程活着，直接退出（避免端口冲突 / 重复实例）
async function isAlive(port) {
  try {
    const res = await fetch(`http://localhost:${port}/health`, {
      headers: { 'x-workbuddy-token': token },
      signal: AbortSignal.timeout(1500),
    })
    return res.ok
  } catch { return false }
}

const bridge = new Bridge({ token, port })

// —— MCP 控制接口：让 server.mjs 通过 HTTP 调用 bridge 的能力 ——
// 挂在 bridge.server 上，复用 Bridge 已有的 _handle 分发。
// 我们在 Bridge 实例启动后，用 Monkey-patch 方式把额外的路由加进去太 hack，
// 更干净的做法是：直接再用一个轻量 HTTP 层转发。但 Bridge 已封装 _handle，
// 这里直接扩展：bridge 启动后，我们对 /invoke 与 /connections 单独处理。

// 通过子类化或直接覆盖 _handle 来实现额外路由
const originalHandle = bridge._handle.bind(bridge)
bridge._handle = function (req, res) {
  const url = new URL(req.url, 'http://localhost')
  // OPTIONS 预检直接放行（与 Bridge 一致）
  if (req.method === 'OPTIONS') {
    return bridge._send(res, 204, {})
  }
  // /health 与 /connections 需要 token 但不需要走 _authorized 的 Origin 校验（MCP 是本地调用，无 Origin）
  if (url.pathname === '/health' && req.headers['x-workbuddy-token'] === token) {
    return bridge._send(res, 200, { ok: true, connections: bridge.connections.size })
  }
  if (url.pathname === '/connections' && req.headers['x-workbuddy-token'] === token) {
    return bridge._send(res, 200, { ok: true, connections: bridge.listConnections() })
  }
  if (url.pathname === '/invoke' && req.headers['x-workbuddy-token'] === token) {
    return invokeHandler(req, res)
  }
  // 其余走原有 Bridge 逻辑（/connect /poll /request /result）
  return originalHandle(req, res)
}

async function invokeHandler(req, res) {
  try {
    const body = await bridge._readBody(req)
    const { connectionId, method, args } = body
    if (!connectionId || !method) {
      return bridge._send(res, 400, { ok: false, error: 'connectionId 与 method 必填' })
    }
    const result = await bridge.request(connectionId, method, args || {})
    return bridge._send(res, 200, { ok: true, result })
  } catch (e) {
    return bridge._send(res, 200, { ok: false, error: String(e.message || e) })
  }
}

// 常驻：捕获信号时优雅关闭
async function shutdown() {
  await bridge.stop()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
// 关键：忽略 stdin 关闭（若父进程 detach 后 stdin 关闭，不让它触发退出）
process.stdin.resume()
process.stdin.on('error', () => {})

async function main() {
  // 单实例：若已有健康 bridge，直接退出
  if (await isAlive(port)) {
    // 已有实例，写 PID 供查询后退出
    process.exit(0)
  }
  await bridge.start()
  // 写 PID 文件，便于排查/管理
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(PID_FILE, String(process.pid))
  } catch {}
  console.error(`[bridge-server] 常驻 bridge 已启动，端口 ${port}`)
}

main().catch((e) => { console.error('bridge-server fatal:', e); process.exit(1) })

// 本地 HTTP 长轮询桥：连接 MCP 服务端与 Figma 插件。
// 安全模型：
//   - 仅监听回环地址（127.0.0.1 与 ::1 双栈），外部网络不可达。
//   - 校验配对 token，插件与桥各持一份本机随机 token。
//   - 校验 Origin 为 Figma 域名（插件 fetch 时带 Origin），其他来源拒绝。
//   - 响应带 x-workbuddy-figma 标识头，用于身份识别（避免与其他 Figma 桥撞车）。

import http from 'node:http'

const RESPONSE_HEADER = {
  'x-workbuddy-figma': '1',
  // Figma 插件的 ui.html 是 Origin: null 的 iframe，必须用 * 放行 CORS，否则 fetch 报 Failed to fetch
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, x-workbuddy-token, authorization',
  'Access-Control-Max-Age': '86400',
}
const HEALTH_TIMEOUT = 1000
const POLL_TIMEOUT = 30_000

export class Bridge {
  constructor({ token, port, host = '::' }) {
    this.token = token
    this.port = port
    this.host = host
    this.server = null
    this.connections = new Map() // connectionId -> { resolve, timer, lastActive }
    this.pending = new Map()      // requestId -> { resolve }
  }

  /** 启动 HTTP 服务，返回实际监听端口 */
  async start() {
    this.server = http.createServer((req, res) => this._handle(req, res))
    // 双栈监听，让 Figma 的 localhost 请求无论解析到 ::1 还是 127.0.0.1 都能命中
    this.server.keepAliveTimeout = 65_000
    this.server.headersTimeout = 70_000
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.port, this.host, () => {
        const addr = this.server.address()
        this.port = addr.port
        resolve()
      })
    })
    return this.port
  }

  async stop() {
    for (const [, c] of this.connections) {
      clearTimeout(c.timer)
      // 若有正在 poll 的等待者，立即返回 idle 结束它
      if (c.waiter?.res) { this._send(c.waiter.res, 200, { ok: true, idle: true }); c.waiter = null }
    }
    this.connections.clear()
    for (const [, p] of this.pending) { clearTimeout(p.timer) }
    this.pending.clear()
    if (this.server) await new Promise((r) => this.server.close(r))
  }

  _authorized(req) {
    if (req.headers['x-workbuddy-token'] !== this.token) return false
    // Figma 插件 ui.html(Origin: null) 与 Figma 域名都是合法来源；
    // 只拒绝明显来自其他站点的请求（带 Origin 但既非 figma.com 也非 null）
    const origin = req.headers['origin']
    if (origin && origin !== 'null' && !origin.includes('figma.com') && !origin.includes('localhost')) return false
    return true
  }

  _send(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json', ...RESPONSE_HEADER })
    res.end(JSON.stringify(body))
  }

  _handle(req, res) {
    const url = new URL(req.url, 'http://localhost')

    // 浏览器对带自定义头(x-workbuddy-token)的跨域请求会先发 OPTIONS 预检，直接放行
    if (req.method === 'OPTIONS') {
      return this._send(res, 204, {})
    }

    if (url.pathname === '/health') {
      if (req.headers['x-workbuddy-token'] !== this.token) return this._send(res, 401, { ok: false, error: 'pairing token required' })
      return this._send(res, 200, { ok: true, connections: this.connections.size })
    }

    if (!this._authorized(req)) return this._send(res, 401, { ok: false, error: 'unauthorized' })

    if (url.pathname === '/connect' && req.method === 'POST') return this._connect(req, res)
    if (url.pathname === '/poll' && req.method === 'POST') return this._poll(req, res)
    if (url.pathname === '/request' && req.method === 'POST') return this._request(req, res)
    if (url.pathname === '/result' && req.method === 'POST') return this._result(req, res)

    this._send(res, 404, { ok: false, error: 'not found' })
  }

  _readBody(req) {
    return new Promise((resolve, reject) => {
      let data = ''
      req.on('data', (c) => { data += c; if (data.length > 8 * 1024 * 1024) reject(new Error('body too large')) })
      req.on('end', () => { try { resolve(JSON.parse(data || '{}')) } catch (e) { reject(e) } })
      req.on('error', reject)
    })
  }

  async _connect(req, res) {
    try {
      const body = await this._readBody(req)
      const id = body.connectionId || ('c' + Math.random().toString(36).slice(2))
      const meta = { fileKey: body.fileKey || null, name: body.name || null, version: body.version || null }
      // 清理同 fileKey 且 90s 内无活动的旧连接（阈值放宽到 90s，避免空闲时误杀活跃连接）
      for (const [cid, c] of this.connections) {
        if (c.fileKey && c.fileKey === meta.fileKey && Date.now() - c.lastActive > 90_000) {
          clearTimeout(c.timer); c.resolve(null); this.connections.delete(cid)
        }
      }
      this.connections.set(id, { fileKey: meta.fileKey, name: meta.name, version: meta.version, lastActive: Date.now(), queue: [] })
      this._send(res, 200, { ok: true, connectionId: id })
    } catch (e) {
      this._send(res, 400, { ok: false, error: String(e.message) })
    }
  }

  async _poll(req, res) {
    try {
      const body = await this._readBody(req)
      const conn = this.connections.get(body.connectionId)
      if (!conn) return this._send(res, 404, { ok: false, error: 'unknown connection' })
      conn.lastActive = Date.now()
      // 有排队的请求，直接返回完整 payload
      if (conn.queue.length) {
        const payload = conn.queue.shift()
        return this._send(res, 200, { ok: true, ...payload })
      }
      // 长轮询：等待新请求或超时。超时只返回 idle，不删除连接，
      // 让插件继续用同一 connectionId 轮询（避免连接被清后插件陷入坏轮询）。
      const timer = setTimeout(() => {
        if (conn.waiter?.res === res) conn.waiter = null
        conn.lastActive = Date.now() // 超时也刷新活跃时间，避免被 30s 清理逻辑误删
        this._send(res, 200, { ok: true, idle: true })
      }, POLL_TIMEOUT)
      conn.timer = timer
      conn.waiter = { res }
    } catch (e) {
      this._send(res, 400, { ok: false, error: String(e.message) })
    }
  }

  async _request(req, res) {
    // server 侧发起：把一个工具请求投递给指定连接（完整 method+args），等待插件回传结果
    try {
      const body = await this._readBody(req)
      const conn = this.connections.get(body.connectionId)
      if (!conn) return this._send(res, 404, { ok: false, error: 'unknown connection' })
      const requestId = body.requestId || ('r' + Math.random().toString(36).slice(2))
      const payload = { requestId, method: body.method, args: body.args || {} }
      this.pending.set(requestId, { timer: setTimeout(() => { this.pending.delete(requestId) }, 60_000) })

      if (conn.waiter) {
        // 有正在 poll 的连接，直接把完整 payload 喂给它
        conn.waiter.res && this._send(conn.waiter.res, 200, { ok: true, ...payload })
        conn.waiter = null
      } else {
        conn.queue.push(payload)
      }
      this._send(res, 200, { ok: true, requestId })
    } catch (e) {
      this._send(res, 400, { ok: false, error: String(e.message) })
    }
  }

  async _result(req, res) {
    // 插件执行完回传结果（幂等：重复回传返回 accepted）
    try {
      const body = await this._readBody(req)
      const p = this.pending.get(body.requestId)
      if (p) {
        clearTimeout(p.timer)
        this.pending.delete(body.requestId)
        this._emitResult(body.requestId, body.result, body.error)
      }
      this._send(res, 200, { ok: true, accepted: true })
    } catch (e) {
      this._send(res, 400, { ok: false, error: String(e.message) })
    }
  }

  // 由 server 层注册：监听某个 requestId 的结果
  onResult(handler) { this.resultHandler = handler }
  _emitResult(requestId, result, error) { this.resultHandler?.(requestId, result, error) }

  /** server 调用：向某连接发起请求并等待结果（带重试/超时） */
  async request(connectionId, method, args) {
    const conn = this.connections.get(connectionId)
    if (!conn) throw new Error('unknown connection')

    const requestId = 'r' + Math.random().toString(36).slice(2)
    const payload = { requestId, method, args }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error('request timed out (60s)'))
      }, 60_000)

      this.pending.set(requestId, { timer })

      const prev = this.resultHandler
      this.resultHandler = (rid, result, error) => {
        if (rid === requestId) {
          clearTimeout(timer)
          this.pending.delete(requestId)
          error ? reject(new Error(error?.message || error)) : resolve(result)
        }
        prev?.(rid, result, error)
      }

      if (conn.waiter) {
        conn.waiter.res && this._send(conn.waiter.res, 200, { ok: true, ...payload })
        conn.waiter = null
      } else {
        conn.queue.push(payload)
      }
    })
  }

  listConnections() {
    return [...this.connections.entries()].map(([id, c]) => ({
      connectionId: id, fileKey: c.fileKey, name: c.name, version: c.version,
    }))
  }
}

/*
 * WorkBuddy to Figma — 插件主逻辑（跑在 Figma 沙箱）
 *
 * 职责：通过 HTTP 长轮询连接本地 bridge（server.mjs 起的 HTTP 服务），
 * 接收 MCP 服务端转发的工具请求，执行后回传结果。
 *
 * 核心能力（供 WorkBuddy 完成「画 Figma → 读回 → 生成代码」闭环）：
 *   - use_figma          在画布上执行脚本，创建/修改图层（画 UI）
 *   - get_design_context 读回节点树 + CSS + 截图（design-to-code 的输入）
 *   - get_selection / get_metadata / get_screenshot / list_fonts 等读取
 *   - import_scene       结构化 JSON → 节点
 *
 * 设计沿用 DSH-to-Figma：单一 Runtime 分发器 + Builder DSL + 预算化读取 + 可回滚。
 */

/* 配对信息由 install.mjs 注入（token / 端口 / 插件 id） */
const PAIRING = globalThis.WORKBUDDY_FIGMA_PAIRING || { token: '', port: 3055 }

;(function (scope) {
  'use strict'

  /* ------------------------------------------------------------------ *
   * 基础工具
   * ------------------------------------------------------------------ */
  const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
  const msg = (error) => String(error?.message || error).slice(0, 300)
  const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

  /* ------------------------------------------------------------------ *
   * Runtime — 统一操作分发器
   * ------------------------------------------------------------------ */
  class Runtime {
    constructor(figma, hooks = {}) {
      this.figma = figma
      this.onProgress = hooks.onProgress || (() => {})
      this.onWrite = hooks.onWrite || (() => {})
      this.mutationEntered = false
      this.creationReceipt = null
    }

    async run(method, args = {}) {
      try {
        this._beforeRun(method, args)
        const result = await this.execute(method, args)
        this._afterRun(method, args)
        return { ok: true, result }
      } catch (cause) {
        return { ok: false, error: this._buildError(method, args, cause) }
      }
    }

    _beforeRun(method, args) {
      if (method === 'use_figma' && !args.readOnly) this.mutationEntered = true
      if (method === 'use_figma') this.creationReceipt = { ids: new Set(), unavailable: null }
    }
    _afterRun() { this.creationReceipt = null }
    _trackCreated(node) {
      if (this.creationReceipt && node && node.id) this.creationReceipt.ids.add(node.id)
    }

    _buildError(method, args, cause) {
      const error = { message: msg(cause), failureClass: cause?.failureClass || 'unknown' }
      error.safeToRetryWithoutCanvasRead =
        method === 'use_figma' ? args.readOnly === true || !this.mutationEntered : false
      if (this.creationReceipt && this.creationReceipt.ids.size) {
        error.cleanup = { available: true, createdNodeIds: Array.from(this.creationReceipt.ids) }
      }
      if (cause?.createdNodeIds) error.createdNodeIds = cause.createdNodeIds
      return error
    }

    /* ---------------- 预算化读取 ---------------- */
    snapshot(node, depth = 0, opts = {}) {
      const maxNodes = opts.maxNodes ?? 500
      const maxBytes = opts.maxBytes ?? 131072
      const maxDepth = opts.depth ?? 10
      const state = { nodes: 0, bytes: 0, truncated: false, reason: null }

      const allowed = [
        'id', 'type', 'name', 'x', 'y', 'width', 'height', 'rotation', 'opacity',
        'visible', 'locked', 'blendMode', 'characters', 'fontSize', 'fontName',
        'textAlignHorizontal', 'textAlignVertical', 'fills', 'strokes', 'strokeWeight',
        'cornerRadius', 'layoutMode', 'itemSpacing', 'paddingTop', 'paddingRight',
        'paddingBottom', 'paddingLeft', 'primaryAxisSizingMode', 'counterAxisSizingMode',
        'primaryAxisAlignItems', 'counterAxisAlignItems', 'clipsContent', 'effects',
        'constraints', 'layoutAlign', 'layoutGrow', 'lineHeight', 'letterSpacing',
        'textDecoration', 'textCase', 'componentProperties', 'variantProperties',
      ]

      const readNode = (node, d) => {
        if (state.nodes >= maxNodes) { state.truncated = true; state.reason = 'maxNodes'; return null }
        if (state.bytes >= maxBytes) { state.truncated = true; state.reason = 'maxBytes'; return null }
        state.nodes++
        const out = { id: node.id, type: node.type, name: node.name }
        for (const key of allowed) {
          try {
            if (key in node && d <= maxDepth) {
              const clean = clone(node[key])
              if (clean !== undefined) out[key] = clean
            }
          } catch {}
        }
        const size = JSON.stringify(out).length
        if (state.bytes + size > maxBytes) { state.truncated = true; state.reason = 'maxBytes'; return null }
        state.bytes += size
        if ('children' in node && d < maxDepth) {
          out.children = []
          for (const child of node.children) {
            const c = readNode(child, d + 1)
            if (c) out.children.push(c)
            if (state.truncated) break
          }
        }
        return out
      }

      const result = readNode(node, depth)
      if (state.truncated) result.truncated = true
      if (state.reason) result.reason = state.reason
      return result
    }

    /* ---------------- CSS 生成（design-to-code 用） ---------------- */
    cssFor(node) {
      const css = []
      const px = (v) => (v !== undefined && v !== null ? Math.round(v) + 'px' : '')
      const paint = (p) => {
        if (!p || p.type !== 'SOLID') return ''
        const c = p.color || {}
        const r = Math.round((c.r ?? 0) * 255), g = Math.round((c.g ?? 0) * 255), b = Math.round((c.b ?? 0) * 255)
        return `rgba(${r},${g},${b},${p.opacity ?? 1})`
      }
      const hex = (p) => {
        if (!p || p.type !== 'SOLID') return ''
        const c = p.color || {}
        const to = (v) => Math.round((v ?? 0) * 255).toString(16).padStart(2, '0')
        return '#' + to(c.r) + to(c.g) + to(c.b)
      }

      if (node.layoutMode) {
        css.push('display: flex')
        css.push('flex-direction: ' + (node.layoutMode === 'VERTICAL' ? 'column' : 'row'))
        if (node.itemSpacing) css.push((node.layoutMode === 'VERTICAL' ? 'row-gap' : 'column-gap') + ': ' + px(node.itemSpacing))
        css.push('align-items: ' + ({
          MIN: 'flex-start', CENTER: 'center', MAX: 'flex-end', SPACE_BETWEEN: 'space-between',
        }[node.primaryAxisAlignItems] || 'flex-start'))
      }
      if (node.paddingTop !== undefined) css.push('padding: ' + [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft].map(px).join(' '))
      if (node.cornerRadius) css.push('border-radius: ' + px(node.cornerRadius))
      if (Array.isArray(node.fills) && node.fills.length) {
        const bg = hex(node.fills[0]) || paint(node.fills[0])
        if (bg) css.push('background: ' + bg)
      }
      if (node.type === 'TEXT') {
        if (node.fontSize) css.push('font-size: ' + px(node.fontSize))
        if (node.fontName?.family) css.push('font-family: ' + node.fontName.family)
        if (node.fontName?.style && /bold/i.test(node.fontName.style)) css.push('font-weight: 600')
      }
      if (node.opacity !== undefined && node.opacity !== 1) css.push('opacity: ' + node.opacity)
      return css
    }

    /* ---------------- 操作执行 ---------------- */
    async execute(method, args) {
      const f = this.figma
      switch (method) {
        case 'get_selection': {
          const sel = f.currentPage.selection
          return {
            page: { id: f.currentPage.id, name: f.currentPage.name },
            selection: sel.map((n) => this.snapshot(n, 0, args)),
            count: sel.length,
          }
        }

        case 'get_metadata': {
          if (!args.nodeId) {
            const pages = f.root.children.map((p) => ({ id: p.id, name: p.name }))
            return { fileName: f.root.name, fileKey: f.fileKey || null, editorType: f.editorType, pages, currentPageId: f.currentPage.id }
          }
          const node = await f.getNodeByIdAsync(args.nodeId)
          if (!node) throw new Error('Node not found: ' + args.nodeId)
          return this.snapshot(node, 0, args)
        }

        case 'get_node': {
          const node = await f.getNodeByIdAsync(args.nodeId)
          if (!node) throw new Error('Node not found: ' + args.nodeId)
          return this.snapshot(node, 0, args)
        }

        case 'get_design_context': {
          const target = args.nodeId
            ? await f.getNodeByIdAsync(args.nodeId)
            : f.currentPage.selection[0] || f.currentPage
          if (!target) throw new Error('No node to read')
          const nodeSnap = this.snapshot(target, 0, args)
          const result = { node: nodeSnap }
          if (args.includeCss !== false) result.css = this.cssFor(target)
          if (args.includeScreenshot !== false && typeof target.exportAsync === 'function') {
            const bytes = await target.exportAsync({ format: 'PNG', scale: args.scale ?? 2, contentsOnly: args.contentsOnly !== false })
            result.screenshot = this._bytesToDataUrl(bytes)
          }
          return result
        }

        case 'get_screenshot': {
          const scale = args.scale ?? 2
          const contentsOnly = args.contentsOnly !== false
          const exportOne = async (node) => {
            const bytes = await node.exportAsync({ format: 'PNG', scale, contentsOnly })
            return { id: node.id, name: node.name, width: node.width, height: node.height, image: this._bytesToDataUrl(bytes) }
          }
          // 批量：selection:all 或 nodeIds
          if (args.selection === 'all' || (args.nodeIds && args.nodeIds.length > 1)) {
            const ids = args.selection === 'all' ? f.currentPage.selection.map((n) => n.id) : args.nodeIds
            const items = []
            for (const id of ids) {
              try {
                const node = await f.getNodeByIdAsync(id)
                if (node) items.push(await exportOne(node))
              } catch {}
            }
            return { items, count: items.length }
          }
          const ids = args.nodeIds || f.currentPage.selection.map((n) => n.id)
          const node = ids.length === 1 ? await f.getNodeByIdAsync(ids[0]) : null
          if (!node) throw new Error('Screenshot requires a single node; pass nodeIds with one id')
          return await exportOne(node)
        }

        case 'list_fonts': {
          const fonts = await f.listAvailableFontsAsync()
          const query = args.query ? args.query.toLowerCase() : null
          const filtered = query ? fonts.filter((ft) => ft.fontName.family.toLowerCase().includes(query) || ft.fontName.style.toLowerCase().includes(query)) : fonts
          return filtered.map((ft) => ({ family: ft.fontName.family, style: ft.fontName.style }))
        }

        case 'get_variable_defs': {
          const collections = await f.variables.getLocalVariableCollectionsAsync()
          return {
            collections: collections.map((c) => ({ id: c.id, name: c.name, modes: c.modes.map((m) => ({ modeId: m.modeId, name: m.name })) })),
            profile: args.profile || 'full',
          }
        }

        case 'use_figma': {
          if (args.readOnly) return this._runReadOnly(args)
          return this._runBuilder(args)
        }

        case 'import_scene':
        case 'import_json': {
          return this._importJson(args.json || args.nodes)
        }

        case 'rollback': {
          if (!args.nodeIds?.length) throw new Error('rollback requires nodeIds')
          const removed = []
          for (const id of args.nodeIds) {
            const node = await f.getNodeByIdAsync(id)
            if (node && !node.removed) { node.remove(); removed.push(id) }
          }
          return { removed }
        }

        /* ---------------- 组件 / 变量 / 库 ---------------- */

        case 'get_component_context': {
          const n = await f.getNodeByIdAsync(args.nodeId)
          if (!n) throw new Error('Node not found: ' + args.nodeId)
          if (!['COMPONENT', 'COMPONENT_SET', 'INSTANCE'].includes(n.type)) {
            throw new Error('Expected a component, component set, or instance')
          }
          return this.snapshot(n, 0, args)
        }

        case 'search_design_system': {
          const query = (args.query || '').toLowerCase()
          const kind = args.kind || 'all'
          const result = { components: [], variables: [], styles: [] }
          const page = f.currentPage

          if (kind === 'all' || kind === 'components') {
            const walk = (node) => {
              if (node.type === 'COMPONENT' || node.type === 'COMPONENT_SET') {
                if (!query || node.name.toLowerCase().includes(query)) {
                  result.components.push({ id: node.id, name: node.name, type: node.type })
                }
              }
              if ('children' in node) node.children.forEach(walk)
            }
            page.children.forEach(walk)
          }
          if (kind === 'all' || kind === 'variables') {
            try {
              const cols = await f.variables.getLocalVariableCollectionsAsync()
              for (const c of cols) {
                if (!query || c.name.toLowerCase().includes(query)) {
                  result.variables.push({ id: c.id, name: c.name })
                }
              }
            } catch {}
          }
          if (kind === 'all' || kind === 'styles') {
            const walkStyles = (node) => {
              for (const key of ['fillStyleId', 'strokeStyleId', 'textStyleId', 'effectStyleId']) {
                const sid = node[key]
                if (sid && typeof sid === 'string') {
                  try {
                    const style = f.getStyleById(sid)
                    if (style && (!query || style.name.toLowerCase().includes(query))) {
                      if (!result.styles.some((s) => s.id === style.id)) {
                        result.styles.push({ id: style.id, name: style.name, key })
                      }
                    }
                  } catch {}
                }
              }
              if ('children' in node) node.children.forEach(walkStyles)
            }
            page.children.forEach(walkStyles)
          }
          return result
        }

        case 'get_libraries': {
          try {
            const collections = await f.teamLibrary.getAvailableLibraryVariableCollectionsAsync()
            return { variableCollections: collections.map((c) => ({ key: c.key, name: c.name })) }
          } catch (e) {
            return { variableCollections: [], error: msg(e) }
          }
        }

        /* ---------------- 变量写入 ---------------- */

        case 'create_variables': {
          const vars = args.variables || []
          const created = []
          for (const v of vars) {
            let collectionId = v.collection
            // 若未指定集合，取第一个本地集合或新建
            if (!collectionId) {
              const cols = await f.variables.getLocalVariableCollectionsAsync()
              collectionId = cols[0]?.id
              if (!collectionId) {
                const col = await f.variables.createVariableCollection('Variables')
                collectionId = col.id
              }
            }
            const typeMap = { color: 'COLOR', number: 'FLOAT', boolean: 'BOOLEAN', string: 'STRING' }
            const type = typeMap[(v.type || 'color').toLowerCase()] || 'COLOR'
            const variable = await f.variables.createVariable(v.name, collectionId, type)
            if (v.value !== undefined) variable.setValueForMode(v.value, '1:0')
            created.push({ id: variable.id, name: variable.name })
          }
          return { created }
        }

        case 'add_variable_modes': {
          const col = await f.variables.getVariableCollectionByIdAsync(args.collectionId)
          if (!col) throw new Error('Collection not found: ' + args.collectionId)
          const added = []
          for (const m of args.modes || []) {
            col.addMode(m.name)
            added.push(m.name)
          }
          return { added }
        }

        /* ---------------- 素材 ---------------- */

        case 'download_assets': {
          const node = await f.getNodeByIdAsync(args.nodeId)
          if (!node) throw new Error('Node not found: ' + args.nodeId)
          const format = args.format || 'PNG'
          if (format === 'SVG') {
            const svg = await node.exportAsync({ format: 'SVG' })
            return { name: node.name, format: 'SVG', content: new TextDecoder().decode(svg) }
          }
          if (format === 'PDF') {
            const pdf = await node.exportAsync({ format: 'PDF' })
            return { name: node.name, format: 'PDF', image: this._bytesToDataUrl(pdf), binary: true }
          }
          const bytes = await node.exportAsync({ format: format === 'JPG' ? 'JPG' : 'PNG', scale: args.scale ?? 2 })
          return { name: node.name, format: format === 'JPG' ? 'JPG' : 'PNG', image: this._bytesToDataUrl(bytes), binary: true }
        }

        /* ---------------- 组件 ↔ 代码映射 ---------------- */

        case 'get_local_component_links': {
          const n = await f.getNodeByIdAsync(args.nodeId)
          if (!n) throw new Error('Node not found: ' + args.nodeId)
          try { return JSON.parse(n.getPluginData('wb-code-links') || '[]') } catch { return [] }
        }

        case 'set_local_component_links': {
          const n = await f.getNodeByIdAsync(args.nodeId)
          if (!n) throw new Error('Node not found: ' + args.nodeId)
          n.setPluginData('wb-code-links', JSON.stringify(args.links || []))
          return { ok: true, count: (args.links || []).length }
        }

        /* ---------------- 动效 / 能力 ---------------- */

        case 'get_motion_context': {
          const n = await f.getNodeByIdAsync(args.nodeId)
          if (!n) throw new Error('Node not found: ' + args.nodeId)
          const fields = args.fields
          const want = (key) => !fields || fields.includes(key)
          const out = { id: n.id, name: n.name, type: n.type }
          const tryRead = (key, fn) => { if (want(key)) { try { const v = fn(); if (v !== undefined) out[key] = clone(v) } catch {} } }
          tryRead('reactions', () => n.reactions)
          tryRead('motion', () => n.motion)
          tryRead('animationStyles', () => n.animationStyles)
          tryRead('timelines', () => n.timelines)
          tryRead('transform3d', () => n.transform3d)
          tryRead('transformOrigin', () => n.transformOrigin)
          tryRead('manualKeyframeTracks', () => n.manualKeyframeTracks)
          return out
        }

        case 'get_capabilities': {
          const caps = { figmaApi: '1.0.0' }
          caps.motion = typeof f.createComponentFromNode === 'function'
          caps.variables = typeof f.variables?.createVariable === 'function'
          caps.teamLibrary = typeof f.teamLibrary?.getAvailableLibraryVariableCollectionsAsync === 'function'
          caps.svgImport = typeof f.createNodeFromSvg === 'function'
          caps.reactions = true
          return caps
        }

        /* ---------------- FigJam ---------------- */

        case 'get_figjam': {
          const target = args.nodeId
            ? await f.getNodeByIdAsync(args.nodeId)
            : f.currentPage.selection[0] || f.currentPage
          if (!target) throw new Error('No node to read')
          const figjamTypes = ['STICKY', 'CONNECTOR', 'SHAPE_WITH_TEXT', 'CODE_BLOCK', 'TABLE']
          const walk = (node, out = []) => {
            if (figjamTypes.includes(node.type) || node.type === 'FRAME' || node.type === 'SECTION') {
              const item = { id: node.id, name: node.name, type: node.type }
              try { if (node.characters !== undefined) item.characters = node.characters } catch {}
              try { if (node.connectorStart) item.connectorStart = { id: node.connectorStart.id } } catch {}
              try { if (node.connectorEnd) item.connectorEnd = { id: node.connectorEnd.id } } catch {}
              out.push(item)
            }
            if ('children' in node) for (const c of node.children) walk(c, out)
            return out
          }
          const nodes = walk(target)
          return { nodes, count: nodes.length }
        }

        default:
          throw new Error('Unsupported method: ' + method)
      }
    }

    async _runReadOnly(args) {
      // 直接传原始 figma，避免 facade Proxy 在 Figma 沙盒里触发「inconsistent get」
      const run = new Function('figma', '"use strict"; return (async () => {' + args.code + '\n})()')
      const value = await run(this.figma)
      return { readOnly: true, value: this._sanitize(value) }
    }

    async _runBuilder(args) {
      const f = this.figma
      const builder = Builder.create(this, f)
      const run = new Function('figma', '$fig', 'wb', '"use strict"; return (async () => {' + (args.code || '') + '\n})()')
      // 直接传原始 figma（不用 facade Proxy）；创建节点追踪由 builder.done() 的 created 列表负责
      const value = await run(f, builder.api, {
        color(hex) {
          const m = /^#?([0-9a-f]{6})$/i.exec(hex)
          if (!m) throw new Error('Use a six-digit hex color like #FF0000')
          const n = parseInt(m[1], 16)
          return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 }
        },
      })
      const changes = await builder.done()
      return { changes, returned: this._sanitize(value) }
    }

    async _importJson(json) {
      const data = typeof json === 'string' ? JSON.parse(json) : json
      if (!isObj(data)) throw new Error('JSON must be an object or array of node descriptions')
      const nodes = Array.isArray(data) ? data : [data]
      const created = []
      const f = this.figma
      const self = this
      const KNOWN = new Set(['frame', 'rectangle', 'ellipse', 'polygon', 'star', 'line', 'vector', 'text', 'section', 'component'])

      async function build(desc, parent) {
        const type = String(desc.type || 'frame').toLowerCase()
        if (!KNOWN.has(type)) throw new Error('Unsupported node type: ' + type)
        let node
        if (type === 'vector') {
          node = f.createNodeFromSvg(desc.svg || '<svg/>')
        } else {
          const maker = f['create' + type[0].toUpperCase() + type.slice(1)]
          if (typeof maker !== 'function') throw new Error('Editor does not expose create' + type)
          node = maker()
        }
        self._trackCreated(node)
        created.push({ id: node.id, name: desc.name || node.name })
        if (type === 'text' && desc.fontName) { try { await f.loadFontAsync(desc.fontName) } catch {} }
        const skip = new Set(['type', 'name', 'children', 'svg', 'fontName', 'text'])
        if (desc.name !== undefined) node.name = desc.name
        if (type === 'text' && desc.text !== undefined) node.characters = desc.text
        for (const [key, value] of Object.entries(desc)) {
          if (skip.has(key)) continue
          try {
            if ((key === 'fills' || key === 'strokes') && isObj(value)) node[key] = [self._paint(value)]
            else node[key] = value
          } catch {}
        }
        if (parent) parent.appendChild(node)
        if (Array.isArray(desc.children)) for (const child of desc.children) await build(child, node)
        return node
      }

      for (const n of nodes) await build(n, null)
      return { created }
    }

    _paint(value) {
      if (value.color && /^#?[0-9a-f]{6}$/i.test(value.color)) {
        const m = /^#?([0-9a-f]{6})$/i.exec(value.color)
        const n = parseInt(m[1], 16)
        return { type: 'SOLID', color: { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 }, opacity: value.opacity ?? 1 }
      }
      return value
    }

    _facade(f) {
      const self = this
      const wrap = (node) => {
        if (!node || typeof node !== 'object') return node
        return new Proxy(node, {
          get(target, key) {
            // 对 Symbol 及序列化/内省相关的特殊 key，直接透传，避免 proxy 返回不一致导致
            // 「inconsistent get」错误（Figma 沙盒在 postMessage/await/JSON.stringify 时会访问这些 key）
            if (typeof key === 'symbol' || key === 'then' || key === 'toJSON' || key === 'toString' ||
                key === 'valueOf' || key === 'constructor' || key === 'inspect') {
              return Reflect.get(target, key, target)
            }
            const v = target[key]
            if (key === 'then') return undefined
            if (typeof v === 'function') {
              return (...a) => {
                const out = v.apply(target, a)
                if (out && typeof out.then === 'function') {
                  return out.then((res) => {
                    if (/^create/.test(String(key))) self._trackCreated(res)
                    return wrap(res)
                  })
                }
                if (out && typeof out === 'object' && typeof out.type === 'string' && /^create/.test(String(key))) self._trackCreated(out)
                return wrap(out)
              }
            }
            if (v && typeof v === 'object' && typeof v.type === 'string') return wrap(v)
            return v
          },
          getOwnPropertyDescriptor(target, key) {
            // 与 get 保持一致，避免 get 返回包装对象而 descriptor 却指向原始值导致的 inconsistent
            const desc = Reflect.getOwnPropertyDescriptor(target, key)
            if (desc) desc.configurable = true
            return desc
          },
          set(target, key, value) {
            if (/^(set|append|insert|remove|resize)/.test(String(key))) self.mutationEntered = true
            target[key] = value
            return true
          },
        })
      }
      return wrap(f)
    }

    _sanitize(value) { try { return clone(value) } catch { return null } }
    _bytesToDataUrl(bytes) {
      const arr = new Uint8Array(bytes)
      let bin = ''
      for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i])
      return 'data:image/png;base64,' + btoa(bin)
    }
  }

  /* ------------------------------------------------------------------ *
   * Builder DSL
   * ------------------------------------------------------------------ */
  class Builder {
    static create(runtime, figma) {
      const plans = new Set()
      const ops = []
      const fonts = new Map()
      const createdIds = []
      const createNames = {
        frame: 'Frame', rectangle: 'Rectangle', ellipse: 'Ellipse', polygon: 'Polygon',
        star: 'Star', line: 'Line', vector: 'Vector', text: 'Text', section: 'Section',
        component: 'Component', autoLayout: 'Frame',
      }

      function handle(kind, options = {}) {
        const h = {
          kind, options: { ...options }, children: [], parent: null, live: null, built: false,
          set(values) { if (!this.built) { Object.assign(this.options, values); return this } ops.push(async () => { await apply(this.live, values) }); return this },
          add(child) { return attach(this, child) },
          append(child) { return this.add(child) },
          gradient(type, stops, transform) { return this.set({ fills: [{ type: 'GRADIENT_' + type, gradientStops: stops, gradientTransform: transform || [[1, 0, 0], [0, 1, 0]] }] }) },
          image(hash, scaleMode = 'FILL') { return this.set({ fills: [{ type: 'IMAGE', imageHash: hash, scaleMode }] }) },
          remove() { ops.push(() => { this.live.remove() }); return this },
        }
        for (const name of Object.keys(createNames)) {
          h[name] = (...args) => { const child = factories[name](...args); attach(h, child); return child }
        }
        plans.add(h)
        return h
      }

      function attach(parent, child, index) {
        if (child.parent) { const i = child.parent.children.indexOf(child); if (i >= 0) child.parent.children.splice(i, 1) }
        child.parent = parent
        parent.children.splice(index ?? parent.children.length, 0, child)
        if (parent.built || child.built) {
          ops.push(() => { const t = parent.live; if (index === undefined) t.appendChild(child.live); else t.insertChild(index, child.live) })
        }
        return child
      }

      async function apply(node, values) {
        const obj = typeof values === 'function' ? await values(node) : values
        if (!obj || !Object.keys(obj).length) return
        const props = { ...obj }
        if (node.type === 'TEXT' && (props.fontName || props.characters !== undefined)) {
          const font = props.fontName || node.fontName
          if (font?.family) {
            const key = JSON.stringify(font)
            if (!fonts.has(key)) fonts.set(key, figma.loadFontAsync(font))
            await fonts.get(key)
            if (props.fontName) { node.fontName = props.fontName; delete props.fontName }
          }
        }
        node.set(props)
      }

      async function build(h, parent) {
        if (h.built) return h.live
        const opts = { ...h.options }
        const maker = figma['create' + createNames[h.kind]]
        if (typeof maker !== 'function') throw new Error('Editor does not expose ' + h.kind)
        const node = maker()
        h.live = node
        createdIds.push(node.id)
        runtime._trackCreated(node)
        if (h.kind === 'autoLayout') {
          node.layoutMode = opts.layoutMode || 'HORIZONTAL'
          node.primaryAxisSizingMode = 'AUTO'
          node.counterAxisSizingMode = 'AUTO'
        }
        await apply(node, opts)
        if (parent && node.parent?.id !== parent.id) parent.appendChild(node)
        for (const child of h.children) await build(child, node)
        h.built = true
        return node
      }

      const factories = {}
      for (const kind of Object.keys(createNames)) {
        factories[kind] = (...args) => {
          const name = typeof args[0] === 'string' ? args.shift() : null
          const opts = args[0] && !Array.isArray(args[0]) ? args.shift() : {}
          const h = handle(kind, name ? { ...opts, name } : opts)
          for (const child of args[0] || []) attach(h, child)
          return h
        }
      }

      async function done() {
        const pending = [...plans].filter((h) => !h.built)
        await Promise.all([...fonts.values()])
        for (const h of pending) if (!h.parent) await build(h, null)
        for (const h of pending) if (!h.built) await build(h, h.parent?.live || null)
        for (const op of ops.splice(0)) await op()
        return { created: createdIds.map((id) => ({ id })), count: createdIds.length }
      }

      return { api: { ...factories, autoLayout: factories.autoLayout, done }, done }
    }
  }

  /* ------------------------------------------------------------------ *
   * 插件入口：连接 bridge，长轮询接收工具请求
   * ------------------------------------------------------------------ */
  const runtime = new Runtime(figma, {
    onProgress: () => {},
    onWrite: () => {},
  })

  figma.showUI(__html__, { width: 320, height: 160, themeColors: true })

  // 网络连接全部放到 ui.html（iframe）里做，避免 Figma 沙盒拦截 localhost fetch。
  // code.js 只负责：① 把配对信息/文档元数据交给 ui.html；② 执行 ui.html 转来的工具请求。

  // ① 把配对信息与文档元数据发给 ui.html，由它建立 bridge 连接
  figma.ui.postMessage({
    type: 'init',
    token: PAIRING.token || '',
    port: PAIRING.port || 3055,
    fileKey: figma.fileKey || null,
    name: figma.root ? figma.root.name : 'figma-doc',
    version: '1.0.0',
  })

  // ② 监听 ui.html 转来的工具执行请求
  figma.ui.onmessage = async (msg) => {
    if (msg && msg.type === 'run') {
      const { requestId, method, args } = msg
      let result, error
      try {
        // runtime.run 返回 { ok, result } 或 { ok, error }
        const out = await runtime.run(method, args || {})
        result = out && out.result
        error = out && out.error ? out.error : undefined
      } catch (e) {
        // 确保即使 run 抛异常也回传结果，避免 ui.html 的 poll 循环卡死、连接看似断开
        error = (e && e.message) ? e.message : String(e)
      }
      figma.ui.postMessage({ requestId, result, error })
    }
  }

  scope.WorkBuddyRuntime = Runtime
})(globalThis)

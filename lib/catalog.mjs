// 工具目录：定义暴露给 WorkBuddy 的 MCP 工具（名称、描述、参数 schema）。
// 这是「WorkBuddy ↔ Figma」闭环的契约层，design-to-code 依赖这些读取工具产出上下文。

const string = { type: 'string' }
const boolean = { type: 'boolean' }
const nodeId = { type: 'string', description: 'Figma 节点 ID，如 12:34。省略时使用编辑器当前选区。' }

const schema = (properties = {}, required = []) => ({
  type: 'object', properties, required, additionalProperties: false,
})

const read = {
  maxNodes: { type: 'integer', minimum: 1, maximum: 1500, description: '返回 JSON 元数据的节点数预算' },
  maxBytes: { type: 'integer', minimum: 1024, maximum: 2097152, description: '返回 JSON 元数据的字节预算；截图另有独立限制' },
}

const node = { nodeId, depth: { type: 'integer', minimum: 0, maximum: 10 }, ...read }

const shot = {
  nodeId,
  scale: { type: 'number', minimum: 0.01, maximum: 4 },
  contentsOnly: { type: 'boolean', description: '仅导出节点内容，忽略背景' },
}

// [名称, 描述, 参数 schema, 是否可变(写操作), 是否 inspection]
const TOOLS = [
  // —— 管理 ——
  ['figma_status', '查看连接状态、已连接文档、插件版本。出问题先看这个。', schema()],
  ['figma_select_document', '同时连接多个 Figma 文件时，指定要操作哪一个。connectionId 从 figma_status 获取。', schema({ connectionId: string }, ['connectionId'])],

  // —— 画布核心 ——
  ['use_figma',
    '在画布中执行 Figma Plugin API 脚本，读写都行。这是「画 UI」的核心工具：传入 JS 代码创建/修改图层。' +
    '脚本顶层支持 await/return，注入 figma（原生 API）与 $fig（Builder DSL）。错误含 safeToRetryWithoutCanvasRead。',
    schema({ code: string, readOnly: { ...boolean, description: '只读执行，不修改画布' } }, ['code']), true],

  // —— 读取（design-to-code 的上下文来源）——
  ['get_selection', '读取当前页与选中节点。', schema(read)],
  ['get_metadata', '读取有界图层树；不带 nodeId 时返回页面列表与当前页。', schema({ ...node })],
  ['get_design_context',
    '读取目标子树 + CSS + 截图，供「设计稿转代码」用。这是 design-to-code 闭环的核心输入：' +
    '返回节点树、root CSS 与截图，可交给 LLM 生成代码。',
    schema({ ...node, ...shot, includeScreenshot: { ...boolean, description: '默认 true，包含截图；纯结构读取可设 false' }, includeCss: { ...boolean, description: '默认 true，返回 CSS' } })],
  ['get_screenshot', '导出真实 PNG 截图（data URL）。支持单个 nodeId、多个 nodeIds、或 selection:all 批量。', schema({ ...shot, nodeIds: { type: 'array', items: string }, selection: { type: 'string', enum: ['all'] } })],
  ['list_fonts', '查询可用字体族与字重。', schema({ query: string })],
  ['get_variable_defs', '读取本地设计变量 / 变量集合（颜色、数值、布尔、字符串）。', schema({ profile: { type: 'string', enum: ['summary', 'full'] } })],

  // —— 素材 ——
  ['import_scene', '用 JSON 场景导入原生节点（结构化图层树 → 节点）。', schema({ json: { type: 'object', description: '图层描述，{type,name,children,...}' } }), true],

  // —— 组件 / 变量 / 库（读取）——
  ['get_component_context', '读取组件、组件集或实例的属性与子节点，供复用组件时理解其真实接口。', schema({ nodeId }, ['nodeId'])],
  ['search_design_system',
    '搜索本地组件、变量、样式。query 按名称匹配；kind 指定 all/components/variables/styles。',
    schema({ query: string, kind: { type: 'string', enum: ['all', 'components', 'variables', 'styles'] } })],
  ['get_libraries', '读取可用的团队变量库（通过公共 Plugin API）。', schema()],

  // —— 变量（写入）——
  ['create_variables',
    '创建本地设计变量（颜色/数值/布尔/字符串）。',
    schema({ variables: { type: 'array', description: '[{name, type, value, collection}]' } }), true],
  ['add_variable_modes',
    '为变量集合添加模式（如 light/dark）。',
    schema({ collectionId: string, modes: { type: 'array', description: '[{name}]' } }, ['collectionId']), true],

  // —— 素材上传 / 下载 ——
  ['upload_assets',
    '把本地图片/SVG 导入为可编辑图层或图片填充。files 为本地文件路径数组。',
    schema({ files: { type: 'array', items: string }, parentId: string }, ['files']), true],
  ['download_assets',
    '把节点导出为 PNG/JPG/SVG/PDF，保存到本地目录。',
    schema({ nodeId, format: { type: 'string', enum: ['PNG', 'JPG', 'SVG', 'PDF'] }, outputDir: string }, ['nodeId']), true],

  // —— 组件 ↔ 代码映射 ——
  ['get_local_component_links', '读取本地组件与代码的映射（插件数据）。', schema({ nodeId }, ['nodeId'])],
  ['set_local_component_links',
    '保存本地组件与代码的映射（写入插件数据）。links 为 [{name, source}]。',
    schema({ nodeId, links: { type: 'array', items: { type: 'object' } } }, ['nodeId', 'links']), true],

  // —— 动效 / 能力探测 ——
  ['get_motion_context', '读取节点的原型交互与动效数据。fields 选择要读的属性（reactions/motion/animationStyles/timelines 等）。', schema({ nodeId, fields: { type: 'array', items: { type: 'string' } } }, ['nodeId'])],
  ['get_capabilities', '探测当前插件可用的 API 能力（Motion/TextStagger/Specs 等），不创建节点。', schema()],

  // —— FigJam ——
  ['get_figjam', '读取 FigJam 结构（便签/连接线/形状）。includeScreenshot 为 false 时仅返回结构。', schema({ ...node, includeScreenshot: { ...boolean, description: '默认 false，仅结构' } })],

  // —— 会话 ——
  ['create_session', '为当前 Figma 文件创建本地任务记录 UUID，跨调用复用。', schema({ description: string }), false],

  // —— 管理 ——
  ['figma_setup', '重新生成已配对的插件，返回 manifest.json 路径。', schema()],
  ['figma_reconnect', '主动触发插件重新连接。', schema()],

  // —— 读项目约定（design-to-code 关键环节）——
  ['project_index',
    '扫描目标项目目录，提取框架、组件清单、token、依赖。生成代码前必读，让生成的代码贴合项目真实约定，而不是凭空套模板。',
    schema({ root: { type: 'string', description: '项目根目录绝对路径' } }, ['root'])],
  ['project_match',
    '把 Figma 设计节点（名称/类型）匹配到项目里的现有组件，报告匹配、歧义、缺失。用于复用项目已有组件而非重复造轮子。',
    schema({ root: string, name: { type: 'string', description: 'Figma 节点名称' }, type: { type: 'string', description: 'Figma 节点类型，如 FRAME/TEXT' } }, ['root'])],
  ['read_component_source',
    '读取某个已匹配组件的源码，供 LLM 复用其真实实现。',
    schema({ root: string, path: { type: 'string', description: '组件相对路径（来自 project_match 结果）' } }, ['root', 'path'])],
  ['project_mappings',
    '读取/写入项目的组件映射（Figma 组件名 ↔ 代码组件路径），用于 design-to-code 复用。',
    schema({ root: string, action: { type: 'string', enum: ['get', 'set'] }, mappings: { type: 'array' } }, ['root'])],
  ['design_diff',
    '对比两次设计读取的语义差异（组件/token 变化），跟踪设计变更。',
    schema({ baseline: { type: 'object' }, current: { type: 'object' } })],
  ['code_connect_template',
    '为 React Code Connect 生成组件映射模板文件。',
    schema({ root: string, componentName: string, sourcePath: string, exportName: string }, ['root', 'componentName'])],
]

export const LOCAL_TOOLS = TOOLS.map(([name, description, inputSchema, mutation = false, inspect = false]) => ({
  name, description, inputSchema, mutation, inspect,
}))

// MCP 工具列表（去掉 mutation/inspect 元数据，符合 MCP 协议）
export function mcpToolList() {
  return LOCAL_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
}

# WorkBuddy Figma 工作流（design-to-code）

这是给 WorkBuddy 使用的 skill 说明：如何用 Figma 工具完成「画 UI → 读回设计 → 读项目约定 → 生成代码」的完整闭环。

## 核心理念

让 WorkBuddy 像 DSH 那样，直接在 Figma 画布上创建/修改 UI，然后把设计**读回来**，再**读目标项目的真实约定**（框架/组件/token），最终生成贴合项目的代码（多端通用，优先 Web 前端，可扩展 SwiftUI / 小程序等）。

## 工作流总览

```
用户需求
   │
   ├─ 1. 画 UI（use_figma / import_scene）
   │     在 Figma 画布上创建图层，或修改现有设计
   │
   ├─ 2. 读回设计（get_design_context）
   │     拿节点树 + CSS + 截图，作为代码生成上下文
   │
   ├─ 3. 读项目约定（project_index / project_match）★ 关键
   │     扫描目标项目：框架、组件清单、token、依赖
   │     把设计节点映射到项目已有组件，复用而非重造
   │
   └─ 4. 生成代码（交给 LLM）
         结合项目真实框架/组件/token，产出目标代码
```

## 工具清单（30 个）

| 工具 | 用途 | 阶段 |
|---|---|---|
| `figma_status` / `figma_setup` / `figma_reconnect` | 连接管理 | 前置 |
| `use_figma` | 在画布执行脚本，创建/修改图层 | 画 UI |
| `import_scene` | 结构化 JSON → 节点 | 画 UI |
| `get_design_context` | 读节点树 + CSS + 截图 | 读回 |
| `get_metadata` / `get_selection` / `get_screenshot` / `list_fonts` | 读图层树/选区/截图/字体 | 读回 |
| `get_variable_defs` / `get_component_context` / `search_design_system` / `get_libraries` | 读变量/组件/样式/库 | 读回 |
| `create_variables` / `add_variable_modes` | 写设计变量/模式 | 画 UI |
| `upload_assets` / `download_assets` | 导入导出素材 | 素材 |
| `get_local_component_links` / `set_local_component_links` | 组件↔代码映射 | 读约定 |
| `get_motion_context` / `get_capabilities` | 动效/能力探测 | 读回 |
| `create_session` | 任务会话记录 | 前置 |
| `project_index` / `project_match` / `read_component_source` / `project_mappings` / `design_diff` / `code_connect_template` | 读项目约定 | **读约定** |

## 阶段 1：画 UI

用 `use_figma` 执行脚本，注入 `figma`（原生 API）与 `$fig`（Builder DSL）：

```js
// 用 Builder DSL 声明式创建
const page = $fig.frame('首页', {
  layoutMode: 'VERTICAL', itemSpacing: 16, padding: 24, cornerRadius: 12,
  fills: [{ type: 'SOLID', color: wb.color('#FFFFFF') }],
});
page.text('标题', { characters: '欢迎', fontSize: 24, fontName: { family: 'Inter', style: 'Bold' } });
page.rectangle('按钮', { width: 120, height: 40, cornerRadius: 8, fills: [{ type: 'SOLID', color: wb.color('#0D99FF') }] });
await $fig.done();
```

或用 `import_scene` 直接导入 JSON 图层树。

## 阶段 2：读回设计

```js
// 读回当前选区或指定节点的设计上下文
get_design_context({ includeCss: true, includeScreenshot: true })
```

返回：

- `node` — 有界节点树（含布局、填充、字体等）
- `css` — root 节点的 CSS 映射（flex/grid、padding、圆角、背景色、字体）
- `screenshot` — PNG data URL，供视觉对照

## 阶段 3：读项目约定 ★（生成代码前必做）

这一步是让生成代码「贴合项目」而非「凭空套模板」的关键。

### 3.1 扫描项目

```js
project_index({ root: '/path/to/your/project' })
```

返回：`framework`（React/Vue/Next.js/小程序/SwiftUI…）、`markers`、`dependencies`、`components`（组件文件清单）、`tokens`（token/变量文件清单）。

### 3.2 匹配设计到组件

对每个设计节点，用 `project_match` 找项目里已有的组件：

```js
project_match({ root: '/path/to/project', name: '按钮', type: 'FRAME' })
```

返回：

- `matches` — 按匹配度排序的候选组件（含 `score`）
- `ambiguous` — 有多个候选但无精确匹配（需人工/上下文判断）
- `stale` — 无匹配（需新建组件）

### 3.3 读取真实实现

对确定要复用的组件，读源码：

```js
read_component_source({ root: '/path/to/project', path: 'src/components/Button.tsx' })
```

**原则**：能用项目已有组件就复用，不要重复造轮子。读源码是为了让 LLM 理解真实 props 和用法，而不是凭空猜接口。

## 阶段 4：生成代码

结合阶段 2 的设计上下文 + 阶段 3 的项目约定，让 LLM 生成代码。关键原则（多端通用）：

1. **复用优先**：设计节点匹配到项目已有组件时，直接 import 复用，只补缺失的部分。
2. **映射到项目 token**：颜色/间距/字体优先引用项目的 design token（阶段 3 的 `tokens`），而非硬编码。
3. **自动布局 → flex/grid**：`layoutMode: VERTICAL/HORIZONTAL` → `flex-direction`，`itemSpacing` → `gap`。
4. **语义化**：`frame` → `div/section`，`text` → 标题/正文，保留可访问性。
5. **视觉对照**：用阶段 2 的 `screenshot` 对照生成结果的渲染，不要只凭编译通过就声称一致。
6. **不臆测**：设计里没有的图片不要用 emoji 或猜测替代。

### 多端映射参考

| Figma | Web (HTML/CSS/React) | SwiftUI | 小程序 (wxml/wxss) |
|---|---|---|---|
| `frame` + autoLayout | `div` + flex/grid | `VStack`/`HStack` | `view` + flex |
| `text` | `<p>`/`<h1>`/`<span>` | `Text` | `text` |
| `rectangle` | `div` 或 `img` | `RoundedRectangle` | `view` |
| `fills` SOLID | `background-color` | `.background()` | `background` |
| `cornerRadius` | `border-radius` | `cornerRadius` | `border-radius` |
| `itemSpacing` | `gap` | `spacing` | `gap`/margin |

## 错误处理

- `safeToRetryWithoutCanvasRead === true`：可安全重试，画布未被触碰。
- `cleanup.createdNodeIds`：失败时返回已创建的节点 ID，可调用 `rollback` 删除。
- 读取超预算：`truncated` + `reason`，缩小范围或调大 `maxNodes`/`maxBytes`。
- `project_index` 目录不存在：报错并提示检查路径。

## 使用示例

> 用户：帮我在 Figma 里画一个登录卡片，然后生成 React 代码。

WorkBuddy 应：

1. `use_figma` 画登录卡片（标题、两个输入框、一个按钮）。
2. `get_design_context` 读回节点树 + CSS + 截图。
3. `project_index` 扫描目标 React 项目（发现框架、组件清单、token）。
4. 对「按钮」「输入框」等节点用 `project_match` 匹配项目已有组件，`read_component_source` 读真实实现。
5. 结合项目约定生成 React 组件代码，复用已有组件 + 引用 token。
6. 用截图对照渲染结果，确认视觉一致。

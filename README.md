<div align="center">

# WorkBuddy to Figma

**用 WorkBuddy 直接画 Figma 界面、读回设计、再生成贴合项目的代码。**

[![Node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Figma](https://img.shields.io/badge/Figma-Plugin%20API-0D99FF)](https://www.figma.com/plugin-docs/)

**简体中文** · [English](README.en.md)

[提示词安装](#提示词安装) · [安装](#安装) · [工作流](#工作流) · [架构](#架构) · [贡献](#贡献)

</div>

WorkBuddy to Figma 让 WorkBuddy 通过 MCP 协议直接驱动本地 Figma 插件，完成「画界面 → 读回设计 → 生成代码」的闭环。它走的是 Figma 开放的插件 API，而不是官方 MCP 服务，因此不依赖付费席位，也不受官方调用额度限制。

## 提示词安装

**推荐使用提示词安装**，让 WorkBuddy 完成安装与连接引导。复制下面这段话发给 WorkBuddy：

```text
帮我安装 WorkBuddy to Figma：
https://github.com/XingChenwa/WorkBuddy-to-Figma

按仓库 README 的安装步骤，用 node install.mjs 生成配对插件，
把 MCP 服务写入 ~/.workbuddy/mcp.json（原文件已自动备份）。
安装后告诉我本机 manifest.json 的完整路径，并指导我在 Figma 导入。
提醒我在 发现-我的-添加-自定义连接器 里信任 workbuddy-figma。
导入后提醒我在目标文件运行插件并保持窗口打开，
最后用 figma_status 确认连接，读取当前选区验证一次读写链路。
若已安装，更新仓库目录并提醒我重新运行 Figma 插件即可。
```

<img width="1920" height="1080" alt="image" src="https://github.com/user-attachments/assets/ed1b3086-6333-4e50-966f-2da1c2bc1518" />

## 安装

需要三样东西：Node.js（≥ 18）、WorkBuddy 桌面版、Figma 桌面版。其中 Figma 必须用桌面客户端，网页版无法加载本地开发插件。

```bash
git clone https://github.com/XingChenwa/WorkBuddy-to-Figma
cd workbuddy-figma
node install.mjs
```

`install.mjs` 做了三件事：

1. 生成一个仅存在本机的随机配对密钥；
2. 把这份密钥写入 Figma 插件副本（输出到 `~/Documents/workbuddy-figma-plugin/`），并在终端打印它的 `manifest.json` 路径；
3. 在 `~/.workbuddy/mcp.json` 里登记 MCP 服务（改动前会先备份原文件）。

装完后还需要手动走四步：

1. **重启 WorkBuddy** —— MCP 配置只在启动时读取一次。
2. **授权连接器** —— 在 发现-我的-添加-自定义连接器 里找到 `workbuddy-figma` 并点「信任」。
3. **导入插件** —— 在 Figma 里通过 `Plugins → Development → Import plugin from manifest…` 选择 `install.mjs` 打印的 `manifest.json`。
4. **运行插件** —— 在目标文件里启动它，保持窗口常开，关闭即断开连接。

可以用 `node selftest.mjs` 验证整条链路（不需要真的打开 Figma，脚本会模拟一个插件连接）。全部通过后，在 WorkBuddy 里说一句「看看 Figma 连接状态」即可确认连通。

## 工作流

完整闭环四步：

```
用户需求 → ① 画 UI（use_figma）→ ② 读回设计（get_design_context）→ ③ 读项目约定（project_index/match）→ ④ 生成代码（LLM）
```

### ① 画 UI

WorkBuddy 用 `use_figma` 在画布上执行脚本，脚本里可用 `figma`（原生 API）与 `$fig`（Builder DSL）：

```js
const page = $fig.frame('首页', {
  layoutMode: 'VERTICAL', itemSpacing: 16, padding: 24, cornerRadius: 12,
  fills: [{ type: 'SOLID', color: wb.color('#FFFFFF') }],
});
page.text('标题', { characters: '欢迎', fontSize: 24, fontName: { family: 'Inter', style: 'Bold' } });
await $fig.done();
```

也可以走 `import_scene`，直接把一份 JSON 图层树导入成节点。

### ② 读回设计

`get_design_context` 返回节点树 + CSS + 截图，这是后续生成代码的输入。

### ③ 读项目约定 ★

生成代码前，先用 `project_index` 扫描目标项目（框架 / 组件清单 / token），再用 `project_match` 把设计里的节点对应到项目已有组件，必要时 `read_component_source` 读组件的真实实现——优先复用、不重复造轮子。

### ④ 生成代码

把设计上下文和项目约定一起交给 LLM，产出贴合项目真实框架、组件与 token 的代码（Web / SwiftUI / 小程序等多端通用，映射规则见 `skills/figma-workbench/SKILL.md`）。

## 架构

```
WorkBuddy (LLM Agent)
   ↕  MCP (JSON-RPC / stdio)
server.mjs  ← 本地 MCP 服务，暴露工具
   ↕  HTTP 长轮询（localhost，密钥配对）
Figma 插件  ← 跑在文档里，读写画布
   ↕  Figma Plugin API
Figma 文档
```

几个关键设计：

- **单一 Runtime 分发器**：`runtime.run(method, args)` 统一路由所有操作。
- **Builder DSL**：声明式构建节点树，`done()` 统一提交，保证原子性。
- **预算化读取**：`snapshot` 受 `maxNodes` / `maxBytes` / `depth` 约束，避免大文档拖垮插件。
- **可回滚**：写操作失败时返回 `cleanup.createdNodeIds`，可删除本次新建的节点。
- **本地安全**：密钥配对 + 仅回环监听 + Origin 校验 + 响应头身份标识。

## 项目结构

```
workbuddy-figma/
├── install.mjs          一键安装（生成密钥、配对插件、登记 MCP）
├── server.mjs           MCP stdio 服务端
├── selftest.mjs         端到端自检
├── lib/
│   ├── bridge.mjs       HTTP 长轮询桥
│   ├── catalog.mjs      工具定义与 JSON Schema
│   └── project.mjs      项目约定索引（框架探测、组件/token 扫描、匹配）
├── companion/           Figma 插件模板（未配对）
│   ├── manifest.json
│   ├── code.js          主线程（Runtime + Builder DSL）
│   └── ui.html          连接状态面板
└── skills/figma-workbench/SKILL.md   design-to-code 工作流说明
```

运行期产物（不提交进仓库）：

```
~/.workbuddy/workbuddy-figma/        配对密钥、端口
~/Documents/workbuddy-figma-plugin/  已配对插件（含本机密钥）
```

## 工具清单（31 个）

| 类别 | 工具 |
|---|---|
| 管理 | `figma_status`、`figma_select_document`、`figma_setup`、`figma_reconnect` |
| 画 UI | `use_figma`、`import_scene` |
| 读回设计 | `get_design_context`、`get_metadata`、`get_selection`、`get_screenshot`（含批量）、`list_fonts`、`get_figjam` |
| 变量/组件 | `get_variable_defs`、`get_component_context`、`search_design_system`、`get_libraries`、`create_variables`、`add_variable_modes` |
| 素材 | `upload_assets`、`download_assets` |
| 组件↔代码映射 | `get_local_component_links`、`set_local_component_links` |
| 动效/能力 | `get_motion_context`、`get_capabilities` |
| 会话 | `create_session` |
| 读项目约定 | `project_index`、`project_match`、`read_component_source`、`project_mappings`、`design_diff`、`code_connect_template` |

## 安全说明

密钥由安装脚本在本机随机生成，不会离开这台机器。桥接服务只绑定回环地址，并校验请求来源为 Figma 域名，外部网络无法访问。整个链路在 WorkBuddy、本地服务、Figma 三者之间直连，不经过任何第三方服务器。

## 致谢

本项目**基于 [DSH-to-Figma](https://github.com/Duoasa/DSH-to-Figma)（© Duoasa，MIT）**，参考了它的「MCP + 本地桥 + Figma 插件」链路思路与 Builder DSL、预算化读取、可回滚等设计，并针对 WorkBuddy 的 MCP 接入方式重写了服务端层与插件。

同时参考了以下同类开源项目（均遵循 MIT 协议）：

- [Figmote](https://github.com/Duoasa/Figmote)（© Duoasa）——同类「Agent 驱动 Figma」方案的启发。

MCP 服务端层与 Figma 插件为独立实现。

## 贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## License

[MIT](LICENSE)

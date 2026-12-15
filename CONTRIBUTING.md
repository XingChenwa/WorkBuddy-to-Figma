# 贡献指南

感谢你愿意为 WorkBuddy to Figma 贡献代码！这里说明如何参与维护。

## 快速开始

1. Fork 本仓库并克隆到本地。
2. 运行 `node install.mjs` 生成本机配对插件，用 Figma Desktop 导入生成的 `manifest.json` 进行开发调试。
3. 提交前运行 `node selftest.mjs` 与 `node --check` 确认无错误。

## 目录结构

```
.
├── install.mjs          一键安装（生成 token、配对插件、写 MCP 配置）
├── server.mjs           MCP stdio 服务端
├── selftest.mjs         端到端自检
├── lib/
│   ├── bridge.mjs       HTTP 长轮询桥
│   └── catalog.mjs      工具定义与 JSON Schema
├── companion/           Figma 插件模板（未配对）
│   ├── manifest.json
│   ├── code.js          主线程（Runtime + Builder DSL）
│   └── ui.html          状态面板
└── skills/figma-workbench/SKILL.md   design-to-code 工作流
```

## 如何贡献

### 报告 Bug

请附上：

- Figma 版本、Node 版本与操作系统
- 最小复现步骤
- 期望行为与实际行为
- 相关截图

### 提交代码

1. 从 `main` 分支拉最新代码，新建功能分支。
2. 保持代码风格一致（无分号、两空格缩进、`const` 优先）。
3. **新增工具时**，同步修改：
   - `lib/catalog.mjs` 的 `TOOLS` 数组（工具名称、描述、参数 schema）
   - `companion/code.js` 的 `execute()` 方法（新增 `case` 分支）
   - `README.md` 的工具清单表
4. **新增节点类型时**，同步修改：
   - `companion/code.js` 中 `_importJson` 的 `KNOWN` 集合
   - `companion/code.js` 中 `Builder` 的 `createNames` 映射
5. 提交信息用清晰的祈使句，例如 `feat: add star node support`。

### 提交前检查清单

- [ ] `node selftest.mjs` 全部通过
- [ ] `node --check server.mjs lib/*.mjs install.mjs companion/code.js` 通过
- [ ] 新功能有示例或注释
- [ ] 更新了 README 与 SKILL.md 说明

## 代码约定

- **无分号**（semicolon-free），与代码库保持一致。
- **两空格缩进**。
- 变量优先使用 `const`，需要重绑定才用 `let`。
- 用户可见的中文文案保持简洁、专业。

## 沟通

- 功能讨论、设计决策请在 Issue 中发起。
- 不确定实现方向时，先开 Issue 讨论再动手，避免返工。

#!/usr/bin/env node
// 一键安装：生成配对 token、把 MCP server 写入 ~/.workbuddy/mcp.json、
// 生成已配对的 Figma 插件到 ~/Documents/workbuddy-figma-plugin。

import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, readdirSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_OUT = join(homedir(), 'Documents', 'workbuddy-figma-plugin')
const MCP_FILE = join(homedir(), '.workbuddy', 'mcp.json')
const SERVER_PATH = join(__dirname, 'server.mjs')
const STATE_DIR = join(homedir(), '.workbuddy', 'workbuddy-figma')
const STATE_FILE = join(STATE_DIR, 'state.json')

const args = process.argv.slice(2)
const DRY_RUN = args.includes('--dry-run')
let port = 3055
const portIdx = args.indexOf('--port')
if (portIdx >= 0 && args[portIdx + 1]) port = parseInt(args[portIdx + 1], 10)

function log(msg) { console.log(msg) }

// 1. 生成 / 读取配对 token 与端口
let state = {}
try { state = JSON.parse(readFileSync(STATE_FILE, 'utf8')) } catch {}
const token = state.token || randomBytes(32).toString('hex')
const usedPort = state.port || port

// 2. 生成已配对插件
function injectPairing(code) {
  return code.replace(
    'const PAIRING = globalThis.WORKBUDDY_FIGMA_PAIRING || { token: \'\', port: 3055 }',
    `const PAIRING = { token: '${token}', port: ${usedPort} }`
  )
}

function copyDir(src, dest) {
  mkdirSync(dest, { recursive: true })
  for (const entry of readdirSync(src)) {
    const s = join(src, entry)
    const d = join(dest, entry)
    if (statSync(s).isDirectory()) copyDir(s, d)
    else copyFileSync(s, d)
  }
}

if (DRY_RUN) {
  log('[dry-run] token: ' + token.slice(0, 8) + '…')
  log('[dry-run] 插件将生成到: ' + PLUGIN_OUT)
  log('[dry-run] MCP 配置将写入: ' + MCP_FILE)
  log('[dry-run] server 路径: ' + SERVER_PATH)
  process.exit(0)
}

// 写状态
mkdirSync(STATE_DIR, { recursive: true })
writeFileSync(STATE_FILE, JSON.stringify({ token, port: usedPort }, null, 2))

// 生成插件
copyDir(join(__dirname, 'companion'), PLUGIN_OUT)
const codePath = join(PLUGIN_OUT, 'code.js')
const code = readFileSync(codePath, 'utf8')
writeFileSync(codePath, injectPairing(code), 'utf8')

log('✓ 配对 token 已生成（仅存本机）')
log('✓ 插件已生成: ' + codePath)
log('  manifest.json 路径: ' + join(PLUGIN_OUT, 'manifest.json'))

// 3. 写 MCP 配置
let mcp = {}
try { mcp = JSON.parse(readFileSync(MCP_FILE, 'utf8')) } catch { mcp = { mcpServers: {} } }
if (!mcp.mcpServers) mcp.mcpServers = {}

// 备份
if (existsSync(MCP_FILE)) {
  writeFileSync(MCP_FILE + '.bak', readFileSync(MCP_FILE, 'utf8'))
  log('✓ 已备份原 mcp.json → mcp.json.bak')
}

mcp.mcpServers['workbuddy-figma'] = {
  command: 'node',
  args: [SERVER_PATH],
}

writeFileSync(MCP_FILE, JSON.stringify(mcp, null, 2), 'utf8')
log('✓ MCP server 已写入: ' + MCP_FILE)

log('')
log('接下来：')
log('1. 重启 WorkBuddy（MCP 配置只在启动时读取）')
log('2. 打开连接器管理，找到 workbuddy-figma，点「信任」')
log('3. 在 Figma 中：Plugins → Development → Import plugin from manifest…')
log('   选择: ' + join(PLUGIN_OUT, 'manifest.json'))
log('4. 在目标文件运行插件，保持窗口打开')

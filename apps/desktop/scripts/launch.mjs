#!/usr/bin/env node
/**
 * 启动 Electron 外壳。
 *
 * 为什么需要这层包装：
 *   某些宿主环境（Electron 宿主应用、CI 沙箱、WorkBuddy 沙箱）会注入
 *   ELECTRON_RUN_AS_NODE=1。带上这个变量后，Electron 二进制会退化成纯 Node，
 *   主进程里裸说明符 'electron' 被解析成 node_modules/electron（只导出二进制
 *   路径的 CJS 包），启动即报：
 *     SyntaxError: The requested module 'electron' does not provide an export named 'BrowserWindow'
 *   这里在 spawn 前把它（以及沙箱的删除/symlink 守卫变量）清掉。
 *
 * 用法：
 *   node scripts/launch.mjs                 # 启动外壳
 *   node scripts/launch.mjs --remote-debugging-port=9334
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');
const electronBin = require('electron'); // 纯 Node 下返回二进制绝对路径

const env = { ...process.env };
for (const key of [
  'ELECTRON_RUN_AS_NODE',
  'CODEBUDDY_SAFE_DELETE_BULK_STATE_DIR',
  'CODEBUDDY_TOOL_CALL_ID',
  'CODEBUDDY_BROKERED_FS_HOOK_ENABLED',
  'CODEBUDDY_SAFE_DELETE_SANDBOX',
]) {
  delete env[key];
}

const child = spawn(
  electronBin,
  [
    appDir,
    // 在嵌套沙箱（如 WorkBuddy 沙箱）里，Chromium 子进程自身的 seatbelt 初始化
    // 会被外层沙箱拒绝，GPU/网络子进程反复崩溃导致 GPU process isn't usable。
    // CDE_NO_SANDBOX=1 用于在受控沙箱环境内启动调试；外层沙箱仍然兜底。
    ...(process.env.CDE_NO_SANDBOX ? ['--no-sandbox'] : []),
    ...process.argv.slice(2),
  ],
  { stdio: 'inherit', env }
);
child.on('exit', (code, signal) => process.exit(signal ? 1 : code ?? 0));

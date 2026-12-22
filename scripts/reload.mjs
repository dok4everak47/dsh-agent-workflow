#!/usr/bin/env node
/**
 * 让运行中的 DSH 重新加载本插件，**不重启进程**。
 *
 * 原理：DSH 的 HMR 监听 profile 的 `cordis.patch.yml`。改动它会触发一次
 * profile 重编译，而重编译会替换「已加载文件在磁盘上发生了变化」的插件——
 * 其中就包含 `link:` 安装的包（也就是本仓库）。所以改完源码后跑一次这个脚本即可。
 *
 * 为什么不直接开 HMR 的源码监听（`hmr.config.root`）：
 * 那会走**模块级替换**，对以 `.ts` 源码为入口、且在启动时打开存储域的插件来说，
 * 时序比 profile 重编译脆得多（旧实例的域还没关、新实例就来 open）。实测踩过一次，
 * 插件整个变成 failed、工具从注册表消失。profile 重编译这条路才稳。
 *
 * 用法：
 *   npm run reload                 # 作用于 $DSH_PROFILE
 *   node scripts/reload.mjs web    # 指定 profile
 */
import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MARKER = '# dev-reload'

const profile = process.argv[2] ?? process.env.DSH_PROFILE
if (!profile) {
  console.error('[reload] 没有 profile：设置 DSH_PROFILE 或把 profile 名作为参数传入')
  process.exit(1)
}

const patchPath = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'profiles', profile, 'cordis.patch.yml')
if (!existsSync(patchPath)) {
  console.error(`[reload] 找不到 ${patchPath}`)
  process.exit(1)
}

const original = readFileSync(patchPath, 'utf8')
// 先清掉上一次的标记，避免文件无限增长
const withoutMarker = original
  .split('\n')
  .filter((line) => !line.startsWith(MARKER))
  .join('\n')
  .replace(/\n{3,}/g, '\n\n')
  .trimEnd()

writeFileSync(patchPath, `${withoutMarker}\n\n${MARKER} ${new Date().toISOString()}\n`)

// 重编译只替换「文件在磁盘上发生了变化」的插件。只改数据、没有动源码时，
// 插件本身不会被替换，内存里的旧状态就还在。改一下入口的 mtime 保证触发替换。
const entry = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.ts')
if (existsSync(entry)) {
  const now = new Date()
  try {
    utimesSync(entry, now, now)
  } catch {
    // 只读文件系统等情况下不致命：profile 变更本身也可能触发替换
  }
}

console.log(`[reload] 已触发 profile "${profile}" 重编译并标记入口文件`)

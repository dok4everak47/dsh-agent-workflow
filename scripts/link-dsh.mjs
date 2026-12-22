#!/usr/bin/env node
/**
 * 把本机 DSH 安装里的运行时依赖软链进本项目的 node_modules。
 *
 * 为什么需要它：本插件是 DSH 的 bundle，运行时依赖（cordis、zod、storage 系列）
 * 全部由宿主提供，不应该在本地再装一份——装两份会让 `@deepseek-ai/cordis` 出现
 * 两个实例，Service 注册表就不是同一份了。
 *
 * 用法：
 *   node scripts/link-dsh.mjs           # 链接默认依赖集
 *   node scripts/link-dsh.mjs --dry     # 只打印将要做什么
 *
 * 依赖 DSH_INSTALL_DIR（dsh 会话里默认已导出），否则从 PATH 上的 `dsh` 反推。
 */
import { existsSync, lstatSync, readlinkSync, realpathSync, rmSync, symlinkSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NODE_MODULES = join(PROJECT_ROOT, 'node_modules')
const DRY = process.argv.includes('--dry')

/** 需要从 DSH 安装借用的包。'@scope/name' 形式会落到 node_modules 下的同名目录。 */
const PACKAGES = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-storage',
  '@deepseek-ai/dsh-storage-domain',
  '@deepseek-ai/dsh-storage-json',
  '@deepseek-ai/schemastery',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-tool-executor-native',
  '@deepseek-ai/dsh-jobs',
  '@deepseek-ai/dsh-jobs-local',
  '@deepseek-ai/dsh-tool-jobs',
  '@deepseek-ai/dsh-llm',
  '@types/js-yaml',
  '@types/node',
  'zod',
]

function fail(message) {
  console.error(`[link-dsh] ${message}`)
  process.exit(1)
}

/** 解析 DSH 安装根目录（即包含 apps/ 与 packages/ 的那一层）。 */
function resolveDshRoot() {
  const installDir = process.env.DSH_INSTALL_DIR
  let cliDir = installDir
  if (!cliDir) {
    try {
      cliDir = dirname(realpathSync(execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim()))
    } catch {
      fail('找不到 dsh：请设置 DSH_INSTALL_DIR，或确保 `dsh` 在 PATH 上。')
    }
  }
  // DSH_INSTALL_DIR 通常指向 <root>/apps/cli
  const candidates = [resolve(cliDir, '..', '..'), resolve(cliDir)]
  for (const root of candidates) {
    const manifest = join(root, 'package.json')
    const modules = join(root, 'node_modules', '@deepseek-ai')
    if (existsSync(manifest) && existsSync(modules)) {
      try {
        const name = JSON.parse(readFileSync(manifest, 'utf8')).name
        if (name === '@deepseek-ai/dsh-root' || name === '@deepseek-ai/dsh') return root
      } catch {
        /* 继续试下一个候选 */
      }
    }
  }
  fail(`在 ${candidates.join(' 或 ')} 下没找到 DSH 安装根目录。`)
}

const dshRoot = resolveDshRoot()
const dshModules = join(dshRoot, 'node_modules')

console.log(`[link-dsh] DSH root: ${dshRoot}`)

/** 断言一个待删除路径确实在 node_modules 之内，避免手滑删到项目源码。 */
function assertInsideNodeModules(target) {
  const rel = relative(NODE_MODULES, target)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    fail(`拒绝操作 node_modules 之外的路径：${target}`)
  }
}

mkdirSync(NODE_MODULES, { recursive: true })

let linked = 0
let skipped = 0

for (const pkg of PACKAGES) {
  const source = join(dshModules, pkg)
  const target = join(NODE_MODULES, pkg)

  if (!existsSync(source)) {
    fail(`DSH 安装里没有 ${pkg}（期望 ${source}）`)
  }

  assertInsideNodeModules(target)

  // 已经指向正确位置就跳过，保持幂等
  try {
    const stat = lstatSync(target)
    if (stat.isSymbolicLink() && realpathSync(target) === realpathSync(source)) {
      skipped += 1
      continue
    }
  } catch {
    /* 不存在，继续创建 */
  }

  if (DRY) {
    console.log(`[link-dsh] would link ${pkg} -> ${source}`)
    continue
  }

  rmSync(target, { recursive: true, force: true })
  mkdirSync(dirname(target), { recursive: true })
  symlinkSync(source, target, 'dir')
  linked += 1
  console.log(`[link-dsh] ${pkg} -> ${source}`)
}

console.log(`[link-dsh] done: ${linked} linked, ${skipped} already correct${DRY ? ' (dry run)' : ''}`)

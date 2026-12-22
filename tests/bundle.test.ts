/**
 * bundle 清单校验。
 *
 * 这段逻辑对应 `plugin_manager install_bundle` 在安装时的准入检查——只是把它搬到了
 * 本地测试里，不必真的把插件装进用户的 profile 就能发现问题：
 *   1. package.json 声明了 `dsh.bundle.patch`（否则会被当成普通依赖安装并告警）；
 *   2. patch 文件能解析成「补丁条目数组」；
 *   3. 补丁里插入的插件行指向本包自己，且 id 唯一；
 *   4. 入口与 patch 都在 `files` 里（否则打包发出去会缺文件）。
 *
 * 依据：$DSH/packages/boot/app-boot/src/profile.ts:54-71 与
 *      $DSH/vendor/include/src/patch.ts:47-109。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'

import yaml from 'js-yaml'

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

interface PackageManifest {
  name: string
  version: string
  type?: string
  main?: string
  exports?: Record<string, unknown>
  files?: string[]
  dsh?: { bundle?: { patch?: string | string[] } }
  peerDependencies?: Record<string, string>
}

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8'))
}

test('package.json 是一份合法的 DSH bundle 清单', async () => {
  const manifest = await readManifest()

  assert.equal(manifest.type, 'module', 'bundle 必须是 ESM')
  assert.ok(manifest.name.startsWith('@'), '应该带 scope，避免与内置包重名')
  assert.equal(manifest.main, 'src/index.ts', '本地 bundle 直接以 TS 源码为入口')

  const patch = manifest.dsh?.bundle?.patch
  assert.ok(patch, '缺少 dsh.bundle.patch：装进去只会被当作普通依赖并告警')
  assert.equal(patch, './cordis.patch.yml')

  // 入口与补丁文件必须随包发布，否则装到 profile 里会缺文件
  assert.ok(manifest.files?.includes('src'), 'files 必须包含 src')
  assert.ok(manifest.files?.includes('cordis.patch.yml'), 'files 必须包含 cordis.patch.yml')

  // cordis 必须是 peer：装两份会让 Service 注册表分裂
  assert.ok(manifest.peerDependencies?.['@deepseek-ai/cordis'], 'cordis 必须是 peerDependency')
  // 至少要有一个 @deepseek-ai/dsh-* peer，否则宿主版本门禁不起作用
  assert.ok(
    Object.keys(manifest.peerDependencies ?? {}).some((name) => name.startsWith('@deepseek-ai/dsh')),
    '缺少 @deepseek-ai/dsh-* peer，版本不兼容时不会被拦住',
  )
})

test('cordis.patch.yml 是合法的补丁层，且只插入本包自己的行', async () => {
  const manifest = await readManifest()
  const patchPath = manifest.dsh?.bundle?.patch
  assert.ok(typeof patchPath === 'string')

  const raw = await readFile(join(PACKAGE_ROOT, patchPath), 'utf8')
  const patches = yaml.load(raw)

  assert.ok(Array.isArray(patches), '补丁文件顶层必须是数组')
  assert.ok(patches.length > 0, '补丁层不该是空的')

  const ids = new Set<string>()
  let insertedRows = 0

  for (const entry of patches as Array<Record<string, unknown>>) {
    const insert = entry.insert
    if (insert === undefined) {
      // 非插入条目是要覆盖既有行，必须给出 id 断言目标
      assert.equal(typeof entry.id, 'string', '不带 insert 的补丁条目必须用 id 指定目标行')
      continue
    }
    assert.ok(Array.isArray(insert), 'insert 必须是行数组')
    for (const row of insert as Array<Record<string, unknown>>) {
      insertedRows += 1
      const id = row.id
      assert.equal(typeof id, 'string', '插入的行必须有 id')
      assert.ok(!ids.has(id as string), `重复的行 id：${String(id)}`)
      ids.add(id as string)
      assert.equal(row.name, manifest.name, `插入的行应指向本包，实际是 ${String(row.name)}`)
    }
  }

  assert.ok(insertedRows > 0, '补丁层至少要插入一行')
})

test('插件模块树能被宿主原生 Node 直接加载（不依赖 tsx）', () => {
  // 宿主跑的是普通 Node，不是 tsx。Node 的原生类型剥离只支持**可擦除**语法，
  // 用构造函数参数属性、enum、namespace 之类的语法会让插件在真实 profile 里
  // 加载失败——而本地用 tsx 跑测试完全发现不了。这条用例专门守这个边界。
  const entries = ['../src/index.ts', '../src/middleware.ts'].map((relative) =>
    fileURLToPath(new URL(relative, import.meta.url)),
  )

  for (const entry of entries) {
    const script = `import(${JSON.stringify(entry)}).then((m) => {
      if (typeof m.default !== 'function' && typeof m.apply !== 'function') process.exit(3)
    }).catch((error) => { console.error(error?.code || error?.message); process.exit(1) })`
    // 不传 --import tsx：模拟宿主的裸 Node 环境
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${entry} 无法被原生 Node 加载：${result.stderr}`)
  }
})

test('所有源码模块都能被解析（防止 publish 时漏文件）', async () => {
  // 直接 import 一棵模块树：任何一个相对导入写错，这里就会炸
  const [index, domain, engine, tools, middleware] = await Promise.all([
    import('../src/index.ts'),
    import('../src/domain.ts'),
    import('../src/engine.ts'),
    import('../src/tools.ts'),
    import('../src/middleware.ts'),
  ])

  assert.equal(index.name, 'agent-workflow')
  assert.equal(typeof index.apply, 'function')
  assert.equal(typeof index.AgentWorkflow, 'function')
  assert.equal(domain.DOMAIN_NAME, 'agent_workflow')
  assert.equal(typeof engine.WorkflowEngine, 'function')
  assert.equal(typeof tools.createWorkflowTools, 'function')
  assert.equal(middleware.name, 'agent-workflow-observer')
})

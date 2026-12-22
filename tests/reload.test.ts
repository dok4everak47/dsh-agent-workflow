/**
 * 热替换的回归测试。
 *
 * 背景：开发期用 HMR 改源码时，插件会被卸载后立刻重新挂载。如果新实例在旧实例
 * 关闭存储域**之前**就 `open()`，会撞上 `already-open`，整个插件挂载失败、工具
 * 从注册表消失——实测发生过一次，只能重启。
 *
 * 所以这里不要「等一下再挂」的理想情况，而是**删除后立刻挂载**，把竞争条件逼出来。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as storageJson from '@deepseek-ai/dsh-storage-json'
import * as storageDomain from '@deepseek-ai/dsh-storage-domain'

import { AgentWorkflow } from '../src/index.ts'
import type { AgentWorkflow as AgentWorkflowService } from '../src/index.ts'
import { waitFor } from './harness.ts'

const CONFIG = {
  stepTimeoutMs: 5_000,
  domainName: 'agent_workflow',
  reconcileOnStart: true,
  llmProvider: '',
  llmModel: '',
  heartbeatMs: 10_000,
  ownerTimeoutMs: 45_000,
  runRetentionDays: 30,
  maxStepOutputBytes: 65_536,
}

test('同一上下文里反复卸载/挂载都不会卡在 already-open', async () => {
  const root = await mkdtemp(join(tmpdir(), 'awf-reload-'))
  const ctx = new Context()
  ctx.plugin(Storage)
  ctx.plugin(storageJson, { root })
  ctx.plugin(storageDomain, { backend: 'json' })

  const mount = async () => {
    ctx.plugin(AgentWorkflow, CONFIG)
    const service = await waitFor(
      () => (ctx as { agentWorkflow?: AgentWorkflowService }).agentWorkflow,
      'ctx.agentWorkflow',
    )
    await service.ready
    return service
  }

  try {
    for (let round = 0; round < 3; round += 1) {
      const service = await mount()
      await service.registerExecutor('probe', async () => ({ round }))
      await service.define({
        name: 'reload-probe',
        description: `第 ${round} 轮`,
        steps: [{ id: 'only', kind: 'probe' }],
      })
      const view = await service.start('reload-probe')
      assert.equal(view.status, 'completed', `第 ${round} 轮应当跑通`)

      // 卸载后只等「服务从上下文消失」，**不等域关闭完成**——
      // 域关闭是异步的，残留下来的清理才是 `already-open` 的来源。
      ctx.registry.delete(AgentWorkflow)
      for (let spin = 0; spin < 500; spin += 1) {
        if ((ctx as { agentWorkflow?: unknown }).agentWorkflow === undefined) break
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('域被上一个实例占着时会等待，而不是直接挂载失败', async () => {
  // 直接构造「另一个实例仍持有同名域」的局面：手工打开，过一会儿才关闭。
  // 没有重试的话，这次挂载会立刻以 already-open 失败。
  const root = await mkdtemp(join(tmpdir(), 'awf-race-'))
  const ctx = new Context()
  ctx.plugin(Storage)
  ctx.plugin(storageJson, { root })
  ctx.plugin(storageDomain, { backend: 'json' })
  const facility = await waitFor(
    () => (ctx as { storageDomain?: { open(spec: unknown): Promise<{ close(): Promise<void> }> } }).storageDomain,
    'ctx.storageDomain',
  )

  const { agentWorkflowDomain } = await import('../src/domain.ts')
  const squatter = await facility.open(agentWorkflowDomain)

  try {
    ctx.plugin(AgentWorkflow, CONFIG)
    // 300ms 后才放手，逼新实例在 open() 上等待
    setTimeout(() => {
      void squatter.close()
    }, 300)

    const service = await waitFor(
      () => (ctx as { agentWorkflow?: AgentWorkflowService }).agentWorkflow,
      'ctx.agentWorkflow',
    )
    await service.ready
    assert.ok(service, '应当在域释放后成功挂载')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

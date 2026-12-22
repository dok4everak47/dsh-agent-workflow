/**
 * 真实装配测试：不是 mock，而是把 DSH 的存储栈（storage / storage-json /
 * storage-domain）真的挂起来，让 agent-workflow 落盘到临时目录。
 *
 * 为什么值得这么做：这个插件最容易出错的地方不是纯逻辑，而是「状态迁移 + 持久化」
 * 的交互（写链顺序、update 的原子性、域打开顺序）。用 mock 掉存储就测不到那些。
 *
 * 运行：npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'

import { WorkflowError } from '../src/engine.ts'
import { createHarness, listFiles } from './harness.ts'

test('顺序执行三步，状态与输出都落到磁盘', async () => {
  const { workflow, root } = await createHarness()
  try {
    const seen: string[] = []
    await workflow.registerExecutor('test', async ({ step }) => {
      seen.push(step.id)
      return { echoed: step.id }
    })

    await workflow.define({
      name: 'demo',
      description: '三步顺序',
      steps: [
        { id: 'a', kind: 'test', input: { v: 1 } },
        { id: 'b', kind: 'test', dependsOn: ['a'], input: { v: 2 } },
        { id: 'c', kind: 'test', dependsOn: ['b'], input: { v: 3 } },
      ],
    })

    const view = await workflow.start('demo')
    assert.equal(view.status, 'completed')
    assert.equal(view.progress, '3/3')
    assert.deepEqual(seen, ['a', 'b', 'c'], '步骤必须按拓扑序执行')

    // 磁盘上必须真的有一条 run 记录，且是 completed
    const files = await listFiles(root)
    const runFile = files.find((f) => f.includes(view.runId))
    assert.ok(runFile, `没有找到 run ${view.runId} 的落盘文件，实际有：${files.join(', ')}`)

    // storage-json 后端把每条记录包成 { version, record }，这里解包后断言
    const record = JSON.parse(await readFile(runFile!, 'utf8')).record
    assert.equal(record.status, 'completed')
    assert.equal(record.cursor, 3)
    assert.equal(record.steps.a.status, 'done')
    assert.deepEqual(record.steps.c.output, { echoed: 'c' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('无关步骤按定义顺序稳定执行（DAG 不是只有一条链）', async () => {
  const { workflow, root } = await createHarness()
  try {
    const seen: string[] = []
    await workflow.registerExecutor('test', async ({ step }) => {
      seen.push(step.id)
      return null
    })

    await workflow.define({
      name: 'diamond',
      description: '菱形依赖',
      steps: [
        { id: 'a', kind: 'test' },
        { id: 'b', kind: 'test', dependsOn: ['a'] },
        { id: 'c', kind: 'test', dependsOn: ['a'] },
        { id: 'd', kind: 'test', dependsOn: ['b', 'c'] },
      ],
    })

    const view = await workflow.start('diamond')
    assert.equal(view.status, 'completed')
    assert.equal(seen[0], 'a')
    assert.equal(seen[3], 'd')
    assert.deepEqual(new Set(seen.slice(1, 3)), new Set(['b', 'c']))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('步骤失败后按 maxAttempts 重试并最终成功', async () => {
  const { workflow, root } = await createHarness()
  try {
    let attempts = 0
    await workflow.registerExecutor('flaky', async () => {
      attempts += 1
      if (attempts < 3) throw new Error('transient failure')
      return { attempts }
    })

    await workflow.define({
      name: 'retry-ok',
      description: '重试后成功',
      steps: [
        {
          id: 'only',
          kind: 'flaky',
          retry: { maxAttempts: 3, backoffMs: 1, backoff: 'fixed' },
        },
      ],
    })

    const view = await workflow.start('retry-ok')
    assert.equal(view.status, 'completed')
    assert.equal(attempts, 3)

    const runFile = (await listFiles(root)).find((f) => f.includes(view.runId))
    const record = JSON.parse(await readFile(runFile!, 'utf8')).record
    assert.equal(record.steps.only.attempts, 3)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('重试耗尽后 run 进入 failed 并带上错误码', async () => {
  const { workflow, root } = await createHarness()
  try {
    await workflow.registerExecutor('always-fails', async () => {
      throw new Error('permanent failure')
    })

    await workflow.define({
      name: 'retry-exhausted',
      description: '必定失败',
      steps: [
        {
          id: 'only',
          kind: 'always-fails',
          retry: { maxAttempts: 2, backoffMs: 1, backoff: 'fixed' },
        },
      ],
    })

    const view = await workflow.start('retry-exhausted')
    assert.equal(view.status, 'failed')
    assert.equal(view.error?.code, 'E_STEP_FAILED')
    assert.match(view.error?.message ?? '', /permanent failure/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('human 步骤暂停在 awaiting_input，resume 后继续走完', async () => {
  const { workflow, root } = await createHarness()
  try {
    await workflow.registerExecutor('test', async ({ step }) => ({ echoed: step.id }))

    await workflow.define({
      name: 'with-approval',
      description: '中途等人确认',
      steps: [
        { id: 'prepare', kind: 'test' },
        { id: 'approve', kind: 'human', dependsOn: ['prepare'], input: { question: '同意继续吗？' } },
        { id: 'finish', kind: 'test', dependsOn: ['approve'] },
      ],
    })

    const paused = await workflow.start('with-approval')
    assert.equal(paused.status, 'awaiting_input')
    assert.equal(paused.question, '同意继续吗？')

    const resumed = await workflow.resume(paused.runId, { approved: true })
    assert.equal(resumed.status, 'completed')
    assert.equal(resumed.progress, '3/3')

    const runFile = (await listFiles(root)).find((f) => f.includes(paused.runId))
    const record = JSON.parse(await readFile(runFile!, 'utf8')).record
    assert.deepEqual(record.steps.approve.output, { approved: true })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('定义里有环时在写盘前被拒', async () => {
  const { workflow, root } = await createHarness()
  try {
    await assert.rejects(
      () =>
        workflow.define({
          name: 'cyclic',
          description: '有环',
          steps: [
            { id: 'a', kind: 'test', dependsOn: ['b'] },
            { id: 'b', kind: 'test', dependsOn: ['a'] },
          ],
        }),
      (error: unknown) => {
        assert.ok(error instanceof WorkflowError)
        assert.equal(error.code, 'E_DEF_INVALID')
        return true
      },
    )

    // 定义没有被写进去
    assert.equal(await workflow.getDefinition('cyclic'), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('未知步骤类型让 run 失败而不是静默跳过', async () => {
  const { workflow, root } = await createHarness()
  try {
    await workflow.define({
      name: 'no-executor',
      description: '缺少执行器',
      steps: [{ id: 'only', kind: 'never-registered' }],
    })

    const view = await workflow.start('no-executor')
    assert.equal(view.status, 'failed')
    assert.equal(view.error?.code, 'E_STEP_UNSUPPORTED')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

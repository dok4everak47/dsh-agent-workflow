/**
 * P1-①：`workflow_start` 默认后台推进。
 *
 * 之前是同步的：分钟级的流程会一直占着工具调用，模型只能干等。现在默认交给
 * `ctx.jobs` 在后台跑，立刻返回 runId；`wait: true` 保留旧的阻塞语义。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'

import type { Context } from '@deepseek-ai/cordis'

import { createHarness } from './harness.ts'
import type { AgentWorkflow as AgentWorkflowService } from '../src/index.ts'
import type { RunView } from '../src/engine.ts'

interface JobViewLike {
  id: string
  kind: string
  status: string
}

function jobsOf(ctx: Context): { list(): JobViewLike[]; kill(id: string, reason?: string): unknown } {
  return (ctx as unknown as { jobs: { list(): JobViewLike[]; kill(id: string, reason?: string): unknown } }).jobs
}

/** 轮询直到状态满足条件。 */
async function until(
  workflow: AgentWorkflowService,
  runId: string,
  predicate: (view: RunView) => boolean,
  timeoutMs = 5_000,
): Promise<RunView> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const view = await workflow.status(runId)
    if (predicate(view)) return view
    if (Date.now() > deadline) throw new Error(`timed out: last status ${view.status}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** 一个可以卡住 executor 的闸门。 */
function gate() {
  let open: () => void = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open: () => open() }
}

test('默认后台推进：start 立刻返回，运行在 job 里继续跑完', async () => {
  const { ctx, workflow, root } = await createHarness({ jobs: true })
  try {
    const g = gate()
    await workflow.registerExecutor('slow', async () => {
      await g.opened
      return { done: true }
    })
    await workflow.define({
      name: 'bg-run',
      description: '后台跑',
      steps: [{ id: 'slow', kind: 'slow' }],
    })

    const started = await workflow.start('bg-run')
    // 关键：executor 还卡着，start 已经回来了
    assert.notEqual(started.status, 'completed', 'start 不该等到完成')
    assert.match(started.status, /pending|running/)

    // job 注册表里应该有它
    const jobs = jobsOf(ctx).list().filter((job) => job.kind === 'workflow')
    assert.equal(jobs.length, 1, '应当有一个 workflow job')

    g.open()
    const finished = await until(workflow, started.runId, (view) => view.status === 'completed')
    assert.equal(finished.progress, '1/1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('kill 掉 job 会让运行变成 cancelled', async () => {
  const { ctx, workflow, root } = await createHarness({ jobs: true })
  try {
    const g = gate()
    await workflow.registerExecutor('slow', async () => {
      await g.opened
      return null
    })
    await workflow.define({
      name: 'bg-kill',
      description: '被 kill',
      steps: [{ id: 'slow', kind: 'slow' }],
    })

    const started = await workflow.start('bg-kill')
    const job = jobsOf(ctx).list().find((entry) => entry.kind === 'workflow')
    assert.ok(job, '应当找到 workflow job')

    jobsOf(ctx).kill(job!.id, 'test kill')
    const stopped = await until(workflow, started.runId, (view) => view.status === 'cancelled')
    assert.equal(stopped.error?.code, 'E_CANCELLED')

    g.open()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('wait: true 保持旧的阻塞语义', async () => {
  const { workflow, root } = await createHarness({ jobs: true })
  try {
    await workflow.registerExecutor('fast', async () => ({ ok: true }))
    await workflow.define({
      name: 'sync-run',
      description: '同步跑',
      steps: [{ id: 'fast', kind: 'fast' }],
    })

    const view = await workflow.start('sync-run', { wait: true })
    assert.equal(view.status, 'completed', 'wait:true 应当直接拿到终态')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('没有 ctx.jobs 时退回同步推进，而不是返回一个没人推的 run', async () => {
  const { workflow, root } = await createHarness() // 不挂 jobs
  try {
    await workflow.registerExecutor('fast', async () => null)
    await workflow.define({
      name: 'no-jobs',
      description: '没有 job 服务',
      steps: [{ id: 'fast', kind: 'fast' }],
    })

    const view = await workflow.start('no-jobs')
    assert.equal(view.status, 'completed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('暂停在人工步骤的运行，job 结局是 completed 而不是 failed', async () => {
  const { ctx, workflow, root } = await createHarness({ jobs: true })
  try {
    await workflow.define({
      name: 'bg-pause',
      description: '跑到人工关卡就停',
      steps: [{ id: 'ask', kind: 'human', input: { question: '继续吗？' } }],
    })

    const started = await workflow.start('bg-pause')
    const paused = await until(workflow, started.runId, (view) => view.status === 'awaiting_input')

    // job 的终态由 done 的 JobOutcome 决定；人工暂停不该被记成失败
    const job = jobsOf(ctx).list().find((entry) => entry.kind === 'workflow')
    assert.ok(job, '应当存在对应的 job')
    const deadline = Date.now() + 3_000
    let settled: JobViewLike | undefined
    for (;;) {
      settled = jobsOf(ctx).list().find((entry) => entry.id === job!.id)
      if (!settled || settled.status !== 'running') break
      if (Date.now() > deadline) throw new Error(`job 仍在 ${settled?.status}`)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(settled?.status, 'completed', '人工暂停不是失败')
    assert.equal(paused.status, 'awaiting_input')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

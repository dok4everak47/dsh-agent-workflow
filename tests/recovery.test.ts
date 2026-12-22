/**
 * P3：崩溃恢复、超时、取消。
 *
 * 恢复测试刻意**不真的杀进程**：直接构造磁盘上的「崩溃现场」（status=running、
 * 当前步 running），再起第二个 harness 从同一份存储读起。这比 kill -9 更确定、
 * 更快，也能精确控制断点位置——见 docs/design.md §16。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { rm } from 'node:fs/promises'

import { createHarness, readRunFile } from './harness.ts'

type CrashableRecord = {
  status: string
  cursor: number
  error?: unknown
  finishedAt?: unknown
  steps: Record<string, Record<string, unknown>>
}

test('重启后 reconcile 把在飞的 run 标成 interrupted，resume 从断点续跑且不重跑已完成步骤', async () => {
  // ── 阶段 1：先产生一条真实的 run 记录 ──────────────────────────
  const phase1 = await createHarness()
  const { root } = phase1
  try {
    await phase1.workflow.registerExecutor('record', async ({ step }) => {
      if (step.id === 'b') throw new Error('phase-1 故意失败')
      return { echoed: step.id }
    })

    await phase1.workflow.define({
      name: 'crashy',
      description: '用于模拟崩溃',
      steps: [
        { id: 'a', kind: 'record' },
        { id: 'b', kind: 'record', dependsOn: ['a'] },
        { id: 'c', kind: 'record', dependsOn: ['b'] },
      ],
    })

    const failed = await phase1.workflow.start('crashy')
    assert.equal(failed.status, 'failed')
    const runId = failed.runId

    // ── 把磁盘状态改写成「跑到 b 时进程消失」的现场 ──────────────
    const { path, envelope } = await readRunFile(root, runId)
    const record = envelope.record as unknown as CrashableRecord
    record.status = 'running'
    record.cursor = 1
    delete record.error
    delete record.finishedAt
    record.steps.b = { status: 'running', attempts: 1, startedAt: new Date().toISOString() }
    await writeFile(path, JSON.stringify(envelope, null, 2))

    // ── 阶段 2：进程重启 ──────────────────────────────────────────
    const phase2 = await createHarness({ root })

    // reconcile 在 ready 之前就跑完了
    const afterRestart = await phase2.workflow.status(runId)
    assert.equal(afterRestart.status, 'interrupted', '未完成的 run 必须被对账成 interrupted')
    assert.equal(afterRestart.error?.code, 'E_INTERRUPTED')

    const calls: string[] = []
    await phase2.workflow.registerExecutor('record', async ({ step }) => {
      calls.push(step.id)
      return { echoed: step.id }
    })

    const resumed = await phase2.workflow.resume(runId)
    assert.equal(resumed.status, 'completed')
    assert.equal(resumed.progress, '3/3')

    // 关键断言：已完成的 a 不会被重跑，只补 b 和 c
    assert.deepEqual(calls, ['b', 'c'], 'resume 不得重放已完成的步骤')

    // 被打断的那一步可能已产生副作用，必须把不确定性显式交回调用方
    assert.match(resumed.warning ?? '', /step "b"/)
    assert.match(resumed.warning ?? '', /duplicate side effects/)

    const { envelope: after } = await readRunFile(root, runId)
    const final = after.record as unknown as CrashableRecord
    assert.equal(final.status, 'completed')
    assert.equal(final.cursor, 3)
    assert.ok(!('error' in final) || final.error === undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('reconcile 不会碰人工暂停的 run', async () => {
  const phase1 = await createHarness()
  const { root } = phase1
  try {
    await phase1.workflow.registerExecutor('test', async () => null)
    await phase1.workflow.define({
      name: 'paused',
      description: '停在人工确认',
      steps: [
        { id: 'a', kind: 'test' },
        { id: 'approve', kind: 'human', dependsOn: ['a'], input: { question: '继续吗？' } },
      ],
    })

    const paused = await phase1.workflow.start('paused')
    assert.equal(paused.status, 'awaiting_input')

    // 另一个「进程」从同一份存储启动，不该把人的等待当成崩溃
    const phase2 = await createHarness({ root })
    const still = await phase2.workflow.status(paused.runId)
    assert.equal(still.status, 'awaiting_input')
    assert.equal(still.question, '继续吗？')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('步骤超时被识别为 E_STEP_TIMEOUT 并让 run 失败', async () => {
  const { workflow, root } = await createHarness()
  try {
    await workflow.registerExecutor('hang', () => new Promise<never>(() => {}))

    await workflow.define({
      name: 'slow',
      description: '永远不返回',
      steps: [
        {
          id: 'hang-step',
          kind: 'hang',
          timeoutMs: 100,
          retry: { maxAttempts: 1, backoffMs: 0, backoff: 'fixed' },
        },
      ],
    })

    const view = await workflow.start('slow')
    assert.equal(view.status, 'failed')
    assert.equal(view.error?.code, 'E_STEP_TIMEOUT')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('调用方取消时 run 进入 cancelled 而不是 failed', async () => {
  const { workflow, root } = await createHarness()
  try {
    const controller = new AbortController()
    await workflow.registerExecutor('cooperative', async ({ step }) => {
      if (step.id === 'a') controller.abort()
      return null
    })

    await workflow.define({
      name: 'cancelled-run',
      description: '中途取消',
      steps: [
        { id: 'a', kind: 'cooperative' },
        { id: 'b', kind: 'cooperative', dependsOn: ['a'] },
      ],
    })

    const view = await workflow.start('cancelled-run', { signal: controller.signal })
    assert.equal(view.status, 'cancelled')
    assert.equal(view.error?.code, 'E_CANCELLED')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('对已完成的 run 调 resume 会被状态机拒绝', async () => {
  const { workflow, root } = await createHarness()
  try {
    await workflow.registerExecutor('test', async () => null)
    await workflow.define({
      name: 'done-already',
      description: '已结束',
      steps: [{ id: 'only', kind: 'test' }],
    })

    const view = await workflow.start('done-already')
    assert.equal(view.status, 'completed')

    await assert.rejects(
      () => workflow.resume(view.runId),
      (error: unknown) => {
        assert.match(String((error as Error).message), /already completed/)
        return true
      },
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

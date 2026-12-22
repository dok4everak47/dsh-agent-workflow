/**
 * P1-①：单步输出上限。
 *
 * 没有上限时，一个 `bash` 步骤吐出几十 MB 就把 run 记录撑爆——而整条记录会被
 * 反复重写（每次状态迁移一次），代价是平方级的。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'

import { createHarness, readRunFile } from './harness.ts'

interface Persisted {
  steps: Record<string, { output?: unknown; truncated?: boolean; status: string }>
}

test('小输出原样保留，不带 truncated 标记', async () => {
  const { workflow, root } = await createHarness({ config: { maxStepOutputBytes: 1_024 } })
  try {
    await workflow.registerExecutor('small', async () => ({ ok: true }))
    await workflow.define({
      name: 'cap-small',
      description: '小输出',
      steps: [{ id: 'one', kind: 'small' }],
    })
    const view = await workflow.start('cap-small', { wait: true })
    assert.equal(view.status, 'completed')

    const { envelope } = await readRunFile(root, view.runId)
    const steps = (envelope.record as unknown as Persisted).steps
    assert.deepEqual(steps.one!.output, { ok: true })
    assert.equal(steps.one!.truncated, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('超限输出被截断成字符串并标记 truncated', async () => {
  const limit = 512
  const { workflow, root } = await createHarness({ config: { maxStepOutputBytes: limit } })
  try {
    const huge = 'x'.repeat(200_000)
    await workflow.registerExecutor('huge', async () => huge)
    await workflow.define({
      name: 'cap-huge',
      description: '大输出',
      steps: [{ id: 'one', kind: 'huge' }],
    })

    const view = await workflow.start('cap-huge', { wait: true })
    assert.equal(view.status, 'completed')

    const { envelope } = await readRunFile(root, view.runId)
    const step = (envelope.record as unknown as Persisted).steps.one!
    assert.equal(step.truncated, true)
    assert.equal(typeof step.output, 'string', '截断后不再是原始 JSON 值')
    assert.match(step.output as string, /truncated: \d+ bytes omitted/)
    // 截断内容本身不超过上限（标记是额外附带的）
    const head = (step.output as string).split('…[truncated:')[0]!
    assert.ok(Buffer.byteLength(head, 'utf8') <= limit, `截断后 ${Buffer.byteLength(head, 'utf8')} 字节，超过 ${limit}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('下游步骤通过插值拿到的是截断后的值', async () => {
  const limit = 256
  const { workflow, root } = await createHarness({ config: { maxStepOutputBytes: limit } })
  try {
    await workflow.registerExecutor('huge', async () => 'y'.repeat(50_000))
    let seen = ''
    await workflow.registerExecutor('reader', async ({ outputs }) => {
      seen = String(outputs.first)
      return { length: seen.length }
    })
    await workflow.define({
      name: 'cap-chain',
      description: '截断后仍能传下去',
      steps: [
        { id: 'first', kind: 'huge' },
        { id: 'second', kind: 'reader', dependsOn: ['first'] },
      ],
    })

    const view = await workflow.start('cap-chain', { wait: true })
    assert.equal(view.status, 'completed')
    assert.match(seen, /truncated: \d+ bytes omitted/)
    assert.ok(seen.length < 50_000, '下游不该拿到完整的大输出')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('maxStepOutputBytes 为 0 时关闭截断', async () => {
  const { workflow, root } = await createHarness({ config: { maxStepOutputBytes: 0 } })
  try {
    const big = 'z'.repeat(10_000)
    await workflow.registerExecutor('big', async () => big)
    await workflow.define({
      name: 'cap-off',
      description: '不截断',
      steps: [{ id: 'one', kind: 'big' }],
    })
    const view = await workflow.start('cap-off', { wait: true })
    assert.equal(view.status, 'completed')

    const { envelope } = await readRunFile(root, view.runId)
    const step = (envelope.record as unknown as Persisted).steps.one!
    assert.equal(step.output, big)
    assert.equal(step.truncated, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

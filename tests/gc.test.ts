/**
 * P0-②：终态运行的保留期清理。
 *
 * 不清理的代价是累积的：`open()` 会把域内全部记录读进内存，跑得越多启动越慢。
 * 这里直接构造磁盘状态验证四种情形——超期删、未超期留、非终态不删、关闭时不删。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createHarness } from './harness.ts'

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()

interface SeedOptions {
  runId: string
  status: 'completed' | 'failed' | 'cancelled' | 'running' | 'interrupted' | 'awaiting_input'
  ageDays: number
}

/** 直接往存储里写一条运行记录。 */
async function seedRun(root: string, options: SeedOptions): Promise<string> {
  const dir = join(root, 'agent_workflow', 'runs')
  await mkdir(dir, { recursive: true })
  const at = daysAgo(options.ageDays)
  const record = {
    runId: options.runId,
    name: 'seeded',
    defVersion: 1,
    status: options.status,
    params: {},
    // 非终态用 cursor 0 表示还没推进完；终态用 1
    order: ['a'],
    cursor: options.status === 'completed' || options.status === 'failed' || options.status === 'cancelled' ? 1 : 0,
    steps: {},
    seq: 4,
    createdAt: at,
    updatedAt: at,
    ...(options.status === 'completed' || options.status === 'failed' || options.status === 'cancelled'
      ? { finishedAt: at }
      : {}),
  }
  const file = join(dir, `${options.runId}.json`)
  await writeFile(file, JSON.stringify({ version: 2, record }, null, 2))
  return file
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

test('超期的终态运行被删除，未超期的保留', async () => {
  const root = await mkdtemp(join(tmpdir(), 'awf-gc-'))
  try {
    const old = await seedRun(root, { runId: 'run_gcold00001', status: 'completed', ageDays: 40 })
    const fresh = await seedRun(root, { runId: 'run_gcfresh001', status: 'completed', ageDays: 5 })

    const { workflow } = await createHarness({ root, config: { runRetentionDays: 30 } })

    assert.equal(await exists(old), false, '40 天前的终态运行应当被删掉')
    assert.equal(await exists(fresh), true, '5 天前的必须保留')
    assert.equal(workflow.lastCollectedCount, 1)

    const runs = await workflow.listRuns(10)
    assert.deepEqual(runs.map((r) => r.runId), ['run_gcfresh001'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('非终态运行再老也不删', async () => {
  const root = await mkdtemp(join(tmpdir(), 'awf-gc-'))
  try {
    const running = await seedRun(root, { runId: 'run_gcrunning1', status: 'running', ageDays: 400 })
    const interrupted = await seedRun(root, { runId: 'run_gcinterrup', status: 'interrupted', ageDays: 400 })
    const waiting = await seedRun(root, { runId: 'run_gcawaiting', status: 'awaiting_input', ageDays: 400 })

    await createHarness({ root, config: { runRetentionDays: 1 } })

    for (const file of [running, interrupted, waiting]) {
      assert.equal(await exists(file), true, `${file} 应当保留：非终态还有恢复的可能`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('failed 与 cancelled 也算终态，超期一样删', async () => {
  const root = await mkdtemp(join(tmpdir(), 'awf-gc-'))
  try {
    const failed = await seedRun(root, { runId: 'run_gcfailed01', status: 'failed', ageDays: 60 })
    const cancelled = await seedRun(root, { runId: 'run_gccancel01', status: 'cancelled', ageDays: 60 })

    await createHarness({ root, config: { runRetentionDays: 30 } })

    assert.equal(await exists(failed), false)
    assert.equal(await exists(cancelled), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runRetentionDays 为 0 时关闭清理', async () => {
  const root = await mkdtemp(join(tmpdir(), 'awf-gc-'))
  try {
    const old = await seedRun(root, { runId: 'run_gcdisabled', status: 'completed', ageDays: 1000 })

    const { workflow } = await createHarness({ root, config: { runRetentionDays: 0 } })

    assert.equal(await exists(old), true, '0 表示不清理')
    assert.equal(workflow.lastCollectedCount, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('定义不受 GC 影响', async () => {
  const root = await mkdtemp(join(tmpdir(), 'awf-gc-'))
  try {
    await seedRun(root, { runId: 'run_gcold00002', status: 'completed', ageDays: 90 })
    const { workflow } = await createHarness({ root, config: { runRetentionDays: 1 } })
    await workflow.define({
      name: 'survivor',
      description: '定义不该被清理',
      steps: [{ id: 'a', kind: 'human', input: { question: 'hi' } }],
    })
    const definition = await workflow.getDefinition('survivor')
    assert.ok(definition, '定义与运行是两张表，GC 只碰 runs')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

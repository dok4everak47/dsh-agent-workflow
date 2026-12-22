/**
 * P0-①：多进程共享同一存储时，`reconcile()` 不得误伤别人的运行。
 *
 * DSH 的 `ctx.jobs` 是进程内的内存表，看不到别的进程，所以归属信息只能存在运行记录里
 * （见 `src/domain.ts` 的 RunOwnerSchema）。这里直接构造磁盘状态来验证四种判定。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'

import { createHarness } from './harness.ts'

interface SeededRecord {
  runId: string
  status: string
  cursor?: number
  owner?: { pid: number; host: string; instance: string; heartbeatAt: string }
}

/** 直接往存储里写一条 run 记录，模拟「另一个进程留下的现场」。 */
async function seedRun(root: string, record: SeededRecord, envelopeVersion = 2): Promise<void> {
  const dir = join(root, 'agent_workflow', 'runs')
  await mkdir(dir, { recursive: true })
  const at = new Date().toISOString()
  const full = {
    name: 'seeded',
    defVersion: 1,
    params: {},
    order: ['a'],
    cursor: record.cursor ?? 0,
    steps: { a: { status: 'running', attempts: 1, startedAt: at } },
    seq: 2,
    createdAt: at,
    updatedAt: at,
    ...record,
  }
  await writeFile(join(dir, `${record.runId}.json`), JSON.stringify({ version: envelopeVersion, record: full }, null, 2))
}

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString()

test('持有者进程仍然存活且心跳新鲜时不打断', async () => {
  const root = await mkdtemp(join(tmpdir(), 'awf-owner-'))
  try {
    // 用父进程的 pid：一定存在，且不是本进程
    await seedRun(root, {
      runId: 'run_aliveowner1',
      status: 'running',
      owner: { pid: process.ppid, host: hostname(), instance: 'other-proc', heartbeatAt: new Date().toISOString() },
    })

    const { workflow } = await createHarness({ root })
    const view = await workflow.status('run_aliveowner1')
    assert.equal(view.status, 'running', '别的进程正在跑的 run 不该被标成 interrupted')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('心跳超时视为死亡，标成 interrupted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'awf-owner-'))
  try {
    await seedRun(root, {
      runId: 'run_staleheart',
      status: 'running',
      owner: { pid: process.ppid, host: hostname(), instance: 'other-proc', heartbeatAt: minutesAgo(10) },
    })

    const { workflow } = await createHarness({ root })
    const view = await workflow.status('run_staleheart')
    assert.equal(view.status, 'interrupted')
    assert.equal(view.error?.code, 'E_INTERRUPTED')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('同 pid 但不同实例（热替换后的旧实例）视为死亡', async () => {
  const root = await mkdtemp(join(tmpdir(), 'awf-owner-'))
  try {
    await seedRun(root, {
      runId: 'run_oldinstanc',
      status: 'running',
      // pid 和我们一样、心跳也新鲜，但 instance 不是当前实例
      owner: { pid: process.pid, host: hostname(), instance: 'stale-instance', heartbeatAt: new Date().toISOString() },
    })

    const { workflow } = await createHarness({ root })
    const view = await workflow.status('run_oldinstanc')
    assert.equal(view.status, 'interrupted', '热替换后旧实例的租约必须失效')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('没有 owner 的历史记录（存储域 v1）仍可读，并按中断处理', async () => {
  const root = await mkdtemp(join(tmpdir(), 'awf-owner-'))
  try {
    // v1 记录：没有 owner 字段，envelope 版本 1
    await seedRun(root, { runId: 'run_legacyv1ok', status: 'running' }, 1)

    const { workflow } = await createHarness({ root })
    const view = await workflow.status('run_legacyv1ok')
    assert.equal(view.status, 'interrupted', 'v1 记录要能读出来并按中断处理，而不是读不出来')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('start() 会把归属租约写进运行记录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'awf-owner-'))
  try {
    const { workflow } = await createHarness({ root })
    await workflow.registerExecutor('test', async () => null)
    await workflow.define({
      name: 'lease-check',
      description: '检查租约',
      steps: [
        { id: 'a', kind: 'human', input: { question: '停一下' } },
      ],
    })
    const view = await workflow.start('lease-check')

    const { readFile } = await import('node:fs/promises')
    const raw = JSON.parse(
      await readFile(join(root, 'agent_workflow', 'runs', `${view.runId}.json`), 'utf8'),
    ).record
    assert.equal(raw.owner?.pid, process.pid)
    assert.equal(raw.owner?.host, hostname())
    assert.ok(raw.owner?.instance, '应当写入实例标识')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

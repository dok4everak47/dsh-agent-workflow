/**
 * P2：模型工具面。
 *
 * 混合两种验证：
 * - 装配层：真的挂起 `ctx.tools`（systemPrompt + tools），确认 6 个工具确实注册进了注册表；
 * - 行为层：直接调用工具定义的 `execute()`，这样连 `defineTool` 的参数校验一起测到，
 *   不需要为了测试再挂一个 tool executor（那是宿主的事）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

import { createHarness } from './harness.ts'

const TOOL_NAMES = [
  'workflow_define',
  'workflow_start',
  'workflow_status',
  'workflow_resume',
  'workflow_cancel',
  'workflow_list',
] as const

/** 假的执行上下文：工具只用到 signal。 */
function fakeExec(): never {
  return { signal: new AbortController().signal, callId: 'test-call' } as never
}

/** 调一个已注册的工具。 */
async function callTool(
  get: (name: string) => ToolDefinition | undefined,
  name: string,
  args: unknown,
): Promise<unknown> {
  const tool = get(name)
  assert.ok(tool, `tool ${name} is not registered`)
  return tool.execute(args, fakeExec())
}

test('6 个工具全部注册进 ctx.tools', async () => {
  const { ctx, root } = await createHarness({ tools: true })
  try {
    const tools = (ctx as unknown as { tools: { get(name: string): ToolDefinition | undefined } }).tools
    for (const name of TOOL_NAMES) {
      const tool = tools.get(name)
      assert.ok(tool, `${name} 没有注册到工具注册表`)
      assert.ok(tool.description.length > 20, `${name} 的 description 太短，模型无法判断用途`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('工具描述必须与内置 workflow 工具区分开', async () => {
  const { ctx, root } = await createHarness({ tools: true })
  try {
    const tools = (ctx as unknown as { tools: { get(name: string): ToolDefinition | undefined } }).tools
    // 内置工具叫 workflow（无下划线），本插件一律带前缀，不会覆盖它
    assert.ok(!TOOL_NAMES.includes('workflow' as never))
    const define = tools.get('workflow_define')
    assert.match(define!.description, /可持久化|持久/)
    assert.match(define!.description, /内置的 `workflow` 工具/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('define → list 往返：定义落库并可被列出', async () => {
  const { ctx, root } = await createHarness({ tools: true })
  try {
    const get = (name: string) =>
      (ctx as unknown as { tools: { get(n: string): ToolDefinition | undefined } }).tools.get(name)

    const defined = (await callTool(get, 'workflow_define', {
      name: 'report',
      description: '生成周报',
      steps: [
        { id: 'collect', kind: 'tool', input: { tool: 'read', arguments: {} } },
        { id: 'publish', kind: 'human', dependsOn: ['collect'], input: { question: '发吗？' } },
      ],
    })) as { name: string; version: number; stepCount: number }

    assert.equal(defined.name, 'report')
    assert.equal(defined.version, 1)
    assert.equal(defined.stepCount, 2)

    const listed = (await callTool(get, 'workflow_list', {})) as {
      definitions: Array<{ name: string; version: number; stepCount: number; description: string }>
      runs: unknown[]
    }
    assert.equal(listed.definitions.length, 1)
    assert.equal(listed.definitions[0]!.name, 'report')
    assert.equal(listed.definitions[0]!.description, '生成周报')
    assert.deepEqual(listed.runs, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('define 的参数校验由 defineTool 兜住（缺 id 直接拒绝）', async () => {
  const { ctx, root } = await createHarness({ tools: true })
  try {
    const get = (name: string) =>
      (ctx as unknown as { tools: { get(n: string): ToolDefinition | undefined } }).tools.get(name)

    await assert.rejects(() =>
      callTool(get, 'workflow_define', {
        name: 'broken',
        description: '缺少步骤 id',
        steps: [{ kind: 'tool' }],
      }),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('start → status → resume 全流程走通（两步人工确认）', async () => {
  const { ctx, root } = await createHarness({ tools: true })
  try {
    const get = (name: string) =>
      (ctx as unknown as { tools: { get(n: string): ToolDefinition | undefined } }).tools.get(name)

    // 当前只有 human 步骤有内建执行器；tool / llm 的执行器尚未实现（见 docs/design.md §20）。
    // 所以这条端到端用例用两步人工确认来驱动完整状态机。
    await callTool(get, 'workflow_define', {
      name: 'approval-flow',
      description: '两段人工确认',
      steps: [
        { id: 'approve-first', kind: 'human', input: { question: '第一步可以吗？' } },
        { id: 'approve-second', kind: 'human', dependsOn: ['approve-first'], input: { question: '第二步呢？' } },
      ],
    })

    const started = (await callTool(get, 'workflow_start', { name: 'approval-flow' })) as {
      runId: string
      status: string
      progress: string
      question?: string
    }
    assert.equal(started.status, 'awaiting_input')
    assert.equal(started.question, '第一步可以吗？')
    assert.equal(started.progress, '0/2')

    const status = (await callTool(get, 'workflow_status', { runId: started.runId })) as {
      status: string
      question?: string
    }
    assert.equal(status.status, 'awaiting_input')
    assert.equal(status.question, '第一步可以吗？')

    const second = (await callTool(get, 'workflow_resume', {
      runId: started.runId,
      answer: { approved: true },
    })) as { status: string; progress: string; question?: string }
    assert.equal(second.status, 'awaiting_input')
    assert.equal(second.progress, '1/2')
    assert.equal(second.question, '第二步呢？')

    const resumed = (await callTool(get, 'workflow_resume', {
      runId: started.runId,
      answer: { approved: 'yes' },
    })) as { status: string; progress: string }
    assert.equal(resumed.status, 'completed')
    assert.equal(resumed.progress, '2/2')

    const listed = (await callTool(get, 'workflow_list', {})) as {
      runs: Array<{ runId: string; status: string }>
    }
    assert.equal(listed.runs.length, 1)
    assert.equal(listed.runs[0]!.status, 'completed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('status 对不存在的 runId 报错而不是返回空', async () => {
  const { ctx, root } = await createHarness({ tools: true })
  try {
    const get = (name: string) =>
      (ctx as unknown as { tools: { get(n: string): ToolDefinition | undefined } }).tools.get(name)
    await assert.rejects(() => callTool(get, 'workflow_status', { runId: 'run_missing01' }))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('agentWorkflow/step waterfall 能拦截并改写步骤输出', async () => {
  const { ctx, workflow, root } = await createHarness()
  try {
    const seen: string[] = []
    ctx.on('agentWorkflow/step', async (input, next) => {
      seen.push(`${input.stepId}#${input.attempt}`)
      const value = (await next()) as { original?: boolean }
      return { ...value, intercepted: true } as never
    })

    await workflow.registerExecutor('test', async () => ({ original: true }))
    await workflow.define({
      name: 'hooked',
      description: '带拦截器',
      steps: [{ id: 'only', kind: 'test' }],
    })

    const view = await workflow.start('hooked')
    assert.equal(view.status, 'completed')
    assert.deepEqual(seen, ['only#1'])

    const definitions = await workflow.listRuns(1)
    assert.equal(definitions[0]!.status, 'completed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

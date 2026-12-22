/**
 * P2b：`kind: 'tool'` 步骤的执行器。
 *
 * 这一层真的把 `ctx.tools` 和原生执行器挂了起来，所以走的是完整链路：
 * 工作流步骤 → ctx.tools.execute → 工具 → 结果投影回步骤 output。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'

import type { Context } from '@deepseek-ai/cordis'

import { createHarness } from './harness.ts'

/** 注册一个最简单的回显工具，返回满足自身 output.schema 的字符串。 */
function registerEchoTool(ctx: Context) {
  ;(ctx as unknown as { tools: { register(def: unknown): () => void } }).tools.register({
    name: 'echo_tool',
    description: 'echo back the given text',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
    },
    execute: async (args: { text: string }) => `echo:${args.text}`,
  })
}

test('tool 步骤调用工具，并把结果的 value 作为该步输出', async () => {
  const { ctx, workflow, root } = await createHarness({ tools: true, executor: true })
  try {
    registerEchoTool(ctx)

    let seenByNext: unknown
    await workflow.registerExecutor('inspect', async ({ outputs }) => {
      seenByNext = outputs.call
      return { downstream: 'ok' }
    })

    await workflow.define({
      name: 'tool-chain',
      description: '调用一个工具，再让下一步消费它的输出',
      steps: [
        { id: 'call', kind: 'tool', input: { tool: 'echo_tool', arguments: { text: 'hi' } } },
        { id: 'consume', kind: 'inspect', dependsOn: ['call'] },
      ],
    })

    const view = await workflow.start('tool-chain')
    assert.equal(view.status, 'completed')
    // 工具返回的是字符串 value，下游步骤必须原样接到
    assert.equal(seenByNext, 'echo:hi')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('工具抛错时 run 以 E_STEP_TOOL_FAILED 失败', async () => {
  const { ctx, workflow, root } = await createHarness({ tools: true, executor: true })
  try {
    ;(ctx as unknown as { tools: { register(def: unknown): () => void } }).tools.register({
      name: 'boom_tool',
      description: 'always throws',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'x' }] },
      execute: async () => {
        throw new Error('tool exploded')
      },
    })

    await workflow.define({
      name: 'failing-tool',
      description: '工具必然失败',
      steps: [{ id: 'call', kind: 'tool', input: { tool: 'boom_tool', arguments: {} } }],
    })

    const view = await workflow.start('failing-tool')
    assert.equal(view.status, 'failed')
    assert.equal(view.error?.code, 'E_STEP_TOOL_FAILED')
    assert.match(view.error?.message ?? '', /tool exploded/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('tool 步骤缺少 input.tool 时给出明确错误', async () => {
  const { workflow, root } = await createHarness()
  try {
    await workflow.define({
      name: 'bad-tool-step',
      description: '没有指明要调哪个工具',
      steps: [{ id: 'call', kind: 'tool', input: { arguments: {} } }],
    })

    const view = await workflow.start('bad-tool-step')
    assert.equal(view.status, 'failed')
    assert.equal(view.error?.code, 'E_DEF_INVALID')
    assert.match(view.error?.message ?? '', /input\.tool/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('上下文里没有 tools 服务时，tool 步骤报依赖缺失而不是静默跳过', async () => {
  const { workflow, root } = await createHarness()
  try {
    await workflow.define({
      name: 'no-tools',
      description: '没有挂 tools',
      steps: [{ id: 'call', kind: 'tool', input: { tool: 'anything', arguments: {} } }],
    })

    const view = await workflow.start('no-tools')
    assert.equal(view.status, 'failed')
    assert.equal(view.error?.code, 'E_DEPENDENCY_MISSING')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('tool 步骤优先使用调用方 Agent 作用域里的 tools 服务', async () => {
  // 真实宿主里 `bash` / `read` 注册在 Agent 的作用域上，根上下文的 tools 注册表
  // 看不到它们。这个用例用替身直接验证「优先走 agent.scope.ctx.tools」这条分支。
  const { workflow, root } = await createHarness()
  try {
    const received: unknown[] = []
    const agentScopedTools = {
      execute: async (input: { calls: readonly { name: string }[] }) => {
        received.push(input.calls[0]?.name)
        return {
          results: [{ result: { isError: false, content: [], value: { fromAgentScope: true } } }],
        }
      },
    }

    await workflow.define({
      name: 'agent-scoped',
      description: '从 Agent 作用域取工具',
      steps: [{ id: 'call', kind: 'tool', input: { tool: 'bash', arguments: { command: 'true' } } }],
    })

    const view = await workflow.start('agent-scoped', {
      agent: { scope: { ctx: { tools: agentScopedTools } } },
    })

    assert.equal(view.status, 'completed')
    assert.deepEqual(received, ['bash'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

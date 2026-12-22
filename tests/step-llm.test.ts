/**
 * P2c：`kind: 'llm'` 步骤的执行器。
 *
 * `ctx.llm` 背后是真实的 provider 适配器，测试里没必要联网。这里注册一个
 * **真的 Service**（名字就叫 `llm`）作为替身——走的是与生产完全相同的查找路径
 * `ctx.get('llm')`，只是 stream 返回预置的 chunk 序列。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'

import { Service, type Context } from '@deepseek-ai/cordis'

import { createHarness, readRunFile } from './harness.ts'

interface CapturedRequest {
  provider: string
  model: string
  system?: string
  temperature?: number
  messages: unknown
}

/** 注册一个假的 llm 服务，记录收到的请求。 */
function installFakeLlm(
  ctx: Context,
  chunks: readonly Record<string, unknown>[] = [
    { type: 'text-delta', index: 0, text: 'hello ' },
    { type: 'reasoning-delta', index: 0, text: '不该出现在输出里' },
    { type: 'text-delta', index: 0, text: 'world' },
    { type: 'finish', reason: 'stop' },
  ],
): CapturedRequest[] {
  const captured: CapturedRequest[] = []

  class FakeLlm extends Service {
    constructor(context: Context) {
      super(context, 'llm')
    }

    // eslint-disable-next-line require-yield
    async *stream(options: CapturedRequest) {
      captured.push(options)
      for (const chunk of chunks) yield chunk
    }
  }

  ctx.plugin(FakeLlm)
  return captured
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 50))

test('llm 步骤拼接 text-delta 作为输出，忽略 reasoning', async () => {
  const { ctx, workflow, root } = await createHarness({
    config: { llmProvider: 'pi', llmModel: 'deepseek-chat' },
  })
  try {
    const captured = installFakeLlm(ctx)
    await flush()

    await workflow.define({
      name: 'summarize',
      description: '总结一段文本',
      steps: [{ id: 'ask', kind: 'llm', input: { prompt: '总结一下' } }],
    })

    const view = await workflow.start('summarize')
    assert.equal(view.status, 'completed')

    assert.equal(captured.length, 1)
    assert.equal(captured[0]!.provider, 'pi')
    assert.equal(captured[0]!.model, 'deepseek-chat')

    // 落盘记录里该步的 output 必须是两个 text-delta 的拼接，且不含 reasoning 文本
    const { envelope } = await readRunFile(root, view.runId)
    const record = envelope.record as unknown as { steps: Record<string, { output?: unknown }> }
    assert.equal(record.steps.ask!.output, 'hello world')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('步骤 input 覆盖插件配置的 provider / model', async () => {
  const { ctx, workflow, root } = await createHarness({
    config: { llmProvider: 'default-provider', llmModel: 'default-model' },
  })
  try {
    const captured = installFakeLlm(ctx)
    await flush()

    await workflow.define({
      name: 'override-route',
      description: '使用步骤级模型',
      steps: [
        {
          id: 'ask',
          kind: 'llm',
          input: { prompt: 'hi', provider: 'other', model: 'other-model', temperature: 0.2 },
        },
      ],
    })

    const view = await workflow.start('override-route')
    assert.equal(view.status, 'completed')
    assert.equal(captured[0]!.provider, 'other')
    assert.equal(captured[0]!.model, 'other-model')
    assert.equal(captured[0]!.temperature, 0.2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('没有模型路由时给出明确错误，而不是猜一个默认模型', async () => {
  const { ctx, workflow, root } = await createHarness()
  try {
    installFakeLlm(ctx)
    await flush()

    await workflow.define({
      name: 'no-route',
      description: '未配置模型',
      steps: [{ id: 'ask', kind: 'llm', input: { prompt: 'hi' } }],
    })

    const view = await workflow.start('no-route')
    assert.equal(view.status, 'failed')
    assert.equal(view.error?.code, 'E_DEF_INVALID')
    assert.match(view.error?.message ?? '', /llmProvider|input\.provider/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('llm 步骤缺少 prompt 时报定义错误', async () => {
  const { ctx, workflow, root } = await createHarness({
    config: { llmProvider: 'pi', llmModel: 'm' },
  })
  try {
    installFakeLlm(ctx)
    await flush()

    await workflow.define({
      name: 'no-prompt',
      description: '没有 prompt',
      steps: [{ id: 'ask', kind: 'llm', input: {} }],
    })

    const view = await workflow.start('no-prompt')
    assert.equal(view.status, 'failed')
    assert.equal(view.error?.code, 'E_DEF_INVALID')
    assert.match(view.error?.message ?? '', /input\.prompt/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('上下文里没有 llm 服务时报告依赖缺失', async () => {
  const { workflow, root } = await createHarness({
    config: { llmProvider: 'pi', llmModel: 'm' },
  })
  try {
    await workflow.define({
      name: 'no-llm',
      description: '没挂 llm',
      steps: [{ id: 'ask', kind: 'llm', input: { prompt: 'hi' } }],
    })

    const view = await workflow.start('no-llm')
    assert.equal(view.status, 'failed')
    assert.equal(view.error?.code, 'E_DEPENDENCY_MISSING')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('input.messages 支持多轮：角色、内容与助手来源都被还原', async () => {
  const { ctx, workflow, root } = await createHarness({
    config: { llmProvider: 'pi', llmModel: 'deepseek-chat' },
  })
  try {
    const captured = installFakeLlm(ctx)
    await flush()

    await workflow.define({
      name: 'multi-turn',
      description: '多轮对话',
      steps: [
        {
          id: 'ask',
          kind: 'llm',
          input: {
            messages: [
              { role: 'user', content: '什么是工作流？' },
              { role: 'assistant', content: '一种把多步操作固定下来的编排。' },
              { role: 'user', content: '那它和脚本有什么区别？' },
            ],
          },
        },
      ],
    })

    const view = await workflow.start('multi-turn', { wait: true })
    assert.equal(view.status, 'completed')

    const messages = captured[0]!.messages as Array<{ role: string; content: unknown; source?: { provider?: string } }>
    assert.equal(messages.length, 3)
    assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user'])
    assert.deepEqual(messages[0]!.content, [{ type: 'text', text: '什么是工作流？' }])
    assert.equal(messages[1]!.source?.provider, 'pi', '助手轮必须带来源')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('prompt 与 messages 同时给会报错', async () => {
  const { ctx, workflow, root } = await createHarness({
    config: { llmProvider: 'pi', llmModel: 'm' },
  })
  try {
    installFakeLlm(ctx)
    await flush()
    await workflow.define({
      name: 'both-inputs',
      description: '两个都给',
      steps: [
        { id: 'ask', kind: 'llm', input: { prompt: 'hi', messages: [{ role: 'user', content: 'hi' }] } },
      ],
    })
    const view = await workflow.start('both-inputs', { wait: true })
    assert.equal(view.status, 'failed')
    assert.equal(view.error?.code, 'E_DEF_INVALID')
    assert.match(view.error?.message ?? '', /both input\.prompt and input\.messages/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('messages 里出现非法角色会被拒绝', async () => {
  const { ctx, workflow, root } = await createHarness({
    config: { llmProvider: 'pi', llmModel: 'm' },
  })
  try {
    installFakeLlm(ctx)
    await flush()
    await workflow.define({
      name: 'bad-role',
      description: '非法角色',
      steps: [
        { id: 'ask', kind: 'llm', input: { messages: [{ role: 'tool', content: 'x' }] } },
      ],
    })
    const view = await workflow.start('bad-role', { wait: true })
    assert.equal(view.status, 'failed')
    assert.equal(view.error?.code, 'E_DEF_INVALID')
    assert.match(view.error?.message ?? '', /role must be "user" or "assistant"/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

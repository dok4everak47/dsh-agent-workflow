/**
 * 步骤输入插值（`{{params.x}}` / `{{steps.id.output...}}`）。
 *
 * 这层看着小，但它决定了「步骤之间能不能传数据」。没有它，`llm` 步骤只能靠
 * 模型从描述里猜上游结果——实测就出现过「模型一本正经地说我没执行过这条命令」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveInput } from '../src/template.ts'
import { WorkflowError, type JsonValue } from '../src/json.ts'

const scope = {
  params: { repo: 'dsh-agent-workflow', count: 3, flag: true } as Record<string, JsonValue>,
  outputs: {
    build: { exitCode: 0, stdout: { text: 'ok\n' } },
    list: ['a', 'b'],
  } as Record<string, JsonValue>,
}

function resolve(input: unknown): JsonValue {
  return resolveInput(input as JsonValue, scope)
}

test('替换 params', () => {
  assert.equal(resolve('{{params.repo}}'), 'dsh-agent-workflow')
  assert.equal(resolve('仓库是 {{params.repo}}'), '仓库是 dsh-agent-workflow')
})

test('取上游步骤的整段输出与嵌套路径', () => {
  assert.deepEqual(resolve('{{steps.build.output}}'), { exitCode: 0, stdout: { text: 'ok\n' } })
  assert.equal(resolve('{{steps.build.output.stdout.text}}'), 'ok\n')
  assert.equal(resolve('{{steps.list.output.1}}'), 'b')
})

test('整体占位符保留 JSON 类型，嵌入时转字符串', () => {
  // 整体占位符 → 原样保留 number / object
  assert.equal(resolve('{{params.count}}'), 3)
  assert.deepEqual(resolve({ code: '{{steps.build.output.exitCode}}' }), { code: 0 })

  // 嵌入到更长字符串 → stringify
  assert.equal(resolve('count={{params.count}}'), 'count=3')
  assert.equal(resolve('out={{steps.build.output}}'), 'out={"exitCode":0,"stdout":{"text":"ok\\n"}}')
})

test('递归处理数组与对象', () => {
  assert.deepEqual(
    resolve({ a: ['{{params.repo}}', { b: '{{steps.build.output.exitCode}}' }], c: '{{params.flag}}' }),
    { a: ['dsh-agent-workflow', { b: 0 }], c: true },
  )
})

test('引用不存在时抛 E_DEF_INVALID，而不是静默变成空串', () => {
  for (const bad of ['{{params.missing}}', '{{steps.nope.output}}', '{{steps.build.output.nope}}', '{{whatever}}']) {
    assert.throws(
      () => resolve(bad),
      (error: unknown) => {
        assert.ok(error instanceof WorkflowError)
        assert.equal(error.code, 'E_DEF_INVALID')
        return true
      },
      `${bad} 应该被拒绝`,
    )
  }
})

test('不含占位符的输入原样返回', () => {
  const input = { tool: 'bash', arguments: { command: 'echo hi' } }
  assert.deepEqual(resolve(input), input)
})

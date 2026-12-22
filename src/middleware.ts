/**
 * 观测插件示例：演示 `agentWorkflow/step` waterfall 的用法。
 *
 * waterfall 的语义（已实测）：监听器按注册顺序包成洋葱，最外层拿到 (input, next)，
 * `next()` 落到引擎真正的执行器，返回值逐层向上传递。没有监听器时直接走 terminal。
 *
 * 这个文件不是必需的——它只是把「如何在每步前后加日志/指标」的样板留在仓库里。
 */
import type { Context } from '@deepseek-ai/cordis'

export const name = 'agent-workflow-observer'

/** 等 workflow 服务就绪再启动；Cordis 负责排序，与加载顺序无关。 */
export const inject = ['agentWorkflow'] as const

export function apply(ctx: Context) {
  // 步骤级拦截：典型用途是打点、计时、限流。返回值会替换该步的输出，
  // 所以这里必须原样返回 next() 的结果，除非确实要改写。
  ctx.on('agentWorkflow/step', async (input, next) => {
    const startedAt = Date.now()
    console.log(`[observer] ▶ ${input.stepId} (${input.kind}, attempt ${input.attempt})`)
    const value = await next()
    console.log(`[observer] ◀ ${input.stepId} ${Date.now() - startedAt}ms`)
    return value
  })

  // 运行级通知：不可拦截，用于审计/告警。
  // ctx.on 注册的监听器是 fiber 的 effect：插件卸载或热替换时自动移除。
  ctx.on('agentWorkflow/run-end', ({ runId, name, status }) => {
    console.log(`[observer] run ${runId} (${name}) -> ${status}`)
  })
}

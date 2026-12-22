/**
 * 工作流执行引擎：状态机 + 顺序推进。
 *
 * 这个文件刻意不依赖 Cordis：它只面对两张 KvTable 和一个 executor 注册表。
 * 好处是可以在测试里脱离 Context 单独驱动，也让「状态迁移」和「服务装配」两件事
 * 各自可读。
 *
 * 三条不变量（改动本文件前请先读 docs/design.md §5.3 与 §6）：
 * 1. 一次 run 的全部状态变更都走 `runs.update()`，绝不 get-改-put。
 * 2. 迁移合法性检查在 update 的 fn 内部完成（避免读-改-写竞态）。
 * 3. 执行副作用之前，必须先把「我要执行这一步」落盘。
 */
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { resolveInput } from './template.ts'
import { WorkflowError, type JsonValue } from './json.ts'

export { WorkflowError }
export type { JsonValue }
import type {
  DefinitionRecord,
  DefinitionVersion,
  Retry,
  RunOwner,
  RunRecord,
  RunStatus,
  StepSpec,
  StepState,
} from './domain.ts'


export const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'] as const satisfies readonly RunStatus[]

export function isTerminal(status: RunStatus): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status)
}

/** 一次步骤执行的上下文，交给 executor。 */
export interface StepExecution {
  readonly runId: string
  readonly step: StepSpec
  /** 本次是第几次尝试，从 1 开始。 */
  readonly attempt: number
  readonly params: Record<string, JsonValue>
  /** 已完成步骤的输出，按 step id 索引。 */
  readonly outputs: Readonly<Record<string, JsonValue>>
  /** 合并了外层取消与单步超时的信号。executor 必须监听它。 */
  readonly signal: AbortSignal
  /**
   * 发起本次运行的 Agent（不透明引用）。
   *
   * DSH 的工具按作用域注册：`bash` / `read` 这类能力挂在 Agent 或 preset 的
   * 作用域上，根作用域看不到。所以 `tool` 步骤必须带着调用方 agent 去分发，
   * 否则会报 `unknown tool`。进程重启后没有 agent，这类步骤会失败——这是
   * 作用域模型的固有边界，不是 bug。
   */
  readonly agent?: unknown
  /**
   * 幂等键：步骤未显式声明时按 `runId:stepId` 派生。
   * 重放（崩溃恢复后重跑同一步）会拿到相同的键，下游可据此去重。
   */
  readonly idempotencyKey: string
}

export type StepExecutor = (exec: StepExecution) => Promise<JsonValue>

export interface EngineOptions {
  readonly defs: KvTable<string, DefinitionRecord>
  readonly runs: KvTable<string, RunRecord>
  readonly executors: Map<string, StepExecutor>
  /** 单步默认超时，可被 StepSpec.timeoutMs 覆盖。 */
  readonly stepTimeoutMs: number
  /** 单步输出上限（UTF-8 字节）。超出则截断成字符串并标记 `truncated`。`0` 关闭。 */
  readonly maxStepOutputBytes?: number
  /** 注入时钟，便于测试断言，也避免直接依赖全局 Date。 */
  readonly now?: () => Date
  /**
   * 判断某个归属租约是否仍然有效。
   *
   * 引擎本身不知道 pid/host，所以由服务层注入。默认恒 false：不知道就当死，
   * 宁可把 run 标成 interrupted（可恢复）也不要让它永远挂着 running。
   */
  readonly isOwnerAlive?: (owner: RunOwner) => boolean
  /**
   * 步骤执行的可拦截包装。服务层把它接到 `ctx.waterfall('agentWorkflow/step', ...)`，
   * 于是其他插件能在每步前后加日志、指标、超时策略，而不需要改动引擎。
   */
  readonly wrapStep?: (
    input: { runId: string; stepId: string; kind: string; attempt: number },
    next: () => Promise<JsonValue>,
  ) => Promise<JsonValue>
}

/** 结果视图：模型与测试都只看这个，不直接摸 RunRecord。 */
export interface RunView {
  readonly runId: string
  readonly name: string
  readonly status: RunStatus
  readonly progress: string
  readonly currentStep?: string
  readonly error?: { code: string; message: string }
  readonly question?: string
  /** 恢复中断运行时的不确定性说明，调用方据此决定是否接受重放。 */
  readonly warning?: string
}

export class WorkflowEngine {
  private readonly defs: EngineOptions['defs']
  private readonly runs: EngineOptions['runs']
  private readonly executors: EngineOptions['executors']
  private readonly stepTimeoutMs: number
  private readonly maxStepOutputBytes: number
  private readonly now: () => Date
  private readonly wrapStep: EngineOptions['wrapStep']
  private readonly isOwnerAlive: (owner: RunOwner) => boolean

  constructor(options: EngineOptions) {
    this.defs = options.defs
    this.runs = options.runs
    this.executors = options.executors
    this.stepTimeoutMs = options.stepTimeoutMs
    this.maxStepOutputBytes = options.maxStepOutputBytes ?? 65_536
    this.now = options.now ?? (() => new Date())
    this.wrapStep = options.wrapStep
    this.isOwnerAlive = options.isOwnerAlive ?? (() => false)
  }

  private timestamp(): string {
    return this.now().toISOString()
  }

  /**
   * 注册/替换一种步骤类型的执行器。返回注销函数。
   * 内建 `tool` / `llm` / `human` 在服务层注册；测试与扩展方注册自己的。
   */
  registerExecutor(kind: string, executor: StepExecutor): () => void {
    this.executors.set(kind, executor)
    return () => {
      if (this.executors.get(kind) === executor) this.executors.delete(kind)
    }
  }

  /** 校验定义并计算拓扑序；有环或缺依赖时抛 `E_DEF_INVALID`。 */
  static topoOrder(steps: readonly StepSpec[]): string[] {
    const byId = new Map<string, StepSpec>()
    for (const step of steps) {
      if (byId.has(step.id)) {
        throw new WorkflowError('E_DEF_INVALID', `duplicate step id: ${step.id}`)
      }
      byId.set(step.id, step)
    }
    for (const step of steps) {
      for (const dep of step.dependsOn ?? []) {
        if (!byId.has(dep)) {
          throw new WorkflowError('E_DEF_INVALID', `step ${step.id} depends on unknown step ${dep}`)
        }
      }
    }

    // 稳定拓扑排序：同层按定义中的书写顺序，保证行为可复现
    const indegree = new Map<string, number>()
    const dependents = new Map<string, string[]>()
    for (const step of steps) {
      indegree.set(step.id, (step.dependsOn ?? []).length)
      for (const dep of step.dependsOn ?? []) {
        const list = dependents.get(dep) ?? []
        list.push(step.id)
        dependents.set(dep, list)
      }
    }

    const order: string[] = []
    const ready = steps.filter((s) => (indegree.get(s.id) ?? 0) === 0).map((s) => s.id)
    while (ready.length > 0) {
      const id = ready.shift() as string
      order.push(id)
      for (const next of dependents.get(id) ?? []) {
        const left = (indegree.get(next) ?? 0) - 1
        indegree.set(next, left)
        if (left === 0) ready.push(next)
      }
    }

    if (order.length !== steps.length) {
      const stuck = steps.filter((s) => !order.includes(s.id)).map((s) => s.id)
      throw new WorkflowError('E_DEF_INVALID', `dependency cycle among steps: ${stuck.join(', ')}`)
    }
    return order
  }

  /** 创建一条 run 记录并落盘；此时状态是 `pending`，推进由 advance() 负责。 */
  async createRun(
    definition: DefinitionVersion,
    params: Record<string, JsonValue>,
    options: { ownerSessionId?: string; owner?: RunOwner } = {},
  ): Promise<RunRecord> {
    const order = WorkflowEngine.topoOrder(definition.steps)
    const steps: Record<string, StepState> = {}
    for (const step of definition.steps) {
      steps[step.id] = { status: 'pending', attempts: 0 }
    }

    const at = this.timestamp()
    const run: RunRecord = {
      runId: `run_${randomSuffix()}`,
      name: definition.name,
      defVersion: definition.version,
      status: 'pending',
      params,
      order,
      cursor: 0,
      steps,
      seq: 0,
      createdAt: at,
      updatedAt: at,
      ...(options.ownerSessionId ? { ownerSessionId: options.ownerSessionId } : {}),
      ...(options.owner ? { owner: options.owner } : {}),
    }

    await this.runs.put(run.runId, run)
    return run
  }

  /** 刷新一条运行的归属心跳。没有 owner 的历史记录不动。 */
  async heartbeat(runId: string): Promise<void> {
    const run = this.runs.get(runId)
    if (!run?.owner || isTerminal(run.status)) return
    const at = this.timestamp()
    await this.runs.update(runId, (current) =>
      current.owner && !isTerminal(current.status)
        ? { ...current, owner: { ...current.owner, heartbeatAt: at } }
        : current,
    )
  }

  /** 读取定义（run 固定了 defVersion，所以历史 run 永远能解出自己的步骤）。 */
  private definitionOf(run: RunRecord): DefinitionVersion {
    const record = this.defs.get(run.name)
    const version = record?.versions[String(run.defVersion)]
    if (!version) {
      throw new WorkflowError(
        'E_DEF_NOT_FOUND',
        `definition ${run.name}@${run.defVersion} is missing; the run cannot continue`,
      )
    }
    return version
  }

  /**
   * 推进一条 run 直到终态、暂停或出错。
   *
   * 循环体的顺序是刻意的（docs/design.md §6）：
   *   落盘「正在执行」→ 执行副作用 → 落盘结果 + 前移 cursor
   * 崩溃发生在第二步时，磁盘上会留下 status=running 的步骤，reconcile 能据此定位断点。
   */
  async advance(runId: string, signal: AbortSignal, agent?: unknown): Promise<RunRecord> {
    for (;;) {
      const run = this.runs.get(runId)
      if (!run) throw new WorkflowError('E_RUN_NOT_FOUND', `run ${runId} does not exist`)
      if (isTerminal(run.status)) return run
      if (run.status === 'awaiting_input') return run

      if (signal.aborted) {
        return this.finish(runId, 'cancelled', { code: 'E_CANCELLED', message: 'run cancelled' })
      }

      const stepId = run.order[run.cursor]
      if (stepId === undefined) {
        return this.finish(runId, 'completed')
      }

      const definition = this.definitionOf(run)
      const step = definition.steps.find((s) => s.id === stepId)
      if (!step) {
        return this.finish(runId, 'failed', {
          code: 'E_DEF_INVALID',
          message: `step ${stepId} is not present in ${run.name}@${run.defVersion}`,
        })
      }

      const attempt = (run.steps[stepId]?.attempts ?? 0) + 1

      // ── 1. 意图先行 ────────────────────────────────────────────
      const rejected = await this.markRunning(runId, stepId, attempt)
      if (rejected) {
        // 并发推进者已经把它带走了；读回最新状态即可
        return this.runs.get(runId) as RunRecord
      }

      // human 步骤：落盘暂停后立即返回，不占用进程
      if (step.kind === 'human') {
        await this.markAwaitingInput(runId, step, run)
        return this.runs.get(runId) as RunRecord
      }

      // ── 2. 执行副作用 ──────────────────────────────────────────
      let output: JsonValue
      try {
        output = await this.executeStep(step, run, attempt, signal, agent)
      } catch (error) {
        const stop = await this.recordFailure(runId, step, attempt, error, signal)
        if (stop) return this.runs.get(runId) as RunRecord
        continue
      }

      // ── 3. 结果落盘 + 指针前移（同一个 update ⇒ 原子）───────────
      const capped = capOutput(output, this.maxStepOutputBytes)
      await this.runs.update(runId, (current) => {
        const state = current.steps[step.id]
        return {
          ...current,
          seq: current.seq + 1,
          cursor: current.cursor + 1,
          updatedAt: this.timestamp(),
          steps: {
            ...current.steps,
            [step.id]: {
              ...(state ?? { attempts: attempt }),
              status: 'done',
              finishedAt: this.timestamp(),
              output: capped.value,
              ...(capped.truncated ? { truncated: true } : {}),
            },
          },
        }
      })
    }
  }

  /**
   * 把 run 置为 running 并给该步骤记一次尝试。
   *
   * 迁移检查放在传进 update 的 fn 里，是因为 fn 运行在存储域的写链上：
   * 它看到的一定是最新值，两个并发的 advance() 不会同时通过检查。
   *
   * 但 fn 里**不抛异常**——只返回原记录并设置标志位。原因：存储后端把 fn 抛错
   * 视作写入失败，`unknown-state` 还会隔离整个域；用一个普通返回值表达「放弃」
   * 要安全得多。
   */
  private async markRunning(runId: string, stepId: string, attempt: number): Promise<boolean> {
    let rejected = false
    await this.runs.update(runId, (current) => {
      const advanceable = current.status === 'pending' || current.status === 'running'
      if (!advanceable || current.order[current.cursor] !== stepId) {
        rejected = true
        return current
      }
      const at = this.timestamp()
      return {
        ...current,
        status: 'running',
        seq: current.seq + 1,
        updatedAt: at,
        steps: {
          ...current.steps,
          [stepId]: { status: 'running', attempts: attempt, startedAt: at },
        },
      }
    })
    return rejected
  }

  private async markAwaitingInput(runId: string, step: StepSpec, run: RunRecord): Promise<void> {
    const resolved = resolveInput((step.input ?? null) as JsonValue, {
      params: run.params,
      outputs: outputsOf(run),
    })
    const input = resolved as { question?: unknown } | null
    const question =
      typeof input?.question === 'string' && input.question.length > 0
        ? input.question
        : `step ${step.id} needs input`
    await this.runs.update(runId, (current) => ({
      ...current,
      status: 'awaiting_input',
      seq: current.seq + 1,
      updatedAt: this.timestamp(),
      pending: { stepId: step.id, question },
    }))
  }

  private async executeStep(
    step: StepSpec,
    run: RunRecord,
    attempt: number,
    outer: AbortSignal,
    agent?: unknown,
  ): Promise<JsonValue> {
    const executor = this.executors.get(step.kind)
    if (!executor) {
      throw new WorkflowError('E_STEP_UNSUPPORTED', `no executor registered for kind "${step.kind}"`)
    }

    const outputs = outputsOf(run)

    // 执行前解析输入里的占位符（{{params.x}} / {{steps.id.output...}}）。
    // 放在这里而不是 executor 里，是为了让所有步骤类型（含插件注册的自定义类型）
    // 都自动获得同一套插值语义。
    const resolvedStep: StepSpec = {
      ...step,
      input: resolveInput((step.input ?? null) as JsonValue, { params: run.params, outputs }),
    }

    const timeoutMs = step.timeoutMs ?? this.stepTimeoutMs
    const controller = new AbortController()
    const forward = () => controller.abort(outer.reason)
    if (outer.aborted) forward()
    outer.addEventListener('abort', forward, { once: true })

    const timer = setTimeout(() => {
      controller.abort(new WorkflowError('E_STEP_TIMEOUT', `step ${step.id} timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    // 取消/超时不一定能让 executor 自己退出（同进程代码无法强杀），
    // 所以这里额外竞速一个 reject，保证引擎侧能及时收手。
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(toWorkflowError(controller.signal.reason, 'E_STEP_CANCELLED', `step ${step.id} aborted`))
      // 已经中止的信号不会再触发一次 abort 事件：直接拒绝。
      // 漏了这个判断，抢在步骤真正开始前到来的取消会让 Promise.race 一直挂着，
      // 运行卡在 running、job 卡在 stopping（实测复现过）。
      if (controller.signal.aborted) {
        onAbort()
        return
      }
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })

    const invoke = () =>
      executor({
        runId: run.runId,
        step: resolvedStep,
        attempt,
        params: run.params,
        outputs,
        signal: controller.signal,
        ...(agent !== undefined ? { agent } : {}),
        idempotencyKey: step.idempotencyKey ?? `${run.runId}:${step.id}`,
      })

    try {
      const wrapped = this.wrapStep
        ? () => this.wrapStep!({ runId: run.runId, stepId: step.id, kind: step.kind, attempt }, invoke)
        : invoke
      return await Promise.race([wrapped(), aborted])
    } finally {
      clearTimeout(timer)
      outer.removeEventListener('abort', forward)
      if (onAbort) controller.signal.removeEventListener('abort', onAbort)
    }
  }

  /** 记录一次失败；返回 true 表示应当停止推进（重试耗尽或已取消）。 */
  private async recordFailure(
    runId: string,
    step: StepSpec,
    attempt: number,
    error: unknown,
    signal: AbortSignal,
  ): Promise<boolean> {
    // 取消优先于任何失败判定：外层信号一旦中止，无论 executor 抛出什么形状的
    // 错误（AbortError、自定义错误、甚至正常返回后才发现），这条 run 都算取消而不是失败。
    if (signal.aborted) {
      await this.finish(runId, 'cancelled', { code: 'E_CANCELLED', message: 'run cancelled' })
      return true
    }

    const code = error instanceof WorkflowError ? error.code : 'E_STEP_FAILED'
    const message = error instanceof Error ? error.message : String(error)

    if (code === 'E_STEP_UNSUPPORTED' || code === 'E_CANCELLED') {
      await this.finish(runId, code === 'E_CANCELLED' ? 'cancelled' : 'failed', { code, message })
      return true
    }

    const willRetry = attempt < step.retry.maxAttempts && !signal.aborted
    const at = this.timestamp()

    await this.runs.update(runId, (current) => {
      const state = current.steps[step.id] ?? { status: 'pending', attempts: attempt }
      return {
        ...current,
        seq: current.seq + 1,
        updatedAt: at,
        ...(willRetry ? {} : { status: 'failed' as RunStatus, finishedAt: at, error: { code, message } }),
        steps: {
          ...current.steps,
          [step.id]: {
            ...state,
            // 回到 pending 表示「等待重试」，下次循环会重新进入 running
            status: willRetry ? 'pending' : 'failed',
            finishedAt: at,
            error: { code, message },
          },
        },
      }
    })

    if (!willRetry) return true
    await this.backoff(step.retry, attempt, signal)
    return false
  }

  private async backoff(retry: Retry, attempt: number, signal: AbortSignal): Promise<void> {
    const delay = retry.backoff === 'exponential' ? retry.backoffMs * 2 ** (attempt - 1) : retry.backoffMs
    if (delay <= 0) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, delay)
      const onAbort = () => done()
      function done() {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
      if (signal.aborted) return done()
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async finish(
    runId: string,
    status: Extract<RunStatus, 'completed' | 'failed' | 'cancelled'>,
    error?: { code: string; message: string },
  ): Promise<RunRecord> {
    const at = this.timestamp()
    return this.runs.update(runId, (current) => ({
      ...current,
      status,
      seq: current.seq + 1,
      updatedAt: at,
      finishedAt: at,
      ...(error ? { error } : {}),
    }))
  }

  /**
   * 启动时对账：把「非终态但没有活进程在推」的 run 标成 interrupted。
   *
   * 判据是运行记录自带的归属租约（见 domain.ts 的 RunOwnerSchema）：
   *
   * - `awaiting_input` 跳过——那是人在等，不是崩溃；
   * - `interrupted` 跳过——已经标过了，等 resume；
   * - 有 owner 且 `isOwnerAlive()` 认为它还活着 → **跳过**。这是多进程共享同一
   *   存储时不误伤别的进程的关键；
   * - 其余（无 owner 的历史记录、心跳超时、进程已死）→ 标记 interrupted。
   */
  async reconcile(): Promise<string[]> {
    const touched: string[] = []
    for (const [runId, run] of this.runs.entries()) {
      if (isTerminal(run.status)) continue
      if (run.status === 'awaiting_input' || run.status === 'interrupted') continue
      if (run.owner && this.isOwnerAlive(run.owner)) continue
      touched.push(runId)
      await this.runs.update(runId, (current) => ({
        ...current,
        status: 'interrupted',
        seq: current.seq + 1,
        updatedAt: this.timestamp(),
        error: { code: 'E_INTERRUPTED', message: 'process restarted while the run was in flight' },
      }))
    }
    return touched
  }

  /**
   * 清理超期的终态运行。
   *
   * 只删 `completed` / `failed` / `cancelled`——非终态的运行还有人在等或还能恢复，
   * 删掉等于丢数据。超期判据取 `finishedAt`（缺失时回退 `updatedAt`）。
   *
   * `retentionMs <= 0` 表示关闭清理，直接返回。
   */
  async collectGarbage(retentionMs: number): Promise<string[]> {
    if (!Number.isFinite(retentionMs) || retentionMs <= 0) return []
    const cutoff = this.now().getTime() - retentionMs
    const removed: string[] = []

    for (const [runId, run] of this.runs.entries()) {
      if (!isTerminal(run.status)) continue
      const stamp = Date.parse(run.finishedAt ?? run.updatedAt)
      if (!Number.isFinite(stamp) || stamp >= cutoff) continue
      if (await this.runs.delete(runId)) removed.push(runId)
    }
    return removed
  }

  toView(run: RunRecord): RunView {
    const currentStep = run.order[run.cursor]
    const done = Object.values(run.steps).filter((s) => s.status === 'done').length
    return {
      runId: run.runId,
      name: run.name,
      status: run.status,
      progress: `${done}/${run.order.length}`,
      ...(currentStep && !isTerminal(run.status) ? { currentStep } : {}),
      ...(run.error ? { error: run.error } : {}),
      ...(run.pending ? { question: run.pending.question } : {}),
    }
  }
}

/**
 * 把一步的输出压到上限以内。
 *
 * 超过上限时**不再是原来的 JSON 值**，而是截断后的字符串（末尾带标记）：
 * 保结构就要保留整个值，那就没截断；截断必然改变类型，这里选择保留「可读且诚实」。
 * 下游插值拿到的是截断后的字符串——`StepState.truncated` 让调用方知道这件事。
 */
function capOutput(value: JsonValue, limit: number): { value: JsonValue; truncated: boolean } {
  if (!Number.isFinite(limit) || limit <= 0) return { value, truncated: false }

  const json = JSON.stringify(value) ?? 'null'
  const bytes = Buffer.byteLength(json, 'utf8')
  if (bytes <= limit) return { value, truncated: false }

  let lo = 0
  let hi = json.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(json.slice(0, mid), 'utf8') <= limit) lo = mid
    else hi = mid - 1
  }
  const head = json.slice(0, lo)
  const dropped = bytes - Buffer.byteLength(head, 'utf8')
  return { value: `${head}…[truncated: ${dropped} bytes omitted]`, truncated: true }
}

/** 收集已完成步骤的输出，供插值使用。 */
function outputsOf(run: RunRecord): Record<string, JsonValue> {
  const outputs: Record<string, JsonValue> = {}
  for (const [id, state] of Object.entries(run.steps)) {
    if (state.output !== undefined) outputs[id] = state.output as JsonValue
  }
  return outputs
}

function toWorkflowError(reason: unknown, fallbackCode: string, fallbackMessage: string): WorkflowError {
  if (reason instanceof WorkflowError) return reason
  if (reason instanceof Error) return new WorkflowError(fallbackCode, reason.message)
  return new WorkflowError(fallbackCode, fallbackMessage)
}

function randomSuffix(): string {
  // 12 位 base36，碰撞概率足够低，且无需依赖 crypto 的异步接口
  return Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-6)
}

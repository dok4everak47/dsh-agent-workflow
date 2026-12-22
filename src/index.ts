/**
 * agent-workflow 服务入口。
 *
 * 这一层只做三件事：装配（打开存储域、建引擎、对账）、对外 API、事件。
 * 状态机与执行循环在 engine.ts，数据模型在 domain.ts。
 *
 * 与内置 `workflow` 能力的区别（见 docs/design.md §1.1）：
 * 内置 `ctx.workflowEngine` 执行模型当场写的脚本，明确不做 journaling/resume；
 * 本服务执行**命名、版本化、持久化**的工作流定义，重启后可以继续。
 */
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'

import { Context, Service } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'

import {
  agentWorkflowDomain,
  DefinitionVersionSchema,
  StepSchema,
  type DefinitionVersion,
  type ParamSpec,
  type RunOwner,
  type RunStatus,
  type StepInput,
} from './domain.ts'
import { createWorkflowTools } from './tools.ts'
import {
  isTerminal,
  WorkflowEngine,
  WorkflowError,
  type JsonValue,
  type RunView,
  type StepExecution,
  type StepExecutor,
} from './engine.ts'

// 给后台 job 注册一个自己的 kind。`JobKindMap` 是 merge-extensible 的，
// 不声明的话 `kind: 'workflow'` 过不了类型（默认只有 `bash`）。
declare module '@deepseek-ai/dsh-jobs/view' {
  interface JobKindMap {
    workflow: 'workflow'
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentWorkflow: AgentWorkflow
  }

  interface Events {
    /**
     * 单步执行的拦截点（waterfall）。监听器拿到 (input, next)，
     * 可以在 next() 前后加日志、指标、限流等，返回值替换该步的输出。
     */
    'agentWorkflow/step'(
      input: { runId: string; stepId: string; kind: string; attempt: number },
      next: () => Promise<JsonValue>,
    ): Promise<JsonValue>

    /** run 抵达终态或暂停时的通知。不可拦截，仅用于观测。 */
    'agentWorkflow/run-end'(payload: { runId: string; name: string; status: RunStatus }): void
  }
}

/** 只取我们关心的那部分内容块形状，避免为了一个文本拼接去依赖完整的 ContentBlock 联合。 */
type ContentBlockLike = { readonly type: string; readonly text?: string }

/** `llm` 步骤里的一条对话消息。 */
interface StepMessage {
  role: 'user' | 'assistant'
  content: string
}

/**
 * 解析 `input.messages`。
 *
 * 只接受 `{ role: 'user' | 'assistant', content: string }`：DSH 的请求消息里
 * 用户轮可以是匿名的（`RequestUserInput`），助手轮必须带 `id` 与 `source`
 * （`provider`/`model`），这些由调用方在 `toRequestMessage` 里补齐。
 * 出现别的角色（如 tool）时明确拒绝，而不是悄悄丢掉。
 */
function parseMessages(value: unknown): StepMessage[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    throw new WorkflowError('E_DEF_INVALID', 'input.messages must be a non-empty array')
  }
  return value.map((raw, index) => {
    const entry = raw as { role?: unknown; content?: unknown }
    const role = entry?.role
    if (role !== 'user' && role !== 'assistant') {
      throw new WorkflowError(
        'E_DEF_INVALID',
        `input.messages[${index}].role must be "user" or "assistant" (got ${JSON.stringify(role)})`,
      )
    }
    if (typeof entry.content !== 'string') {
      throw new WorkflowError('E_DEF_INVALID', `input.messages[${index}].content must be a string`)
    }
    return { role, content: entry.content }
  })
}

/** 把一条步骤消息转成 DSH 的请求消息形态。 */
function toRequestMessage(entry: StepMessage, provider: string, model: string) {
  const content = [{ type: 'text' as const, text: entry.content }]
  if (entry.role === 'user') return { role: 'user' as const, content }
  return {
    role: 'assistant' as const,
    // 一次性请求里的助手轮没有持久身份，取一个随机 id 即可
    id: randomUUID() as never,
    content,
    source: { kind: 'model' as const, provider, model },
  }
}

/** 同主机上探活另一个 pid；`EPERM` 表示进程存在但无权限发信号。 */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM'
  }
}

/** 工具结果里我们关心的部分。 */
interface ToolResultLike {
  readonly isError: boolean
  readonly content: readonly ContentBlockLike[]
  readonly value?: JsonValue
  readonly meta?: JsonValue
  readonly error?: { readonly message: string }
}

/** 只取我们用到的 `ctx.tools` 方法，避免把宿主内部类型拖进公共签名。 */
interface ToolsLike {
  execute(input: {
    calls: readonly Record<string, unknown>[]
    signal: AbortSignal
    agent?: unknown
  }): Promise<{ results: readonly { readonly result: ToolResultLike }[] }>
}

function textOf(blocks: readonly ContentBlockLike[]): string {
  return blocks
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n')
}

export interface Config {
  /** 单步默认超时（毫秒），可被步骤自身的 timeoutMs 覆盖。 */
  stepTimeoutMs: number
  /** 存储域名。改它可以在同一个 profile 里跑隔离实例。 */
  domainName: string
  /** 启动时是否对账残留的未完成 run。 */
  reconcileOnStart: boolean
  /** `llm` 步骤的默认 provider；步骤自身可用 input.provider 覆盖。留空表示未配置。 */
  llmProvider: string
  /** `llm` 步骤的默认 model；步骤自身可用 input.model 覆盖。留空表示未配置。 */
  llmModel: string
  /** 活跃运行的心跳间隔（毫秒）。 */
  heartbeatMs: number
  /** 心跳超过这个时长没刷新，就认为持有者已死，运行可被对账成 interrupted。 */
  ownerTimeoutMs: number
  /** 终态运行的保留天数；`0` 关闭清理。 */
  runRetentionDays: number
  /** 单步输出上限（UTF-8 字节）；超出截断并标记。`0` 关闭。 */
  maxStepOutputBytes: number
}

export const ConfigSchema: Schema<Config> = Schema.object({
  stepTimeoutMs: Schema.number().step(1).min(1_000).max(3_600_000).default(60_000),
  domainName: Schema.string().default('agent_workflow'),
  reconcileOnStart: Schema.boolean().default(true),
  llmProvider: Schema.string().default(''),
  llmModel: Schema.string().default(''),
  heartbeatMs: Schema.number().step(1).min(1_000).max(600_000).default(10_000),
  ownerTimeoutMs: Schema.number().step(1).min(2_000).max(3_600_000).default(45_000),
  runRetentionDays: Schema.number().step(1).min(0).max(3_650).default(30),
  maxStepOutputBytes: Schema.number().step(1).min(0).max(16 * 1024 * 1024).default(65_536),
})

export interface DefineInput {
  name: string
  description: string
  steps: StepInput[]
  params?: Record<string, ParamSpec>
}

export interface StartOptions {
  /** 传给步骤的参数。 */
  params?: Record<string, JsonValue>
  /** 调用方取消信号，会一并传导给每个步骤。 */
  signal?: AbortSignal
  /** 发起这次运行的会话，便于审计。 */
  ownerSessionId?: string
  /** 发起本次运行的 Agent。`tool` 步骤要靠它在正确的工具作用域里分发。 */
  agent?: unknown
  /** 发起方会话 id；有它就能把这次的 job 归属到会话，完成时宿主会通知该 agent。 */
  agentId?: string
  /**
   * `true` 时阻塞到运行结束或暂停（旧行为）；默认 `false`，立刻返回 runId，
   * 由 `ctx.jobs` 在后台推进。
   */
  wait?: boolean
}

export class AgentWorkflow extends Service {
  static inject = ['storageDomain'] as const
  static Config = ConfigSchema

  /** 存储域打开 + 对账完成。所有对外方法都会先等它。 */
  readonly ready: Promise<void>

  private domain?: Domain<typeof agentWorkflowDomain>
  private engine?: WorkflowEngine
  private readonly config: Config
  /** 启动对账时被标成 interrupted 的 run，供诊断使用。 */
  private reconciledRunIds: string[] = []
  /** 启动 GC 时删掉的 run，供诊断使用。 */
  private collectedRunIds: string[] = []
  /** 进行中的运行（本实例持有的），用于取消与心跳。 */
  private readonly controllers = new Map<string, AbortController>()
  /** 本进程内唯一的实例标识：热替换后新实例 id 必然不同，旧实例的租约即失效。 */
  private readonly instanceId = randomUUID()
  private readonly ownerHost = hostname()
  private heartbeatTimer?: ReturnType<typeof setInterval>

  constructor(ctx: Context, config: Config) {
    super(ctx, 'agentWorkflow')
    this.config = config
    this.ready = this.bootstrap()

    // 清理用 ctx.effect 注册：Cordis 在 fiber 卸载时**会等待**它的 dispose，
    // 从而保证旧实例的域先关掉、新实例再打开。把清理塞进 [Service.init] 的返回值
    // 依赖的是另一套契约，热替换时更容易踩到 already-open。
    ctx.effect(() => async () => {
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
      for (const controller of this.controllers.values()) controller.abort('service disposed')
      this.controllers.clear()
      await this.domain?.close()
      this.domain = undefined
      this.engine = undefined
    })

    // 工具是**可选**能力：ctx.tools 由宿主装配（依赖 systemPrompt，链条很长）。
    // 用 ctx.inject 而不是写进 static inject，是为了让「没有 tools 的上下文」
    // 仍能挂载本服务（测试、精简 profile），而不是永远停在 PENDING。
    ctx.inject(['tools'], (scoped) => {
      const disposers = createWorkflowTools(this).map((tool) => scoped.tools.register(tool))
      return () => {
        for (const dispose of disposers) dispose()
      }
    })
  }

  private async bootstrap(): Promise<void> {
    const domain = await this.openDomain()
    this.domain = domain

    this.engine = new WorkflowEngine({
      defs: domain.table('defs'),
      runs: domain.table('runs'),
      executors: new Map<string, StepExecutor>(),
      stepTimeoutMs: this.config.stepTimeoutMs,
      maxStepOutputBytes: this.config.maxStepOutputBytes,
      isOwnerAlive: (owner) => this.isOwnerAlive(owner),
      wrapStep: (input, next) => this.ctx.waterfall('agentWorkflow/step', input, next),
    })

    this.startHeartbeat()

    // 内建 `tool` 执行器：让工作流步骤能调用任意已注册的工具。
    // 注意这里查的是 `ctx.get('tools')` 而不是构造期捕获的实例——工具服务可能在
    // 本插件之后才挂载，执行时再查才是正确的时序。
    this.engine.registerExecutor('tool', (exec) => this.runToolStep(exec))
    this.engine.registerExecutor('llm', (exec) => this.runLlmStep(exec))

    if (this.config.reconcileOnStart) {
      this.reconciledRunIds = await this.engine.reconcile()
    }

    // 被动 GC：启动时清一次超期的终态运行。没有它，`open()` 要把历史全读进内存，
    // 启动成本随使用次数线性增长。
    this.collectedRunIds = await this.engine.collectGarbage(this.config.runRetentionDays * 86_400_000)
  }

  /**
   * 打开存储域，容忍「上一个实例还在关闭」的竞争。
   *
   * 开发期热替换时，Cordis 可能在新实例 bootstrap 的同时才跑完旧实例的 disposer，
   * 于是 `open()` 撞上 `already-open`。这不是错误状态，只是时序问题——等它，
   * 而不是让整个插件挂载失败。实测：不做这个重试时，一次源码热替换会让插件永久
   * 变成 failed，工具从注册表里消失。
   */
  private async openDomain(attempts = 50): Promise<Domain<typeof agentWorkflowDomain>> {
    let lastError: unknown
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await this.ctx.storageDomain.open(agentWorkflowDomain)
      } catch (error) {
        lastError = error
        if ((error as { code?: string }).code !== 'already-open') throw error
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    throw lastError
  }

  private async readyEngine(): Promise<WorkflowEngine> {
    await this.ready
    const engine = this.engine
    if (!engine) throw new WorkflowError('E_STORAGE_UNAVAILABLE', 'storage domain is not open')
    return engine
  }

  /**
   * 注册一种步骤类型的执行器，返回注销函数。
   * 内建的 `human` 由引擎直接处理，不需要注册；`tool` / `llm` 在后续阶段接入。
   */
  async registerExecutor(kind: string, executor: StepExecutor): Promise<() => void> {
    const engine = await this.readyEngine()
    return engine.registerExecutor(kind, executor)
  }

  /** 创建或更新一个工作流定义。同名重复调用会递增版本号。 */
  async define(input: DefineInput): Promise<DefinitionVersion> {
    const engine = await this.readyEngine()
    const defs = (await this.domain)!.table('defs')

    // 先归一化（补默认值、剔除未知字段），再算拓扑序：
    // 让「环」「重复 id」「未知依赖」在写盘前就失败，且失败信息是 WorkflowError 而非 zod 原文。
    const steps = input.steps.map((step) => StepSchema.parse(step))
    WorkflowEngine.topoOrder(steps)

    const existing = defs.get(input.name)
    const version = (existing?.latestVersion ?? 0) + 1

    const definition = DefinitionVersionSchema.parse({
      name: input.name,
      version,
      description: input.description,
      params: input.params ?? {},
      steps,
      createdAt: new Date().toISOString(),
    })

    await defs.put(input.name, {
      name: input.name,
      latestVersion: version,
      versions: { ...(existing?.versions ?? {}), [String(version)]: definition },
    })

    return definition
  }

  /** 上次启动清理掉的运行数量（诊断用）。 */
  get lastCollectedCount(): number {
    return this.collectedRunIds.length
  }

  /** 列出所有工作流定义的摘要（最新版本），供工具与诊断使用。 */
  async listDefinitions(): Promise<
    Array<{ name: string; version: number; description: string; stepCount: number }>
  > {
    await this.ready
    const defs = this.domain?.table('defs')
    if (!defs) return []
    const out: Array<{ name: string; version: number; description: string; stepCount: number }> = []
    for (const [, record] of defs.entries()) {
      const latest = record.versions[String(record.latestVersion)]
      if (!latest) continue
      out.push({
        name: latest.name,
        version: latest.version,
        description: latest.description,
        stepCount: latest.steps.length,
      })
    }
    out.sort((a, b) => a.name.localeCompare(b.name))
    return out
  }

  /** 读取定义的最新版本；不存在时返回 undefined。 */
  async getDefinition(name: string): Promise<DefinitionVersion | undefined> {
    await this.ready
    const record = this.domain?.table('defs').get(name)
    return record ? record.versions[String(record.latestVersion)] : undefined
  }

  /**
   * 启动一次运行。
   *
   * P1 是同步推进：方法在 run 抵达终态或暂停后才返回。P3 接入 `ctx.jobs` 之后，
   * 默认行为会变成异步（返回 runId，由后台推进），届时 `StartOptions` 会增加 `wait`。
   */
  async start(name: string, options: StartOptions = {}): Promise<RunView> {
    const engine = await this.readyEngine()
    const definition = await this.getDefinition(name)
    if (!definition) {
      throw new WorkflowError('E_DEF_NOT_FOUND', `no workflow definition named "${name}"`)
    }

    this.assertParams(definition, options.params ?? {})

    const run = await engine.createRun(definition, options.params ?? {}, {
      ...(options.agentId ? { ownerSessionId: options.agentId } : {}),
      owner: this.lease(),
    })

    const controller = this.controllerFor(options.signal)
    this.controllers.set(run.runId, controller)
    return this.launch(run.runId, run.name, controller, options)
  }

  /**
   * 把一次运行挂到 `ctx.jobs` 上推进，立刻返回是否成功托管。
   *
   * 有过 `ctx.jobs` 就带上 `owner`，这样 job 完成时宿主会把通知投递回该 agent；
   * 但 owner 要求「该 session 名下确有活着的 Agent」，身份不符会抛错，所以整体
   * 兜一层：托管失败就退回同步推进，而不是让 start 直接失败。
   */
  private startJob(
    runId: string,
    runName: string,
    controller: AbortController,
    options: StartOptions,
  ): boolean {
    const jobs = this.ctx.get('jobs')
    if (!jobs) return false

    try {
      jobs.start({
        kind: 'workflow',
        label: `${runName} [${runId}]`,
        ...(options.agentId ? { owner: options.agentId as never } : {}),
        run: () => {
          const done = this.advanceRun(runId, controller.signal, options.agent)
            .then((run) => ({
              // `awaiting_input` 不是失败：代理把活干到人工关卡就停手了，
              // 属于「这一轮工作完成」。把它记成 failed 会让 job 通知误导调用方。
              status:
                run.status === 'completed' || run.status === 'awaiting_input'
                  ? ('completed' as const)
                  : run.status === 'cancelled'
                    ? ('killed' as const)
                    : ('failed' as const),
              detail: run.error ? `${run.error.code}: ${run.error.message}` : run.status,
            }))
            .catch((error: unknown) => ({
              status: 'failed' as const,
              detail: error instanceof Error ? error.message : String(error),
            }))
            .finally(() => {
              this.controllers.delete(runId)
            })
          return {
            cancel: (reason?: string) => {
              controller.abort(new WorkflowError('E_CANCELLED', reason ?? 'job cancelled'))
            },
            done,
          }
        },
      })
      return true
    } catch {
      return false
    }
  }

  /** 把调用方的取消信号桥接成内部控制器。 */
  private controllerFor(signal?: AbortSignal): AbortController {
    const controller = new AbortController()
    if (!signal) return controller
    const reason = new WorkflowError('E_CANCELLED', 'run cancelled by caller')
    if (signal.aborted) controller.abort(reason)
    else signal.addEventListener('abort', () => controller.abort(reason), { once: true })
    return controller
  }

  /**
   * 起跑：默认交给 `ctx.jobs` 后台推进并立刻返回当前视图；`wait: true` 或没有
   * job 服务时同步跑到终态。`start` 与 `resume` 共用这条路径，语义不会分叉。
   */
  private async launch(
    runId: string,
    runName: string,
    controller: AbortController,
    options: StartOptions,
  ): Promise<RunView> {
    const engine = await this.readyEngine()

    if (options.wait !== true && this.startJob(runId, runName, controller, options)) {
      const current = (await this.domain)?.table('runs').get(runId)
      if (current) return engine.toView(current)
    }

    const finished = await this.advanceRun(runId, controller.signal, options.agent)
    return engine.toView(finished)
  }

  /** 推进到终态或暂停，并统一清理控制器、发出 run-end。 */
  private async advanceRun(runId: string, signal: AbortSignal, agent?: unknown) {
    const engine = await this.readyEngine()
    try {
      const finished = await engine.advance(runId, signal, agent)
      this.emitRunEnd(finished.runId, finished.name, finished.status)
      return finished
    } finally {
      this.controllers.delete(runId)
    }
  }

  /** 读取运行状态。同步返回，因为 KvTable.get 是内存读。 */
  async status(runId: string): Promise<RunView> {
    const engine = await this.readyEngine()
    const run = (await this.domain)!.table('runs').get(runId)
    if (!run) throw new WorkflowError('E_RUN_NOT_FOUND', `run ${runId} does not exist`)
    return engine.toView(run)
  }

  /** 列出最近的运行，按创建时间倒序。 */
  async listRuns(limit = 20): Promise<RunView[]> {
    const engine = await this.readyEngine()
    const runs = (await this.domain)!.table('runs')
    const all = [...runs.entries()].map(([, run]) => run)
    all.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return all.slice(0, Math.max(1, limit)).map((run) => engine.toView(run))
  }

  /**
   * 恢复一条未结束的 run。支持两种入口状态：
   *
   * - `awaiting_input`：`answer` 作为该 human 步骤的输出落盘，然后继续推进；
   * - `interrupted`：进程重启导致的中断。从 `cursor` 继续；若被打断的那一步
   *   当时正处于 `running`，它的副作用可能已经发生过，返回值会带 `warning`
   *   把这份不确定性交给调用方，而不是假装没事。
   */
  async resume(runId: string, answer?: JsonValue, options: StartOptions = {}): Promise<RunView> {
    const engine = await this.readyEngine()
    const runs = (await this.domain)!.table('runs')

    const run = runs.get(runId)
    if (!run) throw new WorkflowError('E_RUN_NOT_FOUND', `run ${runId} does not exist`)
    if (isTerminal(run.status)) {
      throw new WorkflowError('E_ILLEGAL_TRANSITION', `run ${runId} is already ${run.status}`)
    }
    if (run.status !== 'awaiting_input' && run.status !== 'interrupted') {
      throw new WorkflowError(
        'E_ILLEGAL_TRANSITION',
        `run ${runId} is ${run.status}; only awaiting_input and interrupted runs can be resumed`,
      )
    }

    const resumedFrom = run.status
    const replayingStep = run.order[run.cursor]
    const wasMidStep = replayingStep !== undefined && run.steps[replayingStep]?.status === 'running'

    await runs.update(runId, (current) => {
      const at = new Date().toISOString()

      if (current.status === 'awaiting_input') {
        const stepId = current.pending?.stepId
        // 并发 resume：另一个调用方已经把它带走了，原样返回即可
        if (!stepId) return current
        const state = current.steps[stepId] ?? { status: 'pending' as const, attempts: 1 }
        return {
          ...current,
          status: 'running',
          seq: current.seq + 1,
          cursor: current.cursor + 1,
          updatedAt: at,
          owner: this.lease(),
          pending: undefined,
          steps: {
            ...current.steps,
            [stepId]: { ...state, status: 'done', finishedAt: at, output: answer ?? null },
          },
        }
      }

      if (current.status !== 'interrupted') return current
      return {
        ...current,
        status: 'running',
        seq: current.seq + 1,
        updatedAt: at,
        // 接管归属：从现在起由本实例负责推进并刷新心跳
        owner: this.lease(),
        // 清掉中断标记，但保留 cursor 与 steps —— 已完成的部分绝不重跑
        error: undefined,
        finishedAt: undefined,
      }
    })

    const controller = this.controllerFor(options.signal)
    this.controllers.set(runId, controller)
    const view = await this.launch(runId, run.name, controller, options)
    return wasMidStep && resumedFrom === 'interrupted'
      ? {
          ...view,
          warning: `step "${replayingStep}" was running when the process stopped; it was replayed and may have produced duplicate side effects`,
        }
      : view
  }

  /** 取消一条运行。同步阶段的取消通过 AbortSignal 传导。 */
  async cancel(runId: string, reason = 'cancelled by caller'): Promise<RunView> {
    const engine = await this.readyEngine()
    this.controllers.get(runId)?.abort(reason)

    const runs = (await this.domain)!.table('runs')
    const run = runs.get(runId)
    if (!run) throw new WorkflowError('E_RUN_NOT_FOUND', `run ${runId} does not exist`)
    if (isTerminal(run.status)) return engine.toView(run)

    const at = new Date().toISOString()
    const updated = await runs.update(runId, (current) => ({
      ...current,
      status: 'cancelled' as const,
      seq: current.seq + 1,
      updatedAt: at,
      finishedAt: at,
      error: { code: 'E_CANCELLED', message: reason },
    }))
    this.emitRunEnd(updated.runId, updated.name, updated.status)
    return engine.toView(updated)
  }

  /**
   * 执行一个 `kind: 'tool'` 的步骤。
   *
   * 输入约定：`input: { tool: '<工具名>', arguments?: {...} }`。
   *
   * 输出投影（P2b 的决定）：优先取工具结果的 `value`——它是满足该工具
   * `output.schema` 的**规范 JSON 值**，正是后续步骤要消费的东西；其次取 `meta`
   * （工具声明的可重放展示投影）；最后才回退到把 `content` 里的文本块拼起来。
   * 也就是说「结构化优先，文本兜底」，而不是反过来。
   */
  private async runToolStep(exec: StepExecution): Promise<JsonValue> {
    // 先校验定义，再检查环境：定义本身写错了不该被「环境缺服务」掩盖。
    const input = exec.step.input as { tool?: unknown; arguments?: unknown } | null
    const toolName = typeof input?.tool === 'string' && input.tool.length > 0 ? input.tool : undefined
    if (toolName === undefined) {
      throw new WorkflowError(
        'E_DEF_INVALID',
        `step "${exec.step.id}" of kind "tool" needs input.tool naming the tool to call`,
      )
    }

    // 关键：优先用**调用方 Agent 自己作用域里的** tools 服务。
    //
    // `bash` / `read` 这类能力注册在 Agent 的作用域里，根上下文的 tools 注册表看不到它们
    // （实测：从根分发会把已存在的工具报成 `unknown tool "bash"`）。Agent 通过
    // `agent.scope.ctx` 暴露其作用域上下文，这就是 agent-loop 自己分发工具时用的那个。
    const scopedTools = (
      exec.agent as { scope?: { ctx?: { tools?: ToolsLike } } } | undefined
    )?.scope?.ctx?.tools
    const tools = scopedTools ?? this.ctx.get('tools')
    if (!tools) {
      throw new WorkflowError(
        'E_DEPENDENCY_MISSING',
        'step kind "tool" needs the tools service, which is not mounted in this context',
      )
    }

    const batch = await tools.execute({
      calls: [
        {
          type: 'tool-call',
          // 用幂等键派生 call id：重放同一步时下游看到的是同一个 id，便于关联与去重
          id: `awf-${exec.idempotencyKey}`.slice(0, 120) as never,
          name: toolName,
          arguments: JSON.stringify(input?.arguments ?? {}),
        },
      ],
      signal: exec.signal,
      // 带上调用方 agent：`bash` / `read` 之类的工具注册在 Agent 作用域上，
      // 根作用域分发会得到 "unknown tool"。
      ...(exec.agent !== undefined ? { agent: exec.agent as never } : {}),
    })

    const first = batch.results[0]
    if (!first) {
      throw new WorkflowError('E_STEP_FAILED', `tool "${toolName}" returned no result`)
    }

    const result = first.result
    if (result.isError) {
      const reason = textOf(result.content)
      throw new WorkflowError(
        'E_STEP_TOOL_FAILED',
        `tool "${toolName}" failed: ${reason || result.error?.message || 'unknown error'}` +
          (exec.agent === undefined
            ? '（本次运行没有 Agent 上下文：`bash`/`read` 等工具注册在 Agent 作用域，只有从工具调用发起的运行才能访问）'
            : ''),
      )
    }

    // 结构化优先、文本兜底：value 是满足该工具 output.schema 的规范值，
    // meta 是工具声明的可重放投影，最后才把 content 的文本块拼起来。
    if (result.value !== undefined) return result.value
    if (result.meta !== undefined) return result.meta
    return textOf(result.content)
  }

  /**
   * 执行一个 `kind: 'llm'` 的步骤。
   *
   * 输入约定：
   *   `input: { prompt: string, system?: string, provider?: string, model?: string,
   *            temperature?: number, maxTokens?: number }`
   *
   * provider / model 的解析顺序是「步骤 input → 插件配置 llmProvider/llmModel」，
   * 两处都没有就报错而不是猜一个默认模型——猜错会静默产生错误的输出和费用。
   *
   * 输出是该次生成的**纯文本**（拼接所有 text-delta）。推理块不计入。
   */
  private async runLlmStep(exec: StepExecution): Promise<JsonValue> {
    const input = exec.step.input as {
      prompt?: unknown
      system?: unknown
      provider?: unknown
      model?: unknown
      temperature?: unknown
      maxTokens?: unknown
    } | null

    const prompt = typeof input?.prompt === 'string' && input.prompt.length > 0 ? input.prompt : undefined
    const history = parseMessages((input as { messages?: unknown } | null)?.messages)
    if (prompt !== undefined && history !== undefined) {
      throw new WorkflowError(
        'E_DEF_INVALID',
        `step "${exec.step.id}" of kind "llm" cannot take both input.prompt and input.messages`,
      )
    }
    if (prompt === undefined && history === undefined) {
      throw new WorkflowError(
        'E_DEF_INVALID',
        `step "${exec.step.id}" of kind "llm" needs input.prompt (a string) or input.messages (an array of { role, content })`,
      )
    }

    const pick = (value: unknown, fallback: string): string =>
      typeof value === 'string' && value.length > 0 ? value : fallback

    const provider = pick(input?.provider, this.config.llmProvider)
    const model = pick(input?.model, this.config.llmModel)
    if (provider === '' || model === '') {
      throw new WorkflowError(
        'E_DEF_INVALID',
        `step "${exec.step.id}" has no model route: set input.provider/input.model, ` +
          'or configure llmProvider/llmModel on the agent-workflow plugin',
      )
    }

    const llm = this.ctx.get('llm')
    if (!llm) {
      throw new WorkflowError(
        'E_DEPENDENCY_MISSING',
        'step kind "llm" needs the llm service, which is not mounted in this context',
      )
    }

    let text = ''
    const stream = llm.stream({
      provider,
      model,
      // 单轮：一条用户消息。多轮：把历史按角色还原成 RequestMessage。
      messages: history
        ? history.map((entry) => toRequestMessage(entry, provider, model))
        : [{ role: 'user', content: [{ type: 'text', text: prompt as string }] }],
      ...(typeof input?.system === 'string' ? { system: input.system } : {}),
      ...(typeof input?.temperature === 'number' ? { temperature: input.temperature } : {}),
      ...(typeof input?.maxTokens === 'number' ? { maxTokens: input.maxTokens } : {}),
      signal: exec.signal,
    })

    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    return text
  }

  /** 本实例当前的归属租约。 */
  private lease(): RunOwner {
    return {
      pid: process.pid,
      host: this.ownerHost,
      instance: this.instanceId,
      heartbeatAt: new Date().toISOString(),
    }
  }

  /**
   * 判断某个租约的持有者是否还活着。
   *
   * 三层判据，从弱到强：
   *   1. 心跳超时 → 死（对远端主机也只能靠这一层，无法跨机探活）；
   *   2. 同一台主机、不同 pid → `process.kill(pid, 0)` 探活；
   *   3. 同一台主机、同一 pid → 只有**当前实例**算活着（热替换后旧实例即失效）。
   */
  private isOwnerAlive(owner: RunOwner): boolean {
    const age = Date.now() - Date.parse(owner.heartbeatAt)
    if (!Number.isFinite(age) || age > this.config.ownerTimeoutMs) return false
    if (owner.host !== this.ownerHost) return true
    if (owner.pid !== process.pid) return pidAlive(owner.pid)
    return owner.instance === this.instanceId
  }

  /**
   * 心跳循环：只刷新本实例正在推进的运行。
   *
   * 用 `unref()` 让它不阻止进程退出；间隔取 `heartbeatMs`，而判定死活的阈值是
   * `ownerTimeoutMs`（默认 4.5 倍），留够迟到心跳的余量。
   */
  private startHeartbeat(): void {
    if (this.heartbeatTimer) return
    this.heartbeatTimer = setInterval(() => {
      const engine = this.engine
      if (!engine) return
      for (const runId of this.controllers.keys()) {
        void engine.heartbeat(runId).catch(() => {
          // 心跳失败不该影响主流程；下一轮会重试
        })
      }
    }, this.config.heartbeatMs)
    this.heartbeatTimer.unref?.()
  }

  private assertParams(definition: DefinitionVersion, params: Record<string, JsonValue>): void {
    for (const [key, spec] of Object.entries(definition.params)) {
      if (spec.required && params[key] === undefined) {
        throw new WorkflowError('E_DEF_INVALID', `missing required parameter "${key}"`)
      }
    }
    // 拼接点：未来可在此做类型比对；P1 只查必需项
  }

  private emitRunEnd(runId: string, name: string, status: RunStatus): void {
    try {
      this.ctx.emit('agentWorkflow/run-end', { runId, name, status })
    } catch {
      // 观测事件不得影响主流程
    }
  }
}

/** 插件展示名。 */
export const name = 'agent-workflow'

/** 插件入口：把服务挂到当前上下文。 */
export function apply(ctx: Context, config: Config) {
  ctx.plugin(AgentWorkflow, config)
}

export default AgentWorkflow

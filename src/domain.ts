/**
 * agent-workflow 的持久化数据模型。
 *
 * 两层分工（这是 DSH 的约定，不是本项目的偏好）：
 * - 存储域记录用 **zod**（`defineDomain` 要求）；
 * - 插件 Config 用 schemastery（见 index.ts）。
 *
 * 设计要点见 docs/design.md §4：
 * - 一个工作流定义 = 一条 `defs` 记录（体积小，整体重写可接受）；
 * - 一次运行 = 一条 `runs` 记录，全部状态变更走 `KvTable.update()`，
 *   从而获得「单文档原子读-改-写」而不需要多记录事务。
 */
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'

/** 工作流名 / 步骤 id 的公共字符约束：小写字母开头，允许数字、下划线、连字符。 */
const Ident = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/, 'must match /^[a-z][a-z0-9_-]{0,63}$/')

/** 运行 id：由引擎生成，前缀便于在日志里一眼认出。 */
const RunId = z.string().regex(/^run_[0-9a-z]{8,32}$/)

export const RetrySchema = z.object({
  /** 总尝试次数（含首次），1 表示不重试。 */
  maxAttempts: z.number().int().min(1).max(10).default(1),
  /** 退避基数；`fixed` 时为固定间隔，`exponential` 时为 2^n 的基数。 */
  backoffMs: z.number().int().min(0).max(600_000).default(0),
  backoff: z.enum(['fixed', 'exponential']).default('fixed'),
})

export const StepSchema = z.object({
  id: Ident,
  /**
   * 步骤类型。这里故意放宽成字符串：模块内建 `tool` / `llm` / `human`，
   * 测试与扩展方可以通过 `registerExecutor()` 注册自定义类型。
   * 面向模型的工具 DSL 会把它收敛成枚举（见 docs/design.md §10.1）。
   */
  kind: z.string().min(1).max(32),
  description: z.string().max(2000).optional(),
  /** 依赖的步骤 id；空数组表示无前置依赖。 */
  dependsOn: z.array(Ident).max(32).default([]),
  /** 未解释的输入数据，由各 executor 自行解释。 */
  input: z.json().default(null),
  /** 单步超时，覆盖插件配置的默认值。 */
  timeoutMs: z.number().int().min(1).max(3_600_000).optional(),
  retry: RetrySchema.default({ maxAttempts: 1, backoffMs: 0, backoff: 'fixed' }),
  /** 显式幂等键；缺省时引擎按 `runId:stepId` 派生。 */
  idempotencyKey: z.string().max(200).optional(),
})

export const ParamSchema = z.object({
  type: z.enum(['string', 'number', 'boolean']),
  required: z.boolean().default(false),
  description: z.string().max(500).optional(),
})

export const DefinitionVersionSchema = z.object({
  name: Ident,
  version: z.number().int().min(1),
  description: z.string().max(4000),
  params: z.record(z.string(), ParamSchema).default({}),
  steps: z.array(StepSchema).min(1).max(64),
  createdAt: z.iso.datetime(),
})

export const DefinitionRecordSchema = z.object({
  name: Ident,
  latestVersion: z.number().int().min(1),
  /** key = String(version)。run 会固定 defVersion，因此改定义不影响在飞的 run。 */
  versions: z.record(z.string(), DefinitionVersionSchema),
})

/**
 * 一次运行的归属租约。
 *
 * DSH 的 `ctx.jobs` 是**进程内**的内存表（`jobs-local` 用 Map），看不到别的进程，
 * 所以「这条 run 还有没有人推」不能靠 job 注册表回答，只能让运行自己带上归属信息。
 *
 * 存活判定见服务层 `isOwnerAlive()`：心跳超时即视为死亡；同一台主机上再叠加
 * pid 探活；同一进程内用 `instance` 区分不同插件实例（热替换后旧实例即算死亡）。
 */
export const RunOwnerSchema = z.object({
  pid: z.number().int().min(1),
  host: z.string().min(1).max(255),
  /** 本进程内唯一的实例标识；热替换后新实例的 id 必然不同。 */
  instance: z.string().min(1).max(64),
  /** 心跳时间；只有活跃运行会被定期刷新。 */
  heartbeatAt: z.iso.datetime(),
})

export const StepStateSchema = z.object({
  status: z.enum(['pending', 'running', 'done', 'failed', 'skipped']),
  attempts: z.number().int().min(0).default(0),
  startedAt: z.iso.datetime().optional(),
  finishedAt: z.iso.datetime().optional(),
  output: z.json().optional(),
  /**
   * 该步输出超出上限、已被截断。此时 `output` 是截断后的字符串，
   * 而不是原始 JSON 值——下游插值拿到的也是它。
   */
  truncated: z.boolean().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
})

export const RunStatusSchema = z.enum([
  'pending',
  'running',
  'awaiting_input',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
])

export const RunRecordSchema = z.object({
  runId: RunId,
  name: Ident,
  defVersion: z.number().int().min(1),
  status: RunStatusSchema,
  params: z.record(z.string(), z.json()),
  /** 拓扑序快照：start 时算一次并固化，之后不再依赖定义。 */
  order: z.array(Ident),
  /** `order` 中的下一个位置。 */
  cursor: z.number().int().min(0),
  steps: z.record(z.string(), StepStateSchema),
  /** 审计用的单调版本号，每次落盘 +1。 */
  seq: z.number().int().min(0),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(),
  ownerSessionId: z.string().optional(),
  /** 归属租约；缺失表示历史记录（v1）或从未开始推进。 */
  owner: RunOwnerSchema.optional(),
  /** kind='human' 暂停时挂起的提问。 */
  pending: z.object({ stepId: Ident, question: z.string() }).optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
})

export type Retry = z.infer<typeof RetrySchema>
export type StepSpec = z.infer<typeof StepSchema>
/**
 * 步骤的「输入」形态：带默认值的字段可以省略（`dependsOn` / `input` / `retry`）。
 * 调用方写定义时用这个类型，写盘前由 `StepSchema.parse` 归一化成 StepSpec。
 */
export type StepInput = z.input<typeof StepSchema>
export type ParamSpec = z.infer<typeof ParamSchema>
export type DefinitionVersion = z.infer<typeof DefinitionVersionSchema>
export type DefinitionRecord = z.infer<typeof DefinitionRecordSchema>
export type StepState = z.infer<typeof StepStateSchema>
export type RunOwner = z.infer<typeof RunOwnerSchema>
export type RunStatus = z.infer<typeof RunStatusSchema>
export type RunRecord = z.infer<typeof RunRecordSchema>

/** 域名必须匹配 `UNIT_NAME_RE`（`/^[a-z][a-z0-9_]*$/`）。 */
export const DOMAIN_NAME = 'agent_workflow'

/**
 * `per-record` 布局是刻意的：`single` 布局每次写入都会重写整个单元文档，
 * 在并发 run + 每步 output 累积的情况下是灾难性的写放大。
 * `per-record` 下每条 run 一个文件，`update()` 只重写那一条。
 */
export const agentWorkflowDomain = defineDomain({
  name: DOMAIN_NAME,
  version: 3,
  // 每次加的都是可选字段（v1 缺 owner、v2 缺 truncated），当前 schema 都能直接读。
  // 按 DSH 的约定：加可选字段时 bump 版本 + 声明兼容，而不是原地改 version
  // ——后者会让已有数据读不出来。
  compatibleVersions: [1, 2],
  layout: 'per-record',
  tables: {
    // domainTable 的键类型没有默认值，必须显式给出（同 schedule 包的写法）。
    defs: domainTable<string, DefinitionRecord>(DefinitionRecordSchema),
    runs: domainTable<string, RunRecord>(RunRecordSchema),
  },
})

export type AgentWorkflowDomain = typeof agentWorkflowDomain

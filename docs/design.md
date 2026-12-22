# agent-workflow 设计文档

| | |
|---|---|
| 状态 | 设计待评审 |
| 目标平台 | DeepSeek Harness 0.2.2-rc.3 / `@deepseek-ai/cordis` 4.0.1 |
| 产品名 | `agent-workflow`（服务 `ctx.agentWorkflow`，存储域 `agent_workflow`） |
| 结论依据 | 全部 API 签名核验自本机安装源码 `$DSH = /nix/store/q0f4qq54py2d2iiim7am25h30y50lap3-deepseek-harness-0.2.2-rc.3/libexec/dsh` |

---

## 1. 背景与目标

### 1.1 要解决的问题

当前项目是一个 Cordis 教学示例：`ctx.workflow` 服务只有一个 `hello()` 和返回固定字符串的 `run()`。它演示了服务注册、`inject` 依赖、waterfall 事件和生命周期清理，但**没有工作流**。

DSH 本身已经有一个 `workflow` 能力（`ctx.workflowEngine` + `workflow-ptc` + `tool-workflow`，由 base bundle 默认挂载）。它执行**模型当场写出的 JS 脚本**，用于扇出 subagent，并明确声明不持久化：

> **No journaling or resume** — scripts, child progress, and intermediate values are not checkpointed, so a process restart cannot continue a run.
> —— `$DSH/packages/workflow/workflow/README.md:127`

### 1.2 目标

做一个**定义型、可持久、可恢复、可审计**的工作流引擎，与内置脚本型 workflow 互补：

1. 工作流是**数据**：有名字、有版本、有参数声明、有步骤列表，存进 `~/.dsh/storages/`，可复用。
2. 一次 run 的每次状态变化都**先落盘再执行副作用**，进程被 kill 后能定位断点并 `resume`。
3. 支持**人工介入**：某一步可以暂停等待外部输入，跨 turn、跨重启仍然能续。
4. 每一步的执行可审计：状态、尝试次数、耗时、错误码都有记录。

### 1.3 非目标

| 不做 | 原因 |
|---|---|
| 替代 `ctx.workflowEngine` | 该 seam 一台上下文只允许一个实现，`workflow-ptc` 已占用；抢夺会破坏内置 `workflow` 工具 |
| 执行任意模型写的 JS 脚本 | 内置能力已覆盖；且脚本 VM 需要 PTC 沙箱，不在本项目范围 |
| 分布式执行 / 跨机器调度 | 单进程 + 单文件存储的 host 插件，做分布式是错配 |
| 多记录事务 | `storage-domain` 不提供；设计上规避（见 §5.3） |

---

## 2. 命名决策

这是必须先定的事，因为 `workflow` 这个名字已被内置能力占据。

| 标识 | 取值 | 说明 |
|---|---|---|
| 服务 | `ctx.agentWorkflow` | 避开 `ctx.workflowEngine`；`ctx.workflow` 目前空闲但**故意不用** |
| 存储域 | `agent_workflow` | 必须匹配 `UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/`（`$DSH/packages/storage/storage/src/backend.ts:10`） |
| npm 包 | `@local/dsh-agent-workflow` | 本地 bundle，不发布 |
| 工具前缀 | `workflow_*` | 内置工具名恰好是 `workflow`（无下划线），不构成冲突 |
| bundle 行 id | `agent-workflow` | 与包名区分 |

> **工具描述的硬要求**：6 个工具里每一个的 `description` 都必须明确写出「持久化、可恢复的命名工作流」。内置 `workflow` 工具是「当场写脚本扇出子代理」。模型若混淆两者会浪费大量 token，这是本设计里唯一需要在文案上反复打磨的地方。若后续 eval 显示仍然混淆，退路是把前缀改成 `pipeline_*`。

---

## 3. 架构总览

```
┌──────────────────────────────────────────────────────────┐
│ 模型 (agent)                                              │
│   workflow_define / _start / _status / _resume / _cancel  │
└───────────────┬──────────────────────────────────────────┘
                │ ctx.tools.register(defineTool(...))  ← 6 个工具
┌───────────────▼──────────────────────────────────────────┐
│ AgentWorkflow (Service)  →  ctx.agentWorkflow             │
│   define() / start() / status() / resume() / cancel()     │
│   list() / advance(runId) / reconcile()                   │
└──────┬───────────────────────┬───────────────────────────┘
       │                       │
┌──────▼────────┐   ┌──────────▼───────────────────────────┐
│ 状态存储       │   │ 执行载体                              │
│ ctx.storageDomain│ │ ctx.jobs.start({kind:'agentWorkflow'})│
│  domain:       │   │   run(job) → { cancel, done }         │
│  agent_workflow│   │   cancel() → AbortController.abort()  │
│  ├ defs        │   └──────────┬───────────────────────────┘
│  └ runs        │              │ 每个 step 按 kind 分发
└────────────────┘   ┌──────────▼───────────────────────────┐
                     │ tool → ctx.tools.execute()            │
                     │ llm  → ctx.llm.stream()               │
                     │ agent→ ctx.tools.execute(subagent)    │
                     │ human→ 持久化暂停，不占进程            │
                     └───────────────────────────────────────┘
```

所有依赖的服务在 base bundle 中**默认已挂载**（已核验）：

| 服务 | 来源行 | 状态 |
|---|---|---|
| `ctx.storageDomain` | `base/cordis.patch.yml:187` | ✅ 已挂载，`~/.dsh/storages/` 有活数据 |
| `ctx.jobs` | `base/cordis.patch.yml:96-97`（`jobs-local`） | ✅ 已挂载 |
| `ctx.tools` | base bundle | ✅ 已挂载 |
| `ctx.llm` | base bundle | ✅ 已挂载 |

因此本插件的 `inject` 为：

```ts
export const inject = ['storageDomain', 'jobs', 'tools', 'llm'] as const
```

---

## 4. 数据模型

### 4.1 存储域声明

`$DSH/packages/storage/storage-domain/src/spec.ts` 核验：`defineDomain({ name, version, layout?, tables })`，表用 `domainTable<K, V>(zodSchema)`。记录 schema 用 **zod**（插件 `Config` 才用 schemastery）。

```ts
// src/domain.ts
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'

const Ident = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)

export const RetryPolicy = z.object({
  maxAttempts: z.number().int().min(1).max(10).default(1),
  backoffMs:   z.number().int().min(0).max(600_000).default(0),
  backoff:     z.enum(['fixed', 'exponential']).default('fixed'),
})

export const StepSpec = z.object({
  id:          Ident,
  kind:        z.enum(['tool', 'llm', 'agent', 'human']),
  description: z.string().max(2000).optional(),
  dependsOn:   z.array(Ident).max(32).default([]),
  /** 未解释的 JSON 输入；执行时按 step.kind 解释，模板变量从 params 与上游 output 取值 */
  input:       z.json(),
  timeoutMs:   z.number().int().min(1).max(3_600_000).optional(),
  retry:       RetryPolicy.default({}),
  /** 显式幂等键；缺省时引擎按 `runId:stepId` 派生 */
  idempotencyKey: z.string().max(200).optional(),
})

export const ParamSpec = z.object({
  type:        z.enum(['string', 'number', 'boolean']),
  required:    z.boolean().default(false),
  description: z.string().max(500).optional(),
})

export const DefinitionRecord = z.object({
  name:          Ident,
  latestVersion: z.number().int().min(1),
  /** key = String(version)；run 固定 defVersion，改定义不影响在飞的 run */
  versions:      z.record(z.string(), z.object({
    name:        Ident,
    version:     z.number().int().min(1),
    description: z.string().max(4000),
    params:      z.record(z.string(), ParamSpec).default({}),
    steps:       z.array(StepSpec).min(1).max(64),
    createdAt:   z.string(),
  })),
})

export const StepState = z.object({
  status:      z.enum(['pending', 'running', 'done', 'failed', 'skipped']),
  attempts:    z.number().int().min(0).default(0),
  startedAt:   z.string().optional(),
  finishedAt:  z.string().optional(),
  output:      z.json().optional(),
  error:       z.object({ code: z.string(), message: z.string() }).optional(),
})

export const RunRecord = z.object({
  runId:        z.string(),
  name:         Ident,
  defVersion:   z.number().int().min(1),
  status:       z.enum([
    'pending', 'running', 'awaiting_input',
    'completed', 'failed', 'cancelled', 'interrupted',
  ]),
  params:       z.record(z.string(), z.json()),
  /** 拓扑序快照：定义在 run 创建时固化，之后改定义不影响本次 run */
  order:        z.array(Ident),
  cursor:       z.number().int().min(0),
  steps:        z.record(z.string(), StepState),
  seq:          z.number().int().min(0),      // 审计用版本号
  createdAt:    z.string(),
  updatedAt:    z.string(),
  finishedAt:   z.string().optional(),
  ownerSessionId: z.string().optional(),
  jobId:        z.string().optional(),
  /** kind='human' 暂停时挂起的提问 */
  pending:      z.object({ stepId: Ident, question: z.string() }).optional(),
  error:        z.object({ code: z.string(), message: z.string() }).optional(),
})

export const agentWorkflowDomain = defineDomain({
  name: 'agent_workflow',
  version: 1,
  // per-record：每个 run 一个文件，避免 single 布局「每次写整份文档」
  // 在并发 run + 大 steps 记录下的写放大
  layout: 'per-record',
  tables: {
    // domainTable 的键类型没有默认值，必须显式给出（同 schedule 包的写法）
    // 键是普通 string：工作流名/runId 都是字符串，不做 brand
    defs: domainTable<string, z.infer<typeof DefinitionRecord>>(DefinitionRecord),
    runs: domainTable<string, z.infer<typeof RunRecord>>(RunRecord),
  },
})
```

### 4.2 为什么是这两张表、这个布局

| 决策 | 理由（来自源码约束） |
|---|---|
| 定义与 run 分表 | 定义是低频读、幂等写；run 是高频写。混在一张表会让 run 的写放大到定义上 |
| 一个定义名一条记录 | 定义体积小（≤64 步），整体重写代价可接受，且天然原子 |
| run 记录内含 `order` + `cursor` | 拓扑序在 start 时算一次并固化，之后无需重算，也保证定义变更不影响在飞 run |
| `layout: 'per-record'` | `single` 布局每次 `put` 重写整个单元；`per-record` 每条记录一个文档，`update()` 只重写一条 |
| 单个 run 一条记录 | `storage-domain` **没有多记录事务**，但 `update()` 是单文档原子 RMW（见 §5.3） |

### 4.3 磁盘布局

```
~/.dsh/storages/agent_workflow/
  defs/<name>.json      # { "version": 1, "record": { ...DefinitionRecord } }
  runs/<runId>.json     # { "version": 1, "record": { ...RunRecord } }
```

> 已在 P1 实测确认：`storage-json` 后端把每条记录包成 `{ version, record }` 信封，
> 测试读盘时必须解包 `.record`。

---

## 5. 状态机

### 5.1 终态判定

```ts
const TERMINAL = new Set(['completed', 'failed', 'cancelled'])
const isTerminal = (s: RunRecord['status']) => TERMINAL.has(s)
```

### 5.2 run 状态迁移

| 从 | 到 | 触发 |
|---|---|---|
| `pending` | `running` | `start()` 挂载 job 后 |
| `running` | `awaiting_input` | 执行到 `kind:'human'` 的步骤 |
| `running` | `completed` | 全部步骤 `done` |
| `running` | `failed` | 某步重试耗尽 |
| `running` / `pending` | `interrupted` | **启动时 reconcile**：发现非终态但无对应活 job |
| `awaiting_input` / `interrupted` | `running` | `resume()` |
| 任意非终态 | `cancelled` | `cancel()` 或 job 被外部 kill |

非法迁移必须抛错而不是静默忽略——这是防止并发 `resume()` 双跑的唯一防线。

### 5.3 step 状态迁移

`pending → running → (done | failed)`，`failed` 且 `attempts < maxAttempts` 时回到 `running`。

### 5.4 并发安全的核心论证

这是整个设计里最需要讲清楚的一点：

> `KvTable.update(key, fn)` 是「域写链上的原子读-改-写：`fn` 看到的是它入队时最新的值，并发 update 永不交错」（`$DSH/packages/storage/storage-domain/src/domain.ts:100-107`）。

因此：

- **一次 run 的全部状态变更都必须走 `update(runId, fn)`**，不得 `get` 后在内存改再 `put`（那是读-改-写竞态）。
- `fn` 必须**同步且纯**（源码要求）。所以任何 `await` 必须在 `update` 之外完成，值准备好后再进 `fn` 落盘。
- 双 `resume()` 竞争：两者都会在同一写链上排队，第一个把 `status` 置 `running` 并 `cursor++`，第二个进 `fn` 时能看到这个状态，据此拒绝。→ **迁移合法性检查必须写在 `fn` 内部**，不能写在 `fn` 之前。

---

## 6. 执行算法

```ts
// src/engine.ts —— 伪代码，省略错误处理
private async advance(runId: string, signal: AbortSignal): Promise<void> {
  for (;;) {
    const run = this.runs.get(runId)
    if (!run || isTerminal(run.status)) return

    const step = nextStep(run)              // order[cursor] 且依赖全部 done
    if (!step) return this.finish(runId)    // 全部完成 → completed

    // ── 1. 意图先行：先把「我要执行这个 step」落盘 ──────────────
    // 崩溃后靠这条记录知道断点在哪
    const attempt = (run.steps[step.id]?.attempts ?? 0) + 1
    await this.runs.update(runId, (r) => {
      assertTransition(r, ['running', 'pending'])          // fn 内校验，防双跑
      return {
        ...r,
        status: 'running',
        seq: r.seq + 1,
        updatedAt: now(),
        steps: {
          ...r.steps,
          [step.id]: { status: 'running', attempts: attempt, startedAt: now() },
        },
      }
    })

    // ── 2. 执行副作用（在 update 之外，可长可短，受 signal 与 timeout 约束）──
    if (step.kind === 'human') {
      await this.runs.update(runId, (r) => ({
        ...r, status: 'awaiting_input', seq: r.seq + 1, updatedAt: now(),
        pending: { stepId: step.id, question: step.input.question },
      }))
      return                                  // 不占进程，等 resume
    }

    let output: JsonValue
    try {
      output = await withTimeout(
        this.executeStep(step, run, signal), step.timeoutMs ?? this.config.stepTimeoutMs, signal,
      )
    } catch (err) {
      const failed = await this.onStepFailed(runId, step, attempt, err)
      if (failed) return                      // 重试耗尽 → run failed
      continue                                // 重试 → 下一轮循环重新进入 running
    }

    // ── 3. 结果落盘 + 指针前进（同一个 update ⇒ 原子）──────────
    await this.runs.update(runId, (r) => ({
      ...r,
      seq: r.seq + 1,
      cursor: r.cursor + 1,
      updatedAt: now(),
      steps: {
        ...r.steps,
        [step.id]: { ...r.steps[step.id]!, status: 'done', finishedAt: now(), output },
      },
    }))
  }
}
```

**为什么第 1 步不能省**：CLI 关停只有 `PROCESS_SHUTDOWN_TIMEOUT_MS = 5_000` 的宽限，随后**强制退出**（`$DSH/apps/cli/src/process-shutdown.ts`）。不能指望优雅收尾，只能指望下次启动时知道「上次停在哪个 step」。

**为什么 1 和 3 不能合并**：合并成「跑完再写」会让崩溃窗口内的 step 变成完全未知——重放时无法区分「没跑」和「跑了但没记」。分开写之后，`running` 态就是明确的「可能已产生副作用」，`done` 才是「确定成功」。

---

## 7. 崩溃恢复（reconcile）

```ts
// 服务 ready 之后执行一次，且只在宿主进程启动时
private async reconcile(): Promise<void> {
  for (const [runId, run] of this.runs.entries()) {
    if (isTerminal(run.status)) continue
    const live = run.jobId ? this.isJobLive(run.jobId) : false
    if (live) continue
    await this.runs.update(runId, (r) => ({
      ...r, status: 'interrupted', seq: r.seq + 1, updatedAt: now(),
      error: { code: 'E_INTERRUPTED', message: '进程重启，运行已中断' },
    }))
  }
}
```

`entries()` 是快照迭代器（`domain.ts:56`），支持枚举，不需要额外索引表。

**归属判定（v1.2.0 起）**：多进程共享同一存储时，「还有没有人推」不能靠 `ctx.jobs` 回答
——它是进程内的内存表，看不到别的进程。因此运行记录自带租约：

```ts
owner: { pid, host, instance, heartbeatAt }
```

判定顺序：心跳超时（`ownerTimeoutMs`，默认 45s）→ 死；同主机不同 pid →
`process.kill(pid, 0)`；同进程不同 `instance` → 热替换后的旧实例，已死。
活跃运行每 `heartbeatMs`（默认 10s）刷新一次心跳。

**关键设计**：`interrupted` **不是终态**，而是一个「等人或等 agent 决策」的可恢复态。`resume()` 会把它改回 `running` 并从 `cursor` 继续。

**重放语义**：`running` 态的 step 重放时，其副作用可能已经发生过。所以：

- `tool` / `agent` 步骤必须持有 `idempotencyKey` 并把它透传给可幂等的下游；
- 不能保证幂等的下游,`resume` 时向调用方报告 `resumedFrom: 'running-step-may-have-partial-effects'`，由 agent 决定是否 `cancel` 后重启。

这是诚实的设计：不可能凭空让任意副作用幂等，只能把不确定性显式暴露出来。

---

## 8. 重试、超时、幂等

| 关注点 | 实现 |
|---|---|
| 重试 | `retry.maxAttempts`；`backoff: 'fixed' \| 'exponential'`，`backoffMs` 基数。退避期间监听 `signal`，取消时立即中止等待 |
| 超时 | `step.timeoutMs` 覆盖 `config.stepTimeoutMs`（默认 60s）。工具型步骤同时受 `defineTool` 的 `timeoutMs` 影响——以更小者为准 |
| 幂等 | 缺省键 `runId:stepId`；`steps[id].attempts` 与键一起持久化，重放可见 |
| 取消 | `AbortSignal` 从 `exec.signal` → job 的 `cancel()` → 每步透传。所有 `await` 点必须响应 `signal` |

---

## 9. 人工介入

两层，不要混用：

**层 1 — 同 turn 内审批**：走 DSH 原生 `tools/pre-execute` waterfall 返回 `{ kind: 'ask' }`，由 registry 转成 `ctx.approval.request()` 并 fail closed。适合「这一步要动生产环境，确认一下」。

**层 2 — 跨 turn / 跨重启暂停**：`kind:'human'` 的 step。执行到它时把 run 置 `awaiting_input` 并落盘，`start` 工具立即返回 `{ status: 'awaiting_input', question }`，进程不占资源。之后 agent 用 `workflow_resume({ runId, answer })` 继续。

**为什么不直接用 `ctx.approval.request()` 做层 2**：源码明确要求 open turn（`packages/interaction/user-approval/src/index.ts:246` 的报错文案）。后台 job 里跨 turn 请求审批会失败。这个约束必须写进实现注释，否则后来的人一定会踩。

---

## 10. 工具面

6 个工具，全部用 `defineTool`。`execute` 返回满足 `output.schema` 的**纯 JSON**，模型可见文本由 `output.render` 生成。

参数 DSL 已核验（`$DSH/packages/core/tools/src/schema.ts`）：属性用 `{ type, required?: true, description? }`；对象必须显式 `additionalProperties: boolean`；数组用 `items`。

### 10.1 `workflow_define` — 创建/更新定义

```ts
parameters: {
  name:        { type: 'string', required: true, description: '工作流名，小写字母开头，可含数字、_、-' },
  description: { type: 'string', required: true, description: '这个工作流做什么' },
  steps: {
    type: 'array', required: true,
    items: {
      type: 'object', additionalProperties: false,
      properties: {
        id:        { type: 'string', required: true },
        // 只暴露有执行器的类型；llm 待实现后再加回
        kind:      { type: 'string', required: true, enum: ['tool', 'human'] },
        dependsOn: { type: 'array', items: { type: 'string' } },
        input:     { type: 'json' },
        timeoutMs: { type: 'number' },
        retry: {
          type: 'object', additionalProperties: false,
          properties: {
            maxAttempts: { type: 'integer' },
            backoffMs:   { type: 'number' },
            backoff:     { type: 'string', enum: ['fixed', 'exponential'] },
          },
        },
      },
    },
  },
  params: {
    type: 'object', additionalProperties: true,
    properties: { /* 由 ParamSpec 描述，此处用自由对象，服务端用 zod 校验 */ },
  },
},
output: { schema: { type: 'object', additionalProperties: false, properties: {
  name: { type: 'string' }, version: { type: 'integer' }, stepCount: { type: 'integer' },
}, required: ['name', 'version', 'stepCount'] } }
```

**校验要点**（服务端 zod 兜住，不靠 DSL）：

- 步骤 id 唯一；
- `dependsOn` 指向存在的步骤，且**无环**（拓扑排序失败即拒）；
- `human` 步骤不得有 `dependsOn` 之后的并行兄弟（v1 限制：DAG 但 human 步骤后必须串行）；
- `input` 必须是 lossless JSON。

### 10.2 `workflow_start`

```ts
parameters: {
  name:   { type: 'string', required: true },
  params: { type: 'object', additionalProperties: true },
  wait:   { type: 'boolean', description: 'true 时阻塞到终态或 awaiting_input；默认 false 异步返回 runId' },
},
output: { schema: { type: 'object', additionalProperties: false, properties: {
  runId: { type: 'string' }, status: { type: 'string' }, jobId: { type: 'string' },
}, required: ['runId', 'status'] } }
```

### 10.3 `workflow_status`

```ts
parameters: { runId: { type: 'string', required: true } },
output: { schema: { type: 'object', additionalProperties: false, properties: {
  runId: { type: 'string' }, name: { type: 'string' }, status: { type: 'string' },
  progress: { type: 'string', description: '如 "3/7"' },
  currentStep: { type: 'string' }, attempts: { type: 'integer' },
  error: { type: 'object', additionalProperties: false, properties: {
    code: { type: 'string' }, message: { type: 'string' } } },
  question: { type: 'string', description: 'awaiting_input 时的挂起问题' },
  truncated: { type: 'boolean' },
}, required: ['runId', 'name', 'status', 'progress'] } }
```

**bounded 输出**：只回当前步与失败原因，不回全量 steps 历史。要细节走 `workflow_list({ verbose: true })` 或工作目录下的审计文件。这是 DSH tool 设计规范的「Prefer bounded outputs」要求。

### 10.4 `workflow_resume`

```ts
parameters: {
  runId:  { type: 'string', required: true },
  answer: { type: 'json', description: 'awaiting_input 步骤的输入' },
},
```

### 10.5 `workflow_cancel`

```ts
parameters: { runId: { type: 'string', required: true }, reason: { type: 'string' } },
```

### 10.6 `workflow_list`

```ts
parameters: {
  kind:    { type: 'string', enum: ['definitions', 'runs', 'both'] },
  limit:   { type: 'integer' },
  verbose: { type: 'boolean' },
},
```

---

## 11. 服务 API（`ctx.agentWorkflow`）

```ts
export interface AgentWorkflowService extends Service {
  define(input: DefineInput): Promise<{ name: string; version: number }>
  listDefinitions(): DefinitionSummary[]              // 同步，来自内存
  start(name: string, params: JsonObject, opts?: { wait?: boolean; agent?: Agent }): Promise<StartResult>
  // wait 默认 false：交给 ctx.jobs 后台推进，立刻返回；true 则阻塞到终态或暂停
  status(runId: string): RunView | undefined          // 同步
  listRuns(limit?: number): RunSummary[]
  resume(runId: string, answer?: JsonValue): Promise<ResumeResult>
  cancel(runId: string, reason?: string): Promise<void>
  /** 供测试与其他插件：内部推进 */
  advance(runId: string, signal: AbortSignal): Promise<void>
}
```

`ready` 是 `Promise<void>`：`storageDomain.open()` 完成 + `reconcile()` 完成。工具注册必须在 `ready` 之后，否则模型可能调到一个还没打开的域。

---

## 12. 事件

保留现有 `middleware.ts` 的设计思路（waterfall 中间件），但改名并给出真正的挂载点：

```ts
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** 中间件可拦截的单步执行：before → next() → after */
    'agentWorkflow/step'(
      input: { runId: string; stepId: string; kind: StepKind; attempt: number },
      next: () => Promise<JsonValue>,
    ): Promise<JsonValue>

    /** 纯通知，不可拦截 */
    'agentWorkflow/run-start'(payload: { runId: string; name: string }): void
    'agentWorkflow/run-end'(payload: { runId: string; status: RunStatus; error?: string }): void
  }
}
```

`middleware.ts` 变成 `ctx.on('agentWorkflow/step', ...)` —— 现有文件几乎直接可用，只是事件名变长。

同时可选地写一条 **log-only 会话事件**用于 UI 展示：

```ts
declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap { 'agentWorkflow/run': { runId: string; status: string } }
}
```

注意：会话事件是 write-behind，**声称持久前必须 `session.flush()`**。我们的权威状态在 storage-domain，会话事件只是 UI 投影，不要把它当数据源。

---

## 13. 配置（schemastery）

插件 `Config` 用 schemastery（不是 zod）：

```ts
import Schema from '@deepseek-ai/schemastery'

export interface Config {
  maxConcurrentRuns: number
  stepTimeoutMs: number
  maxStepAttempts: number
  runRetentionDays: number
  domainName: string
}

export const Config: Schema<Config> = Schema.object({
  maxConcurrentRuns: Schema.number().step(1).min(1).max(8).default(2),
  stepTimeoutMs:     Schema.number().step(1).min(1000).default(60_000),
  maxStepAttempts:   Schema.number().step(1).min(1).max(10).default(3),
  runRetentionDays:  Schema.number().step(1).min(0).default(30),   // 0 关闭
  domainName:        Schema.string().default('agent_workflow'),
})
```

> `domainName` 可配置是刻意的：同一个 profile 里想跑两份隔离实例时，改配置即可，不用改代码。但域版本 `version: 1` 不可配置。

---

## 14. 错误码

| 码 | 含义 | 是否可恢复 |
|---|---|---|
| `E_DEF_NOT_FOUND` | 定义不存在 | 否 |
| `E_DEF_INVALID` | 定义校验失败（环、重复 id、未知依赖） | 否 |
| `E_RUN_NOT_FOUND` | runId 不存在 | 否 |
| `E_ILLEGAL_TRANSITION` | 状态机拒绝（如对 `completed` 的 run 做 resume） | 否 |
| `E_STEP_TIMEOUT` | 步骤超时 | 是（重试） |
| `E_STEP_FAILED` | 步骤执行抛错 | 是（重试） |
| `E_STEP_UNSUPPORTED` | 该 kind 没有注册执行器 | 否（配置/能力缺失） |
| `E_STEP_TOOL_FAILED` | `tool` 步骤调用的工具返回失败 | 是（重试） |
| `E_STEP_CANCELLED` | 步骤被取消信号中止 | 否（run 转 cancelled） |
| `E_ATTEMPTS_EXHAUSTED` | 重试耗尽 | 否（run 置 failed） |
| `E_INTERRUPTED` | 进程重启导致中断 | 是（resume） |
| `E_CANCELLED` | 被取消 | 否 |
| `E_DEPENDENCY_MISSING` | 所需服务未挂载 | 否（配置问题） |
| `E_STORAGE_UNAVAILABLE` | 域被 quarantine（`unknown-state`） | 需人工 |

用 `HarnessError` 携带 `code`，与 DSH 惯例一致。

---

## 15. 权限与安全

1. **bundle 代码是完全可信的同进程代码**——DSH 没有给 Host 插件做沙箱（`SAFETY.md:9` 把「untrusted plugins」列为风险来源）。因此本插件不引入任何可被模型间接执行任意代码的路径：`input` 是**数据**，不是模板语言，更不是 `eval`。
2. **模板变量**只允许 `{{params.x}}` 与 `{{steps.<id>.output.<path>}}` 两种形式，用受限的路径解析实现，禁止函数调用。
3. 高风险步骤（会写文件、跑命令的 tool）应经 `ctx.tools.guard()` 追加单调守卫——`guard` 只能 deny，不能在 `pre-execute` 放行后重新放行，是恰当的兜底层。
4. `workflow_define` 本身不执行任何副作用，不需要审批；`workflow_start` 若目标定义含 `tool` 类步骤，应在 `pre-execute` 里返回 `{ kind: 'ask' }`，让用户看到将要执行什么。

---

## 16. 测试计划

`$DSH/packages/AGENTS.md:7` 要求产品可见插件必须有**非单测的真实装配测试**。现有 `src/test.ts` 的编程式模式（`new Context()` + `ctx.plugin(...)`）正是入口，扩成：

```
tests/
  composition.spec.ts   # 真实装配：Context + storage-json(临时目录) + jobs-local + tools
  domain.spec.ts        # zod 校验、域名合法、版本兼容
  engine.spec.ts        # 顺序/DAG、重试、超时、取消
  recovery.spec.ts      # 写 running 后强杀服务 → 重启 → interrupted → resume 续跑
  hitl.spec.ts          # human 步骤暂停 → resume(answer) → 完成
  tools.spec.ts         # defineTool 参数校验、bounded 输出、错误码
```

**recovery 测试的做法**（这是最有价值的一个）：不模拟崩溃，而是**直接构造存储状态**——手动 `put` 一条 `status:'running'`、`steps.s1.status:'running'` 的记录，再启动服务，断言 `reconcile()` 把它改成 `interrupted`，且 `resume()` 从 s2 继续。这比真的 `kill -9` 更确定、更快。

---

## 17. 打包与安装

按 bundle 规范（已核验 `$DSH/packages/boot/app-boot/src/profile.ts:54-71`）：

```json
{
  "name": "@local/dsh-agent-workflow",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "main": "src/index.ts",
  "exports": {
    ".": "./src/index.ts",
    "./cordis.patch.yml": "./cordis.patch.yml",
    "./package.json": "./package.json"
  },
  "files": ["src", "cordis.patch.yml", "docs"],
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "peerDependencies": {
    "@deepseek-ai/cordis": "~4.0.1",
    "@deepseek-ai/dsh": "^0.2.2-rc.3"
  }
}
```

`cordis.patch.yml`：

```yaml
- insert:
    - id: agent-workflow
      name: '@local/dsh-agent-workflow'
```

安装：`plugin_manager install_bundle({ target: '/home/dok4ever/Lab/dsh-agent-workflow' })`（绝对本地目录是受支持的 spec），或 `dsh plugin --profile dsh-tui add <path>`。装在 `~/.dsh/profiles/dsh-tui/node_modules/`，并追加到 `dsh.profile.bundles`。

**版本门禁**：`engines.dsh` 若存在则独占决定，否则看 `@deepseek-ai/dsh*` peers。我们用 peers 形式，因为本地安装时 `engines.dsh` 的语义耦合更强。

> 注意：`peerDependencies['@deepseek-ai/cordis']` **不参与**版本检查（`plugin-compatibility.ts:69` 只筛 `@deepseek-ai/dsh*`），它只是保证不装出第二份 cordis。

---

## 18. 存储容量与清理

- 一个 run 记录的大小与步骤数线性相关。单步输出上限已实现：`maxStepOutputBytes`
  （默认 64 KiB，`0` 关闭），超出时 `output` 变成截断后的字符串并在 `StepState`
  标记 `truncated: true`——保结构就没法截断，截断必然改变类型，这里选择保留「可读且诚实」。
- 清理策略（已实现）：`runRetentionDays`（默认 30，`0` 关闭），在 `ready()` 后跑一次被动 GC，
  删除已终态且超过保留期的 run。非终态不删——还有恢复的可能。
- 不做自动压缩；`per-record` 布局天然让删除是单文件删除。

---

## 19. 风险与未决问题

| 风险 | 影响 | 缓解 |
|---|---|---|
| **DSH 给 `workflow-ptc` 补 journaling** | 本项目的「可恢复」卖点被内置吸收 | 差异化在「定义复用 + HITL + 审计」，这三项短期不会进脚本 VM |
| `storage-domain` 的域被 quarantine（`unknown-state`） | 全部读写拒绝，引擎停摆 | 显式捕获并暴露 `E_STORAGE_UNAVAILABLE`，不静默降级 |
| 5 秒关停预算 | 长步骤必然被硬切 | 意图先行 + reconcile；文档里明说「不做优雅收尾」 |
| `resume()` 重放 `running` 步骤的副作用 | 可能重复执行 | 暴露 `resumedFrom` 标记，把决定权交给调用方 |
| 工具名与内置 `workflow` 混淆 | 模型选错工具，浪费 token | 描述里强对比；备选改前缀 `pipeline_*` |
| `ctx.jobs` 依赖 `jobs-local` 挂载 | 若用户精简 bundle 会缺服务 | `inject` 声明为硬依赖，缺失时 Cordis 保持 PENDING 而非崩溃 |

**未决（需评审确认）**：

1. `wait: true` 的 `workflow_start` 会不会触发工具超时？需要确认 `defineTool.timeoutMs` 与 `tools/pre-execute` 的 timeout 交互。倾向默认 `wait: false`，把 `wait` 作为显式选择。
2. `agent` 类型步骤是否直接复用 `ctx.tools.execute` 调 `subagent` 工具？需要确认 subagent 工具的可编程调用面。**当前实现计划先不做 `agent` 步骤，v1 只支持 `tool` / `llm` / `human`。**
3. 会话事件投影是否要做？依赖 UI 需求，可以放到 v2。

---

## 20. 里程碑

| 阶段 | 交付 | 验收 | 状态 |
|---|---|---|---|
| **P0** | 重命名为 `agentWorkflow` / `agent_workflow`，拆出 bundle 骨架 | `plugin_manager install_bundle` 成功且 `list_bundles` 可见 | ✅ 骨架完成，**安装验证未做** |
| **P1** | `domain.ts` + 状态机 + `advance()` 顺序执行 + 真实装配测试 | 三步顺序跑通，磁盘上能看到 run 记录逐条变化 | ✅ 7 个用例通过 |
| **P3** | `reconcile()` + `resume()` + 重试/超时/取消 + HITL 暂停恢复 | 崩溃恢复不重跑已完成步骤 | ✅ 5 个用例通过（**job 层未接入**） |
| **P2** | 6 个工具 + schemastery 配置落地 + `agentWorkflow/step` waterfall | agent 走通 `define → start → status` | ✅ 完成 |
| **P2b** | `kind:'tool'` 步骤执行器（调 `ctx.tools.execute`） | 工作流步骤能调真实工具 | ✅ 完成 |
| **P2c** | `kind:'llm'` 步骤执行器（调 `ctx.llm.stream`） | 工作流步骤能调模型 | ✅ 完成 |
| **P1-①** | `workflow_start` 改为 `ctx.jobs` 后台推进 | 不再阻塞工具调用 | ✅ 完成（默认行为变更，`wait: true` 保留旧语义） |
| **P4** | 打包安装、changelog 重写、README | 在 `dsh-tui` profile 真装一遍并跑通 | ✅ 已装进 `dsh-tui` profile，实测挂载 + 6 个工具注册 |

> **顺序调整**：P3 提前于 P2 完成，因为 `reconcile()` 是整个方案里唯一未曾验证的
> 关键路径，先把它钉死再对外暴露工具更稳妥。
>
> **P3 的实际范围**：在没有 `ctx.jobs` 的前提下完成——运行仍是同步推进，
> `reconcile()` 因此把「所有非终态且非 awaiting_input 的 run」都判定为中断。
> 接入 job 注册表后，这里应改为「先问该 run 是否有活着的 job」，属于 P2/P4 的收尾项。

---

## 附录 C：工具面开销（实测）

6 个工具编译后的 JSON Schema 合计 **4603 字节 ≈ 1500 tokens**，每轮请求固定重发。
明细与「为什么不收敛成单入口」见 `AGENTS.md` 的 P2 段。最大单项是
`workflow_define.steps`（1162 字节），要压缩它必须以牺牲模型侧形状引导为代价。

## 附录 A：与现有代码的对应关系

| 现有文件 | 处置（P0/P1 已落地） |
|---|---|
| `src/index.ts` | 已改为 `AgentWorkflow` 服务，保留 `declare module` 增强的写法与注释 |
| `src/consumer.ts` | **已删除** |
| `src/middleware.ts` | 保留，改为订阅 `agentWorkflow/run-end`；`agentWorkflow/step` waterfall 留到 P2 |
| `src/test.ts` | **已删除**，升级为 `tests/workflow.test.ts`（7 个真实装配用例） |
| `src/domain.ts` | 新增：zod 数据模型 + `defineDomain` |
| `src/engine.ts` | 新增：状态机 + `advance()` + `reconcile()` |
| `scripts/link-dsh.mjs` | 新增：把宿主 DSH 的运行时依赖软链进本项目（避免装出第二份 cordis） |
| `tests/harness.ts` | 新增：真实装配的公共设施（`createHarness` / `waitFor` / `readRunFile`） |
| `tests/workflow.test.ts` | 新增：7 个执行语义用例 |
| `tests/recovery.test.ts` | 新增：5 个恢复/超时/取消用例 |
| `src/tools.ts` | 新增：6 个模型工具的工厂 `createWorkflowTools()` |
| `tests/tools.test.ts` | 新增：7 个工具面用例（注册完整性、参数校验、全流程、waterfall） |

### `tool` 步骤的输出投影（P2b 的决定）

`input` 约定：`{ tool: '<工具名>', arguments?: {...} }`。

工具执行结果是 `ToolExecutionResult`，一次成功的调用同时带着三个东西：

| 字段 | 含义 | 用途 |
|---|---|---|
| `value: JsonValue` | 满足该工具 `output.schema` 的**规范值** | ← 步骤输出取这个 |
| `meta?: JsonValue` | 工具声明的可重放展示投影 | 次选 |
| `content: ContentBlock[]` | 模型可读的文本块 | 最后兜底（拼接文本） |

原本讨论的方案是「meta 优先，文本兜底」，实现时发现 `value` 一直是存在的且语义更正确
（`meta` 是给 UI 的重放投影，可能带截断标记之类），所以最终是
**`value` → `meta` → 文本**。这严格优于原方案，不是偏离。

工具返回 `isError: true` 时抛 `E_STEP_TOOL_FAILED`，把工具的错误文本带上，走正常重试链路。

### 输入插值（P2d）

`{{params.<name>}}` / `{{steps.<id>.output[.<path>]}}`，在 **executor 之前**统一解析，
所以所有步骤类型（含第三方注册的自定义 kind）自动获得同一套语义。

整体占位符保留 JSON 类型，嵌入字符串时 `JSON.stringify`；解析不到抛 `E_DEF_INVALID`。
这是「步骤之间能不能传数据」的关键——没有它，`llm` 步骤只能从文字描述里猜上游结果
（实测踩到过：模型回答「我没有实际执行这条命令」）。

### `llm` 步骤（P2c）

输入约定：`{ prompt, system?, provider?, model?, temperature?, maxTokens? }`。

`provider` / `model` 的解析顺序是**步骤 input → 插件配置 `llmProvider`/`llmModel`**，
两处都没有则报 `E_DEF_INVALID`。刻意不猜默认模型：猜错会静默产生错误输出和真实费用。

输出是拼接所有 `text-delta` 的纯文本，`reasoning-delta` 不计入。

模型可见的 `kind` 枚举现在是 `['tool', 'llm', 'human']`——只列确实有执行器的类型。
| `changelog/` | 按新版本重写（旧版内容已与代码不符），留待 P4 |

## 附录 B：核验过的 API 索引

| 事实 | 出处 |
|---|---|
| `defineDomain` / `domainTable` | `packages/storage/storage-domain/src/spec.ts:91,107` |
| `KvTable.update` 单文档原子 RMW | `packages/storage/storage-domain/src/domain.ts:100-107` |
| `KvTable.entries()/keys()/size` | `packages/storage/storage-domain/src/domain.ts:56-65` |
| `defineTool` 必填 `output.schema` | `packages/core/tools/src/schema.ts:484-520` |
| 参数 DSL（`additionalProperties` 必填） | `packages/core/tools/src/schema.ts:69-74` |
| `ctx.jobs.start({ kind, label, owner, run })` | `packages/jobs/jobs/src/types.ts:179+` |
| `store 无多记录事务` | `docs/subsystems/storage.md:47` |
| 关停 5s 强制退出 | `apps/cli/src/process-shutdown.ts` |
| `approval.request` 需 open turn | `packages/interaction/user-approval/src/index.ts:246` |
| 内置 workflow 无 journaling | `packages/workflow/workflow/README.md:127` |
| bundle patch 合并语义 | `vendor/include/src/patch.ts:47-109` |
| 域名正则 | `packages/storage/storage/src/backend.ts:10` |

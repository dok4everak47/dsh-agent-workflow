/**
 * 面向模型的 6 个工具。
 *
 * 这一层很薄：校验由 `defineTool` 用参数 DSL 做，语义全在 `AgentWorkflow` 服务里。
 * 之所以拆成工厂函数而不是直接在 apply 里注册，是为了让测试能拿到纯 `ToolDefinition`
 * 直接调 `execute()`——不必为了测参数校验去挂一整套 `ctx.tools`（它依赖 systemPrompt，
 * 链条很长，属于宿主装配的事）。
 *
 * 命名注意：DSH 内置了一个叫 `workflow` 的工具（执行模型当场写的编排脚本）。
 * 这里统一用 `workflow_` 前缀，并且每条 description 都显式点出与内置能力的区别，
 * 否则模型会选错工具。
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'

import type { AgentWorkflow } from './index.ts'
import type { JsonValue, RunView } from './engine.ts'

/** 统一的运行视图输出，所有返回 run 状态的工具共用。 */
function runViewValue(view: RunView) {
  return {
    runId: view.runId,
    name: view.name,
    status: view.status,
    progress: view.progress,
    ...(view.currentStep ? { currentStep: view.currentStep } : {}),
    ...(view.question ? { question: view.question } : {}),
    ...(view.warning ? { warning: view.warning } : {}),
    ...(view.error ? { error: { code: view.error.code, message: view.error.message } } : {}),
  }
}

/**
 * 把运行视图渲染成人读的一行，模型看到的文本就从这里来。
 *
 * 参数用结构类型而不是 `RunView`：render 收到的是**按 output.schema 推断**的值，
 * 那里 status 是宽泛的 string。用窄类型会让渲染函数反而接不上自己的 schema。
 */
function renderRunView(value: {
  runId: string
  name: string
  status: string
  progress: string
  currentStep?: string
  question?: string
  warning?: string
  error?: { code: string; message: string }
}): string {
  const parts = [`${value.name} [${value.runId}]`, `status=${value.status}`, `progress=${value.progress}`]
  if (value.currentStep) parts.push(`current=${value.currentStep}`)
  if (value.question) parts.push(`question=${value.question}`)
  if (value.warning) parts.push(`warning=${value.warning}`)
  if (value.error) parts.push(`error=${value.error.code}: ${value.error.message}`)
  return parts.join(' | ')
}

export function createWorkflowTools(service: AgentWorkflow): ToolDefinition[] {
  const define = defineTool({
    name: 'workflow_define',
    description:
      '定义或更新一个**可持久化**的命名工作流。工作流是数据（有名字、版本、参数、步骤），' +
      '存进 DSH 的存储域，之后可被 workflow_start 反复执行，进程重启也不会丢。' +
      '这与内置的 `workflow` 工具不同：那个是当场写一段脚本扇出子代理，跑完即散，不可恢复。' +
      '同名重复调用会递增版本号；已在运行的实例不受新版本影响。',
    parameters: {
      name: {
        type: 'string',
        required: true,
        description: '工作流名，小写字母开头，只含小写字母、数字、下划线、连字符',
      },
      description: { type: 'string', required: true, description: '这个工作流做什么' },
      steps: {
        type: 'array',
        required: true,
        description: '步骤列表。执行顺序按 dependsOn 计算拓扑序，与书写顺序无关',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true, description: '步骤 id，在本工作流内唯一' },
            kind: {
              type: 'string',
              required: true,
              // 只列**确实有执行器**的类型，避免模型定义出跑不通的工作流。
              enum: ['tool', 'llm', 'human'],
              description:
                'tool=调用已注册工具（input 为 { tool, arguments }）；' +
                'llm=调用模型（input 为 { prompt, system?, provider?, model? }）；' +
                'human=暂停等人输入（input 为 { question }）',
            },
            description: { type: 'string' },
            dependsOn: {
              type: 'array',
              items: { type: 'string' },
              description: '前置步骤 id 列表',
            },
            input: { type: 'json', description: '步骤输入数据，由该步骤类型解释' },
            timeoutMs: { type: 'integer', description: '单步超时（毫秒），覆盖默认值' },
            retry: {
              type: 'object',
              additionalProperties: false,
              description: '重试策略',
              properties: {
                maxAttempts: { type: 'integer', description: '总尝试次数（含首次），1 表示不重试' },
                backoffMs: { type: 'number', description: '退避基数（毫秒）' },
                backoff: { type: 'string', enum: ['fixed', 'exponential'] },
              },
            },
          },
        },
      },
      params: {
        type: 'object',
        additionalProperties: true,
        description: '参数声明表：{ 参数名: { type: "string"|"number"|"boolean", required?, description? } }',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true },
          version: { type: 'integer', required: true },
          stepCount: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: `defined ${value.name} v${value.version} with ${value.stepCount} step(s)` },
      ],
    },
    // 定义只写存储，不执行任何副作用，可以并行
    isConcurrencySafe: () => true,
    async execute(args) {
      const definition = await service.define({
        name: args.name,
        description: args.description,
        steps: args.steps.map((step) => ({
          id: step.id,
          kind: step.kind,
          ...(step.description ? { description: step.description } : {}),
          ...(step.dependsOn ? { dependsOn: step.dependsOn } : {}),
          ...(step.input !== undefined ? { input: step.input } : {}),
          ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
          ...(step.retry ? { retry: step.retry } : {}),
        })),
        // DSL 把 params 声明成自由对象，具体结构在服务端用 zod 校验
        params: (args.params ?? {}) as never,
      })
      return {
        name: definition.name,
        version: definition.version,
        stepCount: definition.steps.length,
      }
    },
  })

  const start = defineTool({
    name: 'workflow_start',
    description:
      '启动一个已定义工作流的一次运行。**默认为后台推进**：立刻返回 runId，' +
      '运行在宿主 job 里继续，用 workflow_status 查看进度。' +
      '需要当场拿到结果时传 `wait: true`，它会一直阻塞到运行结束或暂停在需要人工输入的步骤。' +
      '若状态是 awaiting_input，用 workflow_resume 提交答案让它继续。',
    parameters: {
      name: { type: 'string', required: true, description: '工作流名（workflow_define 定义的）' },
      params: {
        type: 'object',
        additionalProperties: true,
        description: '传给本次运行的参数，需满足定义里的 params 声明',
      },
      wait: {
        type: 'boolean',
        description:
          'true 表示阻塞到运行结束或暂停再返回；默认 false，立刻返回 runId 由后台推进。' +
          '短流程想直接拿结果时用它。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', required: true },
          name: { type: 'string', required: true },
          status: { type: 'string', required: true },
          progress: { type: 'string', required: true },
          currentStep: { type: 'string' },
          question: { type: 'string' },
          warning: { type: 'string' },
          error: {
            type: 'object',
            additionalProperties: false,
            properties: { code: { type: 'string', required: true }, message: { type: 'string', required: true } },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderRunView(value) }],
    },
    // 运行会改变存储状态，且可能占用较久，不进并行组
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      // Agent 的会话 id 用来把这次的 job 归属到会话：完成时宿主会把通知投递回来。
      const agentId = (exec.agent as { id?: unknown } | undefined)?.id
      const view = await service.start(args.name, {
        params: (args.params ?? {}) as Record<string, JsonValue>,
        signal: exec.signal,
        agent: exec.agent,
        ...(typeof agentId === 'string' ? { agentId } : {}),
        ...(args.wait === undefined ? {} : { wait: args.wait }),
      })
      return runViewValue(view)
    },
  })

  const status = defineTool({
    name: 'workflow_status',
    description:
      '读取一次工作流运行的当前状态。只返回当前步骤、进度和错误，不返回完整步骤历史——' +
      '需要细节时看工作流名与 runId，再去存储里查。',
    parameters: {
      runId: { type: 'string', required: true, description: 'workflow_start 返回的 runId' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', required: true },
          name: { type: 'string', required: true },
          status: { type: 'string', required: true },
          progress: { type: 'string', required: true },
          currentStep: { type: 'string' },
          question: { type: 'string' },
          warning: { type: 'string' },
          error: {
            type: 'object',
            additionalProperties: false,
            properties: { code: { type: 'string', required: true }, message: { type: 'string', required: true } },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderRunView(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return runViewValue(await service.status(args.runId))
    },
  })

  const resume = defineTool({
    name: 'workflow_resume',
    description:
      '让一次未结束的运行继续。两种场景：' +
      '1) 运行暂停在 human 步骤（status=awaiting_input）时，把 answer 作为该步骤的输入；' +
      '2) 运行因进程重启而中断（status=interrupted）时，从断点继续（answer 可省略）。' +
      '**默认为后台推进**：立刻返回，运行在宿主 job 里继续，用 workflow_status 查看；传 `wait: true` 则阻塞到再次结束或暂停。' +
      '若被中断的步骤当时正在执行，返回值会带 warning，提示它可能已产生重复副作用。',
    parameters: {
      runId: { type: 'string', required: true },
      answer: { type: 'json', description: 'human 步骤需要的输入；恢复中断运行时通常不需要' },
      wait: {
        type: 'boolean',
        description:
          'true 表示阻塞到运行再次结束或暂停；默认 false，立刻返回由后台推进。' +
          '与 workflow_start 的 wait 语义一致。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', required: true },
          name: { type: 'string', required: true },
          status: { type: 'string', required: true },
          progress: { type: 'string', required: true },
          currentStep: { type: 'string' },
          question: { type: 'string' },
          warning: { type: 'string' },
          error: {
            type: 'object',
            additionalProperties: false,
            properties: { code: { type: 'string', required: true }, message: { type: 'string', required: true } },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderRunView(value) }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const agentId = (exec.agent as { id?: unknown } | undefined)?.id
      const view = await service.resume(args.runId, args.answer, {
        signal: exec.signal,
        agent: exec.agent,
        ...(typeof agentId === 'string' ? { agentId } : {}),
        ...(args.wait === undefined ? {} : { wait: args.wait }),
      })
      return runViewValue(view)
    },
  })

  const cancel = defineTool({
    name: 'workflow_cancel',
    description: '取消一次尚未结束的工作流运行。已完成的运行不受影响，重复调用是安全的。',
    parameters: {
      runId: { type: 'string', required: true },
      reason: { type: 'string', description: '取消原因，会记录在运行的错误信息里' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', required: true },
          name: { type: 'string', required: true },
          status: { type: 'string', required: true },
          progress: { type: 'string', required: true },
          currentStep: { type: 'string' },
          question: { type: 'string' },
          warning: { type: 'string' },
          error: {
            type: 'object',
            additionalProperties: false,
            properties: { code: { type: 'string', required: true }, message: { type: 'string', required: true } },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderRunView(value) }],
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      return runViewValue(await service.cancel(args.runId, args.reason ?? 'cancelled by model'))
    },
  })

  const list = defineTool({
    name: 'workflow_list',
    description:
      '列出已定义的工作流与最近的运行。用来在执行前发现有哪些可复用的工作流，' +
      '或在运行失败后找回它的 runId。',
    parameters: {
      limit: { type: 'integer', description: '返回的运行条数上限，默认 20' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          definitions: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                version: { type: 'integer', required: true },
                description: { type: 'string', required: true },
                stepCount: { type: 'integer', required: true },
              },
            },
          },
          runs: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                runId: { type: 'string', required: true },
                name: { type: 'string', required: true },
                status: { type: 'string', required: true },
                progress: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const definitions = value.definitions
          .map((d) => `- ${d.name} v${d.version} (${d.stepCount} steps): ${d.description}`)
          .join('\n')
        const runs = value.runs.map((r) => `- ${r.runId} ${r.name} ${r.status} ${r.progress}`).join('\n')
        return [
          { type: 'text', text: `definitions:\n${definitions || '(none)'}\nruns:\n${runs || '(none)'}` },
        ]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const definitions = await service.listDefinitions()
      const runs = await service.listRuns(args.limit ?? 20)
      return {
        definitions: definitions.map((d) => ({
          name: d.name,
          version: d.version,
          description: d.description,
          stepCount: d.stepCount,
        })),
        runs: runs.map((r) => ({
          runId: r.runId,
          name: r.name,
          status: r.status,
          progress: r.progress,
        })),
      }
    },
  })

  return [define, start, status, resume, cancel, list]
}

/**
 * 测试公共装配：把 DSH 的存储栈真的挂起来，落在临时目录。
 *
 * 这不是 mock。这个插件最脆弱的地方是「状态迁移 × 持久化」的交互
 * （写链顺序、update 原子性、域打开时序），mock 掉存储就测不到。
 */
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as nativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import * as toolJobs from '@deepseek-ai/dsh-tool-jobs'
import Storage from '@deepseek-ai/dsh-storage'
import * as storageJson from '@deepseek-ai/dsh-storage-json'
import * as storageDomain from '@deepseek-ai/dsh-storage-domain'

import { AgentWorkflow } from '../src/index.ts'
import type { AgentWorkflow as AgentWorkflowService } from '../src/index.ts'

/**
 * 轮询等待某个服务出现。
 *
 * Cordis 的 `ctx.plugin()` 是异步挂载的：调用返回后服务还没注册到 ctx 上，
 * 紧接着读 `ctx.agentWorkflow` 会拿到 undefined。这是真实行为，不是本项目的 bug。
 */
export async function waitFor<T>(
  probe: () => T | undefined,
  label: string,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label} after ${timeoutMs}ms`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

export interface HarnessOptions {
  /** 复用已有的存储目录，用来模拟进程重启。 */
  root?: string
  /** 是否挂载真实的 ctx.tools（依赖 systemPrompt）。默认不挂，工具相关用例才需要。 */
  tools?: boolean
  /** 是否再挂上原生工具执行器，让 ctx.tools.execute() 真的能分发调用。 */
  executor?: boolean
  /** 是否挂载 ctx.jobs（jobs-local），用于验证后台推进。 */
  jobs?: boolean
  /** 覆盖插件配置（如 llmProvider / llmModel）。 */
  config?: Record<string, unknown>
}

export interface Harness {
  readonly ctx: Context
  readonly root: string
  readonly workflow: AgentWorkflowService
}

/**
 * 起一个最小但真实的组合。
 *
 * 传入已有的 `root` 可以模拟「进程重启」：第二个 harness 会从同一份磁盘状态读起。
 */
export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = options.root ?? (await mkdtemp(join(tmpdir(), 'agent-workflow-')))
  const ctx = new Context()
  // ctx.tools 依赖 systemPrompt；两者都挂上，工具注册才会真的发生
  // tool-jobs（后台 job 的 controller 提供者）本身依赖 tools 栈。
  if (options.tools || options.jobs) {
    ctx.plugin(SystemPrompt)
    ctx.plugin(ToolsService)
  }
  if (options.executor) ctx.plugin(nativeToolExecutor)
  if (options.jobs) {
    // jobs-local 只提供注册表；真正让生产方 start() 成功的是 tool-jobs 挂上的
    // controller（否则报 JOB_CONTROLLER_UNAVAILABLE）。
    ctx.plugin(LocalJobRegistry)
    ctx.plugin(toolJobs)
  }
  ctx.plugin(Storage)
  ctx.plugin(storageJson, { root })
  ctx.plugin(storageDomain, { backend: 'json' })
  ctx.plugin(AgentWorkflow, {
    stepTimeoutMs: 5_000,
    domainName: 'agent_workflow',
    reconcileOnStart: true,
    llmProvider: '',
    llmModel: '',
    heartbeatMs: 10_000,
    ownerTimeoutMs: 45_000,
    runRetentionDays: 30,
    maxStepOutputBytes: 65_536,
    ...options.config,
  })

  const workflow = await waitFor(
    () => (ctx as { agentWorkflow?: AgentWorkflowService }).agentWorkflow,
    'ctx.agentWorkflow',
  )
  await workflow.ready
  return { ctx, root, workflow }
}

/** 递归列出所有文件路径。 */
export async function listFiles(root: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) out.push(join(entry.parentPath, entry.name))
  }
  return out
}

/** 读出某条 run 在磁盘上的记录（storage-json 把记录包在 `{ version, record }` 里）。 */
export async function readRunFile(root: string, runId: string): Promise<{
  path: string
  envelope: { version: number; record: Record<string, unknown> }
}> {
  const path = (await listFiles(root)).find((file) => file.includes(runId))
  if (!path) throw new Error(`no persisted record for run ${runId}`)
  const { readFile } = await import('node:fs/promises')
  const envelope = JSON.parse(await readFile(path, 'utf8'))
  return { path, envelope }
}

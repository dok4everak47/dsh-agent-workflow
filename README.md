# agent-workflow

给 DeepSeek Harness 用的**可持久、可恢复、可审计**的命名工作流引擎。

DSH 内置了一个 `workflow` 工具（`ctx.workflowEngine` + `workflow-ptc`），它执行模型当场写出的编排脚本。那个能力明确不做持久化：

> **No journaling or resume** — scripts, child progress, and intermediate values are not checkpointed, so a process restart cannot continue a run.
> —— `packages/workflow/workflow/README.md:127`

本项目补的是另一半：工作流是**数据**（有名字、版本、参数、步骤），一次运行有持久状态，进程被杀掉能续跑，卡在人工确认上能等。

| | 内置 `workflow` 工具 | 本项目 |
|---|---|---|
| 编排来源 | 模型当场写的 JS 脚本 | 命名、版本化、可复用的定义 |
| 生命周期 | 进程内，重启即丢 | 落盘，可 `resume` |
| 人工介入 | 无 | 一等公民 |
| 审计 | 无 | 每步状态、尝试次数、耗时、错误码 |

---

## 安装

本项目是一个 **bundle**（`package.json` 里的 `dsh.bundle.patch` 指向 `cordis.patch.yml`）。

```bash
dsh plugin --profile <profile> add /path/to/dsh-agent-workflow
# 或在 agent 里：plugin_manager install_bundle { target: "/path/to/dsh-agent-workflow" }
```

装好后 `dsh.profile.bundles` 会多一项，Cordis 组合里会插入一行 `agent-workflow`。
卸载/禁用走 `plugin_manager` 的 `set_bundle` / `remove_bundle`，或直接编辑 profile 的 `package.json`。

> 插件代码在宿主进程内运行，与 DSH 同权限。装之前请确认来源可信。

---

**日常怎么用** → [docs/usage.md](./docs/usage.md)（速查：三种步骤、传数据、常见说法、清理）。

## 概念

| 概念 | 说明 |
|---|---|
| **定义 (definition)** | 名字 + 版本 + 参数声明 + 步骤列表。同名重复定义会递增版本 |
| **运行 (run)** | 定义的一次执行实例。**固定**所用定义的版本，所以改定义不会影响在飞的运行 |
| **步骤 (step)** | 有 `id`、`kind`、`dependsOn`、`input`、`retry`、`timeoutMs` |

单步输出超过 `maxStepOutputBytes` 时会被截断成字符串并标记 `truncated`——下游步骤
拿到的是截断后的值。

执行顺序由 `dependsOn` 算出的**拓扑序**决定，与书写顺序无关。定义里出现环、重复 id 或未知依赖，会在写入存储**之前**被拒。

### 运行状态

```
pending ──▶ running ──▶ completed
              │  │
              │  ├──▶ failed
              │  ├──▶ cancelled
              │  └──▶ awaiting_input ──▶ (resume) ──▶ running
              └──▶ interrupted ────────▶ (resume) ──▶ running
```

`completed` / `failed` / `cancelled` 是终态。`awaiting_input` 和 `interrupted` 都可恢复。

---

## 步骤类型

### `tool` — 调用另一个已注册的工具

```json
{ "id": "read-config", "kind": "tool",
  "input": { "tool": "read", "arguments": { "path": "package.json" } } }
```

输出投影顺序：**`value`（工具 output.schema 的规范值）→ `meta` → 拼接文本**。

### `llm` — 调用模型

```json
{ "id": "summarize", "kind": "llm",
  "input": { "prompt": "总结上面的内容", "system": "你是技术编辑",
             "provider": "pi", "model": "deepseek-chat", "temperature": 0.2 } }
```

多轮对话用 `messages`（与 `prompt` 二选一）：

```json
{ "kind": "llm",
  "input": { "messages": [
    { "role": "user", "content": "什么是工作流？" },
    { "role": "assistant", "content": "一种把多步操作固定下来的编排。" },
    { "role": "user", "content": "那它和脚本有什么区别？" }
  ] } }
```

`provider` / `model` 的解析顺序是**步骤 input → 插件配置 `llmProvider`/`llmModel`**。两处都没有会直接报错，而不是猜一个默认模型。

输出是拼接所有 `text-delta` 的纯文本，`reasoning-delta` 不计入。

### `human` — 暂停等人输入

```json
{ "id": "approve", "kind": "human", "input": { "question": "同意继续吗？" } }
```

执行到它时运行置 `awaiting_input` 并**落盘**，进程不占资源。之后用 `workflow_resume({ runId, answer })` 继续，`answer` 成为该步的输出。

---

## 模型可用的工具

| 工具 | 用途 |
|---|---|
| `workflow_define` | 定义或更新工作流（同名递增版本） |
| `workflow_start` | 启动一次运行（默认后台推进，`wait: true` 则阻塞到终态或暂停） |
| `workflow_status` | 读运行状态（有界输出：当前步 + 进度 + 错误） |
| `workflow_resume` | 恢复 `awaiting_input` 或 `interrupted` 的运行（默认后台推进，`wait: true` 阻塞） |
| `workflow_cancel` | 取消未结束的运行 |
| `workflow_list` | 列出定义与最近的运行 |

> 这些工具名都带 `workflow_` 前缀，与内置的 `workflow` 工具（无下划线）并存不冲突。
> 每条工具描述里都写明了与内置能力的区别。

---

## 配置

```yaml
- id: agent-workflow
  name: '@local/dsh-agent-workflow'
  config:
    stepTimeoutMs: 60000        # 单步默认超时，可被步骤自身覆盖
    domainName: agent_workflow  # 存储域名，改它可在同一 profile 里跑隔离实例
    reconcileOnStart: true      # 启动时对账残留的未完成运行
    llmProvider: ''             # llm 步骤默认 provider
    llmModel: ''                # llm 步骤默认 model
    heartbeatMs: 10000          # 活跃运行的心跳间隔
    ownerTimeoutMs: 45000       # 心跳超时就认为持有者已死
    runRetentionDays: 30        # 终态运行保留天数，0 表示不清理
    maxStepOutputBytes: 65536   # 单步输出上限（字节），超出截断，0 表示不限制
```

---

## 存储

数据落在 `~/.dsh/storages/<domainName>/`，`per-record` 布局：

```
agent_workflow/
  defs/<name>.json      # { "version": 1, "record": { ... } }
  runs/<runId>.json
```

> `storage-json` 后端把每条记录包在 `{ version, record }` 信封里，读盘时要解包。

**为什么一条运行一条记录**：`storage-domain` 没有多记录事务，但 `KvTable.update()` 是单文档的原子读-改-写。把一次运行的全部状态收进一条记录，状态迁移就天然是原子的——用分区换事务。

---

## 崩溃恢复

执行顺序是刻意的：

```
1. 先把「我要执行这一步」落盘（status=running, attempt=N）并等待持久化
2. 再执行副作用
3. 再落盘结果并前移 cursor
```

CLI 关停只有 5 秒宽限然后强制退出（`PROCESS_SHUTDOWN_TIMEOUT_MS`），不能指望优雅收尾。所以：

- 进程重启后 `reconcile()` 把「非终态且没人在推」的运行标成 `interrupted`；
- `resume()` 从 `cursor` 继续，**已完成的步骤绝不重跑**；
- 如果被打断的那一步当时正在执行，`resume()` 的返回值带 `warning`，明说它可能已产生重复副作用——这份不确定性交给调用方，而不是假装没事；
- `StepExecution.idempotencyKey`（缺省 `runId:stepId`）可用于下游去重。

---

## 观测

```ts
// 每步的前后拦截（waterfall，可改写输出）
ctx.on('agentWorkflow/step', async (input, next) => {
  const value = await next()
  return value
})

// 运行抵达终态或暂停（不可拦截）
ctx.on('agentWorkflow/run-end', ({ runId, status }) => { /* ... */ })
```

`src/middleware.ts` 是一个可直接参考的观测插件。

---

## 开发

```bash
npm run link:dsh   # 把宿主 DSH 的运行时依赖软链进来（务必先跑；避免装出第二份 cordis）
npm test           # 41 个真实装配测试
npm run typecheck
npm run reload     # 改完源码后让运行中的 DSH 重新加载本插件（不用重启）
```

### 热重载

`npm run reload` 会往当前 profile（`$DSH_PROFILE`）的 `cordis.patch.yml` 末尾写一行标记，
触发一次 profile 重编译；重编译会替换「磁盘上文件已变化」的 `link:` 包——也就是本仓库。
实测可以把**新装或新改的插件直接加载进运行中的进程**，不需要重启。

脚本还会顺带改一下入口文件的 mtime——重编译只替换「磁盘上文件有变化」的插件，
否则只改数据（或什么都没改）时插件不会被替换，内存里的旧状态还会留着。

**不要**改用 HMR 的源码监听（`hmr.config.root` 指向本仓库）：那走模块级替换，
对「以 `.ts` 为入口 + 启动时打开存储域」的插件时序太脆。代码里为此加了
`already-open` 的等待重试和 `ctx.effect` 卸载，但 profile 重编译那条路才是稳的。

替换过程中有几百毫秒工具不可用（旧的已卸载、新的还没注册完），属正常现象。

`link:dsh` 从 `$DSH_INSTALL_DIR`（或 PATH 上的 `dsh`）反推安装根，把宿主已有的
`cordis / storage* / tools / zod` 等软链到本地 `node_modules`。它依赖宿主，所以不要把链接结果提交进仓库。

测试不是 mock：`tests/harness.ts` 会真的挂起 DSH 的存储栈（`storage` + `storage-json` + `storage-domain`），
工具相关用例还会挂 `systemPrompt` + `tools` + 原生工具执行器，全部落在临时目录。

| 文件 | 覆盖 |
|---|---|
| `tests/workflow.test.ts` | 顺序执行、DAG、重试、耗尽、人工暂停、环检测 |
| `tests/recovery.test.ts` | 崩溃恢复、超时、取消、非法恢复 |
| `tests/tools.test.ts` | 工具注册、参数校验、全流程、waterfall |
| `tests/step-tool.test.ts` | `tool` 步骤全链路 |
| `tests/step-llm.test.ts` | `llm` 步骤（用替身 Service，不联网） |
| `tests/bundle.test.ts` | bundle 清单与补丁层的准入校验 |
| `tests/template.test.ts` | 输入插值（params / steps 输出 / 路径 / 缺失引用） |
| `tests/reload.test.ts` | 热替换：反复卸载挂载、域被占用时的等待 |

---

## 已知限制

- **没有并发上限与队列**：同一时刻起多少运行取决于调用方，由 `ctx.jobs` 注册表兜底（`maxConcurrentJobsPerOwner` 之类的限制来自宿主配置，本插件不额外限流）。
- **归属判定依赖心跳，不依赖 job 注册表**：`ctx.jobs` 是进程内的，看不到别的进程，所以运行靠自带租约
  （`owner.pid/host/instance/heartbeatAt`）判断死活。跨主机共享同一存储时只能信任心跳，
  无法真正探活远端进程。

---

## 许可

ISC

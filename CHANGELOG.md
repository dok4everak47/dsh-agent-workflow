# Changelog

## 3.2.0

### 新增

- **`llm` 步骤支持多轮消息**：`input.messages` 接受 `{ role: 'user' | 'assistant', content: string }`
  数组，与 `input.prompt` 二选一（同时给会报 `E_DEF_INVALID`）。助手轮会补上 DSH 要求的
  `id` 与 `source: { kind: 'model', provider, model }`；出现其它角色（如 `tool`）明确拒绝，
  而不是悄悄丢掉。


## 3.1.0

### 新增

- **单步输出上限**（`maxStepOutputBytes`，默认 64 KiB，`0` 关闭）。超出时该步
  `output` 变成截断后的字符串（末尾带 `…[truncated: N bytes omitted]`），并在
  `StepState` 上标 `truncated: true`。

  没有上限时，一个 `bash` 步骤吐几十 MB 就会把 run 记录撑爆，而整条记录每次状态迁移
  都要重写一遍。存储域 2 → 3（`compatibleVersions: [1, 2]`）：v1/v2 记录只是缺
  `truncated` 字段，当前 schema 里是可选，无需迁移。


## 3.0.0

### 破坏性变更

- **`workflow_resume` 默认为后台推进**，与 `workflow_start` 对齐：立刻返回，剩余步骤交给
  `ctx.jobs` 继续。之前它是阻塞到运行再次结束或暂停。

  **迁移**：需要旧语义就传 `wait: true`。两个工具现在共用同一条起跑路径，`wait` 语义一致。

### 修复

- **抢在步骤开始前到来的取消会让运行永久卡住**。`executeStep` 里的中止分支是在
  创建 Promise 时才注册监听器，而信号若已中止就不会再触发一次 `abort` 事件——
  `Promise.race` 于是永远挂着：运行停在 `running`、job 停在 `stopping`，只能重启。

  触发条件很窄但真实：后台模式下 `start` 返回后立刻 kill 就会命中。已修（先判
  `signal.aborted` 再挂监听器），并补了专门的回归用例。


## 2.0.1

### 修复

- **暂停在人工步骤的运行不再被记成 job 失败**。`workflow_start` 的后台 job 结局
  之前只把 `completed` 映射为 `completed`，`awaiting_input` 会落进 `failed` 分支——
  于是宿主发出的完成通知写成「status: failed, awaiting_input」，看起来像出错了。

  人工关卡是「这一轮活干完了」，不是失败。现在 `awaiting_input` 归为 `completed`
  （detail 仍写着 `awaiting_input`），真正的失败才记 `failed`。


## 2.0.0

### 破坏性变更

- **`workflow_start` 默认为后台推进**，立刻返回 `runId`，运行交给 `ctx.jobs` 在后台继续。
  之前它阻塞到运行结束或暂停，分钟级流程会一直占着工具调用。

  **迁移**：需要当场拿结果时传 `wait: true`，行为与 1.x 相同。
  后台模式下用 `workflow_status` 查看进度；带会话归属的 job 完成时宿主会把通知投递回发起它的 agent。

  没有 `ctx.jobs` 的精简组合仍然退回同步推进，只是在这种情况下 `start` 会阻塞。


## 1.3.0

### 新增

- **终态运行保留期清理**。启动时（`ready()` 之后）清一次超过 `runRetentionDays`
  （默认 30 天）的 `completed` / `failed` / `cancelled` 运行。

  之前只有堆积没有回收：`open()` 要把域内全部记录读进内存，用久了启动成本随记录数线性增长。
  非终态运行再老也不删——它们还有恢复的可能。`runRetentionDays: 0` 关闭清理。


## 1.2.0

### 修复

- **多进程共享同一存储时不再互相误伤**。`reconcile()` 原来把所有非终态运行
  （除 `awaiting_input`）都判成中断，一个进程启动就会把另一个进程正在跑的运行标记掉。

  根因：DSH 的 `ctx.jobs` 是**进程内**内存表，看不到别的进程，所以「这条运行还有没有人推」
  不能靠 job 注册表回答。改为让运行自带**归属租约**（`owner: { pid, host, instance, heartbeatAt }`）：

  - 活跃运行每 10s 刷新心跳，45s 没刷新即视为死亡；
  - 同主机上再叠加 `process.kill(pid, 0)` 探活；
  - 同进程内用 `instance` 区分实例，热替换后旧实例的租约立即失效。

  **存储域版本 1 → 2**，`compatibleVersions: [1]`：v1 记录只是缺少 `owner` 字段，
  当前 schema 里它是可选的，旧数据无需迁移即可继续读。


## 1.1.0

### 新增

- **输入插值**：`{{params.<name>}}` / `{{steps.<id>.output[.<path>]}}`。在 executor 之前统一解析，
  所有步骤类型自动获得同一套语义。整体占位符保留 JSON 类型，嵌入字符串时 `JSON.stringify`，
  引用不存在抛 `E_DEF_INVALID`。
  没有它，`llm` 步骤只能从文字描述里猜上游结果——实测出现过模型回答「我没有实际执行这条命令」。
- **`npm run reload`**：改完源码让运行中的 DSH 重新加载，不用重启。走 profile 重编译，
  能加载新装/新改的 `link:` 包。脚本会顺带标记入口文件，保证只改数据时也会重读磁盘。

### 修复

- **`tool` 步骤现在能调用 `bash` / `read` 等宿主工具**。之前从根上下文的 `ctx.tools` 分发，
  而这类工具注册在 Agent 作用域里，会报 `unknown tool "bash"`。改为优先用
  `agent.scope.ctx.tools`，无 agent 时回退。
- **热替换时不再卡在 `already-open`**：新实例 `open()` 撞上旧实例尚未关闭的域时等待重试，
  而不是让整个插件挂载失败。卸载清理改用 `ctx.effect` 注册，让 Cordis 在卸载时等待它。


## 1.0.0

从演示插件重写为可用的工作流引擎。旧版本（0.1.0）只有一个 `hello()` 和一个返回固定字符串的
`run()`，演示 Cordis 的服务注册与依赖注入；它的 `changelog/` 产物描述的是那个已经不复存在的设计。

### 新增

- **持久化工作流定义**：定义是数据（名字、版本、参数、步骤），存进 `ctx.storageDomain`，
  同名重复定义递增版本；运行固定所用版本，改定义不影响在飞的运行。
- **持久化运行状态**：一次运行一条记录，落在 `~/.dsh/storages/agent_workflow/runs/`。
- **DAG 执行**：按 `dependsOn` 计算稳定拓扑序；环、重复 id、未知依赖在写盘前被拒。
- **崩溃恢复**：执行前先落盘意图，重启后 `reconcile()` 标记 `interrupted`，`resume()` 从断点续跑，
  已完成的步骤不重跑。
- **重试 / 超时 / 取消**：`retry.maxAttempts` + 固定或指数退避；`timeoutMs` 覆盖默认值；
  取消优先于失败判定。
- **人工介入**：`human` 步骤落盘暂停在 `awaiting_input`，跨 turn / 跨重启可恢复。
- **三种步骤执行器**：`tool`（调 `ctx.tools.execute`）、`llm`（调 `ctx.llm.stream`）、`human`。
- **6 个模型工具**：`workflow_define` / `_start` / `_status` / `_resume` / `_cancel` / `_list`。
- **可拦截的步骤事件**：`agentWorkflow/step` waterfall，可包裹每步执行；`agentWorkflow/run-end` 通知。
- **bundle 形态**：`package.json` 声明 `dsh.bundle.patch`，可作为 profile 补丁层安装。
- **31 个真实装配测试**：不 mock 存储，真的挂起 `storage` / `storage-json` / `storage-domain`。

### 破坏性变更

- 服务名从 `ctx.workflow` 改为 `ctx.agentWorkflow`，存储域为 `agent_workflow`。
  避开内置的 `ctx.workflowEngine` 与 `workflow` 工具。
- 删除了 `src/consumer.ts`（inject 演示）与 `src/test.ts`（旧的定时器演示）。
- `package.json` 不再有运行时 `dependencies`：所有宿主能力改走 `peerDependencies`，
  避免装出第二份 `@deepseek-ai/cordis` 导致 Service 注册表分裂。

### 修复

- 取消信号现在压过失败判定：调用方取消的运行标记为 `cancelled` 而不是 `failed`。
- `resume()` 的取消传导原本会对任何传入的 signal 无条件 abort，已修正为仅在已中止时传导。
- 存储域的迁移守卫不再在 `update()` 回调里抛异常——后端会把回调抛错视作写入失败，
  `unknown-state` 还会隔离整个域。改成返回原记录 + 标志位，在 `await` 之后判定。

### 已知限制

见 [README](./README.md#已知限制)。

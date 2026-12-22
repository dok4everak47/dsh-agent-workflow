# 日常使用

一句话：**把「多步、要停下来问、可能隔天回来」的流程定义一次，之后一句话调用。**

---

## 三个动作

| 动作 | 你怎么说 | 背后发生了什么 |
|---|---|---|
| **定义一次** | 「定义一个叫 xxx 的工作流，步骤是 A → 停下问我 → B」 | 存进 `~/.dsh/storages/agent_workflow/defs/`，可复用 |
| **调用** | 「跑一遍 xxx」 | 后台起一次 run，立刻拿到 runId，逐步执行、逐部落盘 |
| **干预** | 「xxx 跑到哪了？」「把那个 run 取消」 | 读状态 / 取消 |

定义会**递增版本**，但正在跑的老版本不受影响——改流程不会毁掉在飞的运行。

### 跑起来之后

`workflow_start` / `workflow_resume` **默认后台推进**：调用立刻返回 `runId`，运行在宿主 job 里继续。
所以日常是这样：

```
「跑一遍 repo-check」        →  立刻拿到 runId，状态 pending
（后台自己跑）               →  跑到人工关卡，你收到一条完成通知
「repo-check 现在什么状态」   →  读到 awaiting_input + 要回答的问题
「同意，继续」               →  resume 立刻返回，剩下几步在后台跑
（后台跑完）                 →  再收到一条通知
```

想让某一步**当场等结果**（比如短流程要直接看输出），说「等它跑完再告诉我」，
agent 会给 `wait: true`，那时调用会阻塞到结束或暂停。

---

## 直接能用的：`repo-check`

仓库里已定义好一个日常巡检：

```
typecheck → test → 人工确认 → 模型汇总
```

开口就行：

> 跑一遍 repo-check

跑到人工确认那步会停下，问题里带着两个真实退出码（`{{steps.typecheck.output.exitCode}}`）。
你说「继续」后它立刻返回、在后台把两段输出交给模型，回一句「是否全部通过、失败点在哪」。

**为什么不直接让 agent 跑测试？** 因为这条流程会强制你过目退出码再往下走，
而且每次跑都留一条带时间戳的记录——三个月后能查到「上次绿灯是什么时候」。

---

## 写自己的流程

### 三种步骤

| kind | 做什么 | input 长什么样 |
|---|---|---|
| `tool` | 调任意已注册工具（`bash` / `read` / `write` / `grep` …） | `{ "tool": "bash", "arguments": { "command": "ls" } }` |
| `llm` | 调模型 | `{ "prompt": "…" }` 或 `{ "messages": [{ "role": "user", "content": "…" }, …] }` |
| `human` | 停下等人 | `{ "question": "…" }` |

### 步骤之间传数据

```json
{ "id": "report", "kind": "llm", "dependsOn": ["test"],
  "input": { "prompt": "测试输出：\n{{steps.test.output.stdout.text}}" } }
```

| 形式 | 含义 |
|---|---|
| `{{params.<name>}}` | 运行参数 |
| `{{steps.<id>.output}}` | 上游完整输出 |
| `{{steps.<id>.output.<a>.<b>}}` | 按路径取字段，支持数组下标 `output.stdout.text` |

整体是一个占位符时保留 JSON 类型；嵌在长字符串里时转字符串。**引用不存在会直接报错**，不会静默变空。

### 其它字段

```json
{ "id": "deploy", "kind": "tool", "dependsOn": ["test"],
  "timeoutMs": 120000,
  "retry": { "maxAttempts": 3, "backoffMs": 2000, "backoff": "exponential" } }
```

依赖关系决定执行顺序（拓扑序），**跟书写顺序无关**；有环会在保存前被拒。

单步输出超过 `maxStepOutputBytes`（默认 64 KiB）会被截断成字符串并标记 `truncated`——
下游拿到的是截断后的值。要放宽就调插件的这个配置项。

---

## 常见说法

```
定义一个 release 流程：跑 npm test → 停下来问我 → 跑 git tag
跑一遍 release，等它跑完再告诉我        ← 短流程想要结果时说这句
release 跑到哪了
把 run_abc 取消掉
列出所有工作流和最近的运行
```

---

## 查看与清理

**查看**：直接问 agent「列出工作流和最近的运行」，或看磁盘：

```bash
ls ~/.dsh/storages/agent_workflow/defs/   # 定义
ls ~/.dsh/storages/agent_workflow/runs/   # 运行记录
```

**清理**：目前没有删除工具，直接删文件，然后让插件重读磁盘：

```bash
rm ~/.dsh/storages/agent_workflow/runs/<runId>.json
npm run reload        # 在本仓库里执行
```

> 不 reload 的话服务内存里还留着旧记录，之后可能被写回。

---

## 什么时候别用

- **一次性任务**：定义的成本收不回来，直接说更快
- **探索性任务**：「帮我查一下这个 bug」路径不固定，用不上
- 长流程现在没问题了：`workflow_start` 和 `workflow_resume` 都默认后台推进，跑完再查 `workflow_status`。**想当场看结果**就传 `wait: true`，那时它仍然会占着工具调用

---

## 重启后工作流没丢？

没丢。运行状态落盘在 `~/.dsh/storages/agent_workflow/`，重启后：

- `completed` / `failed` / `cancelled` 原样保留
- 没跑完的会变成 `interrupted`，用 resume 从断点继续，**已完成的步骤不会重跑**
- 人工暂停的保持在 `awaiting_input`，随时可以答

这就是它和内置 `workflow` 工具的根本区别——那个跑完即散。

---

## 改这个插件本身时

```bash
npm test          # 66 个装配测试
npm run reload    # 让运行中的 DSH 重新加载，不用重启
```

`reload` 之后有几秒钟工具不可用（旧的已卸载、新的没注册完），属正常。

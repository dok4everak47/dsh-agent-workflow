# AGENTS.md

本仓库迭代约定。**给在这个仓库里干活的 agent 和人看的操作手册**，不是设计文档
（设计见 [docs/design.md](./docs/design.md)，日常使用见 [docs/usage.md](./docs/usage.md)）。

仓库：`git@github.com:dok4everak47/dsh-agent-workflow.git`
产品：DeepSeek Harness 的**可持久、可恢复**命名工作流引擎（DSH bundle）
当前版本：`3.2.0` · 测试：66 个 · 默认分支：`main`

---

## 0. 四条不可破坏的约束

改动前先读这四条。它们不是风格偏好，是踩过坑之后定下来的：

1. **一次 run 的全部状态变更只走 `runs.update()`**，绝不 `get` → 改 → `put`。
   `storage-domain` 没有多记录事务，单文档原子读-改-写是唯一的原子性来源。
2. **执行副作用之前必须先落盘「我要执行这一步」**。CLI 关停只有 5 秒宽限然后强制退出，
   不能指望优雅收尾；`reconcile()` 靠这条记录才知道断点在哪。
3. **运行必须带归属租约**。`ctx.jobs` 是进程内表，看不到别的进程；`reconcile()` 靠
   `owner.pid/host/instance/heartbeatAt` 判断「还有没有人推」。新建运行和 resume 都要写入租约，
   活跃运行要刷新心跳——漏了会让别的进程把这条 run 标成 interrupted。
4. **源码必须是「可擦除」的 TypeScript**。宿主用裸 Node 加载 `.ts`（原生类型剥离），
   不允许构造函数参数属性、`enum`、`namespace`。用 tsx 跑测试**发现不了**这个问题，
   `tests/bundle.test.ts` 里的裸 Node 加载用例专门守它。

违反任何一条，先停下来改设计，不要在实现里绕。

> 第 3 条的完整判据见 `src/index.ts` 的 `isOwnerAlive()`：心跳超时 → 死；
> 同主机不同 pid → `process.kill(pid, 0)`；同进程不同 instance → 旧实例已死。

---

## 1. 迭代模型：GitHub Flow

```
issue → 短分支 → 小步提交 → PR → 门禁全绿 → squash merge → main → tag（发布时）
```

- **`main` 永远可发布**。合进 `main` 的代码必须 typecheck + 测试全绿。
- **分支短命**（理想 < 1 天，最多 3 天）。合不进来就说明切片太大，拆。
- **一个 PR 只做一件事**。改流程 + 顺手重构 + 升依赖 = 三个 PR。
- **squash merge**，PR 标题即最终提交信息。
- 紧急修复走同一条路，只是可以更小更快——**但门禁一样不能跳**。

### 分支命名

```
feat/<短描述>      新能力
fix/<短描述>       修缺陷
refactor/<短描述>  不改行为
docs/<短描述>      只改文档
chore/<短描述>     依赖、构建、配置
```

例：`feat/job-backed-runs`、`fix/interrupted-run-reconcile`。

---

## 2. 提交规范：Conventional Commits

```
<type>(<scope>): <祈使句，中文或英文均可，不超过 72 字符>

<为什么这么改。故障现象 / 触发条件 / 取舍。不要复述 diff。>
```

| type | 用途 |
|---|---|
| `feat` | 新能力（→ minor） |
| `fix` | 修缺陷（→ patch） |
| `refactor` | 不改外部行为 |
| `perf` | 性能 |
| `test` | 只改测试 |
| `docs` | 只改文档 |
| `chore` | 依赖/构建/配置 |
| `feat!` / `fix!` | 破坏性变更（→ major），正文必须写**迁移方式** |

**scope 用模块名**，取这些之一：

`engine` · `domain` · `service` · `tools` · `template` · `bundle` · `tests` · `docs`

例：

```
fix(tools): 从调用方 Agent 的作用域分发工具

`bash`/`read` 注册在 Agent 作用域，从根上下文的 ctx.tools 分发会报
unknown tool "bash"。改为优先用 agent.scope.ctx.tools，无 agent 时回退。
```

---

## 3. 版本与发布：SemVer

- 版本号只存在于 `package.json`，**与 CHANGELOG 同步改**。
- 破坏性变更 = 服务名/存储域名/步骤 schema/错误码语义变化。这类改动必须在
  CHANGELOG 的「破坏性变更」段落里给出迁移方式。
- **存储域版本**（`src/domain.ts` 的 `defineDomain({ version })`）独立于包版本。
  记录 schema 变更是**存储版本** bump，要用 `compatibleVersions` 声明兼容，不要直接改
  `version` —— 那会让老数据读不出来。

### 发布清单

```bash
# 1. main 上，工作区干净
git status --short          # 必须为空

# 2. 门禁（见 §4）全绿
npm run typecheck && npm test

# 3. 版本 + CHANGELOG
#    package.json version → X.Y.Z
#    CHANGELOG.md 顶部加 "## X.Y.Z" 段落

# 4. 提交、打 tag、推送
git commit -am "chore(release): vX.Y.Z"
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin main --follow-tags
```

---

## 4. 门禁：合并前必须全绿

```bash
npm run link:dsh      # 首次或宿主升级后必须跑；否则解析不到 @deepseek-ai/*
npm run typecheck
npm test              # 66 个用例，含装配/恢复/所有权/后台推进/GC/热替换/bundle 校验
```

**四条硬要求**（缺一不可）：

| 要求 | 由谁守 |
|---|---|
| 类型检查干净 | `npm run typecheck` |
| 全部测试通过 | `npm test` |
| 源码能被**裸 Node** 加载 | `tests/bundle.test.ts` 里的 `spawnSync` 用例 |
| bundle 清单合法（patch 可解析、行指向本包、入口在 `files` 里） | `tests/bundle.test.ts` |

**新增能力的定义（Definition of Done）：**

1. 有测试，且测试**能证明这功能坏了会红**（把实现改坏跑一遍，确认它真的失败）。
2. 涉及 VCS/文件/存储的行为，测试用**临时目录 + 真实装配**，不 mock 存储栈。
3. 同步更新：`README.md`（用户视角）、`docs/design.md`（若改了模型/状态机）、
   `CHANGELOG.md`（用户可感知的变更）。
4. 改动了「已知限制」里的条目，就同步删掉那条限制。

---

## 5. Issue 与标签

提交前先有 issue，除非是「一行修复 + 已有 issue 覆盖」。

**标签**（在 GitHub 仓库 Settings → Labels 建）：

| 标签 | 含义 |
|---|---|
| `bug` | 行为与文档/预期不符 |
| `feat` | 新能力 |
| `breaking` | 会改变现有用户的用法或数据 |
| `engine` `tools` `template` `storage` `bundle` `docs` | 模块 |
| `P0` `P1` `P2` | 优先级（见下方 backlog） |
| `good-first` | 切片清晰、不需要改状态机 |

**issue 必须写清**：现象（怎么复现）、期望、影响范围（哪个步骤/哪个错误码）、
验收标准（一句话，可判断真假）。

---

## 6. 当前 backlog

按优先级排。**每个条目都是可交付的切片，不是一个愿望。**

### P0 — 会让日常使用出事

（暂无。1.3.0 之前的两条——对账误伤与保留期 GC——都已处理。）

### P1 — 把能力补齐

（暂无。P1 的三条——后台推进、单步输出上限、llm 多轮——都已处理。）

### P2 — 已测量，暂不做

**① 6 个工具收敛成 1 个入口** — ❌ 不做

实测（`createWorkflowTools` 编译后的 JSON Schema，2026-12-22）：

| 工具 | description | parameters | 合计字节 |
|---|---|---|---|
| `workflow_define` | 423 | 1620 | 2043 |
| `workflow_start` | 364 | 461 | 825 |
| `workflow_resume` | 525 | 354 | 879 |
| `workflow_cancel` | 107 | 174 | 281 |
| `workflow_status` | 185 | 126 | 311 |
| `workflow_list` | 149 | 115 | 264 |
| **合计** | **1753** | **2850** | **4603 ≈ 1500 tokens** |

收敛成单入口只能省下 5 个小工具的参数表（约 1230 字节），换来的是每个 action 的
required 字段无法再用 JSON Schema 精确表达——参数校验退化。约 300 tokens 的收益
换校验质量，不划算。

顺带试过按「事实只说一次」削减描述重复：只省 103 字节（2%），而且破坏了与内置
`workflow` 工具的区分文案，已回退。**减缓 0.3% 的上下文去换模型选错工具的几率，是坏交易。**

真正该盯的是 `workflow_define.steps` 那 1162 字节（占整个 surface 的 25%）。要动它就得把
嵌套 schema 换成 `type: 'json'` 交给服务端 zod 校验，模型的形状引导随之丢失——等真的
观察到模型写错步骤形状，再做这个交换。

**② `deferLoading`** — ❌ 不适用

`defer_loading` 依赖路由声明 `toolUpdate`（`'addition-only'` / `'in-history'`）。本机只有
`llm-deepseek` 适配器声明它；当前使用的 `llm-pi-ai`（magpie / openai-completions）
没有声明，`toolUpdate` 为 undefined，此时请求发送完整工具列表——加 `deferLoading` 不生效。

---

## 7. Agent 工作约定

### 开工前

1. 读 §0 四条约束，读 `docs/design.md` 里与本次改动相关的章节。
2. 确认 `npm test` 在**干净基线**上是绿的。不绿先修基线，别在红上叠。
3. 确认 `DSH_PROFILE` 和实际进程，再决定动哪个 profile——**曾经对着错误的 profile 排查了 40 分钟**。

### 改动时

- 小步提交，一个提交一件事。
- 改 `src/` 下任何文件后，跑 `npm test`；**不要**只跑新增的那个用例。
- 动存储 schema → 走 §3 的存储版本规则，不要直接改 `version`。
- 动工具定义 → 记得 `workflow_define` 的 `kind` 枚举要和实际注册的执行器一致；
  **不要暴露跑不通的步骤类型**（这条是踩过的）。

### 收尾

- `npm run typecheck && npm test` 全绿。
- 文档三处同步：README（用户）、design.md（设计）、CHANGELOG（变更）。
- PR 描述写「为什么」和「怎么验证的」，不写「改了哪些文件」——diff 自己会说。

### 禁止

- 跳过测试直接合；「反正只有一行」不是理由。
- 在 `update()` 的回调里抛异常（后端会当成写入失败，`unknown-state` 还会隔离整个域）。
- 用构造函数参数属性 / `enum` / `namespace`（见 §0 第 4 条）。
- 为了让测试变绿而放宽断言，或删掉失败用例。
- 未经测量就做「性能优化」。

---

## 8. 常用命令

```bash
npm run link:dsh      # 把宿主 DSH 的运行时依赖软链进来（首次/宿主升级后）
npm test              # 66 个装配测试
npm run typecheck
npm run reload        # 改完源码让运行中的 DSH 重新加载（不重启）

dsh plugin --profile web add /path/to/repo        # 装进 web profile
dsh plugin --profile dsh-tui add /path/to/repo    # 装进 TUI profile
```

存储数据在 `~/.dsh/storages/agent_workflow/`；清理见 `docs/usage.md`。

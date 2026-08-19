// Cordis 是 DeepSeek Harness 底层的插件框架。
// - Context：服务仓库，插件通过 ctx 注册/获取服务、派发事件、注册副作用。
// - Service：具名能力的基类，子类通过 super(ctx, 'name') 把自己挂到 ctx.<name> 上。
import { Context, Service } from "@deepseek-ai/cordis"

// 模块增强（declaration merging）：把 workflow 字段合并进 Cordis 的 Context 接口。
// 这是纯编译期操作，不产生运行时代码；作用是让其他插件写 ctx.workflow 时能通过类型检查。
// 真正在运行时把服务注册到 ctx 上的，是下面构造函数里的 super(ctx, 'workflow')。
declare module '@deepseek-ai/cordis' {
  interface Context {
    workflow: AgentWorkflow
  }
}

/**
 * AgentWorkflow 服务。
 *
 * 继承 Service 后，这个类本身也是一个“类形态插件”（Cordis 支持的三种插件形态之一：
 * 函数、对象、Service 子类）。它既可以直接被 Loader 加载，也可以由别的插件通过
 * ctx.plugin(AgentWorkflow) 挂载。本项目采用后者，见文件末尾的 apply()。
 *
 * 服务名 'workflow' 是全局扁平命名空间里的 key，harness 自身占用了 tools / llm 等
 * 简单名字，自定义服务建议加前缀以免冲突。
 */
export class AgentWorkflow extends Service {
  constructor(ctx: Context) {
    // 第二个参数是服务名：注册成功后，任意插件都能通过 ctx.workflow 拿到本实例。
    // 该注册是一个“可撤销的副作用”，当插件被卸载/热替换时，服务会自动从 ctx 上移除，
    // 所有 inject 了它的插件也会随之卸载并在服务恢复后重新加载。
    super(ctx, 'workflow')
    console.log('[workflow] service mounted')
  }

  [Service.init]() {
    return () => {
      console.log('[workflow] service disposed');
    }

  }

  /** 示例方法：供 inject 了 'workflow' 的其他插件调用。 */
  hello(name: string) {
    return `workflow says: hello, ${name}!`
  }
}

// 插件展示名，用于日志/诊断，可选。
export const name = 'agent-workflow'

/**
 * 插件入口函数。
 *
 * Loader 加载本模块时会调用 apply(ctx)，插件在这里把自己贡献的所有东西注册到 ctx 上。
 * 这里我们把 AgentWorkflow 服务挂载到当前上下文，从而让 ctx.workflow 可用。
 */
export function apply(ctx: Context) {
  ctx.plugin(AgentWorkflow)
  console.log('[workflow] plugin applied')
}

// 默认导出保留为服务类，方便其他场景直接以“类形态插件”加载本模块。
export default AgentWorkflow

// 编程式启动示例：不通过 cordis.yml / Loader，直接 new Context 并手动挂载插件。
// 适合写单测、脚本或在其他宿主里嵌入 Cordis 应用。
//
// 运行：node --import tsx src/test.ts
import { Context } from "@deepseek-ai/cordis";
// 默认导出的是 AgentWorkflow 服务类（类形态插件），可以直接交给 ctx.plugin 挂载。
import workflow from "./index";
// 命名空间导入 consumer 模块：它带有 name / inject / apply 导出，
// 等价于一个“函数形态插件”对象，ctx.plugin 会识别并调用它的 apply。
import * as consumer from "./consumer";

// 根上下文：所有服务和插件都挂载在它之上。
const ctx = new Context()

// 挂载 workflow 服务提供者。它是 Service 子类，Cordis 会实例化并注册到 ctx.workflow。
ctx.plugin(workflow)
// 挂载 consumer。它声明了 inject: ['workflow']，会等 workflow 就绪后执行 apply，
// 因此即使这一行写在 workflow 之后（或调换顺序），也能正确拿到 ctx.workflow。
ctx.plugin(consumer)

setTimeout(() => {
  console.log('\n=== deleting workflow ===');

  ctx.registry.delete(workflow)
}, 3000);

setTimeout(() => {
  console.log('\n=== restore workflow ===');

  ctx.plugin(workflow)
  
}, 6000);

// 演示如何消费别的插件提供的服务（对应 cordis-tutorial 第 3 章）。
import type { Context } from '@deepseek-ai/cordis'

// 插件展示名，用于日志/诊断，可选。
export const name = 'consumer'

// 声明硬依赖：本插件需要 ctx.workflow 就绪才能启动。
// Cordis 会把该插件保持在 PENDING 状态，直到所列出的服务全部存在；
// 之后如果服务被卸载/热替换，本插件也会被自动卸载并在服务恢复后重新加载。
// 因此加载顺序不取决于 cordis.yml 中的排列，而取决于这里的 inject。
//
// `as const` 是为了让 Cordis 的类型推断拿到精确的字符串字面量元组，
// 从而在 apply 内对 ctx.workflow 做类型收窄。
export const inject = ['workflow'] as const

/**
 * 插件入口。
 *
 * 因为上面声明了 inject: ['workflow']，进入这里时 ctx.workflow 一定可用，
 * 无需再做空值判断。可选依赖则不应写进 inject，而应在使用处用 ctx.get('xxx') 探测。
 */
export const apply = (ctx: Context) => {
  // 顶部已导出 inject = ['workflow']，进入这里时 ctx.workflow 一定可用，直接使用即可。
  // 注意：ctx.inject(deps, callback) 是 ctx.plugin({ inject, apply }) 的简写，
  // 需要同时传入依赖列表和回调两个参数，并不支持 .ready() 链式写法。
  console.log('[consumer] applied');

  const result = ctx.workflow.hello('DeepSeek');
  console.log('[consumer], result:', result);

  return () => {
    console.log('[consumer] disposed');

  };

};


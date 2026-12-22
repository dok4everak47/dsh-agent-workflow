/** 工作流里流转的 JSON 值，以及携带稳定错误码的错误。 @module */

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue }

/**
 * 携带稳定错误码的错误。工具层会把这些码原样回给模型。
 *
 * 这里刻意不用构造函数参数属性（`constructor(readonly code: string, ...)`）：
 * 那是 TypeScript 的**不可擦除**语法，而本 bundle 以 `.ts` 源码为入口由宿主的
 * Node 直接加载（Node 24 的原生类型剥离只支持可擦除语法）。用了它会让插件在
 * 真实 profile 里加载失败——本地 tsx 测试却完全发现不了。
 */
export class WorkflowError extends Error {
  readonly code: string
  readonly detail?: JsonValue

  constructor(code: string, message: string, detail?: JsonValue) {
    super(message)
    this.name = 'WorkflowError'
    this.code = code
    this.detail = detail
  }
}

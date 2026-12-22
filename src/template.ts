/**
 * 步骤输入里的变量插值。
 *
 * 支持的两种形式（与 docs/design.md §15 一致，刻意保持极小）：
 *
 *   {{params.<name>}}                      运行参数
 *   {{steps.<stepId>.output}}              上游步骤的完整输出
 *   {{steps.<stepId>.output.<a>.<b>}}      按路径取上游输出里的字段
 *
 * 规则：
 * - 字符串**整体**就是一个占位符时，替换成原始值（保留 JSON 类型，可用于 object/number）；
 * - 占位符嵌在更长的字符串里时，替换成它的字符串形式（非字符串值走 JSON.stringify）；
 * - 解析不到就抛 `E_DEF_INVALID`，不静默变成空串——静默失败会让步骤拿到错误的输入继续跑。
 *
 * 这里**不做**表达式求值、不做函数调用、不读运行环境：只做路径查找。
 */
import { WorkflowError, type JsonValue } from './engine.ts'

export interface TemplateScope {
  readonly params: Record<string, JsonValue>
  readonly outputs: Readonly<Record<string, JsonValue>>
}

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g
const ENTIRE_PLACEHOLDER = /^\{\{\s*([A-Za-z0-9_.]+)\s*\}\}$/

interface Lookup {
  readonly found: boolean
  readonly value: JsonValue | undefined
}

function lookupPath(root: JsonValue | undefined, segments: readonly string[]): Lookup {
  let current: JsonValue | undefined = root
  for (const segment of segments) {
    if (current === null || typeof current !== 'object') return { found: false, value: undefined }
    if (Array.isArray(current)) {
      const index = Number(segment)
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return { found: false, value: undefined }
      }
      current = current[index]
      continue
    }
    if (!Object.hasOwn(current, segment)) return { found: false, value: undefined }
    current = (current as Record<string, JsonValue>)[segment]
  }
  return { found: true, value: current }
}

function resolveExpression(expression: string, scope: TemplateScope): Lookup {
  const segments = expression.split('.')

  if (segments[0] === 'params') {
    return lookupPath(scope.params as JsonValue, segments.slice(1))
  }

  if (segments[0] === 'steps' && segments[2] === 'output') {
    const stepId = segments[1] as string
    if (!Object.hasOwn(scope.outputs, stepId)) return { found: false, value: undefined }
    if (segments.length === 3) return { found: true, value: scope.outputs[stepId] }
    return lookupPath(scope.outputs[stepId], segments.slice(3))
  }

  return { found: false, value: undefined }
}

function stringify(value: JsonValue | undefined): string {
  if (value === undefined) return ''
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/** 把一个字符串里的占位符替换掉。 */
function resolveString(text: string, scope: TemplateScope): JsonValue {
  const entire = ENTIRE_PLACEHOLDER.exec(text)
  if (entire) {
    const lookup = resolveExpression(entire[1] as string, scope)
    if (!lookup.found) {
      throw new WorkflowError('E_DEF_INVALID', `input references "${entire[1]}" which is not available`)
    }
    return lookup.value ?? null
  }

  return text.replace(PLACEHOLDER, (_match, expression: string) => {
    const lookup = resolveExpression(expression, scope)
    if (!lookup.found) {
      throw new WorkflowError('E_DEF_INVALID', `input references "${expression}" which is not available`)
    }
    return stringify(lookup.value)
  })
}

/** 递归解析一份输入数据里的所有占位符。 */
export function resolveInput(input: JsonValue, scope: TemplateScope): JsonValue {
  if (typeof input === 'string') return resolveString(input, scope)
  if (Array.isArray(input)) return input.map((item) => resolveInput(item, scope))
  if (input !== null && typeof input === 'object') {
    const out: Record<string, JsonValue> = {}
    for (const [key, value] of Object.entries(input)) out[key] = resolveInput(value, scope)
    return out
  }
  return input
}

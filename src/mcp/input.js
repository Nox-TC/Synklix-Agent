// Validate the schema subset advertised by tools/list, without coercing values.
export function matches(schema, value) {
  const { type } = schema
  if (Array.isArray(type)) return type.some((t) => matches({ ...schema, type: t }, value))
  if (schema.enum && !schema.enum.includes(value)) return false
  switch (type) {
    case undefined:
      return true
    case 'string':
    case 'boolean':
      return typeof value === type
    case 'integer':
    case 'number':
      return (
        (type === 'integer' ? Number.isSafeInteger(value) : Number.isFinite(value)) &&
        (schema.minimum === undefined || value >= schema.minimum) &&
        (schema.maximum === undefined || value <= schema.maximum) &&
        (schema.exclusiveMinimum === undefined || value > schema.exclusiveMinimum)
      )
    case 'array':
      return (
        Array.isArray(value) &&
        (schema.minItems === undefined || value.length >= schema.minItems) &&
        (schema.maxItems === undefined || value.length <= schema.maxItems) &&
        (!schema.items || value.every((item) => matches(schema.items, item)))
      )
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
      const { required = [], properties = {}, additionalProperties = true } = schema
      if (!required.every((key) => Object.hasOwn(value, key))) return false
      for (const key of Object.keys(value)) {
        const rule = Object.hasOwn(properties, key) ? properties[key] : additionalProperties
        if (rule !== true && (!rule || !matches(rule, value[key]))) return false
      }
      return true
    }
    default:
      return false
  }
}

// Keep at most one frame, including an optional CR. A null result signals one
// oversized request. Drain its remaining bytes through LF without parsing them.
export async function* readFrames(input, limit = 1024 * 1024) {
  const buffer = Buffer.allocUnsafe(limit + 1)
  let size = 0
  let dropping = false
  const frame = () => buffer.toString('utf8', 0, size - (buffer[size - 1] === 13 ? 1 : 0))
  for await (const chunk of input) {
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start)
      const end = newline === -1 ? chunk.length : newline
      if (!dropping) {
        const length = size + end - start
        if (length <= buffer.length) chunk.copy(buffer, size, start, end)
        if (length > buffer.length || (length > limit && buffer[limit] !== 13)) {
          dropping = true
          yield null
        } else size = length
      }
      if (newline === -1) break
      if (!dropping) yield frame()
      dropping = false
      size = 0
      start = end + 1
    }
  }
  if (!dropping && size) yield frame()
}

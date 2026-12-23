// A minimal JSON Schema 2020-12 validator for the keywords used in the snapshot schemas:
// type, const, anyOf, $ref (#/$defs/...), required, properties, additionalProperties: false,
// items, prefixItems, minItems, maxItems, minimum, maximum, pattern. Test support only.
// It is an independent structural oracle for snapshots; resumeInspect checks more invariants.
export function validate(schema, value, root = schema) {
  if (schema.$ref !== undefined) {
    const name = schema.$ref.replace('#/$defs/', '')
    return validate(root.$defs[name], value, root)
  }
  if (schema.anyOf !== undefined && !schema.anyOf.some(s => validate(s, value, root))) return false
  if (Object.hasOwn(schema, 'const') && JSON.stringify(schema.const) !== JSON.stringify(value)) return false
  if (schema.type !== undefined && !hasType(schema.type, value)) return false
  if (typeof value === 'string' && schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value))
    return false
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return false
    if (schema.maximum !== undefined && value > schema.maximum) return false
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return false
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return false
    const prefix = schema.prefixItems ?? []
    for (let i = 0; i < value.length; i++) {
      const itemSchema = i < prefix.length ? prefix[i] : schema.items
      if (itemSchema !== undefined && !validate(itemSchema, value[i], root)) return false
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) return false
    for (const [key, item] of Object.entries(value)) {
      const propertySchema = schema.properties !== undefined && Object.hasOwn(schema.properties, key)
        ? schema.properties[key] : undefined
      if (propertySchema === undefined) {
        if (schema.additionalProperties === false) return false
      } else if (!validate(propertySchema, item, root)) return false
    }
  }
  return true
}

function hasType(type, value) {
  switch (type) {
    case 'null': return value === null
    case 'string': return typeof value === 'string'
    case 'boolean': return typeof value === 'boolean'
    case 'integer': return Number.isInteger(value)
    case 'array': return Array.isArray(value)
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value)
    default: throw new Error(`unsupported type ${type}`)
  }
}

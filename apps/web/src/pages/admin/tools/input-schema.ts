import type { ToolInputSchema } from '@aime/shared/tools';

export type Schema = ToolInputSchema | boolean;
export type Values = Record<string, unknown>;

export function schemaObject(schema: Schema): ToolInputSchema {
  return typeof schema === 'object' ? schema : {};
}

export function fieldKind(schema: ToolInputSchema) {
  if (schema.$ref || schema.anyOf || schema.oneOf || schema.allOf)
    return 'json';
  if (
    Object.hasOwn(schema, 'const') ||
    schema.enum ||
    schema.type === 'boolean'
  )
    return 'choice';
  if (
    schema.type === 'object' &&
    (Object.keys(schema.properties ?? {}).length ||
      schema.additionalProperties === false)
  )
    return 'object';
  if (schema.type === 'array' && schema.items && !Array.isArray(schema.items))
    return 'array';
  if (
    schema.type === 'string' ||
    schema.type === 'number' ||
    schema.type === 'integer'
  )
    return schema.type;
  return 'json';
}

export function initialValue(node: Schema): unknown {
  const schema = schemaObject(node);
  if (Object.hasOwn(schema, 'default')) return schema.default;
  if (Object.hasOwn(schema, 'const')) return schema.const;
  if (fieldKind(schema) === 'array') return [];
  if (fieldKind(schema) !== 'object') return undefined;
  const entries = Object.entries(schema.properties ?? {}).flatMap(
    ([name, child]) => {
      if (
        !schema.required?.includes(name) &&
        !Object.hasOwn(schemaObject(child), 'default')
      )
        return [];
      const value = initialValue(child);
      return value === undefined ? [] : [[name, value]];
    },
  );
  return Object.fromEntries(entries);
}

export function initialToolInput(schema: ToolInputSchema): Values {
  return (initialValue(schema) as Values | undefined) ?? {};
}

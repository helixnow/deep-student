/**
 * 从 Zod props schema 提取 prompt 可读字段摘要（registry ↔ prompt 同步）
 *
 * 采用结构化 duck-typing 读取 Zod v4 schema 的 `def.type` / `_zod.def.type` / `shape` / `options`，
 * 避免在仅读取注册表结构或校验骨架类型名时将 180KB+ `zod` 运行时静态拉入首屏入口包。
 */

import type { z } from 'zod';

type ZodLikeSchema = z.ZodType & {
  type?: string;
  def?: {
    type?: string;
    innerType?: z.ZodType;
    schema?: z.ZodType;
    options?: z.ZodType[] | string[];
    element?: z.ZodType;
    entries?: Record<string, string>;
  };
  _zod?: {
    def?: {
      type?: string;
      innerType?: z.ZodType;
      schema?: z.ZodType;
      options?: z.ZodType[] | string[];
      element?: z.ZodType;
      entries?: Record<string, string>;
    };
  };
  _def?: {
    typeName?: string;
    innerType?: z.ZodType;
    schema?: z.ZodType;
  };
  unwrap?: () => z.ZodType;
  innerType?: () => z.ZodType;
  options?: unknown[];
  element?: z.ZodType;
  shape?: Record<string, z.ZodType>;
};

function getSchemaKind(schema: z.ZodType): string | undefined {
  const s = schema as ZodLikeSchema;
  return s.def?.type ?? s._zod?.def?.type ?? s.type;
}

function unwrapSchema(schema: z.ZodType): z.ZodType {
  const s = schema as ZodLikeSchema;
  const kind = getSchemaKind(schema);
  if (kind === 'optional' || kind === 'default' || kind === 'nullable') {
    if (typeof s.unwrap === 'function') {
      return unwrapSchema(s.unwrap());
    }
  }

  if (kind !== 'object') {
    if (typeof s.unwrap === 'function') {
      try {
        const inner = s.unwrap();
        if (inner && inner !== schema) return unwrapSchema(inner);
      } catch {
        /* ignore wrapper without unwrap */
      }
    }
    const inner = s.def?.innerType ?? s.def?.schema
      ?? s._zod?.def?.innerType ?? s._zod?.def?.schema
      ?? s._def?.innerType ?? s._def?.schema;
    if (inner && inner !== schema) {
      return unwrapSchema(inner);
    }
  }
  return schema;
}

function isOptionalLike(schema: z.ZodType): boolean {
  const kind = getSchemaKind(schema);
  return (
    kind === 'optional' ||
    kind === 'default' ||
    schema.safeParse(undefined).success
  );
}

function describeType(schema: z.ZodType, depth: number): string {
  const unwrapped = unwrapSchema(schema) as ZodLikeSchema;
  const kind = getSchemaKind(unwrapped);

  if (kind === 'enum') {
    const opts = Array.isArray(unwrapped.options)
      ? unwrapped.options
      : unwrapped.def?.entries
        ? Object.values(unwrapped.def.entries)
        : [];
    return opts.map(String).join('|');
  }
  if (kind === 'number' || kind === 'int') {
    return 'number';
  }
  if (kind === 'boolean') {
    return 'boolean';
  }
  if (kind === 'string') {
    return 'string';
  }
  if (kind === 'array') {
    const elem = (unwrapped.element ?? unwrapped.def?.element ?? unwrapped._zod?.def?.element) as z.ZodType | undefined;
    const itemHint = elem ? describeType(elem, depth + 1) : 'unknown';
    return itemHint.startsWith('{') ? `[${itemHint}]` : `${itemHint}[]`;
  }
  if (kind === 'object' && unwrapped.shape) {
    if (depth >= 2) return 'object';
    return objectHint(unwrapped, depth);
  }
  if (kind === 'union') {
    const opts = (unwrapped.options ?? unwrapped.def?.options ?? unwrapped._zod?.def?.options ?? []) as z.ZodType[];
    return opts.map((option) => describeType(option, depth + 1)).join('|');
  }
  return 'object';
}

function objectHint(schema: ZodLikeSchema, depth: number): string {
  const shape = schema.shape ?? {};
  const entries = Object.entries(shape).map(([key, fieldSchema]) => {
    const field = fieldSchema as z.ZodType;
    const optionalMark = isOptionalLike(field) ? '?' : '';
    const typeHint = describeType(field, depth + 1);
    return `${key}${optionalMark}: ${typeHint}`;
  });
  return `{ ${entries.join(', ')} }`;
}

/** 将 props schema 转为 prompt 字段摘要，如 `{ title: string, value: number, trend?: up|down|neutral }` */
export function schemaToPromptHint(schema: z.ZodType): string {
  const unwrapped = unwrapSchema(schema) as ZodLikeSchema;
  if (getSchemaKind(unwrapped) !== 'object' || !unwrapped.shape) {
    return describeType(schema, 0);
  }
  return objectHint(unwrapped, 0);
}

import { AppError, CommandError } from '../../kernel/error-model.ts';
import { rustTrim } from '../util/portable.ts';

export type CommandArgPrimitiveType =
  | 'string'
  | 'nonEmptyString'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'object'
  | 'array'
  | 'string[]';

export interface CommandArgFieldSpec {
  type: CommandArgPrimitiveType;
  optional?: boolean;
  nullable?: boolean;
  min?: number;
}

export type CommandArgSchema = Record<string, CommandArgFieldSpec>;

/**
 * Runtime IPC write-command argument validation.
 * Rejects malformed/null/wrong-type payloads with structured AppError.validation
 * (containing INVALID_ARGUMENT marker) before mutating SQLite or filesystem state.
 */
export function invalidArgumentError(command: string, detail: string): CommandError {
  return new CommandError(AppError.validation(`INVALID_ARGUMENT [${command}]: ${detail}`));
}

function validateFieldSpec(command: string, field: string, value: unknown, spec: CommandArgFieldSpec): void {
  if (value === undefined) {
    if (spec.optional) return;
    throw invalidArgumentError(command, `'${field}' is required`);
  }
  if (value === null) {
    if (spec.nullable) return;
    throw invalidArgumentError(command, `'${field}' cannot be null`);
  }
  switch (spec.type) {
    case 'string':
      if (typeof value !== 'string') {
        throw invalidArgumentError(command, `'${field}' must be a string`);
      }
      break;
    case 'nonEmptyString':
      if (typeof value !== 'string' || rustTrim(value) === '') {
        throw invalidArgumentError(command, `'${field}' must be a non-empty string`);
      }
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw invalidArgumentError(command, `'${field}' must be a finite number`);
      }
      if (spec.min !== undefined && value < spec.min) {
        throw invalidArgumentError(command, `'${field}' must be >= ${spec.min}`);
      }
      break;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw invalidArgumentError(command, `'${field}' must be an integer`);
      }
      if (spec.min !== undefined && value < spec.min) {
        throw invalidArgumentError(command, `'${field}' must be >= ${spec.min}`);
      }
      break;
    case 'boolean':
      if (typeof value !== 'boolean') {
        throw invalidArgumentError(command, `'${field}' must be a boolean`);
      }
      break;
    case 'object':
      if (typeof value !== 'object' || Array.isArray(value)) {
        throw invalidArgumentError(command, `'${field}' must be an object`);
      }
      break;
    case 'array':
      if (!Array.isArray(value)) {
        throw invalidArgumentError(command, `'${field}' must be an array`);
      }
      break;
    case 'string[]':
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
        throw invalidArgumentError(command, `'${field}' must be an array of strings`);
      }
      break;
  }
}

export function validateCommandArgs<T>(
  command: string,
  rawArgs: unknown,
  validator: (args: Record<string, unknown>) => T,
): T;
export function validateCommandArgs<T = Record<string, unknown>>(
  command: string,
  rawArgs: unknown,
  schema: CommandArgSchema,
): T;
export function validateCommandArgs<T>(
  command: string,
  rawArgs: unknown,
  validatorOrSchema: ((args: Record<string, unknown>) => T) | CommandArgSchema,
): T {
  if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
    throw invalidArgumentError(command, 'command payload must be a non-null JSON object');
  }
  const record = rawArgs as Record<string, unknown>;
  if (typeof validatorOrSchema === 'function') {
    return validatorOrSchema(record);
  }
  for (const [field, spec] of Object.entries(validatorOrSchema)) {
    validateFieldSpec(command, field, record[field], spec);
  }
  return record as unknown as T;
}

export function assertPlainObject(
  command: string,
  value: unknown,
  field: string,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidArgumentError(command, `'${field}' must be an object`);
  }
  return value as Record<string, unknown>;
}

export function assertNonEmptyString(
  command: string,
  value: unknown,
  field: string,
): string {
  if (typeof value !== 'string' || rustTrim(value) === '') {
    throw invalidArgumentError(command, `'${field}' must be a non-empty string`);
  }
  return value;
}

export function assertString(
  command: string,
  value: unknown,
  field: string,
): string {
  if (typeof value !== 'string') {
    throw invalidArgumentError(command, `'${field}' must be a string`);
  }
  return value;
}

export function assertBoolean(
  command: string,
  value: unknown,
  field: string,
): boolean {
  if (typeof value !== 'boolean') {
    throw invalidArgumentError(command, `'${field}' must be a boolean`);
  }
  return value;
}

export function assertStringList(
  command: string,
  value: unknown,
  field: string,
  options: { nonEmpty?: boolean } = {},
): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw invalidArgumentError(command, `'${field}' must be an array of strings`);
  }
  if (options.nonEmpty && value.length === 0) {
    throw invalidArgumentError(command, `'${field}' must not be empty`);
  }
  return value as string[];
}

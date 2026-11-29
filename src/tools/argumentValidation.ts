import { isDeepStrictEqual } from 'node:util';
import type { ParameterSchema } from './toolSelfRepair.js';

/** Validate canonical arguments before execution, without inventing missing values. */
export function validateToolArguments(value: unknown, schema?: ParameterSchema): string[] {
  const budget = { remaining: 10_000, exhausted: false };
  const result = validateAtDepth(value, schema, 0, budget);
  return budget.exhausted ? ['arguments exceeds maximum validation work'] : result;
}

function validateAtDepth(value: unknown, schema: ParameterSchema | undefined, initialDepth: number, budget: { remaining: number; exhausted: boolean }): string[] {
  const errors: string[] = [];
  const visit = (item: unknown, node: ParameterSchema, at: string, depth: number): void => {
    if (errors.length >= 12) return;
    if (budget.remaining <= 0) {
      budget.exhausted = true;
      return;
    }
    budget.remaining--;
    if (depth > 32) {
      errors.push(`${at} exceeds maximum schema depth`);
      return;
    }
    for (const keyword of ['anyOf', 'oneOf'] as const) {
      const variants = node[keyword];
      if (Array.isArray(variants) && variants.length > 0) {
        let matches = 0;
        for (const variant of variants) {
          if (budget.exhausted) break;
          if (variant && typeof variant === 'object' && validateAtDepth(item, variant as ParameterSchema, depth + 1, budget).length === 0) {
            matches++;
            if (keyword === 'anyOf' || matches > 1) break;
          }
        }
        if (budget.exhausted) return;
        if (matches === 0 || (keyword === 'oneOf' && matches !== 1)) {
          errors.push(`${at} does not satisfy ${keyword}`);
          return;
        }
      }
    }
    const types = Array.isArray(node.type) ? node.type : node.type ? [node.type] : [];
    const hasType = (type: string): boolean => {
      switch (type) {
        case 'null': return item === null;
        case 'object': return item !== null && typeof item === 'object' && !Array.isArray(item);
        case 'array': return Array.isArray(item);
        case 'integer': return typeof item === 'number' && Number.isSafeInteger(item);
        case 'number': return typeof item === 'number' && Number.isFinite(item);
        case 'string': case 'boolean': return typeof item === type;
        default: return true; // Unknown dialect constraints remain the tool's responsibility.
      }
    };
    if (types.length && !types.some(hasType)) { errors.push(`${at} must be ${types.join(' or ')}`); return; }
    if (Array.isArray(node.enum) && !node.enum.some(entry => entry === item || isDeepStrictEqual(entry, item))) {
      errors.push(`${at} must be one of ${JSON.stringify(node.enum)}`);
    }
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      for (const required of node.required || []) {
        if (errors.length >= 12) break;
        if (!Object.hasOwn(record, required) || record[required] === undefined) errors.push(`${at}.${required} is required`);
      }
      for (const [key, child] of Object.entries(node.properties || {})) {
        if (Object.hasOwn(record, key) && record[key] !== undefined) visit(record[key], child, `${at}.${key}`, depth + 1);
      }
    }
    if (Array.isArray(item) && node.items && !Array.isArray(node.items)) {
      item.forEach((entry, index) => visit(entry, node.items!, `${at}[${index}]`, depth + 1));
    }
  };
  if (schema) visit(value, schema, 'arguments', initialDepth);
  return errors;
}

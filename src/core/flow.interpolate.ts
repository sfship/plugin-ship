/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { Evaluator, Lexer, Parser, data, type Expr } from '@actions/expressions';

/** Context names an expression may reference. */
export const EXPRESSION_CONTEXTS = ['params', 'steps', 'config', 'flow'];

/** Matches each `${{ expression }}` token within a string. */
const TOKEN = /\$\{\{([\s\S]*?)\}\}/g;

const compiled = new Map<string, Expr>();

/**
 * Parses a GitHub Actions expression, caching the result.
 *
 * @throws If the expression is malformed or references an unknown context or function.
 */
export function compileExpression(source: string): Expr {
  let expr = compiled.get(source);
  if (!expr) {
    expr = new Parser(new Lexer(source).lex().tokens, EXPRESSION_CONTEXTS, []).parse();
    compiled.set(source, expr);
  }
  return expr;
}

function evaluate(source: string, context: Record<string, unknown>): data.ExpressionData {
  const full = { ...Object.fromEntries(EXPRESSION_CONTEXTS.map((name) => [name, {}])), ...context };
  const dictionary = JSON.parse(JSON.stringify(full), data.reviver) as data.Dictionary;
  return new Evaluator(compileExpression(source), dictionary).evaluate();
}

function problemWith(source: string): string | undefined {
  try {
    compileExpression(source);
    return undefined;
  } catch (err) {
    return `Invalid expression "${source.trim()}": ${(err as Error).message}`;
  }
}

export type ExpressionProblem = { path: string[]; message: string };

/** Parses every `${{ }}` token in `value`, recursing into objects, and reports any that fail. */
export function findInvalidExpressions(value: unknown, path: string[] = []): ExpressionProblem[] {
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => findInvalidExpressions(v, [...path, k]));
  }
  if (typeof value !== 'string') return [];
  return [...value.matchAll(TOKEN)].flatMap(([, source]) => {
    const message = problemWith(source);
    return message ? [{ path, message }] : [];
  });
}

/** An `if:` condition is one expression, with or without the `${{ }}` wrapper. */
function conditionSource(condition: string): string {
  const matches = [...condition.matchAll(TOKEN)];
  return matches.length === 1 && matches[0][0] === condition.trim() ? matches[0][1] : condition;
}

/** Reports why an `if:` condition can't be parsed, or `undefined` if it can. */
export function findInvalidCondition(condition: string): string | undefined {
  return problemWith(conditionSource(condition));
}

/** Evaluates an `if:` condition against `context`. */
export function evaluateCondition(condition: string, context: Record<string, unknown>): boolean {
  return Boolean(JSON.parse(JSON.stringify(evaluate(conditionSource(condition), context), data.replacer)) as unknown);
}

/**
 * If `value` is exactly one `${{ }}` token, evaluates it against `context`,
 * yielding `null` for a missing value. Returns `undefined` when `value` is not
 * a single token, so callers can treat it as a literal or interpolate it.
 */
export function resolvePureToken(value: string, context: Record<string, unknown>): unknown {
  const matches = [...value.matchAll(TOKEN)];
  if (matches.length !== 1 || matches[0][0] !== value) return undefined;
  return JSON.parse(JSON.stringify(evaluate(matches[0][1], context), data.replacer)) as unknown;
}

/**
 * Interpolates `${{ }}` tokens in a value. Non-string values are returned
 * unchanged; plain objects are interpolated recursively. A single token
 * resolves to the evaluated value (or `null`); tokens embedded in surrounding
 * text are converted to strings, with `null` becoming an empty string.
 */
export function interpolate(value: unknown, context: Record<string, unknown>): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, interpolate(v, context)])
    );
  }
  if (typeof value !== 'string') return value;

  const resolved = resolvePureToken(value, context);
  if (resolved !== undefined) return resolved;

  return value.replace(TOKEN, (_match, source: string) => evaluate(source, context).coerceString());
}

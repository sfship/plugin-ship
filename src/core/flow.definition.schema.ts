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

/* c8 ignore start */
import { z } from 'zod';
import { ParamDefinitionSchema, ParamValueSchema } from './task.param.schema.js';
import { findInvalidExpressions } from './flow.interpolate.js';

/** A scalar value or null that a condition can compare against. */
const FlowStepConditionValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

/** Condition used in `if` / `if-not` step fields. Resolves a `${{ }}` token and optionally compares it to a value. */
const FlowStepConditionSchema = z
  .object({
    value: z.string().describe('A `${{ }}` expression to evaluate.'),
    equals: FlowStepConditionValueSchema.optional().describe(
      'Value to compare against. When omitted, the condition checks truthiness.'
    ),
  })
  .strict();

/** A single step within a flow definition. */
const FlowStepSchema = z
  .object({
    task: z.string().describe('The task to execute, e.g. "util/log" or "org/create/scratch".'),
    params: z.record(z.string(), ParamValueSchema).optional().describe('Parameters passed to the task.'),
    if: FlowStepConditionSchema.optional().describe('Run step if condition is truthy (or equals a value).'),
    'if-not': FlowStepConditionSchema.optional().describe('Run step if condition is falsy (or equals a value).'),
    'ignore-failure': z
      .boolean()
      .optional()
      .describe('Continue the flow if this step fails, storing failure state in step outputs.'),
  })
  .refine((s) => !(s.if && s['if-not']), { message: 'A step cannot have both "if" and "if-not"' })
  .superRefine((s, ctx) => {
    const expressions = { params: s.params, if: s.if?.value, 'if-not': s['if-not']?.value };
    for (const { path, message } of findInvalidExpressions(expressions)) {
      ctx.addIssue({ code: 'custom', path, message });
    }
  });

/** Defines a named flow: its accepted params and the ordered steps to execute. */
export const FlowDefinitionSchema = z
  .object({
    description: z.string().optional().describe('Human-readable description of what this flow does.'),
    params: z
      .array(ParamDefinitionSchema)
      .optional()
      .describe('Params this flow accepts, passed as `--param key=value` CLI flags when invoking the flow.'),
    steps: z
      .record(z.string(), FlowStepSchema)
      .describe('Named steps to execute in definition order. The key is the step ID, used for output references.'),
    finally: z
      .record(z.string(), FlowStepSchema)
      .optional()
      .describe('Steps that always run after `steps`, regardless of success or failure.'),
  })
  .superRefine((flow, ctx) => {
    const dup = Object.keys(flow.finally ?? {}).find((k) => k in flow.steps);
    if (dup) {
      ctx.addIssue({ code: 'custom', message: `Step ID "${dup}" appears in both "steps" and "finally"` });
    }
  });

export type FlowStep = z.infer<typeof FlowStepSchema>;
export type FlowDefinition = z.infer<typeof FlowDefinitionSchema>;
/* c8 ignore stop */

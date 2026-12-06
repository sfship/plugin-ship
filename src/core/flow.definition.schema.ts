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
import { findInvalidCondition, findInvalidExpressions } from './flow.interpolate.js';

/** A single step within a flow definition. */
const FlowStepSchema = z
  .object({
    task: z.string().describe('The task to execute, e.g. "util/log" or "org/create/scratch".'),
    params: z.record(z.string(), ParamValueSchema).optional().describe('Parameters passed to the task.'),
    if: z
      .string()
      .optional()
      .describe('Expression that must be truthy for the step to run, with or without the `${{ }}` wrapper.'),
    'ignore-failure': z
      .boolean()
      .optional()
      .describe('Continue the flow if this step fails, storing failure state in step outputs.'),
  })
  .strict()
  .superRefine((s, ctx) => {
    for (const { path, message } of findInvalidExpressions({ params: s.params })) {
      ctx.addIssue({ code: 'custom', path, message });
    }
    const conditionProblem = s.if === undefined ? undefined : findInvalidCondition(s.if);
    if (conditionProblem) ctx.addIssue({ code: 'custom', path: ['if'], message: conditionProblem });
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

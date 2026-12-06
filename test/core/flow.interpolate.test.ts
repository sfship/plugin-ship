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
import { strict as assert } from 'node:assert';
import {
  evaluateCondition,
  findInvalidCondition,
  findInvalidExpressions,
  interpolate,
  resolvePureToken,
} from '../../src/core/flow.interpolate.js';

const context = {
  params: { zero: '0', wait: 5, branch: '' },
  steps: { 'create-version': { 'version-id': '04tAAA', count: 0 }, skipped: {} },
};

describe('resolvePureToken', () => {
  it('returns undefined for a string that is not a single token', () => {
    assert.equal(resolvePureToken('v${{ params.wait }}', context), undefined);
    assert.equal(resolvePureToken('${{ params.wait }}${{ params.zero }}', context), undefined);
    assert.equal(resolvePureToken('plain', context), undefined);
  });

  it('returns null for a missing value, including a missing context', () => {
    assert.equal(resolvePureToken('${{ steps.skipped.version-id }}', context), null);
    assert.equal(resolvePureToken('${{ config.project.slug }}', context), null);
  });

  it('keeps the value type', () => {
    assert.equal(resolvePureToken('${{ params.wait }}', context), 5);
    assert.equal(resolvePureToken('${{ params.zero }}', context), '0');
  });

  it('returns the first set value with ||', () => {
    assert.equal(
      resolvePureToken('${{ steps.skipped.version-id || steps.create-version.version-id }}', context),
      '04tAAA'
    );
    assert.equal(resolvePureToken('${{ params.branch || params.missing || 30 }}', context), 30);
  });

  it('treats the string "0" as set and the number 0 as unset', () => {
    assert.equal(resolvePureToken("${{ params.zero || 'fallback' }}", context), '0');
    assert.equal(resolvePureToken("${{ steps.create-version.count || 'fallback' }}", context), 'fallback');
  });

  it('evaluates !, &&, parentheses and comparisons', () => {
    assert.equal(resolvePureToken('${{ !steps.create-version.count }}', context), true);
    assert.equal(resolvePureToken("${{ (params.missing || params.wait) && 'yes' }}", context), 'yes');
    assert.equal(resolvePureToken('${{ params.wait >= 5 }}', context), true);
  });

  it('evaluates functions', () => {
    assert.equal(resolvePureToken("${{ startsWith(steps.create-version.version-id, '04t') }}", context), true);
  });
});

describe('interpolate', () => {
  it('converts embedded values to strings, with null as empty', () => {
    assert.equal(interpolate('wait=${{ params.wait }} id=${{ steps.skipped.x }}', context), 'wait=5 id=');
  });

  it('evaluates expressions inside embedded tokens', () => {
    assert.equal(interpolate("v${{ params.missing || '1.0' }}", context), 'v1.0');
  });
});

describe('findInvalidExpressions', () => {
  it('returns nothing for valid expressions and plain values', () => {
    assert.deepEqual(findInvalidExpressions({ a: '${{ params.x || 1 }}', b: 'plain', c: 3, d: null }), []);
  });

  it('reports an unknown context with its path', () => {
    const [problem] = findInvalidExpressions({ params: { sha: 'at ${{ github.sha }}' } });
    assert.deepEqual(problem.path, ['params', 'sha']);
    assert.ok(problem.message.startsWith('Invalid expression "github.sha"'));
  });

  it('reports unknown functions and malformed expressions', () => {
    assert.equal(findInvalidExpressions("${{ hashFiles('x') }}").length, 1);
    assert.equal(findInvalidExpressions('${{ params.a == }}').length, 1);
  });
});

describe('evaluateCondition', () => {
  it('evaluates with or without the ${{ }} wrapper', () => {
    assert.equal(evaluateCondition('${{ params.wait > 1 }}', context), true);
    assert.equal(evaluateCondition('params.wait > 1', context), true);
    assert.equal(evaluateCondition('  ${{ params.branch }}  ', context), false);
  });
});

describe('findInvalidCondition', () => {
  it('returns undefined for a valid condition', () => {
    assert.equal(findInvalidCondition('${{ !params.version-id }}'), undefined);
  });

  it('rejects text mixed with a token', () => {
    assert.ok(findInvalidCondition('v${{ params.wait }}'));
  });

  it('rejects an unknown context', () => {
    assert.ok(findInvalidCondition('github.sha')?.startsWith('Invalid expression "github.sha"'));
  });
});

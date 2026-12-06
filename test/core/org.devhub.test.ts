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
import esmock from 'esmock';
import { ExpectedError } from '../../src/core/error.js';
import type { resolveDevHub as ResolveFn } from '../../src/core/org.devhub.js';

let devHubConfigValue: string | undefined;

const { resolveDevHub }: { resolveDevHub: typeof ResolveFn } = await esmock('../../src/core/org.devhub.js', {
  '@salesforce/core': {
    Org: { create: async ({ aliasOrUsername }: { aliasOrUsername: string }) => ({ aliasOrUsername }) },
    ConfigAggregator: { create: async () => ({ getPropertyValue: () => devHubConfigValue }) },
    OrgConfigProperties: { TARGET_DEV_HUB: 'target-dev-hub' },
  },
});

beforeEach(() => {
  devHubConfigValue = 'default-hub@devhub.org';
});

describe('resolveDevHub', () => {
  it('uses the given alias', async () => {
    assert.deepEqual(await resolveDevHub('my-hub'), { aliasOrUsername: 'my-hub' });
  });

  it('falls back to the default target-dev-hub', async () => {
    assert.deepEqual(await resolveDevHub(), { aliasOrUsername: 'default-hub@devhub.org' });
  });

  it('throws ExpectedError when no dev hub is configured', async () => {
    devHubConfigValue = undefined;
    await assert.rejects(
      () => resolveDevHub(),
      (e: unknown) => e instanceof ExpectedError && e.message.includes('No dev hub')
    );
  });
});

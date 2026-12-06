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
import { ConfigAggregator, Org, OrgConfigProperties } from '@salesforce/core';
import { ExpectedError } from './error.js';

/** Resolves the given dev hub, falling back to the CLI's default `target-dev-hub`. */
export async function resolveDevHub(aliasOrUsername?: string): Promise<Org> {
  if (aliasOrUsername) return Org.create({ aliasOrUsername });

  const configAggregator = await ConfigAggregator.create();
  const devHub = configAggregator.getPropertyValue(OrgConfigProperties.TARGET_DEV_HUB);
  if (!devHub)
    throw new ExpectedError(
      'No dev hub found. Pass `target-dev-hub` param or set a default with `sf config set target-dev-hub`.'
    );
  return Org.create({ aliasOrUsername: String(devHub) });
}

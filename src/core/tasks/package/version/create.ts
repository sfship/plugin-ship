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
import { type Connection, Lifecycle, type NamedPackageDir, SfProject } from '@salesforce/core';
import { Duration } from '@salesforce/kit';
import {
  PackageVersion,
  PackageVersionEvents,
  PackagingSObjects,
  type PackageVersionCreateReportProgress,
  type PackageVersionCreateRequestResult,
} from '@salesforce/packaging';
import type { TaskContext, TaskDefinition } from '../../../task.definition.schema.js';
import { ExpectedError } from '../../../error.js';
import { resolveDevHub } from '../../../org.devhub.js';

const HIGHEST = 'HIGHEST';

const packageOf = (dir: NamedPackageDir): string | undefined => ('package' in dir ? dir.package : undefined);

const usesHighestAncestor = (dir: NamedPackageDir): boolean =>
  'package' in dir && (dir.ancestorVersion === HIGHEST || dir.ancestorId === HIGHEST);

/**
 * `ancestorVersion: "HIGHEST"` fails until a package has a released version. This project drops
 * the ancestor in memory for such packages; sfdx-project.json is never written.
 */
class AncestorAwareProject extends SfProject {
  private readonly unreleased = new Set<string>();

  /** Aliases of packages built without an ancestor because none has been released yet. */
  public get firstReleases(): string[] {
    return [...this.unreleased];
  }

  public static async load(projectDir: string, connection: Connection): Promise<AncestorAwareProject> {
    const project = new AncestorAwareProject(projectDir);
    const ids = new Map<string, string>();
    for (const dir of project.getPackageDirectories()) {
      const alias = packageOf(dir);
      if (!alias || !usesHighestAncestor(dir)) continue;
      const id = project.getPackageIdFromAlias(alias) ?? alias;
      if (id.startsWith('0Ho')) ids.set(id, alias);
    }
    if (ids.size === 0) return project;

    const { records } = await connection.tooling.query<{ Package2Id: string }>(
      `SELECT Package2Id FROM Package2Version WHERE Package2Id IN ('${[...ids.keys()].join("','")}') ` +
        'AND IsReleased = true AND IsDeprecated = false AND PatchVersion = 0'
    );
    const released = new Set(records.map((r) => r.Package2Id));
    for (const [id, alias] of ids) if (!released.has(id)) project.unreleased.add(alias);
    return project;
  }

  public override getPackageDirectories(): NamedPackageDir[] {
    return super.getPackageDirectories().map((dir) => {
      if (!('package' in dir) || !this.unreleased.has(dir.package)) return dir;
      const copy = { ...dir };
      delete copy.ancestorVersion;
      delete copy.ancestorId;
      return copy;
    });
  }
}

export default {
  description:
    'Creates a managed package version, as `sf package version create` does. Waits for completion so the resulting version ID is available to subsequent steps. An `ancestorVersion` of `HIGHEST` is left out of the build while the package has no released version.',
  params: [
    {
      name: 'package',
      type: 'string',
      required: false,
      description:
        'Package ID (0Ho), or alias from sfdx-project.json packageAliases. Defaults to the default package directory in sfdx-project.json.',
    },
    {
      name: 'target-dev-hub',
      type: 'string',
      required: false,
      description: 'Dev hub alias or username. Defaults to the SF CLI default target-dev-hub.',
    },
    {
      name: 'wait',
      type: 'number',
      required: false,
      description: 'Minutes to wait for the version create to complete. Defaults to 60.',
    },
    {
      name: 'code-coverage',
      type: 'boolean',
      required: false,
      description: 'Calculate and store code coverage info for Apex classes and triggers.',
    },
    {
      name: 'skip-validation',
      type: 'boolean',
      required: false,
      description:
        'Skip validation during package version creation. Speeds up beta builds; not allowed for promotable versions.',
    },
    {
      name: 'installation-key',
      type: 'string',
      required: false,
      description: 'Installation key for key-protected package versions.',
    },
    {
      name: 'installation-key-bypass',
      type: 'boolean',
      required: false,
      default: true,
      description: 'Bypass the installation key requirement.',
    },
    {
      name: 'version-number',
      type: 'string',
      required: false,
      description: 'Override the version number in sfdx-project.json (e.g. 1.2.0.NEXT).',
    },
    {
      name: 'version-name',
      type: 'string',
      required: false,
      description: 'Human-readable version name.',
    },
    {
      name: 'branch',
      type: 'string',
      required: false,
      description: 'Branch name to associate with the package version.',
    },
    {
      name: 'tag',
      type: 'string',
      required: false,
      description: 'Tag to associate with the package version.',
    },
    {
      name: 'path',
      type: 'string',
      required: false,
      description: 'Path to the package directory. Defaults to the default package directory in sfdx-project.json.',
    },
  ],
  outputs: [
    {
      name: 'version-id',
      type: 'string',
      description: 'The 04t SubscriberPackageVersionId of the created package version.',
    },
    {
      name: 'package-version-id',
      type: 'string',
      description: 'The 05i Package2VersionId of the created package version (used by package/version/promote).',
    },
    {
      name: 'version-number',
      type: 'string',
      description: 'The resolved version number assigned to the created package version (e.g. "0.2.0.1").',
    },
  ],
  async run({ flow, params, output }: TaskContext): Promise<void> {
    const wait = (params['wait'] as number | undefined) ?? 60;
    const skipValidation = params['skip-validation'] === true;
    const installationKey = params['installation-key'] as string | undefined;

    const connection = (await resolveDevHub(params['target-dev-hub'] as string | undefined)).getConnection();
    const project = await AncestorAwareProject.load(flow.projectDir, connection);
    for (const alias of project.firstReleases) {
      flow.log(`${alias} has no released version yet; building without an ancestor.`);
    }

    // The library requires a package or path; fall back to the default packageDirectory.
    const path = params['path'] as string | undefined;
    const packageId =
      (params['package'] as string | undefined) ?? (path ? undefined : packageOf(project.getDefaultPackage()));

    // Prevent sf from writing to sfdx-project.json
    // https://developer.salesforce.com/docs/atlas.en-us.sfdx_setup.meta/sfdx_setup/sfdx_dev_cli_env_variables.htm
    process.env.SF_PROJECT_AUTOUPDATE_DISABLE_FOR_PACKAGE_VERSION_CREATE = 'true';
    // Matches sf package version create, so `replacements` in sfdx-project.json apply.
    process.env.SF_APPLY_REPLACEMENTS_ON_CONVERT = 'true';

    let lastStatus: string | undefined;
    const lifecycle = Lifecycle.getInstance();
    lifecycle.on(PackageVersionEvents.create.progress, (data: PackageVersionCreateReportProgress) => {
      if (data.Status !== lastStatus) flow.log(`Status: ${data.Status}`);
      lastStatus = data.Status;
      return Promise.resolve();
    });

    flow.log(`Creating package version for ${packageId ?? path ?? '(default package)'}...`);
    let result: PackageVersionCreateRequestResult;
    try {
      result = await PackageVersion.create(
        {
          connection,
          project,
          packageId,
          path,
          codecoverage: params['code-coverage'] as boolean | undefined,
          skipvalidation: skipValidation,
          installationkey: installationKey,
          installationkeybypass: installationKey
            ? undefined
            : (params['installation-key-bypass'] as boolean | undefined),
          versionnumber: params['version-number'] as string | undefined,
          versionname: params['version-name'] as string | undefined,
          branch: params['branch'] as string | undefined,
          tag: params['tag'] as string | undefined,
        },
        { timeout: Duration.minutes(wait), frequency: Duration.seconds(skipValidation ? 5 : 30) }
      );
    } catch (err) {
      throw new ExpectedError(err instanceof Error ? err.message : String(err));
    } finally {
      lifecycle.removeAllListeners(PackageVersionEvents.create.progress);
    }

    if (result.Status === PackagingSObjects.Package2VersionStatus.error) {
      throw new ExpectedError(`Package version create failed:\n${(result.Error ?? []).join('\n')}`);
    }
    if (!result.SubscriberPackageVersionId) {
      throw new ExpectedError(
        `Package version create completed without a SubscriberPackageVersionId (status: ${result.Status}).`
      );
    }

    const versionNumber = result.VersionNumber ?? undefined;
    flow.log(
      `Created ${result.SubscriberPackageVersionId}${versionNumber ? ` (${versionNumber})` : ''} (status: ${
        result.Status
      })`
    );
    output.set('version-id', result.SubscriberPackageVersionId);
    if (result.Package2VersionId) {
      output.set('package-version-id', result.Package2VersionId);
    }
    if (versionNumber) {
      output.set('version-number', versionNumber);
    }
  },
} satisfies TaskDefinition;

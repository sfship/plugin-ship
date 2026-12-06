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
import { relative } from 'node:path';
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
import type { Params } from '../../../task.param.schema.js';
import { resolvePassthroughArgs } from '../../../task.param.js';
import { ExpectedError } from '../../../error.js';
import { defaultPackageAlias } from '../../../sfdx-project.js';
import { resolveDevHub } from '../../../org.devhub.js';
import { formatVersionNumber, type PackageVersionCreateResult } from '../../../package.version.js';

const HIGHEST = 'HIGHEST';

type Created = {
  versionId: string;
  packageVersionId?: string | null;
  versionNumber?: string | null;
  status: string;
};

const packageOf = (dir: NamedPackageDir): string | undefined => ('package' in dir ? dir.package : undefined);

const usesHighestAncestor = (dir: NamedPackageDir): boolean =>
  'package' in dir && (dir.ancestorVersion === HIGHEST || dir.ancestorId === HIGHEST);

/** Reads sfdx-project.json with one package's ancestor left out. The file itself is never written. */
class FirstReleaseProject extends SfProject {
  private withoutAncestor?: string;

  public static open(projectDir: string): FirstReleaseProject {
    return new FirstReleaseProject(projectDir);
  }

  public dropAncestor(alias: string): void {
    this.withoutAncestor = alias;
  }

  public override getPackageDirectories(): NamedPackageDir[] {
    return super.getPackageDirectories().map((dir) => {
      if (!('package' in dir) || dir.package !== this.withoutAncestor) return dir;
      const copy = { ...dir };
      delete copy.ancestorVersion;
      delete copy.ancestorId;
      return copy;
    });
  }
}

/** The package directory this run builds, as sf would pick it from the package and path params. */
function targetDir(project: SfProject, params: Params): NamedPackageDir | undefined {
  const pkg = params['package'] as string | undefined;
  const path = params['path'] as string | undefined;
  const dirs = project.getPackageDirectories();
  if (pkg) return dirs.find((d) => packageOf(d) === pkg || project.getPackageIdFromAlias(packageOf(d) ?? '') === pkg);
  if (path) return dirs.find((d) => relative(d.path, path) === '');
  return project.getDefaultPackage();
}

/** True once the package has a released major.minor.0 version, which is what `HIGHEST` resolves to. */
async function hasReleasedVersion(connection: Connection, packageId: string): Promise<boolean> {
  const { records } = await connection.tooling.query<{ Id: string }>(
    `SELECT Id FROM Package2Version WHERE Package2Id = '${packageId}' ` +
      'AND IsReleased = true AND IsDeprecated = false AND PatchVersion = 0 LIMIT 1'
  );
  return records.length > 0;
}

function report({ flow, output }: TaskContext, created: Created): void {
  const { versionId, packageVersionId, versionNumber, status } = created;
  flow.log(`Created ${versionId}${versionNumber ? ` (${versionNumber})` : ''} (status: ${status})`);
  output.set('version-id', versionId);
  if (packageVersionId) output.set('package-version-id', packageVersionId);
  if (versionNumber) output.set('version-number', versionNumber);
}

async function createWithCli(context: TaskContext): Promise<void> {
  const { flow, params } = context;
  const wait = (params['wait'] as number | undefined) ?? 60;

  const overrides: Record<string, string | null> = {
    '--wait': String(wait),
  };

  // sf package version create requires --package or --path explicitly; it does NOT
  // auto-fall-back to the default packageDirectory. Do that fallback ourselves by
  // reading the default packageDirectory's package alias from sfdx-project.json.
  if (!params['package'] && !params['path']) {
    const defaultPackage = defaultPackageAlias(flow.projectDir);
    if (defaultPackage) overrides['--package'] = defaultPackage;
  }

  const argv = resolvePassthroughArgs(params, overrides);

  const label = (params['package'] as string | undefined) ?? overrides['--package'] ?? '(default package)';
  flow.log(`Creating package version for ${label}...`);
  const result = (await flow.runCommand('package:version:create', argv)) as PackageVersionCreateResult;

  if (!result.SubscriberPackageVersionId) {
    throw new ExpectedError(
      `Package version create completed without a SubscriberPackageVersionId (status: ${result.Status ?? 'unknown'}).`
    );
  }

  report(context, {
    versionId: result.SubscriberPackageVersionId,
    packageVersionId: result.Package2VersionId,
    versionNumber: formatVersionNumber(result),
    status: result.Status ?? 'Success',
  });
}

/** sf has no flag to leave the ancestor out, so the first version is built through the packaging library. */
async function createWithoutAncestor(
  context: TaskContext,
  project: FirstReleaseProject,
  connection: Connection
): Promise<void> {
  const { flow, params } = context;
  const wait = (params['wait'] as number | undefined) ?? 60;
  const skipValidation = params['skip-validation'] === true;
  const installationKey = params['installation-key'] as string | undefined;

  // The library requires a package or path; fall back to the default packageDirectory.
  const path = params['path'] as string | undefined;
  const packageId =
    (params['package'] as string | undefined) ?? (path ? undefined : packageOf(project.getDefaultPackage()));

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
        installationkeybypass: installationKey ? undefined : (params['installation-key-bypass'] as boolean | undefined),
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

  report(context, {
    versionId: result.SubscriberPackageVersionId,
    packageVersionId: result.Package2VersionId,
    versionNumber: result.VersionNumber,
    status: result.Status,
  });
}

export default {
  description:
    'Creates a managed package version. Passthrough for `sf package version create`. Waits for completion so the resulting version ID is available to subsequent steps. While a package has no released version, an `ancestorVersion` or `ancestorId` of `HIGHEST` has nothing to resolve to, so that first build leaves the ancestor out; sfdx-project.json is not modified.',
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
  async run(context: TaskContext): Promise<void> {
    const { flow, params } = context;

    // Prevent sf from writing to sfdx-project.json
    // https://developer.salesforce.com/docs/atlas.en-us.sfdx_setup.meta/sfdx_setup/sfdx_dev_cli_env_variables.htm
    process.env.SF_PROJECT_AUTOUPDATE_DISABLE_FOR_PACKAGE_VERSION_CREATE = 'true';

    const project = FirstReleaseProject.open(flow.projectDir);
    const dir = targetDir(project, params);
    const alias = dir && usesHighestAncestor(dir) ? packageOf(dir) : undefined;
    if (!alias) return createWithCli(context);
    // Unregistered packages fall through to sf, which reports them itself.
    const packageId = project.getPackageIdFromAlias(alias) ?? alias;
    if (!packageId.startsWith('0Ho')) return createWithCli(context);

    const connection = (await resolveDevHub(params['target-dev-hub'] as string | undefined)).getConnection();
    if (await hasReleasedVersion(connection, packageId)) return createWithCli(context);

    flow.log(`${alias} has no released version yet; building without an ancestor.`);
    project.dropAncestor(alias);
    return createWithoutAncestor(context, project, connection);
  },
} satisfies TaskDefinition;

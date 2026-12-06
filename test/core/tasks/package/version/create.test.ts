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
import { runTask } from '../../run-task.js';
import { ExpectedError } from '../../../../../src/core/error.js';
import type { Task } from '../../../../../src/core/task.definition.schema.js';

type Dir = Record<string, unknown> & { path: string; package?: string };
type Project = { getPackageDirectories: () => Dir[] };
type CreateOptions = Record<string, unknown> & { project: Project };

let packageDirs: Dir[];
let released: boolean;
let queries: string[];
let defaultAliasResult: string | null;
let formatVersionNumberResult: string | undefined;
let libraryResult: unknown;
let libraryError: Error | undefined;
let captured: CreateOptions | undefined;

class FakeSfProject {
  private readonly dirs: Dir[] = packageDirs;
  private readonly ids: Record<string, string | undefined> = { MyPkg: '0HoAAA' };

  protected constructor(public readonly path: string) {}
  public getPackageDirectories(): Dir[] {
    return this.dirs;
  }
  public getPackageIdFromAlias(alias: string): string | undefined {
    return this.ids[alias];
  }
  public getDefaultPackage(): Dir {
    return this.getPackageDirectories()[0];
  }
}

const connection = {
  tooling: {
    query: async (soql: string) => {
      queries.push(soql);
      return { records: released ? [{ Id: '05iOLD' }] : [] };
    },
  },
};

const { default: create }: { default: Pick<Task, 'run'> } = await esmock(
  '../../../../../src/core/tasks/package/version/create.js',
  {
    '@salesforce/core': {
      SfProject: FakeSfProject,
      Lifecycle: { getInstance: () => ({ on: () => {}, removeAllListeners: () => {} }) },
    },
    '@salesforce/kit': { Duration: { minutes: (n: number) => n, seconds: (n: number) => n } },
    '@salesforce/packaging': {
      PackagingSObjects: { Package2VersionStatus: { error: 'Error' } },
      PackageVersionEvents: { create: { progress: 'progress' } },
      PackageVersion: {
        create: async (options: CreateOptions) => {
          captured = options;
          if (libraryError) throw libraryError;
          return libraryResult;
        },
      },
    },
    '../../../../../src/core/org.devhub.js': {
      resolveDevHub: async () => ({ getConnection: () => connection }),
    },
    '../../../../../src/core/sfdx-project.js': { defaultPackageAlias: () => defaultAliasResult },
    '../../../../../src/core/package.version.js': { formatVersionNumber: () => formatVersionNumberResult },
  }
);

const managedDir = (ancestor?: Record<string, string>): Dir => ({
  path: 'force-app',
  package: 'MyPkg',
  versionNumber: '0.0.0.NEXT',
  default: true,
  ...ancestor,
});

const cliResult = { SubscriberPackageVersionId: '04tAAA', Package2VersionId: '05iAAA', Status: 'Success' };

beforeEach(() => {
  packageDirs = [managedDir()];
  released = false;
  queries = [];
  defaultAliasResult = null;
  formatVersionNumberResult = '1.2.3.4';
  libraryResult = {
    SubscriberPackageVersionId: '04tNEW',
    Package2VersionId: '05iNEW',
    VersionNumber: '0.1.0.1',
    Status: 'Success',
  };
  libraryError = undefined;
  captured = undefined;
});

const builtDir = (): Dir | undefined => captured?.project.getPackageDirectories()[0];

describe('package/version/create', () => {
  describe('through sf', () => {
    it('sets version-id, package-version-id, and version-number outputs', async () => {
      const { outputs, logs } = await runTask(create, {
        params: { package: 'MyPkg' },
        runCommand: async () => cliResult,
      });
      assert.equal(outputs['version-id'], '04tAAA');
      assert.equal(outputs['package-version-id'], '05iAAA');
      assert.equal(outputs['version-number'], '1.2.3.4');
      assert.ok(logs.some((l) => l.includes('04tAAA')));
    });

    it('omits package-version-id and version-number when absent from the result', async () => {
      formatVersionNumberResult = undefined;
      const { outputs } = await runTask(create, {
        params: { package: 'MyPkg' },
        runCommand: async () => ({ SubscriberPackageVersionId: '04tAAA', Status: 'Success' }),
      });
      assert.equal('package-version-id' in outputs, false);
      assert.equal('version-number' in outputs, false);
    });

    it('throws ExpectedError when the result has no SubscriberPackageVersionId', async () => {
      await assert.rejects(
        () => runTask(create, { params: { package: 'MyPkg' }, runCommand: async () => ({ Status: 'Error' }) }),
        (e: unknown) => e instanceof ExpectedError && e.message.includes('without a SubscriberPackageVersionId')
      );
    });

    it('falls back to "unknown" status in the error and "Success" in the log', async () => {
      await assert.rejects(
        () => runTask(create, { params: { package: 'MyPkg' }, runCommand: async () => ({}) }),
        (e: unknown) => e instanceof ExpectedError && e.message.includes('unknown')
      );
      const { logs } = await runTask(create, {
        params: { package: 'MyPkg' },
        runCommand: async () => ({ SubscriberPackageVersionId: '04tAAA' }),
      });
      assert.ok(logs.some((l) => l.includes('Success')));
    });

    it('falls back to defaultPackageAlias when no package or path param is given', async () => {
      defaultAliasResult = 'DefaultPkg';
      const { commands } = await runTask(create, { params: {}, runCommand: async () => cliResult });
      assert.ok(commands[0].argv.includes('DefaultPkg'));
    });

    it('uses "(default package)" as label when no package, path, or alias is available', async () => {
      const { logs } = await runTask(create, { params: {}, runCommand: async () => cliResult });
      assert.ok(logs[0]?.includes('(default package)'));
    });
  });

  describe('HIGHEST ancestor', () => {
    it('does not query the Dev Hub without a HIGHEST ancestor', async () => {
      packageDirs = [managedDir({ ancestorVersion: '1.0.0' })];
      const { commands } = await runTask(create, { params: {}, runCommand: async () => cliResult });
      assert.equal(queries.length, 0);
      assert.equal(commands.length, 1);
    });

    it('builds through sf once the package has a released version', async () => {
      packageDirs = [managedDir({ ancestorVersion: 'HIGHEST' })];
      released = true;
      const { commands } = await runTask(create, { params: {}, runCommand: async () => cliResult });
      assert.equal(queries.length, 1);
      assert.ok(queries[0].includes("'0HoAAA'"));
      assert.equal(commands.length, 1);
      assert.equal(captured, undefined);
    });

    it('builds without the ancestor while nothing is released, leaving the project unchanged', async () => {
      packageDirs = [managedDir({ ancestorVersion: 'HIGHEST' })];
      const { commands, logs, outputs } = await runTask(create, { params: {} });
      assert.equal(commands.length, 0);
      assert.equal(captured?.['packageId'], 'MyPkg');
      assert.equal(builtDir()?.['ancestorVersion'], undefined);
      assert.equal(builtDir()?.['versionNumber'], '0.0.0.NEXT');
      assert.equal(packageDirs[0]['ancestorVersion'], 'HIGHEST');
      assert.ok(logs.some((l) => l.includes('no released version yet')));
      assert.equal(outputs['version-id'], '04tNEW');
      assert.equal(outputs['package-version-id'], '05iNEW');
      assert.equal(outputs['version-number'], '0.1.0.1');
    });

    it('treats a HIGHEST ancestorId the same way', async () => {
      packageDirs = [managedDir({ ancestorId: 'HIGHEST' })];
      await runTask(create, { params: {} });
      assert.equal(builtDir()?.['ancestorId'], undefined);
    });

    it('checks the package named by the package param, alias or ID', async () => {
      packageDirs = [{ path: 'other', package: 'Other', default: true }, managedDir({ ancestorVersion: 'HIGHEST' })];
      await runTask(create, { params: { package: '0HoAAA' } });
      assert.equal(captured?.['packageId'], '0HoAAA');
      assert.equal(captured?.project.getPackageDirectories()[1]['ancestorVersion'], undefined);
    });

    it('checks the package at the path param', async () => {
      packageDirs = [{ path: 'other', package: 'Other', default: true }, managedDir({ ancestorVersion: 'HIGHEST' })];
      await runTask(create, { params: { path: 'force-app/' } });
      assert.equal(captured?.['path'], 'force-app/');
      assert.equal(captured?.['packageId'], undefined);
    });

    it('leaves unregistered packages to sf', async () => {
      packageDirs = [{ ...managedDir({ ancestorVersion: 'HIGHEST' }), package: 'Unregistered' }];
      const { commands } = await runTask(create, { params: {}, runCommand: async () => cliResult });
      assert.equal(queries.length, 0);
      assert.equal(commands.length, 1);
    });

    it('throws ExpectedError with the errors when the build fails', async () => {
      packageDirs = [managedDir({ ancestorVersion: 'HIGHEST' })];
      libraryResult = { Status: 'Error', Error: ['Bad metadata'] };
      await assert.rejects(
        () => runTask(create, { params: {} }),
        (e: unknown) => e instanceof ExpectedError && e.message.includes('Bad metadata')
      );
    });

    it('throws ExpectedError when the build has no SubscriberPackageVersionId', async () => {
      packageDirs = [managedDir({ ancestorVersion: 'HIGHEST' })];
      libraryResult = { Status: 'Queued', SubscriberPackageVersionId: null };
      await assert.rejects(
        () => runTask(create, { params: {} }),
        (e: unknown) => e instanceof ExpectedError && e.message.includes('without a SubscriberPackageVersionId')
      );
    });

    it('wraps library errors in ExpectedError', async () => {
      packageDirs = [managedDir({ ancestorVersion: 'HIGHEST' })];
      libraryError = new Error('boom');
      await assert.rejects(
        () => runTask(create, { params: {} }),
        (e: unknown) => e instanceof ExpectedError && e.message === 'boom'
      );
    });

    it('sends the installation key instead of the bypass when one is given', async () => {
      packageDirs = [managedDir({ ancestorVersion: 'HIGHEST' })];
      await runTask(create, { params: { 'installation-key': 'secret', 'installation-key-bypass': true } });
      assert.equal(captured?.['installationkey'], 'secret');
      assert.equal(captured?.['installationkeybypass'], undefined);
    });
  });
});

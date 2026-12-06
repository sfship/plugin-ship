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
let releasedIds: string[];
let queries: string[];
let createResult: unknown;
let createError: Error | undefined;
let captured: CreateOptions | undefined;

class FakeSfProject {
  private readonly aliases: Record<string, string | undefined> = { MyPkg: '0HoAAA' };
  // Each task run builds a fresh project, after the test has set packageDirs.
  private readonly dirs: Dir[] = packageDirs;

  protected constructor(public readonly path: string) {}
  public getPackageDirectories(): Dir[] {
    return this.dirs;
  }
  public getPackageIdFromAlias(alias: string): string | undefined {
    return this.aliases[alias];
  }
  public getDefaultPackage(): Dir {
    return this.getPackageDirectories()[0];
  }
}

const connection = {
  tooling: {
    query: async (soql: string) => {
      queries.push(soql);
      return { records: releasedIds.map((Package2Id) => ({ Package2Id })) };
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
          if (createError) throw createError;
          return createResult;
        },
      },
    },
    '../../../../../src/core/org.devhub.js': {
      resolveDevHub: async () => ({ getConnection: () => connection }),
    },
  }
);

const managedDir = (ancestor?: Record<string, string>): Dir => ({
  path: 'force-app',
  package: 'MyPkg',
  versionNumber: '0.0.0.NEXT',
  default: true,
  ...ancestor,
});

beforeEach(() => {
  packageDirs = [managedDir()];
  releasedIds = [];
  queries = [];
  createResult = {
    SubscriberPackageVersionId: '04tAAA',
    Package2VersionId: '05iAAA',
    VersionNumber: '1.2.3.4',
    Status: 'Success',
  };
  createError = undefined;
  captured = undefined;
});

const builtDir = (): Dir | undefined => captured?.project.getPackageDirectories()[0];

describe('package/version/create', () => {
  it('sets version-id, package-version-id, and version-number outputs', async () => {
    const { outputs, logs } = await runTask(create, { params: { package: 'MyPkg' } });
    assert.equal(outputs['version-id'], '04tAAA');
    assert.equal(outputs['package-version-id'], '05iAAA');
    assert.equal(outputs['version-number'], '1.2.3.4');
    assert.ok(logs.some((l) => l.includes('04tAAA')));
  });

  it('omits package-version-id and version-number when absent from the result', async () => {
    createResult = { SubscriberPackageVersionId: '04tAAA', Status: 'Success', VersionNumber: null };
    const { outputs } = await runTask(create, { params: { package: 'MyPkg' } });
    assert.equal('package-version-id' in outputs, false);
    assert.equal('version-number' in outputs, false);
  });

  it('throws ExpectedError when the result has no SubscriberPackageVersionId', async () => {
    createResult = { Status: 'Queued', SubscriberPackageVersionId: null };
    await assert.rejects(
      () => runTask(create, { params: { package: 'MyPkg' } }),
      (e: unknown) => e instanceof ExpectedError && e.message.includes('without a SubscriberPackageVersionId')
    );
  });

  it('throws ExpectedError with the errors when the create fails', async () => {
    createResult = { Status: 'Error', Error: ['Bad metadata'] };
    await assert.rejects(
      () => runTask(create, { params: { package: 'MyPkg' } }),
      (e: unknown) => e instanceof ExpectedError && e.message.includes('Bad metadata')
    );
  });

  it('wraps library errors in ExpectedError', async () => {
    createError = new Error('boom');
    await assert.rejects(
      () => runTask(create, { params: { package: 'MyPkg' } }),
      (e: unknown) => e instanceof ExpectedError && e.message === 'boom'
    );
  });

  it('falls back to the default package when no package or path param is given', async () => {
    await runTask(create, { params: {} });
    assert.equal(captured?.['packageId'], 'MyPkg');
  });

  it('passes path without a package fallback', async () => {
    await runTask(create, { params: { path: 'force-app' } });
    assert.equal(captured?.['packageId'], undefined);
    assert.equal(captured?.['path'], 'force-app');
  });

  it('drops a HIGHEST ancestor while the package has no released version', async () => {
    packageDirs = [managedDir({ ancestorVersion: 'HIGHEST' })];
    const { logs } = await runTask(create, { params: {} });
    assert.equal(queries.length, 1);
    assert.ok(queries[0].includes("'0HoAAA'"));
    assert.equal(builtDir()?.['ancestorVersion'], undefined);
    assert.equal(builtDir()?.versionNumber, '0.0.0.NEXT');
    assert.equal(packageDirs[0]['ancestorVersion'], 'HIGHEST');
    assert.ok(logs.some((l) => l.includes('no released version yet')));
  });

  it('drops a HIGHEST ancestorId the same way', async () => {
    packageDirs = [managedDir({ ancestorId: 'HIGHEST' })];
    await runTask(create, { params: {} });
    assert.equal(builtDir()?.['ancestorId'], undefined);
  });

  it('keeps a HIGHEST ancestor once the package has a released version', async () => {
    packageDirs = [managedDir({ ancestorVersion: 'HIGHEST' })];
    releasedIds = ['0HoAAA'];
    const { logs } = await runTask(create, { params: {} });
    assert.equal(builtDir()?.['ancestorVersion'], 'HIGHEST');
    assert.ok(!logs.some((l) => l.includes('no released version yet')));
  });

  it('keeps an explicit ancestor without querying', async () => {
    packageDirs = [managedDir({ ancestorVersion: '1.0.0' })];
    await runTask(create, { params: {} });
    assert.equal(queries.length, 0);
    assert.equal(builtDir()?.['ancestorVersion'], '1.0.0');
  });

  it('sends the installation key instead of the bypass when one is given', async () => {
    await runTask(create, { params: { 'installation-key': 'secret', 'installation-key-bypass': true } });
    assert.equal(captured?.['installationkey'], 'secret');
    assert.equal(captured?.['installationkeybypass'], undefined);
  });
});

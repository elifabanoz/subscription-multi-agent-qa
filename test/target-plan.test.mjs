import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import base from '../qa.config.json' with { type: 'json' };
import { inspectProjectPaths, proposeTargetPlan } from '../src/target-plan.mjs';

test('filename discovery stays inside the target and skips dependencies', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qa-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src', 'api'), { recursive: true });
  await mkdir(join(root, 'node_modules', 'auth'), { recursive: true });
  await writeFile(join(root, 'src', 'api', 'users.ts'), '');
  await writeFile(join(root, 'node_modules', 'auth', 'index.ts'), '');
  try { await symlink(tmpdir(), join(root, 'outside'), 'dir'); }
  catch (error) { if (error.code !== 'EPERM') throw error; }
  assert.deepEqual(await inspectProjectPaths(root), ['src/api/users.ts']);
});

test('a web-only project gets a smaller role plan and bounded configurable concurrency', () => {
  const target = { web: { script: 'dev' }, apkPath: null };
  const plan = proposeTargetPlan(base, target, ['package.json', 'src/app/page.tsx']);
  assert.deepEqual(plan.tasks.map(task => task.id), ['inventory', 'frontend-client', 'accessibility', 'cross-review']);
  assert.deepEqual(plan.tasks.at(-1).dependsOn, ['frontend-client', 'accessibility']);
  assert.equal(plan.maxParallel, 2);
  assert.equal(plan.perProviderParallel, 1);
  assert.equal(base.tasks.length, 6);
  const override = proposeTargetPlan(base, target, ['src/app/page.tsx'], { parallel: 1 });
  assert.equal(override.maxParallel, 1);
  assert.equal(override.perProviderParallel, 1);
  const singleCore = proposeTargetPlan(base, target, ['src/app/page.tsx'], { hostParallelism: 1 });
  assert.equal(singleCore.maxParallel, 1);
  assert.equal(singleCore.perProviderParallel, 1);
});

test('API, identity, data, client and delivery signals expand the plan', () => {
  const paths = ['src/api/routes.ts', 'src/auth/login.ts', 'prisma/schema.prisma',
    'web/src/app.tsx', '.github/workflows/ci.yml', 'android/app/build.gradle'];
  const plan = proposeTargetPlan(base, { web: { script: 'dev' }, apkPath: 'app.apk' }, paths,
    { parallel: 4, providerParallel: 2 });
  assert.deepEqual(plan.tasks.map(task => task.id), ['inventory', 'identity-access', 'backend-api',
    'frontend-client', 'data-privacy', 'accessibility', 'delivery', 'cross-review']);
  assert.equal(plan.tasks.at(-1).dependsOn.length, 6);
  assert.equal(plan.maxParallel, 4);
  assert.equal(plan.perProviderParallel, 2);
  assert.throws(() => proposeTargetPlan(base, {}, paths, { parallel: 2, providerParallel: 3 }), /perProviderParallel/);
  const expanded = proposeTargetPlan(base, {}, paths, { parallel: 12, providerParallel: 6 });
  assert.equal(expanded.maxParallel, 12);
  assert.equal(expanded.perProviderParallel, 6);
});

test('a CLI or library project retains a source review when CI files exist', () => {
  const plan = proposeTargetPlan(base, {}, ['src/runner.mjs', '.github/workflows/test.yml']);
  assert.deepEqual(plan.tasks.map(task => task.id), ['inventory', 'delivery', 'source-quality', 'cross-review']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverTarget, buildDebugApk, createTargetConfig, setupTarget } from '../src/setup-target.mjs';
import base from '../qa.config.json' with { type: 'json' };

test('setup detects a web script, existing debug APK, AVD and manifest package', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'subscription-qa-setup-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const sdk = join(repo, 'sdk');
  await mkdir(join(repo, 'web'), { recursive: true });
  await mkdir(join(repo, 'android/app/build/outputs/apk/debug'), { recursive: true });
  await mkdir(join(sdk, 'build-tools/35.0.0'), { recursive: true });
  await mkdir(join(sdk, 'emulator'), { recursive: true });
  await mkdir(join(sdk, 'platform-tools'), { recursive: true });
  await writeFile(join(repo, 'web/package.json'), JSON.stringify({ scripts: { dev: 'vite --port 5180' } }));
  await writeFile(join(repo, 'android/app/build/outputs/apk/debug/app-debug.apk'), 'fixture');
  for (const path of ['build-tools/35.0.0/aapt', 'emulator/emulator', 'platform-tools/adb'])
    await writeFile(join(sdk, path + (process.platform === 'win32' ? '.exe' : '')), 'fixture');
  const commands = [];
  const target = await discoverTarget(repo, { sdkRoot: sdk, execute: async (command, args) => {
    commands.push([command, ...args]);
    return { code: 0, stdout: args.includes('-list-avds') ? 'QA_Pixel\n' : "package: name='org.example.qa'\n" };
  } });
  assert.deepEqual(target.web, { cwd: 'web', script: 'dev', port: '5180' });
  assert.equal(target.packageName, 'org.example.qa');
  assert.deepEqual(target.avds, ['QA_Pixel']);
  assert.equal(commands.length, 2);
  const config = createTargetConfig(base, target, { webUrl: 'http://127.0.0.1:5180/', avd: 'QA_Pixel' });
  assert.deepEqual(config.live.browser.start.args, ['run', 'dev']);
  assert.equal(config.live.android.install.apkPath, target.apkPath);
  assert.equal(config.live.android.package, 'org.example.qa');
  await mkdir(join(repo, 'web/dist'));
  await writeFile(join(repo, 'web/dist/index.html'), '<title>Ready</title>');
  await writeFile(join(repo, 'web/package.json'), JSON.stringify({ scripts: {
    dev: 'webpack serve --open', serve: 'http-server ./dist -p 7002' } }));
  const builtTarget = await discoverTarget(repo, { sdkRoot: sdk, execute: async (_command, args) => ({
    code: 0, stdout: args.includes('-list-avds') ? 'QA_Pixel\n' : "package: name='org.example.qa'\n"
  }) });
  assert.deepEqual(builtTarget.web, { cwd: 'web', script: 'serve', port: '7002',
    bindArgs: ['--', '-a', '127.0.0.1'] });
  await writeFile(join(repo, 'web/package.json'), JSON.stringify({ scripts: { serve: 'http-server ./dist' } }));
  const defaultPortTarget = await discoverTarget(repo, { sdkRoot: sdk, execute: async (_command, args) => ({
    code: 0, stdout: args.includes('-list-avds') ? 'QA_Pixel\n' : "package: name='org.example.qa'\n"
  }) });
  assert.equal(defaultPortTarget.web.port, '8080');
});

test('setup leaves unavailable surfaces disabled and rejects nonlocal web URLs', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'subscription-qa-setup-empty-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const target = await discoverTarget(repo, { sdkRoot: join(repo, 'missing'), execute: async () => ({ code: 2, stdout: '' }) });
  const config = createTargetConfig(base, target);
  assert.equal(config.live.browser.enabled, false);
  assert.equal(config.live.android.enabled, false);
  assert.throws(() => createTargetConfig(base, { ...target, web: { cwd: '.', script: 'dev' } },
    { webUrl: 'https://example.com/' }), /local HTTP URL/i);
  assert.throws(() => createTargetConfig(base, target, { avd: 'unknown' }), /detected AVD/i);
});

test('setup writes an ignored local config only once', async t => {
  const configRoot = await mkdtemp(join(tmpdir(), 'subscription-qa-setup-output-'));
  t.after(() => rm(configRoot, { recursive: true, force: true }));
  await writeFile(join(configRoot, 'qa.config.json'), JSON.stringify(base));
  const target = { root: join(configRoot, 'public-target'),
    web: { cwd: '.', script: 'dev', port: '5173' }, apkPath: null, packageName: null, avds: [] };
  const args = ['--repo', target.root, '--out', 'qa.public.local.json', '--yes'];
  const lines = [];
  const options = { configRoot, discover: async () => target, output: line => lines.push(line) };
  const first = await setupTarget(args, options);
  const saved = JSON.parse(await readFile(first.destination, 'utf8'));
  assert.equal(saved.live.browser.start.command, 'npm');
  assert.equal(saved.live.browser.baseUrl, 'http://127.0.0.1:5173');
  assert.equal(saved.live.android.enabled, false);
  assert.deepEqual(saved.tasks.map(task => task.id), ['inventory', 'frontend-client', 'accessibility', 'cross-review']);
  assert.match(lines.at(-1), process.platform === 'win32' ? /node src\/cli\.mjs team/ : /npm run team --/);
  await assert.rejects(() => setupTarget(args, options), /EEXIST/);
  let builds = 0, discoveries = 0;
  await setupTarget(['--repo', target.root, '--out', 'qa.built.local.json', '--yes', '--build-apk'], {
    ...options,
    build: async () => { builds++; },
    discover: async () => { discoveries++; return target; }
  });
  assert.equal(builds, 1);
  assert.equal(discoveries, 2);
});

test('setup accepts reviewed concurrency overrides and rejects invalid values', async t => {
  const configRoot = await mkdtemp(join(tmpdir(), 'subscription-qa-parallel-'));
  t.after(() => rm(configRoot, { recursive: true, force: true }));
  await writeFile(join(configRoot, 'qa.config.json'), JSON.stringify(base));
  const target = { root: configRoot, web: null, apkPath: null, packageName: null, avds: [] };
  const options = { configRoot, discover: async () => target, inspect: async () => ['src/api/routes.ts', 'src/auth/login.ts'], output: () => {} };
  const result = await setupTarget(['--repo', configRoot, '--parallel', '3', '--provider-parallel', '2', '--yes'], options);
  assert.equal(result.config.maxParallel, 3);
  assert.equal(result.config.perProviderParallel, 2);
  assert.ok(result.config.tasks.some(task => task.id === 'backend-api'));
  const expanded = await setupTarget(['--repo', configRoot, '--out', 'qa.expanded.local.json',
    '--parallel', '12', '--provider-parallel', '6', '--yes'], options);
  assert.equal(expanded.config.maxParallel, 12);
  assert.equal(expanded.config.perProviderParallel, 6);
  await assert.rejects(() => setupTarget(['--repo', configRoot, '--parallel', '0', '--yes'], options), /positive integer/);
});

test('setup accepts an explicit AVD when several devices are available', async t => {
  const configRoot = await mkdtemp(join(tmpdir(), 'subscription-qa-setup-avd-'));
  t.after(() => rm(configRoot, { recursive: true, force: true }));
  await writeFile(join(configRoot, 'qa.config.json'), JSON.stringify(base));
  const target = { root: join(configRoot, 'public-target'), web: null,
    apkPath: 'app/build/outputs/apk/debug/app-debug.apk', packageName: 'org.example.qa',
    avds: ['QA_Pixel', 'Other_Pixel'], adbCommand: 'adb', emulatorCommand: 'emulator', aaptCommand: 'aapt' };
  const options = { configRoot, discover: async () => target, output: () => {} };
  const selected = await setupTarget(['--repo', target.root, '--out', 'qa.selected.local.json', '--yes', '--avd', 'QA_Pixel'], options);
  assert.equal(selected.config.live.android.enabled, true);
  assert.equal(selected.config.live.android.emulator.avd, 'QA_Pixel');
  await assert.rejects(() => setupTarget(['--repo', target.root, '--out', 'qa.invalid.local.json', '--yes', '--avd', 'Missing'], options),
    /detected AVD/i);
});

test('web-only setup never enables an available Android device', async t => {
  const configRoot = await mkdtemp(join(tmpdir(), 'subscription-qa-web-only-'));
  t.after(() => rm(configRoot, { recursive: true, force: true }));
  await writeFile(join(configRoot, 'qa.config.json'), JSON.stringify(base));
  const target = { root: join(configRoot, 'public-target'),
    web: { cwd: '.', script: 'dev', port: '5173' },
    apkPath: 'android/app/build/outputs/apk/debug/app-debug.apk', packageName: 'org.example.qa',
    avds: ['QA_Pixel'] };
  const lines = [];
  const options = { configRoot, discover: async () => target, output: line => lines.push(line) };
  const result = await setupTarget(['--repo', target.root, '--web-only', '--yes'], options);
  assert.equal(result.config.live.browser.enabled, true);
  assert.equal(result.config.live.android.enabled, false);
  assert.match(lines.join('\n'), /Android live mode disabled by --web-only/);
  await assert.rejects(() => setupTarget(['--repo', target.root, '--web-only', '--avd', 'QA_Pixel'], options),
    /cannot be combined/);
  await assert.rejects(() => setupTarget(['--repo', target.root, '--web-only', '--build-apk'], options),
    /cannot be combined/);
  await assert.rejects(() => setupTarget(['--repo', target.root, '--web-only', '--out', 'qa.none.local.json', '--yes'],
    { ...options, discover: async () => ({ ...target, web: null }) }), /No common web start script found/);
});

test('debug APK build requires an explicit flag and a project Gradle wrapper', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'subscription-qa-build-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await assert.rejects(() => buildDebugApk(repo), /No Gradle wrapper/i);
  await mkdir(join(repo, 'android/app/build/outputs/apk/debug'), { recursive: true });
  await writeFile(join(repo, process.platform === 'win32' ? 'android/gradlew.bat' : 'android/gradlew'),
    process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n');
  const calls = [];
  const apk = await buildDebugApk(repo, { execute: async (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd });
    await writeFile(join(repo, 'android/app/build/outputs/apk/debug/app-debug.apk'), 'fixture');
    return { code: 0 };
  } });
  assert.equal(apk, 'android/app/build/outputs/apk/debug/app-debug.apk');
  assert.deepEqual(calls[0].args, process.platform === 'win32'
    ? ['/d', '/s', '/c', 'gradlew.bat', 'assembleDebug', '--no-daemon']
    : ['./gradlew', 'assembleDebug', '--no-daemon']);
  assert.equal(calls[0].command, process.platform === 'win32' ? 'cmd.exe' : 'bash');
  assert.equal(await realpath(calls[0].cwd), await realpath(join(repo, 'android')));
});

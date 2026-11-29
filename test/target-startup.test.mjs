import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TargetStartup, targetCommand } from '../src/target-startup.mjs';

const temporaryRepo = async t => {
  const path = await mkdtemp(join(tmpdir(), 'subscription-qa-startup-'));
  t.after(async () => {
    assert.ok(path.startsWith(join(tmpdir(), 'subscription-qa-startup-')));
    await rm(path, { recursive: true, force: true });
  });
  return path;
};

test('Windows npm target startup uses Node CLI instead of a shell', () => {
  const mapped = targetCommand('npm', ['run', 'serve'], {
    platform: 'win32', node: 'C:\\node.exe', env: { npm_execpath: 'C:\\npm-cli.js' }, exists: () => true
  });
  assert.deepEqual(mapped, { command: 'C:\\node.exe', args: ['C:\\npm-cli.js', 'run', 'serve'] });
  assert.deepEqual(targetCommand('node', ['app.js'], { platform: 'win32' }),
    { command: 'node', args: ['app.js'] });
});

test('Windows npm startup closes the app server descendant', { skip: process.platform !== 'win32' }, async t => {
  const repo = await temporaryRepo(t);
  const reservation = createTcpServer();
  await new Promise(resolveListen => reservation.listen(0, '127.0.0.1', resolveListen));
  const port = reservation.address().port;
  await new Promise(resolveClose => reservation.close(resolveClose));
  await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { serve: 'node server.cjs' } }));
  await writeFile(join(repo, 'server.cjs'),
    `require('node:http').createServer((_q,r)=>r.end('ready')).listen(${port},'127.0.0.1');`);
  const url = `http://127.0.0.1:${port}/`;
  const target = new TargetStartup({ live: { browser: { enabled: true, baseUrl: url,
    start: { command: 'npm', args: ['run', 'serve'], cwd: '.', readyPath: '/', timeoutMs: 10000 } } } }, repo);
  assert.equal((await target.start()).browser, 'started');
  await target.close();
  assert.equal(await target.browserReady(url), false);
});

test('browser startup reuses a healthy local server without owning or stopping it', async t => {
  const repo = await temporaryRepo(t);
  const server = createHttpServer((_request, response) => { response.writeHead(200); response.end('ready'); });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/`;
  const target = new TargetStartup({ live: { browser: { enabled: true, baseUrl,
    start: { command: 'missing-command', readyPath: '/' } } } }, repo);
  assert.equal((await target.start()).browser, 'reused');
  await target.close();
  assert.equal((await fetch(baseUrl)).status, 200);
});

test('browser startup launches and stops only its own server process', async t => {
  const repo = await temporaryRepo(t);
  const reservation = createTcpServer();
  await new Promise(resolveListen => reservation.listen(0, '127.0.0.1', resolveListen));
  const port = reservation.address().port;
  await new Promise(resolveClose => reservation.close(resolveClose));
  const baseUrl = `http://127.0.0.1:${port}/`;
  const script = `require('node:http').createServer((_q,r)=>{r.writeHead(200);r.end('ready')}).listen(${port},'127.0.0.1')`;
  const target = new TargetStartup({ live: { browser: { enabled: true, baseUrl,
    start: { command: process.execPath, args: ['-e', script], readyPath: '/', timeoutMs: 10000 } } } }, repo);
  t.after(() => target.close());
  assert.equal((await target.start()).browser, 'started');
  assert.equal((await fetch(baseUrl)).status, 200);
  await target.close();
  assert.equal(await target.browserReady(baseUrl), false);
});

test('emulator startup waits for boot and checks the configured package', async t => {
  const repo = await temporaryRepo(t);
  const launched = []; let bootChecks = 0;
  const launch = (command, args, options) => {
    launched.push({ command, args, options });
    const child = new EventEmitter(); child.exitCode = null; child.signalCode = null;
    return child;
  };
  const execute = async (_command, args) => {
    if (args.includes('getprop')) return { code: 0, stdout: ++bootChecks > 1 ? '1\n' : '0\n' };
    if (args.includes('pm')) return { code: 0, stdout: 'package:/system/app/Settings.apk\n' };
    throw new Error('Unexpected ADB call');
  };
  const target = new TargetStartup({ live: { android: { enabled: true, serial: 'emulator-5554',
    package: 'com.android.settings', emulator: { avd: 'QA_Pixel', headless: true } } } }, repo, { execute, launch });
  assert.equal((await target.start()).android, 'started');
  assert.deepEqual(launched[0].args, ['-avd', 'QA_Pixel', '-port', '5554', '-no-snapshot-load', '-no-snapshot-save', '-no-window']);
  assert.equal(launched[0].options.shell, false);
  await target.close();
});

test('startup rejects an escaped working directory and an absent Android package', async t => {
  const repo = await temporaryRepo(t);
  const browser = new TargetStartup({ live: {} }, repo);
  await assert.rejects(() => browser.cwd('..'), /inside the selected repository/i);
  const android = new TargetStartup({ live: { android: { enabled: true, serial: 'emulator-5554',
    package: 'com.example.missing', emulator: { avd: 'QA_Pixel' } } } }, repo, {
    execute: async (_command, args) => args.includes('getprop')
      ? { code: 0, stdout: '1\n' } : { code: 0, stdout: '' },
    launch: () => { throw new Error('Existing device must be reused'); }
  });
  await assert.rejects(() => android.start(), /not installed/i);
});

test('explicit APK install verifies manifest package before calling adb install', async t => {
  const repo = await temporaryRepo(t);
  await writeFile(join(repo, 'fixture.apk'), 'nonempty APK fixture');
  const calls = [];
  const config = { live: { android: { enabled: true, serial: 'emulator-5554',
    package: 'org.example.fixture', emulator: { avd: 'QA_Pixel' },
    install: { apkPath: 'fixture.apk', aaptCommand: 'aapt' } } } };
  const execute = async (command, args) => {
    calls.push({ command, args });
    if (args.includes('getprop')) return { code: 0, stdout: '1\n' };
    if (command === 'aapt') return { code: 0, stdout: "package: name='org.example.fixture' versionCode='1'\n" };
    if (args.includes('install')) return { code: 0, stdout: 'Success\n' };
    if (args.includes('pm')) return { code: 0, stdout: 'package:/data/app/base.apk\n' };
    throw new Error('Unexpected command');
  };
  const target = new TargetStartup(config, repo, { execute,
    launch: () => { throw new Error('Existing emulator must be reused'); } });
  assert.equal((await target.start()).apk, 'installed');
  const install = calls.find(call => call.args.includes('install'));
  assert.deepEqual(install.args.slice(0, 5), ['-s', 'emulator-5554', 'install', '-r', '-t']);
  assert.equal(install.args[5], await realpath(join(repo, 'fixture.apk')));
  await target.close();

  const mismatchCalls = [];
  const mismatch = new TargetStartup(config, repo, { execute: async (command, args) => {
    mismatchCalls.push(args);
    if (args.includes('getprop')) return { code: 0, stdout: '1\n' };
    if (command === 'aapt') return { code: 0, stdout: "package: name='org.example.other'\n" };
    throw new Error('Installer must not run for a mismatched package');
  } });
  await assert.rejects(() => mismatch.start(), /does not match/i);
  assert.equal(mismatchCalls.some(args => args.includes('install')), false);
});

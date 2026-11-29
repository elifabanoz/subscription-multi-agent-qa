import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join, resolve } from 'node:path';
import { launchTeam, quickstart } from '../src/quickstart.mjs';

const repo = resolve('public-target');
const destination = join(resolve('.'), 'qa.public-target-test.local.json');
const web = { tasks: [{ id: 'inventory' }], live: { browser: { enabled: true }, android: { enabled: false } } };
const android = { tasks: [{ id: 'inventory' }, { id: 'android' }],
  live: { browser: { enabled: true }, android: { enabled: true } } };

test('quickstart configures web only, confirms subscription sessions and launches one team run', async () => {
  let setupArgs, launched;
  const lines = [];
  const result = await quickstart(['--repo', repo], {
    suffix: () => 'test', output: line => lines.push(line),
    setup: async args => { setupArgs = args; return { destination, config: web }; },
    check: async (_config, _execute, options) => {
      assert.equal(options.activeSession, true);
      return { codex: { ready: true }, claude: { ready: true } };
    },
    launch: async (...args) => { launched = args; return 0; }
  });
  assert.equal(result.code, 0);
  assert.ok(setupArgs.includes('--web-only'));
  assert.ok(setupArgs.includes('--yes'));
  assert.match(setupArgs[setupArgs.indexOf('--out') + 1], /^qa\.public-target-test\.local\.json$/);
  assert.equal(launched[0], repo);
  assert.equal(launched[1], destination);
  assert.match(lines.join('\n'), /uses your own allowance/);
});

test('quickstart can prepare Android configuration without spending subscription allowance', async () => {
  let setupArgs;
  const result = await quickstart(['--repo', repo, '--android', '--avd', 'QA_Pixel', '--prepare'], {
    output: () => {}, setup: async args => { setupArgs = args; return { destination, config: android }; },
    check: () => { throw new Error('Prepare must not check paid sessions'); },
    launch: () => { throw new Error('Prepare must not launch agents'); }
  });
  assert.equal(result.prepared, true);
  assert.deepEqual(setupArgs.slice(-2), ['--avd', 'QA_Pixel']);
  assert.equal(setupArgs.includes('--web-only'), false);
});

test('quickstart blocks a run when a login is missing or Android could not be configured', async () => {
  let launches = 0;
  const options = { output: () => {}, setup: async () => ({ destination, config: web }),
    check: async () => ({ codex: { ready: false, reason: 'CLI_NOT_AVAILABLE' }, claude: { ready: true } }),
    launch: async () => { launches++; return 0; } };
  await assert.rejects(() => quickstart(['--repo', repo], options), /codex login and claude auth login/);
  assert.equal(launches, 0);
  await assert.rejects(() => quickstart(['--repo', repo, '--android'], options), /Android was not configured/);
  await assert.rejects(() => quickstart(['--repo', repo, '--avd', 'QA_Pixel'], options), /Use --android/);
});

test('quickstart hands the chosen repo and config to the team CLI without a shell', async () => {
  let invocation;
  const code = await launchTeam(repo, destination, { cwd: resolve('.'), start: (command, args, options) => {
    invocation = { command, args, options };
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('exit', 2, null));
    return child;
  } });
  assert.equal(code, 2);
  assert.equal(invocation.command, process.execPath);
  assert.deepEqual(invocation.args.slice(-4), ['--repo', repo, '--config', destination]);
  assert.equal(invocation.options.shell, false);
  assert.equal(invocation.options.stdio, 'inherit');
});

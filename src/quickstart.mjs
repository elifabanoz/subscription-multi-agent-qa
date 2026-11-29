import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { doctor } from './core.mjs';
import { setupTarget } from './setup-target.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function parseArgs(args) {
  const options = { android: false, prepare: false };
  for (let i = 0; i < args.length; i++) {
    if (['--android', '--prepare', '--build-apk'].includes(args[i])) {
      options[args[i].slice(2)] = true;
    } else if (['--repo', '--avd', '--out'].includes(args[i]) && args[i + 1]) {
      options[args[i].slice(2)] = args[++i];
    } else {
      throw new Error('Usage: npm run quickstart -- --repo PATH [--android --avd NAME] [--build-apk] [--prepare] [--out qa.name.local.json]');
    }
  }
  if (!options.repo) throw new Error('A target Git project is required: --repo /absolute/path/to/project');
  if (!options.android && (options.avd || options['build-apk']))
    throw new Error('Use --android with --avd or --build-apk. Web-only is the default.');
  return options;
}

export async function launchTeam(repo, configPath, { cwd = root, start = spawn } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = start(process.execPath, [join(cwd, 'src', 'cli.mjs'), 'team',
      '--repo', repo, '--config', configPath], { cwd, shell: false, stdio: 'inherit', windowsHide: true });
    child.once('error', rejectRun);
    child.once('exit', (code, signal) => resolveRun(code ?? (signal ? 2 : 0)));
  });
}

export async function quickstart(args = process.argv.slice(2), {
  output = console.log, setup = setupTarget, check = doctor, launch = launchTeam,
  configRoot = root, suffix = () => randomBytes(4).toString('hex')
} = {}) {
  const options = parseArgs(args);
  const repo = resolve(options.repo);
  const slug = basename(repo).toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 40) || 'target';
  const filename = options.out ?? `qa.${slug}-${suffix()}.local.json`;
  const setupArgs = ['--repo', repo, '--out', filename, '--yes',
    ...(options.android ? (options.avd ? ['--avd', options.avd] : []) : ['--web-only']),
    ...(options['build-apk'] ? ['--build-apk'] : [])];
  const setupOutput = line => {
    if (line.startsWith('Review settings, then run:')) return;
    output(line.replace(' Review the local config before running.', ''));
  };
  const { destination, config } = await setup(setupArgs, { output: setupOutput, configRoot });
  if (options.android && !config.live.android.enabled)
    throw new Error(`Android was not configured. Check the APK and AVD, then rerun with --android --avd NAME. Draft config: ${destination}`);
  output(`Ready: ${config.tasks.length} agents; web ${config.live.browser.enabled ? 'on' : 'off'}, Android ${config.live.android.enabled ? 'on' : 'off'}.`);
  if (options.prepare) {
    output(`Review ${destination}, then run: node src/cli.mjs team --repo "${repo}" --config "${destination}"`);
    return { destination, code: 0, prepared: true };
  }
  const sessions = await check(config, undefined, { activeSession: true });
  const missing = Object.entries(sessions).filter(([, status]) => !status.ready);
  if (missing.length) throw new Error(`Subscription check failed: ${missing.map(([name, status]) => `${name} (${status.reason})`).join(', ')}. Install both CLIs in this terminal, run codex login and claude auth login, then retry. Draft config: ${destination}`);
  output('Subscription sessions ready. Starting the configured local target and QA agents; this uses your own allowance.');
  const code = await launch(repo, destination, { cwd: configRoot });
  return { destination, code, prepared: false };
}

import { access, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { runProcess, validateConfig } from './core.mjs';
import { inspectProjectPaths, proposeTargetPlan } from './target-plan.mjs';

const toolRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const exists = async path => Boolean(path && await access(path).then(() => true, () => false));
const defaultSdkRoot = () => process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
  (process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Android', 'Sdk')
    : join(homedir(), 'Android', 'Sdk'));
const executable = async (sdk, name) => {
  const path = sdk && join(sdk, name + (process.platform === 'win32' ? '.exe' : ''));
  return await exists(path) ? path : name.split('/').at(-1) + (process.platform === 'win32' ? '.exe' : '');
};

export async function discoverTarget(repo, { sdkRoot = defaultSdkRoot(), execute = runProcess } = {}) {
  const root = await realpath(repo);
  const webCandidates = ['.', 'web', 'frontend', 'client', 'apps/web', 'examples/react'];
  let web = null;
  for (const cwd of webCandidates) {
    try {
      const pkg = JSON.parse(await readFile(join(root, cwd, 'package.json'), 'utf8'));
      const built = await exists(join(root, cwd, 'dist', 'index.html'));
      const script = (built ? ['serve', 'dev', 'start'] : ['dev', 'start', 'serve'])
        .find(name => typeof pkg.scripts?.[name] === 'string');
      if (script) {
        const command = pkg.scripts[script];
        const port = /(?:^|\s)(?:--port|-p)(?:=|\s+)(\d{2,5})\b/.exec(command)?.[1]
          ?? (/\bvite\b/.test(command) ? '5173' : /\b(?:webpack|http-server)\b/.test(command) ? '8080' : '3000');
        web = { cwd, script, port,
          ...(/^http-server\b/.test(command) ? { bindArgs: ['--', '-a', '127.0.0.1'] } : {}) };
        break;
      }
    } catch { /* No package script here. */ }
  }

  const apkCandidates = ['android/app/build/outputs/apk/debug/app-debug.apk',
    'app/build/outputs/apk/debug/app-debug.apk'];
  const apkPath = (await Promise.all(apkCandidates.map(async path => await exists(join(root, path)) ? path : null))).find(Boolean) ?? null;
  const adbCommand = await executable(sdkRoot, 'platform-tools/adb');
  const emulatorCommand = await executable(sdkRoot, 'emulator/emulator');
  let aaptCommand = 'aapt';
  try {
    const versions = (await readdir(join(sdkRoot, 'build-tools'))).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const version of versions) {
      const path = join(sdkRoot, 'build-tools', version, process.platform === 'win32' ? 'aapt.exe' : 'aapt');
      if (await exists(path)) { aaptCommand = path; break; }
    }
  } catch { /* Android build tools are optional. */ }
  let avds = [];
  try {
    const result = await execute(emulatorCommand, ['-list-avds'], { timeoutMs: 5000 });
    if (result.code === 0) avds = result.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => /^[a-zA-Z0-9_.-]{1,100}$/.test(line));
  } catch { /* Android emulator is optional. */ }
  let packageName = null;
  if (apkPath) {
    try {
      const result = await execute(aaptCommand, ['dump', 'badging', join(root, apkPath)], { timeoutMs: 10000 });
      if (result.code === 0) packageName = /^package:\s+name='([^']+)'/m.exec(result.stdout)?.[1] ?? null;
    } catch { /* An unverifiable APK is never enabled automatically. */ }
  }
  return { root, web, apkPath, packageName, avds, adbCommand, emulatorCommand, aaptCommand };
}

export async function buildDebugApk(repo, { execute = runProcess } = {}) {
  const root = await realpath(repo);
  const windows = process.platform === 'win32';
  const wrapper = (await Promise.all((windows ? ['android/gradlew.bat', 'gradlew.bat'] : ['android/gradlew', 'gradlew']).map(async path =>
    await exists(join(root, path)) ? path : null))).find(Boolean);
  if (!wrapper) throw new Error('No Gradle wrapper found; build the debug APK using this project’s own instructions.');
  const resolvedWrapper = await realpath(join(root, wrapper));
  const rel = relative(root, resolvedWrapper);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Error('Gradle wrapper must stay inside the selected repository.');
  const cwd = dirname(join(root, wrapper));
  const env = { ...process.env };
  const sdk = defaultSdkRoot();
  if (!env.ANDROID_HOME && await exists(sdk)) env.ANDROID_HOME = sdk;
  if (windows && !env.JAVA_HOME) {
    const studioJdk = join(process.env.ProgramFiles || 'C:\\Program Files', 'Android', 'Android Studio', 'jbr');
    if (await exists(join(studioJdk, 'bin', 'java.exe'))) env.JAVA_HOME = studioJdk;
  }
  const result = await execute(windows ? 'cmd.exe' : 'bash',
    windows ? ['/d', '/s', '/c', 'gradlew.bat', 'assembleDebug', '--no-daemon']
      : ['./gradlew', 'assembleDebug', '--no-daemon'],
    { cwd, timeoutMs: 900000, env });
  if (result.code !== 0 || result.timedOut || result.overflow)
    throw new Error('Gradle debug APK build failed or timed out; check the target project build locally.');
  const apkPath = wrapper.startsWith('android/')
    ? 'android/app/build/outputs/apk/debug/app-debug.apk' : 'app/build/outputs/apk/debug/app-debug.apk';
  if (!await exists(join(root, apkPath)))
    throw new Error('Gradle completed but no standard app-debug.apk was found; configure the APK path manually.');
  return apkPath;
}

export function createTargetConfig(base, target, { webUrl = null, avd = null } = {}) {
  const config = structuredClone(base);
  config.repository = basename(target.root);
  if (webUrl) {
    if (!target.web) throw new Error('No web start script was detected.');
    const url = new URL(webUrl);
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
      throw new Error('Web setup requires a local HTTP URL.');
    config.live.browser = { enabled: true, baseUrl: url.origin, allowedOrigins: [url.origin],
      headless: true, timeoutMs: 30000, start: { command: 'npm', args: ['run', target.web.script, ...(target.web.bindArgs ?? [])],
        cwd: target.web.cwd, readyPath: url.pathname || '/', timeoutMs: 120000 } };
  }
  if (avd) {
    if (!target.avds.includes(avd) || !target.apkPath || !target.packageName)
      throw new Error('Android setup requires a detected AVD and verified APK.');
    config.live.android = { enabled: true, adbCommand: target.adbCommand,
      serial: 'emulator-5554', package: target.packageName, allowScreenshots: false,
      emulator: { command: target.emulatorCommand, avd, headless: true, timeoutMs: 180000 },
      install: { apkPath: target.apkPath, aaptCommand: target.aaptCommand, timeoutMs: 120000 } };
  }
  return validateConfig(config);
}

export async function setupTarget(args = process.argv.slice(2),
  { ask, output = console.log, configRoot = toolRoot, discover = discoverTarget, build = buildDebugApk,
    inspect = inspectProjectPaths } = {}) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (['--yes', '--build-apk', '--web-only'].includes(args[i])) { options[args[i].slice(2)] = true; continue; }
    if (!['--repo', '--out', '--avd', '--parallel', '--provider-parallel'].includes(args[i]) || !args[i + 1])
      throw new Error('Use --repo PATH, optional --out qa.name.local.json, --avd NAME, --parallel N, --provider-parallel N, --yes, --web-only, or --build-apk.');
    options[args[i].slice(2)] = args[++i];
  }
  if (options['web-only'] && (options.avd || options['build-apk']))
    throw new Error('--web-only cannot be combined with --avd or --build-apk.');
  for (const name of ['parallel', 'provider-parallel']) {
    if (options[name] !== undefined && !/^[1-9]\d*$/.test(options[name]))
      throw new Error(`--${name} must be a positive integer.`);
  }
  const rl = ask || options.yes ? null : createInterface({ input: process.stdin, output: process.stdout });
  const question = ask ?? (options.yes ? async () => '' : prompt => rl.question(prompt));
  try {
    const selectedRepo = options.repo ?? (await question('Target project directory: ')).trim();
    if (!selectedRepo) throw new Error('A target project directory is required.');
    let target = await discover(selectedRepo);
    if (options['web-only'] && !target.web)
      throw new Error('No common web start script found. Configure the web target manually or omit --web-only.');
    if (!target.apkPath && options['build-apk']) {
      output('Building the target project debug APK with its Gradle wrapper…');
      await build(target.root);
      target = await discover(selectedRepo);
    }
    const base = JSON.parse(await readFile(join(configRoot, 'qa.config.json'), 'utf8'));
    let webUrl = null, avd = null;
    if (target.web) {
      output(`Found web script: npm run ${target.web.script} (${target.web.cwd}).`);
      const answer = (await question(`Local web URL [http://127.0.0.1:${target.web.port}/; - disables]: `)).trim();
      if (answer !== '-') webUrl = answer || `http://127.0.0.1:${target.web.port}/`;
    } else output('No common web start script found; web live mode stays disabled.');
    if (options['web-only']) output('Android live mode disabled by --web-only.');
    else if (options.avd) {
      avd = options.avd;
      output(`Selected Android AVD: ${avd}`);
    } else if (target.apkPath && target.packageName && target.avds.length && (!options.yes || target.avds.length === 1)) {
      output(`Found APK: ${target.apkPath} (${target.packageName}); AVDs: ${target.avds.join(', ')}`);
      const answer = (await question(`Android AVD [${target.avds[0]}; - disables]: `)).trim();
      if (answer !== '-') avd = answer || target.avds[0];
    } else output('Android live mode stays disabled: provide a standard debug APK and one AVD, or rerun interactively.');
    const filename = options.out ?? 'qa.local.json';
    if (!/^qa(?:\.[a-zA-Z0-9_-]+)?\.local\.json$/.test(filename))
      throw new Error('Output must be a qa.*.local.json filename inside this tool repository.');
    const destination = join(configRoot, filename);
    const paths = await inspect(target.root);
    const proposal = proposeTargetPlan(base, target, paths, {
      parallel: options.parallel === undefined ? undefined : Number(options.parallel),
      providerParallel: options['provider-parallel'] === undefined ? undefined : Number(options['provider-parallel'])
    });
    const config = createTargetConfig(proposal, target, { webUrl, avd });
    output(`Proposed ${config.tasks.length} agents: ${config.tasks.map(task => task.id).join(', ')}.`);
    output(`Parallel limits: ${config.maxParallel} total, ${config.perProviderParallel} per provider. Review the local config before running.`);
    await writeFile(destination, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
    output(`Saved ${destination}`);
    const command = process.platform === 'win32' ? 'node src/cli.mjs team' : 'npm run team --';
    output(`Review settings, then run: ${command} --repo "${target.root}" --config ${filename}`);
    return { destination, config };
  } finally { rl?.close(); }
}

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { runProcess, stopProcessTree } from './core.mjs';

const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));
const inside = (root, path) => {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

export function targetCommand(command, args, { platform = process.platform,
  env = process.env, node = process.execPath, exists = existsSync } = {}) {
  if (platform !== 'win32' || !['npm', 'npm.cmd'].includes(command)) return { command, args };
  const cli = env.npm_execpath && /\.[cm]?js$/i.test(env.npm_execpath) && exists(env.npm_execpath) ? env.npm_execpath
    : resolve(dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!exists(cli)) throw new Error('npm CLI entrypoint not found for Windows target startup.');
  return { command: node, args: [cli, ...args] };
}

export class TargetStartup {
  constructor(config, repo, { execute = runProcess, launch = spawn, request = fetch } = {}) {
    this.config = config.live ?? {};
    this.repo = repo;
    this.execute = execute;
    this.launch = launch;
    this.request = request;
    this.owned = [];
    this.status = { browser: 'manual', android: 'manual' };
  }

  async cwd(path = '.') {
    const root = await realpath(this.repo);
    if (isAbsolute(path)) throw new Error('Target startup cwd must be repository-relative.');
    const target = await realpath(resolve(root, path));
    if (!inside(root, target)) throw new Error('Target startup cwd must stay inside the selected repository.');
    return target;
  }

  startProcess(command, args, cwd) {
    const target = targetCommand(command, args);
    const child = this.launch(target.command, target.args,
      { cwd, shell: false, detached: process.platform !== 'win32', stdio: 'ignore', windowsHide: true });
    child.startFailure = false;
    child.on('error', () => { child.startFailure = true; });
    this.owned.push(child);
    return child;
  }

  async waitFor(check, child, timeoutMs, signal, label) {
    const deadline = Date.now() + timeoutMs;
    do {
      if (signal?.aborted) throw new Error(`${label} startup cancelled.`);
      if (child.startFailure || child.exitCode !== null || child.signalCode !== null)
        throw new Error(`${label} process exited before it was ready.`);
      try { if (await check()) return; } catch { /* Not ready yet. */ }
      await delay(500);
    } while (Date.now() < deadline);
    throw new Error(`${label} did not become ready before timeout.`);
  }

  async browserReady(url) {
    try {
      const response = await this.request(url, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
      return response.status >= 200 && response.status < 400;
    } catch { return false; }
  }

  async androidBooted() {
    const android = this.config.android;
    try {
      const result = await this.execute(android.adbCommand ?? 'adb',
        ['-s', android.serial, 'shell', 'getprop', 'sys.boot_completed'], { timeoutMs: 5000 });
      return result.code === 0 && result.stdout.trim() === '1';
    } catch { return false; }
  }

  async requireAndroidPackage() {
    const android = this.config.android;
    const result = await this.execute(android.adbCommand ?? 'adb',
      ['-s', android.serial, 'shell', 'pm', 'path', android.package], { timeoutMs: 10000 });
    if (result.code !== 0 || !result.stdout.includes('package:'))
      throw new Error('Configured Android package is not installed on the selected emulator.');
  }

  async installApk() {
    const android = this.config.android;
    const install = android.install;
    if (isAbsolute(install.apkPath)) throw new Error('APK path must be repository-relative.');
    const root = await realpath(this.repo);
    const apk = await realpath(resolve(root, install.apkPath));
    if (!inside(root, apk) || !apk.toLowerCase().endsWith('.apk'))
      throw new Error('APK path must stay inside the selected repository.');
    const file = await stat(apk);
    if (!file.isFile() || file.size === 0 || file.size > 1024 * 1024 * 1024)
      throw new Error('APK must be a nonempty file no larger than 1 GB.');
    const manifest = await this.execute(install.aaptCommand ?? 'aapt', ['dump', 'badging', apk], { timeoutMs: 15000 });
    const packageName = /^package:\s+name='([^']+)'/m.exec(manifest.stdout ?? '')?.[1];
    if (manifest.code !== 0 || !packageName) throw new Error('Cannot verify APK package; configure aaptCommand.');
    if (packageName !== android.package) throw new Error('APK package does not match live.android.package.');
    const installed = await this.execute(android.adbCommand ?? 'adb',
      ['-s', android.serial, 'install', '-r', '-t', apk], { timeoutMs: install.timeoutMs ?? 120000 });
    if (installed.code !== 0 || !/\bSuccess\b/.test(installed.stdout ?? ''))
      throw new Error('APK installation failed on the selected emulator.');
    this.status.apk = 'installed';
  }

  async start(signal) {
    try {
      const browser = this.config.browser;
      if (browser?.enabled && browser.start) {
        const settings = browser.start;
        const url = new URL(settings.readyPath ?? new URL(browser.baseUrl).pathname, browser.baseUrl);
        if (await this.browserReady(url)) this.status.browser = 'reused';
        else {
          const child = this.startProcess(settings.command, settings.args ?? [], await this.cwd(settings.cwd));
          await this.waitFor(() => this.browserReady(url), child, settings.timeoutMs ?? 120000, signal, 'Browser target');
          this.status.browser = 'started';
        }
      }
      const android = this.config.android;
      if (android?.enabled && android.emulator) {
        if (await this.androidBooted()) this.status.android = 'reused';
        else {
          const settings = android.emulator;
          const port = android.serial.slice('emulator-'.length);
          const args = ['-avd', settings.avd, '-port', port, '-no-snapshot-load', '-no-snapshot-save'];
          if (settings.headless) args.push('-no-window');
          const child = this.startProcess(settings.command ?? 'emulator', args, await this.cwd());
          await this.waitFor(() => this.androidBooted(), child, settings.timeoutMs ?? 180000, signal, 'Android emulator');
          this.status.android = 'started';
        }
        if (android.install) await this.installApk();
        await this.requireAndroidPackage();
      }
      return { ...this.status };
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async close() {
    const children = this.owned;
    this.owned = [];
    const stop = (child, signal) => {
      try { stopProcessTree(child, signal); } catch { /* Already stopped. */ }
    };
    // Signal every owned target before waiting for a slow emulator to exit.
    for (const child of children) if (child.pid) stop(child, 'SIGTERM');
    await Promise.all(children.filter(child => child.pid).map(async child => {
      if (child.exitCode === null && child.signalCode === null)
        await Promise.race([new Promise(resolveExit => child.once('close', resolveExit)), delay(3000)]);
      if (child.exitCode === null && child.signalCode === null) stop(child, 'SIGKILL');
    }));
  }
}

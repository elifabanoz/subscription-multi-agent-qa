import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { LiveQaRuntime } from '../src/live-runtime.mjs';
import { validateConfig, parseOutput } from '../src/core.mjs';

const calls = [];
const locator = {
  first() { return this; },
  async innerText() { return 'Sign in\nDashboard'; },
  async evaluateAll() { return [{ tag: 'button', role: null, type: null, name: 'Continue', text: 'Continue' }]; },
  async click() { calls.push('click'); },
  async fill(value) { calls.push(['fill', value]); },
  async selectOption(value) { calls.push(['select', value]); },
  async press(key) { calls.push(['press', key]); }
};
const page = {
  current: 'about:blank',
  async goto(url) { this.current = url; },
  url() { return this.current; },
  async title() { return 'Fixture'; },
  locator() { return locator; },
  async screenshot(options) { this.screenshotOptions = options; }
};
const browserType = { async launch() { return {
  async newContext() { return { async route() {}, async newPage() { return page; }, async close() {} }; },
  async close() {}
}; } };

const baseConfig = {
  maxParallel: 2, timeoutMs: 10000,
  providers: { codex: { command: 'codex' }, claude: { command: 'claude' } },
  tasks: [{ id: 'qa', provider: 'codex', dependsOn: [], focus: 'Fixture' }],
  live: {
    browser: { enabled: true, baseUrl: 'http://127.0.0.1:3000', allowedOrigins: ['http://127.0.0.1:3000'] },
    android: { enabled: true, adbCommand: 'adb', serial: 'emulator-5554', package: 'com.example.app', allowScreenshots: true }
  }
};

test('live config restricts browser origins and Android identifiers', () => {
  assert.doesNotThrow(() => validateConfig(structuredClone(baseConfig)));
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-capabilities');
  assert.deepEqual(runtime.capabilities(), { browser: true, android: true, androidScreenshots: true });
  const noScreenshots = structuredClone(baseConfig); noScreenshots.live.android.allowScreenshots = false;
  assert.deepEqual(new LiveQaRuntime(noScreenshots, '/tmp/live-capabilities').capabilities(),
    { browser: true, android: true, androidScreenshots: false });
  const origin = structuredClone(baseConfig); origin.live.browser.allowedOrigins = ['https://example.com'];
  assert.throws(() => validateConfig(origin), /origin/i);
  const packageConfig = structuredClone(baseConfig); packageConfig.live.android.package = 'bad package';
  assert.throws(() => validateConfig(packageConfig), /package/i);
  const activityConfig = structuredClone(baseConfig); activityConfig.live.android.activity = 'com.other.app/.MainActivity';
  assert.throws(() => validateConfig(activityConfig), /activity/i);
  const screenshotConfig = structuredClone(baseConfig); screenshotConfig.live.android.allowScreenshots = 'yes';
  assert.throws(() => validateConfig(screenshotConfig), /allowScreenshots/i);
  const startup = structuredClone(baseConfig);
  startup.live.browser.start = { command: 'npm', args: ['run', 'dev'], cwd: 'web', readyPath: '/health' };
  startup.live.android.emulator = { avd: 'QA_Pixel', headless: true };
  assert.doesNotThrow(() => validateConfig(startup));
  startup.live.browser.baseUrl = 'https://example.com'; startup.live.browser.allowedOrigins = ['https://example.com'];
  assert.throws(() => validateConfig(startup), /loopback/i);
  startup.live.browser.baseUrl = baseConfig.live.browser.baseUrl;
  startup.live.browser.allowedOrigins = baseConfig.live.browser.allowedOrigins;
  startup.live.browser.start.readyPath = '//example.com/health';
  assert.throws(() => validateConfig(startup), /readyPath/i);
  startup.live.browser.start.readyPath = '/health'; startup.live.android.serial = 'emulator-5555';
  assert.throws(() => validateConfig(startup), /even emulator port/i);
  startup.live.android.serial = 'emulator-5554';
  startup.live.android.install = { apkPath: 'android/app-debug.apk', aaptCommand: 'aapt' };
  assert.doesNotThrow(() => validateConfig(startup));
  startup.live.android.install.apkPath = 'android/app-debug.zip';
  assert.throws(() => validateConfig(startup), /apkPath/i);
  startup.live.android.install.apkPath = 'android/app-debug.apk';
  delete startup.live.android.emulator;
  assert.throws(() => validateConfig(startup), /apkPath/i);
});

test('browser and Android tools produce agent-bound evidence', async t => {
  const executed = [];
  const execute = async (_command, args) => {
    executed.push(args);
    const stdout = args.includes('devices') ? 'emulator-5554          device product:sdk\r\n' :
      args.includes('dumpsys') ? 'mCurrentFocus=Window{ com.example.app/.MainActivity }' : 'ok';
    return { code: 0, stdout, stderr: '' };
  };
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-fixture', { browserType, execute });
  t.after(() => runtime.close());

  const doctor = await runtime.doctor();
  assert.equal(doctor.browser.ready, true);
  assert.equal(doctor.android.ready, true);

  const opened = await runtime.call('qa', 'browser_open', { path: '/login' });
  assert.equal(opened.url, 'http://127.0.0.1:3000/login');
  assert.match(opened.evidenceRef, /^\[live:live-[0-9]+\]$/);
  const snapshot = await runtime.call('qa', 'browser_snapshot', {});
  assert.match(snapshot.text, /Dashboard/);
  await runtime.call('qa', 'browser_press', { selector: '#continue', keyboardKey: 'Enter' });
  assert.ok(calls.some(item => Array.isArray(item) && item[0] === 'press' && item[1] === 'Enter'));
  const textAssertion = await runtime.call('qa', 'browser_assert_text', { check: 'Dashboard visible', text: 'Dashboard' });
  assert.equal(textAssertion.assertionStatus, 'passed');
  const urlAssertion = await runtime.call('qa', 'browser_assert_url', { check: 'Login URL', path: '/login' });
  assert.equal(urlAssertion.assertionStatus, 'passed');
  page.current = 'http://127.0.0.1:3000/login?next=%2Fdashboard';
  const ignoreQuery = await runtime.call('qa', 'browser_assert_url', { check: 'Login path', path: '/login', queryMode: 'ignore' });
  assert.equal(ignoreQuery.assertionStatus, 'passed');
  const exactQuery = await runtime.call('qa', 'browser_assert_url', { check: 'Exact login URL', path: '/login' });
  assert.equal(exactQuery.assertionStatus, 'failed');
  const failedAssertion = await runtime.call('qa', 'browser_assert_text', { check: 'Error shown', text: 'Missing text' });
  assert.equal(failedAssertion.assertionStatus, 'failed');
  const textAssertionId = textAssertion.evidenceRef.match(/\[live:(live-[0-9]+)\]/)[1];
  assert.deepEqual(runtime.evidenceFor('qa').get(textAssertionId), {
    checkName: 'Dashboard visible', status: 'passed', kind: 'text_present'
  });
  await assert.rejects(() => runtime.call('qa', 'browser_open', { path: 'https://example.com' }), /NOT_ALLOWED/);

  const devices = await runtime.call('qa', 'android_devices', {});
  assert.match(devices.output, /emulator-5554/);
  await runtime.call('qa', 'android_start_app', {});
  await runtime.call('qa', 'android_input_text', { text: 'qa user@example.com' });
  await assert.rejects(() => runtime.call('qa', 'android_input_text', { text: 'bad;command' }), /NOT_SAFE/);
  assert.ok(runtime.evidenceIds('qa').size >= 5);
  assert.ok(executed.some(args => args.includes('monkey')));
});

test('Android app launch waits for the configured package to reach foreground', async () => {
  let focusChecks = 0;
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-foreground-wait', {
    execute: async (_command, args) => ({ code: 0, stderr: '', stdout: args.includes('dumpsys')
      ? `mCurrentFocus=Window{ ${++focusChecks >= 3 ? 'com.example.app/.MainActivity' : 'com.android.launcher/.Home'} }`
      : 'ok' })
  });
  const opened = await runtime.call('qa', 'android_start_app', {});
  assert.equal(opened.package, 'com.example.app');
  assert.equal(focusChecks, 3);
  await runtime.close();
});

test('runtime closes owned targets when an old live operation never settles', async () => {
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-close-stalled');
  let targetsClosed = false;
  runtime.operationQueues.set('browser:stalled', new Promise(() => {}));
  runtime.startup = { close: async () => { targetsClosed = true; } };
  await runtime.close({ queueDrainTimeoutMs: 20 });
  assert.equal(targetsClosed, true);
  assert.equal(runtime.closed, true);
});

test('browser screenshots mask editable fields', async () => {
  page.current = 'http://127.0.0.1:3000/login';
  page.screenshotOptions = null;
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-mask', { browserType, execute: async () => ({ code: 0, stdout: 'ok', stderr: '' }) });
  await runtime.call('qa', 'browser_screenshot', { name: 'masked' });
  assert.equal(page.screenshotOptions.maskColor, '#000000');
  assert.equal(page.screenshotOptions.mask.length, 1);
  await runtime.close();
});

test('concurrent first browser calls share one Chromium launch', async () => {
  let launches = 0;
  const concurrentBrowser = { async launch() {
    launches += 1;
    await new Promise(resolve => setTimeout(resolve, 10));
    return {
      async newContext() { return { async route() {}, async newPage() { return { ...page, current: 'about:blank' }; }, async close() {} }; },
      async close() {}
    };
  } };
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-launch', { browserType: concurrentBrowser, execute: async () => ({ code: 0, stdout: 'ok', stderr: '' }) });
  await Promise.all([
    runtime.call('qa', 'browser_open', { path: '/one' }),
    runtime.call('other-agent', 'browser_open', { path: '/two' })
  ]);
  assert.equal(launches, 1);
  await runtime.close();
});

test('browser context reset closes and discards only that agent session', async () => {
  let contexts = 0;
  let closes = 0;
  const isolatedBrowser = { async launch() { return {
    async newContext() {
      const id = ++contexts;
      return {
        async route() {},
        async newPage() { return { ...page, current: 'about:blank', contextId: id }; },
        async close() { closes += 1; }
      };
    },
    async close() {}
  }; } };
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-reset', { browserType: isolatedBrowser });
  await runtime.call('qa', 'browser_open', { path: '/first' });
  await runtime.call('other-agent', 'browser_open', { path: '/other' });
  const reset = await runtime.call('qa', 'browser_reset_context', {});
  assert.equal(reset.reset, true);
  assert.equal(closes, 1);
  assert.equal(runtime.pages.has('qa'), false);
  assert.equal(runtime.pages.has('other-agent'), true);
  await runtime.call('qa', 'browser_open', { path: '/fresh' });
  assert.equal(contexts, 3);
  assert.equal(runtime.pages.get('qa').page.contextId, 3);
  await runtime.close();
});

test('a cancelled queued browser operation never starts after the active operation finishes', async () => {
  let releaseFirst;
  let markStarted;
  const firstStarted = new Promise(resolve => { markStarted = resolve; });
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let secondStarted = false;
  const queuedPage = {
    current: 'about:blank',
    async goto(url) {
      if (url.endsWith('/first')) { markStarted(); await firstGate; }
      if (url.endsWith('/second')) secondStarted = true;
      this.current = url;
    },
    url() { return this.current; },
    async title() { return 'Fixture'; }
  };
  const queuedBrowser = { async launch() { return {
    async newContext() { return { async route() {}, async newPage() { return queuedPage; }, async close() {} }; },
    async close() {}
  }; } };
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-cancelled-queue', { browserType: queuedBrowser });
  const first = runtime.call('qa', 'browser_open', { path: '/first' });
  await firstStarted;
  const controller = new AbortController();
  const second = runtime.call('qa', 'browser_open', { path: '/second' }, { signal: controller.signal });
  controller.abort();
  releaseFirst();
  await first;
  await assert.rejects(second, /LIVE_QA_CANCELLED/);
  assert.equal(secondStarted, false);
  assert.equal(runtime.operations.length, 1);
  await runtime.close();
});

test('browser evidence denies non-http schemes and foreign origins by default', async t => {
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-scheme-guard', { browserType });
  t.after(async () => { page.current = 'about:blank'; await runtime.close(); });
  const allowedPage = { url: () => 'http://127.0.0.1:3000/dashboard' };
  assert.doesNotThrow(() => runtime.assertPageAllowed(allowedPage));
  for (const url of ['https://example.com/', 'data:text/html,fixture', 'blob:http://127.0.0.1:3000/id',
    'file:///tmp/fixture.html', 'about:blank']) {
    assert.throws(() => runtime.assertPageAllowed({ url: () => url }), /NAVIGATION_NOT_ALLOWED/);
  }
  page.current = 'data:text/html,fixture';
  await assert.rejects(() => runtime.call('qa', 'browser_snapshot', {}), /NAVIGATION_NOT_ALLOWED/);
  assert.equal(runtime.operations.length, 0);
});

test('Android explicit activity starts through am without a shell', async () => {
  const config = structuredClone(baseConfig);
  config.live.android.activity = 'com.example.app/.MainActivity';
  const calls = [];
  const execute = async (command, args) => { calls.push({ command, args }); return { code: 0,
    stdout: args.includes('dumpsys') ? 'mCurrentFocus=Window{ com.example.app/.MainActivity }' : 'ok', stderr: '' }; };
  const runtime = new LiveQaRuntime(config, '/tmp/live-activity', { browserType, execute });
  const result = await runtime.call('qa', 'android_start_app', {});
  assert.equal(result.activity, 'com.example.app/.MainActivity');
  assert.deepEqual(calls[0], { command: 'adb', args: ['-s', 'emulator-5554', 'shell', 'am', 'start', '-W', '-n', 'com.example.app/.MainActivity'] });
});

test('Android screenshot is captured as binary stdout without host path translation', async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const observed = [];
  const execute = async (_command, args, options) => {
    if (args.includes('dumpsys')) return { code: 0, stdout: 'mCurrentFocus=Window{ com.example.app/.MainActivity }', stderr: '' };
    assert.ok(args.includes('exec-out'));
    assert.equal(options.binaryStdout, true);
    return { code: 0, stdout: png, stderr: '' };
  };
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-binary', { browserType, execute, onOperation: item => observed.push(item) });
  const result = await runtime.call('qa', 'android_screenshot', { name: 'screen' });
  assert.deepEqual(await readFile(result.artifact), png);
  assert.deepEqual(observed.map(item => [item.agentId, item.tool]), [['qa', 'android_screenshot']]);
});

test('Android foreground guard uses top resumed activity when newer window dumps omit focus fields', async () => {
  const calls = [];
  const execute = async (_command, args) => {
    calls.push(args);
    return { code: 0, stdout: args.includes('window') ? 'Window Manager state' :
      'topResumedActivity=ActivityRecord{123 u0 com.example.app/.MainActivity t1}', stderr: '' };
  };
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-android-top-resumed', { browserType, execute });
  await runtime.assertAndroidAppForeground();
  assert.equal(calls.length, 2);
  const foreign = new LiveQaRuntime(baseConfig, '/tmp/live-android-top-foreign', { browserType,
    execute: async (_command, args) => ({ code: 0, stdout: args.includes('window') ? 'Window Manager state' :
      'topResumedActivity=ActivityRecord{123 u0 com.other.app/.MainActivity t1}', stderr: '' }) });
  await assert.rejects(() => foreign.assertAndroidAppForeground(), /ANDROID_APP_NOT_FOREGROUND/);
});

test('Android foreground guard rejects a system dialog even when the target app remains focused underneath', async () => {
  const config = structuredClone(baseConfig);
  const execute = async (_command, args) => ({ code: 0, stdout: args.includes('dumpsys') ?
    'mCurrentFocus=Window{42 u0 Application Not Responding: com.android.systemui}\n' +
    'mFocusedApp=AppWindowToken{43 com.example.app/.MainActivity}' : '', stderr: '' });
  const runtime = new LiveQaRuntime(config, '/tmp/live-system-dialog', { browserType, execute });
  await assert.rejects(() => runtime.assertAndroidAppForeground(), /ANDROID_APP_NOT_FOREGROUND/);
  await assert.rejects(() => runtime.call('qa', 'android_tap', { x: 100, y: 200 }), /ANDROID_APP_NOT_FOREGROUND/);
  assert.equal(runtime.operations.length, 0);
});

test('Android UI dump reports a non-idle animated screen without treating it as evidence', async () => {
  const calls = [];
  const execute = async (_command, args) => {
    calls.push(args);
    return { code: 0, stdout: args.includes('uiautomator') ? 'ERROR: could not get idle state.' : '', stderr: '' };
  };
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-android-non-idle', { browserType, execute });
  await assert.rejects(() => runtime.androidUiXml(), /ANDROID_UI_NOT_IDLE/);
  assert.equal(calls.some(args => args.includes('cat')), false);
  assert.equal(calls.some(args => args.includes('rm')), true);
});

test('Android UI dump retries a transient null root before reading evidence', async () => {
  const calls = []; let dumps = 0;
  const execute = async (_command, args) => {
    calls.push(args);
    if (args.includes('uiautomator')) {
      dumps++;
      return { code: 0, stdout: dumps === 1 ? '' : 'UI hierarchy dumped',
        stderr: dumps === 1 ? 'ERROR: null root node returned by UiTestAutomationBridge.' : '' };
    }
    if (args.includes('cat')) return { code: 0, stdout: '<hierarchy><node text="Ready" /></hierarchy>', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-android-retry', { browserType, execute });
  assert.match(await runtime.androidUiXml(), /text="Ready"/);
  assert.equal(dumps, 2);
  assert.equal(calls.filter(args => args.includes('cat')).length, 1);
  assert.equal(calls.filter(args => args.includes('rm')).length, 2);
});

test('Android screenshots are default-deny unless explicitly enabled', async () => {
  const config = structuredClone(baseConfig);
  config.live.android.allowScreenshots = false;
  let executed = false;
  const runtime = new LiveQaRuntime(config, '/tmp/live-screenshot-denied', { browserType, execute: async () => {
    executed = true; return { code: 0, stdout: '', stderr: '' };
  } });
  await assert.rejects(() => runtime.call('qa', 'android_screenshot', { name: 'denied' }), /SCREENSHOTS_NOT_ALLOWED/);
  assert.equal(executed, false);
});

test('Android operations are device-serialized and reject capture outside the configured app', async () => {
  let active = 0, maxActive = 0;
  const execute = async (_command, args) => {
    active += 1; maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active -= 1;
    return { code: 0, stdout: args.includes('dumpsys') ? 'mCurrentFocus=Window{ com.example.app/.MainActivity }' : 'ok', stderr: '' };
  };
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-serialized', { browserType, execute });
  await Promise.all([
    runtime.call('qa', 'android_tap', { x: 10, y: 20 }),
    runtime.call('other-agent', 'android_tap', { x: 30, y: 40 })
  ]);
  assert.equal(maxActive, 1);

  const foreign = new LiveQaRuntime(baseConfig, '/tmp/live-foreign', { browserType, execute: async () => ({
    code: 0, stdout: 'mCurrentFocus=Window{ com.other.app/.MainActivity }', stderr: ''
  }) });
  await assert.rejects(() => foreign.call('qa', 'android_dump_ui', {}), /NOT_FOREGROUND/);
  assert.equal(foreign.operations.length, 0);

  const prefixCollision = new LiveQaRuntime(baseConfig, '/tmp/live-prefix', { browserType, execute: async () => ({
    code: 0, stdout: 'mCurrentFocus=Window{ com.example.app.evil/.MainActivity }', stderr: ''
  }) });
  await assert.rejects(() => prefixCollision.call('qa', 'android_dump_ui', {}), /NOT_FOREGROUND/);
});

test('Android UI dump cleanup runs even when uiautomator dump fails', async () => {
  const calls = [];
  const execute = async (_command, args) => {
    calls.push(args);
    if (args.includes('dumpsys')) return { code: 0, stdout: 'mCurrentFocus=Window{ com.example.app/.MainActivity }', stderr: '' };
    if (args.includes('uiautomator')) return { code: 1, stdout: '', stderr: 'failed' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-dump-cleanup', { browserType, execute });
  await assert.rejects(() => runtime.call('qa', 'android_dump_ui', {}), /ADB_COMMAND_FAILED/);
  assert.ok(calls.some(args => args.includes('rm') && args.includes('-f')));
});

test('Android text assertions inspect decoded visible labels, not raw resource identifiers', async () => {
  const xml = '<?xml version="1.0"?><hierarchy><node text="Welcome &amp; learn" resource-id="com.example.app:id/hidden_target" content-desc="Continue &#x2192;"/></hierarchy>';
  const execute = async (_command, args) => {
    if (args.includes('dumpsys')) return { code: 0, stdout: 'mCurrentFocus=Window{ com.example.app/.MainActivity }', stderr: '' };
    if (args.includes('cat')) return { code: 0, stdout: xml, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-visible-text', { browserType, execute });
  const text = await runtime.call('qa', 'android_assert_text', { check: 'Welcome label', text: 'Welcome & learn' });
  const description = await runtime.call('qa', 'android_assert_text', { check: 'Continue action', text: 'Continue →' });
  const resourceId = await runtime.call('qa', 'android_assert_text', { check: 'Resource identifier hidden', text: 'hidden_target' });
  assert.equal(text.assertionStatus, 'passed');
  assert.equal(description.assertionStatus, 'passed');
  assert.equal(resourceId.assertionStatus, 'failed');
});

test('Android positive text assertion waits for a loading WebView before recording one result', async () => {
  let dumps = 0;
  const execute = async (_command, args) => {
    if (args.includes('dumpsys')) return { code: 0, stdout: 'mCurrentFocus=Window{ com.example.app/.MainActivity }', stderr: '' };
    if (args.includes('cat')) return { code: 0, stdout: ++dumps < 3
      ? '<hierarchy><node text=""/></hierarchy>'
      : '<hierarchy><node text="count is 0"/></hierarchy>', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-loading-webview', { browserType, execute });
  const result = await runtime.call('qa', 'android_assert_text', { check: 'Initial counter', text: 'count is 0' });
  assert.equal(result.assertionStatus, 'passed');
  assert.equal(dumps, 3);
  assert.equal(runtime.operations.length, 1);
});

test('Android system error dialog blocks app assertions without recording a false failure', async () => {
  const execute = async (_command, args) => {
    if (args.includes('devices')) return { code: 0, stdout: 'emulator-5554 device\n', stderr: '' };
    if (args.includes('dumpsys')) return { code: 0, stdout: 'mCurrentFocus=Window{ com.example.app/.MainActivity }', stderr: '' };
    if (args.includes('cat')) return { code: 0, stdout: '<hierarchy><node package="android" text="System UI isn\'t responding" resource-id="android:id/alertTitle"/><node package="android" text="Close app" resource-id="android:id/aerr_close"/></hierarchy>', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-system-dialog', { browserType, execute });
  const health = await runtime.doctor();
  assert.deepEqual(health.android, { enabled: true, ready: false, reason: 'ANDROID_SYSTEM_DIALOG_BLOCKING' });
  await assert.rejects(() => runtime.call('qa', 'android_assert_text',
    { check: 'Initial counter', text: 'count is 0' }), /ANDROID_SYSTEM_DIALOG_BLOCKING/);
  assert.equal(runtime.operations.length, 0);
});

test('Android readiness distinguishes a connected emulator from a usable UI', async () => {
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-unready-ui', { browserType,
    execute: async (_command, args) => args.includes('devices')
      ? { code: 0, stdout: 'emulator-5554 device\n', stderr: '' }
      : { code: 1, stdout: '', stderr: 'UI automation unavailable' } });
  const health = await runtime.doctor();
  assert.deepEqual(health.android, { enabled: true, ready: false, reason: 'ANDROID_UI_NOT_READY' });
  assert.equal(runtime.operations.length, 0);
});

test('retrying a live action with the same key returns one result without clicking twice', async t => {
  const runtime = new LiveQaRuntime(baseConfig, '/tmp/live-key-retry', { browserType });
  t.after(() => runtime.close());
  await runtime.call('qa', 'browser_open', { path: '/', key: 'open-counter' });
  const before = calls.filter(item => item === 'click').length;
  const args = { selector: '#counter', key: 'click-counter-once' };
  const [first, retry] = await Promise.all([
    runtime.call('qa', 'browser_click', args),
    runtime.call('qa', 'browser_click', { key: args.key, selector: args.selector })
  ]);
  assert.deepEqual(retry, first);
  assert.equal(calls.filter(item => item === 'click').length - before, 1);
  assert.equal(runtime.operations.length, 2);
  await assert.rejects(() => runtime.call('qa', 'browser_click',
    { selector: '#other', key: args.key }), /IDEMPOTENCY_KEY_CONFLICT/);
});

test('passed and failed claims require evidence created by that agent', () => {
  const report = { summary: 'Live check', handoff: 'None', checks: [
    { name: 'Login', status: 'passed', evidence: ['Observed dashboard [live:live-2]'] }
  ] };
  const output = [
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(report) } }),
    JSON.stringify({ type: 'turn.completed' })
  ].join('\n');
  const matching = new Map([['live-2', { checkName: 'Login', status: 'passed', kind: 'text_present' }]]);
  assert.deepEqual(parseOutput('codex', output, { liveEvidence: matching }), report);
  assert.equal(parseOutput('codex', output, { liveEvidence: new Map([['live-9', { checkName: 'Login', status: 'passed' }]]) }).checks[0].status, 'not_tested');
  const correctedName = parseOutput('codex', output, { liveEvidence: new Map([['live-2', { checkName: 'Other', status: 'passed' }]]) });
  assert.deepEqual(correctedName.checks[0], { name: 'Other', status: 'passed', evidence:
    ['Recorded assertion [live:live-2]; provider label or outcome corrected to match the runtime result.'] });
  const correctedFailure = parseOutput('codex', output, { liveEvidence: new Map([['live-2', { checkName: 'Login', status: 'failed' }]]) });
  assert.equal(correctedFailure.checks[0].status, 'failed');
  assert.deepEqual(correctedFailure.checks[0].evidence,
    ['Recorded assertion [live:live-2]; provider label or outcome corrected to match the runtime result.']);
  assert.equal(parseOutput('codex', output, { liveEvidence: new Map([['live-2', { checkName: 'Login', status: 'skipped' }]]) }).checks[0].status, 'not_tested');

  const mixedOwnership = structuredClone(report);
  mixedOwnership.checks[0].evidence[0] += ' plus foreign evidence [live:live-7]';
  const mixedOutput = [
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(mixedOwnership) } }),
    JSON.stringify({ type: 'turn.completed' })
  ].join('\n');
  const foreign = parseOutput('codex', mixedOutput, { liveEvidence: matching });
  assert.deepEqual(foreign.checks.map(check => check.status), ['passed', 'not_tested']);
  const split = parseOutput('codex', mixedOutput, { liveEvidence: new Map([
    ['live-2', { checkName: 'Login', status: 'passed' }],
    ['live-7', { checkName: 'Different check', status: 'failed' }]
  ]) });
  assert.deepEqual(split.checks.map(check => [check.name, check.status]),
    [['Login', 'passed'], ['Different check', 'failed']]);
  assert.deepEqual(split.checks.map(check => check.evidence[0].includes('[live:live-7]')),
    [false, true]);
  const screenshotAndAssertion = parseOutput('codex', mixedOutput, { liveEvidence: new Map([
    ['live-2', { checkName: 'Login', status: 'passed' }],
    ['live-7', null]
  ]) });
  assert.deepEqual(screenshotAndAssertion.checks.map(check => check.status), ['passed']);
  assert.equal(parseOutput('codex', output, { liveEvidence: new Map([['live-2', null]]) }).checks[0].status, 'not_tested');
  const noReference = structuredClone(report);
  noReference.checks[0].evidence = [];
  const noReferenceOutput = [
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(noReference) } }),
    JSON.stringify({ type: 'turn.completed' })
  ].join('\n');
  assert.equal(parseOutput('codex', noReferenceOutput, { liveEvidence: matching }).checks[0].status, 'not_tested');

  const reused = structuredClone(report);
  reused.checks.push({ name: 'Other feature', status: 'failed', evidence: ['Reused the same operation [live:live-2]'] });
  const reusedOutput = [
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(reused) } }),
    JSON.stringify({ type: 'turn.completed' })
  ].join('\n');
  assert.deepEqual(parseOutput('codex', reusedOutput, { liveEvidence: matching }).checks.map(check => check.status),
    ['passed', 'not_tested']);
});

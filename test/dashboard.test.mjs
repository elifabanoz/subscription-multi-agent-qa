import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, mkdir, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunDashboard, citedSourcePaths, dashboardSnapshot } from '../src/dashboard.mjs';

const record = {
  repository: 'example/project', commit: '1234567890abcdef', mode: 'live-team-qa', totalTurns: 2,
  limits: { maxMessages: 20 },
  taskDefinitions: [{ id: 'frontend', provider: 'claude', role: 'client', focus: 'Check login and navigation behavior.' }],
  tasks: { frontend: { provider: 'claude', state: 'running', turns: 2, result: { summary: 'Checking UI', checks: [] }, history: ['private'] } },
  messages: [{ id: 'm1', from: 'frontend', to: 'backend', kind: 'question', scenarioId: 'login',
    body: '<script>alert(1)</script>', acknowledged: false }],
  activity: [{ sequence: 1, timestamp: '2026-01-01T00:00:00Z', type: 'message.sent', from: 'frontend', to: 'backend', kind: 'question', scenarioId: 'login', body: 'What does 401 return?' }],
  live: { capabilities: { browser: true, android: true, androidScreenshots: false },
    operations: [{ id: 'live-1', agentId: 'frontend', tool: 'browser_screenshot', timestamp: '2026-01-01T00:00:00Z', artifact: '/private/run/screen.png' }] }
};

test('dashboard snapshot exposes explicit collaboration data without task history or artifact paths', () => {
  const snapshot = dashboardSnapshot(record);
  assert.equal(snapshot.tasks[0].summary, 'Checking UI');
  assert.equal(snapshot.tasks[0].focus, 'Check login and navigation behavior.');
  assert.equal(snapshot.tasks[0].history, undefined);
  assert.equal(snapshot.outcome.status, 'running');
  assert.equal(snapshot.messages[0].body, '<script>alert(1)</script>');
  assert.equal(snapshot.messages[0].inReplyTo, null);
  assert.deepEqual(snapshot.messageBudget, {
    messagesUsed: 1, repliesReserved: 1, effectiveUsed: 2, maxMessages: 20, maxMessagesPerAgent: 20,
    label: '1 message · 2/20 budget · 1 reply reserved · 20 sends/agent'
  });
  assert.equal(snapshot.operations[0].artifact, 'screen.png');
  assert.equal(snapshot.operations[0].verification, null);
  assert.deepEqual(snapshot.liveCapabilities, { browser: true, android: true, androidScreenshots: false });
  assert.equal(snapshot.activity[0].from, 'frontend');
  assert.deepEqual(snapshot.provenance, {
    version: null,
    dirtyCheckout: null,
    liveUiTestsExecuted: null,
    evidenceIndependentlyVerified: null
  });
});

test('dashboard activity retains safe relative source paths but rejects absolute paths', () => {
  const snapshot = dashboardSnapshot({ ...record, activity: [
    { type: 'source.read', agentId: 'frontend', path: 'src/app.mjs' },
    { type: 'source.read', agentId: 'frontend', path: '../private.env' },
    { type: 'source.read', agentId: 'frontend', path: '/home/user/private.env' },
    { type: 'source.read', agentId: 'frontend', path: 'https://example.com/token' }
  ] });
  assert.deepEqual(snapshot.activity.map(item => item.path), ['src/app.mjs', null, null, null]);
});

test('source citations are distinct from confirmed reads and keep only safe paths', () => {
  assert.deepEqual(citedSourcePaths([{ evidence: [
    'app/counter.js:2 and app/counter.js:4',
    'https://example.com/x.js:9 and ../private.env:1'
  ] }]), ['app/counter.js']);
  const snapshot = dashboardSnapshot({ ...record, activity: [
    { type: 'source.cited', agentId: 'frontend', path: 'app/counter.js' }
  ] });
  assert.equal(snapshot.activity[0].type, 'source.cited');
  assert.equal(snapshot.activity[0].path, 'app/counter.js');
});

test('dashboard exposes a newly added specialist and its reason', () => {
  const snapshot = dashboardSnapshot({ ...record,
    taskDefinitions: [...record.taskDefinitions, { id: 'payment-review', provider: 'codex',
      role: 'Payments', focus: 'Review checkout.' }],
    tasks: { ...record.tasks, 'payment-review': { state: 'pending', provider: 'codex', turns: 0 } },
    activity: [{ type: 'agent.added', agentId: 'payment-review', from: 'frontend',
      provider: 'codex', role: 'Payments', reason: 'Checkout found in source.' }] });
  assert.equal(snapshot.tasks[1].role, 'Payments');
  assert.equal(snapshot.activity[0].reason, 'Checkout found in source.');
  assert.equal(snapshot.activity[0].from, 'frontend');
});

test('dashboard work notes cite bounded relative source locations from reported evidence', () => {
  const snapshot = dashboardSnapshot({ ...record, tasks: { frontend: { ...record.tasks.frontend,
    result: { summary: 'Reviewed the login flow', checks: [{ name: 'Login', status: 'source_observation', evidence: [
      'Observed src/login.mjs:8 and src/auth/session.ts:21; repeated src/login.mjs:8.',
      'Remote https://example.com:80 is not a source file. [live:live-1]',
      'More src/a.ts:1 src/b.ts:2 src/c.ts:3 src/d.ts:4'
    ] }] } } } });
  assert.deepEqual(snapshot.tasks[0].checkDetails, [{ name: 'Login', status: 'source_observation',
    sources: ['src/login.mjs:8', 'src/auth/session.ts:21', 'src/a.ts:1', 'src/b.ts:2'] }]);
  assert.equal(JSON.stringify(snapshot).includes('Remote https://'), false);
});

test('dashboard snapshot exposes bounded run provenance without inventing missing booleans', () => {
  const snapshot = dashboardSnapshot({ ...record, version: '0.6.0', dirtyCheckout: false,
    liveUiTestsExecuted: true, evidenceIndependentlyVerified: false });
  assert.deepEqual(snapshot.provenance, {
    version: '0.6.0',
    dirtyCheckout: false,
    liveUiTestsExecuted: true,
    evidenceIndependentlyVerified: false
  });
  const withStartup = dashboardSnapshot({ ...record, live: { ...record.live,
    startup: { browser: 'started', android: 'reused', apk: 'installed' } } });
  assert.deepEqual(withStartup.startup, { browser: 'started', android: 'reused', apk: 'installed' });
  const unknown = dashboardSnapshot({ ...record, live: { ...record.live,
    startup: { browser: 'unverified', android: 'manual', apk: 'unknown' } } });
  assert.deepEqual(unknown.startup, { browser: null, android: null, apk: null });
});

test('dashboard snapshot preserves reply relationships for readable conversations', () => {
  const snapshot = dashboardSnapshot({ ...record, messages: [...record.messages, {
    id: 'm2', from: 'backend', to: 'frontend', kind: 'answer', scenarioId: 'login',
    body: 'The session is cleared.', inReplyTo: 'm1', acknowledged: false
  }] });
  assert.equal(snapshot.messages[1].inReplyTo, 'm1');
  assert.equal(snapshot.messages[1].kind, 'answer');
});

test('dashboard uses the configured per-agent message budget', () => {
  const snapshot = dashboardSnapshot({ ...record, limits: { maxMessages: 20, maxMessagesPerAgent: 3 } });
  assert.equal(snapshot.messageBudget.maxMessagesPerAgent, 3);
  assert.match(snapshot.messageBudget.label, /3 sends\/agent/);
});

test('dashboard outcome exposes failure, interruption and follow-up reasons', () => {
  const interrupted = dashboardSnapshot({ ...record, finishedAt: '2026-01-01T01:00:00Z', stopReason: 'INTERRUPTED',
    tasks: { frontend: { provider: 'claude', state: 'failed', turns: 2, reason: 'INTERRUPTED' } } });
  assert.deepEqual(interrupted.outcome, { status: 'interrupted', label: 'Run interrupted', message: 'Run stopped: INTERRUPTED.' });
  assert.equal(interrupted.tasks[0].reason, 'INTERRUPTED');

  const followUp = dashboardSnapshot({ ...record, finishedAt: '2026-01-01T01:00:00Z',
    tasks: { frontend: { provider: 'claude', state: 'completed', turns: 2, initialComplete: true,
      followUpState: 'blocked', followUpReason: 'TURN_BUDGET_EXHAUSTED' } } });
  assert.equal(followUp.outcome.status, 'issues');
  assert.equal(followUp.tasks[0].followUpReason, 'TURN_BUDGET_EXHAUSTED');

  const incomplete = dashboardSnapshot({ ...record, finishedAt: '2026-01-01T01:00:00Z' });
  assert.equal(incomplete.outcome.status, 'issues');
  assert.equal(incomplete.outcome.label, 'Run ended with incomplete agents');

  const malformedActivity = dashboardSnapshot({ ...record, activity: [{}] });
  assert.equal(malformedActivity.activity[0].type, 'unknown');
});

test('dashboard never reports success when checks failed, are suspected or were not executed', () => {
  const finished = { ...record, finishedAt: '2026-01-01T01:00:00Z' };
  const withChecks = checks => dashboardSnapshot({ ...finished, tasks: {
    frontend: { provider: 'claude', state: 'completed', turns: 2, result: { summary: 'Done', checks } }
  } });

  const failed = withChecks([{ name: 'Login', status: 'failed', evidence: ['[live:live-1]'] }]);
  assert.equal(failed.outcome.status, 'issues');
  assert.equal(failed.outcome.label, 'Completed with failed checks');
  assert.equal(failed.checkSummary.failed, 1);

  const suspected = withChecks([{ name: 'Login', status: 'suspected_issue', evidence: ['src/login.mjs:8'] }]);
  assert.equal(suspected.outcome.status, 'findings');
  assert.equal(suspected.outcome.label, 'Review completed with findings');

  const notTested = withChecks([{ name: 'Login', status: 'not_tested', evidence: [] }]);
  assert.equal(notTested.outcome.status, 'review');
  assert.equal(notTested.outcome.label, 'Review completed with gaps');

  const sourceOnly = withChecks([{ name: 'Input validation', status: 'source_observation', evidence: ['src/api.mjs:8'] }]);
  assert.equal(sourceOnly.outcome.status, 'review');
  assert.equal(sourceOnly.outcome.label, 'Source review completed');

  const passed = withChecks([{ name: 'Login', status: 'passed', evidence: ['[live:live-1]'] }]);
  assert.equal(passed.outcome.status, 'completed');
  assert.equal(passed.outcome.label, 'Completed successfully');
});

test('dashboard is loopback-only, token-scoped and writes a safe static archive', async t => {
  const dashboard = new RunDashboard(record);
  const url = await dashboard.listen();
  t.after(() => dashboard.close());
  assert.match(url, /^http:\/\/127\.0\.0\.1:[0-9]+\/[a-f0-9]{48}\/$/);

  const html = await fetch(url);
  assert.equal(html.status, 200);
  assert.equal(html.headers.get('x-frame-options'), 'DENY');
  const htmlText = await html.text();
  assert.match(htmlText, /Team conversation/);
  assert.match(htmlText, /Source observations are leads, not confirmed defects/);

  const state = await fetch(new URL('state', url));
  assert.equal(state.status, 200);
  const stateJson = await state.json();
  assert.equal(stateJson.messages.length, 1);
  assert.equal(stateJson.messageBudget.label, '1 message · 2/20 budget · 1 reply reserved · 20 sends/agent');
  const denied = await fetch(new URL('/wrong/state', url));
  assert.equal(denied.status, 404);
  assert.equal((await fetch(new URL(`/${dashboard.token}suffix/state`, url))).status, 404);
  const wrongHostStatus = await new Promise((resolveStatus, rejectStatus) => {
    const request = httpRequest(new URL('state', url), { headers: { Host: 'example.com' } }, response => {
      response.resume();
      resolveStatus(response.statusCode);
    });
    request.once('error', rejectStatus);
    request.end();
  });
  assert.equal(wrongHostStatus, 404);

  dashboard.update({ ...record, totalTurns: 3 });
  const updated = await (await fetch(new URL('state', url))).json();
  assert.equal(updated.totalTurns, 3);

  const directory = await mkdtemp(join(tmpdir(), 'subscription-qa-dashboard-'));
  const output = join(directory, 'dashboard.html');
  await dashboard.writeStatic(output);
  const archived = await readFile(output, 'utf8');
  assert.doesNotMatch(archived, /Completed run/);
  assert.doesNotMatch(archived, /<script>alert\(1\)<\/script>/);
});

test('dashboard serves only recorded PNG evidence, downloads finished reports and stops on request', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'subscription-qa-evidence-'));
  await mkdir(join(directory, 'live-artifacts'));
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  await writeFile(join(directory, 'live-artifacts', 'screen.png'), image);
  await writeFile(join(directory, 'report.json'), JSON.stringify({ outcome: 'done' }));
  let stopped = 0, reruns = 0, closes = 0;
  const dashboard = new RunDashboard(record, { outputDirectory: directory, onStop: () => { stopped++; },
    onRerun: () => { reruns++; }, onClose: () => { closes++; } });
  const url = await dashboard.listen();
  t.after(() => dashboard.close());
  assert.equal((await fetch(new URL('report', url))).status, 404);
  const screenshot = await fetch(new URL('evidence/live-1', url));
  assert.equal(screenshot.status, 200);
  assert.equal(screenshot.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await screenshot.arrayBuffer()), image);
  assert.equal((await fetch(new URL('evidence/live-2', url))).status, 404);
  assert.equal((await fetch(new URL('stop', url), { method: 'POST' })).status, 202);
  assert.equal(stopped, 1);
  assert.equal((await fetch(new URL('rerun', url), { method: 'POST' })).status, 404);
  assert.equal((await fetch(new URL('close', url), { method: 'POST' })).status, 404);
  dashboard.update({ ...record, finishedAt: '2026-01-01T01:00:00Z' });
  const report = await fetch(new URL('report', url));
  assert.equal(report.status, 200);
  assert.match(report.headers.get('content-disposition'), /attachment/);
  assert.deepEqual(await report.json(), { outcome: 'done' });
  assert.equal((await fetch(new URL('stop', url), { method: 'POST' })).status, 404);
  assert.equal((await fetch(new URL('rerun', url), { method: 'POST' })).status, 202);
  assert.equal(reruns, 1);
  assert.equal((await fetch(new URL('rerun', url), { method: 'POST' })).status, 404);
  assert.equal((await fetch(new URL('close', url), { method: 'POST' })).status, 404);
  assert.equal(closes, 0);
});

test('finished dashboard can close once without rerunning and rejects another token', async t => {
  let closes = 0, reruns = 0;
  const dashboard = new RunDashboard({ ...record, finishedAt: '2026-01-01T01:00:00Z' },
    { onClose: () => { closes++; }, onRerun: () => { reruns++; } });
  const url = await dashboard.listen();
  t.after(() => dashboard.close());
  const html = await (await fetch(url)).text();
  assert.match(html, /id="closeRun"/);
  assert.equal((await fetch(new URL('/wrong-token/close', url), { method: 'POST' })).status, 404);
  assert.equal((await fetch(new URL('close', url), { method: 'POST' })).status, 202);
  assert.equal(closes, 1);
  assert.equal(reruns, 0);
  assert.equal((await fetch(new URL('close', url), { method: 'POST' })).status, 404);
  assert.equal((await fetch(new URL('rerun', url), { method: 'POST' })).status, 404);
});

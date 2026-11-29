import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

const clone = value => JSON.parse(JSON.stringify(value ?? {}));

const checkStatuses = ['passed', 'failed', 'source_observation', 'suspected_issue', 'not_tested'];
const booleanOrNull = value => typeof value === 'boolean' ? value : null;

function summarizeChecks(checks = []) {
  const summary = { total: 0, passed: 0, failed: 0, sourceObservation: 0, suspectedIssue: 0, notTested: 0, unknown: 0 };
  const keys = { passed: 'passed', failed: 'failed', source_observation: 'sourceObservation', suspected_issue: 'suspectedIssue', not_tested: 'notTested' };
  for (const check of checks) {
    summary.total += 1;
    summary[keys[check?.status] ?? 'unknown'] += 1;
  }
  return summary;
}

function sourceReferences(check) {
  const evidence = Array.isArray(check?.evidence) ? check.evidence : [];
  const references = evidence.flatMap(entry => typeof entry === 'string'
    ? [...entry.matchAll(/(?:^|[^\w./])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,8}:\d+)\b/g)].map(match => match[1])
    : []);
  return [...new Set(references)].slice(0, 4);
}

function publicSourcePath(value) {
  if (typeof value !== 'string' || value.length > 512 || !value ||
      value.startsWith('/') || value.includes(':') || value.includes('//') || value.includes('\\') ||
      /[\x00-\x1f]/.test(value) || value.split('/').includes('..')) return null;
  return value;
}

export function citedSourcePaths(checks = []) {
  if (!Array.isArray(checks)) return [];
  return [...new Set(checks.flatMap(check => sourceReferences(check)
    .map(reference => publicSourcePath(reference.replace(/:\d+$/, '')))
    .filter(Boolean)))].slice(0, 20);
}

export function dashboardSnapshot(record = {}) {
  const definitions = new Map((record.taskDefinitions ?? []).map(task => [task.id, task]));
  const taskIds = new Set([...definitions.keys(), ...Object.keys(record.tasks ?? {})]);
  const tasks = [...taskIds].map(id => {
    const state = record.tasks?.[id] ?? {};
    const checks = Array.isArray(state.result?.checks) ? state.result.checks : [];
    return {
      id,
      provider: state.provider ?? definitions.get(id)?.provider ?? null,
      role: definitions.get(id)?.role ?? null,
      focus: definitions.get(id)?.focus ?? null,
      state: state.state ?? 'pending',
      turns: state.turns ?? 0,
      reason: state.reason ?? null,
      followUpState: state.followUpState ?? null,
      followUpReason: state.followUpReason ?? null,
      summary: state.result?.summary ?? null,
      checks: checks.length,
      checkSummary: summarizeChecks(checks),
      checkDetails: checks.map(check => ({
        name: typeof check?.name === 'string' ? check.name : 'Unnamed check',
        status: checkStatuses.includes(check?.status) ? check.status : 'unknown',
        sources: sourceReferences(check)
      }))
    };
  });
  const messages = (record.messages ?? []).map(message => ({
    id: message.id,
    from: message.from,
    to: message.to,
    kind: message.kind,
    scenarioId: message.scenarioId,
    body: message.body,
    inReplyTo: message.inReplyTo ?? null,
    createdAt: message.createdAt ?? null,
    acknowledged: Boolean(message.acknowledged),
    replyId: message.replyId ?? null
  }));
  const maxMessages = Number.isInteger(record.limits?.maxMessages) && record.limits.maxMessages > 0 ? record.limits.maxMessages : null;
  const configuredPerAgent = Number.isInteger(record.limits?.maxMessagesPerAgent) && record.limits.maxMessagesPerAgent > 0 ? record.limits.maxMessagesPerAgent : null;
  const repliesReserved = messages.filter(message => ['question', 'task'].includes(message.kind) && !message.replyId).length;
  const messageLabel = `${messages.length} message${messages.length === 1 ? '' : 's'}`;
  const budgetLabel = maxMessages ? [messageLabel, `${messages.length + repliesReserved}/${maxMessages} budget`,
    repliesReserved ? `${repliesReserved} repl${repliesReserved === 1 ? 'y' : 'ies'} reserved` : null,
    tasks.length ? `${configuredPerAgent ?? Math.max(1, Math.floor(maxMessages / tasks.length))} sends/agent` : null].filter(Boolean).join(' · ') : messageLabel;
  const messageBudget = {
    messagesUsed: messages.length,
    repliesReserved,
    effectiveUsed: messages.length + repliesReserved,
    maxMessages,
    maxMessagesPerAgent: configuredPerAgent ?? (maxMessages && tasks.length ? Math.max(1, Math.floor(maxMessages / tasks.length)) : null),
    label: budgetLabel
  };
  const operations = (record.live?.operations ?? []).map(operation => ({
    id: operation.id,
    agentId: operation.agentId,
    tool: operation.tool,
    timestamp: operation.timestamp,
    artifact: operation.artifact ? basename(operation.artifact) : null,
    verification: operation.verification ? {
      checkName: operation.verification.checkName,
      status: operation.verification.status,
      kind: operation.verification.kind
    } : null
  }));
  const liveCapabilities = {
    browser: booleanOrNull(record.live?.capabilities?.browser),
    android: booleanOrNull(record.live?.capabilities?.android),
    androidScreenshots: booleanOrNull(record.live?.capabilities?.androidScreenshots)
  };
  const startup = {
    browser: ['started', 'reused'].includes(record.live?.startup?.browser) ? record.live.startup.browser : null,
    android: ['started', 'reused'].includes(record.live?.startup?.android) ? record.live.startup.android : null,
    apk: record.live?.startup?.apk === 'installed' ? 'installed' : null
  };
  const activity = (record.activity ?? []).slice(-250).map(event => ({
    sequence: event.sequence ?? null,
    timestamp: event.timestamp ?? null,
    type: event.type ?? 'unknown',
    agentId: event.agentId ?? null,
    provider: event.provider ?? null,
    role: event.role ?? null,
    turn: event.turn ?? null,
    state: event.state ?? null,
    reason: event.reason ?? null,
    tool: event.tool ?? null,
    path: publicSourcePath(event.path),
    artifact: event.artifact ? basename(event.artifact) : null,
    from: event.from ?? null,
    to: event.to ?? null,
    kind: event.kind ?? null,
    scenarioId: event.scenarioId ?? null,
    body: event.body ?? null,
    messageCount: event.messageCount ?? null
  }));
  const failedTasks = tasks.filter(task => ['failed', 'blocked'].includes(task.state));
  const incompleteTasks = tasks.filter(task => !['completed', 'failed', 'blocked'].includes(task.state));
  const followUpGaps = tasks.filter(task => task.followUpState === 'blocked');
  const checkSummary = tasks.reduce((total, task) => {
    for (const key of Object.keys(total)) total[key] += task.checkSummary[key];
    return total;
  }, summarizeChecks());
  const stopReason = record.stopReason ?? null;
  const outcome = !record.finishedAt ? { status: 'running', label: 'In progress', message: 'No agent is in an active turn right now.' } :
    stopReason ? { status: 'interrupted', label: 'Run interrupted', message: `Run stopped: ${stopReason}.` } :
    failedTasks.length ? { status: 'issues', label: 'Completed with issues', message: `${failedTasks.length} agent${failedTasks.length === 1 ? '' : 's'} failed or were blocked.` } :
    incompleteTasks.length ? { status: 'issues', label: 'Run ended with incomplete agents', message: `${incompleteTasks.length} agent${incompleteTasks.length === 1 ? '' : 's'} did not reach a terminal state.` } :
    followUpGaps.length ? { status: 'issues', label: 'Completed with follow-up gaps', message: `${followUpGaps.length} follow-up${followUpGaps.length === 1 ? '' : 's'} could not be processed.` } :
    checkSummary.failed ? { status: 'issues', label: 'Completed with failed checks', message: `${checkSummary.failed} check${checkSummary.failed === 1 ? '' : 's'} failed.` } :
    checkSummary.suspectedIssue ? { status: 'findings', label: 'Review completed with findings', message: `${checkSummary.suspectedIssue} suspected issue${checkSummary.suspectedIssue === 1 ? '' : 's'} require review.` } :
    (checkSummary.notTested || checkSummary.unknown) ? { status: 'review', label: 'Review completed with gaps', message: `${checkSummary.notTested + checkSummary.unknown} check${checkSummary.notTested + checkSummary.unknown === 1 ? '' : 's'} were not tested or could not be classified.` } :
    checkSummary.sourceObservation ? { status: 'review', label: 'Source review completed', message: `${checkSummary.sourceObservation} source observation${checkSummary.sourceObservation === 1 ? '' : 's'} recorded; no runtime pass is implied.` } :
    { status: 'completed', label: 'Completed successfully', message: 'Run complete.' };
  return clone({
    repository: record.repository ?? null,
    commit: record.commit ?? null,
    mode: record.mode ?? null,
    provenance: {
      version: typeof record.version === 'string' ? record.version : null,
      dirtyCheckout: booleanOrNull(record.dirtyCheckout),
      liveUiTestsExecuted: booleanOrNull(record.liveUiTestsExecuted),
      evidenceIndependentlyVerified: booleanOrNull(record.evidenceIndependentlyVerified)
    },
    startedAt: record.startedAt ?? null,
    finishedAt: record.finishedAt ?? null,
    totalTurns: record.totalTurns ?? tasks.reduce((sum, task) => sum + task.turns, 0),
    stopReason,
    outcome,
    checkSummary,
    tasks,
    messages,
    messageBudget,
    liveCapabilities,
    startup,
    operations,
    activity
  });
}

function page({ token = '', initial = null, canRerun = false, canClose = false, canStop = false, canDownload = false } = {}) {
  const encoded = initial ? Buffer.from(JSON.stringify(initial), 'utf8').toString('base64') : '';
  const prefix = token ? `/${token}` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Subscription QA · Team workspace</title>
<style>
:root{color-scheme:light;--bg:#f5f6f8;--panel:#fff;--line:#e4e7ec;--text:#101828;--muted:#667085;--blue:#2e90fa;--green:#12b76a;--amber:#f79009;--red:#f04438;--purple:#7f56d9}
*{box-sizing:border-box}html,body{margin:0;min-height:100%;background:var(--bg);color:var(--text);font:14px/1.5 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}.topbar{height:66px;background:var(--panel);border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;padding:0 24px;position:sticky;top:0;z-index:5}.brand{display:flex;align-items:center;gap:12px}.logo{width:34px;height:34px;border-radius:9px;background:#101828;color:#fff;display:grid;place-items:center;font-weight:750}.brand-name{font-weight:700;font-size:15px}.run-name{color:var(--muted);font-size:12px}.connection{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:12px}.status-dot{width:8px;height:8px;border-radius:50%;background:var(--amber)}.status-dot.live{background:var(--green)}
.workspace{max-width:1480px;margin:0 auto;padding:18px;display:grid;grid-template-columns:260px minmax(420px,1fr) 330px;gap:14px;height:calc(100vh - 66px)}.pane{background:var(--panel);border:1px solid var(--line);border-radius:12px;box-shadow:0 1px 2px rgba(16,24,40,.04);min-height:0}.pane-head{padding:15px 16px 12px;border-bottom:1px solid var(--line)}.pane-title{font-size:13px;font-weight:700}.pane-subtitle{font-size:11px;color:var(--muted);margin-top:2px}
.agents-pane{display:flex;flex-direction:column}.agents{padding:8px;overflow:auto}.agent{padding:11px;border-radius:9px;display:grid;grid-template-columns:34px minmax(0,1fr);gap:10px;border:1px solid transparent}.agent+.agent{margin-top:3px}.agent.active{background:#eff8ff;border-color:#dbeafe}.avatar{width:34px;height:34px;border-radius:10px;background:#eef2f6;color:#344054;display:grid;place-items:center;font-weight:700;font-size:12px;text-transform:uppercase}.avatar.codex{background:#eef2ff;color:#4338ca}.avatar.claude{background:#fff4ed;color:#c2410c}.agent-top{min-width:0}.agent-name{display:block;font-weight:650;overflow-wrap:anywhere}.agent-state{display:block;font-size:10px;text-transform:capitalize;color:var(--muted);margin-top:1px}.agent-state:before{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;background:#98a2b3;margin-right:5px}.agent-state.running:before{background:var(--blue)}.agent-state.completed:before{background:var(--green)}.agent-state.waiting:before{background:var(--amber)}.agent-state.failed:before,.agent-state.blocked:before{background:var(--red)}.agent-meta{font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px}.agent-focus{font-size:11px;color:#475467;margin-top:5px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.agent-checks{display:flex;flex-wrap:wrap;gap:4px;margin-top:7px}.check-badge{font-size:9px;border-radius:999px;padding:2px 6px;background:#f2f4f7;color:#475467}.check-badge.passed{background:#ecfdf3;color:#027a48}.check-badge.failed{background:#fef3f2;color:#b42318}.check-badge.suspected_issue{background:#fffaeb;color:#b54708}.check-badge.not_tested,.check-badge.unknown{background:#f2f4f7;color:#475467}.check-badge.source_observation{background:#eef4ff;color:#3538cd}
.chat-pane{display:flex;flex-direction:column}.chat-head{padding:14px 18px;border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between}.chat-title{font-weight:700}.chat-meta{font-size:11px;color:var(--muted)}.current-work{margin:12px 16px 0;padding:10px 12px;border:1px solid #b2ddff;background:#eff8ff;border-radius:9px;color:#175cd3;font-size:12px;display:flex;gap:8px;align-items:flex-start}.pulse{width:7px;height:7px;border-radius:50%;background:var(--blue);margin-top:5px;flex:0 0 auto}.chat{padding:18px;overflow:auto;flex:1;scroll-behavior:smooth}.chat-empty{height:100%;display:grid;place-items:center;text-align:center;color:var(--muted)}.chat-empty b{display:block;color:#344054;margin-bottom:4px}.chat-message{display:grid;grid-template-columns:36px minmax(0,1fr);gap:10px;max-width:780px}.chat-message.reply{margin-left:44px;max-width:736px}.chat-message+.chat-message{margin-top:18px}.message-main{min-width:0}.message-head{display:flex;align-items:baseline;gap:6px;font-size:12px}.message-head b{font-size:13px}.message-to,.message-time{color:var(--muted)}.message-time{margin-left:auto;font-size:10px}.reply-context{margin-top:5px;padding-left:9px;border-left:2px solid #d0d5dd;color:var(--muted);font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.bubble{display:inline-block;max-width:100%;margin-top:5px;padding:10px 12px;border:1px solid var(--line);border-radius:3px 12px 12px 12px;background:#f9fafb;white-space:pre-wrap;overflow-wrap:anywhere}.chat-message.answer .bubble{background:#ecfdf3;border-color:#d1fadf}.chat-message.question .bubble,.chat-message.task .bubble{background:#fffaeb;border-color:#fef0c7}.message-tags{display:flex;gap:6px;margin-top:6px}.tag{font-size:10px;color:var(--muted);background:#f2f4f7;border-radius:999px;padding:2px 7px}.tag.kind{text-transform:capitalize}
.side{display:grid;grid-template-rows:minmax(0,1fr) auto;gap:14px;min-height:0}.activity-pane{display:flex;flex-direction:column}.activity{padding:7px 14px 12px;overflow:auto}.event{display:grid;grid-template-columns:8px minmax(0,1fr);gap:9px;padding:10px 0;border-bottom:1px solid #f0f2f5}.event:last-child{border-bottom:0}.event-dot{width:7px;height:7px;border-radius:50%;background:#667085;margin-top:6px}.event.message-sent .event-dot{background:var(--purple)}.event.live-tool .event-dot{background:var(--green)}.event.turn-started .event-dot{background:var(--blue)}.event.turn-finished .event-dot{background:var(--amber)}.event-title{font-size:12px;font-weight:650}.event-detail{font-size:11px;color:var(--muted);margin-top:2px;overflow-wrap:anywhere}.event-time{font-size:10px;color:var(--muted);margin-top:3px}.evidence{padding:10px 14px 14px;max-height:260px;overflow:auto}.evidence-item{padding:9px 0;border-bottom:1px solid #f0f2f5}.evidence-item:last-child{border-bottom:0}.evidence-tool{font:600 11px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;color:#344054}.evidence-meta{font-size:10px;color:var(--muted);margin-top:2px}.empty{padding:24px 12px;text-align:center;color:var(--muted);font-size:12px}.privacy{padding:10px 16px;border-top:1px solid var(--line);color:var(--muted);font-size:10px}
.brand-name,.pane-title,.chat-title{margin:0}.run-status{display:flex;align-items:center;justify-content:flex-end;gap:10px;flex-wrap:wrap}.provenance{display:flex;justify-content:flex-end;gap:5px;flex-wrap:wrap}.provenance-chip{font-size:10px;border:1px solid var(--line);border-radius:999px;padding:2px 7px;background:#f9fafb;color:#475467;white-space:nowrap}.provenance-chip.good{background:#ecfdf3;border-color:#d1fadf;color:#027a48}.provenance-chip.warn{background:#fffaeb;border-color:#fef0c7;color:#b54708}[tabindex="0"]:focus-visible{outline:3px solid #84caff;outline-offset:-3px}
@media(max-width:1080px){.workspace{grid-template-columns:220px minmax(400px,1fr)}.side{grid-column:1/-1;grid-template-columns:1fr 1fr;grid-template-rows:300px}.activity-pane,.evidence-pane{min-height:0}}@media(max-width:740px){.topbar{height:auto;min-height:66px;padding:10px 14px;gap:12px}.provenance{display:none}.workspace{display:block;height:auto;padding:10px}.pane{margin-bottom:10px}.agents-pane{max-height:320px}.chat-pane{min-height:420px}.chat{max-height:480px}.chat-message.reply{margin-left:18px}.side{display:flex;flex-direction:column}.activity-pane{max-height:330px}}@media(prefers-reduced-motion:reduce){.chat{scroll-behavior:auto}}
.controls{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 16px;background:var(--panel);border-bottom:1px solid var(--line)}.controls input,.controls select,.controls button,.controls a{font:inherit;border:1px solid var(--line);border-radius:7px;background:#fff;color:var(--text);padding:6px 9px}.controls button{cursor:pointer}.controls button:disabled{opacity:.5;cursor:default}.controls a{text-decoration:none}.evidence-link{color:#175cd3;text-decoration:underline}.mobile-provenance,.mobile-tabs{display:none}[hidden]{display:none!important}@media(max-width:740px){.mobile-provenance{display:block;padding:8px 12px;color:var(--muted);font-size:11px}.controls input{width:100%}.mobile-tabs{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:3px;padding:8px 10px;background:#fff}.mobile-tabs button{border:0;border-bottom:2px solid transparent;background:#fff;color:var(--muted);font-size:11px;font-weight:600;padding:8px 2px}.mobile-tabs button[aria-selected="true"]{color:#175cd3;border-color:#2e90fa}.workspace>.pane:not(.mobile-active),.side>.pane:not(.mobile-active){display:none}.agents-pane{max-height:540px}}
.workspace{grid-template-columns:270px minmax(420px,1fr) 310px}.agent{width:100%;text-align:left;font:inherit;cursor:pointer;background:transparent}.agent:hover,.agent.selected{background:#f5f8ff;border-color:#cbdaf9}.agent:focus-visible{outline:3px solid #84caff;outline-offset:1px}.avatar{font-size:20px;text-transform:none;border-radius:12px;background:#f0f4ff}.agent-name{font-size:14px}.agent-meta{white-space:normal}.agent-focus{font-size:12px;line-height:1.4}.chat-message{max-width:720px}.chat-message .bubble{border-radius:12px;background:#f6f8fc}.chat-message.question .bubble,.chat-message.task .bubble{background:#fff8eb}.chat-message.answer .bubble{background:#ecf8f2}.message-head b{font-size:13px}.reply-context{font-size:11px}.work-notes{margin-top:26px;padding-top:18px;border-top:1px solid var(--line)}.work-notes h3{margin:0;font-size:15px}.work-notes-intro{margin:3px 0 14px;color:var(--muted);font-size:11px}.work-note{padding:14px;border:1px solid var(--line);border-radius:12px;background:#fbfcfe;margin-bottom:10px}.work-note-head{display:flex;align-items:center;gap:9px;font-weight:700}.work-note-head .avatar{width:30px;height:30px;font-size:17px}.work-note-state{margin-left:auto;color:var(--muted);font-size:11px;font-weight:500}.work-note-focus{color:#475467;font-size:11px;margin:5px 0 0 39px}.work-note-summary{margin:8px 0 0 39px;white-space:pre-wrap}.work-note-sources{margin:8px 0 0 39px;color:#475467;font-size:11px;overflow-wrap:anywhere}.work-note-sources b{color:#344054}.work-note details{margin:10px 0 0 39px}.work-note summary{cursor:pointer;color:#175cd3;font-size:12px}.work-note ul{margin:8px 0 0;padding-left:18px}.work-note li{margin:6px 0;font-size:12px}.work-note .check-status{color:var(--muted);font-size:11px}.event-title{font-size:12px}.evidence-tool{font:650 12px/1.4 Inter,ui-sans-serif,system-ui,sans-serif}.agent[hidden],.chat-message[hidden],.event[hidden],.evidence-item[hidden],.work-note[hidden]{display:none!important}@media(max-width:1080px){.workspace{grid-template-columns:220px minmax(400px,1fr)}}@media(max-width:740px){.workspace{display:block}.chat-message.reply{margin-left:10px}.work-note-focus,.work-note-summary,.work-note-sources,.work-note details{margin-left:0}}
.event.source-requested .event-dot{background:#98a2b3}.event.source-read .event-dot{background:var(--green)}.event.source-failed .event-dot{background:var(--red)}
</style></head><body>
<header class="topbar"><div class="brand"><div class="logo" aria-hidden="true">QA</div><div><h1 class="brand-name">Subscription QA</h1><div id="runName" class="run-name">Local run</div></div></div><div class="run-status"><div id="provenance" class="provenance" aria-label="Run provenance"></div><div class="connection" role="status" aria-live="polite"><span id="connectionDot" class="status-dot" aria-hidden="true"></span><span id="connection">Connecting</span></div></div></header>
<div id="mobileProvenance" class="mobile-provenance"></div><div class="controls"><label for="search">Search</label><input id="search" type="search" placeholder="Agent or message" autocomplete="off"><label for="agentFilter">Agent</label><select id="agentFilter"><option value="">All agents</option></select><a id="reportLink" href="${initial ? 'report.json' : `${prefix}/report`}" download="qa-report.json">Download report</a><button id="stopRun" type="button" disabled>Stop run</button><button id="rerun" type="button" hidden>Run again</button><button id="closeRun" type="button" hidden>Close run</button><span id="controlStatus" role="status"></span></div>
<div class="mobile-tabs" role="tablist" aria-label="Dashboard sections"><button type="button" role="tab" aria-controls="chatPane" aria-selected="true">Chat</button><button type="button" role="tab" aria-controls="agentsPane" aria-selected="false">Agents</button><button type="button" role="tab" aria-controls="activityPane" aria-selected="false">Activity</button><button type="button" role="tab" aria-controls="evidencePane" aria-selected="false">Evidence</button></div>
<div class="workspace"><aside id="agentsPane" class="pane agents-pane" aria-labelledby="agentsTitle"><div class="pane-head"><h2 id="agentsTitle" class="pane-title">Meet the team</h2><div id="agentSummary" class="pane-subtitle">Waiting for team</div></div><div id="agents" class="agents" tabindex="0" aria-label="Agent status list"></div><div class="privacy">Names are display labels · activity comes from recorded events</div></aside>
<main id="chatPane" class="pane chat-pane mobile-active" aria-labelledby="conversationTitle"><div class="chat-head"><div><h2 id="conversationTitle" class="chat-title">Team conversation</h2><div id="conversationMeta" class="chat-meta">No messages yet</div></div><div id="mode" class="chat-meta"></div></div><div id="currentWork" class="current-work" role="status" aria-live="polite"><span class="pulse" aria-hidden="true"></span><span>Waiting for the first agent turn…</span></div><div id="chat" class="chat" tabindex="0" aria-label="Agent conversation"></div></main>
<aside class="side" aria-label="Run details"><section id="activityPane" class="pane activity-pane" aria-labelledby="activityTitle"><div class="pane-head"><h2 id="activityTitle" class="pane-title">What’s happening</h2><div id="activitySummary" class="pane-subtitle">Recorded activity</div></div><div id="activity" class="activity" tabindex="0" aria-label="Run activity"></div></section><section id="evidencePane" class="pane evidence-pane" aria-labelledby="evidenceTitle"><div class="pane-head"><h2 id="evidenceTitle" class="pane-title">Evidence</h2><div id="evidenceSummary" class="pane-subtitle">Browser and Android</div></div><div id="evidence" class="evidence" tabindex="0" aria-label="Evidence list"></div></section></aside></div>
<script>
const initialEncoded=${JSON.stringify(encoded)};const prefix=${JSON.stringify(prefix)};const canRerun=${Boolean(canRerun)};const canClose=${Boolean(canClose)};const canStop=${Boolean(canStop)};const canDownload=${Boolean(canDownload)};const el=id=>document.getElementById(id);const node=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n};
const people={inventory:{name:'Maya',emoji:'🕵️'},'identity-access':{name:'Alex',emoji:'👮'},'backend-api':{name:'Leo',emoji:'🧑‍💻'},'frontend-client':{name:'Robin',emoji:'🧑‍🎨'},'data-privacy':{name:'Casey',emoji:'🧑‍⚖️'},accessibility:{name:'Jamie',emoji:'🧑‍🦯'},delivery:{name:'Taylor',emoji:'🧑‍🔧'},'source-quality':{name:'Morgan',emoji:'🧑‍💻'},'cross-review':{name:'Sam',emoji:'🧑‍🔬'}};
const person=id=>people[id]||{name:String(id||'Agent').split('-').map(part=>part.charAt(0).toUpperCase()+part.slice(1)).join(' '),emoji:'🧑'};
const avatar=(id,provider)=>node('span','avatar '+(provider||''),person(id).emoji);
const time=value=>value?new Date(value).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',second:'2-digit'}):'—';
const toolNames={browser_open:'Opened a page',browser_snapshot:'Read the page',browser_screenshot:'Captured the page',browser_assert_text:'Checked page text',browser_assert_url:'Checked the page URL',browser_fill:'Filled a field',browser_click:'Clicked a control',browser_press:'Pressed a key',android_devices:'Checked Android devices',android_start_app:'Opened the Android app',android_dump_ui:'Read the Android screen',android_screenshot:'Captured the Android screen',android_assert_text:'Checked Android text'};
function empty(title,detail=''){const box=node('div','empty');box.append(node('b','',title));if(detail)box.append(node('div','',detail));return box}
function eventCopy(item){
  if(item.type==='turn.started')return [person(item.agentId).name+' started working','Turn '+item.turn+' · '+(item.provider||'agent')];
  if(item.type==='turn.finished')return [person(item.agentId).name+' finished a turn',[item.state,item.reason].filter(Boolean).join(' · ')];
  if(item.type==='agent.added')return [person(item.from).name+' added '+person(item.agentId).name,
    [item.role,item.reason].filter(Boolean).join(' · ')];
  if(item.type==='message.sent'){const verb={question:'asked',answer:'replied to',task:'assigned a task to',finding:'shared a finding with'}[item.kind]||'messaged';return [person(item.from).name+' '+verb+' '+person(item.to).name,item.scenarioId||item.kind||'Team message']}
  if(item.type==='mailbox.read')return [person(item.agentId).name+' checked messages',(item.messageCount||0)+' pending'];
  if(item.type==='message.acknowledged')return [person(item.agentId).name+' acknowledged a message','Included in the review'];
  if(item.type==='live.tool')return [person(item.agentId).name+': '+(toolNames[item.tool]||'Used '+item.tool),item.artifact||'Recorded tool action'];
  if(item.type==='source.requested')return [person(item.agentId).name+' requested a source file',item.path||'Path withheld'];
  if(item.type==='source.read')return [person(item.agentId).name+' read a source file',item.path||'Path withheld'];
  if(item.type==='source.cited')return [person(item.agentId).name+' cited a source file',item.path||'Path withheld'];
  if(item.type==='source.failed')return [person(item.agentId).name+' could not read a source file',item.path||'Path withheld'];
  return [person(item.agentId).name,item.type]
}
function renderNotes(data,chat,expanded){
  const reported=data.tasks.filter(task=>task.summary||task.checkDetails?.length);
  if(!reported.length)return;
  const section=node('section','work-notes');section.append(node('h3','','What each agent found'),node('p','work-notes-intro','Source observations are leads, not confirmed defects. Only recorded live assertions count as tested. Tool actions appear in Activity.'));
  for(const task of reported){
    const card=node('article','work-note');card.dataset.agent=task.id;card.dataset.search=[task.id,person(task.id).name,task.role].filter(Boolean).join(' ');
    const head=node('div','work-note-head');head.append(avatar(task.id,task.provider),node('span','',person(task.id).name),node('span','work-note-state',task.state));card.append(head);
    if(task.focus)card.append(node('div','work-note-focus','Assigned: '+task.focus));
    if(task.summary)card.append(node('p','work-note-summary',task.summary));
    const cited=[...new Set((task.checkDetails||[]).flatMap(check=>check.sources||[]))].slice(0,3);
    if(cited.length){const line=node('div','work-note-sources');line.append(node('b','','Cited: '),document.createTextNode(cited.join(' · ')));card.append(line)}
    if(task.checkDetails?.length){const details=node('details','note-checks'),list=node('ul');details.open=expanded.has(task.id);details.append(node('summary','',task.checkDetails.length+' recorded checks'));for(const check of task.checkDetails){const item=node('li');item.append(node('span','',check.name+' · '),node('span','check-status',check.status.replaceAll('_',' ')));list.append(item)}details.append(list);card.append(details)}
    section.append(card);
  }
  chat.append(section);
}
function render(data){
  const providers=new Map(data.tasks.map(task=>[task.id,task.provider]));el('runName').textContent=[data.repository,data.commit?.slice(0,10)].filter(Boolean).join(' · ')||'Local QA run';el('mode').textContent=({'synthetic-dashboard-demo':'Synthetic demo','source-audit':'Source review','live-team-source-audit':'Team source review','controlled-live-qa':'Controlled live QA'})[data.mode]||data.mode||'';const provenance=el('provenance'),truth=value=>value===true?'yes':value===false?'no':'unknown';provenance.replaceChildren();const provenanceItems=[['v',data.provenance?.version,''],['checkout',data.provenance?.dirtyCheckout===true?'dirty':data.provenance?.dirtyCheckout===false?'clean':'unknown',data.provenance?.dirtyCheckout===false?'good':data.provenance?.dirtyCheckout===true?'warn':''],['live UI',truth(data.provenance?.liveUiTestsExecuted),data.provenance?.liveUiTestsExecuted===true?'good':''],['independent evidence',truth(data.provenance?.evidenceIndependentlyVerified),data.provenance?.evidenceIndependentlyVerified===true?'good':'']];for(const [label,value,tone] of provenanceItems)provenance.append(node('span','provenance-chip '+tone,label+' '+(value??'unknown')));const running=data.tasks.filter(task=>task.state==='running'),waiting=data.tasks.filter(task=>task.state==='waiting');el('agentSummary').textContent=data.tasks.length+' agents · '+running.length+' active';
  for(const [label,value] of [['web',data.startup?.browser],['Android',data.startup?.android],['APK',data.startup?.apk]])
    if(value)provenance.append(node('span','provenance-chip good',label+' '+value));
  const agents=el('agents');agents.replaceChildren();if(!data.tasks.length)agents.append(empty('No agents yet'));
  for(const task of data.tasks){
    const row=node('button','agent '+(task.state==='running'?'active':''));row.type='button';row.dataset.agent=task.id;
    row.dataset.search=[task.id,person(task.id).name,task.role].filter(Boolean).join(' ');
    row.title='Filter to '+person(task.id).name+' ('+task.id+')';row.append(avatar(task.id,task.provider));
    const info=node('div'),top=node('div','agent-top');
    top.append(node('span','agent-name',person(task.id).name),node('span','agent-state '+task.state,task.state));
    info.append(top,node('div','agent-meta',[task.role,task.provider,task.turns+' turns',task.reason,task.followUpReason&&('follow-up: '+task.followUpReason)].filter(Boolean).join(' · ')));
    if(task.focus)info.append(node('div','agent-focus',task.focus));
    row.append(info);row.addEventListener('click',()=>{const filter=el('agentFilter');filter.value=filter.value===task.id?'':task.id;applyFilters();if(window.matchMedia('(max-width:740px)').matches)document.querySelector('.mobile-tabs [aria-controls="chatPane"]')?.click()});agents.append(row);
  }
  const current=el('currentWork');current.replaceChildren(node('span','pulse'));const currentText=node('span');if(data.mode==='synthetic-dashboard-demo')currentText.textContent='Synthetic preview — no agents or tests were run.';else if(running.length)currentText.textContent=running.map(task=>person(task.id).emoji+' '+person(task.id).name+' is checking: '+(task.focus||task.summary||'assigned review')).join(' · ');else if(waiting.length)currentText.textContent=waiting.map(task=>person(task.id).name+' is waiting for a teammate').join(' · ');else currentText.textContent=data.outcome?.message||'Run status unavailable.';current.append(currentText);
  const chat=el('chat'),previousCount=chat.querySelectorAll('.chat-message').length,previousScroll=chat.scrollTop;
  const wasNearBottom=chat.scrollHeight-chat.scrollTop-chat.clientHeight<80;
  const expanded=new Set([...chat.querySelectorAll('.work-note details[open]')].map(item=>item.closest('.work-note').dataset.agent));
  const messagesById=new Map(data.messages.map(item=>[item.id,item]));chat.replaceChildren();
  el('conversationMeta').textContent=data.messageBudget?.label||(data.messages.length+' messages');
  if(!data.messages.length)chat.append(empty('No team messages yet','Questions and answers between agents will appear here.'));
  for(const item of data.messages){
    const row=node('article','chat-message '+item.kind+(item.inReplyTo?' reply':''));row.dataset.from=item.from;row.dataset.to=item.to;
    row.dataset.search=[item.from,item.to,person(item.from).name,person(item.to).name,item.scenarioId].filter(Boolean).join(' ');
    row.append(avatar(item.from,providers.get(item.from)));
    const main=node('div','message-main'),head=node('div','message-head');
    head.append(node('b','',person(item.from).name),node('span','message-to','to '+person(item.to).name),node('time','message-time',time(item.createdAt)));
    main.append(head);
    if(item.inReplyTo){const original=messagesById.get(item.inReplyTo),excerpt=typeof original?.body==='string'?original.body.replace(/\\s+/g,' ').slice(0,96):'';main.append(node('div','reply-context',original?('Reply to '+person(original.from).name+(excerpt?': '+excerpt:'')):'Reply to an earlier message'))}
    main.append(node('div','bubble',item.body));const tags=node('div','message-tags');
    tags.append(node('span','tag kind',item.kind),node('span','tag',item.scenarioId));if(item.acknowledged)tags.append(node('span','tag','acknowledged'));
    main.append(tags);row.append(main);chat.append(row);
  }
  renderNotes(data,chat,expanded);
  if(previousCount&&data.messages.length>previousCount&&wasNearBottom){const latest=chat.querySelectorAll('.chat-message').item(data.messages.length-1);chat.scrollTop=latest.offsetTop+latest.offsetHeight-chat.clientHeight+12}else chat.scrollTop=previousScroll;
  const activity=el('activity');activity.replaceChildren();el('activitySummary').textContent=data.activity.length+' recorded actions';if(!data.activity.length)activity.append(empty('Nothing to show yet'));for(const item of data.activity.slice().reverse()){const copy=eventCopy(item),row=node('article','event '+item.type.replaceAll('.','-'));row.dataset.agent=item.agentId||item.from||'';row.dataset.from=item.from||'';row.dataset.to=item.to||'';row.dataset.search=[row.dataset.agent,row.dataset.from,row.dataset.to,person(item.agentId||item.from).name,item.to&&person(item.to).name,item.tool,item.path,item.scenarioId].filter(Boolean).join(' ');row.append(node('span','event-dot'));const body=node('div');body.append(node('div','event-title',copy[0]),node('div','event-detail',copy[1]),node('div','event-time',time(item.timestamp)));row.append(body);activity.append(row)}
  const evidence=el('evidence'),capability=value=>value===true?'on':value===false?'off':'unknown';evidence.replaceChildren();el('evidenceSummary').textContent=data.mode==='synthetic-dashboard-demo'?'Synthetic example · no tools were run':[data.operations.length+' recorded','Browser '+capability(data.liveCapabilities?.browser),'Android '+capability(data.liveCapabilities?.android),'screenshots '+capability(data.liveCapabilities?.androidScreenshots)].join(' · ');if(!data.operations.length)evidence.append(empty('No evidence yet'));for(const item of data.operations.slice().reverse()){const row=node('article','evidence-item');row.dataset.agent=item.agentId;row.dataset.search=[item.agentId,person(item.agentId).name,item.tool,item.verification?.checkName].filter(Boolean).join(' ');row.append(node('div','evidence-tool',person(item.agentId).emoji+' '+person(item.agentId).name+' · '+(toolNames[item.tool]||item.tool)),node('div','evidence-meta',[item.verification&&item.verification.status,item.verification&&item.verification.checkName,item.artifact||item.id,time(item.timestamp)].filter(Boolean).join(' · ')));if(item.artifact&&item.artifact.endsWith('.png')&&/^[A-Za-z0-9_.-]+$/.test(item.artifact)&&data.mode!=='synthetic-dashboard-demo'){const link=node('a','evidence-link','Open screenshot');link.href=initialEncoded?'live-artifacts/'+encodeURIComponent(item.artifact):prefix+'/evidence/'+encodeURIComponent(item.id);link.target='_blank';link.rel='noopener noreferrer';row.append(link)}evidence.append(row)}
  const filter=el('agentFilter'),selected=filter.value;filter.replaceChildren(new Option('All agents',''));for(const task of data.tasks)filter.add(new Option(person(task.id).emoji+' '+person(task.id).name+' · '+(task.role||task.id),task.id));filter.value=selected;el('mobileProvenance').textContent=provenanceItems.map(([label,value])=>label+' '+(value??'unknown')).join(' · ');el('stopRun').hidden=!canStop;el('stopRun').disabled=Boolean(data.finishedAt);el('rerun').hidden=!canRerun||!Boolean(data.finishedAt);el('closeRun').hidden=!canClose||!Boolean(data.finishedAt);el('reportLink').hidden=!canDownload||(!Boolean(initialEncoded)&&!Boolean(data.finishedAt));applyFilters();
}
function applyFilters(){const search=el('search').value.trim().toLocaleLowerCase(),agent=el('agentFilter').value;for(const row of document.querySelectorAll('.agent,.chat-message,.event,.evidence-item,.work-note')){const participants=[row.dataset.agent,row.dataset.from,row.dataset.to].filter(Boolean);row.hidden=Boolean((agent&&!participants.includes(agent))||(search&&!(row.textContent+' '+(row.dataset.search||'')).toLocaleLowerCase().includes(search)));if(row.classList.contains('agent'))row.classList.toggle('selected',agent===row.dataset.agent)}}
el('search').addEventListener('input',applyFilters);el('agentFilter').addEventListener('change',applyFilters);el('stopRun').addEventListener('click',async()=>{el('stopRun').disabled=true;try{const response=await fetch(prefix+'/stop',{method:'POST'});if(!response.ok)throw Error('Stop request failed');el('controlStatus').textContent='Stopping agents…'}catch{el('controlStatus').textContent='Could not stop run';el('stopRun').disabled=false}});
for(const tab of document.querySelectorAll('.mobile-tabs [role="tab"]'))tab.addEventListener('click',()=>{for(const item of document.querySelectorAll('.mobile-tabs [role="tab"]')){const selected=item===tab;item.setAttribute('aria-selected',String(selected));el(item.getAttribute('aria-controls')).classList.toggle('mobile-active',selected)}});
el('rerun').addEventListener('click',async()=>{el('rerun').disabled=true;try{const response=await fetch(prefix+'/rerun',{method:'POST'});if(!response.ok)throw Error('Rerun request failed');el('controlStatus').textContent='Starting a new run. Open the new dashboard URL in the terminal.'}catch{el('controlStatus').textContent='Could not start a new run';el('rerun').disabled=false}});
el('closeRun').addEventListener('click',async()=>{el('closeRun').disabled=true;try{const response=await fetch(prefix+'/close',{method:'POST'});if(!response.ok)throw Error('Close request failed');el('controlStatus').textContent='Closing targets. The saved report remains available.'}catch{el('controlStatus').textContent='Could not close run';el('closeRun').disabled=false}});
let stream=null,lastSnapshot=null;function connection(label,connected=false){el('connection').textContent=label;el('connectionDot').classList.toggle('live',connected)}async function refresh(){const response=await fetch(prefix+'/state',{cache:'no-store'});if(!response.ok)throw new Error('state');const data=await response.json();lastSnapshot=data;render(data);if(data.finishedAt&&stream){stream.close();stream=null;connection(data.mode==='synthetic-dashboard-demo'?'Synthetic demo':data.outcome?.label||'Run finished')}return data}function decode(value){const bytes=Uint8Array.from(atob(value),character=>character.charCodeAt(0));return JSON.parse(new TextDecoder().decode(bytes))}if(initialEncoded){const data=decode(initialEncoded);lastSnapshot=data;render(data);connection(data.mode==='synthetic-dashboard-demo'?'Synthetic demo':data.outcome?.label||'Archived snapshot')}else{refresh().then(data=>{if(!data.finishedAt)connection(data.mode==='synthetic-dashboard-demo'?'Demo connected':'Dashboard connected',true)}).catch(()=>connection('Disconnected'));stream=new EventSource(prefix+'/events');stream.addEventListener('update',()=>refresh().catch(()=>connection('Disconnected')));stream.onerror=()=>{if(lastSnapshot?.finishedAt){stream?.close();stream=null;connection(lastSnapshot.mode==='synthetic-dashboard-demo'?'Synthetic demo':lastSnapshot.outcome?.label||'Run finished')}else connection('Reconnecting')}}
</script></body></html>`;
}

export class RunDashboard {
  constructor(initial = {}, { outputDirectory = null, onStop = null, onRerun = null, onClose = null } = {}) { this.token = randomBytes(24).toString('hex'); this.snapshot = dashboardSnapshot(initial); this.clients = new Set(); this.outputDirectory = outputDirectory; this.onStop = onStop; this.onRerun = onRerun; this.onClose = onClose; this.completionActionRequested = false; }
  securityHeaders(response) { response.setHeader('Cache-Control', 'no-store'); response.setHeader('X-Content-Type-Options', 'nosniff'); response.setHeader('Referrer-Policy', 'no-referrer'); response.setHeader('X-Frame-Options', 'DENY'); response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"); }
  async listen() {
    const prefix = `/${this.token}`;
    this.server = createServer(async (request, response) => {
      this.securityHeaders(response);if(request.headers.host!==`127.0.0.1:${this.server.address().port}`||!request.url?.startsWith(`${prefix}/`)){response.writeHead(404);response.end('Not found');return}
      if(request.method==='POST'&&request.url===`${prefix}/stop`&&this.onStop&&!this.snapshot.finishedAt){this.onStop();response.writeHead(202);response.end('Stopping');return}
      if(request.method==='POST'&&request.url===`${prefix}/rerun`&&this.onRerun&&this.snapshot.finishedAt&&!this.completionActionRequested){this.completionActionRequested=true;response.writeHead(202);response.end('Starting');queueMicrotask(()=>this.onRerun());return}
      if(request.method==='POST'&&request.url===`${prefix}/close`&&this.onClose&&this.snapshot.finishedAt&&!this.completionActionRequested){this.completionActionRequested=true;response.writeHead(202);response.end('Closing');queueMicrotask(()=>this.onClose());return}
      if(request.method!=='GET'){response.writeHead(404);response.end('Not found');return}
      if(request.url===`${prefix}/report`){if(!this.outputDirectory||!this.snapshot.finishedAt){response.writeHead(404);response.end('Not found');return}try{const report=await readFile(join(this.outputDirectory,'report.json'));response.setHeader('Content-Type','application/json; charset=utf-8');response.setHeader('Content-Disposition','attachment; filename="qa-report.json"');response.end(report)}catch{response.writeHead(404);response.end('Not found')}return}
      const evidenceMatch=request.url.match(new RegExp('^'+prefix+'/evidence/(live-[0-9]+)$'));if(evidenceMatch){const operation=this.snapshot.operations.find(item=>item.id===evidenceMatch[1]&&/^[A-Za-z0-9_.-]+\.png$/.test(item.artifact||''));if(!this.outputDirectory||!operation){response.writeHead(404);response.end('Not found');return}try{const image=await readFile(join(this.outputDirectory,'live-artifacts',operation.artifact));if(!image.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw Error('Invalid PNG');response.setHeader('Content-Type','image/png');response.end(image)}catch{response.writeHead(404);response.end('Not found')}return}
      if(request.url===`${prefix}/`){response.setHeader('Content-Type','text/html; charset=utf-8');response.end(page({token:this.token,canRerun:Boolean(this.onRerun),canClose:Boolean(this.onClose),canStop:Boolean(this.onStop),canDownload:Boolean(this.outputDirectory)}));return}
      if(request.url===`${prefix}/state`){response.setHeader('Content-Type','application/json; charset=utf-8');response.end(JSON.stringify(this.snapshot));return}
      if(request.url===`${prefix}/events`){response.setHeader('Content-Type','text/event-stream');response.setHeader('Connection','keep-alive');response.write('event: update\ndata: ready\n\n');this.clients.add(response);request.on('close',()=>this.clients.delete(response));return}
      response.writeHead(404);response.end('Not found');
    });
    this.server.requestTimeout=10000;await new Promise((resolve,reject)=>{this.server.once('error',reject);this.server.listen(0,'127.0.0.1',resolve)});const port=this.server.address().port;this.url=`http://127.0.0.1:${port}/${this.token}/`;return this.url;
  }
  update(record) { this.snapshot=dashboardSnapshot(record);for(const response of this.clients)response.write('event: update\ndata: changed\n\n'); }
  async writeStatic(path) { await writeFile(path,page({initial:this.snapshot,canDownload:Boolean(this.outputDirectory)}),{mode:0o600}); }
  async close() { for(const response of this.clients)response.end();this.clients.clear();if(this.server){this.server.closeAllConnections();await new Promise(resolve=>this.server.close(resolve));} }
}

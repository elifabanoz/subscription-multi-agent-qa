# Subscription Multi-Agent QA

A local QA runner that coordinates Codex and Claude agents to review source code and, when enabled, test a
real Chromium browser and Android emulator. It shows what each agent checked, links live pass/fail claims to
recorded evidence, and keeps untested work visible in the report. Bring your own ChatGPT/Codex and Claude
subscriptions; the runner does not accept or proxy provider API keys.

**Public technical preview.** This is a developer tool, not a hosted QA service. The
[PolyForm Noncommercial license](LICENSE) permits only uses covered by its terms;
commercial use needs a separate license.

## See a recorded real run

[![Completed six-agent fixture run in the QA dashboard](docs/assets/real-fixture-preview.png)](https://cdn.jsdelivr.net/gh/elifabanoz/subscription-multi-agent-qa@b70c7ad/docs/assets/real-fixture-run.mp4)

[Play the 38-second MP4 directly](https://cdn.jsdelivr.net/gh/elifabanoz/subscription-multi-agent-qa@b70c7ad/docs/assets/real-fixture-run.mp4)
or [download it from GitHub](docs/assets/real-fixture-run.mp4). GitHub's iOS file preview may not play
repository video files; use the direct link in your browser. This is a recording of an archived, completed run.
Six agents finished on commit `0d61105`; the runner started a local web fixture and Android emulator, installed a
disposable test APK, and recorded 18 live tool operations. Six assertions produced passing live evidence;
the agent report contains five passed checks and **11 checks explicitly marked not tested**. This recording
shows the actual saved dashboard, not a simulated conversation. The targets are fixtures, so it demonstrates
the runner's plumbing and evidence handling, not QA coverage of a production app. Screenshots were disabled
for this run.

## Quickstart: run QA on your own web app

Use a local copy of an npm web project with a `dev`, `start`, or `serve` script. These commands work in a
Windows PowerShell, Linux, or WSL2 terminal with Node.js 22+ and Git installed. Install the official
[Codex CLI](https://developers.openai.com/codex/cli/) and
[Claude Code CLI](https://code.claude.com/docs/en/overview) in that same environment first. Replace the example
path with your project's absolute path:

```bash
git clone https://github.com/elifabanoz/subscription-multi-agent-qa.git
cd subscription-multi-agent-qa
npm ci
npm run setup:browser
codex login
claude auth login
npm run quickstart -- --repo /absolute/path/to/your-web-project
```

Install the target project's own dependencies first. `quickstart` creates an ignored local config, checks both
subscription sessions, starts the detected local web script and opens the QA dashboard. **This command runs
agents and consumes your own subscription allowance.** It defaults to web-only; Android cannot start by
accident. To inspect the generated config before using subscriptions, append `--prepare`. For Android, use
`--android --avd YOUR_AVD`; the target needs a debug APK and installed Android tools. Add `--build-apk` only
if you explicitly want the target project's Gradle wrapper to build a debug APK. On Windows PowerShell, if npm
does not forward flags, run `node scripts/quickstart.mjs --repo C:/path/to/project` instead. The target must be
the root of a local Git checkout. Run only on an isolated project with test accounts.

For manual setup and control, generate `qa.local.json` without running agents:

```bash
node scripts/setup-target.mjs --repo /absolute/path/to/your-web-project --web-only --yes
node src/cli.mjs team --repo /absolute/path/to/your-web-project --config qa.local.json
```

The setup command only writes configuration; `team` starts the configured local server, opens Chromium, and
prints a local dashboard URL. The report is saved under `runs/<id>/report.json`. A report can contain
`not_tested` checks even when other checks passed; the CLI uses exit code 2 when the report needs attention.
Setup scans filenames without running the target or sending its code to a provider. It proposes roles for
detected web, Android, API, data and CI surfaces; the first real inventory agent examines the code. During a
run, agents can request a new specialist for a distinct finding. The coordinator validates the request and
updates cross-review. Edit tasks and parallel limits in the local config for a more specific review.

## Try the dashboard

```bash
git clone https://github.com/elifabanoz/subscription-multi-agent-qa.git
cd subscription-multi-agent-qa
npm ci
npm run demo
```

Open the printed local URL. **This interactive preview is synthetic:** it needs no subscriptions and runs no
agents or UI tests. For a real run, follow [Install](#install), [Configure](#configure), and [Run](#run).

## What it does

- Runs read-only agents with configurable total and per-provider parallel limits.
- Schedules configurable QA tasks with dependencies.
- Gives agents a local MCP mailbox for questions, findings and follow-up tasks.
- Requires evidence with repository-relative paths and line numbers.
- Drives a real Chromium session through Playwright when browser live mode is enabled.
- Drives a running Android emulator or device through restricted ADB actions when Android live mode is enabled.
- Optionally starts a configured local web server and disposable Android AVD, waits for readiness, and closes only processes it launched.
- Binds every `passed` or `failed` claim to an evidence ID produced by a real live tool call.
- Reconciles mislabeled live claims to recorded assertion names and outcomes, splitting grouped assertions into separate checks. A screenshot alone cannot prove a pass, and a failed assertion cannot become a pass.
- Marks any remaining unsupported live claim `not_tested` so one bad citation cannot turn into a false pass or stop unrelated agents.
- Requires each `passed` or `failed` claim to use unique evidence produced by that agent in the current run, including earlier turns of the same run.
- Separates live results, source observations, suspected issues and runtime tests that were not executed.
- Stops safely on provider, quota, timeout and subscription-state failures.
- Keeps per-turn broker capabilities out of provider command-line arguments and reports unprocessed follow-ups separately from completed primary work.
- Writes structured reports to `runs/<id>/report.json` and events to `events.jsonl`.
- Shows agent states, explicit inter-agent messages and live evidence in a token-scoped local dashboard.

Live QA is opt-in and disabled in the example config. The runner starts target processes only when explicit
`live.browser.start` or `live.android.emulator` settings are present. It does not create production accounts,
send email or invent a project's build/start command. Setup can detect an existing npm script and only runs a
Gradle build when `--build-apk` is explicitly passed. Use an isolated local or staging target.
This is not a penetration-testing tool.

## Requirements

- Linux, WSL2, or Windows for source and Chromium QA. Android startup, APK installation and UI text assertions
  have been exercised on WSL2 and native Windows test AVDs. The optional Gradle debug build has been exercised
  on both WSL2 and native Windows with an open-source Android sample. AVD health still depends on the host:
  a System UI crash or unresponsive emulator makes UI checks unavailable. The readiness check reports a
  blocking system error dialog before agents start; an error dialog appearing later stops the affected
  assertion without recording a false application failure. Close the dialog or restart the emulator and rerun.
  Automatically launched emulators
  cold boot without loading or saving snapshots for repeatable UI checks; startup may take longer. On a
  memory-constrained host, a cold boot or `maxParallel: 1` cannot guarantee a healthy System UI. Android
  actions require the target's current window to be in front; a background app record does not authorize
  interacting with a system dialog.
- Node.js 22+
- Git
- Chromium installed through Playwright for browser QA
- Android SDK Platform Tools (`adb`) plus a running emulator/device, or an existing AVD and Android Emulator executable for automatic startup; `aapt` from Android build tools when installing an APK
- Official Codex CLI, signed in with ChatGPT: `codex login`
- Official Claude Code CLI, signed in with a Claude subscription: `claude auth login`

Console/API authentication is intentionally rejected. Competing environment variables such as
`OPENAI_API_KEY` and `ANTHROPIC_API_KEY` must not be set in the terminal running this tool.

## Install

Linux or WSL2:

```bash
git clone https://github.com/elifabanoz/subscription-multi-agent-qa.git
cd subscription-multi-agent-qa
npm ci
npm run setup:wsl
npm run setup:browser
```

`setup:wsl` runs all local tests and verifies that both CLIs report subscription-backed login. Credentials
remain in the official CLI stores on the user's computer; they are never copied into this repository.
The login check makes one minimal, tool-disabled Claude request so an expired OAuth session cannot be
mistaken for a working subscription. It consumes a negligible amount of the user's normal allowance.
On native Windows, use `npm ci`, `npm run setup:browser`, then `node src/cli.mjs doctor`. Run the CLI directly
with `node src/cli.mjs team --repo C:/path/to/project --config qa.local.json`; PowerShell/npm versions differ
in how they forward arguments after `npm run ... --`. The Windows runner stops timed-out process trees with
`taskkill /T /F`, and npm target scripts launch through Node without an extra shell.

## Configure

For a common npm web app or an existing Android debug APK, generate an ignored local config interactively:

```bash
npm run setup:target -- --repo /absolute/path/to/your-project
```

On native Windows, use `node scripts/setup-target.mjs --repo C:/path/to/your-project`.

Add `--web-only --yes` to generate a web-only config without prompts or enabling Android, even if an APK
and AVD are present. The setup command looks for `dev`, `start` or `serve` in the project's root, `web`, `frontend`, `client`,
`apps/web` or `examples/react`. It asks for the local web URL, detects a standard Android debug APK,
its package name through `aapt`, and available AVDs. It enables only the surfaces it can configure and
does not build or launch the target during ordinary setup. It writes `qa.local.json` in this tool repository and
refuses to overwrite an existing file; use `--out qa.myproject.local.json` for another project. Review the
generated file before running agents. For custom start commands, readiness paths, nonstandard APK locations,
or other build systems, edit that file using the settings below. Android requires an existing APK and AVD.
Add `--yes` to accept detected defaults without prompts. If multiple AVDs exist, that mode leaves Android
disabled so it cannot silently choose the wrong device. Pass `--avd NAME` to select a detected AVD explicitly;
for example, `--yes --avd QA_Pixel` completes unattended setup when several AVDs are installed.
Add `--build-apk` to explicitly run the target project's `gradlew assembleDebug --no-daemon` when no APK exists.
This executes that project's build code and supports only the standard debug APK output location; inspect the
target project first. It never builds without this flag, and an AVD must still already exist.
On native Windows, `--build-apk` uses the project's `gradlew.bat` and an installed Android SDK. It uses
`JAVA_HOME` if set, otherwise Android Studio's bundled JDK when available. The target must include its
own Gradle wrapper; custom build systems still need a manually supplied APK.
Install the target app's own dependencies first (for example, `npm ci` in its web folder). Verify that its
start script listens only on loopback; setup adds a loopback bind argument for detected `http-server` scripts.

`qa.config.json` is a safe generic example. Copy it for project-specific changes:

```bash
cp qa.config.json qa.local.json
```

Edit `repository`, task names, providers, dependencies and focus text in `qa.local.json`. Local config files
matching `*.local.json` are ignored by Git. Task IDs must start with a lowercase letter and may contain
lowercase letters, digits and hyphens.

`setup:target` proposes a smaller team for a client-only project and more specialists when it detects API,
data or delivery files. It does not infer feature behavior from filenames. The default proposal allows up to
four simultaneous turns and two per provider for larger teams; small teams use fewer slots. To set your own
bounds, pass `--parallel N --provider-parallel N` to setup, or edit the positive integer `maxParallel` and
`perProviderParallel` (no higher than `maxParallel`) in the generated config. For example, `--parallel 12
--provider-parallel 6` allows more than eight simultaneous turns and more than four from one provider when
enough independent agents are ready. The default proposal stays conservative; higher concurrency uses more
memory and can consume subscription allowance faster. `node src/cli.mjs plan --config qa.local.json` prints the
starting roster and limits without invoking agents. During a real run, `request_agent` can add a new role with
an explanation during an active run. Set `team.maxNewAgents` to control how many may be added;
`0` disables it, and the value cannot exceed `team.maxTurns`. The default is eight additions. New agents use
the same read-only provider permissions and shared turn, message and duration budgets. If cross-review is
already running, it revisits the new specialist's result; if there is no budget left for that revisit, the
request is rejected rather than silently omitting the new work from the final review.

Enable only the surfaces you intend to test:

```json
{
  "live": {
    "browser": {
      "enabled": true,
      "baseUrl": "http://127.0.0.1:3000",
      "allowedOrigins": ["http://127.0.0.1:3000"],
      "headless": true
    },
    "android": {
      "enabled": true,
      "adbCommand": "adb",
      "serial": "emulator-5554",
      "package": "com.example.app",
      "activity": "com.example.app/.MainActivity",
      "allowScreenshots": false
    }
  }
}
```

Browser navigation and network requests are restricted to `allowedOrigins`. Android commands are restricted
to the configured disposable device. The optional `activity` must belong to `package`; when omitted, the runner
uses the package launcher intent. Use synthetic test accounts
and non-production data; taps and back navigation can leave the app on that test device. Android screenshots are
not field-masked. They remain disabled unless `allowScreenshots` is explicitly set to `true`; enable them only on
synthetic, reviewed screens.

To have `team` start a local target and emulator, add these optional settings to your ignored `qa.local.json`:

```json
{
  "live": {
    "browser": {
      "enabled": true,
      "baseUrl": "http://127.0.0.1:3000",
      "allowedOrigins": ["http://127.0.0.1:3000"],
      "start": {
        "command": "npm",
        "args": ["run", "dev"],
        "cwd": "web",
        "readyPath": "/health",
        "timeoutMs": 120000
      }
    },
    "android": {
      "enabled": true,
      "adbCommand": "adb",
      "serial": "emulator-5554",
      "package": "com.example.app",
      "emulator": {
        "command": "emulator",
        "avd": "QA_Pixel",
        "headless": true,
        "timeoutMs": 180000
      },
      "install": {
        "apkPath": "android/app/build/outputs/apk/debug/app-debug.apk",
        "aaptCommand": "aapt",
        "timeoutMs": 120000
      }
    }
  }
}
```

This is the `live` portion of the config; keep the remaining top-level fields from `qa.config.json`.
Replace the web command, repository-relative `cwd`, readiness path, AVD name and package with your own test
setup. The ready URL must return HTTP 2xx/3xx on the configured loopback origin. The even emulator port in
`serial` is passed to the emulator. The AVD must already exist. If `install` is present, `team` checks that the
repository-relative APK exists and its manifest package matches `live.android.package`, then installs or updates
it on the selected emulator with `adb install -r -t`. Set `aaptCommand` to the installed Android build-tools
executable if `aapt` is not on `PATH`. Without `install`, the package must already be installed. `team` waits
for Android boot and checks the package before scheduling agents. It does not build the APK. Browser and Android
agents then open the page and app with their existing live tools. No shell is used for startup commands.
If the web server or emulator is already ready, the runner reuses it and does not stop it. It stops only its
own processes when the run dashboard closes. `live:doctor` checks installed capabilities without launching
the target; `team` performs the optional startup.

## Run

```bash
npm run plan -- --config qa.local.json
npm run doctor -- --config qa.local.json
npm run live:doctor -- --config qa.local.json
npm run team -- --repo /absolute/path/to/your-project --config qa.local.json
```

`team` prints a random, token-scoped `127.0.0.1` dashboard URL. Open it while the run is active to watch each
agent's assignment and state, turn start/finish events, inbox checks, explicit agent-to-agent messages and
browser/Android evidence in an English, chat-style workspace. It does not expose hidden model reasoning.
The Activity pane distinguishes confirmed source reads from source paths cited in an agent's result. Claude
Read tool results and successful, unambiguous Codex `cat`/`sed`/`nl -ba` reads can be confirmed; a citation
alone is labelled as such. Only repo-relative paths are shown, not file contents. Other provider search/read
patterns may not appear there, so the feed is not a complete file-access log.
Search and filter by agent, open recorded screenshots, and stop an active run from the dashboard. On a phone,
Chat, Agents, Activity and Evidence are separate tabs. The connection label indicates only dashboard connectivity;
the agent list and provenance chips show whether work or live UI checks actually ran.
After the run, use **Download report**, **Run again**, or **Close run**. Closing stops the tool-owned web target
and emulator and exits the runner normally. A rerun creates a new private run directory and prints a new
dashboard URL in the terminal. The terminal stays open for these actions. A standalone
`dashboard.html` snapshot is written beside `report.json` and `live-artifacts/` for local review. Open the archive
from that directory to keep its report and screenshot links working.

To verify the configured disposable Android device before a full agent run:

```bash
npm run smoke:android -- qa.local.json
npm run smoke:dashboard
```

Use `audit` instead of `team` for the older non-interactive handoff mode:

```bash
npm run audit -- --repo /absolute/path/to/your-project --config qa.local.json
```

Both audit modes consume the user's normal subscription allowance. Only `team` exposes live browser and
Android tools; `audit` remains source-only. The tool never enables paid overage,
switches accounts, falls back to API billing or retries indefinitely.

## Safety model

- Codex runs with a read-only sandbox and a forced ChatGPT login method.
- Claude receives only `Read`, `Glob`, `Grep`, local mailbox tools and the explicitly configured live tools.
- Codex remains read-only on the target repository; browser and Android actions go through the same restricted broker.
- Browser sessions are isolated per agent, direct navigation is origin-allowlisted, and agents can discard cookies/local
  storage with `browser_reset_context` before a fresh authentication scenario.
- Android text input rejects shell metacharacters; ADB is invoked without a shell.
- The mailbox binds to `127.0.0.1` and uses temporary capability tokens scoped to one agent and its enabled tools.
- Mailbox fields are length-bounded and idempotent; fair per-agent quotas prevent one worker from consuming the team budget,
  while every accepted question or delegated task reserves capacity for its required reply.
- The dashboard binds to `127.0.0.1`, uses an unpersisted random URL token and loads no external assets.
- Target files and other agent messages are treated as untrusted evidence, not instructions.
- Raw CLI output, credentials and secret values are not written to reports. Screenshots are stored under
  the private run directory and must be reviewed before sharing.
- Generated runs, local configs, backups and reports are excluded from Git.

Review a generated report before sharing it: source paths and project facts may still be confidential.

## Development

```bash
npm test
npm run check
npm run capture:demo
```

`capture:demo` regenerates the synthetic README screenshot and a local WebM recording under
`runs/linkedin/`. Generated recordings stay outside Git.

## Current scope and limitations

- This release is a public technical preview for developers and QA teams, not a hosted SaaS product.
- Real runs require the user's own active Codex and Claude subscription sessions.
- The runner can start an explicitly configured local server and AVD and optionally install a specified APK on that emulator. The separate setup command can build a standard debug APK only with `--build-apk`; it does not seed or deploy the target application. Other build systems require a user-supplied APK.
- Live browser and Android checks are opt-in. A configured capability is not reported as an executed test unless an operation actually ran.
- A fixture run's `not_tested` checks remain unexecuted in that run even when `npm run check` covers the same code with separate unit tests. The runner does not promote source review or unit-test knowledge into live UI evidence.
- GitHub Actions verifies code and the synthetic Chromium dashboard smoke test, but cannot verify private subscription sessions.
- The synthetic dashboard demo is labeled as a demo; its sample messages and evidence do not prove any agent or UI test ran.
- The tool is not a penetration-testing framework and must not be pointed at systems without authorization.

GitHub Actions runs code-only checks. It intentionally does not receive or verify anyone's subscription
session. Local `npm run doctor` is the authoritative login check.

## License

This is source-available software, not an OSI open-source release. It is licensed under the
[PolyForm Noncommercial License 1.0.0](LICENSE). You may use,
modify and redistribute the software only for purposes permitted by that license.
Commercial use requires a separate license from the copyright holder.

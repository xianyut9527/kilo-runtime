# Kilo Runtime User Guide

<div align="center">

[简体中文](GUIDE.md) | **English**

</div>

This guide is for **people using Kilo Runtime**, ordered as installation → first task → daily use → capabilities → configuration. For a shorter installation path, see the [repository README](../README.md). Architecture history and maintainer details live in [HISTORY](HISTORY.md) (Chinese).

## 1. What it is

Kilo Runtime is a global configuration and runtime enhancement package for Kilo. It is not a standalone IDE or a multi-agent orchestration UI. After installation, you can keep working in the Kilo GUI client, the VS Code Kilo extension, or Kilo CLI:

- `kilo.json.tmpl` defines models, the gateway, permissions and behavior switches;
- the installer renders and deploys repository assets to `~/.config/kilo/`;
- the provider handles model requests, streaming safeguards and failover;
- plugins handle delivery checks, reviews, dangerous-command protection and memory;
- sessions, memories and credentials live in `~/.local/share/kilo/`, outside the repository configuration.

The main rule: **the repository is the source of truth; treat the deployed directory as read-only**. Editing `~/.config/kilo/kilo.json` directly will be overwritten by the next install.

## 2. Install and run your first task

### 2.1 Prerequisites

| Component | Requirement |
|-----------|-------------|
| Kilo | Kilo GUI client, VS Code + Kilo extension, or Kilo CLI (choose one) |
| Windows | PowerShell 7+ |
| macOS / Linux | bash |
| Runtime tools | Node.js 22+; Bun is optional |
| Model provider | An [OpenLlamas](https://openllamas.com) API key |

The repository already contains the provider build, so **normal installation does not require `npm install`**. Development dependencies are needed only when rebuilding the provider. Git Bash is not required for everyday Windows use; it is needed only for bash maintenance scripts such as `cleanup.sh` and `db-maintain.sh`.

### 2.2 Preview and install

Run these commands from the repository root.

Windows:

```powershell
.\install.ps1 -DryRun   # Render, validate and list differences without writing
.\install.ps1           # Deploy; back up existing configuration before writing
.\install.ps1 -Check    # Later, check repository/deployment drift
```

macOS / Linux:

```bash
./install.sh --dry-run
./install.sh
./install.sh --check
```

The default target is `~/.config/kilo/`. Installation is idempotent: unchanged files are skipped, and a backup is created only when writes are required. If you have local customizations, inspect Dry Run first to avoid replacing managed files unexpectedly.

To use another target, run `.\install.ps1 -Target D:\path\kilo` on Windows or `./install.sh --target /path/kilo` in bash. Absolute paths in the template are rendered for the selected target.

### 2.3 Configure the OpenLlamas API key

Model requests are routed through the **OpenLlamas** gateway. Get an API key from the [OpenLlamas website](https://openllamas.com), then edit:

```text
~/.local/share/kilo/auth.json
```

Merge in `openllamas.key` without overwriting credentials for other providers:

```json
{
  "openllamas": {
    "key": "YOUR_API_KEY"
  }
}
```

The key stays in the runtime data directory and out of git. Changing it does not require another install. The shared `moa` / `dual_review` client caches configuration for up to 60 seconds and invalidates that cache immediately on a 401. If a running Kilo process still holds the old credential, reload or restart Kilo and retry.

### 2.4 Reload and verify

1. Reload or restart Kilo so the new plugins and provider are loaded; VS Code users can run `Developer: Reload Window`.
2. Open a project in your chosen client and start a new Kilo session.
3. Confirm that the default agent is `code` and the selected model belongs to `openllamas`.
4. Submit a read-only task:

   > Inspect this project and tell me how to install dependencies and run tests. Do not modify files.

Then try a small coding task:

> Fix the most relevant failing test, run that test after the change, and summarize the root cause and edits.

The read-only request validates the model path; the coding task validates editing, permissions and delivery checks. A valid configuration does not prove that tasks work, so run at least one real task after installation.

## 3. Daily use

### 3.1 The two main entry points

- **`code`**: the default execution agent for reading code, editing, running commands and delivering changes.
- **`plan`**: solution design and analysis; return to `code` after approving the approach.

For a complex task, state the goal, constraints and acceptance criteria directly. There is no need to orchestrate subagents manually:

> Add a paginated endpoint to this module. Preserve the existing API style, add tests for a normal page, an out-of-range page and an empty result, and do not change unrelated modules.

### 3.2 What happens after you submit a task

```text
You describe the task
   |
   v
The main agent analyzes and executes (reads, edits, runs commands, delegates as needed)
   |  ├─ permission-guard: blocks dangerous commands and credential writes
   |  ├─ compaction-anchor: preserves task anchors during long-session compaction; thumbnails and caches large read images and caps an excessive compaction threshold
   |  └─ quality-gate: checks execution evidence, test results and unfinished todos
   v
Delivery checks
   |  ├─ Normal code changes: require a real passing verification after the last edit
   |  └─ High-risk files or 8+ code files: automatic dual_review
   |      (omission check + red team + final verdict)
   v
Changes, verification results and review/degradation/explicit-skip records
```

Documentation-only changes do not trigger the code-test gate or automatic delivery review. A failed review requires its must-fix items to be addressed. Automatic review is capped at two rounds; explicitly skipping verification or accepting residual risk leaves an auditable record.

### 3.3 Common operations

| Need | Action |
|------|--------|
| Change models or behavior | Edit `kilo.json.tmpl` → Dry Run → install |
| Check deployment completeness | `install.ps1 -Check` or `install.sh --check` |
| Enable project memory in a non-git directory | Run `/memory-setup` in Kilo |
| Review, correct and retain experience | Run `/evolve` in Kilo |
| Inspect failover events | `~/.local/share/kilo/failover-events.jsonl` |
| Locate compaction failures (`Compaction exhausted` / `Compaction did not run`) | Exhausted: start a new session; do not resume. Did-not-run: retry `/compact` once; continue if it succeeds, otherwise start a new session. Inspect `$.error.data.message` in kilo.db message rows; for did-not-run also inspect `compaction failed` lines in `~/.local/share/kilo/log/opencode.log` (neither store is complete; no direct exhausted record was found in the current log snapshot). See “Compaction 失败取证与处置口径” in HISTORY for SQL and evidence limits |
| Large-image tasks are slow or repeatedly read the same image | `compaction-anchor` rotates large `read` images by EXIF orientation, compresses them into white-background JPEG thumbnails and reuses them through a SHA-256 memory/disk cache (original files are never modified; WebP and already-small JPEGs are kept as-is; failures/timeouts fail open and keep the original; image compression is Windows-only). It enforces a per-hook total budget of 12000ms by default and stops promptly at the deadline (`KILO_IMAGE_GUARD_BUDGET_MS` accepts 50–12000). Disable with `KILO_IMAGE_COMPRESS_DISABLE=1`, tune with `KILO_IMAGE_COMPRESS_MAX_EDGE` (default 1280) / `KILO_IMAGE_COMPRESS_MIN_BYTES` (default 256KB), or set `KILO_IMAGE_CACHE_DIR`. Excessive `compaction.threshold_percent` is capped at 65% (lower-only): disable with `KILO_COMPACTION_CAP_DISABLE=1` or adjust with `KILO_COMPACTION_MAX_THRESHOLD` |
| Cleanup and database maintenance | See the maintenance section in [HISTORY](HISTORY.md) |

## 4. Models, failover and reviews

### 4.1 One file owns model configuration

All concrete bindings live in `kilo.json.tmpl`. The models there are the author's default choices, not the only option: model selection is up to your own preference, so change any role's `model` / `variant` as needed.

| What to change | Field |
|----------------|-------|
| Default main model | Top-level `model` |
| Light-task / subagent / memory auto-save default | `small_model` / `subagent_model` / `memory_model` |
| Planning, execution, review and other roles | `agent.<name>.model`; reasoning effort uses `variant` |
| Gateway URL | `provider.openllamas.options.baseURL` |
| Failover backup list | `provider.openllamas.options.failover.chain.models` |
| Multi-model analysis seats | `provider.openllamas.options.moa` |
| Dual-review seats and fallbacks | `provider.openllamas.options.dual_review` |
| New model capabilities, limits and variants | `provider.openllamas.models` |

Register a new model in `provider.openllamas.models` before referencing it. This guide intentionally does not copy current model names or counts, which change frequently. Role responsibilities are:

| Role | Responsibility |
|------|----------------|
| `code` | Everyday implementation and command execution |
| `plan` | Solution design and planning |
| `general` | High-risk, cross-file or deep implementation subtasks |
| `explore` | Read-only reconnaissance and location |
| `orchestrator` | Task breakdown and delegation |
| `compaction` | Session compaction and summaries |
| `verify` | Independent, read-only cross-family verification |
| `single` | Single-model quality loop entry (task and review seats use only the chosen model; see section 5) |

### 4.2 What the failover list means

`failover.chain.models` is not the complete call chain. It is the **backup list after the current model**. The provider prepends the model for the current request and removes duplicates, so the actual chain length and order can differ between `code`, `plan`, `verify` and other agents.

Failed models enter cooldown. During a sustained failure, later requests can skip a model already known to be unavailable. A visible failover notice is injected on a switch and deduplicated within the same cooldown window. If the whole chain is unavailable, the upstream error remains visible instead of being hidden behind a custom wrapper message.

### 4.3 Multi-model review is not run for every task

- `moa`: used on demand when several perspectives are valuable; reference models analyze independently before an aggregator synthesizes their conclusions.
- `dual_review`: triggered automatically for complex deliveries and available manually for a specific plan. Positive and negative reviews run in parallel before a verdict seat makes the final decision.
- Current seat models and fallback order come from configuration. A fallback can put a seat in the same family as the audited implementation; that result must be labeled a degraded review rather than full independent cross-family validation.
- Reviews consume extra upstream calls and time, so simple, low-risk changes do not trigger them mechanically.

## 5. Single-model quality loop mode

Use this mode to let **one chosen model complete a task end to end under the full quality loop**: planning, execution, review, and adjudication all use the model selected in the model picker. There are two ways in: the mode picker for everyday use, and the command-line strict mode when background jobs must also be pinned.

### 5.1 Mode picker (everyday)

1. Select `single` in the Kilo mode picker;
2. pick the model and reasoning effort to use in the model picker;
3. send the task — the session runs on that model, with no config change or reload.

Isolation boundaries and residual effects of this path:

- `single` still denies task delegation, MoA aggregation, Agent Manager, skill and memory tools; permissions leave todo/dual_review unblocked (if top-level `tools` disables `goal`, the goal tool stays unloaded and quality-gate relies on todowrite only), and quality-gate's three layers plus exit nudge stay active;
- for complex/high-risk delivery, quality-gate automatically runs dual_review with positive, negative, and adjudication seats all pinned to the chosen model; the output is labeled same-source review and does not count as independent cross-family validation. Manual dual_review calls are pinned the same way and never mix other models; if the chosen model is not a routable OpenLlamas model, automatic review is not silently skipped: the delivery is blocked as unreviewed until a human reviews the diff or explicitly accepts the risk with `echo "review-accepted: <reason>"`, while manual dual_review refuses outright;
- model and effort follow the model picker, so switching models switches the execution subject;
- the task path (including review/adjudication) uses only the chosen model; background session title/summary/auto-compaction still use the configured light models and are not part of task execution. Use strict mode in 5.2 to pin those too;
- the failover chain stays active — if the chosen model fails, the response starts with a visible "⚠️ [failover]" marker and switches to a backup model; any result showing that marker has mixed models and must be rerun.

### 5.2 Command-line lockdown (strict isolation)

Use strict mode when you need to empty the failover chain, collapse the model registry to a single model, and pin background title/summary/auto-compaction as well. Entering the mode:

- pins the main model, light tasks, subagents, project memory, every agent, failover, MoA and dual_review to the same model;
- turns other primary agents into hidden subagents, including built-ins such as `ask/debug/summary/title` that are absent from `kilo.json`, leaving only `single` in the main picker;
- clears additional `instructions` and `skills`, and still denies task delegation, MoA, Agent Manager, skill and memory tools; permissions keep todo/dual_review unblocked and quality-gate's three layers enabled (a `goal` tool turned off by top-level `tools` stays off);
- keeps automatic compaction on and disables `task_model_selection` and reasoningGate.

These commands work in both PowerShell and bash:

```bash
# 1. List registered models and variants in the deployed config
node "$HOME/.config/kilo/scripts/single-model.mjs" list

# 2. Preview the transition; replace MODEL_ID / VARIANT with list output
node "$HOME/.config/kilo/scripts/single-model.mjs" enter --model MODEL_ID --variant VARIANT --dry-run

# 3. Enter the mode
node "$HOME/.config/kilo/scripts/single-model.mjs" enter --model MODEL_ID --variant VARIANT

# 4. Reload VS Code/Kilo, start a new session and check status
node "$HOME/.config/kilo/scripts/single-model.mjs" status

# 5. Restore the original configuration when done, then reload again
node "$HOME/.config/kilo/scripts/single-model.mjs" restore
```

`enter` backs up the deployed config as `kilo.json.bak-single-*` and writes state to `~/.local/share/kilo/single-model.json`. By default, `restore` refuses to overwrite manual edits made after entering the mode; use `--force` only when those edits should be discarded, and `--keep-backup` when the backup should be retained.

While the lockdown is active, both installers refuse to overwrite the configuration. Run `restore` before returning to the normal configuration workflow.

## 6. Configuration maintenance and development

### 6.1 The template edit workflow

1. Edit only the repository's `kilo.json.tmpl`.
2. Run Dry Run and confirm rendering and JSON validation pass.
3. Install for real.
4. Reload the VS Code window after plugin/provider changes; start a new session to verify model-routing changes.
5. Run a real task rather than relying only on configuration parsing.

Template comments must be whole-line `//` comments at the start of a line. Do not add custom `"//"` keys, and do not assume Kilo expands `~`; use the existing `__KILO_HOME__` / `__KILO_CONFIG__` placeholders for paths.

A model or variant saved by the VS Code model selector can override an `agent.*` route. Existing sessions also do not automatically switch back after a template edit, which commonly explains why a correct configuration appears to have no effect.

### 6.2 After editing the provider

Run from the repository root:

```bash
# Needed only for the first build or after dependency lock changes
npm --prefix provider/hx-failover ci

# Rebuild dist after editing src/index.js, then test the dist behavior offline
npm --prefix provider/hx-failover run build
node provider/hx-failover/test-failover.mjs
node provider/hx-failover/test-reasoning-gate.mjs
```

Then Dry Run, install, reload and run a real task. The installer compares the source and dist build fingerprints, so an old dist cannot stand in for a new implementation.

See the acceptance section in [HISTORY](HISTORY.md) for the full test and plugin-contract commands.

## 7. Architecture at a glance

```text
┌─ Repository (source of truth)──────────────────────┐
│ kilo.json.tmpl / plugin / provider / agent         │
│ command / lib / INSTRUCTIONS.md / scripts          │
└──────────────────────┬─────────────────────────────┘
                       │ install (render, validate, back up, deploy)
                       v
          ~/.config/kilo/ (deployed configuration)
                       │
                       v
           Kilo GUI client / VS Code extension / CLI
                       │
                       v
           provider / lib ──▶ OpenLlamas model gateway

~/.local/share/kilo/: session DB, project/global memory, API key, failover events
```

See [HISTORY](HISTORY.md) for full asset responsibilities, historical decisions and performance measurements.

## 8. Troubleshooting and privacy

### Common problems

| Symptom | Check first |
|---------|-------------|
| Empty model list or provider initialization failure | Whether install succeeded; whether the window was reloaded; whether `provider.npm` still contains an unrendered placeholder |
| 401 / Invalid token | Whether `openllamas.key` is correct and belongs to the gateway in `baseURL` |
| A config edit has no effect | `-Check` / `--check`, window reload, a new session and model-selector overrides |
| Provider behavior is still old after an edit | Whether you rebuilt, installed and reloaded; whether src and dist fingerprints match |
| Why failover occurred | Model, status and error summary in `failover-events.jsonl` |
| Install refused during single-model lockdown | Run single-model `status`, then `restore` |
| `./install.sh` reports Permission denied (macOS/Linux) | The clone or archive lost the executable bit: run `chmod +x install.sh`, or run `bash install.sh` directly |
| Install reports a provider dist fingerprint mismatch | Artifacts are out of sync with source: run `cd provider/hx-failover && npm install && npm run build`, then retry; add `--force` when the artifacts are known good |
| Quality gate or permission guard seems to block wrongly and must be switched off for troubleshooting | Only for troubleshooting, set `KILO_QG_DISABLE=1` (all quality-gate reminder/review/diagnostic hooks; edit versions are still recorded lightly) or `KILO_PERMISSION_GUARD_DISABLE=1` (permission-guard) in the host process environment; only the exact value `1` counts, remove the variable and restart the host to restore, do not keep it on |
| Compaction threshold or read-image thumbnailing needs tuning or disabling | `compaction-anchor` caps an excessive `compaction.threshold_percent` at 65% (lower-only); set `KILO_COMPACTION_CAP_DISABLE=1` to disable or `KILO_COMPACTION_MAX_THRESHOLD` (10–95) to adjust. On Windows, large `read` images are rotated by EXIF, thumbnailed and cached (WebP and already-small JPEGs are kept); the per-hook total budget `KILO_IMAGE_GUARD_BUDGET_MS` (default 12000, range 50–12000) stops work at the deadline; set `KILO_IMAGE_COMPRESS_DISABLE=1` to disable or `KILO_IMAGE_COMPRESS_MAX_EDGE` / `KILO_IMAGE_COMPRESS_MIN_BYTES` to tune; failures/timeouts always keep the original image |
| Windows maintenance overdue, heartbeat reports missing startup or shortcut | While Kilo is running, the maintenance heartbeat spawns `kilo-maintenance.ps1 -AutoIfDue` detached (state missing or cleanup/DB ≥24h old and last auto-heal ≥6h ago (both spawn failures and non-zero script exits retry 15min after the failure is observed instead of waiting the full 6h, and non-zero exits are appended to `error.log`); resolves the script via the `repo-root.txt` anchor in the maintenance state directory, falling back to `scripts/` beside the plugin repo; `KILO_MAINT_STATE_HOME` follows the same validation/fallback across heartbeat, ps1, `db-maintain.sh`, `vacuum-boot.ps1`, and `install.ps1`; state/`db-stats.txt` timestamps more than 5min ahead of the clock are treated as invalid (never healthy/reclaim evidence), and overdue runs between 24h–7d with a missing script or previous failure surface in the heartbeat warning and in `-Status` (`[AUTO]` anchor/auto-heal marker); honors the `vacuum-bootstrap.disabled` opt-out sentinel, and `KILO_MAINT_AUTOHEAL_DISABLE=1` with exact value `1` disables auto-heal alone). Run `scripts\kilo-maintenance.ps1 -InstallStartup` only if you also want logon maintenance when Kilo is not running |

### Data and privacy

- Conversations and coding tasks are sent to the configured model gateway. `moa` / `dual_review` also send review material such as task descriptions and diffs to their configured models.
- Keep the API key only in `auth.json`; never commit it or paste it into a task.
- `failover-events.jsonl` records models, actions, statuses and error summaries, not conversation content.
- `GLOBAL-NOTES.md` is a compiled global-memory artifact and must not be edited manually. Write through `mem_add` and search through `mem_search`.
- See the privacy and security section in [HISTORY](HISTORY.md) for full network, telemetry and maintenance boundaries.

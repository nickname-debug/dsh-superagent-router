# Architecture

This plugin is a Cordis plugin: it declares `inject` (the host services it needs) and `apply(ctx, config)` (what it registers). Nothing in DSH itself is patched.

```
inject: agents · sessions · tools · workingDirectory · workspaceRegistry · commands · systemPrompt
```

## 1. Four kinds of session

| session | created by | lifetime | context |
|---|---|---|---|
| Router | the channel plugin | the chat itself | short: rules + reports |
| Task Worker | `task_delegate` | one task | isolated, in the target workspace |
| Foreman | `foreman_call` / `/foreman` | one per workspace, persistent | workspace-level plan and history |
| Role Worker | `worker_assign` | role-scoped, reused | the role's own working memory |

The rule that everything else follows: **unrelated tasks must never share a session.** A single session runs one ReAct loop at a time and does not share context with any other session, so mixing tasks into one session both serialises work and poisons context.

## 2. Dispatch path

1. A message arrives in the Router session (any channel) or in the GUI.
2. Deterministic guards run first: small talk is refused delegation, two named workspaces trigger a question to the user, and `workspaceHints` map keywords to workspaces before any model call.
3. The Router picks a surface: `task_delegate` (one-shot task), `foreman_call` (workspace-level work) or nothing at all.
4. `worker_assign` returns a `taskId` immediately. The worker runs asynchronously; the caller never blocks.
5. When the worker settles, a clipped report (`reportChars`, default 600) is injected back into the calling session.

## 3. Async, dependencies, governance

- **Queue**: `maxQueuedTasks` (32). Ordering is FIFO per workspace; `dependsOn: [taskId]` produces a DAG, and an upstream result is summarised (`depSummaryChars`, 800) into the dependent worker's brief instead of its full transcript.
- **Fan-out**: `maxConcurrentTasks` (2) per workspace, `maxRoleWorkers` (6) per workspace, fingerprint dedupe inside `dedupeWindowMs` (10 min).
- **CPU governor**: sampled every 3 s; dispatch stops above `cpuHighPercent` (65) and resumes below `cpuResumePercent` (45).
- **Peak policy**: expensive worker tasks are queued during peak windows (`09:00-12:00`, `14:00-18:00`, Mon–Fri by default), delayed at most `peakMaxDelayHours` (4).
- **Lifecycle**: finished worker sessions are archived (registry flag only, never by editing `~/.dsh`), keeping the most recent `keepRecentWorkers` (10).

## 4. Decision protocol

A long-horizon task fails by drift, not by a single wrong answer. The counter-measure here is structural: when a worker needs a decision it cannot make, it emits `[ASK_FOREMAN]` and ends its turn. The foreman answers, and `answer_question` resumes the same worker. Nothing is guessed silently.

## 5. State

All of it lives under `stateDir` (default `<cwd>/.dsh-superagent`):

| file | contents |
|---|---|
| `tasks.json` | task ledger: id, workspace, state, timing, clipped result |
| `workspaces.json` | foreman session ids per workspace |
| `handoff.json` | digest injected after `/new` |
| `last-mount-error.txt` | why a preset failed to mount (diagnostics) |

## 6. Permission model

Planning roles (`routerPermission`, `foremanPermission`) default to `read-only`. Executors need to build and test, so their permission is configurable and defaults to `danger-full-access`. Cross-workspace writes require the user to pass `approvedWorkspaces` explicitly; a refused or unapproved write is a hard error, not a prompt hint.

## 7. Helpers

`scripts/extract-document.py` (docx/xlsx/pptx/pdf text), `scripts/pdf-to-png.py` (scanned PDFs → PNG for a vision model, no OCR) and `scripts/wechat-export.py` (markdown/text → PDF/PNG before delivery over a chat channel) are invoked via `spawnSync` with the local Python. They are optional; only the matching tools need them.

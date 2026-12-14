# Antigravity in Pi

Open `/model`, search for `agy-acp`, and select a model. Send a normal chat message. No Gemini API key is needed. Only `agy-acp/*` uses this route. Switching back to OpenAI, xAI, or another Pi provider restores its normal agent loop.

```text
Pi lead chat or Pi task worker → selected Antigravity model → official agy acp session
                                                             ├─ Antigravity conversation and native tools
                                                             └─ local MCP → Pi tool policy → tool or specialist
```

`agy-acp` works in two places:

- **Lead chat:** a top-level Pi terminal or managed Apex chat.
- **Pi worker:** a specialist or sidekick started with `task`, `task_start`, or `task_chain` whose model is `agy-acp/*`. Pi hands the worker's whole work order to an Antigravity session, which runs it as a subagent and returns the report.

## Setup and selection

Use the official Antigravity CLI and sign in with your Google One subscription. No `npm install` is needed. The extension looks for `agy` outside the workspace; set `PI_AGY_BIN` only if you need to specify a trusted absolute executable.

Opening `/model` refreshes the catalog. Pi lists the model families offered by your account, including Orchestrators, and exposes advertised effort variants through its thinking selector. On a later launch, and in every worker, Pi reuses that cached catalog without starting `agy`. The live session must confirm the selected model and requested effort before receiving the prompt. If the subscription, selection, or required ACP capabilities cannot be verified, the turn stops instead of using another model or API. The subscription check accepts Google One tiers (`g1-*`); set `PI_AGY_ALLOWED_TIER_PREFIXES` (comma-separated) for a different tier family.

In lead chat, an authentication failure **before** `session/prompt` gets one automatic retry. If that also fails authentication, sign in with `agy` and choose **Retry** in the TUI or Apex, or **Cancel** to end the turn. Retry keeps the original request, attachments, model, and thinking selection without adding another chat message. Pi does not poll for sign-in or replay a prompt that may already have run tools.

Changing models cancels recovery. If the client retains queued follow-ups after cancellation, they can run only on the original model and branch. Clear the queue before sending to another model or changing branches.

### Tool permission mode

`agy-acp` always uses YOLO; there is no permission-mode setting. Pi launches chat and workers with `agy acp --process-per-session --sandbox --dangerously-skip-permissions` and dispatches Pi tools without a bridge approval dialog. Catalog discovery does not use the flag. Pi still controls tool availability, validation, policy hooks and tool-specific confirmations. The CLI's terminal sandbox does **not** sandbox tools executed by Pi. Use YOLO only in workspaces where you trust Antigravity to run those tools with your Pi process's access.

## What Antigravity receives

- **Prompt:** the current user message (or a worker's work order) and its images. A steer normally joins the running turn (see **While busy**). When Pi has to stop the turn instead, the next prompt says the previous turn was stopped; if the native conversation did not survive, it also repeats the stopped request. Pi does not send its assembled `SYSTEM.md`.
- **History handoff:** after you switch to `agy-acp` from another provider, the next prompt opens with a `<pi_conversation_history>` block: a condensed record (user messages, assistant text, Pi tool calls and clipped results, compaction summaries) of the turns Antigravity has not seen, oldest first, capped at about 60 KB with the newest turns kept. A resumed native conversation receives only the turns since its last completed dispatch; a fresh one receives the whole compaction-aware branch, including earlier Antigravity answers it lost. Threads that only ever used `agy-acp` send no handoff.
- **Instructions:** sent through Antigravity's advertised additive prompt extension. For the lead: the active Pi mode card (including `/mode work` tool guidance), private user context (`USER_PROFILE.local.md`), and continual-memory overview (outside `/mode pi`). For a worker: its role brief, handoff rules, and inherited project memory brief. Both are followed by a short Pi bridge guide covering tool naming, continuing long Pi calls, worker wakeups, role limits, Pi skills Antigravity does not already discover, and exported tools' Pi usage rules.
- **Worker and background notices:** when background workers or background processes settle while idle, Pi wakes Antigravity automatically with a notice turn (matching other Pi models). Notices that arrive while busy are forwarded in a `<pi_notices>` block on the next lead turn.
- **Workspace context:** Antigravity loads its own rules, skills, and `AGENTS.md` from the working directory.

## Tools

Antigravity gets Pi's active `direct` tools through an authenticated, session-local loopback MCP server named `pi`, so it sees them as `mcp_pi_<name>`. Calls run through Pi's argument validation and tool hooks.

- Pi's `read`, `write`, `edit`, `ls`, `find`, `grep`, `bash`, and `powershell` are not exported because Antigravity's native file, search, and terminal tools do the same jobs. `tool_search` and the ACP transport itself are not exported either.
- `agy` declares MCP tools natively ("eager") smallest-first until roughly 55 KB of schemas, and leaves the rest lazy (name only). Per-tool `eager` settings are ignored on ACP-provided servers. Pi therefore targets about 900 bytes per tool and 40 KB in total, keeping each schema's parameter names, types, `required` list, and enums. Full descriptions are collected for the server's `instructions.md`.
- Deferred tools (computer use, other MCP servers) and any tools moved out of the direct export for space stay reachable through `mcp_pi_codemode`. If codemode is not active, Pi keeps every otherwise-exportable tool and further shortens non-priority tool descriptions, stripping parameter descriptions if needed. If the schemas still cannot fit, Pi keeps them rather than dropping tools.
- `agy` fails any MCP call after 180 seconds and ignores the ACP timeout setting. A Pi tool still running at 150 seconds is handed off: Antigravity gets a `call_id` and continues with `mcp_pi_pi_await_result`, while the Pi tool keeps running. Unfinished handed-off calls are cancelled when the turn ends.

## Workers

A worker's Pi tool allowlist decides which Pi tools it receives. `agy` 1.5.x ignores per-session filters on its own built-in tools, so role limits are enforced on Antigravity's reported actions. A worker whose allowlist has no `edit`/`write` must not change files, and one with no `bash`/`powershell` must not run commands. The worker is told this, and the moment Antigravity starts a disallowed action, Pi cancels the work order and ends the ACP process. Workers have nobody to ask, so a permission request is answered from the same role policy.

Once settled, a worker accepts a new work order through `task_send` with `prompt`. A running worker takes `task_send` `steer` the same way the lead does. If its turn cannot take the steer, the steer is refused; send it as a follow-up instead.

## Conversation and lifecycle

- **Resume:** reopening the same saved Pi thread resumes the official Antigravity conversation, even after restarting Pi. Pi keeps a local link under `~/.pi/agent/antigravity-resume/` containing only the native session ID, a scope hash, and the last dispatch ticket. Only one running Pi instance can own that link. The scope is the Pi thread and working directory. A changed mode, tool set, or skill list reopens the same native conversation with updated instructions rather than starting over. A new thread, another working directory, an older branch without the linked turn, or a failed native prompt starts fresh. A turn stopped cleanly (Esc, a steer that had to stop the turn, or a Pi tool checkpoint) does not: Antigravity answers the ACP cancel, so the conversation remains intact and the next prompt continues it.
- **Usage:** each answer reports Antigravity's token usage. Once ACP advertises a window for the active session, Pi's context meter uses that size instead of its cached catalog estimate. Pi skips compaction on `agy-acp` threads because Antigravity manages its own context.
- **Tool activity:** the terminal shows native ACP actions (for example, a file read) and bridged Pi tools as they start and finish. Running, failed, and interrupted calls are distinguished. The collapsed terminal view shows the latest eight actions; expand it for up to 64. Apex Desktop uses its ordinary tool rows for the native actions and Pi's real execution events for bridged tools. Saved dispatch receipts also carry `acpMetrics`: open and model-selection time, prompt duration, time to first agent chunk, uncapped tool counts, cumulative Pi tool time, and the observed context range and window. For recovered auth failures, the receipt records the number of retries started and time spent in prior failed attempts separately from the final attempt. ACP usage-update counts are not model-round counts. The metrics store no tool payloads or private reasoning.
- **While busy:** **Follow up** waits for the current turn to finish. **Steer** joins the running turn. Before the ACP prompt is sent, it is added to that prompt. Afterwards Pi sends it as a second `session/prompt` on the same session, which `agy` 1.5+ treats as steering: Antigravity finishes its current step, then follows the new direction, while its conversation, running tools, and subagents stay alive. The steer stays in the Pi transcript, and the turn's final answer covers it. If Pi delivers another steer after showing that answer, it records a local acknowledgement instead of sending the same direction to Antigravity again. If that turn fails, Pi sends the steer again as its own turn. If the running turn cannot take the steer (older `agy`, or a `/`-prefixed template or skill, which Pi expands only after queueing), Pi stops the turn and sends the direction as the next prompt. A steer that arrives after the turn has answered becomes the next prompt. To halt immediately instead of at the next step, press Esc and then send the new message. Completed edits and tool actions are never rolled back. Jev advisories, `/task` steering, automatic summaries, and cache warming never start an Antigravity turn. Hydra does not route to this provider automatically.

- **Timeouts & cancel:** turns use an inactivity watchdog (paused while any Pi tool is running) rather than a fixed wall-clock cap, so long active multi-worker turns complete normally. Stopping a turn sends ACP `session/cancel` and waits up to 5 seconds for Antigravity to answer `cancelled`. Partial streamed text and recorded nested Pi tool calls are kept, and in-flight nested calls are aborted. The ACP process and conversation stay open for the next prompt. Pi stops the process tree instead when the cancel goes unanswered, a nested Pi tool does not stop within 500 ms, the turn went idle, or a worker broke its role limits. If shutdown cannot be verified, Pi reports the cleanup failure instead of starting another ACP turn over it. A Pi background worker already started stays under Pi's normal `task_abort`/`task_close` lifecycle.
- **Steering metrics:** receipts count accepted mid-turn steers in `acpMetrics.steers`. Output tokens are reported as `agy` gives them, since they already include thought tokens.

## Terms of service

Google's [Antigravity Additional Terms](https://antigravity.google/terms/) permit running the unmodified harness through supported interfaces: wrapping it in a third-party UI via ACP, calling it as a tool or subagent from another harness, using the CLI headless, and configuring it with MCP servers, skills, rules, and supported prompt extensions. They prohibit using Antigravity entitlements or OAuth tokens outside the official runtime, modifying the runtime, and using the harness as a raw model proxy for an external agent loop or inference backend.

This extension stays on the permitted side:

- `agy` owns login, model execution, conversation state, and the tool loop.
- Pi neither reads nor forwards Antigravity credentials, and it removes Gemini/Google API keys from the child environment.
- Each Pi turn or worker work order is one ACP prompt. Pi never drives Antigravity's model step by step; switching from another provider adds a one-time condensed history handoff to that prompt as plain user context.

This describes the integration, not a guarantee about account enforcement or how individual tools are used. The protocol and bridge code in `jsonrpc.ts` and `mcp-bridge.ts` are adapted from `pi-agy-acp` 0.2.3 (MIT).

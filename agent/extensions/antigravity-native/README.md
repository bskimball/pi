# Chat with Antigravity in Pi

Open `/model`, search for `agy-acp`, and select a model. Send a normal chat message. No lead model, delegation command, or Gemini API key is needed. Only `agy-acp/*` uses this route. Switching back to OpenAI, xAI, or another Pi provider restores its normal agent loop.

```text
Pi chat → selected Antigravity model → official agy acp session
                                      ├─ Antigravity conversation and native tools
                                      └─ local MCP → Pi tool policy → tool or specialist
```

## Setup and selection

Use the official Antigravity CLI and sign in with your Google One subscription. In a fresh checkout, run `npm ci --legacy-peer-deps --ignore-scripts` in this directory and restart Pi. The extension looks for `agy` outside the workspace; set `PI_AGY_BIN` only if you need to specify a trusted absolute executable. Use Pi's TUI or a managed top-level Apex chat that presents approval dialogs.

Opening `/model` refreshes the catalog. Pi lists the model families offered by your account, including Orchestrators, and exposes advertised effort variants through its thinking selector. On a subsequent launch Pi can reuse its cached catalog without starting `agy`. The live session must confirm the selected model and requested effort before receiving your prompt. If the subscription, selection, or required ACP capabilities cannot be verified, the turn stops instead of using another model or API.

### Tool permission mode

By default the bridge asks before each Pi tool call and presents permission requests from `agy`. For YOLO mode on one trusted installation, put `{"permissionMode":"yolo"}` in `~/.pi/agent/antigravity-acp.local.json`, then reload Pi or start a new process. Remove the setting and reload to return to prompting. This file is ignored by Git; project settings do not enable it.

YOLO launches the chat with `agy acp --process-per-session --sandbox --dangerously-skip-permissions` and removes the bridge's extra prompt for Pi tools. Catalog discovery does not use the flag. Pi still controls tool availability, validation, policy hooks and tool-specific confirmations; any permission request the CLI still sends is presented, not silently answered. The CLI's terminal sandbox does **not** sandbox tools executed by Pi. Use YOLO only in workspaces where you trust Antigravity to run those tools with your Pi process's access.

## What carries over

- **Conversation:** Subsequent messages and switches between `agy-acp` models use one ACP conversation while the project, mode instructions, and tool set remain unchanged. Switching away from ACP, changing branches in Pi's session tree, changing the mode/tool set, reloading Pi, or cancelling the turn ends that conversation. Pi retains its visible history but does not replay it into a new ACP session.
- **Modes:** Pi supplies the active mode card through Antigravity's advertised additive prompt extension. Antigravity keeps its own agent instructions and tool loop. Pi does not send its assembled private system prompt, profile, memory, or transcript as model input.
- **Tools:** Antigravity gets the tools Pi makes callable by the host, through an authenticated session-local loopback MCP server. In the default permission mode, each Pi tool call shows the workspace and exact arguments for one-time approval. In both modes it runs through Pi's argument validation and tool hooks. Tools that Pi marks hidden or model-only (such as the `codemode` wrapper) are not exported; callable underlying tools are available directly. Antigravity's **own** operations use its sandbox and permission rules, not Pi's tool hooks. An approval requested by `agy` is shown separately. Only authorize workspace data and actions appropriate for the services involved.
- **Specialists and sidekicks:** Ask for a Pi specialist in chat. Ordinary `task` and the available `task_*` tools run on Pi, including its mode restrictions. Starting a persistent sidekick requires explicit `task_start`. Workers use their configured worker-capable models and services; their fees and quotas are separate. An `agy-acp` lead is supported, but an unattended Pi worker cannot use this interactive transport. An explicitly pinned ACP sidekick must be changed in `/mode configure`; configured specialist fallback chains report when they use a different worker model. The bridge never invents a substitute.
- **While busy:** Cancel or wait before sending the next direct prompt. Worker-settled notices are visible in Pi; collect a worker with `task_wait` during a turn, or send a follow-up to collect it later. A worker notice, `/task` steering command, automatic summarizer, or cache-warming request does not start an Antigravity inference turn. Hydra can still route worker-capable models; it does not pick this interactive transport automatically.

Cancelling aborts in-flight nested calls and closes the MCP endpoint and ACP session. Cancelling an individual MCP request is supported when its response stream closes; the pinned MCP transport does not act on a cancellation notification alone. A previously started Pi background worker remains under Pi's normal `task_abort`/`task_close` lifecycle.

## Why ACP instead of a model proxy?

Google's [Antigravity Additional Terms](https://antigravity.google/terms/) expressly permit wrapping the unmodified harness in a third-party UI via ACP and supported customization such as MCP. They distinguish that from using service credentials outside the runtime or making the harness a raw model proxy for an external loop. This extension uses the [ACP interface](https://antigravity.google/docs/ide/extensions/acp): `agy` owns login, model execution, and tool decisions. The Pi provider entry schedules a local client operation; it does not implement inference or forward Pi history. This describes the integration, not a guarantee about account enforcement or how individual tools are used.

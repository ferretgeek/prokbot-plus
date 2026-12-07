# Technical documentation

[简体中文](ARCHITECTURE.md) · [Deployment guide](AI-INSTALL.en.md)

How ProkBot Plus works, how each part is implemented, the layout, tests and maintenance, and known limitations.

## How it works

The official Grok Bot server side runs in the official cloud, in two parts: the Host handles chats, schedules Agents and stores records; the cloud computer is a Linux desktop where the Agent actually works. This project moves both onto your own machines and uses the official programs as directly as possible:

- **Host**: the official Node.js program, with only the parts tied to official services replaced, wrapped in an admin service;
- **Execution computer**: the official Linux desktop image, run unchanged in Docker. Agents can also operate your own computer;
- **Clients**: the official interface, unchanged; the patch makes them connect only to your Host.

```mermaid
flowchart LR
  Win[Windows client] --> Admin
  Mac[Mac client] --> Admin
  Lin[Linux client] --> Admin
  iOS[iOS client] --> Admin
  And[Android client] --> Admin
  Web[Web client<br/>any browser] --> Admin
  subgraph Host container
    Admin[Admin service :8000<br/>sign-in / pairing / settings / proxy] --> Core[Official Host 127.0.0.1:1340<br/>Agents / tools / context]
    Core --> Adapter[Model adapter layer]
  end
  Adapter --> Model[Your model API<br/>Chat / Responses / Anthropic]
  Core --> Box[box container<br/>official Linux desktop]
  Core -.reverse connection via the client.-> PC[Your Mac / Windows / Linux computer]
  Admin --> Push[APNs / Bark]
  Admin <--> Tailcat[Built-in Tailcat network]
```

The patch tools copy bytes from the official files you provide (or that they download), add this project's changes and produce new clients or images. A patch has only two kinds of operation, copy and add, and checks the hash of every source section. Nothing is decompiled or rewritten.

## Feature comparison

🟢 Official, kept　🔁 Replaced with your own service　⛔ Turned off

| Feature | How it works here | What you need |
| --- | --- | --- |
| 🔁 Sign-in | No account. The admin page creates a 6-character pairing code; a client enters the Host address and the code | — |
| 🔁 Host and execution computer | The Host is built for the server's architecture; the execution desktop stays official | amd64 / arm64 Linux; the amd64 desktop can run on its own machine |
| 🔁 Chat models | Several model services and profiles in three API formats; the default route or a per-Bot route sets the model, reasoning effort and fallback order | Model API address and key |
| 🟢 Computer and browser use, memory, context compaction, scheduled tasks, approvals, human takeover | Official behavior, using your model and local timers | A model with image input to operate computers |
| 🔁 Automatic review | Your model decides whether an action may run; you can write the rules | — |
| 🔁 Teach a task | Official recording; your model turns it into a skill | A model with image input |
| 🔁 Operate your computer | Through your Host; your computer opens no ports. Mac: commands and GUI control; Windows and Linux: local commands | Mac, Windows or Linux client |
| 🔁 Bot library, user profile, skills | Stored on the Host; skills have versions, diffs and restore | — |
| 🔁 Connected apps | The Host's own app catalog: code apps, remote MCP or skills only, with OAuth or API keys; Bots can write apps too | The app's own credentials |
| 🔁 Complex coding | Handed to Codex on a connected Mac, Windows or Linux computer, using that computer's Codex login and model | Codex CLI installed and signed in |
| 🔁 Sharing Bots and skills, multi-Bot collaboration | Publish to your own Host or export a ZIP; hand tasks to Bots on other Hosts | Another Host |
| 🔁 Voice input, live calls | Fish Audio, OpenAI-compatible transcription or a local model on Mac; calls use your recognition and speech services (experimental) | Voice services |
| 🔁 Image and video generation | OpenAI-compatible image APIs (aspect ratios, edits with reference images), WaveSpeed and more | Provider key |
| 🔁 Web search | Built-in web tools of Claude or OpenAI Responses models, or DeepSeek or an HTTP JSON search service | Optional |
| 🔁 Phone notifications | iOS: APNs or Bark; the Android app keeps its own connection; the web client uses browser notifications while open | For iOS, Bark or an Apple developer account with a .p8 key |
| 🔁 Access from outside | IP address, Tailscale, an HTTPS reverse proxy or the built-in Tailcat | A domain, depending on the method |
| ⛔ Telemetry, crash reports, automatic updates | Off; the patches are pinned to supported versions | — |

Official features not provided: virtual cards, external message drafts, product feedback, passkey forwarding, and adding Bots shared on the official website ("Add to Grok Bot" on x.ai/bot/… pages: those templates live in the official cloud and download only with an official account).

Added by upstream ProkBot: apps (one JSON file; see [app development](#app-development)), webhooks that start tasks, usage statistics, prompt management (with restore), per-model context settings, an admin web page (Chinese and English, light and dark, phone screens), a [split deployment](AI-INSTALL.en.md#split-host) and [volume backup and recovery](AI-INSTALL.en.md#volume-recovery).

## How each part is implemented

### Host and admin service

Only four parts of the official Host are replaced, the ones tied to official services: authentication, Agent identity, model calls and MCP configuration. Official scheduled tasks are triggered by the official backend, so local timers are added. The admin service in front handles administrator sign-in, device pairing, settings and push, and forwards client requests to the official Host.

- **`host` container**: the admin service listens on 8000, published on the host at `${GROKBOT_LISTEN_ADDRESS:-127.0.0.1}:${GROKBOT_PUBLIC_PORT:-18080}`; the official Host listens only on `127.0.0.1:1340` inside the container.
- **`box` container**: the official Linux desktop; its VNC port is visible only on the container network.

A single-machine Box shares only five protected data trees: `agents`, `user-memory`, `workflows`, `plugins` and `managed-skills`, mounted only below `/data/runtime/host-data/<tree>` so they stay inside the original `RemoteBox` protected root. `agent-transcripts`, `connector-secrets`, `model.env`, `auth.json`, `projects` and other internal data are never mounted into Box. Databases such as `store.db` inside `agents/<id>/` come along with `agents`: as in the official same-machine setup, the Bot's Shell can see them, while the original protected-path check refuses them to the Read tool. These mounts are **all read-only**, and they are not in the default `compose.yaml` but in a separate `host/release/compose.memory.yaml`: the Bot only reads memory, which the Host's own memory extension writes, and writable mounts would let it rewrite any Bot's memory, automations (including the `"provenance": "user"` the original trusts) and skills. Each tree uses its own `volume subpath`; Docker Engine before 26 ignores the subpath and would mount all of `host-data`, `model.env` and `auth.json` included, and Compose before 2.26 cannot start the file. So on `up`, `update` and `recover` the deployment tool checks for Docker Engine 26.0+, API 1.45+ and Compose 2.26.0+. When they pass, it first runs `data_init.py` once in the Host image (creating only missing directories and changing ownership and mode only on those new trees, never existing top-level directories) and then starts with that file; otherwise it says so and deploys without it. `memoryMounts` in `doctor` tells whether it can be turned on; `--host-only` mounts none of these trees. Deployment, backup and recovery validate the mount set: all five, read-only, when the file is selected, and none when it is not. Boxes created by 1.7.0–1.14.0 mount them writable: the checks before an update and backups accept those old mounts, and `update` recreates the Box read-only; the checks after a start or a recovery accept read-only mounts only. `compose.memory.yaml` also sets `GROKBOT_HOST_MEMORY_MOUNTS=1`, so only then does the prompt runtime add its live-access reminder, which tells the Bot where memory is and that the mounts are read-only; `--host-only`, remote execution nodes and same-machine deployments without the file do not receive it.

| Data | Contents |
| --- | --- |
| Volume `host-data` (`/data`) | Administrator (`auth.json`), devices, Bots, chats, usage and settings. Model keys in `model.env`, web tools in `web-services.json`, images in `media.json`, upstream `/models` capability cache and sync switches in `model-context-cache.json` (written by the admin service), runtime overflow ceilings in `model-context-observed.json` (written by the Host runtime) |
| `/data/setup-key` | Setup code, deleted after setup |
| Volumes `box-home`, `box-workspace` | The execution computer's home directory and workspace |

`GROKBOT_PUBLIC_URL` in `.env` is the public address. Pairing checks that the client uses the same address, and the admin API checks `Origin` against it. It must be a whole domain or IP, without a path. `TZ` affects scheduled tasks and usage statistics.

Admin API: the administrator password (12–128 characters) is stored with scrypt, and sign-in creates a cookie session. Non-GET requests need `x-grokbot-csrf: 1`, and an `Origin`, if present, must match the public address. Sign-in, setup and model tests are limited to 5 per minute per IP; `POST /admin/api/model/catalog` and `POST /admin/api/model/resolve` are limited to 30 per minute, and `POST /admin/api/model/sync-contexts` to 12 per minute (`PUT /admin/api/model/sync-settings` saves the sync toggles and `POST /admin/api/model/observed/clear` clears observed ceilings). Pairing codes have 6 characters, last 5 minutes and work once; each paired device gets its own token, which the admin page can revoke. `host/tools/host-admin.mjs` does setup, model configuration and tests, pairing codes and status from the command line.

### Model adapter layer

The official Host sends model requests to an official classifier. This project takes over before the request leaves the Host: it converts the official Harness messages into one of three APIs and converts the streamed reply back. Tool calls, sub-Agents and context management are still the official logic.

| File | Role |
| --- | --- |
| `host/runtime/model-session.mjs` | Entry point; dispatches on `apiFormat` (`openai` / `openai-responses` / `anthropic`) and handles fallback |
| `host/runtime/model-routing.mjs` | Validates services, profiles and routes; resolves the default or per-Bot route and its fallback chain |
| `host/runtime/openai-chat.mjs` | Chat Completions (`/chat/completions`). Either `[DONE]` or `finish_reason` ends the stream; tool calls that arrive with `stop` still run; empty arguments count as `{}` only for tools without required parameters |
| `host/runtime/openai-responses.mjs` | Responses (`/responses`), stateless |
| `host/runtime/anthropic-messages.mjs` | Messages; the address may be the root or `/v1` |
| `host/runtime/model-common.mjs` | SSE parsing, error normalization, image and file conversion, reasoning source tags, optional-parameter fallback |
| `host/runtime/model-policy.mjs` | Reasoning effort levels, reference table, output-reserve-aware 75% summary threshold calculation and runtime effort clamping |
| `host/runtime/model-specs.mjs` | Model ID normalization, built-in reference context specs and multi-schema `/models` parsing (minimum 1024) |
| `host/runtime/model-context-cache.mjs` | Process-isolated `model-context-cache.json` and `model-context-observed.json` persistence, resolving `auto` / `manual` context and efforts |
| `host/server/models.mjs` | Saves settings, lists and syncs upstream models, resolves capabilities, tests connections (on the same code path as real chats) |

| Capability | OpenAI Chat | OpenAI Responses | Anthropic Messages |
| --- | --- | --- | --- |
| Reasoning effort | `reasoning_effort`; DeepSeek also gets a `thinking` switch | `reasoning.effort`, with reasoning summaries and encrypted reasoning | Adaptive thinking with `output_config.effort` from Claude 4.6; thinking budgets for older models |
| Multi-turn reasoning | Sends back `reasoning_content` from the same model | `store: false`, sends back encrypted reasoning | Sends back signed thinking blocks |
| Images and files | Images, PDF, text files | Images in tool results, PDF | Images in tool results, PDF and text documents |

- **Reasoning effort**: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, and `default` (not sent). Profiles support `effortsMode` (`auto` / `manual`); legacy profiles (including unmigrated single-provider configs) default to `manual`, and `host-admin model-set` sets `manual` only when `--efforts` is explicitly passed (preserving the existing mode otherwise). In `auto` mode, levels follow the API's `/models` response first and then the built-in reference table (`effortLevels` now uses `normalizeModelId`, so provider- or region-prefixed IDs such as `openai/gpt-5.2` also resolve reference efforts). If an upstream list drops a previously selected effort, runtime clamps it down to the closest supported level, never downgrading an active non-`none` effort to `none` (falling back to `default` so no reasoning parameter is sent).
- **Per-Bot routes**: a service holds the format, address and key; a profile binds a service, model ID, reasoning effort and context policy. A Bot can have a main profile and up to 8 fallbacks, without Jev; sub-Agents inherit their parent Bot's route. Keys are written only to the private `model.env`.
- **Manual compaction**: the "Summarize context" button for a Bot under Chat models on the admin page, or sending `/compact` on its own in a Bot's direct chat, makes an idle Bot run the official summarize action with its current route's model (`host/runtime/host-summarize.mjs`); the original conversation is kept. `/compact` is handled by `host/runtime/chat-commands.mjs` in front of the gateway's `sendPrompt`: it does not enter the official send pipeline (which would interrupt a running turn and then prompt the model for a reply when the turn ends without one) but writes its own user echo and acceptance record (a resend with the same `clientNonce` counts once). While the Bot is running it only replies "try again later"; when idle it summarizes in the background and posts the start and the result as Bot messages in the chat (in the `language` the client sends with the message, or else the language of the recent conversation). An ordinary message sent during the summary still interrupts it, as in the official Host. The command and its result live only in the chat history, not in the model context: the echo's entry ID starts with `grokbot-command-`, and the recovered-core runner drops it from `recentUserMessages` in later turns so it is never replayed to the model as an unanswered message. It is enabled only with the default recovered core (`GROKBOT_RECOVERED_CORE=1`); in groups, with attachments, as a reply to a message or with skill references it is sent as an ordinary message.
- **Summaries are not cut by the first-token timeout**: the official Harness has a first-token timeout (150 seconds, doubled on each retry) that restarts when a summary starts and ends but gets no progress in between. The official summarizer is a fast hosted model; here the summary runs on your own model, and a long conversation with high reasoning effort can take several minutes, so a summary that was still streaming was cut as a first-token stall and started over. With the recovered core, text and reasoning deltas in the summary stream restart the timer the same way the summary start and end events do (`withSummaryStreamProgress` in `host/runtime/turn-continuity.mjs`, at most once per second), for the manual button, `/compact` and automatic compaction alike. It applies only while the turn has produced no output yet, leaves retry decisions unchanged, and puts nothing in the chat. A summary that really stops still ends at the official timeout.
- **Fallback**: while the main model has produced no text or tool call yet, 402, 408, 429, 5xx, network errors and upstream I/O idle timeouts (300 seconds by default) move to the next fallback. The Harness has its own 150-second first-token timeout, which usually ends the turn first. 400s, authentication errors and caller cancellations do not trigger a fallback. Fallbacks that share a key are skipped only when the key's quota is clearly used up. Once text or a tool call has gone out, the model never changes, so nothing is shown or run twice.
- **Reasoning source tags**: reasoning from one format or provider cannot be read by another. Each reasoning part records its format and service ID in `providerOptions.grokbot` and is replayed only to a matching model.
- **Context size and self-healing**: profiles support `contextMode` (`auto` / `manual`). Legacy profiles (including unmigrated single-provider `model.env`, even when set to `0`) and configs omitting `contextMode` stay `manual` in both the admin UI and runtime; `host-admin model-set` switches to `manual` only when `--context` is given, otherwise preserving the existing mode and adopting only provider-reported capacity. `auto` follows only provider-reported `/models` limits (≥ 1024) and runtime overflow ceilings, **never built-in guesses** (the reference table is shown only as a suggestion in the admin UI until confirmed as `manual`). In `auto` mode (including configured-snapshot fallbacks), the summary threshold is 75% of the input budget after deducting output reserves (for Anthropic, the default `64000` `max_tokens` is deducted, so a 200K model uses 102K); `manual` profiles and admin UI recommendations still use 75% of the full window. In `auto` mode, input-limit overflow errors clamp immediately in memory and persist to `model-context-observed.json` (for 30 days, not overwritten by periodic sync) only on comparison errors (such as `a + b > c`) or two consistent observations; `manual` mode is unaffected. Observed ceilings are cleared via the admin UI clear button, manual sync, or on save—for the affected profiles when a provider's format/URL/key or a profile's model/context settings change, or for all current profiles when those fields are unchanged (such as an unchanged re-save, rename, or route/effort edit); observations recorded before the clear timestamp are discarded.
- **Background sync and switches**: when "Auto-sync upstream model capabilities" is enabled on the admin page (on by default), the admin service sends `GET /models` with your API key at startup, on save, and every 6 hours to refresh `model-context-cache.json` (keyed by SHA-256 without plaintext keys or URLs); **background sync only queries providers that have at least one `auto` profile (`contextMode` or `effortsMode` set to `auto`), skipping altogether when all profiles are `manual`** (manual "Sync upstream" and capability suggestions are unaffected), and turning the switch off stops all background requests. "Probe Codex client manifest parameter" (`?client_version=0.160.0`) is off by default and sent only when explicitly enabled on the admin page.
- **Optional-parameter fallback**: when a provider rejects an optional parameter with 400 (such as `reasoning.summary` or `max_tokens`), it is removed, the request is retried once and the choice is kept for the session; the log shows `[model] … retrying without …`.
- **Known gateway issue**: some aggregating gateways that forward Claude in Responses format return `native_thinking_replay_mismatch` whenever tools are present. Use the Anthropic format for Claude.

All three APIs release tool calls only after a complete end-of-stream marker. An early EOF, broken encoding or cancellation counts as a failure.

### Automatic review

Before a risky action, the official Host asks an official classifier. Here your configured model decides, with the official classifier prompt and result format (`host/runtime/host-auto-review.mjs`). If the model does not answer in the expected form, it retries once and only then refuses; every failure logs `Local auto-review failed: <reason>`. The official Host gives each classification 10 s and treats a timeout as an error with no approval card, so when the model has no decision within 9 s the local classifier returns `BLOCK` ("自动审查没能及时判断这个操作是否安全，需要你看过后批准才能运行": no decision in time, needs your approval) and, once the Bot requests approval as in the stock flow, the user decides on the card; the log says `reason=no-decision-within-9000ms`.

- `GROKBOT_MODEL_ROUTING` accepts an optional `reviewRoute: { profileId, effort }`. If omitted or `null`, reviews still use the global primary profile and the existing effort selection. A dedicated route uses one profile without a Bot route or backup models. `effort` defaults to `auto`, which keeps the `low`, `minimal`, `medium` order and the Anthropic `low` fallback. `default` omits reasoning parameters. Other values must be in the profile's effort list and go to the adapter for that API format. The review provider receives the conversation context and the proposed action. Saved changes apply when the idle Host restarts.
- `GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS` sets the deadline (`5`–`120` s, default `9`; an invalid value is logged and the default is used). The official classification timeout lives in the Host library (`getSmartModeClassifierTimeoutMs`: 10 s by default for Shell, MCP and web fetch, 15 s passed by the computer, browser and other Bot review entries) and cannot be injected by the runtime, so the recipes of both libraries (`host-library.cjs` and the reliability layer's `host-library-reliable.cjs`, with their provenance and the reliability manifest) add `setSmartModeClassifierTimeoutFloorMs`: `startLocalAutoReview` sets the floor to the deadline plus 1 s, and each official classification attempt uses the larger of its own timeout and the floor. With the default 9 s the floor is 10 s, so the official 10 s and 15 s stay unchanged; if the Host library lacks the hook, settings longer than 9 s are ignored and logged.
- **Shell target binding and classifier retry** (`host/runtime/shell-auto-review-enrichment.mjs`, `host/runtime/recovered-prompt-tools.mjs`, `host/runtime/host-auto-review.mjs`): when stock enrichment misparses an interpreter flag as `<working_directory>/<flag>`, the wrapper only clears or re-binds scripts using an allowlist of known-safe flags, leaving unknown flags, package-manager checks, and startup/loader environment prefixes (`NODE_OPTIONS`, `BASH_ENV`, `ENV`, `HOME`, `ZDOTDIR`, `XDG_CONFIG_HOME`, `PS4`, `LD_*`, `DYLD_*`, `PYTHON*`, etc.) on the stock path. Binaries and large text scripts up to 256 MiB bind via full-file SHA-256 for TOCTOU protection, while the local classifier directly returns `BLOCK` ("内容无法完整审查，需要你看过后批准才能运行") for `binary_executable` or `truncated: true` targets so they require explicit user approval; larger or unreadable files still fail closed. The stock enrichment binds a script given by a relative path only when the Shell call carries `working_directory`; Bots do not pass it by default, and then both the stock Host and this wrapper give the classifier only the command text. `SAND_AUTO_REVIEW_CLASSIFIER_MAX_ATTEMPTS` for Shell and MCP auto-review is raised from `1` to `2` (tunable via `GROKBOT_AUTO_REVIEW_MAX_ATTEMPTS`).

### Web access and image generation

The official `WebSearch`, `WebFetch` and `GenerateImage` tools are served by the Host and appear only when a provider is configured.

| File | Role |
| --- | --- |
| `host/runtime/web-services.mjs` | Web adapters: `anthropic-tools` (the model's own `web_search` / `web_fetch`), `responses-search` (search only), `deepseek-tools`, `http-json` |
| `host/server/media-providers.mjs` | Image adapters: `openai-images`, `wavespeed`, `http-json` |
| `host/runtime/media-services.mjs` | Job records, saving results, preventing duplicate submissions |

Fixes in this project:

- Claude with thinking enabled refuses forced tool calls. After such a 400, `anthropic-tools` switches to automatic tool choice and remembers that for the model;
- when one of several parallel searches returns `max_uses_exceeded`, any successful search is used;
- the official tool passes `aspect_ratio`, but OpenAI image APIs accept only `size`: the Host picks the closest ratio from the model's `size` list, or from `1024x1024`, `1536x1024` and `1024x1536` when there is no list;
- with reference images, the request becomes a multipart call to `/images/edits`.

An image model can declare its parameters in `models[].inputSchema` of `PUT /admin/api/media`: only models with an `images` property accept reference images, and the `size` list should include both landscape and portrait sizes. Web and image provider addresses always end in `/v1`, including `anthropic-tools`.

### Delivery order of multiple messages

The official prompt asks Bots to split replies into 2–4 `SendToUser` messages. This project's model layer hands tool calls to the Harness only after the whole reply has arrived (so a retry never runs a tool twice), and the reliability layer writes each tool's intent to disk before running it, so messages started together went out in whichever order their writes finished. `host/runtime/reliability/tool-order.mjs` makes each `SendToUser` / `SendToAgent` wait for the previous one in written order, waiting at most 15 seconds; other tools still run in parallel. When concurrent replies reuse a call ID, that message is left unordered instead of failing the chat.

When the model asks, under a new call ID, to resend the exact text of a message that was just delivered successfully, the adapter ends the turn with a non-retryable error instead of sending it twice.

### Turn continuity and working indicator

`host/runtime/turn-continuity.mjs` (installed through `recovered-host-flow.mjs`, `recovered-engine.mjs`, `recovered-harness.mjs`, `recovered-host-execution.mjs` and `model-errors.mjs`) handles multi-step turn completion, retries and live activity state:

- **Silent tool-call closing nudges**: `detectSilentToolCallEnding` detects substantive tool work performed after the last successful `SendToUser` / `SendMessage` / `ReactToMessage` (including multiple progress messages, tool-first turns, parallel calls and plain-text/reasoning endings) while excluding bookkeeping tools such as `update_state` and `TodoWrite` / `todo_write`. `TurnRuntime.ensureUserReply` uses non-repeating nudge wording, allows at most 2 closing nudges per turn, and records `sand.closing_send_nudge` on every closing nudge.
- **Empty and missing-`SendToUser` retries**: `buildAgentForRun` enables `enableEmptyResponseRetry: true` only for normal user turns (keeping it disabled for subagents, `isSilenceAllowed` runs such as scheduled tasks, background wakes and broadcasts, and group-member turns so silence-capable runs are not pushed into speaking). Subsequent substantive tool results reopen in-loop retry eligibility after an earlier progress `SendToUser`, while capping empty/visibility retries at 2 per turn.
- **Automatic `length` truncation continuation**: `model-errors.mjs` maps `length` truncation to `OutputTokensLimitExceededError` so `AbstractUserMessageActionHandler.runWithMaxTokensRetry` can prompt the model to break up its output and continue once per step; a second truncation stops the step with a non-retriable error that keeps the original truncation message, instead of a generic `step-retries` failure, so the Runner does not retry the whole turn. It continues only once because each truncated reply stays in the history, so a second continuation would end with that partial assistant reply, which current Claude models reject as unsupported prefill.
- **Live working indicator**: `RunLifecycle.beginSessionRun` seeds `{ kind: 'thinking' }` at run start and `resolveNamedActivityHold` retains `thinking` across mid-turn `send-message` updates until `turn-ended` / `endSessionRun` clears it, preventing blank indicator gaps during multi-step turns.

### Execution computer

The official Linux desktop image is used directly; the Host operates it over an authenticated connection, on the same machine or another one. When Agents operate your computer, the client connects out to the Host, so your computer opens no ports.

- **Idle Fork desktop parking (opt-in, off by default)**: `host/runtime/idle-desktop-park.mjs` (wired via `recovered-computer.mjs` and `host-extensions.mjs` only when `GROKBOT_DESKTOP_PARK_ENABLED=1` at startup; disabled mode leaves Computer/Box modules untouched) implements an idle-desktop parking scheduler against the `9d2ac1b` execution container's `/usr/local/bin/stop-window --park` and `/tmp/sand-window-used.d` interface. When a `Fork-<N>` desktop has no active turn, pending approval or handoff, running background shell work, in-flight command, or attached VNC viewer for 30 minutes (or 5 minutes when `MemAvailable` falls below 15% or memory PSI `avg10 > 10`, reflecting host-wide memory in single-host deployments), `/usr/local/bin/stop-window --park <N>` stops Chrome, `Xvfb`, `x11vnc`, and `exec-daemon` (GUI apps, active downloads, and session cookies/open tabs may be interrupted while persistent cookies and seat ownership remain; Chrome restarts on wake, so the first browser action may fail as it does in the stock Host after any Chrome restart, and a retry works) for transparent wake-up on the next `ensureReady`.

<a id="mac-client"></a><a id="windows-client"></a><a id="linux-client"></a><a id="windows-client-new-in-this-version"></a>
### Desktop clients (Mac, Windows and Linux)

The official desktop client is an Electron app. The official interface is kept; the main process that handles connections and system features is rewritten (`mac/clients/desktop/`, shared by Mac, Windows and Linux) so the app connects only to your Host. Platform differences live in `platform.mjs`. Complex coding goes to Codex on the same computer.

- **Mac**: ad-hoc signed by default. For Agents to control the GUI, sign with your own certificate (`--identity auto`) and grant Accessibility and Screen Recording. Before signing, `bundle-uuid.mjs` replaces the `LC_UUID` of the main executable and of the helpers whose bundle ID is changed with a UUIDv5 derived from the original UUID, the new bundle ID and the CPU type (the same on every build); macOS keys local network permission on it, so the app no longer shares it with the official client. The UUIDs are recorded in `executableUuids` of `*.patch.json`. Output goes to a `.noindex` folder so Spotlight does not index a duplicate app. The patcher picks the original for the Mac's chip: Apple Silicon pins are in `mac/patchers/desktop/`, Intel pins in `mac/patchers/desktop/x64/`; `--arch` overrides the choice. For older versions, use the v1.22.2 Mac release package for 1.6.0, v1.20.0 for 1.4.0, v1.19.1 for 1.3.0 and v1.15.0 for 1.2.3; to fall back to `0.71.2`, use the v1.7.0 Mac release package. Rebuild Mac Tailcat with `python host/network/build-tailcat.py --target darwin-arm64 --output mac/dist/network` (Apple Silicon) and `python host/network/build-tailcat.py --target darwin-amd64 --output mac/dist/network/x64` (Intel).
- **Windows**: `windows/patchers/desktop/patch.mjs` uses the 1.7.0 installer by default; `--version 1.6.0`, `--version 1.4.0`, `--version 1.3.0`, `--version 1.2.3`, `--version 1.1.0` or `--version 0.71.2` uses a fallback; `--source` takes an installer, an `app-64.7z` or an installed folder (versions are recognized by size and SHA-256). It extracts `app-64.7z` from the NSIS installer, unpacks it with the Windows `tar.exe` (7-Zip on Windows 10), checks `app.asar` and replays the recipe; `--verify-only` stops there, and since that part does not depend on Windows it also runs on Linux and macOS, extracting with 7-Zip or bsdtar. A build swaps in the shared main process, repacks the ASAR and outputs a portable folder, a portable ZIP, an installer and `*.patch.json`. The modified `Grok Bot.exe` no longer carries the official signature.
- **Windows runtime**: closing the window leaves the app in the tray; notifications use a Start menu shortcut with an AppUserModelID; local commands run in PowerShell with UTF-8 output (starting from Git Bash changes `cmd /c` arguments, so start it from the Start menu); delegation uses the local `codex.exe` and ends with `taskkill /T`. Windows has no equivalent of the Mac mouse and keyboard component.
- **Linux**: `linux/patchers/desktop/patch.mjs` supports official 1.7.0 `.deb` packages for `x64` (`linux/patchers/desktop/`) and `arm64` (`linux/patchers/desktop/arm64/`). `deb.mjs` parses `ar` in pure Node, verifies both the `.deb` and `data.tar.xz` digests and extracts via `tar`; it checks `grok-bot` and `app.asar` and replays the recipes while leaving the ELF `grok-bot` binary untouched (Electron on Linux does not verify embedded ELF ASAR hashes). It bundles the matching Linux Tailcat from `host/bin/` and outputs a portable folder (`grokbot-local/`), `.tar.gz` (skip with `--no-archive`), `*.patch.json` and rootless `install.sh` / `uninstall.sh` / `setup-apparmor.sh`. For older versions, use the v1.22.2 Linux release package for 1.6.0, v1.20.0 for 1.4.0, v1.19.1 for 1.3.0 and v1.15.0 for 1.2.3.
- **Linux runtime**: the workspace uses the official frameless window (`frame: false, titleBarStyle: 'default'`) with renderer-drawn window buttons and `--sand-wayland-client` on Wayland; the pairing dialog uses a standard OS frame; the tray uses `icon.png` (if unavailable, closing exits cleanly and `Ctrl+Q` always quits); notification sounds fall back across `pw-play`, `paplay` and `aplay`; credentials use the OS keyring when present and match the official Linux `basic_text` fallback otherwise; local machines report the `linux-` prefix with local command execution and Codex delegation, without mouse/keyboard GUI control.
- **Desktop 1.1.0 / 1.2.3 / 1.3.0 / 1.4.0 / 1.6.0 / 1.7.0 interfaces**: the preload declares methods on three edges, `desktop-mount`, `main` and `spotlight`, and `local-services.mjs` registers handlers per edge. Global search is forwarded by `gateway.mjs` to the Host's `searchAgents` / `searchMedia`. Dictation collects 16 kHz PCM into a WAV for the Host's `/local/audio/transcriptions`. The 1.3.0 preload layout and the coordinator protocol (v3) are the same as in 1.2.3. Of the methods 1.3.0 adds to the `main` edge, `downloadAttachments` saves several attachments of a message into a folder the user picks (never replacing a file; duplicates become "name (2).ext"), and `getBotPage`, `getGrokBotAgentBotSkills`, `getGrokBotAgentPreview`, `browseGrokBotTeamAgents`, `getPluginMcpServerLinks` and `getMcpMarketplaceLinkNeeds` return the official empty answers for an account the cloud has nothing for; the other new actions that need a cloud account stay unimplemented, and the original interface shows its failure. 1.4.0 keeps the coordinator protocol; its preload adds a `voice-host` edge (for a separate official call window this client never opens), and the `spotlight` edge grows to 34 methods (still not implemented locally; the `sand_desktop_spotlight` gate is explicitly off, so Settings shows no Spotlight row). Of the reads 1.4.0 adds to the `main` edge, `getVoiceCallEngine` returns `'window'` (calls run in the main window, as in the official client with that gate off), and `getVoiceCallHostMirror`, `getGrokBotXStatus`, `listGrokBotMessagingTrustedGroups`, `getCursorMarketingIdentity` (the opted-out identity, as this client sets `SAND_DISABLE_TELEMETRY`), `getMacAppIcons`, `prefetchAvatarClips`, `readCanvasPageAccess` and `setCustomerViewMode` return what the official main process returns without a cloud service; cloud actions such as adding to X or team automations stay unimplemented. The 1.4.0 interface moves shared parts into `index.eager-platform` and the realtime call engine into `index.eager-common`, and the recipes are re-anchored accordingly. 1.6.0 keeps the edges and the coordinator protocol: the `main` edge only adds `redeployCloudAgentPublishApp` for redeploying a cloud-published app (not implemented, as this client offers no published apps), and the `spotlight` edge gains two methods; the interface issues no new reads of its own, so the local answers are the same as for 1.4.0. 1.7.0 still keeps the coordinator protocol. Of the reads it adds to the `main` edge, `getTeamNetworkAccess` returns the official `{kind:"admitted"}` for an account without a team IP allowlist and `getOktaBotCreateAvailability` returns `{kind:"unavailable"}` for an account without a team; the new cloud actions (cloud agent live previews, moving team vault credentials, creating Okta Bots) stay unimplemented. `openBotDictationSettings` moves from the `main` edge to a new `bot-dictation-settings` edge (for a separate official dictation settings window this client never opens). The official main process now serves a bundled noVNC page, but only for `sand-screen:` addresses; the http(s) remote desktop addresses the Host provides still open directly in the interface.
- **Recipes**: the 1.7.0 recipes for Windows x64, macOS ARM64, macOS Intel x64, Linux x64 and Linux ARM64 are generated by `windows/tools/desktop-recipes/build.mjs` (`--target windows|mac-arm64|mac-x64|linux-x64|linux-arm64`). Each change in `spec.mjs` is anchored on text that occurs once in the original file; this project's added code is in `extensions/`. `--check` regenerates the recipes from the official installer, compares their decompressed content (different zlib builds produce different gzip bytes), and checks each recipe file against the SHA-256 in the manifest. `1.6.0/` (generated from `spec.mjs` at commit `5a1d168`), `1.4.0/` (generated from `spec.mjs` at commit `f3d604b`), `1.3.0/` (generated from `spec.mjs` at commit `e31358d`), `1.2.3/` (generated from `spec.mjs` at commit `41c836b`), `1.1.0/` (generated from `spec.mjs` at commit `8c1fcd1`) and `0.71.2/` recipes remain pinned as Windows fallbacks, and 1.1.0 and 0.71.2 also back Android and the web client; `mac/patchers/desktop/native-helper.mjs` updates the Team ID for 1.7.0's universal `CUGrokBotService` binary. `mac/clients/desktop/*-settings-extension.js` is the source of the code the 0.71.2 recipe adds to the settings page.
- **Installer**: `windows/installer/` uses the Go standard library to join `stub.exe`, the portable ZIP and a 32-byte trailer into a per-user installer. It installs to `%LOCALAPPDATA%\Programs\Grok Bot Local` by default and supports `/S` and `/D=folder`. Rebuild the stub in `windows/installer/` with `go build -trimpath -ldflags="-H=windowsgui -s -w" -o ../dist/installer/grokbot-setup-stub.exe .`, and Tailcat with `python host/network/build-tailcat.py --target windows-amd64 --output windows/dist/network`.

<a id="desktop-protocol"></a>
**Shared protocol**:

- `gateway.mjs` answers a single v3 `ready` per port and closes the port on a version mismatch; request IDs are unique per port, and a cancellation affects only its own request.
- `connection.mjs` stores device credentials encrypted and retries only the original Host address or Tailcat tunnel; a new address needs new pairing. Requests do not follow redirects.
- `streams.mjs` reports online only after `/events` returns 200 with `text/event-stream`, and reconnects with `Last-Event-ID`. When a normal request gets 401, it checks `/connect/status` first and asks for new pairing only if that returns 401 too; older Hosts without that endpoint get the original pairing prompt.
- `client-persistence.mjs` keeps the old settings when a write fails; a damaged file is renamed to `local-client-persistence.json.damaged-<time>` and the app continues with empty data.

<a id="android-client"></a>
### Android client

The official Android app is a React Native app with Google Play tamper protection, so a modified copy does not run, and bypassing that protection is outside this project's scope. The Android client therefore runs the official **desktop** interface on the phone, with this project's shell in place of Electron.

**The shell** (`android/shell/`, Kotlin, no third-party libraries; prebuilt as `android/dist/grokbot-android-shell.apk`) is a full-screen WebView plus:

- **A local gateway** (`LocalGateway.kt`), listening only on `127.0.0.1`. The interface port serves the interface files and the `/__native/*` native API, and forwards `/api`, `/events`, `/local`, `/connect` and `/notifications` to the Host with the device token added; the computer-view port forwards only noVNC. Both ports check a cookie generated at each start, and the interface port also checks Host, Origin and Sec-Fetch-Site. The device token stays in the native layer.
- **Credentials** (`Storage.kt`): the device token is encrypted with an AES-GCM key in the Android Keystore.
- **Notifications** (`Notifications.kt`): a foreground service follows the Host's `/notifications/events` and skips the Bot you are viewing; tapping a notification opens that Bot through `grokbot-local://agent/<id>`; it resumes after reboots and updates.
- **System features**: file picking and saving, microphone permission, the back button, dark mode, system bars and safe areas.

**The bridge** (`android/client/`) replaces Electron's main process and preload inside the WebView:

- `bridge.js` emulates `ipcRenderer`, `contextBridge` and `process` and runs the official `preload.cjs` unchanged; `services.js` and `gateway.js` port the desktop main process's local methods (attachments, files, profile, voice, settings, connected apps).
- `webview.js` uses an iframe in place of `<webview>`. The gateway injects `vnc-bridge.js` and the official `preload-vnc.cjs` into the noVNC page; the iframe follows the interface's `pointer-events`, so touch control works only after "Take control". Computer-view tickets expire after 10 minutes, so each load first re-reads `getForeverBoxStatus` for a fresh ticket.
- `layout.js` and `android.css` follow the official phone layout. Below 600 px wide, the Bot list and the chat are two full-screen pages, and the back button returns from the chat to the list; chat details, settings, the marketplace and search are full screen, and other dialogs open from the bottom. From 600 px up the desktop layout is kept, with chat details as a full-screen layer below 792 px. Selectors match both 1.1.0 (`data-component`, `sand-` classes) and 0.71.2 (`.ui-dialog` and similar).
- `anchor-fallback.js`: before Chromium 125, WebView has no CSS anchor positioning and the computer view collapses to 0; the fallback converts anchors to pixels after layout.
- `compat.js` (ES5): adds functions the official interface calls but older WebViews lack (such as `URL.canParse`, `toSorted`, `Object.hasOwn`, `showPopover`, `moveBefore`), only where missing. When the page cannot start at all (below Chromium 89), it shows the WebView version and what to update instead of a blank screen.
- `html-preview.js` (shared with the web client): intercepts `<iframe src="sand-html-preview://attachment/...">` created by the official renderer, reads attachment bytes via `readAttachmentBytes` (supporting both staged attachments before sending and Host attachments), sanitizes active and external elements with `DOMParser` (stripping scripts, `meta refresh`, external links and network subresources while preserving static HTML, CSS, SVG, `data:` media and `#` fragment links), and renders the result into `iframe.srcdoc` with `sandbox=""`, `referrerpolicy="no-referrer"` and a strict CSP (`default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:`). Requires no Host route changes and no Android shell APK rebuild.

**The build tool** (`android/patchers/patch.mjs`) downloads and verifies the official Windows installer and runs that version's Windows recipe. It checks the SHA-256 of the interface entry and preloads and applies that version's interface changes from `renderer-patches.mjs`: a looser width check for chat details, no "Teach a task" or "Get the mobile app" entries, anchor compatibility, and last-activity times in the list. It then puts everything in the shell APK's `assets/web/`, aligns it by the zipalign rules and signs it with scheme v2 (`apk.mjs`). The signing key is created on first use at `~/.grokbot-local/android-signing.json`. In `supported.json`, the top level is the recommended version and `fallback` lists the others.

**Pairing**: Android sends `platform: desktop` and `clientKind: android`; newer Hosts store it as an Android device without desktop execution rights. No Tailcat, no commands on the phone, no "Teach a task".

<a id="web-client"></a>
### Web client

The web client runs the same interface and bridge as Android in a browser. What the Android shell does (serving the interface, keeping the device token, injecting the computer-view bridge) is done by the Host, and browser features replace the shell's native API. See [`web/README.en.md`](../web/README.en.md) for usage.

**The bundle** (`web/patchers/patch.mjs`) builds the interface the same way as Android. Before the official scripts in the interface entry it inserts `boot-data.js`, `compat.js`, `bridge.js`, `web-shell.js`, styles and a web app manifest, and adds `'self'` to the CSP `frame-src` and `wss:` to `connect-src`. The first entry of the output ZIP, `web-bundle.json` (`grokbot-web-bundle/v1`), lists the size and SHA-256 of every other file. The bundle contains the official interface: it goes only to the user's own Host, never into the repository or a release. `--upload` uses `upload.mjs` to sign in to the admin API, upload, enable and sign out.

**Host side** (`host/server/web-client.mjs`, `web-routes.mjs`):

- **Its own port and address**: the bundle runs the official interface's code, so the web client is not served on the admin page's address. The Host opens a second listener (8001 in the container, mapped to 18081 by Compose; `GROKBOT_WEB_PUBLIC_PORT` changes it and `GROKBOT_WEB_PUBLIC_URL` sets its public address, and the Host refuses to start when both addresses are the same). It serves only the sign-in page, the bundle, `/web/api/*` and the device API the web client uses, with no admin, federation, internal or connector callback routes; the main listener no longer serves the web client and redirects old `/web` links. Even in a browser signed in to the admin page, code from the bundle (or an XSS in the interface) cannot use the administrator's session. Cookies do not depend on the port, so each listener ignores the other's credentials: the web listener accepts only the web client cookie, the main listener's device API only bearer tokens, and computer-view tickets work only on the listener of their device. From 1.5.0 to 1.14.0 the web client shared the admin page's address; 1.15.0 fixes this security issue.

- **Install**: checks paths, sizes and digests against the manifest, limits file count and size, unpacks next to the current bundle and swaps it in whole; any failure leaves the old bundle untouched.
- **Sign-in**: `/web/login` is the Host's own page (`public/web-login.*`). `/web/api/pair` creates a `platform: web` device from a pairing code and puts its token in the `grokbot_web` cookie (HttpOnly, SameSite=Strict, Secure over https). "Open in this browser" on the admin page issues a one-time ticket, valid for two minutes, in the URL fragment; the sign-in page exchanges it for the cookie, and no cookie is set on the admin address. Interface files are served only to signed-in browsers; interface HTML carries `frame-ancestors`, `object-src 'none'` and `base-uri 'self'`.
- **Device API**: requests with the cookie must also carry `x-grokbot-web: 1` and an Origin matching the web client's address. Other sites need a CORS preflight to send that header, which the Host never allows: a second line of defense besides SameSite. `web` devices have no desktop execution rights; revoking one also revokes its computer-view tickets, push registrations and open connections.
- **Computer view**: the iframe loads `/vnc/desktop/` and `/vnc/fork/` from the web client's listener directly, and the Host inserts the bridge scripts from the bundle into the noVNC page.

**Browser layer** (`web/client/`):

- `boot-data.js` prepares the language, theme, settings and `?agent=` deep link (removed from the address bar once read). iPhone and iPad disable zoom so tapping a field does not zoom the page; Android uses `interactive-widget=resizes-content`.
- `native.js` implements the shell's native API in the browser: settings in localStorage, downloads through Blob links, external links in new tabs, and a 401 returns to the sign-in page. It connects only to the Host that served the page.
- `web-shell.js` gives the browser's back button and back gesture to the bridge first, one level at a time; uses `visualViewport` so the keyboard does not cover the input; and while the page is open, subscribes to notification events and shows browser notifications for Bots you are not viewing, deduplicated by ID.
- `web.css`: no page scrolling, and safe areas when opened from the home screen.

Changes to code shared with Android: when Safari lacks `device-pixel-content-box`, `compat.js` falls back to `content-box` so chats do not go blank; `bridge.js` focuses a deep-linked or notified Bot only after the interface lists it. A LAN http address is not a secure context, so the microphone, voice input and notifications work only over https or on `localhost`.

### iOS client

The official iOS client is a React Native app. An injected dynamic library (Objective-C, source in `ios/clients/ios/`, built with `build.py`) redirects requests meant for official servers to your Host, and a few fixed changes are made to the Hermes bytecode. The widget, share and notification extensions are kept with their own bundle IDs; `extensions.py` and `patch-app.py` also isolate `GrokAppProtection` groups in both the main app and extension `Info.plist` files. The patch outputs an unsigned IPA; you sign the app and all three extensions yourself (see [`ios/README.en.md`](../ios/README.en.md)).

- **Bytecode patch tooling (HBC 98)**: `ios/tools/build_ios_128_recipe.py` and `ios/tools/hbc98/` deterministically rebuild the three 1.28.0 (29649) recipes solely from user-supplied stock 1.28.0 / 1.27.0 HBC bundles and the archived 1.27.0 recipe (semantically porting all edited and added functions — updating `stampSender` env slot `62`, dynamic `Promise.resolve(true)` telemetry stubs, SkillDetail env slots `12`/`18` and React module `__r(50)`, keeping 1.28.0 `ChatAvatar` on the stock `static` default so the per-frame `GrokBotFace` SVG does not cause home-list scroll jank, mounting the "Realtime voice (Experimental)" toggle into `SettingsSheet`'s stock `TryOnSelfieGroup` slot (which relies on official cloud try-on features and is hidden/unavailable when connected to a local Host; to be confirmed on device alongside the voice checks) synced with Host `GET /local/voice/status` (conservatively falling back to `false` on Host errors as well as `enabled:false`), hiding `useNativePluginEntries`, retaining the 24 local bypasses, and pinning `cloud_canvas_skill` and `grok_bot_canvas_skill` to `true` in `buildPinnedGate` (`fn#27266`)), round-tripping all three recipes and auditing simulated URL/token injection. `ios/tools/build_ios_127_recipe.py` rebuilds 1.27.0 from stock 1.27.0 HBC and the 1.26.0 fallback; `ios/tools/build_ios_126_recipe.py` requires uncommitted intermediate analysis files (`bodies_full.json`, `bodies_plan.json`, etc., excluded from Git because they contain stock bytecode snippets) and is retained for reference. `ios/recipes/ios/1.27.0/`, `ios/recipes/ios/1.26.0/` and `ios/recipes/ios/1.16.0/` preserve the pinned 1.27.0 (29519), 1.26.0 (29388) and 1.16.0 (23152) fallbacks; the repository stores only deterministic patches, never a stock or modified HBC.
- **Host compat and injected library**: `ios/clients/ios/GBConnectors.m` swizzles `NSURLSession` factory methods to prepend local `NSURLProtocol` classes on a copy of each configuration (preserving any custom `NSURLSessionConfiguration` provider installed by the app while leaving background session configurations untouched), intercepts Auto-review team-preference RPCs locally with `{}`, and forwards Connected Apps, 8 Canvas/Pages RPCs and 2 MCP tool-permission RPCs to `/local/mobile-rpc/`; on Hosts without full self-hosted Pages, the standalone module `host/server/mobile-rpc-compat.mjs` responds with empty `ListUserCanvases`, Connect-formatted `not_found`/`unimplemented` errors, `{ servers: [] }` for `GetGrokBotMcpToolPermissions`, and 501 `unimplemented` for `SetGrokBotMcpToolPermissions`. `GBVoice.m` also intercepts `GET https://local.voice/local/voice/status` to sync Host live-voice readiness (conservatively defaulting to `false` on Host errors as well as `enabled:false`), and `GBPerf.m` adds an opt-in scroll frame/layout profiler that only activates for `grokbot-local://perf/start` when `GBDiagnosticsEnabled()` is true (external URLs cannot pre-select `hooks=off`, and Fabric probes are restored when recording finishes for zero idle overhead). `GBBootstrap.m` scopes Settings Sign-out interception using Settings-specific markers (`dev-gateway@localhost`, local profile/usage overlay tags, etc.) to clear all Keychain access groups, `NSUserDefaults`, and `Caches/GrokBotPaired`, and exposes a native Connect to Host entry on the unpaired login screen.

<a id="voice"></a>
### Voice, push and access from outside

- **Live calls**: the official call interface is kept, and each exchange becomes three steps: recognition turns speech into text, the current Bot answers with its own model, and speech synthesis reads it out. On a call turn the Bot answers in plain text instead of posting to the chat; once voice is enabled on the admin page, the Host says so at the end of the Bot's base prompt (customized base prompts included). If a model still posts its answer to the chat and leaves no plain text, the Host reads out the text that turn posted (not while the Bot is busy with other work).
- **Push**: the Host can send to APNs directly (with an Apple developer account that has push rights and a .p8 key); otherwise it uses Bark.
- **Access from outside**: LAN, VPN, an HTTPS reverse proxy or the built-in Tailcat. Tailcat is based on Tailscale's open-source networking component and is built into the clients, the Host and the execution computer; copy a link or scan a code to connect, without a Tailscale account.

<a id="app-development"></a>
### Skills, apps, sharing and collaboration

The official skill catalog, app marketplace, Bot publishing and multi-Agent collaboration depend on official platforms. Each has a counterpart on the Host that keeps the official interface, with data from your Host. Code apps and webhooks plug into the official tools and automations.

Bots and skills are published to your own Host, or exported and imported as ZIP files on the admin page's Sharing view to move them between Hosts. The desktop clients register only `grokbot-local://` links and leave the official `grokbot://` scheme alone (including the website's template links, `grokbot://app/v1/bot-template`), so they do not clash with an official client on the same computer.

An app is one `grokbot-app` JSON file that declares code, a remote MCP server or skills; import and authorize it on the admin page. Code apps run on the execution computer with that user's file and network access. The full format and OAuth examples are in `host/server/application-guide.md`, the same guide Bots read when they write apps.

Remote MCP probing and OAuth Dynamic Client Registration (DCR) live in `host/server/connectors-net.mjs`, `host/server/connectors-discovery.mjs` and `ConnectorOAuth`. `POST /admin/api/apps/probe` fills form fields without saving state: admin-entered MCP URLs keep their existing HTTP/HTTPS behavior, while metadata-derived URLs (`resource_metadata`, `authorization_servers` and OAuth endpoints) run RFC 9728 / RFC 8414 discovery via `@modelcontextprotocol/sdk` 1.32.1, validate RFC 9728 §3.3 `resource`, RFC 8414 §3.3 `issuer` and PKCE `S256` support, and enforce connection-time DNS rebinding checks with redirects disabled and response size and timeout caps (`public-only` HTTPS is enforced for public MCP metadata and OAuth endpoints, relaxing to LAN only when an admin-entered MCP resolves exclusively to LAN/loopback; `grokbot-app` / `submit_application` OAuth apps always enforce `public-only` HTTPS). `ConnectorOAuth` runs RFC 7591 DCR on demand in `begin()`, stores sealed registrations separately in `catalog.json` keyed by authorization server and `redirectUri` with `{ configuration: false }` so `updatedAt` stays intact and exported packages remain credential-free, routes token exchange and refresh through the guarded fetch layer with `client_secret_basic`, `client_secret_post` and `none`, and preserves exact RFC 9207 `issuer` strings (recorded during discovery only when `authorization_response_iss_parameter_supported` is `true`).

## Directory layout and key files

| Path | Contents |
| --- | --- |
| `host/deploy.py` | Deployment entry point: checks, setup, start, update, backup and recovery. Not the same as `host/deploy/` inside the container |
| `host/release/` | `build-docker.py` downloads and verifies the originals and builds `grokbot-host:local`; `patch-host.py` and `bytepatch.py` apply the Host patch; `compose*.yaml`; `backup.py`; `platforms.py` detects architectures |
| `host/recipes/host/` | Input manifest (`manifest.json`) for the official Host, desktop and patches |
| `host/server/` | Admin service: authentication, pairing, push, settings, web client hosting, admin web page (`public/`) |
| `host/runtime/` | Runtime injected into the official Host: model adapters, web and image tools, automatic review, reliability layer (`reliability/`) |
| `host/deploy/` | Process management inside the container and the standalone execution node |
| `host/tools/host-admin.mjs` | Command-line administration |
| `host/network/`, `host/bin/` | Tailcat source and build script; prebuilt Linux binaries |
| `host/bench/` | Whole-machine capacity measurement (see `host/README.en.md`) |
| `mac/clients/desktop/` | Desktop main process shared by Mac, Windows and Linux; Android also copies `i18n.mjs`, `external-url.mjs` and `connectors.mjs` |
| `mac/patchers/desktop/` | Mac patcher, recipe applier and original downloader (also used by Windows and Linux); `x64/` holds the Intel pins and recipes |
| `linux/patchers/desktop/` | Linux patcher: `patch.mjs`, `deb.mjs` (pure-Node `.deb` parser and verifier), `launcher.mjs` (portable wrapper and per-user install scripts), `tar.mjs`, `recipes/`; `arm64/` holds the ARM64 pins and recipes |
| `windows/patchers/desktop/` | Windows patcher: `patch.mjs`, `original.mjs` (unpacks the official installer; also used by Android and the web client), `inputs.mjs` (inputs per version), `pe.mjs`, `recipes/`; `1.1.0/` and `0.71.2/` are the fallbacks |
| `windows/tools/` | The 1.7.0 desktop recipe generator `desktop-recipes/` (Windows / macOS ARM64 / macOS Intel / Linux x64 / Linux ARM64) and preload inspection |
| `windows/installer/`, `windows/dist/` | Installer source; prebuilt Tailcat and installer stub |
| `android/shell/`, `android/dist/` | Android shell source (rebuilt with `release-shell.mjs`) and the prebuilt shell |
| `android/client/` | Bridge, layout and compatibility code in the WebView, shared with the web client |
| `android/patchers/` | APK build: `patch.mjs`, `apk.mjs`, `renderer-patches.mjs`, `supported.json` |
| `web/client/`, `web/patchers/` | Web client browser layer; bundle build and upload |
| `ios/` | `release/patch-ios.py` patch entry point; `clients/ios/` injected library source |
| `ci/` | Input checks, the homepage version table, official channel snapshots, release packaging and workflow templates |
| `*/recipes/`, `*/THIRD_PARTY/` | Patch data; third-party licenses |

## Linux deployment notes

- Both architectures use the same Host patch. An amd64 Host keeps the official image base; ARM64 uses Node 22, pinned ARM native modules (`host/release/arm-runtime/`) and Tailcat built for the architecture. The official desktop is always `linux/amd64`.
- On a single ARM machine a small amd64 probe container runs first, and the large desktop is not downloaded if it fails; with a separate desktop, the ARM Host does not download it at all. The official images are accepted only by pinned digests.
- Code checked out on Windows loses executable bits, so the Dockerfiles run `chmod 755` after copying Tailcat.
- Ports published by Docker bypass ufw. To restrict access, change `GROKBOT_LISTEN_ADDRESS` or restrict at the network edge.
- Backups pause containers, so health checks may fail briefly.

<a id="capacity-evidence"></a>
**Capacity basis**: the homepage minimum (2 cores / 4 GB) and recommendation (4 cores / 8 GB) come from functional tests on fresh 2C4G and 4C8G virtual machines (pairing, attachments, two-turn real chats, cancellation, reading back after a restart) and about a week of real use on the author's production instance (memory peaks of 0.9 GB for the Host and 1.7 GB for the execution desktop, about 13 GB of images). Two timed runs on 2C2G failed. This shows enough for one person or a household; sustained load from several clients is untested. To measure more, compare runs with `host/bench/` on dedicated non-production virtual machines, as described in [`host/README.en.md`](../host/README.en.md#capacity-benchmark).

<a id="testing"></a>
## Tests and maintenance

You need Node.js 22.12+ and Python 3.10+. All six suites must pass before a commit; run each command separately:

```sh
node ci/check-inputs.mjs                 # pinned versions, patch manifests and prebuilt shell digests
node ci/homepage-versions.mjs            # the homepage version table matches the manifests
node --test "host/tests/*.test.mjs"      # server
node --test "windows/tests/*.test.mjs"   # Windows client
node --test "mac/tests/*.test.mjs"       # Mac / shared client
node --test "linux/tests/*.test.mjs"     # Linux client
node --test "android/tests/*.test.mjs"   # Android client
node --test "web/tests/*.test.mjs"       # web client
```

- The Host's web client route test needs `npm ci --prefix host/server --omit=dev --ignore-scripts` first; otherwise it is skipped.
- When running the Host tests in Git Bash, `/usr/bin/tar` on the PATH makes two deployment tests fail; put `C:\Windows\System32` first so the Windows `tar.exe` is used.
- **Reliability layer startup check**: the generated `seed/release-reliability/manifest.json` (`grokbot-release-seed/v2`) records the SHA-256 of the generated files and also of the runtime modules they import (currently `host/runtime/codex-prompt.mjs` and `handoff-store.mjs`, `tool-journal.mjs` and `tool-order.mjs` in `host/runtime/reliability/`, plus their relative imports). At startup `reliability/prepare.mjs` checks each of them and the cache in `/data/runtime/reliable-core/<digest>/`, and refuses to start if anything was changed. If you change one of these modules or add an import to it, `host/tests/reliability-prepare.test.mjs` fails and the manifest recipe has to be regenerated: generate the Host files from the official Host archive into a new directory with `host/release/patch-host.py`; call `writeSeedManifest(<output>/seed/release-reliability, host/runtime, status)` from `seed-manifest.mjs`, passing the `status` of the existing `manifest.json`; then run `python host/release/bytepatch.py create --source <output>/original/host-main.cjs --target <output>/seed/release-reliability/manifest.json --output <new file>` and replace `host/recipes/host/release-reliability__manifest.json.gbp.gz` with it.
- **Prebuilt Tailcat**: `host/bin/grokbot-tailcat`, `host/bin/linux-arm64/grokbot-tailcat`, `mac/dist/network/grokbot-tailcat`, `mac/dist/network/x64/grokbot-tailcat` and `windows/dist/network/grokbot-tailcat.exe` are all built from `host/network/tailcat` with `host/network/build-tailcat.py --target linux-amd64|linux-arm64|darwin-arm64|darwin-amd64|windows-amd64 --output <directory>` (the Go version pinned in `go.mod` through `GOTOOLCHAIN`, `CGO_ENABLED=0`). Commit the source change first and build from a clean tree with the output outside the repository, so `go version -m` shows `vcs.modified=false`; then copy the files in and restore the executable bits. Keep `host/network/tailcat` and `ios/network/tailcat` identical.
- Tests that need official originals are skipped by default. Put the originals in the git-ignored `inputs/` and set `PROKBOT_ANDROID_TEST_SOURCE`, `PROKBOT_WEB_TEST_SOURCE` (the 1.1.0 installer), `PROKBOT_WEB_TEST_FALLBACK_SOURCE` (the 0.71.2 installer) and `PROKBOT_TEST_HOST_ARCHIVE` (the Host original; defaults to `inputs/host/sand-host-bundle-d0a4baa.tgz`).
- Web client browser test: `python web/tests/browser-flows.py <bundle>` (it also checks the admin page's sign-in ticket, the old `/web` redirect and that interface code cannot read or write the admin API), which needs Playwright (`pip install playwright`, `playwright install chromium firefox webkit`) and covers sign-in, chat, images, notifications, back and sign-out at 8 device sizes. After changing `android/client/` or `web/`, run it once with a 1.1.0 bundle and once with a 0.71.2 bundle.
- iOS tests:
  - `python3 -B -m unittest discover -s ios/tools/hbc98/tests` (run from repository root for HBC 98 parser and recipe builder tests);
  - `python3 ios/tests/ios-release.test.py`, `ios-signing.test.py`, `ios-pairing-credentials.test.py`, `ios-app-intents-source.test.py`, `ios-pages-rpc.test.py` (offline, cross-platform);
  - `python3 ios/tests/ios-network.test.py` and `python3 ios/tests/ios-auto-review-preferences.test.py` (on a Mac with Xcode command line tools).
- Android shell pairing-origin check: `python android/tests/native_pairing_origin.py`, after building the shell.

Beyond the automated tests, after a change: send real requests in each format with `host-admin.mjs model-set --test-only`, hold a multi-turn chat with tool calls in a client, and have the Bot look up a news item, draw a 16:9 picture and then edit it. Host runtime changes take effect only after the image is rebuilt; verify them only on isolated non-production instances.

<a id="desktop-compatibility"></a><a id="desktop-validation"></a>
### Supporting a new official version

Versions are set by the manifests the build tools read: desktop `*/patchers/desktop/supported.json` and `recipes/manifest.json`, Android and web client `android/patchers/supported.json`, iOS `ios/recipes/ios/manifest.json` (plus versioned fallbacks in `ios/recipes/ios/<version>/manifest.json` and per-release extension hashes/counts `EXTENSIONS_BY_RELEASE` and `WIDGETS_SCHEME_COUNTS_BY_RELEASE` in `ios/patchers/ios/extensions.py`), Host `host/recipes/host/manifest.json`. Never loosen hash checks.

```sh
node ci/official-channels.mjs --online --phase planning     # current versions on the official channels
node ci/desktop-source-audit.mjs <windows|mac|linux> <app.asar> <version> <asar-sha256>
node windows/tools/desktop-recipes/build.mjs --target <windows|mac-arm64|mac-x64|linux-x64|linux-arm64> --source <installer-app-or-deb> --check
node --expose-internals windows/tools/inspect-desktop-preload.mjs <preload.cjs> <preload-sha256>
```

1. Desktop (Windows, Mac and Linux): move the current Windows version's inputs and recipe to `windows/patchers/desktop/<version>/` as a fallback (and add its three files to the required files in `ci/release-packages.py`); Mac and Linux pin one version per architecture, and older versions come from the previous release package; update each platform's `supported.json`, adjust the anchors in `spec.mjs` for the new originals, and run `build.mjs --target windows`, `--target mac-arm64`, `--target mac-x64`, `--target linux-x64` and `--target linux-arm64` (also checking `native-helper.mjs` offsets on Mac). For Android and the web client, verify the WebView bridge and `renderer-patches.mjs`, then update `android/patchers/supported.json` (moving the old version into `fallback`).
2. Check preload interface changes, the Bot catalog and library, tables, dialogs and input methods, and confirm that wrong inputs are rejected.
3. On a real client, verify pairing, revocation, the Bot list and history, a two-turn chat, cancellation, uploading and reading back an attachment, reconnecting without duplicates, and history after a restart.
4. Official channel observations are kept in `ci/official-snapshot.json`. After updating it, run `node ci/homepage-versions.mjs --write` to refresh the version table on both homepages; this does not change the versions the patches accept.

The release process (packaging, checksums, `--verify-only` for each package, creating the release) is in `AGENTS.md` at the repository root.

## Where to start for further development

| Need | Where |
| --- | --- |
| Deployment, updates, backups | `host/deploy.py` → `host/release/`; startup inside the container in `host/deploy/supervisor.mjs`. Test fresh installs and updates over old volumes separately |
| A new model API format | Add an adapter in `host/runtime/` shaped like `openai-chat.mjs`, then register it in `model-session.mjs`, `CLASSIFIERS` in `host-auto-review.mjs`, `host/server/models.mjs` and the admin page's `public/model.js` |
| Reasoning effort levels | `host/runtime/model-policy.mjs`; Claude model traits in `anthropic-messages.mjs` |
| The admin page | `host/server/public/`; English strings in `locales-en.js` |
| Desktop clients | `mac/clients/desktop/`, shared by Mac, Windows and Linux; Android copies a few modules too |
| The Android client | Bridge in `android/client/`; shell in `android/shell/`. After changing the shell, run `node android/shell/release-shell.mjs` to update the prebuilt shell and its digest (needs JDK 17+ and the Android SDK) |
| The web client | Browser layer in `web/client/`, Host side in `host/server/web-client.mjs`; the bridge is shared with Android |
| Apps (plugins) | See first whether it can be an app or a skill: [app development](#app-development) |

## Known limitations

- Only the pinned versions in the manifests are supported; a new official release needs a new patch. There are no automatic updates.
- Windows: Bots cannot control the mouse and keyboard yet; no code signing; x64 only; Tailcat and live voice have not been tested against a real Host; 1.3.0, 1.4.0, 1.6.0 and 1.7.0 have passed only the offline recipe replay and build checks and have not been run on Windows yet.
- Linux: no local mouse/keyboard GUI control; on Ubuntu 24.04+ with AppArmor userns restrictions, run `sudo …/setup-apparmor.sh` once to keep Chromium sandboxing; 1.7.0 x64 was run with a virtual display against a test Host (the real Host server in front of a Bot core that answers with demo data) for pairing, sending a message, every settings page, connected apps, Bot settings and uploading to the library, but not yet against a real Bot runtime; 1.6.0, 1.4.0 and 1.3.0 x64 were tested on Ubuntu 24.04 in a container with a virtual display (Xvfb) for building, pairing, chat, attachment upload and preview, downloading several attachments at once, recovery after Host and client restarts, the settings page, the library, connectors and skill share links, and local commands with approval, and a packet capture confirmed that its traffic goes only to the Host (1.6.0 was also tested for voice calls and dictation against a test voice service with a virtual microphone); the previous 1.2.3 was tested on Ubuntu 22.04 x64 under WSL2 (WSLg) for the install and uninstall scripts. Native GNOME / KDE, Wayland, Tailcat, the tray, voice, ARM64 and the AppArmor script on Ubuntu 24.04 are untested. On first launch Electron downloads an English spell-check dictionary (about 450 KB) from Google, the only connection that does not go to the Host. Local commands and Codex need a 1.10.0 or later Host; older Hosts reject the `linux` platform.
- Android: no Tailcat. The layout follows the official phone app, but the pages are the desktop ones (settings use tabs such as General / Computer / Updates, and the Bot's computer opens from chat details). HTML attachment previews render static content only (inline scripts do not run because `srcdoc` inherits the main interface's CSP and runs with `sandbox=""`; interactive pages can still be viewed in Source, downloaded and opened in a browser, or previewed interactively on the Mac, Windows or Linux desktop clients). Background notifications rely on a foreground service, which some vendor systems must allow to run in the background. Voice has been verified only up to the request reaching the Host. Tested on emulators only.
- Web client: works with the Bot's computer on the Host only; no Tailcat; HTML attachment previews render static content only (inline scripts do not run due to sandbox and CSP isolation; interactive pages can still be viewed in Source, downloaded and opened in a browser, or previewed interactively on a desktop client); over http the microphone, voice input and notifications are unavailable, and there are no notifications once the page is closed; not tested in browsers on real devices.
- The official desktop is amd64 only. A full deployment and its performance with both the Host and an emulated desktop on a single ARM machine are unverified.
- Mac: 1.7.0 has passed only the offline checks (the patch tool's version, ASAR, Framework, preload and recipe checks simulated on Linux, and the Team ID offsets of the computer helper checked); signing and running it have not been verified on a Mac. Both the Apple Silicon (ARM64) and Intel (x64) builds of the previous 1.3.0 were live-tested by contributors on matching Mac hardware for building, pairing, chat, Connected Apps, and automation details (full local GUI control and Tailcat combinations remain only partially exercised); use the v1.19.1 Mac release package if you need it.
- iOS requires your own decrypted IPA and signing certificate. The contributor tested the final 1.28.0 (29649) build on a 120 Hz iPhone for pairing, chat, attachments, home-list scrolling and the Realtime Voice (Experimental) toggle (including the replaced `TryOnSelfieGroup` slot), and previously tested 1.27.0 (29519) on an iPad Pro for upgrading, pairing, messages with image attachments, Auto-review settings and the notification stream. The 1.27.0, 1.26.0 and 1.16.0 fallbacks with the new injection library were not re-tested item by item on a device.

# Development notes

## Revisions used

Initial work used dsh tag
[`dsh-v0.2.2-rc.5`](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.2-rc.5),
commit `9c2670d3bce5275e0d1610272958121af87787bb`. The adapter now builds and tests
against the `0.4.0-rc.2` npm SDK packages and Cordis `4.3.0`.

`engines.dsh` declares the supported host range, which dsh checks when it installs
the plugin. `DSH_PROFILE_TEST_VERSION=<release> npm run test:profile` runs the fourteen
installed CLI scenarios on another dsh release. CI runs them on the pinned release
and on `0.2.2-rc.5`, the oldest supported one.

Two host changes since `0.2.2-rc.5` needed adapter changes:

- dsh 0.3 rejects two assembled prompt sections with one name and sends only changed
  sections. An omitted section stays in effect. The adapter therefore always supplies
  one `osi-memory` section, which is empty when there is nothing to deliver.
- Every dsh build renames and rebuilds the launcher files. See `src/lifetime.ts` below.

The memory engine pin is the published npm package `opencode-self-improvement@0.59.38`;
the pin line began at `0.42.0`, which includes the experimental public API and the
Node-only consumer fix for
[upstream #623](https://github.com/abogartz/opencode-self-improvement/issues/623).
`assertAdapterApiVersion('0.1.0')` runs before registration or store setup.
Any change to the engine or host pin requires rerunning native and package tests.

The adapter no longer installs `@types/bun` or includes Bun globals in its
TypeScript configuration. Removing that workaround against the previous pin
reproduced all three public-entry type errors; the new engine reads commands
with Node's filesystem API and probes the optional Bun runtime without requiring
its declarations. The engine's installed-package suite runs the unchanged
host/status consumer under both Bun and plain Node, with a Node-only typecheck
before any native adapter SDK or Bun declarations are installed.

Original validation against `0.42.0` on Node 24.15.0: `npm run check` passed both
typechecks and all nine native/package tests; `npm run test:profile` passed
all twelve installed CLI scenarios across native and PTC execution.
See the [registry validation record](docs/validation-2026-12-02.md) for the
fresh-install evidence and the distinction from an existing-profile upgrade.

## Implemented boundary

`src/index.ts` maps native dsh services/events to the public `MemoryHost` ports.
The engine handles memory decisions; this adapter supplies identity and delivery.

| Engine port | Native dsh surface | Current limit |
| --- | --- | --- |
| Tool registration | `ctx.tools.register` | JSON schemas cloned to lossless plain JSON |
| Tool execution | native executor's `ToolExecution` | Session required; pre-aborted calls rejected |
| Identity | `agent.id`, `agent.session.header.cwd`, `ctx.sessions.list()` | No fallback to adapter/process directory for an unknown session |
| Prompt observation | `agent/inbox/claimed`, joined before context delivery | Only actual user-source text outside subagent sessions; `agent/pre-step` is too late for that request's system assembly |
| Context | `system-prompt/assemble` | Appends a non-interpolated section; later assembly transforms may change delivery |
| Evidence | `tools/execute` wrapper | bash/pwsh require an uninterrupted result with a finite exit code. Persistent shells returning only text supply no gate evidence. Read/edit/write normalize `file_path`. Final-result transformations remain outside this hook. |
| Cleanup | Cordis effect disposer | Stops admission, unregisters, joins adapter work, then engine disposal; unrelated host tools cannot block unload |
| Capture | Committed successful `turn/end`, host-only session projection, `ctx.llm.prepareCall` | Background; excludes subagent sessions; requires verified standard CLI; cancelled on shutdown |
| Compaction | `llm/stream` with purpose `compaction`; committed `compaction/end` | Anchors only; requires a native compaction service at activation; non-LLM backends not covered |
| Usage | Unavailable | Not implemented |

The capability declaration deliberately promises only best-effort cooperative
shutdown and no forced-exit cleanup. Joining this plugin's work does not establish
that every dsh application profile will await it before exiting.

The first real-agent test exposed a semantic error in the original prototype:
the loop assembles its system prompt before emitting `agent/pre-step`. Updating
the engine's prompt query there meant the first request received the memory
instructions but not the matching fact. Inbox claims occur before assembly. The
adapter now queues their asynchronous prompt updates per session and awaits that
queue before asking the engine for context. This preserves synchronous notification
semantics without sending the request ahead of the update.

Two lifecycle facts constrain capture:

- The CLI's
  [`process-shutdown.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/apps/cli/src/process-shutdown.ts)
  enforces a **5,000 ms whole-application shutdown ceiling** and escalates a repeated
  interrupt immediately. This is an observed host limit, not an adapter timeout.
  The pinned memory engine defaults its capture request budget to 60,000 ms.
  We cannot advertise unlimited cleanup merely because Cordis awaits disposers.
- `agent/turn-stopping` is awaited but is not the final turn boundary. Another
  listener can steer a second step. The regression test sees two stopping events
  and one durable `turn/end`. Conversely, `session/event` is a synchronous
  notification and cannot by itself hold the host open for asynchronous capture.

`src/lifetime.ts` follows the installed npm CLI from its entry point to the
`profile-boot` file that holds the shutdown controller. It verifies the SHA-256
digest of the controller's code, which contains the five-second ceiling, and that
its only caller uses that default. File names and unrelated launcher code may differ:
the controller is byte-identical in every release checked from `0.1.7-rc.2` to
`0.4.1-alpha.1`. This reads the installed host contract independently of the
adapter's declared grant; it does not execute private CLI code or impose an
additional timeout. A changed controller, a changed caller, an SDK embedding or a
missing CLI fail verification. Only capture is disabled, with a fixed warning and
`auto_capture_disabled` evidence; manual features still load. A changed controller
requires a new source audit and tests.

`src/capture.ts` registers a host-only native log projection. Genuine user text
and completed assistant text occupy stable transcript slots; reasoning, attempts,
synthetic replacement messages and other source messages occupy blank slots.
Compaction appends blanks instead of replacing the capture history. A completed
turn queues an immutable projection snapshot with its original directory and model.
The bounded queue holds up to 64 waiting snapshots and reports overflow. It only
subscribes if the engine requests turn-end events.

The engine consumes one queued pass at a time. The adapter supplies an unbounded
**active-session invocation** allowance alongside the verified finite shutdown
grant. Host exit explicitly aborts inference with `host_shutdown`, discards queued
passes with attributed receipts and lets the core join post-answer writes. Request
timeouts stay in the core. Native model preparation binds model defaults and the
provider registration; native services own authentication. Generation sends only
the supplied capture prompt, excludes reasoning, requires a successful terminal
finish, and replaces provider errors with fixed text without a raw cause.

The engine import is cached per adapter module. Repeated activation uses the same
scoped TypeScript module graph rather than creating separate engine caches and
SQLite handles for one store.

`src/compaction.ts` implements the split compaction port. Its prepended native
LLM middleware awaits core anchor selection before delegating the original request.
It appends a new user instruction without mutating the replayed history, system
prefix, tools or routing. dsh owns summarization, recovery policy, cancellation,
shrink validation, checkpoint framing, replacement and persistence. Each attempt
gets anchors; a successful provider response alone does not complete the port.
Only a successful native `compaction/end` triggers core completion. As with prompt
observation, that synchronous notification queues tracked asynchronous work, which
the next context assembly joins. Disposal unregisters both listeners and joins
admitted core work. Anchor-only preparation explicitly suppresses compaction
extraction; regular turn-end capture retains its stable projection history.

The profile test exposed why middleware order matters: profile plugins can finish
activation in a different order, and a short-circuiting provider can terminate the
waterfall before a late listener. Prepending preparation puts anchors before the
downstream provider and observers. Minimal profiles without a compaction service
retain an explicit `unavailable` declaration and ordinary memory functionality.

The engine is an explicit peer and development dependency pinned to the same
registry release. The npm consumer test checks the resolved registry tarball and
integrity against the development lockfile. The pnpm-backed profile test installs
the engine explicitly and checks its installed version before running the CLI.
The profile test skips dependency scripts: the exercised engine/tsx paths work
with esbuild's installed platform binary, without approving a transitive build
hook or changing pnpm's default security policy. The adapter still independently
asserts the experimental API version at activation.

Reference documents from the pinned dsh tree:

- [Plugin packaging and peer resolution](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/docs/user/develop/basic/publish.md)
- [Extension points](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/docs/cookbook/extension-cookbook.md)
- [Native tool execution](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/docs/cookbook/adding-a-tool.md)

## Tests and their limits

`test/fixtures/native.ts` uses real Cordis, session storage, system-prompt assembly,
tool registration, native dispatch, and scoped event routing. It creates a minimal
agent-shaped object with a real session; it does not run the full agent driver or
make an inference request.

Assertions cover tool registration, lossless schemas, native dispatch, successful
gated writes, failed-read grounding rejection, ownerless-call rejection,
project/global visibility in another session, context injection, shell failure and
recovery evidence, and hook/tool removal on disposal. Background, promoted,
signal-only, and non-numeric shell results cannot produce a passing gate.
Timed-out, aborted, or stopped commands are ignored even if they exit zero. A native
tool can unload the adapter without waiting on its own execution. These scenarios
explicitly disable capture.

`test/package.test.ts` packs this adapter, installs the tarball and pinned engine
into a temporary directory, and repeats that scenario under plain Node. This
guards against checkout-only imports, missing package files, and reliance on a
global TypeScript loader. SDK peers resolve from the installed dependencies. The
installed package also runs the real-agent capture scenario described below.

`test/fixtures/agent-loop.ts` uses the real agent registry, agent loop, and LLM
service with a scripted provider. The model requests and tool calls follow dsh's
normal route. Assertions cover memory tools presented to the model, a gated write
made by the model, matching memory in the next session's first outgoing request,
foreign-project isolation, withdrawal of a deleted memory in a running session,
the non-final stopping notification, and disposal
finishing while an unrelated host read remains blocked. Adapter-owned work is
still joined. The original late prompt hook fails the outgoing-request assertion.

`test/agent-loop.test.ts` also runs a second independent public-API host in another
process: it reads the dsh-written project memory, confirms foreign-project denial,
and writes a global preference. A fresh real dsh loop then injects that preference.
This is a shared-store round trip across different host implementations and
processes; it is not a live OpenCode or Pi integration run.

`test/fixtures/capture.ts` uses the real loop, native model preparation and core
engine to exercise automatic persistence, next-session injection, project
isolation, configured model overrides, a steered final turn, and late facts after
turn 40 before and after compaction. It checks a provider exception containing an
opaque synthetic key against both output streams and persisted evidence. Controlled
providers exercise timeout, explicit shutdown, ignored cancellation and queued-work
receipts. Changing the shutdown limit or caller disables capture while keeping
tools and reporting the disabled reason. Unrelated changes leave capture enabled.
Disposal during startup releases the runtime, subagent turns never start
extraction, and a guided candidate must be grounded by the real read's `file_path`.

`test/projection.test.ts` drives native session log appends to verify stable slots
across two compactions, synthetic-text exclusion and the immutability of an admitted
transcript/model snapshot while later log events arrive. These tests do not replace
a full live-profile shutdown trial. CLI artifacts are fetched with `npm pack` and
extracted without installing its unrelated application dependencies; fixture
launch provenance is set explicitly inside the test driver.

`test/generation.test.ts` exercises native provider dispatch for successful public
text, missing terminal markers, truncated completions, opaque provider errors and
cancellation after the final stream chunk. Only a complete, uncancelled public
answer can be returned to the engine.

Test subprocesses isolate engine state and close the engine's process-lifetime
SQLite lock handles before removing temporary files on Windows. No user store,
credentials, or live model is involved. CI runs on Windows and Linux.

`npm run test:profile` runs `scripts/test-profile.mjs`. Unlike the smaller native
fixtures, it installs the full CLI and exercises `dsh plugin add`, pnpm peer
resolution, profile composition, the standard launcher, SDK protocol, native file
tools, PTC nested dispatch, and host exit. Every run uses a fresh profile/store;
only the CLI installation is cached. `test/fixtures/profile-provider.mjs` supplies
scripted responses at the native LLM waterfall and asserts outgoing requests.
No launch-provenance override is used. Native and PTC scenarios cover a real read,
automatic persistence, restart with first-request context, real `memory_recall`
dispatch, foreign-project isolation and cancellation of in-flight capture on exit.
The recall run uses the string `"false"` for `autoCapture` and checks that
the provider receives no extraction request while manual recall still works.
It also runs two `/compact` commands in both executor modes with the real native
backend. Tests assert a trailing scoped anchor, unchanged system prefix and tool
schemas, successful retry after a scripted summary failure, no completion receipt
for failure, one receipt per success, and a prior file detail still present in the
native checkpoint on the next summarization. A foreign project receives no anchor.
The README configuration row is applied as an actual profile patch with
`autoCapture: false`; native and PTC tools must report capture disabled and the
provider must see no extraction. There are fourteen installed-profile scenarios.
The profile test is separate from the native and package tests because of its larger
installation; both run in CI.

`test/compaction.test.ts` checks the translation boundary with real native event
dispatch: frozen prefix entries, routing and token-cap preservation, no anchors
for unknown sessions or ordinary requests, cancellation during preparation,
failed-transaction exclusion, pending completion/disposal tracking and listener
removal. Removing anchor delivery was tested as a mutation and fails this test.

The [2026-11-29 live evaluation](docs/validation-2026-11-29.md) additionally used
the user's self-hosted provider through dsh's real pi-ai transport. No credentials,
transcripts or actual memory contents were committed. Inference timings are
observations of that provider, not adapter performance thresholds.

## Work remaining before product readiness

1. Broaden complete-profile coverage beyond the SDK template to interactive
   profiles, resumed sessions and working-directory changes. Installed native
   and PTC paths now pass scripted CI scenarios and a live-provider trial.
2. Add native OpenCode/Pi shared-store checks. The independent public-API reference
   host round trip now passes, including restart and repository isolation.
3. Exercise interrupts, immediate-exit workflows and uncooperative plugins.
   Normal exit after live capture and exit during scripted in-flight capture
   now pass in the complete CLI profile. This does not certify arbitrary profile
   composition or forced-exit persistence.
4. Add support for further audited dsh releases or a public host lifetime API.
   Custom SDK launchers currently retain manual tools/context only.
5. Add tool-result delivery/observation and usage receipts where dsh supplies the
   necessary guarantees.
6. Validate in-place profile upgrades and mixed-engine-version store compatibility
   before claiming an upgrade path. Publication and ownership were settled in
   upstream #641; the engine remains an exact registry pin.

This repository establishes a place to do that work. It does not claim those
remaining behaviors are implemented or that the public API is stable.

## Maintainer review follow-up (2026-11-30)

The review of `317a08a` exposed a configured-directory fallback despite the
session lookup itself having no fallback. `Config.directory` and its forwarding
to engine setup have been removed. Native and installed-package tests retain
that legacy field in an untyped profile, establish read evidence for an ownerless
session, and prove its project write is refused and cannot appear in another
session's recall. Reintroducing the forwarding makes the new assertion fail.

`.nvmrc` selects the tested Node `24.24.0`; a dependency-free version check rejects
Node below `24.9.0` before build or tests load the SDK. A boundary test covers
Node 20, 22, 24.8, 24.9, the tested version and the next major version. This is a
version-check test, not a claim of SDK compatibility on an untested Node release.

Native `memory_status` now prefixes the engine report with this adapter's capture
availability and, when necessary, the unverified-launcher reason and corrective
action. The unverified-lifetime receipt is emitted before engine setup; a test
forces tool registration to fail and verifies that the receipt still exists.
Capture skip reasons use the engine's exported `CaptureSkipReason` type.

Compaction preparation is keyed by native session objects in a weak map. Abort,
provider error, early stream closure, a new compaction, turn end and session
disposal clear abandoned preparation. The regression test rejects a later stale
completion and permits a fresh retry; restoring the old session-id set fails it.

The capture fixture also pauses the real filesystem publication after a model
answer, starts disposal, verifies that disposal remains pending, then releases the
write and verifies persistence. The packed adapter repeats this test under plain
Node. Removing the awaited Cordis cleanup join fails the new assertion. This
proves the cooperative join, not a maximum write duration: the five-second host
ceiling can still interrupt an accepted write, and answers arriving after
cancellation are rejected. No teardown timer was added.

Validation: `npm run check` passed all eight tests; `npm run test:profile` passed
all twelve installed CLI scenarios in native and PTC modes. The three deliberate
regressions above each failed at their intended assertion and were reverted.
These checks used scripted providers and temporary stores, not live inference.

## Adapter version rejection evidence

`test/api-version.test.ts` checks the compiled adapter source for an independently
owned `0.1.0` literal and forbids adopting `ADAPTER_API_VERSION` from the engine.
It also checks the built export and the README baseline. This is a fast regression
guard; the separate behavior test establishes when rejection actually happens.

After exercising the matching engine, `test/package.test.ts` changes only the
advertised API in the temporary installed engine to `0.0.9`, `0.1.1` and `0.2.0`.
Each runs `test/fixtures/version-rejection.ts` in a fresh plain-Node process with
the packed adapter. The fixture attempts activation with capture enabled and
disabled, asserts the required/provided version diagnostic, and proves that no
host service or configuration is read and no memory/evidence directory is created.
Replacing the fixture file before writing avoids modifying package-cache hardlinks.
The original engine bytes are restored afterward.

The same test downloads the real registry `0.41.1` artifact and substitutes it
only in the disposable consumer. It verifies that the package lacks `/host` and
the adapter rejects it with a fixed, actionable diagnostic, without exposing a
raw loader error or touching host services or the store. The normal engine pin
is unchanged. Neither this deliberate version fault nor the missing-export test
is a claim of compatibility with a real future engine release.

Mutation checks verified that the new tests fail when the adapter copies the
engine's version, when the early startup assertion is removed, and when the
missing-export installation diagnostic is removed. All mutations were reverted.

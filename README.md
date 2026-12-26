# ocsi-dsh

A [DeepSeek Harness (dsh)](https://github.com/deepseek-ai/deepseek-harness)
adapter for
[opencode-self-improvement](https://github.com/abogartz/opencode-self-improvement),
giving dsh sessions durable, repository-scoped memory. Published on npm as
[`ocsi-dsh`](https://www.npmjs.com/package/ocsi-dsh).

The core plugin — memory engine, storage, write gates, recall, and memory
policy — lives in the engine repository. This repository is deliberately thin:
it wires that engine into dsh's native plugin interfaces and nothing else. Most
documentation about how the memory system works lives there; see
[DEVELOPMENT.md](DEVELOPMENT.md) for adapter build, test, and boundary details.

## What it provides

- The engine's fourteen memory tools through dsh's native tool registry and
  executor.
- Session identity, project/global memory writes, recall, and system-context
  injection.
- Background automatic capture of completed turns, with timeout, cancellation,
  and safe provider-error diagnostics.
- Repository-scoped memory anchors supplied to dsh's native model compaction.

The engine is accessed only through its public `/host` entry point. No other
adapter's implementation is imported or copied.

## Install

Install into a dsh profile together with the exact tested engine peer:

```sh
dsh plugin add opencode-self-improvement@0.55.24 ocsi-dsh
```

Keep the engine version in step with this adapter's `peerDependencies`; bump
the two together. Set `OPENCODE_MEMORY_DIR` before starting dsh to choose the
store location, or leave it unset for the engine's normal store.

## Configuration

The adapter row accepts the engine's options under `config.options`:

```yaml
- id: osi-memory
  name: 'ocsi-dsh'
  config:
    options:
      autoCapture: true
      captureModel: 'your-configured-provider/your-model'
      captureRequestTimeoutMs: 60000
```

Use a provider/model already configured in dsh; authentication stays with dsh.
Omit `captureModel` to use the model recorded for the captured turn. Set
`autoCapture: false` to disable extraction while keeping manual tools and
recall. Call the native `memory_status` tool to check capture availability in
a running session.

### Per-model capture settings

To adjust automatic extraction without changing regular turns, omit
`captureModel` and set `captureOptions` under `config.options`.

```yaml
captureOptions:
  'my-provider/my-model':
    temperature: 0.35
    reasoning_effort: low
generateOverrides:
  options:
    temperature: 0
```

Each capture looks up the exact `provider/model` recorded for its turn.
The global `generateOverrides` lock wins on overlapping fields, so this
example requests temperature zero and low effort. An explicit `captureModel`
skips both settings. Unmatched models keep their usual behavior.

DSH accepts a finite `temperature` and a `reasoning_effort` ID or name
advertised by the model. Use `off` or `none` to disable reasoning where
supported. If the selected effort is unavailable, DSH uses the route default.
The adapter ignores other fields. When `captureModel` is omitted, the
adapter warns once at capture setup about malformed entries without
printing their values.

## Tested baseline

| Component | Pinned baseline |
| --- | --- |
| dsh and its SDK packages | `0.2.2-rc.5` |
| Cordis | `4.1.0` |
| Engine | npm `opencode-self-improvement@0.55.24` |
| Adapter API | exact `0.1.0` |
| Node | dsh requires `>=24.9.0`; tested with `24.15.0` |

The adapter owns its exact expected API version and refuses activation on a
mismatch. Capture enables by default only when the pinned CLI's installed
shutdown implementation verifies; an unknown or modified launcher leaves
capture disabled with a warning. For engine upgrades and verification
commands, see [DEVELOPMENT.md](DEVELOPMENT.md).

## Scope and limits

- Not yet covered: tool-result pulls, native memory slash commands, usage
  receipts, and compaction-triggered extraction (`captureOnCompact`).
- No guaranteed cleanup after forced process termination; a session that exits
  immediately cannot rely on a final automatic capture.
- Custom backends that bypass dsh's native LLM request seam are not covered by
  compaction anchors.

## History and tracking

The engine's public `/host` API shipped in `opencode-self-improvement@0.42.0`
via [PR #601](https://github.com/abogartz/opencode-self-improvement/pull/601)
(engine public host API). This repository is the owner-maintained home decided
in [issue #641](https://github.com/abogartz/opencode-self-improvement/issues/641)
(adapter ownership): WhollyMindless's original adapter work, carried over with
attribution through the fork history. Ongoing tracking lives in
[issue #621](https://github.com/abogartz/opencode-self-improvement/issues/621)
(dsh adapter tracking).
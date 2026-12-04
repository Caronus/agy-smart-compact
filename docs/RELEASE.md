# Release Checklist & Security / Permission Audit (`v0.1.0`)

## 1. Release Scope (`v0.1.0`)

- **Core Engine (`core/`)**: Cache-aware cost model, deterministic task forecast, real `transcript.jsonl` reader + S9 active async detector, `pre_turn` + `mid_task` + optional `idle_edge` + optional `turn_end` policy engine, atomic file queue & state store, local CDP client, and online EMA calibration (`core/calibration.mjs`).
- **Hooks (`hooks.json`, `hooks/`)**: Registers only `PreInvocation` and `Stop` (D12 latency budget; no `SessionStart`). Uses verified silent pure `terminationBehavior: "terminate"` contract (S2, avoiding host UI's hardcoded `Error` banner and broken `metadata.user_markdown`) with a `cmd.exe`-safe cross-workspace loader, and 100% cancels pending timers on user return.
- **Actuator Sidecar (`sidecars/actuator/`)**: Consumes `PLUGIN_DATA/queue/pending`, runs prioritized ticks, performs pre-dispatch recheck for non-pausing triggers, verifies compaction via `SYSTEM|CHECKPOINT` or token drop, recovers stale locks/processing files on startup, and guarantees 100% fallback resume via `agentapi send-message` (without `--as-user`, S5) on paused-turn CDP failures.
- **CLI Utilities (`scripts/`)**: `doctor.mjs`, `status.mjs`, `scan-history.mjs`, `review-observe.mjs`, `replay.mjs`, `pack-check.mjs`, `link-dev.mjs`, `create-shortcut.mjs`.
- **Deferred (Post-MVP)**: Optional state anchor (D8), Shadow DOM overlay UI, and CLI `acp` driver.

---

## 2. Permission & Surface Audit

| Surface | Access | Scope / Safeguard |
| :--- | :--- | :--- |
| **Filesystem (Read)** | Host `transcript.jsonl` (provided via hook stdin `transcriptPath` or `--root` in `scan-history`), `%APPDATA%\Antigravity\DevToolsActivePort` (line 1 only), `PLUGIN_DATA/**` | Bounded synchronous tail reads (256 KiB default) for hooks; never reads unrelated workspace or system files. |
| **Filesystem (Write)** | `PLUGIN_DATA/{config.json,state/*,queue/*,learned/*,logs/*}` only during normal runtime | Atomic temp-file + rename writes. Global `~/.gemini/config/plugins/` and Windows `.lnk` shortcuts are touched **only** when the user explicitly runs `scripts/link-dev.mjs` or `scripts/create-shortcut.mjs`. |
| **Network** | `http://127.0.0.1:<cdpPort>/json/list`, `ws://127.0.0.1:<cdpPort>/devtools/page/...`, `http://<ANTIGRAVITY_LS_ADDRESS>/product.v1.ConversationService/GetConversation` | Strictly localhost (`127.0.0.1`). Zero external network requests, zero telemetry endpoints. |
| **Subprocesses** | `agentapi send-message <cid> <plainText>` (fallback only, invoked by `actuator.mjs` without `--as-user`); PowerShell COM WScript.Shell (only when user explicitly runs `scripts/create-shortcut.mjs`) | Timeout-guarded (`20s`), `windowsHide: true`, no arbitrary shell interpolation of untrusted prompt content (`spawn` argument array). |
| **Privacy** | `PLUGIN_DATA/logs/decisions-YYYYMMDD.jsonl` and `scripts/status.mjs` | Stores/prints only hashed `cidHash` (8-char SHA-256), `inputHash` (16-char SHA-256), numeric metrics, and enum reason codes. Never logs raw conversation UUIDs or prompt contents. |
| **Dependencies** | Zero runtime npm dependencies (`package.json` has no `dependencies`) | Pure Node.js >= 20 ESM built-ins only; zero third-party supply-chain surface. |

---

## 3. Pre-Release Verification Checklist

- [x] `npm test` — all unit and fake-CDP integration tests pass (`node --test`).
- [x] `npm run pack-check` — manifests, zero-dep rule, D12 hook registration, profile integrity, and static UUID privacy scan pass.
- [x] `node scripts/pack-check.mjs --out dist/agy-smart-compact` — clean distribution bundle excludes `spikes/`, `test/`, `docs/`, and `.git/`.
- [x] Hook internal latency verified < 50ms p95 (`PreInvocation` and `Stop`) on 1 MB+ real transcript.
- [x] Offline replay (`scripts/replay.mjs`) verified on real transcripts without false cooldown or mis-triggering.
- [x] Live desktop E2E verification completed in `observe` (100% effective hit rate via `review-observe.mjs`) and `auto` mode (`328k -> 32k` silent `pre_turn` auto-compaction + seamless resume verified).

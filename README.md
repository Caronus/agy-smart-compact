# agy-smart-compact

[中文文档](./README.zh-CN.md)

A **cache-aware automatic context compaction plugin** for **Google Antigravity Desktop** (Node.js ESM, zero external runtime dependencies).

It reads real token telemetry from Antigravity's native `transcript.jsonl`, compares the marginal cost of compacting now vs. keeping a bloated context under prompt-caching economics, and silently dispatches native `/compact` via local Chrome DevTools Protocol (`127.0.0.1`) — with automatic `agentapi send-message` fallback resume so paused turns never stall.

---

## Key Features

1. **Real Token Telemetry**: Parses `input_tokens`, `cache_read_tokens`, `output_tokens`, and `SYSTEM|CHECKPOINT` steps directly from `transcript.jsonl` (`N = input_tokens + cache_read_tokens`, zero token-estimation guesswork).
2. **Cache-Aware Cost Model**: Weighs cache-read discount $d$, summary output cost ratio $r$, post-compact size $S$, and compaction's own cache hit rate $h_s$. Defaults to **Plan A**:
   - **`pre_turn` (primary, ON)**: Evaluates at turn start (`invocationNum === 0`, $T_{\text{pre}} = 0.50H$). Within Gemini's ~15–19 min implicit cache window (default TTL `900s`), `pre_turn` naturally gets warm compaction ($h_s \approx 0.945$).
   - **`mid_task` (safety net, ON)**: Fires mid-loop at $T_{\text{mid}} = 0.85H$ (bypassing cooldown at $0.95H$), strictly gated by S9 async checks so active background commands or subagents are never interrupted.
   - **`idle_edge` (optional, OFF by default)**: Arms a TTL-edge timer (`lastStepAt + TTL - 45s`) on idle turn end if expected net value $E > 0$ and $h_s \ge 0.70$; cancels 100% if the user returns early.
   - **`turn_end` (emergency, OFF by default)**: Optional `Stop` hook fallback at $\ge 0.95H$ if a future host update changes auto-compaction timing.
3. **Silent Local CDP Dispatch + Never-Stall Fallback**:
   - Auto-discovers Antigravity's active random CDP port from `%APPDATA%\Antigravity\DevToolsActivePort` (no fixed port or restart required on standard installs).
   - Uses a verified 2-step Lexical chip sequence (`/compact` -> `Enter` -> `' ' + singleLineTail` -> `Enter`) with double route verification and empty-input guards.
   - Never steals window focus (`Page.bringToFront` is never called).
   - If CDP fails after retries on any paused turn (`pre_turn` / `mid_task`), releases its lock first and invokes `agentapi send-message` (without `--as-user`, preserving model and hot KV cache) so the conversation always resumes.
4. **Online Self-Calibration & Diagnostics**:
   - Automatically refines per-model $h_s$, post-compact ratio $S/N$, and continue-after-TTL probability $p_c$ into `PLUGIN_DATA/learned/` (while host threshold $H$ is resolved from user config, host-reported limits, and verified model specs — e.g. Gemini 4 = `512k`, Claude Opus = `272k`, Claude Sonnet = `200k` — never drop-inferred from manual `/compact`).
   - Includes zero-dependency CLI tools: `doctor`, `status`, `scan-history`, `review-observe`, `replay`, and `pack-check`.

---

## Requirements

- **Google Antigravity Desktop** (Windows v2.24+)
- **Node.js** `>= 20.0.0` (built-in `fetch`, `WebSocket`, `node:test`)

---

## Quick Start

### 1. Run Diagnostics & Tests (Read-Only)

```bash
npm test
npm run doctor
npm run pack-check
```

### 2. Optional: Bootstrap Calibration from Local History

```bash
# Dry run (read-only preview)
npm run scan-history

# Persist baseline to PLUGIN_DATA/learned/
node scripts/scan-history.mjs --write
```

### 3. Install Plugin Locally

> **Note**: On Windows, Antigravity ignores directory junctions during plugin discovery, so `npm run link-dev` installs a clean real-directory copy into `~/.gemini/config/plugins/agy-smart-compact` (updating in place when the sidecar is already running). Back up `~/.gemini/config/config.json` before editing it.

```bash
# Install / sync clean plugin directory into ~/.gemini/config/plugins/
npm run link-dev
```

Enable in `~/.gemini/config/config.json`:
- Under `"plugins"`: `"agy-smart-compact": { "enabled": true }`
- Under `"sidecars"`: `"agy-smart-compact/actuator": { "enabled": true }`

Antigravity hot-loads hooks and sidecars without needing a full restart. Start in `observe` mode first if you want to inspect decisions before enabling full auto-compaction.

### 4. Fallback Shortcut (Only if `DevToolsActivePort` Is Missing)

Standard Antigravity desktop shortcuts already launch with `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`. Only if `npm run doctor` reports that `DevToolsActivePort` is missing:

```bash
# Create fallback shortcut (Windows)
npm run shortcut

# Remove fallback shortcut
node scripts/create-shortcut.mjs --remove
```

---

## Configuration

Config file path: `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-smart-compact\config.json` (or `$PLUGIN_DATA/config.json`).

| Key | Default | Environment Override | Description |
| :--- | :--- | :--- | :--- |
| `mode` | `"auto"` | `AGY_SMART_COMPACT_MODE` | `"off"` \| `"observe"` (log only) \| `"auto"` |
| `lang` | `"auto"` | `AGY_SMART_COMPACT_LANG` | `"auto"` \| `"zh"` \| `"en"` |
| `triggers.preTurn` | `true` | — | Primary trigger at turn start (`0.50H`) |
| `triggers.midTask` | `true` | — | Mid-loop safety net (`0.85H`, S9 async-guarded) |
| `triggers.idleEdge` | `false` | `AGY_SMART_COMPACT_IDLE_EDGE` | Optional TTL-edge warm compaction |
| `triggers.turnEnd` | `false` | `AGY_SMART_COMPACT_TURN_END` | Emergency `Stop` trigger (`0.95H`) |
| `ratios.pre` | `0.50` | `AGY_SMART_COMPACT_RATIO_PRE` | `pre_turn` threshold ratio relative to host $H$ |
| `ratios.mid` | `0.85` | `AGY_SMART_COMPACT_RATIO_MID` | `mid_task` threshold ratio relative to host $H$ |
| `cooldownMinutes` | `15` | `AGY_SMART_COMPACT_COOLDOWN_MIN` | Cooldown window after a compaction |
| `minGrowthTokens` | `40000` | `AGY_SMART_COMPACT_MIN_GROWTH` | Minimum token growth to re-trigger within cooldown |
| `cdp.port` | `"auto"` | `AGY_SMART_COMPACT_CDP_PORT` | `"auto"` (`DevToolsActivePort`) or explicit local port |
| `ttlDefaults` | `{ claude: 300, gemini: 900, default: 300 }` | — | Per-family default cache TTL in seconds |
| `maxRetries` | `1` | — | Max CDP retries before `agentapi` fallback resume |
| `fallbackResume` | `true` | — | Auto-resume paused turns via `agentapi send-message` on CDP failure |
| `absoluteThresholds` | `{}` | — | Per-model host threshold $H$ overrides (`16000`–`2000000`) |

---

## CLI Utilities

| Command | Purpose |
| :--- | :--- |
| `npm test` | Run all unit & fake-CDP integration tests (`node:test`) |
| `npm run doctor` | Check Node version, manifests, config, and local CDP reachability |
| `npm run status` | View privacy-hashed session progress (`N/H`), queue counts, and daily decision stats |
| `npm run replay -- <transcript.jsonl>` | Offline replay of real conversation transcripts through the policy engine |
| `npm run scan-history` | Read-only local transcript calibration scan (`--write` to persist baseline) |
| `npm run review-observe` | Ground-truth review of `observe_only` decisions against actual transcript outcomes |
| `npm run pack-check` | Validate manifests, zero-dependency rule, privacy scan (`--out dist/agy-smart-compact` to build clean package) |

---

## Security & Privacy

- **Localhost Only**: CDP and Language Server calls exclusively target `127.0.0.1`. Note that any process running under the same OS user can reach local Chromium DevTools ports; Antigravity already binds `--remote-debugging-address=127.0.0.1` by default.
- **Zero Telemetry / Zero Prompt Logging**: Decision logs (`PLUGIN_DATA/logs/decisions-YYYYMMDD.jsonl`) record only numbers, enums, reason codes, and truncated SHA-256 hashes — never raw conversation UUIDs, user prompts, or code snippets.
- **No Focus Hijacking or Misrouting**: Every CDP dispatch verifies `location.pathname === '/c/<targetCid>'` twice and aborts if the Lexical input box is non-empty or non-unique.

---

## Documentation Index

- [README.zh-CN.md](./README.zh-CN.md) — 中文完整使用与排障指南
- [docs/DESIGN.md](./docs/DESIGN.md) — Architecture, cost model, triggers, and data contracts
- [docs/DECISIONS.md](./docs/DECISIONS.md) — Architectural Decision Records (D1–D13)
- [docs/SPIKES.md](./docs/SPIKES.md) — Phase 0 empirical spike results (S1–S11)
- [docs/ROADMAP.md](./docs/ROADMAP.md) — Phased implementation roadmap and acceptance criteria
- [docs/RELEASE.md](./docs/RELEASE.md) — v0.1.0 release checklist and permission audit

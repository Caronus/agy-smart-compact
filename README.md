# agy-smart-compact

[中文文档](./README.zh-CN.md)

A **non-intrusive, cache-aware automatic context compaction plugin** with an integrated **composer UI control** for **Google Antigravity Desktop** (Node.js ESM, zero external runtime dependencies).

It reads real token telemetry from Antigravity's native `transcript.jsonl`, keeps your full context capacity usable without ever intercepting your messages or mid-task agent loops, and silently dispatches native `/compact` via local Chrome DevTools Protocol (`127.0.0.1`) at clean post-turn boundaries.

---

## Key Features

1. **Zero Input Interception & Zero Per-Step Hook Latency**:
   - Registers only the `Stop` hook in `hooks.json` by default (eliminating ~370–470ms Windows Node cold-start overhead on every tool invocation inside long turns).
   - `pre_turn` and `mid_task` are OFF by default: user prompts are never intercepted, and rare single-turn bursts hitting the 512k ceiling are left to Antigravity's native in-process compaction.
2. **Two-Tier Post-Turn Silent Compaction (Default ON)**:
   - **Preset idle warm compaction (`post_turn_idle`)**: When a turn ends completely idle at the preset threshold (**Balanced 70%** / **Conservative 80% default**), arms a silent background timer tuned right inside the model's hot KV-cache TTL (**13 min** for Gemini `900s` TTL, **4 min** for Claude `300s` TTL) — covering normal review/follow-up pauses while still compacting warm. Any new message cancels the timer automatically.
   - **High-watermark immediate wrap-up (`post_turn_immediate`)**: When a turn ends near the ceiling (**≥ 85%** Balanced / **≥ 88%** Conservative & Guard), arms a short **15s debounce** silent compact so the next turn starts clean before hitting the 512k wall.
   - **Cross-tab non-disruptive guard**: If the timer fires while you are typing or active (within 30s) in another conversation tab, it smoothly defers by 60s (up to 5 times) rather than switching tabs or stealing focus.
3. **Multi-Window Composer Button & Upward Control Panel**:
   - Mounts a compact one-click compress button right next to Antigravity's model selector across **all open Antigravity windows**.
   - **Live watermark tint on the button** (even without hovering, and even when `mode="off"`): neutral `< 65%`, amber `65%–79%`, coral-red `≥ 80%`.
   - **Hover popover**: live watermark bar & threshold marker, global auto-compact toggle, **3-tier preset switcher** (`Balanced 70%` / `Conservative 80%` / `Guard 88%`), active countdown with 1-click **Cancel**, **per-conversation mute**, **draft-aware compact** (`Shift+Click` or popover button to send `/compact <draft>`), and **last compaction summary**.
4. **Online Self-Calibration, Automatic Pruning & Diagnostics**:
   - Periodically prunes stale `queue/done`, `queue/failed` (> 7d), logs and idle session states (> 30d).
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
| `preset` | `"conservative"` | `AGY_SMART_COMPACT_PRESET` | `"balanced"` (70%/85%) \| `"conservative"` (80%/88%) \| `"guard"` (88% only) |
| `lang` | `"auto"` | `AGY_SMART_COMPACT_LANG` | `"auto"` \| `"zh"` \| `"en"` |
| `triggers.postTurn` | `true` | `AGY_SMART_COMPACT_POST_TURN` | Non-intrusive post-turn idle + high-watermark compaction |
| `triggers.preTurn` | `false` | `AGY_SMART_COMPACT_PRE_TURN` | Optional turn-start interception (requires `PreInvocation` hook) |
| `triggers.midTask` | `false` | `AGY_SMART_COMPACT_MID_TASK` | Optional mid-loop safety net (requires `PreInvocation` hook) |
| `triggers.idleEdge` | `false` | `AGY_SMART_COMPACT_IDLE_EDGE` | Legacy cost-gated TTL-edge trigger |
| `triggers.turnEnd` | `false` | `AGY_SMART_COMPACT_TURN_END` | Emergency `Stop` trigger (`0.95H`) |
| `postTurn.idleDelaySec` | `null` (auto) | — | Override idle delay (auto: `TTL-120s` for Gemini=13m, `TTL-60s` for Claude=4m) |
| `postTurn.immediateDebounceSec` | `15` | — | Debounce seconds before high-watermark post-turn compaction |
| `postTurn.deferDelaySec` | `60` | — | Deferral interval when user is active in another tab |
| `ui.composerButton` | `true` | — | Show multi-window composer compress button and popover |
| `ui.warnRatio` / `ui.highRatio` | `0.65` / `0.80` | — | Button watermark tint thresholds (amber / coral-red) |
| `retention` | `{ doneDays: 7, failedDays: 7, logDays: 30, stateDays: 30 }` | — | Periodic background cleanup thresholds |
| `cooldownMinutes` | `15` | `AGY_SMART_COMPACT_COOLDOWN_MIN` | Cooldown window after a compaction |
| `minGrowthTokens` | `40000` | `AGY_SMART_COMPACT_MIN_GROWTH` | Minimum token growth to re-trigger within cooldown |
| `cdp.port` | `"auto"` | `AGY_SMART_COMPACT_CDP_PORT` | `"auto"` (`DevToolsActivePort`) or explicit local port |
| `ttlDefaults` | `{ claude: 300, gemini: 900, default: 300 }` | — | Per-family default cache TTL in seconds |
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

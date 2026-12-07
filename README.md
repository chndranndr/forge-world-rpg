# Forge World RPG (Fworld)

A local-first, player-first AI RPG engine where LLMs narrate and propose emergent story developments while a deterministic engine and local SQLite database enforce canonical world truth.

![Node.js](https://img.shields.io/badge/Node.js-24.13%2B-339933?logo=node.js&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-node%3Asqlite%20v14-003B57?logo=sqlite&logoColor=white)
![Vercel AI SDK](https://img.shields.io/badge/AI%20SDK-7-000000?logo=vercel&logoColor=white)
![Zod](https://img.shields.io/badge/Zod-4-3E67B1)

---

## What It Does

Most AI-driven RPGs fail in three predictable ways: LLMs hallucinate inventory, currency, or NPC life status; long campaigns blow past context windows or lose narrative threads; and private NPC secrets leak into public prose.

**Forge World RPG separates narrative freedom from authoritative state.** The player enters free-form actions, the LLM narrates scenes and proposes structured updates, and a deterministic Node.js server engine validates every mutation before atomically committing it to local SQLite (`127.0.0.1`). Everything—saves, lorebooks, memory indices, AI usage ledgers, and snapshots—runs locally with zero cloud lock-in.

## Features

- **Player-First Emergent Sandbox**: Author custom worlds in the built-in Editor, generate world seeds from a premise (**Emergent**, **Guided**, or **Directed**), or drive any scene with free-form actions, side-switching quests, and abandonable objectives.
- **Deterministic Engine & Authoritative SQLite**: Atomic turn commits with revision concurrency, request idempotency, inventory/stats/relationship/lifecycle validation, `world_events`, and local SQLite persistence (`SCHEMA_VERSION = 14`, WAL mode, FTS5).
- **Conditional AI Narrative Director (Phase 4)**: Off-stage planner triggered deterministically only on milestones (`player_deviation`, `quest_transition`, `major_world_change`, or `stagnation >= 5` turns) with a 2-turn cooldown, serialized per-session queue, strict non-mutating schema, and private NPC agenda isolation (`principalNpcId`)—incurring **0 extra LLM calls on routine turns**.
- **OptMem-Inspired Episodic Memory (Phase 5)**: Append-only salient memory notes, visibility-partitioned binary summary tree, age-weighted `O(log N)` `wake`, FTS5 `recall`, recursive `zoom` inspection, automatic world-change supersession, and zero-token default compaction (with optional LLM compression).
- **Lorebooks & Discovery Gating**: Reusable lorebook packs (`fworld-lorebook` v1) with location/action matching, version pinning per session, and discovery handles that withhold hidden lore until `DISCOVER_LORE` commits.
- **Multi-Provider AI Profiles**: Works with Google Gemini direct (`@ai-sdk/google`), OpenRouter (`@openrouter/ai-sdk-provider`), and custom OpenAI-compatible endpoints (`@ai-sdk/openai-compatible`), with credentials stored strictly server-side in `.env`.
- **Portable Saves & Backups**: Full export/import JSON save bundles (`fworld-save` v1–v4) with strict reference/lore-digest validation, SQLite staging backups/restore, and read-only legacy IndexedDB migration.

## Agent Architecture & Guardrails

Every narrator turn passes through a four-stage backend pipeline (`server/agent/`) bounded by deterministic validation before SQLite persistence, with milestone-gated planning and episodic memory maintenance running asynchronously after commit:

```mermaid
flowchart TD
    UI["Player Action (http://127.0.0.1:5173)"] --> Turn["server/turn.ts (Auth, Origin, Revision & Idempotency)"]
    Turn --> Knowledge["server/agent/knowledge.ts (History, Scoped Lore, OptMem Wake/Recall, Filtered Director Guidance)"]
    Knowledge --> Context["server/agent/context.ts (Stable Prefix + Budgeted Dynamic Context)"]
    Context --> Runtime["server/agent/runtime.ts (AI SDK 7 generateText + Explicit Gemini Cache)"]
    Runtime -->|"Tool calls (max 3 initial steps)"| Harness["server/agent/harness.ts (Zod Local Read/Check Tools)"]
    Harness -->|"search_memory, get_npc_details, get_item_details, run_check, zoom_memory"| Runtime
    Runtime -->|"Structured output / legacy fallback / repair"| Engine["Deterministic Engine & Validators (shared/)"]
    Engine -->|"Atomic commit"| DB["Local SQLite (node:sqlite, Schema v14)"]
    DB -->|"Post-commit maintenance"| OptMem["server/memory-maintenance.ts (OptMem Tree + Outbox)"]
    DB -->|"Milestone / deviation / stagnation trigger"| Director["server/narrative-director.ts (Conditional Director Proposal)"]
    Director -->|"Validated non-mutating guidance"| DB
```

### Guardrails

| Guardrail                     | Enforced Limit / Behavior                                                                                                                                                                                                                                       | Source                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| **Turn Deadline**             | `60s` cooperative timeout (`RUN_TIMEOUT_MS = 60_000` → `AI_TIMEOUT`); world seed generation capped at `45s` / `8,192` output tokens.                                                                                                                            | `server/agent/runtime.ts`                                      |
| **Steps & Request Cap**       | `3` initial model steps with a hard cap of `4` total requests (`MAX_TOTAL_REQUESTS = 4`); tools are stripped on the final step to force completion.                                                                                                             | `server/agent/runtime.ts`                                      |
| **Repair Passes & Fallback**  | Max `2` tool-free repair passes (`MAX_REPAIRS = 2`, input capped at `8,000` chars); output capped at `4,096` tokens (tool steps) and `8,192` tokens (final/repair). Single `legacy_fallback` on HTTP 400/422 schema rejection without switching model/provider. | `server/agent/runtime.ts`, `context.ts`                        |
| **Context Budgets**           | `512,000` chars / `128,000` approx. tokens overall (`CONTEXT_TOO_LARGE` fail-fast). Section caps: `history` 3,600, `lore` 2,600, `summaries` 2,000, `directorGuidance` 1,600 chars.                                                                             | `server/agent/context.ts`                                      |
| **Director Isolation & Caps** | Triggered only on milestone/deviation/transition/stagnation (`>= 5` turns, `2`-turn cooldown); budget `2` requests / `24,000` tokens; strict `z.strictObject` schema cannot mutate state, resurrect dead NPCs, or leak private `npcAgendas`.                    | `shared/narrative-director.ts`, `server/narrative-director.ts` |
| **Explicit Context Caching**  | Optional Gemini 2.5/3 prefix cache (`FWORLD_GEMINI_CONTEXT_CACHE=explicit`, `300s` TTL, in-memory only, max `32` handles/process). Final tool-free answers and repairs bypass cache.                                                                            | `server/agent/gemini-cache.ts`                                 |
| **Security & Privacy**        | Loopback-only binding (`127.0.0.1`) with strict `Host`/`Origin` checks; API keys kept in `.env` and redacted from logs, traces (`128`-event cap), exports, and backups.                                                                                         | `server/main.ts`, `server/agent/runtime.ts`                    |

## Tech Stack

| Layer                     | Technology                                                                                           | Role                                                                         |
| ------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **Runtime & Persistence** | Node.js `>=24.13.0 <25`, `node:sqlite` (WAL + FTS5)                                                  | Loopback API server, deterministic engine, atomic schema v14 storage         |
| **Frontend**              | React 19, TypeScript 7, Vite 8, Plain CSS (`src/styles.css`)                                         | Dark forest/brass narrative UI, bundled Newsreader/Public Sans/IBM Plex Mono |
| **AI Orchestration**      | Vercel AI SDK (`ai@7`), `@ai-sdk/google`, `@openrouter/ai-sdk-provider`, `@ai-sdk/openai-compatible` | Structured output, tool calling, OpenRouter pinning, custom endpoints        |
| **Schema & Validation**   | Zod 4                                                                                                | Strict request, proposal, lorebook, save bundle, and tool contracts          |
| **Testing & Quality**     | `node:test`, TypeScript `tsc`, Prettier                                                              | Unit, integration, upgrade, protocol fixture, and build verification         |

## Installation & Running

### Prerequisites

- **Node.js `24.13.x`** (`.nvmrc` included; requires `>=24.13.0 <25`)

### 1. Install Dependencies

> **Windows PowerShell note:** Use `npm.cmd` and `npx.cmd` if execution policy restricts the `npm` script shim.

```powershell
npm.cmd run setup
```

### 2. Configure Environment (`.env`)

Copy `.env.example` to `.env` (git-ignored) and provide credentials for your chosen provider(s), or configure them later in **Settings** inside the app:

```env
GEMINI_API_KEY=
OPENROUTER_API_KEY=
# Keys saved via the UI Settings page override the values above:
FWORLD_GEMINI_API_KEY=
FWORLD_OPENROUTER_API_KEY=

# Optional runtime flags
FWORLD_DATA_DIR=./data
FWORLD_BACKUP_DIR=./backups
FWORLD_GEMINI_CONTEXT_CACHE=off   # Set "explicit" for Gemini 2.5/3 prefix caching
FWORLD_GEMINI_SAFETY=             # Set "off" for BLOCK_NONE on direct Gemini (except civic integrity)
FWORLD_AI_REASONING=              # "on" or "off" (also toggleable from Settings > AI)
FWORLD_CONTEXT_POLICY=            # JSON override of narrator context limits, e.g. {"maxWorldFlags":32,"sectionChars":{"lore":4000}}
```

`FWORLD_CONTEXT_POLICY` accepts any subset of `maxContextChars`, `maxContextTokens`, `maxRecentMessages`, `maxWorldFlags` and `sectionChars` (`npcProfiles`, `npcIdentities`, `relationships`, `inventory`, `facts`, `npcKnowledge`, `summaries`, `directorGuidance`, `lore`, `history`). The server refuses to start if it is invalid. Mandatory context, including quest-required flags and facts, is never trimmed: a turn whose mandatory context exceeds the totals fails with an explicit context error. Optional sections are filled in the order listed above. Defaults and rules are in `ContextPolicy` in `server/agent/context.ts`.

For custom **OpenAI-compatible** profiles in Settings, API keys are stored in `.env` as `FWORLD_AI_KEY_<credentialId>`.

### 3. Run in Development

Start the backend and Vite dev server in two separate terminals:

```powershell
# Terminal 1 — Node.js backend (http://127.0.0.1:3001)
npm.cmd run dev:server
```

```powershell
# Terminal 2 — Vite frontend (http://127.0.0.1:5173)
npm.cmd run dev
```

Open **`http://127.0.0.1:5173`** in your browser. Keep using `127.0.0.1` rather than `localhost` so canonical origin checks and legacy IndexedDB migration match.

> **Trusted LAN access (optional):** To test from a phone on your local Wi-Fi, set `server.host` to `"0.0.0.0"` in `vite.config.js`, allow Node.js on your Private Windows Firewall profile, restart both servers, and open `http://<your-lan-ipv4>:5173`. Do not use on public networks.

### 4. Production Build & Start

Stop the development servers before running the production build so port `5173` is free:

```powershell
npm.cmd run build
npm.cmd run start
```

The backend serves both the built React frontend and `/api` on **`http://127.0.0.1:5173`**.

## Testing & Evaluation

| Command              | Scope                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `npm.cmd run check`  | Client (`tsc --noEmit`), server (`tsc -p tsconfig.server.json`), and Prettier formatting (`prettier --check .`)             |
| `npm.cmd test`       | Full `node:test` suite covering engine rules, SQLite v14 persistence, HTTP endpoints, Narrative Director, and OptMem memory |
| `npm.cmd run eval`   | Offline verification scripts (`scripts/upgrade-verify.mjs` & `scripts/framework-verify.mjs`)                                |
| `npm.cmd run doctor` | Full pre-merge gate: runs `check`, `test`, and production client + SSR server `build`                                       |

> Note: `npm run eval` and `npm test` validate behavior against deterministic local fixtures and isolated HTTP servers; live-provider smoke runs and model coherence checks are tracked in the recovery docs below.

## Example Worlds & Lorebooks

Ready-to-import templates, lorebook packs, and walkthrough stories live in [`examples/`](examples):

| File(s)                                                                                                                                                                                                                      | Purpose                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [`examples/game-template.json`](examples/game-template.json)                                                                                                                                                                 | Starter playable world template                                      |
| [`examples/lorebook-prontera.json`](examples/lorebook-prontera.json)                                                                                                                                                         | 21-entry CC0-1.0 original prose lorebook pack (`fworld-lorebook` v1) |
| [`examples/lorebook-game.json`](examples/lorebook-game.json)                                                                                                                                                                 | Playable world template pinned to the Prontera lorebook              |
| [`examples/lorebook-evolving-game.json`](examples/lorebook-evolving-game.json), [`lorebook-evolving-story.json`](examples/lorebook-evolving-story.json), [`lorebook-evolving-guide.md`](examples/lorebook-evolving-guide.md) | Evolving world lorebook showcase and companion guide                 |

## Documentation

- [`prd.md`](prd.md) — Product requirements document
- [`backend_agent_Implementation_plan.md`](backend_agent_Implementation_plan.md) — Backend agent architecture, roadmap, and acceptance criteria
- [`docs/issue-1-recovery/overview.md`](docs/issue-1-recovery/overview.md) — Issue #1 phase-by-phase recovery index ([Phase 4](docs/issue-1-recovery/phase-4.md), [Phase 5](docs/issue-1-recovery/phase-5.md), [Testing](docs/issue-1-recovery/testing.md))
- [`AGENTS.md`](AGENTS.md) — Repository engineering and verification contract

## Author

- **chndranndr** — [github.com/chndranndr/forge-world-rpg](https://github.com/chndranndr/forge-world-rpg)

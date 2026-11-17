# Phase 0–3 execution plan

[Overview](overview.md) | [Baseline](phase-0.md) | [Narrator](phase-1.md) | [Story seed](phase-2.md) | [Quests](phase-3.md) | [Testing evidence](testing.md)

## Scope and operating rules

This is an implementation plan, not a claim that the work has been done. The IDs below refer to the task and acceptance rows in the linked phase maps. Preserve uncommitted work, the user's SQLite database and its WAL/SHM files, saves, templates, lorebooks, and profiles. Use disposable databases and copied assets for all persistence experiments. Do not restart a running backend, call a remote model, or overwrite user data without authorization. Keep the loopback architecture and existing dependencies.

The last documented offline run had 333 of 340 tests passing. The latest documented doctor stopped on four TypeScript errors before tests or build. These are historical observations, not a current pass. The existing phase maps distinguish implemented code, partial work, and unverified behavior. A checked issue task does not establish its acceptance gate. Carry the previously documented behavior forward, but do not mark a gate passed until its listed evidence exists on the actual tree.

Execute the slices in order. Each slice names a behavioral check to run during implementation, not a check performed for this document. Run the smallest relevant tests first. After repairs, run `npm.cmd run doctor`; use the commands and environment precautions in [Testing evidence](testing.md). If a slice changes prompts or provider calls, record before-and-after request counts and prompt sizes. Keep offline, browser, and remote-provider evidence separate. Run real Gemini-direct and OpenRouter calls only after explicit authorization and with configured credentials; otherwise both live gates remain pending.

## 1. Restore a trustworthy offline baseline

**IDs:** 0-T1, 0-T3, 0-T5, 0-A1, 0-A2, 0-A3; prerequisite for all later gates.

1. Inspect the four errors in `shared/validation.ts` and repair the actual type and validation contract. Do not cast away a real invalid state. Add a focused regression in `tests/server-db.test.mjs` or the relevant validation test.
2. Inspect the two context failures in `tests/agent.test.mjs` against the actual required prompt and limits in `server/agent/context.ts`. Change a budget or assertion only after establishing the intended limit; do not hide context overflow. Inspect the five schema-version expectations in `tests/upgrade-api.test.mjs` and `tests/upgrade-storage.test.mjs` against `server/db.ts` and the migration behavior before updating them.
3. Run focused offline tests in disposable environments, then doctor. Log remaining failures with command, environment, observed output, and disposition. A logged failure satisfies 0-A3's alternative, but is not a passing release gate.
4. Inventory current schema and save versions, pinned adapter support, migration paths and rollback in `backend_agent_Implementation_plan.md` and the relevant product documentation. Include v10 and the `session_start_requests` table, its preservation, and the difference between a database backup and a portable export. Compare the inventory with `server/db.ts` and `tests/adapter-structured-output-probe.test.mjs`.
5. Hash copied representative save, template, lore pack, and profile files before and after startup and an ordinary offline workflow. Assert unchanged content. This establishes only the copied cases, not historical behavior.
6. Build a reproducible fixture report from `tests/upgrade-baseline.test.mjs` and attempt records. Include environment, provider and model, stable fixture IDs, sample sizes, all failures and retries, request and step counts, latency, and JSON, argument, domain rejection, and repair rates with denominators. Label provider-reported usage, estimated usage, dated tariffs, and unknown cost separately. Reconcile totals against attempts. Do not infer remote capability or quality from offline fixtures.

**Gate:** Focused regressions and doctor pass, or every remaining failure is recorded without calling the baseline green. Copied assets remain unchanged. Live baseline is pending authorization.

## 2. Protect real-user narrator and start paths

**IDs:** 1-T1, 1-T3, 1-T6, 1-T8, 1-A2, 1-A3, 1-A6, 2-A1, 2-A2.

1. Add offline opening and saved-session-start regressions in `tests/upgrade-runtime.test.mjs` and the existing API tests. Exercise a real request through the current API contract with a disposable database and deterministic adapter. Assert the opening, persisted session, revision, and usable free-text continuation. Capture the reported failure path without contacting a provider. Do not restore the reverted `requestId` requirement until slice 7 migrates both client and server together.
2. In `server/agent/runtime.ts` and `server/agent/harness.ts`, keep `shared/narrator-response.ts` as the structural contract and `shared/engine.ts` as the semantic authority. Make structured finalization the normal path. Enter bounded legacy parsing only after an explicit, recorded provider compatibility classification. Never switch model or provider silently. Both paths must perform identical semantic validation.
3. Add regression cases for the observed structured-output compatibility failure, valid fallback, invalid fallback, and a response claiming an engine-rejected irreversible effect. An invalid proposal must produce a bounded repair or actionable failure, with no committed narration, state, or revision. Define the detectable claim-to-effect consistency rule rather than treating schema validity as proof of narrative truth.
4. Combine a failed tool or effect, one check result, and retry in a disposable SQLite integration case. Assert the same snapshot, revision, request identity, and check result, with no second RNG roll or partial write. Preserve the already implemented retirement of `check_request`.
5. Exercise existing opening, free chat, zero choices, optional choices, item use, lore discovery, NPC registration, save/resume, and read-only paths. Check actual state and visibility, not only response shape. A disposable browser journey is a separate UI gate; a real provider journey is a separate authorized gate.

**Gate:** The offline user journey succeeds and invalid or retried turns leave the database unchanged or commit exactly once. Current live narrator behavior remains unverified until authorized.

## 3. Complete the narrator contract, tools, and budgets

**IDs:** 1-T2, 1-T4, 1-T5, 1-T7, 1-T9, 1-A1, 1-A4, 1-A5.

1. Extend `tests/adapter-structured-output-probe.test.mjs` for pinned SDK adapters with and without tools, nested item registration, effect unions, strict-mode support, reasoning and output limits, and call/step accounting. Record observed adapter capabilities by provider. Unsupported remote schemas require a provider-specific explicit fallback, not an assumed capability.
2. In `server/agent/harness.ts`, expose only the phase-relevant `search_memory`, `get_npc_details`, `get_item_details`, and `run_check` tools. Keep schemas small and result envelopes typed and bounded. Derive session, actor, revision, and credentials from server-owned context, never model arguments. Enable strict mode only where the pinned adapter supports it; enforce local validation and authorization everywhere.
3. Add a table-driven contract matrix in `tests/agent-framework.test.mjs` for every effect, missing and extra keys, bad enums, nested effects, invalid IDs, malformed arguments, unavailable and unexpected tools, unauthorized scopes, and unsupported schemas. Assert accept or reject and no persistent side effect for each case.
4. In `server/agent/runtime.ts` and `server/turn.ts`, distinguish schema errors, bad tool arguments, unavailable tools, invalid effect IDs, domain rejection, content filtering, truncation, timeout, and provider incompatibility. Enforce a single aggregate request, time, and token budget across tool loops and repairs. Record every attempt, repair, finish reason, category, run outcome, and cached/reasoning usage when supplied; mark unavailable usage unknown.
5. Test each failure class, budget exhaustion, persisted attempt accounting, and unchanged provider/model. Confirm errors tell the player or operator what failed without exposing credentials.

**Gate:** All offline matrix cases and aggregate budget checks pass. Gemini-direct and OpenRouter structured and fallback smokes remain pending until explicit authorization and available credentials; record each profile separately.

## 4. Finish representative baseline scenarios

**IDs:** 0-T2, 0-T4, 0-A1; relies on slices 1–3 for trustworthy accounting.

1. Preserve stable scenario IDs and the state correctness, continuity, agency, and visibility rubric in `tests/upgrade-baseline.test.mjs`. Implement scenarios supported by current behavior. Design the conflicting-quest fixture and its expected observable outcome, but record it as pending if the required event and quest behavior is missing.
2. Assert committed state, branch behavior, secret visibility, isolation, and restore, not fixture names. After slices 8–10 implement the missing behavior, execute the conflict fixture against incompatible quests or stages. Keep narrative-quality assessment separate from deterministic assertions.
3. Produce the baseline report with all attempts and explicit denominators as specified in slice 1. Record unknown remote usage and cost rather than zero. Obtain same-provider, same-model live samples only with authorization.

**Interim gate:** Supported scenarios pass and unsupported scenarios, including the conflicting-quest fixture where applicable, are recorded as pending. Continue to slices 5–10 without claiming Phase 0 acceptance. After slice 10, run the pending scenarios and require observable assertions for all named offline scenarios before closing 0-T2. Report narrative quality and authorized live measurements separately.

## 5. Validate story seed and isolation

**IDs:** 2-T1, 2-T2, 2-T3, 2-T4, 2-T5, 2-A1, 2-A2, 2-A3, 2-A5.

1. Preserve the premise-only flow and defined Emergent, Guided, and Directed deviation policies in `src/components/CreateWorld.tsx`, `src/world-drafts.ts`, `server/world-seed.ts`, and `shared/story-seed.ts`. Validate generated definitions against the existing world, NPC, stat, item, lorebook, and session models. Add missing mappings only where generated references require them.
2. Extend `tests/story-seed.test.mjs` with a deterministic artifact-premise fixture. Preview, edit, and regenerate it, then start a playable session with valid references and opening. Assert zero choices allows free text. Include the manual creator path.
3. Start one session, regenerate a draft, and compare its saved seed, definition snapshot, and state before and after. Add contradictory hero-action cases for all three modes, asserting no forced hero outcome. Prompt policy alone does not prove remote-model adherence.
4. Round-trip old and seed-bearing saves and templates through `shared/validation.ts` and `tests/server-db.test.mjs`. Assert seed version and guidance survive, server-owned profile behavior remains intact, and credential values do not appear in exports. Test migration and backup/restore only on copies.

**Gate:** Fixture-driven start, isolation, free-text and round-trip tests pass. A disposable browser confirms preview/edit/regenerate/start and manual creation. Real generation and model adherence remain pending explicit provider authorization.

## 6. Preserve v10 and design the start receipt contract

**IDs:** 0-T3, 2-T5, 2-A4, 2-A5; prerequisite for slice 7.

`server/db.ts` contains the v10 `session_start_requests` table, but the phase map records that the current start path does not consume it. Its existence is not duplicate protection. Preserve existing v10 rows, including receipts whose referenced session may no longer exist. Never downgrade the user's database or delete data to make a migration pass.

Define a stable client-generated start request ID for one user intent. Pair it with a deterministic fingerprint of the validated start input and a stored outcome identifying the created session. Scope the receipt so reuse with different input is rejected, not silently replayed. A duplicate with the same input returns the original result. The transaction must commit the session and receipt together. If a legacy receipt is incomplete or points to an absent session, return an explicit recoverable conflict rather than create a second session or erase the row. Keep credentials out of the fingerprint and receipt.

Use `server/db.ts`, `server/main.ts`, `src/api.ts`, and the existing start caller in `src/App.tsx` as the implementation boundaries. Inspect the current table shape before selecting any additive migration. Document the migration and rollback limits; a binary downgrade cannot safely be assumed to understand a newer schema. Test v9-to-v10, existing v10, missing-table recovery, preserved rows, backup, and restore with disposable databases in `tests/server-db.test.mjs`.

**Gate:** Contract, migration behavior, and recovery cases are agreed in the implementation record and supported by disposable fixtures. No live database mutation is needed.

## 7. Implement duplicate-safe start end to end

**IDs:** 2-A4, 2-A5; requires slice 6 and the validated opening path from slice 2.

1. Generate the request ID once per start intent in the frontend and retain it for transport retry. Do not reuse it for an edited or new start intent. Send the same validated payload on retry through `src/api.ts` to `server/main.ts`.
2. In `server/db.ts`, atomically insert the session and its receipt. Replay the original outcome for identical concurrent or later requests. Reject the same ID with a different fingerprint. Handle interruption before commit as no creation and interruption after commit as replay. Preserve manual creation and non-mutating preview.
3. Add API and SQLite integration cases for two concurrent duplicates, same ID with changed input, lost response after commit, rollback before commit, reopen and retry, incomplete legacy receipt, and a fresh distinct intent. Assert exactly one session and one durable result. Test both generated and manual starts.

**Gate:** Browser retries and disposable database concurrency cases pass without duplicate sessions. Preview leaves persisted state untouched. Existing v10 rows remain intact through reopen and backup/restore.

## 8. Add generic committed events without weakening portability

**IDs:** 3-T1, 3-T2, 3-T6, 3-A6, 3-A7.

1. Retain the existing versioned quest definitions and session-owned progress in `shared/quest-domain.ts`. Define a generic committed world event with session ID, stable event ID, run ID, sequence/revision, actor, source, evidence, visibility, time, and typed payload. Keep proposed events distinct from committed events. Validate external input and references at the boundary.
2. Extend the existing transaction and storage in `server/quest-storage.ts`, `server/quest-turn.ts`, `server/turn.ts`, and `server/db.ts`, rather than adding an independent writer. Commit accepted events, transitions, effects, messages, memory-note/outbox records, revision, and run result together. Retain stale-revision rejection, run idempotency, and restart recovery.
3. Add migration and portable representation in `shared/validation.ts` and `shared/quest-run-replay.ts`. Validate internal consistency and references against the imported session. Portable saves are editable, so replay is not authentication. Preserve valid legacy-incomplete quest histories rather than rejecting them for missing replay evidence. Do not fabricate missing historical events.
4. In `tests/quest-storage.test.mjs`, `tests/quest-integration.test.mjs`, `tests/quest-memory-integration.test.mjs`, and `tests/server-db.test.mjs`, inject failures before and after commit. Retry the same run and assert all-or-nothing rows, one event and reward, correct outbox, stable revision, and recovery after reopen. Round-trip realistic multi-session quest-bearing saves and backups; assert template and other session remain unchanged.

**Gate:** Atomicity, isolation, v9/v10 compatibility, legacy-incomplete import, export/import, backup/restore, and documented rollback behavior pass on disposable data. Imported history is described as consistent, not authenticated.

## 9. Make quest consequences deterministic

**IDs:** 3-T3, 3-T5, 3-A1, 3-A2, 3-A3, 3-A4, 3-A5.

1. Extend `shared/quest-domain.ts` and `server/quest-turn.ts` so committed events drive objective progress, deadlines, stage exclusions, rewards, and consequences. Reject conflicting stage completions and invalid rewards before commit. Record state-backed conditional beats and reconvergence without creating a full decision tree.
2. Add rescue and robbery fixtures to `tests/quest-integration.test.mjs`. Assert generic actions create or advance appropriate hero and criminal quests without hardcoded genre rules. Add alternate domain-valid solutions and an ordinary social scene with no quest.
3. Add betrayal, abandonment, timeout, and side-switch cases. Reopen the disposable database and assert the committed consequences remain. Verify dead or absent givers are ineligible until a valid committed return event makes them eligible.
4. Repeat request IDs and inject invalid effects or rewards. Assert exclusive stages never both complete and no invalid reward, duplicate event, or duplicate reward is persisted.

**Gate:** Every named scenario has a state and reload assertion; conditional reconvergence and stage exclusion are proven independently. Offline deterministic fixtures do not prove model agency.

## 10. Ground and bound emergent proposals

**IDs:** 3-T4, 3-T7, 3-A1, 3-A4, 3-A5.

1. In `server/quest-proposals.ts` and `server/turn.ts`, accept proposals only when supported by committed action, promise, or conflict evidence. Validate target IDs, available giver, lifecycle, objective predicates, feasibility, and limits before persistence. Treat model output as a proposal, not a world event.
2. Add explicit simultaneous-quest, queued-proposal, repetition, and infeasible-objective caps using the existing domain limits in `shared/quest-domain.ts`. A social turn must not require a quest.
3. Extend `tests/quest-proposals.test.mjs` and `tests/upgrade-runtime.test.mjs` with unsupported evidence, unavailable giver, impossible target, repeated proposal, cap exhaustion, valid alternative solution, and no-proposal dialogue. Assert rejection or acceptance and the corresponding committed state.

**Gate:** Proposal and cap regressions pass offline. Live proposal coherence and agency require separately authorized model evaluation.

## Final phase gates and handoff

- **Phase 0:** 0-T1–T5 and 0-A1–A3 are covered by slices 1 and 4. Run the pending conflicting-quest fixture after slices 8–10 before closing 0-T2. Report measured, estimated, and unknown baseline values. A recorded failure is not a pass.
- **Phase 1:** 1-T1–T9 and 1-A1–A6 are covered by slices 2 and 3. Require contract, retry, atomicity, accounting, and regression evidence. Mark both live-provider smokes pending without authorization and credentials.
- **Phase 2:** 2-T1–T5 and 2-A1–A5 are covered by slices 2 and 5–7. Require start idempotency, isolation, compatibility, and browser evidence; keep provider generation pending separately.
- **Phase 3:** 3-T1–T7 and 3-A1–A7 are covered by slices 8–10. Require committed generic events, deterministic transitions, atomic recovery, portable compatibility, and session isolation. Do not claim historical replay authenticity.

Before implementing an unfamiliar subsystem, use `how` to trace its actual ownership and current callers. Use an adversarial review for contested transaction or migration designs. Apply `unslop` to changed prose and record consequential migration and compatibility decisions in the existing implementation record. Use the `Babysit` playbook only if asked to handle PR status. The implementing agent should update the relevant phase maps and product documentation with observed results, not planned outcomes.

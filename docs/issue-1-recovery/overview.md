# Issue 1 recovery plan

This plan maps the current working tree, including uncommitted work, against [issue 1](https://github.com/chndranndr/forge-world-rpg/issues/1). It is a planning snapshot, not a release claim. Preserve all existing dirty work and the user's database, including WAL, SHM, and schema-v10 receipt data. Never delete, downgrade, restore, or overwrite user data without explicit approval. Use disposable databases and loopback-only services for future checks.

## Status and evidence

DONE means the stated scope has evidence. IMPLEMENTED_UNVERIFIED means code exists but the named outcome lacks current proof. PARTIAL means some requirements are missing or unproven. NOT_IMPLEMENTED means the named capability was not found. An issue checkbox marked complete can have a narrower scope than phase acceptance. Existing test source is evidence of intended coverage, not a current pass. Historical browser and live-provider results are not current results. See [testing](testing.md) for the current failed baseline and proposed checks.

For the ordered implementation slices and closure gates for Phases 0 through 3, use the [Phase 0–3 execution plan](phase-0-3-execution.md).

## Gate order

1. **Gate 0.** Diagnose the seven current offline test failures and four recorded type errors before treating the tree as a reliable baseline. Do not blindly update assertions. Preserve the working tree and user data. Re-run targeted tests and doctor on disposable data after fixes.
2. [Phase 0](phase-0.md). Establish representative baseline, adapter inventory, compatibility and migration evidence. Baseline failures may be logged under the issue's explicit alternative, but later release acceptance still requires a passing suite.
3. [Phase 1](phase-1.md). Establish canonical validation, provider classification, bounded fallback and attempts, and atomic rejection. Provider live signoff is separate and requires credentials and explicit authorization.
4. [Phase 2](phase-2.md). Complete seed-to-session evidence and atomic request-id-based session-start idempotency. The v10 table alone is not a receipt implementation. Offline work can proceed while live signoff is pending.
5. [Phase 3](phase-3.md). Establish generic committed events, deterministic quest safety, atomicity, and migration. Director integration and quest-derived memory require reliable committed event contracts.
6. [Phase 4](phase-4.md) and [Phase 5](phase-5.md). Build a bounded non-authoritative Director and scoped, rebuildable hierarchical memory. Memory can be developed independently of Director after its source and privacy contracts are stable. Cross-Director privacy signoff needs both.
7. [Phase 6](phase-6.md). Select required context and measure the resulting models and all maintenance calls. Independent policy and fixture work can start earlier; full benchmark acceptance needs the completed pipeline.
8. [Phase 7](phase-7.md). Verify user journeys, journal and recap against authoritative state and prior workflows. Desktop/mobile and provider-backed signoff remain separate gates.
9. [Phase 8](phase-8.md). Run release regressions, realistic migration and restore, authorized provider and browser checks, and publish a matched benchmark. Do not advance dependent acceptance on historical or fixture-only evidence.

Portable editable saves provide replay consistency, not authentication. Valid legacy-incomplete quest history must remain supported. Resolve discrepancies with evidence; do not treat incomplete history as proof of tampering.

## Starting points and boundaries

Follow seed input through `src/components/CreateWorld.tsx`, `src/world-drafts.ts`, `server/world-seed.ts`, and session creation in `server/main.ts`. Follow a turn through `server/agent/context.ts`, `server/agent/harness.ts`, `server/agent/runtime.ts`, `shared/engine.ts`, `server/turn.ts`, and `server/db.ts`. Quest and memory starting points are `shared/quest-domain.ts`, `server/quest-proposals.ts`, and `server/quest-storage.ts`.

Keep SQLite as source of truth, model output as proposals, session and NPC visibility isolated, and free text available. Do not add a new agent framework, mandatory vector database, or Python subprocess without separate justification. Use the `how` skill before changing unfamiliar subsystems, `typescript-best-practices` for TypeScript, `interrogate` for contested designs, and `unslop` for prose. Keep a decision trail for migration and acceptance decisions. Use Babysit only for a requested PR-status task.

Future safe offline commands and their limits are in [testing](testing.md). Never make a paid provider call without explicit authorization. Live provider quality and browser usability require separate signoff, not a substituted fixture.

## Issue checkbox reconciliation

As of 2026-12-07, every Phase 2 and Phase 3 box in issue 1 is checked. The rows in [Phase 2](phase-2.md) and [Phase 3](phase-3.md) still report PARTIAL, and the phase files hold the more specific evidence. The checks were not removed. The gaps below are the strongest reasons to treat these boxes as unaccepted:

- 3-T4: closed offline on 2026-12-07 by evidence grounding. Proposals must quote this turn's committed player action (see [Phase 3](phase-3.md)). This is evidence citation, not semantic entailment, and live coherence is unverified. Proposal prose privacy was already closed by construction. An earlier version of this list wrongly called it an open privacy defect.
- 3-T2: closed offline on 2026-12-07. The earlier wording here ("no grounding for actions, promises or conflicts that do not come from an NPC") mixed it up with 3-T4, which already lets a player-origin action ground a quest. 3-T2 is the event ledger: each committed run's world event (v2) now records typed outcomes derived from the committed state diff, with player or system visibility. Promises and conflicts are not separate event types, and the actor is always the player (see [Phase 3](phase-3.md)).
- 3-T5: closed offline on 2026-12-07 with a test, no code change. Director beats (Phase 4) are modelled apart from quest stages; a runtime test now links quest branches and beats (see [Phase 3](phase-3.md)).
- 2-T3: closed offline on 2026-12-08. A seed can now propose bounded attributes, resources and starting items that become ordinary definitions (see [Phase 2](phase-2.md)). Lorebooks stay external pack refs. Live coherence of proposed stats is unverified.
- 3-A7: closed offline on 2026-12-08. Refusal and failed-migration rollback are tested, and rollback was proven once with the real v12 binary (see [Phase 3](phase-3.md)). No v10 binary exists in git history. Since 2026-12-08 the first open of an older file copies it to `<db>.pre-v<N>.sqlite` before migrating, so rollback no longer depends on the user taking a backup first.

Phase 4 and 5 boxes were checked only where the row is IMPLEMENTED_OFFLINE, the cited test file passed on 2026-12-07, and the criterion does not need real-model behaviour or live measurement.

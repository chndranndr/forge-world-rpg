# Testing and evidence

[Overview](overview.md)

## Current baseline

The parent ran `npm.cmd test` with inherited `FWORLD_AI_KEY_*` and `FWORLD_AI_REASONING` removed in the child process only. Result: 340 tests, 333 passed, seven failed. Two failures in `tests/agent.test.mjs` assert context size or limits after the narrator contract added approximately 12,230 characters. One in `tests/upgrade-api.test.mjs` expects schema 9 but observes 10. Four in `tests/upgrade-storage.test.mjs` expect schema 8 but observe 10. These may be stale assertions or regressions. Inspect each assertion and actual contract before changing either.

The latest prior `npm.cmd run doctor` stopped on four TypeScript errors at `shared/validation.ts:2770-2771,2898-2899`, before tests or build. No browser or provider verification occurred in this run. The phase maps are read-only code assessments; cited test files and historical runs are not current passing results.

## Future offline checks

Run only against disposable fixtures and databases. Preserve inherited environment outside the test process and do not point test tools at the user's database. These are proposed commands, not checks performed for this documentation.

- `npm.cmd run doctor` for typecheck, tests, and build after diagnosis.
- `node --test tests/upgrade-baseline.test.mjs tests/adapter-structured-output-probe.test.mjs` for baseline and adapter fixtures.
- `node --test tests/agent.test.mjs tests/agent-framework.test.mjs` for narrator and tool fixtures.
- `node --test tests/story-seed.test.mjs tests/ai-profiles.test.mjs` for seed and profile fixtures.
- `node --test --test-concurrency=1 tests/quest-domain.test.mjs tests/quest-proposals.test.mjs tests/quest-integration.test.mjs tests/quest-memory-integration.test.mjs tests/upgrade-runtime.test.mjs` for quest and runtime fixtures.
- `node --test --test-concurrency=1 tests/server-db.test.mjs tests/quest-storage.test.mjs tests/upgrade-storage.test.mjs tests/server-api.test.mjs tests/upgrade-api.test.mjs` for persistence and API fixtures.

Add focused failing cases before each fix. Check current assertions, migration behavior, and contract semantics rather than changing version numbers mechanically. For each new phase slice, use the row-specific falsifiable checks in the phase file, then run applicable targeted tests and doctor before acceptance.

## Separate evidence classes

Offline fixtures prove specified deterministic behavior, not model quality or remote provider capability. A disposable browser smoke proves the exercised UI path, viewport, and data only. Current Gemini-direct and OpenRouter checks require credentials and explicit authorization; report unavailable checks as pending. Never make an unapproved paid call. A same-provider/model benchmark must include every attempt, failed request, repair, seed, Director and memory maintenance call, sample size, usage, dated tariffs or unknown cost, p50/p95 latency, validity, recall, quest correctness, and a qualitative continuity rubric. Compare like workloads and report tradeoffs rather than infer savings from fixture tokens.

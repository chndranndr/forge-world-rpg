import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createServer } from "vite";

let vite;
let storage;
let databaseApi;
let questDomain;
let validationApi;

test.before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  [storage, databaseApi, questDomain, validationApi] = await Promise.all([
    vite.ssrLoadModule("/server/quest-storage.ts"),
    vite.ssrLoadModule("/server/db.ts"),
    vite.ssrLoadModule("/shared/quest-domain.ts"),
    vite.ssrLoadModule("/shared/validation.ts"),
  ]);
});

test.after(async () => {
  await vite?.close();
});

const references = {
  npcIds: [],
  itemIds: [],
  attributeIds: [],
  resourceIds: [],
  relationshipIds: [],
  locationIds: [],
  factIds: [],
  flagIds: ["gate-open"],
  questIds: ["quest-1"],
};

function withDb(t) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE sessions (id TEXT PRIMARY KEY) STRICT;
    INSERT INTO sessions (id) VALUES ('session-1'), ('session-2'), ('source-session'), ('target-session'), ('another-session');
  `);
  storage.ensureQuestStorage(db);
  t.after(() => db.close());
  return db;
}

function event(eventId, sequence) {
  return {
    type: "state_committed",
    source: "canonical-state",
    eventId,
    sequence,
    turnCount: sequence,
  };
}

function outbox(eventId, sequence, id = `outbox-${eventId}`) {
  return {
    id,
    eventId,
    questId: "quest-1",
    kind: "reward",
    sequence,
    effects: [{ type: "flag", flagId: "gate-open", value: true }],
  };
}

function memoryNote(eventId, sequence, overrides = {}) {
  const transition = { kind: "accepted" };
  return {
    id: JSON.stringify([eventId, "quest-1", "accepted", null, null]),
    eventId,
    runId: "run-1",
    revision: 3,
    actor: "player",
    sequence,
    visibility: "public",
    knownBy: [],
    occurredAt: "2026-10-29T12:00:00.000Z",
    questId: "quest-1",
    transition,
    content: "Quest quest-1 was accepted.",
    ...overrides,
  };
}

function append(
  db,
  sessionId,
  eventRecords,
  overrides = {},
  trustedReferences = references,
) {
  storage.appendQuestRecords(
    db,
    {
      sessionId,
      runId: "run-1",
      revision: 3,
      actor: "player",
      visibility: "public",
      knownBy: [],
      occurredAt: "2026-10-29T12:00:00.000Z",
      eventRecords,
      outboxRecords: [],
      memoryNotes: [],
      ...overrides,
    },
    trustedReferences,
  );
}

test("creates storage schema idempotently with append-only quest tables", (t) => {
  const db = withDb(t);
  storage.ensureQuestStorage(db);
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('quest_events','quest_outbox','quest_memory_notes') ORDER BY name",
    )
    .all();
  assert.deepEqual(
    tables.map((row) => row.name),
    ["quest_events", "quest_memory_notes", "quest_outbox"],
  );
  const note = memoryNote("event-1", 1);
  append(db, "session-1", [event("event-1", 1)], {
    outboxRecords: [outbox("event-1", 1)],
    memoryNotes: [note],
  });
  assert.throws(
    () => db.prepare("UPDATE quest_memory_notes SET note_json = '{}'").run(),
    /immutable/,
  );
  assert.throws(
    () => db.prepare("DELETE FROM quest_memory_notes").run(),
    /cannot be pruned/,
  );
  assert.throws(
    () => db.prepare("UPDATE quest_events SET actor = 'other'").run(),
    /append-only/,
  );
  assert.throws(
    () => db.prepare("DELETE FROM quest_outbox").run(),
    /cannot be pruned/,
  );
});

test("deleting a session cascades only its events, outbox, and memory notes", (t) => {
  const db = withDb(t);
  append(db, "session-1", [event("event-1", 1)], {
    outboxRecords: [outbox("event-1", 1)],
    memoryNotes: [memoryNote("event-1", 1)],
  });
  append(db, "session-2", [event("event-2", 1)], {
    outboxRecords: [outbox("event-2", 1)],
    memoryNotes: [memoryNote("event-2", 1)],
  });
  db.exec("BEGIN");
  db.prepare("DELETE FROM sessions WHERE id = ?").run("session-1");
  db.exec("ROLLBACK");
  const restored = storage.exportQuestRecords(db, "session-1");
  assert.equal(restored.events[0].eventRecord.eventId, "event-1");
  assert.equal(restored.outboxRecords[0].eventId, "event-1");
  assert.equal(restored.memoryNotes[0].eventId, "event-1");
  db.prepare("DELETE FROM sessions WHERE id = ?").run("session-1");
  assert.deepEqual(storage.exportQuestRecords(db, "session-1"), {
    version: 1,
    events: [],
    outboxRecords: [],
    memoryNotes: [],
  });
  const remaining = storage.exportQuestRecords(db, "session-2");
  assert.equal(remaining.events[0].eventRecord.eventId, "event-2");
  assert.equal(remaining.outboxRecords[0].eventId, "event-2");
  assert.equal(remaining.memoryNotes[0].eventId, "event-2");
});

test("append uses the caller transaction and rollback removes events and notes together", (t) => {
  const db = withDb(t);
  db.exec("BEGIN IMMEDIATE");
  append(db, "session-1", [event("event-1", 1)], {
    outboxRecords: [outbox("event-1", 1)],
    memoryNotes: [memoryNote("event-1", 1)],
  });
  assert.equal(storage.exportQuestRecords(db, "session-1").events.length, 1);
  assert.equal(
    storage.exportQuestRecords(db, "session-1").outboxRecords.length,
    1,
  );
  assert.equal(
    storage.exportQuestRecords(db, "session-1").memoryNotes.length,
    1,
  );
  db.exec("ROLLBACK");
  assert.deepEqual(storage.exportQuestRecords(db, "session-1"), {
    version: 1,
    events: [],
    outboxRecords: [],
    memoryNotes: [],
  });
});

test("same-run replay is idempotent and mismatched duplicate event data fails", (t) => {
  const db = withDb(t);
  const record = event("event-1", 1);
  const extras = {
    outboxRecords: [outbox("event-1", 1)],
    memoryNotes: [memoryNote("event-1", 1)],
  };
  append(db, "session-1", [record], extras);
  const first = storage.exportQuestRecords(db, "session-1");
  append(db, "session-1", [record], extras);
  assert.deepEqual(storage.exportQuestRecords(db, "session-1"), first);

  assert.throws(
    () =>
      append(db, "session-1", [record], {
        ...extras,
        runId: "run-other",
        memoryNotes: [memoryNote("event-1", 1, { runId: "run-other" })],
      }),
    /conflicts/,
  );
  assert.throws(
    () =>
      append(db, "session-1", [{ ...record, sequence: 2 }], {
        outboxRecords: [outbox("event-1", 2)],
        memoryNotes: [memoryNote("event-1", 2)],
      }),
    /conflicts/,
  );
  assert.throws(
    () => append(db, "session-1", [record], { ...extras, outboxRecords: [] }),
    /outbox replay/,
  );
  assert.throws(
    () =>
      append(db, "session-1", [record], {
        outboxRecords: extras.outboxRecords,
      }),
    /memory note replay/,
  );
  assert.deepEqual(storage.exportQuestRecords(db, "session-1"), first);
});

test("event IDs and sequences are scoped to a session", (t) => {
  const db = withDb(t);
  append(db, "session-1", [event("event-1", 1)]);
  append(db, "session-2", [event("event-1", 1)]);
  assert.equal(storage.exportQuestRecords(db, "session-1").events.length, 1);
  assert.equal(storage.exportQuestRecords(db, "session-2").events.length, 1);
  assert.equal(
    storage.listQuestRecords(db, { sessionId: "session-1", audience: "player" })
      .length,
    1,
  );
});

test("session and run identifiers use the existing database limits", (t) => {
  const db = withDb(t);
  const sessionId = "session-" + "s".repeat(180);
  const runId = "run-" + "r".repeat(180);
  db.prepare("INSERT INTO sessions (id) VALUES (?)").run(sessionId);
  append(db, sessionId, [event("event-1", 1)], { runId });
  assert.equal(
    storage.exportQuestRecords(db, sessionId).events[0].runId,
    runId,
  );
});

test("stored rewards retain legacy Unicode resource references", (t) => {
  const db = withDb(t);
  const reward = {
    ...outbox("event-1", 1),
    effects: [
      { type: "resource", targetId: "生命力", operation: "add", value: 1 },
    ],
  };
  append(
    db,
    "session-1",
    [event("event-1", 1)],
    { outboxRecords: [reward] },
    { ...references, resourceIds: ["生命力"] },
  );
  assert.deepEqual(
    storage.exportQuestRecords(db, "session-1").outboxRecords[0],
    reward,
  );
});

test("player visibility is filtered before pagination and raw canonical sequences stay private", (t) => {
  const db = withDb(t);
  append(db, "session-1", [event("public-1", 10)]);
  append(db, "session-1", [event("npc-only", 20)], {
    runId: "run-2",
    visibility: "private",
    knownBy: ["npc-a"],
  });
  append(db, "session-1", [event("player-private", 30)], {
    runId: "run-3",
    visibility: "private",
    knownBy: ["player"],
    outboxRecords: [outbox("player-private", 30)],
  });
  append(db, "session-1", [event("public-2", 40)], { runId: "run-4" });

  const firstPage = storage.listQuestRecords(db, {
    sessionId: "session-1",
    audience: "player",
    limit: 2,
  });
  assert.deepEqual(
    firstPage.map((entry) => entry.eventRecord.eventId),
    ["public-1", "player-private"],
  );
  assert.deepEqual(
    firstPage.map((entry) => entry.cursor),
    [1, 2],
  );
  assert.deepEqual(
    firstPage.map((entry) => entry.eventRecord.sequence),
    [1, 2],
  );
  assert.equal("knownBy" in firstPage[1], false);
  assert.equal("runId" in firstPage[1], false);
  assert.equal(JSON.stringify(firstPage).includes("gate-open"), false);

  const secondPage = storage.listQuestRecords(db, {
    sessionId: "session-1",
    audience: "player",
    after: 2,
    limit: 2,
  });
  assert.deepEqual(
    secondPage.map((entry) => entry.eventRecord.eventId),
    ["public-2"],
  );
  assert.deepEqual(
    secondPage.map((entry) => entry.cursor),
    [3],
  );
  assert.equal(
    JSON.stringify([...firstPage, ...secondPage]).includes('"sequence":30'),
    false,
  );
});

test("export and import preserve private events and outbox while remapping only session identity", (t) => {
  const db = withDb(t);
  append(db, "source-session", [event("event-1", 1)]);
  append(db, "source-session", [event("event-2", 2)], {
    runId: "run-2",
    revision: 4,
    actor: "npc-a",
    visibility: "private",
    knownBy: ["npc-a"],
    occurredAt: "2026-10-29T12:01:00.000Z",
    outboxRecords: [outbox("event-2", 2)],
    memoryNotes: [
      memoryNote("event-2", 2, {
        runId: "run-2",
        revision: 4,
        actor: "npc-a",
        visibility: "private",
        knownBy: ["npc-a"],
        occurredAt: "2026-10-29T12:01:00.000Z",
      }),
    ],
  });
  const records = storage.exportQuestRecords(db, "source-session");
  assert.deepEqual(
    records.memoryNotes[0],
    memoryNote("event-2", 2, {
      runId: "run-2",
      revision: 4,
      actor: "npc-a",
      visibility: "private",
      knownBy: ["npc-a"],
      occurredAt: "2026-10-29T12:01:00.000Z",
    }),
  );
  storage.importQuestRecords(db, "target-session", records, references);
  assert.deepEqual(storage.exportQuestRecords(db, "target-session"), records);
  storage.importQuestRecords(db, "target-session", records, references);
  assert.deepEqual(storage.exportQuestRecords(db, "target-session"), records);
  assert.deepEqual(
    storage
      .listQuestRecords(db, { sessionId: "target-session", audience: "player" })
      .map((entry) => entry.eventRecord.eventId),
    ["event-1"],
  );
  assert.throws(
    () =>
      storage.importQuestRecords(db, "another-session", records, {
        ...references,
        questIds: [],
      }),
    (error) => error.code === "INVALID_REFERENCE",
  );
  assert.deepEqual(storage.exportQuestRecords(db, "another-session"), {
    version: 1,
    events: [],
    outboxRecords: [],
    memoryNotes: [],
  });

  const invalid = structuredClone(records);
  invalid.events[0].sessionId = "untrusted-session";
  assert.throws(
    () =>
      storage.importQuestRecords(db, "another-session", invalid, references),
    /unsupported field/,
  );
  assert.deepEqual(storage.exportQuestRecords(db, "another-session"), {
    version: 1,
    events: [],
    outboxRecords: [],
    memoryNotes: [],
  });
});

test("rejects invalid metadata and domain payloads at the boundary", (t) => {
  const db = withDb(t);
  assert.throws(
    () =>
      storage.importQuestRecords(db, "session-1", {
        version: 1,
        events: [],
        outboxRecords: [],
      }),
    /references are required/,
  );
  assert.throws(
    () => append(db, " bad session ", [event("event-1", 1)]),
    /valid identifier/,
  );
  assert.throws(
    () =>
      append(db, "session-1", [event("event-1", 1)], { visibility: "secret" }),
    /visibility/,
  );
  assert.throws(
    () =>
      append(db, "session-1", [{ ...event("event-1", 1), untrusted: true }]),
    /unsupported/,
  );
  assert.deepEqual(storage.exportQuestRecords(db, "session-1"), {
    version: 1,
    events: [],
    outboxRecords: [],
    memoryNotes: [],
  });
});

test("storage rejects rewards outside the session catalog without writing events", (t) => {
  const db = withDb(t);
  const invalid = { ...outbox("event-1", 1), questId: "unknown" };
  assert.throws(
    () =>
      append(db, "session-1", [event("event-1", 1)], {
        outboxRecords: [invalid],
      }),
    (error) => error.code === "INVALID_REFERENCE",
  );
  assert.deepEqual(storage.exportQuestRecords(db, "session-1"), {
    version: 1,
    events: [],
    outboxRecords: [],
    memoryNotes: [],
  });
});

function buildLegacyPortableFixtures() {
  const sessionId = "legacy-quest-session";
  const game = {
    id: "legacy-quest-game",
    title: "Harbor Legacy",
    scenario: {
      setting: "Harbor town",
      startingSituation: "The gate is locked.",
    },
    attributes: [],
    resources: [{ id: "yen", name: "Yen", min: 0, max: 500, initialValue: 50 }],
    relationships: [],
    items: [],
    player: { name: "Ren", attributes: {}, resources: {} },
    npcs: [],
    startingInventory: [],
    worldMap: {
      locations: [{ id: "harbor", name: "Harbor", aliases: [], npcIds: [] }],
      connections: [],
      flags: { "gate-open": false },
    },
    startingLocationId: "harbor",
    questCatalog: {
      version: 1,
      revision: 1,
      quests: [
        {
          version: 1,
          revision: 1,
          id: "open-gate",
          title: "Open the harbor gate",
          prerequisites: [],
          excludesQuestIds: [],
          stages: [
            {
              id: "unlock",
              title: "Unlock gate",
              objectives: [
                {
                  id: "flag-open",
                  description: "Open the gate.",
                  condition: {
                    kind: "flag",
                    flagId: "gate-open",
                    equals: true,
                  },
                },
              ],
            },
          ],
          completion: { mode: "all", stageIds: ["unlock"] },
          rewards: [
            { type: "resource", targetId: "yen", operation: "add", value: 25 },
          ],
          consequences: { failure: [], abandon: [] },
          provenance: { kind: "authored", sourceId: "legacy-quest-game" },
        },
      ],
    },
    updatedAt: "2026-10-29T12:00:00.000Z",
  };
  const baseState = {
    attributes: {},
    resources: { yen: 50 },
    inventory: [],
    relationships: [],
    facts: [],
    world: {
      location: "Harbor",
      locationId: "harbor",
      time: "Dusk",
      scene: "By the locked gate.",
      activeCharacters: ["player"],
      flags: { "gate-open": false },
    },
  };
  const openedState = structuredClone(baseState);
  openedState.world.flags["gate-open"] = true;
  const finalState = structuredClone(openedState);
  finalState.resources.yen = 75;

  const initialSnapshot = questDomain.createQuestSessionState({
    sessionId,
    catalog: game.questCatalog,
    context: questDomain.createQuestRuntimeContext({
      sessionId,
      sequence: 0,
      turnCount: 0,
      game,
      state: baseState,
    }),
  });
  // Legacy v1 saves had turnCount == sequence (no separate turnCount field).
  const step1 = questDomain.reduceQuestSession(
    initialSnapshot,
    {
      type: "command",
      source: "player",
      eventId: "legacy-accept-event",
      sequence: 1,
      turnCount: 1,
      command: { type: "accept", questId: "open-gate" },
    },
    questDomain.createQuestRuntimeContext({
      sessionId,
      sequence: 1,
      turnCount: 1,
      game,
      state: baseState,
      questIds: ["open-gate"],
    }),
  );
  const step2 = questDomain.reduceQuestSession(
    step1.session,
    {
      type: "state_committed",
      source: "canonical-state",
      eventId: "legacy-complete-event",
      sequence: 2,
      turnCount: 2,
    },
    questDomain.createQuestRuntimeContext({
      sessionId,
      sequence: 2,
      turnCount: 2,
      game,
      state: openedState,
      questIds: ["open-gate"],
    }),
  );

  const occurredAt = "2026-10-29T12:00:01.000Z";
  const events = [
    {
      eventRecord: step1.eventRecord,
      runId: "legacy-run-1",
      revision: 2,
      actor: "player",
      visibility: "private",
      knownBy: ["player"],
      occurredAt,
    },
    {
      eventRecord: step2.eventRecord,
      runId: "legacy-run-2",
      revision: 3,
      actor: "player",
      visibility: "private",
      knownBy: ["player"],
      occurredAt,
    },
  ];
  const outboxRecords = [...step1.outboxRecords, ...step2.outboxRecords];
  const memoryNotes = [
    ...validationApi.deriveQuestMemoryNotes({
      before: initialSnapshot,
      after: step1.session,
      event: step1.eventRecord,
      runId: "legacy-run-1",
      revision: 2,
      actor: "player",
      visibility: "private",
      knownBy: ["player"],
      occurredAt,
    }),
    ...validationApi.deriveQuestMemoryNotes({
      before: step1.session,
      after: step2.session,
      event: step2.eventRecord,
      runId: "legacy-run-2",
      revision: 3,
      actor: "player",
      visibility: "private",
      knownBy: ["player"],
      occurredAt,
    }),
  ];

  const toV1Snapshot = (snapshot) => {
    const v1 = structuredClone(snapshot);
    v1.version = 1;
    delete v1.turnCount;
    for (const progress of v1.progress) {
      delete progress.acceptedAtTurn;
    }
    return v1;
  };

  const inlineReplayEvidence = [
    {
      version: 1,
      runId: "legacy-run-1",
      revision: 2,
      beforeSnapshot: toV1Snapshot(initialSnapshot),
      evaluationStates: [{ sequence: 1, state: baseState }],
      definitionSnapshot: game,
    },
    {
      version: 1,
      runId: "legacy-run-2",
      revision: 3,
      beforeSnapshot: toV1Snapshot(step1.session),
      evaluationStates: [{ sequence: 2, state: openedState }],
      definitionSnapshot: game,
    },
  ];
  const indexedReplayEvidence = inlineReplayEvidence.map(
    ({ definitionSnapshot: _ignored, ...entry }) => ({
      ...entry,
      definitionIndex: 0,
    }),
  );

  const baseBundle = {
    format: "fworld-save",
    version: 3,
    exportedAt: "2026-10-29T12:05:00.000Z",
    game,
    session: {
      id: sessionId,
      gameId: game.id,
      definitionSnapshot: game,
      worldMap: structuredClone(game.worldMap),
      state: finalState,
      ai: {
        provider: "gemini",
        model: "gemini-2.5-flash",
        systemPrompt: "Narrate faithfully.",
      },
      nextSequence: 2,
      updatedAt: occurredAt,
    },
    messages: [
      {
        id: "legacy-msg-1",
        sessionId,
        turnId: "legacy-run-1",
        sequence: 0,
        role: "NARRATOR",
        content: "You resolve to open the gate.",
        createdAt: occurredAt,
      },
      {
        id: "legacy-msg-2",
        sessionId,
        turnId: "legacy-run-2",
        sequence: 1,
        role: "NARRATOR",
        content: "The harbor gate swings wide.",
        createdAt: occurredAt,
      },
    ],
  };

  return {
    baseBundle,
    finalSnapshot: step2.session,
    v1Snapshot: toV1Snapshot(step2.session),
    events,
    outboxRecords,
    memoryNotes,
    game,
    inlineReplayEvidence,
    indexedReplayEvidence,
  };
}

test("PortableQuestSave v1-v4 legacy bundles validate, import into SQLite, and reject malformed shapes", (t) => {
  const fixture = buildLegacyPortableFixtures();
  const directory = mkdtempSync(join(tmpdir(), "fworld-legacy-quest-save-"));
  const db = new databaseApi.GameDatabase(join(directory, "runtime.sqlite"));
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const makeBundle = (quest) => ({
    ...structuredClone(fixture.baseBundle),
    quest,
  });

  const bundleV1 = makeBundle({
    version: 1,
    snapshot: fixture.v1Snapshot,
    records: {
      version: 1,
      events: fixture.events,
      outboxRecords: fixture.outboxRecords,
    },
    replayCoverage: "complete",
    replayEvidence: fixture.inlineReplayEvidence,
  });
  const bundleV2 = makeBundle({
    version: 2,
    snapshot: fixture.finalSnapshot,
    records: {
      version: 1,
      events: fixture.events,
      outboxRecords: fixture.outboxRecords,
      memoryNotes: fixture.memoryNotes,
    },
    replayCoverage: "legacy-incomplete",
    replayEvidence: fixture.inlineReplayEvidence,
  });
  const bundleV3 = makeBundle({
    version: 3,
    snapshot: fixture.finalSnapshot,
    records: {
      version: 1,
      events: fixture.events,
      outboxRecords: fixture.outboxRecords,
      memoryNotes: fixture.memoryNotes,
    },
    replayCoverage: "legacy-incomplete",
    definitionSnapshots: [fixture.game],
    replayEvidence: fixture.indexedReplayEvidence,
  });
  const bundleV4 = makeBundle({
    version: 4,
    snapshot: fixture.finalSnapshot,
    records: {
      version: 1,
      events: fixture.events,
      outboxRecords: fixture.outboxRecords,
      memoryNotes: fixture.memoryNotes,
    },
    replayCoverage: "legacy-incomplete",
    npcLifecycleCoverage: "legacy-incomplete",
    definitionSnapshots: [fixture.game],
    replayEvidence: fixture.indexedReplayEvidence,
  });

  for (const [label, bundle] of [
    ["v1", bundleV1],
    ["v2", bundleV2],
    ["v3", bundleV3],
    ["v4", bundleV4],
  ]) {
    const validated = validationApi.validateExportBundle(bundle);
    assert.equal(validated.quest.version, 5, label);
    assert.equal(validated.quest.replayCoverage, "legacy-incomplete", label);
    assert.equal(
      validated.quest.npcLifecycleCoverage,
      "legacy-incomplete",
      label,
    );
    assert.equal(validated.quest.records.memoryNotes.length, 4, label);
    assert.equal(validated.quest.definitionSnapshots.length, 1, label);

    const imported = db.importSave(bundle);
    const restoredSession = db.getSession(imported.sessionId);
    const restoredQuest = db.getQuestSessionState(imported.sessionId);
    assert.equal(restoredSession.state.resources.yen, 75, label);
    assert.equal(restoredSession.state.world.flags["gate-open"], true, label);
    assert.equal(restoredQuest.progress[0].status, "completed", label);
    assert.equal(restoredQuest.turnCount, 2, label);

    const reexported = db.exportSave(imported.sessionId);
    assert.equal(reexported.version, 3, label);
    assert.equal(reexported.quest.version, 5, label);
    assert.deepEqual(
      reexported.quest.records.memoryNotes,
      validated.quest.records.memoryNotes,
      label,
    );
    assert.equal(reexported.quest.records.outboxRecords.length, 1, label);
  }

  // Reject mismatched version-specific fields across v1-v4.
  const invalidCases = [
    () => {
      const bad = structuredClone(bundleV1);
      bad.quest.records.memoryNotes = fixture.memoryNotes;
      return bad;
    },
    () => {
      const bad = structuredClone(bundleV1);
      bad.quest.definitionSnapshots = [fixture.game];
      return bad;
    },
    () => {
      const bad = structuredClone(bundleV2);
      delete bad.quest.records.memoryNotes;
      return bad;
    },
    () => {
      const bad = structuredClone(bundleV2);
      bad.quest.records.memoryNotes[0].content = "Tampered note";
      return bad;
    },
    () => {
      const bad = structuredClone(bundleV3);
      bad.quest.npcLifecycleCoverage = "legacy-incomplete";
      return bad;
    },
    () => {
      const bad = structuredClone(bundleV3);
      bad.quest.definitionSnapshots.push({
        ...structuredClone(fixture.game),
        title: "Unused snapshot",
      });
      return bad;
    },
    () => {
      const bad = structuredClone(bundleV4);
      delete bad.quest.npcLifecycleCoverage;
      return bad;
    },
    () => {
      const bad = structuredClone(bundleV4);
      bad.quest.replayEvidence[0] = {
        version: 2,
        runId: "legacy-run-1",
        revision: 2,
        firstSequence: 1,
        beforeSnapshot: fixture.v1Snapshot,
        actionState: fixture.baseBundle.session.state,
        runMessageIds: ["legacy-msg-1"],
        definitionIndex: 0,
      };
      return bad;
    },
  ];
  for (const buildInvalid of invalidCases) {
    assert.throws(
      () => validationApi.validateExportBundle(buildInvalid()),
      validationApi.ImportError,
    );
  }
});

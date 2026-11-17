import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createServer } from "vite";

let vite;
let storage;

test.before(async () => {
  vite = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
  });
  storage = await vite.ssrLoadModule("/server/quest-storage.ts");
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

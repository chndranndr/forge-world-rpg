import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createServer } from "vite";

let vite;
let questDomain;
let api;
let engine;

test.before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  api = await vite.ssrLoadModule("/server/db.ts");
  questDomain = await vite.ssrLoadModule("/shared/quest-domain.ts");
  engine = await vite.ssrLoadModule("/shared/engine.ts");
});

test.after(async () => {
  await vite?.close();
});

function withDb(t) {
  const directory = mkdtempSync(join(tmpdir(), "fworld-sqlite-"));
  const databasePath = join(directory, "fworld.sqlite");
  const db = new api.GameDatabase(databasePath);
  const instances = [db];
  t.after(() => {
    for (const instance of instances) instance.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    db,
    directory,
    databasePath,
    track: (instance) => instances.push(instance),
  };
}

function definition(id = "game-1") {
  return {
    id,
    title: "Lantern Cafe",
    scenario: { setting: "Kamakura", startingSituation: "Rain at the harbor." },
    attributes: [{ id: "wit", name: "Wit", min: 0, max: 10, defaultValue: 4 }],
    resources: [
      { id: "yen", name: "Yen", min: 0, max: 1000, initialValue: 100 },
    ],
    relationships: [
      { id: "trust", name: "Trust", min: -10, max: 10, defaultValue: 0 },
    ],
    items: [
      {
        id: "lantern",
        name: "Lantern",
        stackable: false,
        consumable: false,
        effects: [],
        tags: ["light"],
      },
    ],
    player: { name: "Ren", attributes: {}, resources: {} },
    npcs: [
      {
        id: "aiko",
        name: "Aiko",
        personality: ["quiet"],
        goals: ["find the lighthouse keeper"],
        privateKnowledge: ["The lighthouse door is hidden."],
        initialRelationships: { trust: 2 },
      },
    ],
    startingInventory: [{ itemId: "lantern", quantity: 1 }],
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}
function authoredQuestCatalog() {
  return {
    version: 1,
    revision: 1,
    quests: [
      {
        version: 1,
        revision: 1,
        id: "lighthouse-keeper",
        title: "Find the keeper",
        prerequisites: [],
        excludesQuestIds: [],
        stages: [
          {
            id: "speak-to-aiko",
            title: "Speak with Aiko",
            objectives: [
              {
                id: "talk",
                description: "Talk to Aiko.",
                condition: { kind: "dialogue_with_npc", npcId: "aiko" },
              },
            ],
          },
        ],
        completion: { mode: "all", stageIds: ["speak-to-aiko"] },
        rewards: [],
        consequences: { failure: [], abandon: [] },
        provenance: { kind: "authored", sourceId: "lantern-cafe" },
      },
    ],
  };
}

const ai = { provider: "gemini", model: "gemini-test" };

function message(
  sessionId,
  sequence,
  content,
  id = `message-${sessionId}-${sequence}`,
) {
  return {
    id,
    sessionId,
    turnId: "request-1",
    sequence,
    role: "NARRATOR",
    content,
    createdAt: "2026-10-01T00:00:01.000Z",
  };
}
function questCommit(
  db,
  sessionId,
  requestId,
  actionState = db.getSession(sessionId).state,
) {
  const previous = db.getQuestSessionState(sessionId);
  const sequence = previous.lastSequence + 1;
  const turnCount = previous.turnCount + 1;
  return {
    snapshot: { ...previous, lastSequence: sequence, turnCount },
    actionState,
    actor: "narrator",
    visibility: "private",
    knownBy: [],
    occurredAt: "2026-10-01T00:00:02.000Z",
    eventRecords: [
      {
        type: "state_committed",
        source: "canonical-state",
        eventId: `quest-event-${requestId}`,
        sequence,
        turnCount,
      },
    ],
    outboxRecords: [],
  };
}
function linkedQuestBatch(
  session,
  previous,
  playerMessageId,
  actionEventId,
  condition = { kind: "attribute", id: "wit", operator: "gte", value: 1 },
) {
  const state = structuredClone(session.state);
  state.world.npcLifecycle = { aiko: "dead" };
  state.world.activeCharacters = ["player"];
  let snapshot = previous;
  const eventRecords = [];
  const outboxRecords = [];
  const turnCount = previous.turnCount + 1;
  const append = (event) => {
    const sequence = snapshot.lastSequence + 1;
    const reduction = questDomain.reduceQuestSession(
      snapshot,
      { ...event, sequence, turnCount },
      questDomain.createQuestRuntimeContext({
        sessionId: session.id,
        sequence,
        turnCount,
        game: session.definitionSnapshot,
        state,
        questIds: snapshot.definitions.map(({ id }) => id),
      }),
    );
    snapshot = reduction.session;
    eventRecords.push(reduction.eventRecord);
    outboxRecords.push(...reduction.outboxRecords);
  };
  const rootEventId = `state-${session.id}`;
  append({
    type: "state_committed",
    source: "canonical-state",
    eventId: rootEventId,
    playerMessageId,
    npcLifecycleCoverage: "complete",
  });
  append({
    type: "npc_lifecycle_changed",
    source: "canonical-state",
    eventId: `lifecycle-${session.id}`,
    parentEventId: rootEventId,
    effectIndex: 2,
    npcId: "aiko",
    from: "alive",
    to: "dead",
  });
  append({
    type: "proposal",
    source: "validated-proposal",
    eventId: `proposal-${session.id}`,
    actionEventId: actionEventId ?? rootEventId,
    definition: {
      version: 1,
      revision: 1,
      id: `quest-${session.id}`,
      title: "Find the signal",
      prerequisites: [],
      excludesQuestIds: [],
      stages: [
        {
          id: `stage-${session.id}`,
          title: "Check the signal",
          objectives: [
            {
              id: `objective-${session.id}`,
              description: "Check the signal.",
              condition,
            },
          ],
        },
      ],
      completion: {
        mode: "all",
        stageIds: [`stage-${session.id}`],
      },
      rewards: [],
      consequences: { failure: [], abandon: [] },
    },
  });
  return {
    state,
    playerMessage: {
      ...message(session.id, session.nextSequence, "I investigate the signal."),
      id: playerMessageId,
      role: "PLAYER",
      visibility: "private",
      knownBy: ["player"],
    },
    quest: {
      snapshot,
      actionState: state,
      actor: "player",
      visibility: "private",
      knownBy: ["player"],
      occurredAt: "2026-10-01T00:00:02.000Z",
      eventRecords,
      outboxRecords,
    },
  };
}

function start(db, game = definition(), sessionId = "session-1") {
  const existing = db.getGame(game.id);
  return db.startSessionForDefinition({
    definition: game,
    ...(existing ? { expectedGameRevision: existing.revision } : {}),
    ai,
    sessionId,
  });
}

function commit(
  db,
  session,
  requestId,
  messages,
  result = { text: "done" },
  state = session.state,
) {
  db.startRun({
    sessionId: session.id,
    requestId,
    inputHash: `hash-${requestId}`,
    expectedRevision: db.getSession(session.id).revision,
  });
  return db.commitRun(session.id, requestId, {
    state,
    messages,
    result,
    quest: questCommit(db, session.id, requestId, state),
  });
}

test("start receipts replay, reject changed input, survive reopen and retain only tombstones after deletion", (t) => {
  const { db, databasePath, track } = withDb(t);
  const draft = {
    requestId: "draft-request",
    definition: definition("receipt-game"),
    ai,
  };
  const first = db.startSessionForDefinition(draft);
  assert.deepEqual(db.startSessionForDefinition(draft), first);
  assert.throws(
    () => db.startSessionForDefinition({ ...draft, name: "Changed" }),
    (error) => error.code === "START_REQUEST_CONFLICT",
  );
  const saved = {
    requestId: "saved-request",
    gameId: "receipt-game",
    expectedGameRevision: 1,
    ai,
  };
  const started = db.startSavedSession(saved);
  assert.deepEqual(db.startSavedSession(saved), started);
  assert.equal(db.listSessions("receipt-game").length, 2);
  db.close();
  const reopened = new api.GameDatabase(databasePath);
  track(reopened);
  assert.deepEqual(reopened.startSavedSession(saved), started);
  reopened.deleteSession(started.id, started.revision);
  const fresh = reopened.startSavedSession({
    ...saved,
    requestId: "fresh-request",
  });
  assert.notEqual(fresh.id, started.id);
  assert.throws(
    () =>
      reopened.startSavedSession({
        ...saved,
        requestId: "rollback-request",
        expectedGameRevision: 999,
      }),
    api.ConflictError,
  );
  assert.equal(
    reopened.startSavedSession({ ...saved, requestId: "rollback-request" })
      .gameId,
    "receipt-game",
  );
  assert.throws(
    () => reopened.startSavedSession(saved),
    (error) => error.code === "START_RECEIPT_UNAVAILABLE",
  );
  const inspect = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(
    inspect
      .prepare(
        "SELECT result_json FROM session_start_results WHERE request_id = ?",
      )
      .get(saved.requestId).result_json,
    null,
  );
  inspect.close();
  assert.equal(reopened.listSessions("receipt-game").length, 3);
});

test("legacy receipts cannot be reused and deleting a game tombstones its results", (t) => {
  const { db, databasePath } = withDb(t);
  const input = {
    requestId: "delete-game-request",
    definition: definition("delete-receipt-game"),
    ai,
  };
  const result = db.startSessionForDefinition(input);
  const inspect = new DatabaseSync(databasePath);
  inspect
    .prepare(
      "INSERT INTO session_start_requests (request_id, fingerprint, session_id) VALUES (?, ?, ?)",
    )
    .run("legacy-request", "a".repeat(64), result.session.value.id);
  assert.throws(
    () =>
      db.startSessionForDefinition({ ...input, requestId: "legacy-request" }),
    (error) => error.code === "START_RECEIPT_UNAVAILABLE",
  );
  db.deleteGame("delete-receipt-game", result.game.revision);
  assert.equal(
    inspect
      .prepare(
        "SELECT result_json FROM session_start_results WHERE request_id = ?",
      )
      .get(input.requestId).result_json,
    null,
  );
  assert.throws(
    () => db.startSessionForDefinition(input),
    (error) => error.code === "START_RECEIPT_UNAVAILABLE",
  );
  inspect.close();
});

test("startSessionForDefinition creates a draft or revises an existing game atomically", (t) => {
  const { db } = withDb(t);
  const initial = start(db);
  assert.deepEqual(initial.game, { value: initial.game.value, revision: 1 });
  assert.equal(initial.game.value.id, "game-1");
  assert.equal(initial.session.value.definitionSnapshot.id, "game-1");
  assert.equal(db.listGames().length, 1);

  const firstState = initial.session.value.state;
  const changedState = {
    ...firstState,
    world: { ...firstState.world, scene: "Saved before template edit." },
  };
  commit(
    db,
    initial.session.value,
    "before-template-edit",
    [message("session-1", 0, "Original session history.")],
    {},
    changedState,
  );
  const firstSessionBeforeDraftUpdate = db.getSession("session-1");
  const firstHistoryBeforeDraftUpdate = db.getHistory("session-1");

  const edited = definition();

  edited.title = "Lantern Cafe at Dawn";
  const second = db.startSessionForDefinition({
    definition: edited,
    expectedGameRevision: initial.game.revision,
    ai,
    sessionId: "session-2",
  });
  assert.equal(second.game.value.id, "game-1");
  assert.equal(second.game.value.title, edited.title);
  assert.equal(second.game.revision, 2);
  assert.equal(second.session.value.definitionSnapshot.title, edited.title);
  assert.deepEqual(db.getSession("session-1"), firstSessionBeforeDraftUpdate);
  assert.deepEqual(db.getHistory("session-1"), firstHistoryBeforeDraftUpdate);

  assert.throws(
    () =>
      db.startSessionForDefinition({
        definition: edited,
        ai,
        sessionId: "session-3",
      }),
    api.ConflictError,
  );
  assert.throws(
    () =>
      db.startSessionForDefinition({
        definition: edited,
        expectedGameRevision: 1,
        ai,
        sessionId: "session-3",
      }),
    api.ConflictError,
  );
  assert.equal(db.listSessions("game-1").length, 2);

  const failedAtomicUpdate = { ...edited, title: "Must roll back" };
  assert.throws(() =>
    db.startSessionForDefinition({
      definition: failedAtomicUpdate,
      expectedGameRevision: 2,
      ai,
      sessionId: "session-1",
    }),
  );
  assert.equal(db.getGame("game-1").revision, 2);
  assert.equal(db.getGame("game-1").title, edited.title);
  assert.equal(db.listSessions("game-1").length, 2);
  assert.deepEqual(db.getSession("session-1"), firstSessionBeforeDraftUpdate);
  assert.deepEqual(db.getHistory("session-1"), firstHistoryBeforeDraftUpdate);
});

test("game and session updates enforce expected revisions", (t) => {
  const { db } = withDb(t);
  const created = start(db);
  const next = definition();
  const sessionBeforeGameUpdate = db.getSession(created.session.value.id);

  next.title = "Updated title";
  const updated = db.updateGame("game-1", next, 1);
  assert.equal(updated.revision, 2);
  assert.throws(() => db.updateGame("game-1", next, 1), api.ConflictError);

  const session = db.getSession(created.session.value.id);
  assert.deepEqual(session, sessionBeforeGameUpdate);

  const changed = db.updateSession(
    session.id,
    { ai: { provider: "openrouter", model: "m" } },
    session.revision,
  );
  assert.equal(changed.revision, session.revision + 1);
  assert.equal(changed.ai.provider, "openrouter");
  assert.throws(
    () => db.updateSession(session.id, { ai }, 1),
    api.ConflictError,
  );
});

test("game update leaves sessions unchanged and refuses active runs", (t) => {
  const { db } = withDb(t);
  const session = start(db).session.value;

  db.startRun({
    sessionId: session.id,
    requestId: "active",
    inputHash: "active-input",
    expectedRevision: 1,
  });
  assert.throws(
    () => db.updateSession(session.id, { ai: session.ai }, 1),
    (error) => error.code === "RUN_IN_PROGRESS",
  );
  const edited = definition();
  edited.title = "A new title";
  assert.throws(() => db.updateGame("game-1", edited, 1), api.ConflictError);
  assert.equal(db.getGame("game-1").revision, 1);
  assert.equal(db.getSession(session.id).revision, 1);

  db.failRun(session.id, "active", { code: "CANCELLED" });
  const changedState = {
    ...session.state,
    world: { ...session.state.world, scene: "Saved dynamic scene." },
  };
  commit(
    db,
    session,
    "state-change",
    [message(session.id, 0, "A saved history line.")],
    {},
    changedState,
  );
  const before = db.getSession(session.id);
  const beforeHistory = db.getHistory(session.id);
  const updated = db.updateGame("game-1", edited, 1);
  const after = db.getSession(session.id);
  assert.equal(updated.revision, 2);
  assert.deepEqual(after, before);
  assert.deepEqual(db.getHistory(session.id), beforeHistory);

  const future = db.startSavedSession({
    gameId: "game-1",
    expectedGameRevision: updated.revision,
    ai,
    sessionId: "future-session",
  });
  assert.equal(future.definitionSnapshot.title, edited.title);
  assert.deepEqual(db.getSession(session.id), before);
  assert.deepEqual(db.getHistory(session.id), beforeHistory);
});

test("game deletion removes saved sessions and their history, but blocks active runs", (t) => {
  const { db } = withDb(t);
  const first = start(db);
  commit(db, first.session.value, "history", [
    message(first.session.value.id, 0, "This saved scene will be deleted."),
  ]);
  const second = start(db, definition(), "session-2");
  db.startRun({
    sessionId: second.session.value.id,
    requestId: "active",
    inputHash: "active-input",
    expectedRevision: second.session.revision,
  });

  assert.throws(
    () => db.deleteGame("game-1", second.game.revision),
    (error) => error.code === "RUN_IN_PROGRESS",
  );
  assert.ok(db.getGame("game-1"));
  assert.equal(db.listSessions("game-1").length, 2);

  db.failRun(second.session.value.id, "active", { code: "CANCELLED" });
  db.deleteGame("game-1", second.game.revision);
  assert.equal(db.getGame("game-1"), undefined);
  assert.deepEqual(db.listSessions("game-1"), []);
  assert.equal(db.getSession(first.session.value.id), undefined);
  assert.equal(db.getSession(second.session.value.id), undefined);
});

test("run start is idempotent, rejects conflicts, and commits session/history once", (t) => {
  const { db } = withDb(t);
  const session = start(db).session.value;
  const input = {
    sessionId: session.id,
    requestId: "run-1",
    inputHash: "same-input",
    expectedRevision: 1,
  };
  assert.equal(db.startRun(input).status, "running");
  assert.equal(db.startRun(input).requestId, "run-1");
  assert.throws(
    () => db.startRun({ ...input, inputHash: "different" }),
    api.ConflictError,
  );
  assert.throws(
    () => db.startRun({ ...input, requestId: "run-2" }),
    api.ConflictError,
  );

  const quest = questCommit(db, session.id, "run-1");
  const first = db.commitRun(session.id, "run-1", {
    state: session.state,
    messages: [
      message(session.id, 0, "A lantern glows beside the harbor lighthouse."),
    ],
    result: { narrative: "The lantern lights the harbor." },
    quest,
  });
  assert.equal(first.session.revision, 2);
  assert.equal(first.session.nextSequence, 1);
  assert.equal(first.run.status, "committed");
  const replay = db.commitRun(session.id, "run-1", {
    state: session.state,
    messages: [
      message(session.id, 0, "A lantern glows beside the harbor lighthouse."),
    ],
    result: { narrative: "The lantern lights the harbor." },
    quest,
  });
  assert.equal(replay.session.revision, 2);
  assert.equal(db.getHistory(session.id).length, 1);
  assert.throws(
    () =>
      db.commitRun(session.id, "run-1", {
        state: session.state,
        messages: [],
        result: { narrative: "different" },
      }),
    api.ConflictError,
  );
  assert.throws(
    () =>
      db.startRun({ ...input, requestId: "stale-run", expectedRevision: 1 }),
    api.ConflictError,
  );
});
test("quest commits validate canonical references and roll back incomplete runs", (t) => {
  const { db } = withDb(t);
  const game = definition();
  game.questCatalog = authoredQuestCatalog();
  const session = start(db, game).session.value;
  const initial = db.getQuestSessionState(session.id);
  assert.equal(initial.lastSequence, 0);
  assert.equal(Object.hasOwn(db.getSession(session.id), "questState"), false);

  db.startRun({
    sessionId: session.id,
    requestId: "invalid-quest-run",
    inputHash: "invalid-quest",
    expectedRevision: 1,
  });
  const invalidQuest = questCommit(db, session.id, "invalid-quest-run");
  invalidQuest.eventRecords = [
    {
      type: "dialogue_committed",
      source: "canonical-dialogue",
      eventId: "quest-event-invalid-quest-run",
      sequence: 1,
      turnCount: 1,
      npcId: "missing-npc",
    },
  ];
  const commitData = {
    state: session.state,
    messages: [message(session.id, 0, "A rejected canonical event.")],
    result: { text: "rejected" },
  };
  assert.throws(
    () =>
      db.commitRun(session.id, "invalid-quest-run", {
        ...commitData,
        quest: invalidQuest,
      }),
    api.ValidationError,
  );
  assert.throws(
    () => db.commitRun(session.id, "invalid-quest-run", commitData),
    api.ValidationError,
  );
  assert.equal(db.getSession(session.id).revision, 1);
  assert.deepEqual(db.getHistory(session.id), []);
  assert.equal(db.getQuestSessionState(session.id).lastSequence, 0);
  assert.equal(db.getRun(session.id, "invalid-quest-run").status, "running");
});

test("removed quest facts survive reopen and portable save roundtrip", (t) => {
  const { db, databasePath, track } = withDb(t);
  const initial = start(db, definition(), "fact-roundtrip").session.value;
  const withFact = structuredClone(initial.state);
  withFact.facts.push({
    id: "clue",
    text: "The clue exists",
    visibility: "private",
    knownBy: ["player"],
    createdAt: "2026-10-01T00:00:00.000Z",
    source: "story",
  });
  db.updateSession(initial.id, { state: withFact }, 1);
  const prior = db.getSession(initial.id);
  const batch = linkedQuestBatch(
    prior,
    db.getQuestSessionState(prior.id),
    "fact-player",
    undefined,
    { kind: "fact", factId: "clue", present: false },
  );
  db.startRun({
    sessionId: prior.id,
    requestId: "fact-proposal",
    inputHash: "fact-proposal",
    expectedRevision: prior.revision,
  });
  db.commitRun(prior.id, "fact-proposal", {
    state: batch.state,
    messages: [batch.playerMessage],
    result: { committed: true },
    quest: batch.quest,
  });
  const commitEvent = (requestId, event, state, knownFactIds) => {
    const current = db.getSession(prior.id);
    const before = db.getQuestSessionState(prior.id);
    const sequence = before.lastSequence + 1;
    const turnCount =
      before.turnCount + Number(event.type === "state_committed");
    const reduced = questDomain.reduceQuestSession(
      before,
      { ...event, sequence, turnCount },
      questDomain.createQuestRuntimeContext({
        sessionId: prior.id,
        sequence,
        turnCount,
        game: current.definitionSnapshot,
        state,
        knownFactIds,
        questIds: before.definitions.map(({ id }) => id),
      }),
    );
    db.startRun({
      sessionId: prior.id,
      requestId,
      inputHash: requestId,
      expectedRevision: current.revision,
    });
    db.commitRun(prior.id, requestId, {
      state,
      messages: [message(prior.id, current.nextSequence, requestId)],
      result: { committed: true },
      quest: {
        snapshot: reduced.session,
        actionState: state,
        actor: "player",
        visibility: "private",
        knownBy: ["player"],
        occurredAt: "2026-10-01T00:00:02.000Z",
        eventRecords: [reduced.eventRecord],
        outboxRecords: reduced.outboxRecords,
      },
    });
  };
  commitEvent(
    "fact-accept",
    {
      type: "command",
      source: "player",
      eventId: "fact-accept-event",
      command: { type: "accept", questId: `quest-${prior.id}` },
    },
    batch.state,
    ["clue"],
  );
  const removed = { ...batch.state, facts: [] };
  commitEvent(
    "fact-remove",
    {
      type: "state_committed",
      source: "canonical-state",
      eventId: "fact-remove-event",
    },
    removed,
    ["clue"],
  );
  assert.equal(
    db.getQuestSessionState(prior.id).progress[0].status,
    "completed",
  );
  db.close();
  const reopened = new api.GameDatabase(databasePath);
  track(reopened);
  assert.equal(
    reopened.getQuestSessionState(prior.id).progress[0].status,
    "completed",
  );
  const exported = reopened.exportSave(prior.id);
  assert.equal(exported.quest.replayCoverage, "legacy-incomplete");
  const tampered = structuredClone(exported);
  tampered.quest.replayEvidence.find(
    (entry) => entry.runId === "fact-accept",
  ).preActionState.facts = [];
  assert.throws(() => reopened.importSave(tampered), api.ImportError);
  const missingWitness = structuredClone(exported);
  delete missingWitness.quest.replayEvidence.find(
    (entry) => entry.runId === "fact-remove",
  ).preActionState;
  missingWitness.quest.replayCoverage = "complete";
  assert.throws(() => reopened.importSave(missingWitness), api.ImportError);
  missingWitness.quest.replayCoverage = "legacy-incomplete";
  const legacyImport = reopened.importSave(missingWitness);
  assert.equal(
    reopened.getQuestSessionState(legacyImport.sessionId).progress[0].status,
    "completed",
  );
  const inconsistentFinal = structuredClone(missingWitness);
  inconsistentFinal.quest.snapshot.progress[0].stages[0].objectives[0].completedAtSequence -= 1;
  assert.throws(() => reopened.importSave(inconsistentFinal), api.ImportError);
  const imported = reopened.importSave(exported);
  assert.equal(
    reopened.getQuestSessionState(imported.sessionId).progress[0].status,
    "completed",
  );
  assert.deepEqual(reopened.getSession(imported.sessionId).state.facts, []);
  const beforePatch = reopened.getSession(prior.id);
  const patchedState = structuredClone(beforePatch.state);
  patchedState.resources.yen += 1;
  reopened.updateSession(
    prior.id,
    { state: patchedState },
    beforePatch.revision,
  );
  const patchedExport = reopened.exportSave(prior.id);
  assert.equal(patchedExport.quest.replayCoverage, "legacy-incomplete");
  const patchedImport = reopened.importSave(patchedExport);
  assert.equal(
    reopened.getSession(patchedImport.sessionId).state.resources.yen,
    patchedState.resources.yen,
  );
});

test("quest replay coverage remains incomplete across session revision gaps", (t) => {
  const { db } = withDb(t);
  const session = start(db, definition(), "quest-revision-gap").session.value;
  const commit = (requestId) => {
    const current = db.getSession(session.id);
    const quest = questCommit(db, session.id, requestId);
    db.startRun({
      sessionId: session.id,
      requestId,
      inputHash: requestId,
      expectedRevision: current.revision,
    });
    db.commitRun(session.id, requestId, {
      state: current.state,
      messages: [message(session.id, current.nextSequence, requestId)],
      result: { committed: true },
      quest,
    });
  };
  commit("before-gap");
  const before = db.getSession(session.id);
  const state = structuredClone(before.state);
  state.resources.yen += 1;
  db.updateSession(session.id, { state }, before.revision);
  commit("after-gap");
  const exported = db.exportSave(session.id);
  assert.equal(exported.quest.replayCoverage, "legacy-incomplete");
  const imported = db.importSave(exported);
  assert.equal(
    db.getSession(imported.sessionId).state.resources.yen,
    state.resources.yen,
  );
  const falselyComplete = structuredClone(exported);
  falselyComplete.quest.replayCoverage = "complete";
  assert.throws(() => db.importSave(falselyComplete), api.ImportError);
});

test("unchanged opening anchors the first quest replay", (t) => {
  const { db } = withDb(t);
  const session = start(db, definition(), "opening-quest").session.value;
  db.startRun({
    sessionId: session.id,
    requestId: "opening",
    inputHash: "opening",
    kind: "opening",
    expectedRevision: 1,
  });
  db.commitRun(session.id, "opening", {
    state: session.state,
    messages: [message(session.id, 0, "The story begins.")],
    result: { committed: true },
  });
  const current = db.getSession(session.id);
  const quest = questCommit(db, session.id, "first-quest");
  db.startRun({
    sessionId: session.id,
    requestId: "first-quest",
    inputHash: "first-quest",
    expectedRevision: current.revision,
  });
  db.commitRun(session.id, "first-quest", {
    state: current.state,
    messages: [message(session.id, 1, "The story continues.")],
    result: { committed: true },
    quest,
  });
  const exported = db.exportSave(session.id);
  assert.equal(exported.quest.replayCoverage, "complete");
  const imported = db.importSave(exported);
  assert.equal(
    db.exportSave(imported.sessionId).quest.replayCoverage,
    "complete",
  );
  const mismatchedState = structuredClone(exported);
  mismatchedState.quest.replayEvidence[0].preActionState.resources.yen += 1;
  assert.throws(() => db.importSave(mismatchedState), api.ImportError);
  mismatchedState.quest.replayCoverage = "legacy-incomplete";
  const incomplete = db.importSave(mismatchedState);
  assert.equal(
    db.exportSave(incomplete.sessionId).quest.replayCoverage,
    "legacy-incomplete",
  );
  const missingOpening = structuredClone(exported);
  missingOpening.worldEvents.events[0].payload = {
    type: "run_committed",
    kind: "turn",
  };
  assert.throws(() => db.importSave(missingOpening), api.ImportError);
});

test("first-turn NPC registration leaves the initial replay anchor unproven", (t) => {
  const { db } = withDb(t);
  const session = start(db, definition(), "opening-dynamic-npc").session.value;
  db.startRun({
    sessionId: session.id,
    requestId: "opening",
    inputHash: "opening",
    kind: "opening",
    expectedRevision: 1,
  });
  db.commitRun(session.id, "opening", {
    state: session.state,
    messages: [message(session.id, 0, "The story begins.")],
    result: { committed: true },
  });
  const current = db.getSession(session.id);
  const registered = engine.applyNarratorEffects(
    current.definitionSnapshot,
    current.state,
    [
      {
        type: "REGISTER_NPC",
        id: "npc-new",
        name: "New arrival",
        personality: ["calm"],
        goals: ["find the harbor"],
      },
    ],
  );
  assert.ok(registered.definition);
  const quest = questCommit(db, session.id, "dynamic-first", registered.state);
  db.startRun({
    sessionId: session.id,
    requestId: "dynamic-first",
    inputHash: "dynamic-first",
    expectedRevision: current.revision,
  });
  db.commitRun(session.id, "dynamic-first", {
    state: registered.state,
    definitionSnapshot: registered.definition,
    messages: [message(session.id, 1, "Someone arrives.")],
    result: { committed: true },
    quest,
  });
  const exported = db.exportSave(session.id);
  assert.equal(exported.quest.replayCoverage, "legacy-incomplete");
  const imported = db.importSave(exported);
  assert.equal(
    db.exportSave(imported.sessionId).quest.replayCoverage,
    "legacy-incomplete",
  );
  const falselyComplete = structuredClone(exported);
  falselyComplete.quest.replayCoverage = "complete";
  assert.throws(() => db.importSave(falselyComplete), api.ImportError);
});

test("new quest provenance stays within one run and imported links follow rekeyed player messages", (t) => {
  const { db } = withDb(t);
  const valid = start(db, definition(), "causal-valid").session.value;
  const validBatch = linkedQuestBatch(
    valid,
    db.getQuestSessionState(valid.id),
    "player-causal-valid",
  );
  db.startRun({
    sessionId: valid.id,
    requestId: "causal-valid-run",
    inputHash: "causal-valid-run",
    expectedRevision: db.getSession(valid.id).revision,
  });
  db.commitRun(valid.id, "causal-valid-run", {
    state: validBatch.state,
    messages: [validBatch.playerMessage],
    result: { committed: true },
    quest: validBatch.quest,
  });

  const exported = db.exportSave(valid.id);
  const eventRecords = exported.quest.records.events.map(
    ({ eventRecord }) => eventRecord,
  );
  assert.deepEqual(
    eventRecords.map(({ type }) => type),
    ["state_committed", "npc_lifecycle_changed", "proposal"],
  );
  const root = eventRecords[0];
  const linkedMessage = exported.messages.find(
    ({ id }) => id === root.playerMessageId,
  );
  assert.equal(linkedMessage?.sessionId, valid.id);
  assert.equal(linkedMessage?.role, "PLAYER");
  assert.equal(linkedMessage?.visibility, "private");
  assert.ok(
    exported.quest.records.events.every(
      ({ runId }) => runId === "causal-valid-run",
    ),
  );
  assert.equal(root.playerMessageId, validBatch.playerMessage.id);
  assert.equal(root.npcLifecycleCoverage, "complete");
  assert.equal(eventRecords[1].parentEventId, root.eventId);
  assert.equal(
    eventRecords[2].definition.provenance.actionEventId,
    root.eventId,
  );
  assert.equal(eventRecords[2].definition.issuerNpcId, undefined);
  assert.equal(eventRecords[2].definition.provenance.proposerNpcId, undefined);
  assert.ok(
    exported.quest.records.events.every(
      ({ visibility, knownBy }) =>
        visibility === "private" &&
        knownBy.length === 1 &&
        knownBy[0] === "player",
    ),
  );

  const imported = db.importSave(exported);
  const restored = db.exportSave(imported.sessionId);
  const restoredEvents = restored.quest.records.events.map(
    ({ eventRecord }) => eventRecord,
  );
  const restoredRoot = restoredEvents[0];
  const restoredEvidence = restored.quest.replayEvidence.find(
    ({ runId }) => runId === "causal-valid-run",
  );
  assert.ok(restoredEvidence);
  assert.equal(restoredEvidence.actionMessageId, restoredRoot.playerMessageId);
  assert.ok(
    restoredEvidence.runMessageIds.includes(restoredRoot.playerMessageId),
  );
  assert.ok(!restoredEvidence.runMessageIds.includes(root.playerMessageId));
  assert.notEqual(restoredRoot.playerMessageId, root.playerMessageId);
  assert.equal(
    restored.messages.find(({ id }) => id === restoredRoot.playerMessageId)
      ?.role,
    "PLAYER",
  );
  assert.equal(restoredEvents[1].parentEventId, root.eventId);
  assert.equal(
    restoredEvents[2].definition.provenance.actionEventId,
    root.eventId,
  );
  assert.equal(restored.quest.npcLifecycleCoverage, "complete");
  const missingEvidence = structuredClone(exported);
  missingEvidence.quest.replayCoverage = "legacy-incomplete";
  missingEvidence.quest.replayEvidence = [];
  assert.throws(() => db.importSave(missingEvidence), api.ImportError);
  for (const mutate of [
    (bundle) => {
      bundle.quest.records.events[1].eventRecord.parentEventId =
        "another-run-state";
    },
    (bundle) => {
      bundle.quest.records.events[2].eventRecord.definition.provenance.actionEventId =
        "another-run-state";
    },
  ]) {
    const invalid = structuredClone(exported);
    mutate(invalid);
    assert.throws(() => db.importSave(invalid), api.ImportError);
  }

  const rejectAtomically = (
    sessionId,
    requestId,
    actionEventId,
    mutate,
    existingSession,
  ) => {
    const session =
      existingSession ?? start(db, definition(), sessionId).session.value;
    const previous = db.getQuestSessionState(session.id);
    const batch = linkedQuestBatch(
      session,
      previous,
      `player-${sessionId}`,
      actionEventId,
    );
    mutate?.(batch, session, previous);
    db.startRun({
      sessionId,
      requestId,
      inputHash: requestId,
      expectedRevision: db.getSession(sessionId).revision,
    });
    const before = db.getSession(sessionId);
    const beforeHistory = db.getHistory(sessionId);
    const beforeEvents = db.exportSave(sessionId).quest?.records.events ?? [];
    assert.throws(
      () =>
        db.commitRun(sessionId, requestId, {
          state: batch.state,
          messages: [batch.playerMessage],
          result: { committed: true },
          quest: batch.quest,
        }),
      api.ValidationError,
    );
    assert.deepEqual(db.getSession(sessionId), before);
    assert.deepEqual(db.getHistory(sessionId), beforeHistory);
    assert.deepEqual(
      db.exportSave(sessionId).quest?.records.events ?? [],
      beforeEvents,
    );
    db.failRun(sessionId, requestId, { code: "EXPECTED_REJECTION" });
  };

  rejectAtomically("causal-orphan", "causal-orphan-run", "missing-state-event");
  rejectAtomically(
    "causal-wrong-role",
    "causal-wrong-role-run",
    undefined,
    (batch) => {
      batch.playerMessage.role = "NARRATOR";
    },
  );
  rejectAtomically("causal-public", "causal-public-run", undefined, (batch) => {
    batch.playerMessage.visibility = "public";
    batch.playerMessage.knownBy = [];
  });
  rejectAtomically(
    "causal-after",
    "causal-after-run",
    "causal-after-state",
    (batch, session) => {
      const sequence = batch.quest.snapshot.lastSequence + 1;
      const event = {
        type: "state_committed",
        source: "canonical-state",
        eventId: "causal-after-state",
        sequence,
        turnCount: batch.quest.snapshot.turnCount,
        playerMessageId: batch.playerMessage.id,
        npcLifecycleCoverage: "complete",
      };
      const reduction = questDomain.reduceQuestSession(
        batch.quest.snapshot,
        event,
        questDomain.createQuestRuntimeContext({
          sessionId: session.id,
          sequence,
          turnCount: event.turnCount,
          game: session.definitionSnapshot,
          state: batch.state,
          questIds: batch.quest.snapshot.definitions.map(({ id }) => id),
        }),
      );
      batch.quest.snapshot = reduction.session;
      batch.quest.eventRecords.push(reduction.eventRecord);
      batch.quest.outboxRecords.push(...reduction.outboxRecords);
    },
  );
  rejectAtomically(
    "causal-duplicate-effect-index",
    "causal-duplicate-effect-index-run",
    undefined,
    (batch, session) => {
      const sequence = batch.quest.snapshot.lastSequence + 1;
      const event = {
        type: "npc_lifecycle_changed",
        source: "canonical-state",
        eventId: "duplicate-lifecycle",
        sequence,
        turnCount: batch.quest.snapshot.turnCount,
        parentEventId: `state-${session.id}`,
        effectIndex: 2,
        npcId: "aiko",
        from: "alive",
        to: "dead",
      };
      const reduction = questDomain.reduceQuestSession(
        batch.quest.snapshot,
        event,
        questDomain.createQuestRuntimeContext({
          sessionId: session.id,
          sequence,
          turnCount: event.turnCount,
          game: session.definitionSnapshot,
          state: batch.state,
          questIds: batch.quest.snapshot.definitions.map(({ id }) => id),
        }),
      );
      batch.quest.snapshot = reduction.session;
      batch.quest.eventRecords.push(reduction.eventRecord);
      batch.quest.outboxRecords.push(...reduction.outboxRecords);
    },
  );

  const foreign = start(db, definition(), "causal-foreign").session.value;
  const priorQuest = questCommit(db, foreign.id, "causal-foreign-prior-run");
  priorQuest.actor = "player";
  priorQuest.knownBy = ["player"];
  const priorMessage = {
    ...message(foreign.id, 0, "Earlier action.", "player-prior-causal-foreign"),
    role: "PLAYER",
    visibility: "private",
    knownBy: ["player"],
  };
  priorQuest.eventRecords[0] = {
    ...priorQuest.eventRecords[0],
    playerMessageId: priorMessage.id,
    npcLifecycleCoverage: "complete",
  };
  db.startRun({
    sessionId: foreign.id,
    requestId: "causal-foreign-prior-run",
    inputHash: "causal-foreign-prior-run",
    expectedRevision: db.getSession(foreign.id).revision,
  });
  db.commitRun(foreign.id, "causal-foreign-prior-run", {
    state: foreign.state,
    messages: [priorMessage],
    result: { committed: true },
    quest: priorQuest,
  });
  rejectAtomically(
    foreign.id,
    "causal-foreign-current-run",
    "quest-event-causal-foreign-prior-run",
    undefined,
    db.getSession(foreign.id),
  );
  const currentSession = db.getSession(foreign.id);
  const currentBatch = linkedQuestBatch(
    currentSession,
    db.getQuestSessionState(foreign.id),
    "player-causal-foreign-current-valid",
  );
  db.startRun({
    sessionId: foreign.id,
    requestId: "causal-foreign-valid-current-run",
    inputHash: "causal-foreign-valid-current-run",
    expectedRevision: currentSession.revision,
  });
  db.commitRun(foreign.id, "causal-foreign-valid-current-run", {
    state: currentBatch.state,
    messages: [currentBatch.playerMessage],
    result: { committed: true },
    quest: currentBatch.quest,
  });
  const crossRun = db.exportSave(foreign.id);
  const currentEvidence = crossRun.quest.replayEvidence.find(
    ({ runId }) => runId === "causal-foreign-valid-current-run",
  );
  assert.ok(currentEvidence);
  assert.equal(currentEvidence.actionMessageId, currentBatch.playerMessage.id);
  assert.ok(
    currentEvidence.runMessageIds.includes(currentBatch.playerMessage.id),
  );
  assert.ok(!currentEvidence.runMessageIds.includes(priorMessage.id));
  const invalidCrossRun = structuredClone(crossRun);
  const proposal = invalidCrossRun.quest.records.events.find(
    ({ runId, eventRecord }) =>
      runId === "causal-foreign-valid-current-run" &&
      eventRecord.type === "proposal",
  );
  assert.ok(proposal);
  proposal.eventRecord.definition.provenance.actionEventId =
    priorQuest.eventRecords[0].eventId;
  assert.throws(() => db.importSave(invalidCrossRun), api.ImportError);
});

test("no-quest legacy turn commits preserve session and history", (t) => {
  const { db } = withDb(t);
  const started = start(db).session;
  const session = started.value;
  const initialQuestState = db.getQuestSessionState(session.id);
  db.startRun({
    sessionId: session.id,
    requestId: "legacy-no-quest-run",
    inputHash: "legacy-no-quest",
    expectedRevision: started.revision,
  });
  const commit = {
    state: session.state,
    messages: [message(session.id, 0, "Legacy commit without quests.")],
    result: { committed: true },
  };
  assert.equal(
    db.commitRun(session.id, "legacy-no-quest-run", commit).session.revision,
    2,
  );
  assert.deepEqual(db.getQuestSessionState(session.id), initialQuestState);
  assert.equal(db.getHistory(session.id).length, 1);
  assert.equal(
    db.commitRun(session.id, "legacy-no-quest-run", commit).session.revision,
    2,
  );
  assert.equal(db.getHistory(session.id).length, 1);
});

test("quest snapshots commit atomically, replay idempotently, and cascade on delete", (t) => {
  const { db, databasePath } = withDb(t);
  const game = definition();
  game.questCatalog = authoredQuestCatalog();
  const session = start(db, game).session.value;
  const quest = questCommit(db, session.id, "quest-run");
  const inconsistentState = structuredClone(session.state);
  inconsistentState.resources.yen += 1;
  const inconsistentQuest = questCommit(
    db,
    session.id,
    "inconsistent-state-run",
  );
  db.startRun({
    sessionId: session.id,
    requestId: "inconsistent-state-run",
    inputHash: "inconsistent-state-run",
    expectedRevision: 1,
  });
  assert.throws(
    () =>
      db.commitRun(session.id, "inconsistent-state-run", {
        state: inconsistentState,
        messages: [message(session.id, 0, "State mismatch.")],
        result: { text: "rejected" },
        quest: inconsistentQuest,
      }),
    api.ValidationError,
  );
  assert.equal(db.getSession(session.id).revision, 1);
  assert.equal(db.getQuestSessionState(session.id).lastSequence, 0);
  db.failRun(session.id, "inconsistent-state-run", {
    code: "EXPECTED_REJECTION",
  });
  db.startRun({
    sessionId: session.id,
    requestId: "quest-run",
    inputHash: "quest-run",
    expectedRevision: 1,
  });
  const commitData = {
    state: session.state,
    messages: [message(session.id, 0, "A private quest state advances.")],
    result: { text: "done" },
    quest,
  };
  const committed = db.commitRun(session.id, "quest-run", commitData);
  assert.equal(committed.session.revision, 2);
  assert.equal(db.getQuestSessionState(session.id).lastSequence, 1);
  assert.equal(Object.hasOwn(committed.session, "questState"), false);
  const exported = db.exportSave(session.id);
  assert.equal(exported.version, 4);
  assert.equal(exported.quest.replayCoverage, "complete");
  assert.equal(exported.quest.version, 5);
  assert.equal(exported.quest.npcLifecycleCoverage, "legacy-incomplete");
  assert.deepEqual(exported.quest.records.memoryNotes, []);
  assert.equal(exported.quest.definitionSnapshots.length, 1);
  assert.equal(exported.quest.records.events.length, 1);
  assert.equal(exported.quest.replayEvidence.length, 1);
  const changedInitialWitness = structuredClone(exported);
  changedInitialWitness.quest.replayEvidence[0].preActionState.resources.yen += 1;
  assert.throws(() => db.importSave(changedInitialWitness), api.ImportError);
  changedInitialWitness.quest.replayCoverage = "legacy-incomplete";
  const incompleteInitial = db.importSave(changedInitialWitness);
  assert.equal(
    db.exportSave(incompleteInitial.sessionId).quest.replayCoverage,
    "legacy-incomplete",
  );
  const imported = db.importSave(exported);
  assert.notEqual(imported.sessionId, session.id);
  const restored = db.exportSave(imported.sessionId);
  assert.equal(restored.version, 4);
  assert.deepEqual(restored.quest.records.memoryNotes, []);
  assert.equal(restored.quest.snapshot.sessionId, imported.sessionId);
  assert.equal(restored.quest.replayCoverage, "complete");
  assert.equal(
    restored.quest.records.events[0].eventRecord.eventId,
    exported.quest.records.events[0].eventRecord.eventId,
  );
  assert.equal(
    restored.quest.replayEvidence[0].beforeSnapshot.sessionId,
    imported.sessionId,
  );
  const rejectImport = (mutate) => {
    const invalid = structuredClone(exported);
    mutate(invalid);
    assert.throws(() => db.importSave(invalid), api.ImportError);
    assert.equal(db.listSessions(game.id).length, 1);
  };
  rejectImport((bundle) => {
    bundle.quest.records.events[0].eventRecord.sequence = 2;
  });
  rejectImport((bundle) => {
    bundle.quest.snapshot.sessionId = "another-session";
  });
  rejectImport((bundle) => {
    bundle.quest.snapshot.definitions[0].title = "Tampered quest";
  });
  rejectImport((bundle) => {
    bundle.quest.records.events[0].knownBy = ["missing-actor"];
  });
  rejectImport((bundle) => {
    bundle.quest.snapshot.progress[0].acceptedAtSequence = 1;
    bundle.quest.snapshot.progress[0].acceptedEventId = "missing-event";
  });
  rejectImport((bundle) => {
    bundle.quest.records.outboxRecords.push({
      id: `${session.id}:lighthouse-keeper:1:reward:quest-event-quest-run`,
      eventId: "quest-event-quest-run",
      questId: "lighthouse-keeper",
      kind: "reward",
      sequence: 1,
      effects: [],
    });
  });
  rejectImport((bundle) => {
    bundle.quest.records.events[0].eventRecord = {
      type: "dialogue_committed",
      source: "canonical-dialogue",
      eventId: "quest-event-quest-run",
      sequence: 1,
      turnCount: 1,
      npcId: "missing-npc",
    };
  });
  rejectImport((bundle) => {
    bundle.session.state.resources.yen += 1;
  });
  assert.equal(
    db.commitRun(session.id, "quest-run", commitData).session.revision,
    2,
  );
  assert.equal(db.getHistory(session.id).length, 1);
  assert.throws(
    () =>
      db.commitRun(session.id, "quest-run", {
        ...commitData,
        quest: { ...quest, actor: "different-actor" },
      }),
    api.ConflictError,
  );

  const inspect = new DatabaseSync(databasePath);
  assert.equal(
    Number(
      inspect
        .prepare(
          "SELECT COUNT(*) AS count FROM quest_events WHERE session_id = ?",
        )
        .get(session.id).count,
    ),
    1,
  );
  db.deleteSession(session.id, committed.session.revision);
  assert.equal(
    Number(
      inspect
        .prepare(
          "SELECT COUNT(*) AS count FROM quest_events WHERE session_id = ?",
        )
        .get(session.id).count,
    ),
    0,
  );
  inspect.close();
  assert.throws(() => db.getQuestSessionState(session.id), api.NotFoundError);
});

test("quest save import preserves earlier evidence across later NPC and item registrations", (t) => {
  const { db } = withDb(t);
  const game = definition();
  game.questCatalog = authoredQuestCatalog();
  const session = start(db, game).session.value;
  const firstQuest = questCommit(db, session.id, "first-history");
  db.startRun({
    sessionId: session.id,
    requestId: "first-history",
    inputHash: "first-history",
    expectedRevision: 1,
  });
  db.commitRun(session.id, "first-history", {
    state: session.state,
    messages: [message(session.id, 0, "First history.")],
    result: { ok: true },
    quest: firstQuest,
  });

  const current = db.getSession(session.id);
  const registered = engine.applyNarratorEffects(
    current.definitionSnapshot,
    current.state,
    [
      {
        type: "REGISTER_NPC",
        id: "npc-late",
        name: "Late arrival",
        personality: ["calm"],
        goals: ["deliver a parcel"],
      },
      {
        type: "REGISTER_ITEM",
        id: "item-late",
        name: "Late parcel",
        stackable: false,
        consumable: false,
        effects: [],
        tags: ["parcel"],
        quantity: 1,
      },
    ],
  );
  assert.ok(registered.definition);
  const secondQuest = questCommit(db, session.id, "dynamic-history");
  secondQuest.actionState = registered.state;
  db.startRun({
    sessionId: session.id,
    requestId: "dynamic-history",
    inputHash: "dynamic-history",
    expectedRevision: current.revision,
  });
  db.commitRun(session.id, "dynamic-history", {
    state: registered.state,
    definitionSnapshot: registered.definition,
    messages: [message(session.id, 1, "The registered arrivals are present.")],
    result: { ok: true },
    quest: secondQuest,
  });

  const exported = db.exportSave(session.id);
  assert.equal(exported.quest.version, 5);
  assert.equal(exported.quest.definitionSnapshots.length, 2);
  assert.equal(
    exported.quest.definitionSnapshots[0].npcs.length,
    game.npcs.length,
  );
  assert.equal(
    exported.quest.definitionSnapshots[0].items.length,
    game.items.length,
  );
  assert.equal(
    exported.quest.definitionSnapshots[1].npcs.at(-1).id,
    "npc-late",
  );
  assert.equal(
    exported.quest.definitionSnapshots[1].items.at(-1).id,
    "item-late",
  );
  const imported = db.importSave(exported);
  const restored = db.exportSave(imported.sessionId);
  assert.equal(restored.quest.replayCoverage, "complete");
  assert.equal(restored.quest.definitionSnapshots.length, 2);
  assert.equal(restored.quest.replayEvidence.length, 2);
});

for (const version of [9, 10, 11]) {
  test(`populated synthetic v${version} migration preserves isolated sessions and portable saves`, async (t) => {
    const { db, databasePath, directory, track } = withDb(t);
    const starts = ["a", "b"].map((suffix, index) => {
      const game = definition(`legacy-game-${suffix}`);
      game.title = `Legacy world ${suffix}`;
      const started = start(db, game, `legacy-session-${suffix}`);
      const session = started.session.value;
      const state = structuredClone(session.state);
      state.resources.yen = 200 + index;
      commit(
        db,
        session,
        `legacy-run-${suffix}`,
        [message(session.id, 0, `History ${suffix}`)],
        { text: `Result ${suffix}` },
        state,
      );
      return started;
    });
    const ids = starts.map((started) => started.session.value.id);
    const expected = ids.map((id) => ({
      session: db.getSession(id),
      history: db.getHistory(id),
    }));
    db.close();

    // Synthetic downgrade of a disposable current database, not a historical archive.
    const legacy = new DatabaseSync(databasePath);
    legacy.exec("DROP TABLE world_events;");
    if (version < 11) {
      legacy.exec(
        "DROP TRIGGER session_start_result_tombstone; DROP TABLE session_start_results;",
      );
    }
    if (version < 10) {
      legacy.exec("DROP TABLE session_start_requests;");
    } else {
      for (const [index, started] of starts.entries()) {
        const requestId = `legacy-receipt-${index}`;
        legacy
          .prepare(
            "INSERT INTO session_start_requests (request_id, fingerprint, session_id) VALUES (?, ?, ?)",
          )
          .run(requestId, String(index + 1).repeat(64), ids[index]);
        if (version === 11) {
          legacy
            .prepare(
              "INSERT INTO session_start_results (request_id, result_json) VALUES (?, ?)",
            )
            .run(requestId, JSON.stringify(started));
        }
      }
    }
    legacy.exec(`PRAGMA user_version = ${version};`);
    legacy.close();

    const assertReceipts = (path) => {
      const inspect = new DatabaseSync(path, { readOnly: true });
      assert.equal(
        Number(inspect.prepare("PRAGMA user_version").get().user_version),
        api.SCHEMA_VERSION,
      );
      const receipts = inspect
        .prepare(
          "SELECT request_id, fingerprint, session_id FROM session_start_requests ORDER BY request_id",
        )
        .all();
      assert.deepEqual(
        receipts.map((row) => ({ ...row })),
        version < 10
          ? []
          : ids.map((id, index) => ({
              request_id: `legacy-receipt-${index}`,
              fingerprint: String(index + 1).repeat(64),
              session_id: id,
            })),
      );
      const results = inspect
        .prepare(
          "SELECT request_id, result_json FROM session_start_results ORDER BY request_id",
        )
        .all();
      assert.deepEqual(
        results.map((row) => [row.request_id, JSON.parse(row.result_json)]),
        version === 11
          ? starts.map((started, index) => [`legacy-receipt-${index}`, started])
          : [],
      );
      inspect.close();
    };
    const assertOriginals = (database) => {
      for (const [index, id] of ids.entries()) {
        assert.deepEqual(database.getSession(id), expected[index].session);
        assert.deepEqual(database.getHistory(id), expected[index].history);
        if (expected[index].save) {
          assert.deepEqual(
            {
              ...database.exportSave(id),
              exportedAt: expected[index].save.exportedAt,
            },
            expected[index].save,
          );
        }
        assert.equal(
          database.getSession(id).gameId,
          starts[index].game.value.id,
        );
      }
    };

    const upgraded = new api.GameDatabase(databasePath);
    track(upgraded);
    assertReceipts(databasePath);
    assertOriginals(upgraded);
    for (const [index, id] of ids.entries()) {
      expected[index].save = upgraded.exportSave(id);
    }
    upgraded.close();
    const reopened = new api.GameDatabase(databasePath);
    track(reopened);
    assertReceipts(databasePath);
    assertOriginals(reopened);

    const backupPath = join(directory, `v${version}-multi-backup.sqlite`);
    const restorePath = join(directory, `v${version}-multi-restored.sqlite`);
    await reopened.backupTo(backupPath);
    const restored = await api.GameDatabase.restoreFrom(
      backupPath,
      restorePath,
    );
    track(restored);
    assertReceipts(restorePath);
    assertOriginals(restored);

    for (const [index, id] of ids.entries()) {
      const imported = restored.importSave(restored.exportSave(id));
      const copy = restored.getSession(imported.sessionId);
      assert.notEqual(copy.id, id);
      assert.deepEqual(copy.state, expected[index].session.state);
      assert.equal(
        copy.definitionSnapshot.title,
        expected[index].session.definitionSnapshot.title,
      );
      assert.deepEqual(
        restored.getHistory(copy.id).map((entry) => entry.content),
        expected[index].history.map((entry) => entry.content),
      );
      assertOriginals(restored);
    }
    const first = restored.getSession(ids[0]);
    const changed = structuredClone(first.state);
    changed.resources.yen += 10;
    commit(
      restored,
      first,
      "after-migration",
      [message(first.id, first.nextSequence, "Continued after migration")],
      { text: "continued" },
      changed,
    );
    assert.equal(
      restored.getSession(ids[0]).state.resources.yen,
      changed.resources.yen,
    );
    assert.deepEqual(restored.getSession(ids[1]), expected[1].session);
    assert.deepEqual(restored.getHistory(ids[1]), expected[1].history);
    assertReceipts(restorePath);
  });
}

test("schema v11 world-event migration preserves start receipts and legacy coverage", (t) => {
  const { db, databasePath, track } = withDb(t);
  const started = start(db);
  const before = db.exportSave(started.session.value.id);
  db.close();
  const legacy = new DatabaseSync(databasePath);
  legacy
    .prepare(
      "INSERT INTO session_start_requests (request_id, fingerprint, session_id) VALUES (?, ?, ?)",
    )
    .run("v11-receipt", "a".repeat(64), started.session.value.id);
  legacy
    .prepare(
      "INSERT INTO session_start_results (request_id, result_json) VALUES (?, ?)",
    )
    .run("v11-receipt", JSON.stringify(started));
  legacy.exec("DROP TABLE world_events; PRAGMA user_version = 11;");
  legacy.close();
  const upgraded = new api.GameDatabase(databasePath);
  track(upgraded);
  const inspect = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(
    inspect.prepare("PRAGMA user_version").get().user_version,
    api.SCHEMA_VERSION,
  );
  assert.equal(
    inspect
      .prepare(
        "SELECT session_id FROM session_start_requests WHERE request_id = ?",
      )
      .get("v11-receipt").session_id,
    started.session.value.id,
  );
  assert.deepEqual(
    JSON.parse(
      inspect
        .prepare(
          "SELECT result_json FROM session_start_results WHERE request_id = ?",
        )
        .get("v11-receipt").result_json,
    ),
    started,
  );
  assert.equal(
    inspect.prepare("SELECT COUNT(*) AS count FROM world_events").get().count,
    0,
  );
  inspect.close();
  assert.deepEqual(
    {
      ...upgraded.exportSave(started.session.value.id),
      exportedAt: before.exportedAt,
    },
    before,
  );
});

test("schema v10 opens without optional session start receipts and preserves gameplay", (t) => {
  const { db, databasePath, track } = withDb(t);
  const started = start(db);
  const saved = db.exportSave(started.session.value.id);
  db.close();
  const missing = new DatabaseSync(databasePath);
  missing.exec(
    "DROP TRIGGER session_start_result_tombstone; DROP TABLE session_start_results; DROP TABLE session_start_requests; PRAGMA user_version = 10;",
  );
  missing.close();

  const probe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { createServer } from "vite";
    const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom" });
    try {
      const { GameDatabase } = await vite.ssrLoadModule("/server/db.ts");
      const db = new GameDatabase(process.argv[1]);
      db.close();
    } finally {
      await vite.close();
    }
  `,
      databasePath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);

  const reopened = new api.GameDatabase(databasePath);
  track(reopened);
  const inspect = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(
    Number(inspect.prepare("PRAGMA user_version").get().user_version),
    api.SCHEMA_VERSION,
  );
  inspect.close();
  assert.deepEqual(reopened.getGame(started.game.value.id), {
    ...started.game.value,
    revision: started.game.revision,
  });
  assert.deepEqual(
    {
      ...reopened.exportSave(started.session.value.id),
      exportedAt: saved.exportedAt,
    },
    saved,
  );
  assert.equal(
    start(reopened, definition(), "session-after-reopen").session.value.id,
    "session-after-reopen",
  );
});

test("schema v10 preserves existing session start receipts through reopen and backup restore", async (t) => {
  const { db, databasePath, directory, track } = withDb(t);
  const started = start(db);
  const saved = db.exportSave(started.session.value.id);
  db.close();
  const receipt = {
    request_id: "synthetic-request",
    fingerprint: "a".repeat(64),
    session_id: started.session.value.id,
  };
  const insert = new DatabaseSync(databasePath);
  insert.exec(
    "DROP TRIGGER session_start_result_tombstone; DROP TABLE session_start_results; PRAGMA user_version = 10;",
  );
  insert
    .prepare(
      "INSERT INTO session_start_requests (request_id, fingerprint, session_id) VALUES (?, ?, ?)",
    )
    .run(receipt.request_id, receipt.fingerprint, receipt.session_id);
  insert.close();

  const reopened = new api.GameDatabase(databasePath);
  track(reopened);
  const inspect = new DatabaseSync(databasePath, { readOnly: true });
  assert.deepEqual(
    { ...inspect.prepare("SELECT * FROM session_start_requests").get() },
    receipt,
  );
  inspect.close();
  assert.deepEqual(
    {
      ...reopened.exportSave(started.session.value.id),
      exportedAt: saved.exportedAt,
    },
    saved,
  );
  const backupPath = join(directory, "v10-backup.sqlite");
  const restorePath = join(directory, "v10-restored.sqlite");
  await reopened.backupTo(backupPath);
  const restored = await api.GameDatabase.restoreFrom(backupPath, restorePath);
  track(restored);
  const restoredInspect = new DatabaseSync(restorePath, { readOnly: true });
  assert.deepEqual(
    {
      ...restoredInspect.prepare("SELECT * FROM session_start_requests").get(),
    },
    receipt,
  );
  restoredInspect.close();
  assert.deepEqual(
    {
      ...restored.exportSave(started.session.value.id),
      exportedAt: saved.exportedAt,
    },
    saved,
  );
  assert.equal(
    start(restored, definition(), "session-after-restore").session.value.id,
    "session-after-restore",
  );
});

test("schema v9 without session start receipts upgrades and preserves gameplay", (t) => {
  const { db, databasePath, track } = withDb(t);
  const started = start(db);
  const saved = db.exportSave(started.session.value.id);
  db.close();
  const legacy = new DatabaseSync(databasePath);
  legacy.exec(
    "DROP TRIGGER session_start_result_tombstone; DROP TABLE session_start_results; DROP TABLE session_start_requests; PRAGMA user_version = 9;",
  );
  legacy.close();

  const upgraded = new api.GameDatabase(databasePath);
  track(upgraded);
  const inspect = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(
    Number(inspect.prepare("PRAGMA user_version").get().user_version),
    api.SCHEMA_VERSION,
  );
  inspect.close();
  assert.deepEqual(upgraded.getGame(started.game.value.id), {
    ...started.game.value,
    revision: started.game.revision,
  });
  assert.deepEqual(
    {
      ...upgraded.exportSave(started.session.value.id),
      exportedAt: saved.exportedAt,
    },
    saved,
  );
  assert.equal(
    start(upgraded, definition(), "session-after-upgrade").session.value.id,
    "session-after-upgrade",
  );
});

test("schema 8 backfills memory notes from persisted replay evidence", (t) => {
  const { db, databasePath, track } = withDb(t);
  const game = definition();
  game.questCatalog = authoredQuestCatalog();
  const session = start(db, game).session.value;
  const previous = db.getQuestSessionState(session.id);
  const acceptedEvent = {
    type: "command",
    source: "player",
    eventId: "legacy-accepted-event",
    sequence: 1,
    turnCount: 0,
    command: { type: "accept", questId: "lighthouse-keeper" },
  };
  const accepted = questDomain.reduceQuestSession(
    previous,
    acceptedEvent,
    questDomain.createQuestRuntimeContext({
      sessionId: session.id,
      sequence: 1,
      turnCount: 0,
      game: session.definitionSnapshot,
      state: session.state,
    }),
  );
  db.startRun({
    sessionId: session.id,
    requestId: "legacy-accept-run",
    inputHash: "legacy-accept-run",
    expectedRevision: 1,
  });
  db.commitRun(session.id, "legacy-accept-run", {
    state: session.state,
    messages: [message(session.id, 0, "The keeper accepts the quest.")],
    result: { ok: true },
    quest: {
      snapshot: accepted.session,
      actor: "player",
      visibility: "private",
      knownBy: ["player"],
      occurredAt: "2026-10-01T00:00:02.000Z",
      eventRecords: [accepted.eventRecord],
      outboxRecords: accepted.outboxRecords,
      actionState: session.state,
    },
  });
  const beforeUpgrade = db.exportSave(session.id).quest.records.memoryNotes;
  assert.equal(beforeUpgrade.length, 1);
  db.close();
  const legacy = new DatabaseSync(databasePath);
  legacy.exec("DROP TABLE quest_memory_notes; PRAGMA user_version = 7;");
  legacy.close();

  const upgraded = new api.GameDatabase(databasePath);
  track(upgraded);
  const inspect = new DatabaseSync(databasePath, { readOnly: true });
  const version = inspect.prepare("PRAGMA user_version").get().user_version;
  const persisted = JSON.parse(
    inspect
      .prepare("SELECT note_json FROM quest_memory_notes WHERE session_id = ?")
      .get(session.id).note_json,
  );
  inspect.close();
  assert.equal(version, api.SCHEMA_VERSION);
  assert.deepEqual(persisted, beforeUpgrade[0]);
  assert.deepEqual(
    upgraded.exportSave(session.id).quest.records.memoryNotes,
    beforeUpgrade,
  );
});

test("schema v6 quest events without replay evidence survive current-schema save import", (t) => {
  const { db, databasePath, track } = withDb(t);
  const game = definition();
  game.questCatalog = authoredQuestCatalog();
  const session = start(db, game).session.value;
  const acceptedEvent = {
    type: "command",
    source: "player",
    eventId: "schema-v6-accepted-event",
    sequence: 1,
    turnCount: 0,
    command: { type: "accept", questId: "lighthouse-keeper" },
  };
  const accepted = questDomain.reduceQuestSession(
    db.getQuestSessionState(session.id),
    acceptedEvent,
    questDomain.createQuestRuntimeContext({
      sessionId: session.id,
      sequence: 1,
      turnCount: 0,
      game: session.definitionSnapshot,
      state: session.state,
    }),
  );
  db.startRun({
    sessionId: session.id,
    requestId: "schema-v6-accept-run",
    inputHash: "schema-v6-accept-run",
    expectedRevision: 1,
  });
  db.commitRun(session.id, "schema-v6-accept-run", {
    state: session.state,
    messages: [message(session.id, 0, "Aiko agrees to find the keeper.")],
    result: { ok: true },
    quest: {
      snapshot: accepted.session,
      actor: "player",
      visibility: "private",
      knownBy: ["player"],
      occurredAt: "2026-10-01T00:00:02.000Z",
      eventRecords: [accepted.eventRecord],
      outboxRecords: accepted.outboxRecords,
      actionState: session.state,
    },
  });
  const expectedQuestState = db.getQuestSessionState(session.id);
  assert.deepEqual(expectedQuestState, accepted.session);
  db.close();

  const legacy = new DatabaseSync(databasePath);
  try {
    legacy.exec(`
      DROP TABLE quest_memory_notes;
      DROP TABLE world_events;
      DROP TABLE quest_replay_evidence;
      PRAGMA user_version = 6;
    `);
    assert.equal(
      Number(legacy.prepare("PRAGMA user_version").get().user_version),
      6,
    );
    assert.equal(
      Number(
        legacy
          .prepare(
            `SELECT COUNT(*) AS count FROM sqlite_master
             WHERE type = 'table'
               AND name IN ('quest_replay_evidence', 'quest_memory_notes')`,
          )
          .get().count,
      ),
      0,
    );
  } finally {
    legacy.close();
  }

  const upgraded = new api.GameDatabase(databasePath);
  track(upgraded);
  const inspect = new DatabaseSync(databasePath, { readOnly: true });
  try {
    assert.equal(
      Number(inspect.prepare("PRAGMA user_version").get().user_version),
      api.SCHEMA_VERSION,
    );
    assert.equal(
      Number(
        inspect
          .prepare(
            "SELECT COUNT(*) AS count FROM quest_replay_evidence WHERE session_id = ?",
          )
          .get(session.id).count,
      ),
      0,
    );
  } finally {
    inspect.close();
  }

  assert.deepEqual(
    upgraded.getQuestSessionState(session.id),
    expectedQuestState,
  );
  const exported = upgraded.exportSave(session.id);
  assert.equal(exported.version, 3);
  assert.equal(exported.quest.replayCoverage, "legacy-incomplete");
  assert.equal(exported.quest.npcLifecycleCoverage, "legacy-incomplete");
  assert.deepEqual(exported.quest.snapshot, expectedQuestState);
  assert.deepEqual(exported.quest.replayEvidence, []);
  assert.equal(exported.quest.records.events.length, 1);
  assert.deepEqual(
    exported.quest.records.events[0].eventRecord,
    accepted.eventRecord,
  );
  assert.deepEqual(exported.quest.records.memoryNotes, []);

  const imported = upgraded.importSave(exported);
  const importedSession = upgraded.getSession(imported.sessionId);
  assert.equal(
    importedSession.revision,
    exported.quest.records.events[0].revision,
  );
  assert.throws(
    () =>
      upgraded.startRun({
        sessionId: imported.sessionId,
        requestId: "schema-v6-accept-run",
        inputHash: "reused-legacy-run",
        expectedRevision: importedSession.revision,
      }),
    (error) => error.code === "IMPORTED_RUN_ID_CONFLICT",
  );
  assert.equal(
    upgraded.getRun(imported.sessionId, "schema-v6-accept-run"),
    undefined,
  );
  const restored = upgraded.exportSave(imported.sessionId);
  const importedQuestState = {
    ...expectedQuestState,
    sessionId: imported.sessionId,
  };
  assert.deepEqual(
    upgraded.getQuestSessionState(imported.sessionId),
    importedQuestState,
  );
  assert.equal(restored.quest.version, 5);
  assert.deepEqual(restored.quest.snapshot, importedQuestState);
  assert.equal(restored.quest.replayCoverage, "legacy-incomplete");
  assert.equal(restored.quest.npcLifecycleCoverage, "legacy-incomplete");
  assert.deepEqual(restored.quest.replayEvidence, []);
  assert.equal(restored.quest.records.events.length, 1);
  assert.deepEqual(
    restored.quest.records.events[0].eventRecord,
    accepted.eventRecord,
  );
  assert.deepEqual(restored.quest.records.memoryNotes, []);
  const current = upgraded.getSession(session.id);
  const before = upgraded.getQuestSessionState(session.id);
  const sequence = before.lastSequence + 1;
  const turnCount = before.turnCount + 1;
  const reduced = questDomain.reduceQuestSession(
    before,
    {
      type: "state_committed",
      source: "canonical-state",
      eventId: "legacy-followup-event",
      sequence,
      turnCount,
      npcLifecycleCoverage: "complete",
    },
    questDomain.createQuestRuntimeContext({
      sessionId: session.id,
      sequence,
      turnCount,
      game: current.definitionSnapshot,
      state: current.state,
      questIds: before.definitions.map(({ id }) => id),
    }),
  );
  upgraded.startRun({
    sessionId: session.id,
    requestId: "legacy-followup",
    inputHash: "legacy-followup",
    expectedRevision: current.revision,
  });
  upgraded.commitRun(session.id, "legacy-followup", {
    state: current.state,
    messages: [message(session.id, current.nextSequence, "Continue.")],
    result: { committed: true },
    quest: {
      snapshot: reduced.session,
      actionState: current.state,
      actor: "player",
      visibility: "private",
      knownBy: ["player"],
      occurredAt: "2026-10-01T00:00:02.000Z",
      eventRecords: [reduced.eventRecord],
      outboxRecords: reduced.outboxRecords,
    },
  });
  const continued = upgraded.exportSave(session.id);
  assert.equal(continued.quest.npcLifecycleCoverage, "legacy-incomplete");
  const continuedImport = upgraded.importSave(continued);
  assert.equal(
    upgraded.exportSave(continuedImport.sessionId).quest.npcLifecycleCoverage,
    "legacy-incomplete",
  );
});

test("quest reward outbox survives portable import without applying twice", async (t) => {
  const { db } = withDb(t);
  const game = definition();
  game.resources[0].initialValue = 99;
  game.questCatalog = authoredQuestCatalog();
  const questDefinition = game.questCatalog.quests[0];
  questDefinition.stages[0].objectives[0].condition = {
    kind: "resource",
    id: "yen",
    operator: "gte",
    value: 100,
  };
  questDefinition.rewards = [
    { type: "resource", targetId: "yen", operation: "add", value: 25 },
  ];
  const session = start(db, game).session.value;
  const previous = db.getQuestSessionState(session.id);
  const acceptEvent = {
    type: "command",
    source: "player",
    eventId: "reward-run-accept",
    sequence: 1,
    turnCount: 0,
    command: { type: "accept", questId: "lighthouse-keeper" },
  };
  const accepted = questDomain.reduceQuestSession(
    previous,
    acceptEvent,
    questDomain.createQuestRuntimeContext({
      sessionId: session.id,
      sequence: 1,
      turnCount: 0,
      game: session.definitionSnapshot,
      state: session.state,
    }),
  );
  db.startRun({
    sessionId: session.id,
    requestId: "reward-accept-run",
    inputHash: "reward-accept-run",
    expectedRevision: 1,
  });
  db.commitRun(session.id, "reward-accept-run", {
    state: session.state,
    messages: [message(session.id, 0, "The keeper accepts the quest.")],
    result: { committed: true },
    quest: {
      snapshot: accepted.session,
      actionState: session.state,
      actor: "player",
      visibility: "private",
      knownBy: ["player"],
      occurredAt: "2026-10-01T00:00:02.000Z",
      eventRecords: [accepted.eventRecord],
      outboxRecords: accepted.outboxRecords,
    },
  });
  const preRewardState = structuredClone(session.state);
  preRewardState.resources.yen = 100;
  const actionMessage = {
    ...message(session.id, 1, "The proof is presented."),
    turnId: "reward-run",
    role: "PLAYER",
    visibility: "private",
    knownBy: ["player"],
  };
  const completionEvent = {
    type: "state_committed",
    source: "canonical-state",
    eventId: "reward-run-complete",
    sequence: 2,
    turnCount: 1,
    playerMessageId: actionMessage.id,
    npcLifecycleCoverage: "complete",
  };
  const completed = questDomain.reduceQuestSession(
    accepted.session,
    completionEvent,
    questDomain.createQuestRuntimeContext({
      sessionId: session.id,
      sequence: 2,
      turnCount: 1,
      game: session.definitionSnapshot,
      state: preRewardState,
      questIds: accepted.session.definitions.map((entry) => entry.id),
    }),
  );
  const rewardedState = structuredClone(preRewardState);
  rewardedState.resources.yen += 25;
  const commit = {
    state: rewardedState,
    result: { committed: true },
    messages: [actionMessage],
    quest: {
      snapshot: completed.session,
      actor: "player",
      visibility: "private",
      knownBy: ["player"],
      occurredAt: "2026-10-01T00:00:02.000Z",
      eventRecords: [completed.eventRecord],
      outboxRecords: completed.outboxRecords,
      actionState: preRewardState,
    },
  };
  db.startRun({
    sessionId: session.id,
    requestId: "reward-run",
    inputHash: "reward-run",
    expectedRevision: 2,
  });
  db.commitRun(session.id, "reward-run", commit);
  assert.equal(db.getSession(session.id).state.resources.yen, 125);
  const exported = db.exportSave(session.id);
  assert.equal(exported.quest.replayCoverage, "complete");
  assert.equal(exported.quest.records.outboxRecords.length, 1);
  assert.deepEqual(
    exported.quest.records.memoryNotes
      .map((note) => note.transition.kind)
      .sort(),
    ["accepted", "completed", "objective_completed", "stage_completed"],
  );
  assert.ok(
    exported.quest.records.memoryNotes.every((note) => {
      const acceptedNote = note.transition.kind === "accepted";
      return (
        note.visibility === "private" &&
        JSON.stringify(note.knownBy) === '["player"]' &&
        note.runId === (acceptedNote ? "reward-accept-run" : "reward-run") &&
        note.revision === (acceptedNote ? 2 : 3) &&
        !note.content.includes("quest reward is applied")
      );
    }),
  );

  const imported = db.importSave(exported);
  const restoredSession = db.getSession(imported.sessionId);
  const restored = db.exportSave(imported.sessionId);
  assert.equal(restoredSession.state.resources.yen, 125);
  assert.equal(restored.quest.records.outboxRecords.length, 1);
  assert.deepEqual(
    restored.quest.records.memoryNotes,
    exported.quest.records.memoryNotes,
  );
  assert.equal(
    restored.quest.records.outboxRecords[0].id.startsWith(
      `${imported.sessionId}:`,
    ),
    true,
  );
  assert.equal(restored.quest.replayCoverage, "complete");
  assert.equal(
    db.commitRun(session.id, "reward-run", commit).session.revision,
    3,
  );
  assert.equal(db.getSession(session.id).state.resources.yen, 125);
  assert.equal(db.exportSave(session.id).quest.records.outboxRecords.length, 1);
});

test("read-only runs commit results against their snapshot without changing session", (t) => {
  const { db } = withDb(t);
  const session = start(db).session.value;
  const input = {
    sessionId: session.id,
    requestId: "choices-1",
    inputHash: "choices-input",
    expectedRevision: 1,
    kind: "choices",
  };
  db.startRun(input);
  const result = { choices: ["Ask Aiko", "Leave"] };
  assert.equal(
    db.completeReadOnlyRun(session.id, input.requestId, result).status,
    "committed",
  );
  assert.equal(
    db.completeReadOnlyRun(session.id, input.requestId, result).status,
    "committed",
  );
  assert.equal(db.getSession(session.id).revision, 1);
  assert.equal(db.getSession(session.id).nextSequence, 0);
  assert.deepEqual(db.getHistory(session.id), []);
  assert.throws(
    () =>
      db.completeReadOnlyRun(session.id, input.requestId, {
        choices: ["different"],
      }),
    api.ConflictError,
  );
});

test("message uniqueness and failed writes roll back the whole run commit", (t) => {
  const { db, databasePath } = withDb(t);
  const first = start(db, definition(), "session-a").session.value;
  const second = start(db, definition(), "session-b").session.value;
  commit(db, first, "run-a", [
    message(first.id, 0, "Already stored.", "shared-message-id"),
  ]);
  db.startRun({
    sessionId: second.id,
    requestId: "run-b",
    inputHash: "hash-b",
    expectedRevision: 1,
  });

  assert.throws(() =>
    db.commitRun(second.id, "run-b", {
      state: {
        ...second.state,
        world: { ...second.state.world, scene: "Changed" },
      },
      messages: [
        message(second.id, 0, "Duplicate primary key.", "shared-message-id"),
      ],
      result: { ok: true },
      quest: questCommit(db, second.id, "run-b"),
    }),
  );
  assert.equal(db.getSession(second.id).revision, 1);
  assert.equal(
    db.getSession(second.id).state.world.scene,
    "Rain at the harbor.",
  );
  assert.equal(db.getHistory(second.id).length, 0);
  assert.equal(db.getQuestSessionState(second.id).lastSequence, 0);
  assert.equal(db.getRun(second.id, "run-b").status, "running");

  const raw = new DatabaseSync(databasePath);
  raw.exec("PRAGMA foreign_keys = ON");
  assert.throws(() =>
    raw
      .prepare(
        `INSERT INTO messages(id,session_id,turn_id,sequence,role,content,created_at)
         VALUES ('orphan','missing-session','x',0,'NPC','x','now')`,
      )
      .run(),
  );
  assert.throws(() =>
    raw
      .prepare(
        `INSERT INTO messages(id,session_id,turn_id,sequence,role,content,created_at)
         VALUES ('duplicate-seq','session-a','x',0,'NPC','x','now')`,
      )
      .run(),
  );
  raw.close();
});

test("failed and interrupted runs are retained without automatic replay", (t) => {
  const { db, databasePath, track } = withDb(t);
  const session = start(db).session.value;
  db.startRun({
    sessionId: session.id,
    requestId: "failed",
    inputHash: "h1",
    expectedRevision: 1,
  });
  assert.equal(
    db.failRun(session.id, "failed", { code: "MODEL_ERROR" }).status,
    "failed",
  );
  db.startRun({
    sessionId: session.id,
    requestId: "running",
    inputHash: "h2",
    expectedRevision: 1,
  });
  db.close();

  const recovered = new api.GameDatabase(databasePath);
  track(recovered);
  assert.equal(recovered.getRun(session.id, "running").status, "interrupted");
  assert.equal(recovered.getRun(session.id, "failed").status, "failed");
  assert.equal(recovered.getSession(session.id).revision, 1);
});

test("message paging, FTS, and scoped NPC/item detail work", (t) => {
  const { db } = withDb(t);
  const one = start(db, definition(), "session-one").session.value;
  const two = start(db, definition(), "session-two").session.value;
  commit(db, one, "run-one", [
    message(one.id, 0, "Aiko hides a brass key near the lighthouse."),
    {
      ...message(one.id, 1, "The harbor bell rings."),
      role: "NPC",
      speakerId: "aiko",
    },
  ]);
  commit(db, two, "run-two", [
    message(two.id, 0, "A quiet road crosses the valley."),
  ]);

  const page = db.listMessages(one.id, { limit: 1 });
  assert.equal(page.messages.length, 1);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextAfterSequence, 0);
  const before = db.listMessagesBefore(one.id, 2, 1);
  assert.deepEqual(
    before.messages.map((item) => item.sequence),
    [1],
  );
  assert.equal(before.nextBeforeSequence, 1);
  assert.equal(before.hasMore, true);
  assert.deepEqual(
    db
      .listMessagesBefore(one.id, before.nextBeforeSequence, 1)
      .messages.map((item) => item.sequence),
    [0],
  );
  assert.equal(
    db.listMessages(one.id, { afterSequence: 0, limit: 1 }).messages[0]
      .sequence,
    1,
  );
  assert.equal(
    db
      .searchMemory(one.id, "lighthouse")
      .some((item) => item.kind === "message"),
    true,
  );
  assert.deepEqual(db.searchMemory(two.id, "lighthouse"), []);
  const current = db.getSession(one.id);
  const state = structuredClone(current.state);
  state.facts.push(
    {
      id: "known-secret",
      text: "Aiko knows the secret passage.",
      visibility: "private",
      knownBy: ["aiko"],
      createdAt: "2026-10-01T00:00:02.000Z",
      source: "story",
    },
    {
      id: "player-secret",
      text: "Ren knows the secret route.",
      visibility: "private",
      knownBy: ["player"],
      createdAt: "2026-10-01T00:00:02.500Z",
      source: "story",
    },
    {
      id: "unknown-secret",
      text: "A hidden secret from the valley.",
      visibility: "private",
      knownBy: [],
      createdAt: "2026-10-01T00:00:03.000Z",
      source: "story",
    },
  );
  db.updateSession(one.id, { state }, current.revision);
  const aikoFacts = db
    .searchMemory(one.id, "secret", "aiko")
    .filter((hit) => hit.kind === "fact");
  assert.deepEqual(
    aikoFacts.map((hit) => hit.id),
    ["known-secret"],
  );
  assert.equal(aikoFacts[0].source, "story");
  assert.equal(aikoFacts[0].visibility, "private");
  assert.deepEqual(aikoFacts[0].knownBy, ["aiko"]);
  assert.equal(
    aikoFacts.some((fact) => fact.id === "player-secret"),
    false,
  );
  assert.deepEqual(
    db
      .searchMemory(one.id, "secret")
      .filter((hit) => hit.kind === "fact")
      .map((hit) => hit.id),
    ["player-secret"],
  );
  assert.equal(
    db
      .searchMemory(one.id, "harbor")
      .find((hit) => hit.kind === "message" && hit.sequence === 1)?.speakerId,
    "aiko",
  );
  assert.equal(db.getNpcDetails(one.id, "aiko").relationship.trust, 2);
  assert.equal(db.getItemDetails(one.id, "lantern").quantity, 1);
  assert.throws(() => db.getNpcDetails(two.id, "missing"), api.NotFoundError);
});

test("AI ledger records per-attempt usage only and keeps unknown totals distinct", (t) => {
  const { db, databasePath, track } = withDb(t);
  const session = start(db).session.value;
  db.startRun({
    sessionId: session.id,
    requestId: "run-usage",
    inputHash: "usage-input",
    expectedRevision: 1,
  });
  const input = {
    id: "ai-1",
    sessionId: session.id,
    requestId: "run-usage",
    kind: "turn",
    attempt: 1,
    provider: "gemini",
    model: "gemini-test",
  };
  db.startAiRequest(input);
  assert.throws(() => db.startAiRequest({ ...input, id: "ai-duplicate" }));
  db.finishAiRequest("ai-1", {
    status: "succeeded",
    usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
    latencyMs: 123,
    finishReason: "stop",
  });
  const summary = db.getUsageSummary(session.id, "run-usage");
  assert.equal(summary.requests, 1);
  assert.equal(summary.totalTokens, 25);
  assert.equal(summary.latencyMs, 123);

  db.startAiRequest({ ...input, id: "ai-2", attempt: 2 });
  db.finishAiRequest("ai-2", { status: "unknown" });
  const all = db.getUsageSummary(session.id);
  assert.equal(all.totalTokens, 25);
  assert.equal(all.unknownUsageRequests, 1);

  db.close();
  const reopened = new api.GameDatabase(databasePath);
  track(reopened);
  assert.equal(
    reopened.getUsageSummary(session.id, "run-usage").totalTokens,
    25,
  );
  const persisted = new DatabaseSync(databasePath, { readOnly: true });
  assert.deepEqual(
    persisted
      .prepare("SELECT id, finish_reason FROM ai_requests ORDER BY attempt")
      .all()
      .map((row) => ({ ...row })),
    [
      { id: "ai-1", finish_reason: "stop" },
      { id: "ai-2", finish_reason: null },
    ],
  );
  persisted.close();

  const inspect = new DatabaseSync(databasePath);
  const columns = inspect
    .prepare("PRAGMA table_info(ai_requests)")
    .all()
    .map((row) => row.name);
  assert.equal(
    columns.some((name) => /prompt|key/i.test(name)),
    false,
  );
  inspect.close();
});

test("save v1 import creates fresh IDs and backup restore uses SQLite backup", async (t) => {
  const { db, directory, track } = withDb(t);
  const session = start(db).session.value;
  commit(db, session, "run-save", [
    message(session.id, 0, "The lighthouse is quiet."),
  ]);
  const bundle = db.exportSave(session.id);
  const imported = db.importSave(bundle);
  assert.notEqual(imported.gameId, bundle.game.id);
  assert.notEqual(imported.sessionId, bundle.session.id);
  assert.equal(
    db.getHistory(imported.sessionId)[0].sessionId,
    imported.sessionId,
  );
  assert.equal(
    db.getHistory(imported.sessionId)[0].id === bundle.messages[0].id,
    false,
  );

  const backupPath = join(directory, "verified-backup.sqlite");
  const restorePath = join(directory, "restored.sqlite");
  await db.backupTo(backupPath);
  const restored = await api.GameDatabase.restoreFrom(backupPath, restorePath);
  track(restored);
  assert.equal(
    restored.getSession(session.id).state.world.scene,
    session.state.world.scene,
  );
  assert.equal(
    restored.getHistory(session.id)[0].content,
    bundle.messages[0].content,
  );
  assert.equal(restored.getGame("game-1").revision, 1);
});

test("seeded save exports preserve the seed without profile credential identifiers", (t) => {
  const { db } = withDb(t);
  const game = definition("seeded-game");
  game.scenario.seed = {
    version: 1,
    mode: "guided",
    premise: "A courier finds a lost parcel.",
    guidance: "Keep the harbor mysterious.",
    goals: ["Deliver the parcel"],
    milestones: ["Find the recipient"],
    tensions: ["The tide is rising"],
  };
  const profile = db.createAiProfile({
    name: "Seed profile",
    provider: "openrouter",
    model: "model-1",
    systemPrompt: "Tell the story.",
  });
  const started = db.startSessionForDefinition({
    definition: game,
    profileId: profile.id,
    sessionId: "seeded-session",
  });
  const bundle = db.exportSave(started.session.value.id);
  assert.deepEqual(bundle.game.scenario.seed, game.scenario.seed);
  assert.deepEqual(
    bundle.session.definitionSnapshot.scenario.seed,
    game.scenario.seed,
  );
  assert.equal(JSON.stringify(bundle).includes(profile.credentialId), false);
  assert.equal(JSON.stringify(bundle).includes('"apiKey"'), false);
  assert.equal(JSON.stringify(bundle).includes('"credentialId"'), false);
  const imported = db.importSave(bundle);
  assert.deepEqual(
    db.getSession(imported.sessionId).definitionSnapshot.scenario.seed,
    game.scenario.seed,
  );
});
test("authored quest catalogs initialize persisted state and round-trip in saves", async (t) => {
  const { db } = withDb(t);
  const game = definition();
  game.questCatalog = authoredQuestCatalog();
  const session = start(db, game).session.value;
  const questState = db.getQuestSessionState(session.id);
  assert.equal(questState.definitions[0].id, "lighthouse-keeper");
  assert.equal(questState.progress.length, 1);
  assert.equal(Object.hasOwn(db.getSession(session.id), "questState"), false);
  const questBundle = db.exportSave(session.id);
  const importedQuest = db.importSave(questBundle);
  assert.equal(
    db.getQuestSessionState(importedQuest.sessionId).definitions[0].id,
    "lighthouse-keeper",
  );

  const legacy = start(db, definition("plain-game"), "plain-session").session
    .value;
  const bundle = db.exportSave(legacy.id);
  bundle.game.questCatalog = authoredQuestCatalog();
  bundle.session.definitionSnapshot.questCatalog = authoredQuestCatalog();
  const gameCount = db.listGames().length;
  assert.throws(() => db.importSave(bundle), api.ImportError);
  assert.equal(db.listGames().length, gameCount);
});

test("schema v5 backup migration initializes quest snapshots", async (t) => {
  const { db, databasePath, directory, track } = withDb(t);
  const started = start(db).session;
  const session = started.value;
  db.close();

  const legacy = new DatabaseSync(databasePath);
  legacy.exec(`
    DROP TABLE quest_memory_notes;
    DROP TABLE quest_outbox;
    DROP TABLE quest_events;
    ALTER TABLE sessions DROP COLUMN quest_state_json;
    ALTER TABLE turns DROP COLUMN quest_commit_json;
    PRAGMA user_version = 5;
  `);
  legacy.close();

  const restored = await api.GameDatabase.restoreFrom(
    databasePath,
    join(directory, "restored-v5.sqlite"),
  );
  track(restored);
  assert.equal(restored.getQuestSessionState(session.id).lastSequence, 0);
  assert.equal(restored.getSession(session.id).revision, started.revision);
  const inspect = new DatabaseSync(join(directory, "restored-v5.sqlite"));
  assert.equal(
    Number(inspect.prepare("PRAGMA user_version").get().user_version),
    api.SCHEMA_VERSION,
  );
  assert.notEqual(
    inspect
      .prepare("SELECT quest_state_json FROM sessions WHERE id = ?")
      .get(session.id).quest_state_json,
    null,
  );
  inspect.close();
});

test("legacy transfer validates raw arrays, preserves IDs, verifies readback, and is idempotent", (t) => {
  const { db, databasePath, track } = withDb(t);
  const game = definition();
  const session = {
    id: "session-1",
    gameId: game.id,
    definitionSnapshot: game,
    state: {
      attributes: { wit: 4 },
      resources: { yen: 100 },
      inventory: [{ itemId: "lantern", quantity: 1 }],
      relationships: [{ npcId: "aiko", values: { trust: 2 } }],
      facts: [],
      world: {
        location: "",
        time: "",
        scene: "Rain at the harbor.",
        activeCharacters: ["player", "aiko"],
      },
    },
    ai,
    nextSequence: 1,
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
  const second = structuredClone(session);
  second.id = "session-2";
  second.state.world.scene = "The harbor is sunny.";
  const legacy = {
    games: [game],
    sessions: [session, second],
    messages: [
      message(
        session.id,
        0,
        "Aiko remembers the lighthouse.",
        "legacy-message",
      ),
      message(second.id, 0, "A different afternoon.", "legacy-message-2"),
    ],
  };
  const receipt = db.transferLegacyStores(legacy);
  assert.equal(receipt.verified, true);
  assert.deepEqual(receipt.counts, { games: 1, sessions: 2, messages: 2 });
  assert.equal(db.getGame("game-1").id, "game-1");
  assert.equal(db.getSession(session.id).id, session.id);
  assert.equal(db.getHistory(session.id)[0].id, "legacy-message");
  assert.deepEqual(db.transferLegacyStores(legacy), receipt);
  assert.deepEqual(db.getMigrationReceipt(receipt.fingerprint), receipt);

  const malformed = structuredClone(legacy);
  malformed.games[0].attributes.push(null);
  assert.throws(() => db.transferLegacyStores(malformed), api.ValidationError);
  db.close();
  const reopened = new api.GameDatabase(databasePath);
  track(reopened);
  assert.deepEqual(reopened.transferLegacyStores(legacy), receipt);
  for (const source of [session, second]) {
    assert.deepEqual(reopened.getSession(source.id).state, source.state);
    const bundle = reopened.exportSave(source.id);
    const imported = reopened.importSave(bundle);
    assert.deepEqual(
      reopened.getSession(imported.sessionId).state,
      source.state,
    );
    assert.equal(
      reopened.getHistory(imported.sessionId)[0].content,
      reopened.getHistory(source.id)[0].content,
    );
  }
});

test("legacy transfer rolls back all rows on ID conflict", (t) => {
  const { db } = withDb(t);
  db.createGame(definition("game-a"));
  const incomingGame = definition("game-a");
  incomingGame.title = "Conflicting definition";
  const otherGame = definition("game-b");
  const otherSession = {
    id: "legacy-session",
    gameId: otherGame.id,
    definitionSnapshot: otherGame,
    state: {
      attributes: { wit: 4 },
      resources: { yen: 100 },
      inventory: [{ itemId: "lantern", quantity: 1 }],
      relationships: [{ npcId: "aiko", values: { trust: 2 } }],
      facts: [],
      world: {
        location: "",
        time: "",
        scene: "Rain at the harbor.",
        activeCharacters: ["player", "aiko"],
      },
    },
    ai,
    nextSequence: 1,
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
  const payload = {
    games: [incomingGame, otherGame],
    sessions: [otherSession],
    messages: [message(otherSession.id, 0, "A migration must remain atomic.")],
  };
  assert.throws(() => db.transferLegacyStores(payload), api.ConflictError);
  assert.equal(db.getGame("game-b"), undefined);
  assert.equal(db.getSession("legacy-session"), undefined);
  assert.equal(db.listGames().length, 1);
});

test("AI profile snapshots stay stable across edits and rebinds keep identity", (t) => {
  const { db } = withDb(t);
  assert.throws(
    () =>
      db.createAiProfile({
        name: "x",
        provider: "custom",
        model: "m",
        systemPrompt: "p",
      }),
    (error) => error.code === "INVALID_INPUT",
  );
  assert.throws(
    () =>
      db.createAiProfile({
        name: "x",
        provider: "gemini",
        model: "m",
        systemPrompt: "p",
        baseURL: "https://api.example.com/v1",
      }),
    (error) => error.code === "INVALID_INPUT",
  );
  assert.equal(db.getSessionAiBinding("missing-session"), undefined);

  const profile = db.createAiProfile({
    name: "Router A",
    provider: "openrouter",
    model: "model-1",
    systemPrompt: "Prompt one.",
  });
  assert.equal(profile.revision, 1);
  const started = db.startSessionForDefinition({
    definition: definition("profile-game"),
    profileId: profile.id,
    sessionId: "profile-session",
  });
  assert.equal(started.session.value.ai.model, "model-1");
  assert.equal(started.session.value.ai.systemPrompt, "Prompt one.");
  const binding = db.getSessionAiBinding("profile-session");
  assert.equal(binding.profileId, profile.id);
  assert.equal(binding.credentialId, profile.credentialId);
  assert.equal(binding.provider, "openrouter");

  const edited = db.updateAiProfile(
    profile.id,
    {
      name: "Router A",
      provider: "openrouter",
      model: "model-2",
      systemPrompt: "Prompt two.",
    },
    profile.revision,
  );
  assert.equal(edited.revision, 2);
  assert.equal(edited.credentialId, profile.credentialId);
  assert.equal(db.getSession("profile-session").ai.model, "model-1");
  const second = db.startSessionForDefinition({
    definition: definition("profile-game-2"),
    profileId: profile.id,
    sessionId: "profile-session-2",
  });
  assert.equal(second.session.value.ai.model, "model-2");

  const beforeCommit = db.getSession("profile-session");
  commit(db, beforeCommit, "profile-run", [
    message("profile-session", 0, "Committed history."),
  ]);
  const afterCommit = db.getSession("profile-session");
  const applied = db.applySessionAiProfile(
    "profile-session",
    profile.id,
    afterCommit.revision,
  );
  assert.equal(applied.ai.model, "model-2");
  assert.equal(applied.ai.systemPrompt, "Prompt two.");
  assert.equal(applied.nextSequence, afterCommit.nextSequence);
  assert.deepEqual(applied.state, afterCommit.state);
  assert.equal(
    db.getHistory("profile-session")[0].content,
    "Committed history.",
  );

  assert.throws(
    () =>
      db.applySessionAiProfile(
        "profile-session",
        profile.id,
        afterCommit.revision,
      ),
    (error) => error.code === "CONFLICT",
  );
  assert.equal(db.getSession("profile-session").ai.model, "model-2");

  const activeRevision = db.getSession("profile-session").revision;
  db.startRun({
    sessionId: "profile-session",
    requestId: "active-profile-run",
    inputHash: "hash-active-profile",
    expectedRevision: activeRevision,
  });
  assert.throws(
    () =>
      db.applySessionAiProfile("profile-session", profile.id, activeRevision),
    (error) => error.code === "RUN_IN_PROGRESS",
  );
  assert.equal(db.getSession("profile-session").revision, activeRevision);
  assert.equal(
    db.getSessionAiBinding("profile-session").credentialId,
    profile.credentialId,
  );

  db.failRun("profile-session", "active-profile-run", {
    code: "TEST_FAILURE",
    message: "Test releases the running slot.",
  });
  const manual = db.updateSession(
    "profile-session",
    {
      ai: {
        provider: "openrouter",
        model: "model-3",
        systemPrompt: "Prompt three.",
      },
    },
    activeRevision,
  );
  assert.equal(manual.ai.model, "model-3");
  assert.equal(
    db.getSessionAiBinding("profile-session").credentialId,
    profile.credentialId,
  );

  db.updateSession(
    "profile-session",
    {
      ai: {
        provider: "gemini",
        model: "gemini-x",
        systemPrompt: "Prompt four.",
      },
    },
    manual.revision,
  );
  assert.equal(db.getSessionAiBinding("profile-session"), undefined);

  const custom = db.createAiProfile({
    name: "Custom A",
    provider: "custom",
    model: "custom-1",
    systemPrompt: "Prompt five.",
    baseURL: "https://api.example.com/v1",
  });
  const bound = db.startSessionForDefinition({
    definition: definition("custom-game"),
    profileId: custom.id,
    sessionId: "custom-session",
  });
  assert.equal(bound.session.value.ai.provider, "custom");
  const oldBinding = db.getSessionAiBinding("custom-session");
  const moved = db.updateAiProfile(
    custom.id,
    {
      name: "Custom A",
      provider: "custom",
      model: "custom-1",
      systemPrompt: "Prompt five.",
      baseURL: "https://api.example.com/v2",
    },
    custom.revision,
  );
  assert.notEqual(moved.credentialId, custom.credentialId);
  const keptBinding = db.getSessionAiBinding("custom-session");
  assert.equal(keptBinding.credentialId, oldBinding.credentialId);
  assert.equal(keptBinding.baseURL, "https://api.example.com/v1");
  db.startSessionForDefinition({
    definition: definition("custom-game-2"),
    profileId: custom.id,
    sessionId: "custom-session-2",
  });
  assert.equal(
    db.getSessionAiBinding("custom-session-2").baseURL,
    "https://api.example.com/v2",
  );
});
test("saved-world starts preserve stored definitions and metadata commits during a run", (t) => {
  const { db } = withDb(t);
  const created = db.createGame(definition("saved-start-game"));
  const first = db.startSavedSession({
    gameId: created.id,
    expectedGameRevision: created.revision,
    name: "  First story  ",
    ai,
    sessionId: "saved-first",
  });
  assert.equal(first.name, "First story");
  assert.equal(first.pinned, false);
  const olderBefore = db.getSession(first.id);

  const edited = definition("saved-start-game");
  edited.title = "Saved title";
  const saved = db.updateGame(created.id, edited, created.revision);
  assert.deepEqual(db.getSession(first.id), olderBefore);
  const second = db.startSavedSession({
    gameId: created.id,
    expectedGameRevision: saved.revision,
    name: "Second story",
    ai,
    sessionId: "saved-second",
  });
  assert.equal(db.getGame(created.id).title, "Saved title");
  assert.deepEqual(db.getSession(first.id), olderBefore);
  assert.equal(second.definitionSnapshot.title, "Saved title");

  const sessionCount = db.listSessions(created.id).length;
  assert.throws(
    () =>
      db.startSavedSession({
        gameId: created.id,
        expectedGameRevision: 1,
        ai,
      }),
    api.ConflictError,
  );
  assert.throws(
    () =>
      db.startSavedSession({
        gameId: created.id,
        expectedGameRevision: saved.revision,
        ai: { provider: "custom", model: "custom-model" },
      }),
    api.ValidationError,
  );
  assert.throws(
    () =>
      db.startSavedSession({
        gameId: created.id,
        expectedGameRevision: saved.revision,
        profileId: "missing-profile",
      }),
    api.NotFoundError,
  );
  const unplayable = definition("unplayable-saved-game");
  unplayable.player.name = "";
  const draft = db.createGame(unplayable);
  assert.throws(
    () =>
      db.startSavedSession({
        gameId: draft.id,
        expectedGameRevision: draft.revision,
        ai,
      }),
    api.ValidationError,
  );
  assert.equal(db.listSessions(created.id).length, sessionCount);
  assert.equal(db.listSessions(draft.id).length, 0);
  assert.equal(db.getGame(created.id).revision, saved.revision);

  const before = db.getSession(second.id);
  db.startRun({
    sessionId: second.id,
    requestId: "metadata-during-run",
    inputHash: "metadata",
    expectedRevision: before.revision,
  });
  const metadata = db.updateSessionMetadata(second.id, {
    name: "  Renamed during run  ",
    pinned: true,
  });
  assert.equal(metadata.name, "Renamed during run");
  assert.equal(metadata.pinned, true);
  const pinOnly = db.updateSessionMetadata(second.id, { pinned: true });
  assert.equal(pinOnly.name, "Renamed during run");
  assert.equal(pinOnly.revision, before.revision);
  assert.equal(pinOnly.updatedAt, before.updatedAt);
  assert.throws(
    () => db.updateSessionMetadata(second.id, { name: 42 }),
    api.ValidationError,
  );
  assert.throws(
    () => db.updateSessionMetadata(second.id, { name: " ".repeat(300) }),
    api.ValidationError,
  );
  assert.throws(
    () => db.updateSessionMetadata(second.id, { name: "x".repeat(257) }),
    api.ValidationError,
  );
  assert.equal(metadata.revision, before.revision);
  assert.equal(metadata.updatedAt, before.updatedAt);
  const committed = db.commitRun(second.id, "metadata-during-run", {
    state: before.state,
    messages: [message(second.id, 0, "The scene continues.")],
    result: { ok: true },
    quest: questCommit(db, second.id, "metadata-during-run"),
  });
  assert.equal(committed.session.name, "Renamed during run");
  assert.equal(committed.session.pinned, true);
  assert.equal(committed.session.revision, before.revision + 1);
  const exported = db.exportSave(second.id);
  assert.equal(exported.session.name, "Renamed during run");
  assert.equal(exported.session.pinned, true);
  const copiedIds = db.importSave(exported);
  const copied = db.getSession(copiedIds.sessionId);
  assert.notEqual(copied.id, second.id);
  assert.equal(copied.name, "Renamed during run");
  assert.equal(copied.pinned, true);
  assert.throws(
    () => db.updateSessionMetadata(second.id, {}),
    api.ValidationError,
  );
  assert.throws(
    () => db.updateSessionMetadata(second.id, { pinned: "yes" }),
    api.ValidationError,
  );
  const cleared = db.updateSessionMetadata(second.id, { name: null });
  assert.equal(cleared.name, undefined);
  assert.equal(cleared.pinned, true);
});

test("session deletion checks revision and running state, then cascades all session data", (t) => {
  const { db, databasePath } = withDb(t);
  const game = db.createGame(definition("delete-session-game"));
  const profile = db.createAiProfile({
    name: "Delete test profile",
    provider: "gemini",
    model: "gemini-test",
    systemPrompt: "A test prompt.",
  });
  const session = db.startSavedSession({
    gameId: game.id,
    expectedGameRevision: game.revision,
    profileId: profile.id,
    sessionId: "delete-session",
  });
  db.startRun({
    sessionId: session.id,
    requestId: "history-run",
    inputHash: "history",
    expectedRevision: session.revision,
  });
  db.commitRun(session.id, "history-run", {
    state: session.state,
    messages: [message(session.id, 0, "Delete cascade needle.")],
    result: { ok: true },
    quest: questCommit(db, session.id, "history-run"),
  });
  db.saveContextTelemetry(session.id, "history-run", {
    contextChars: 10,
    approximateTokens: 3,
    tokenEstimateMethod: "test",
    sections: {},
    selectedLoreIds: [],
    omissions: [],
    toolCalls: 0,
    repairs: 0,
  });
  const revision = db.getSession(session.id).revision;
  db.startRun({
    sessionId: session.id,
    requestId: "active-run",
    inputHash: "active",
    expectedRevision: revision,
  });
  assert.throws(
    () => db.deleteSession(session.id, revision - 1),
    api.ConflictError,
  );
  assert.throws(
    () => db.deleteSession(session.id, revision),
    (error) => error.code === "RUN_IN_PROGRESS",
  );
  assert.ok(db.getSession(session.id));
  assert.ok(db.getSessionAiBinding(session.id));
  db.failRun(session.id, "active-run", { code: "CANCELLED" });

  db.deleteSession(session.id, revision);
  assert.equal(db.getSession(session.id), undefined);
  assert.equal(db.getSessionAiBinding(session.id), undefined);
  assert.equal(db.getContextTelemetry(session.id, "history-run"), undefined);
  const raw = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal(
    raw
      .prepare("SELECT COUNT(*) AS count FROM turns WHERE session_id = ?")
      .get(session.id).count,
    0,
  );
  assert.equal(
    raw
      .prepare(
        "SELECT COUNT(*) AS count FROM messages_fts WHERE messages_fts MATCH 'needle'",
      )
      .get().count,
    0,
  );
  raw.close();
});

test("fresh saved-world sessions leave progressed playthroughs and history unchanged", (t) => {
  const { db, databasePath, track } = withDb(t);
  const created = db.createGame(definition("independent-world"));
  assert.equal(created.revision, 1);
  assert.equal(
    created.resources.find((resource) => resource.id === "yen").initialValue,
    100,
  );

  const first = db.startSavedSession({
    gameId: created.id,
    expectedGameRevision: created.revision,
    name: "First journey",
    ai,
    sessionId: "independent-first",
  });
  assert.equal(first.revision, 1);
  assert.equal(first.nextSequence, 0);
  assert.equal(first.state.resources.yen, 100);

  const progressed = structuredClone(first.state);
  progressed.resources.yen = 25;
  progressed.world.scene = "At the harbor";
  commit(
    db,
    first,
    "first-journey",
    [message(first.id, 0, "The first journey reached the harbor.")],
    { text: "done" },
    progressed,
  );

  const firstBefore = db.getSession(first.id);
  const firstHistory = db.listMessages(first.id).messages;
  assert.equal(firstBefore.nextSequence, 1);
  assert.equal(firstHistory.length, 1);
  assert.equal(
    firstHistory[0].content,
    "The first journey reached the harbor.",
  );

  const revised = definition("independent-world");
  revised.title = "A revised world";
  const saved = db.updateGame(created.id, revised, created.revision);
  assert.equal(saved.revision, 2);
  assert.equal(db.getGame(created.id).revision, saved.revision);
  const gameBeforeStart = db.getGame(created.id);

  const second = db.startSavedSession({
    gameId: created.id,
    expectedGameRevision: saved.revision,
    name: "Second journey",
    ai,
    sessionId: "independent-second",
  });
  assert.notEqual(second.id, first.id);
  assert.equal(second.gameId, first.gameId);
  assert.equal(second.gameId, created.id);
  assert.equal(second.revision, 1);
  assert.equal(second.nextSequence, 0);
  assert.equal(second.state.resources.yen, 100);
  assert.equal(
    second.state.world.scene,
    definition().scenario.startingSituation,
  );
  assert.equal(second.definitionSnapshot.title, "A revised world");
  assert.equal(second.definitionSnapshot.id, created.id);
  assert.deepEqual(db.listMessages(second.id).messages, []);
  assert.equal(db.listMessages(second.id).hasMore, false);

  assert.deepEqual(db.getSession(first.id), firstBefore);
  assert.deepEqual(db.listMessages(first.id).messages, firstHistory);
  assert.equal(db.getSession(first.id).state.resources.yen, 25);
  assert.equal(db.getSession(first.id).state.world.scene, "At the harbor");
  assert.equal(
    db.getSession(first.id).definitionSnapshot.title,
    "Lantern Cafe",
  );
  assert.deepEqual(db.getGame(created.id), gameBeforeStart);
  assert.equal(db.getGame(created.id).revision, saved.revision);
  assert.equal(db.getGame(created.id).title, "A revised world");

  db.close();
  const reopened = new api.GameDatabase(databasePath);
  track(reopened);

  const firstAfter = reopened.getSession(first.id);
  const secondAfter = reopened.getSession(second.id);
  assert.deepEqual(firstAfter, firstBefore);
  assert.deepEqual(secondAfter, second);
  assert.deepEqual(reopened.listMessages(first.id).messages, firstHistory);
  assert.deepEqual(reopened.listMessages(second.id).messages, []);

  assert.equal(firstAfter.state.resources.yen, 25);
  assert.equal(firstAfter.state.world.scene, "At the harbor");
  assert.equal(firstAfter.definitionSnapshot.title, "Lantern Cafe");
  assert.equal(firstAfter.revision, 2);
  assert.equal(firstAfter.nextSequence, 1);
  assert.equal(secondAfter.state.resources.yen, 100);
  assert.equal(secondAfter.definitionSnapshot.title, "A revised world");
  assert.equal(secondAfter.revision, 1);
  assert.equal(secondAfter.nextSequence, 0);
  assert.deepEqual(reopened.getGame(created.id), gameBeforeStart);
  assert.equal(reopened.listSessions(created.id).length, 2);
});

function traceTelemetry(trace) {
  return {
    contextChars: 10,
    approximateTokens: 3,
    tokenEstimateMethod: "test",
    sections: {},
    selectedLoreIds: [],
    omissions: [],
    toolCalls: 0,
    repairs: 0,
    trace,
  };
}

test("context traces validate classifications and stay readable for legacy rows", (t) => {
  const { db, databasePath, track } = withDb(t);
  const session = start(db).session.value;
  commit(db, session, "run-legacy", [message(session.id, 0, "Legacy turn.")]);
  const legacyTrace = {
    events: [
      {
        kind: "model",
        elapsedMs: 12,
        attempt: 1,
        phase: "initial",
        status: "succeeded",
        finishReason: "stop",
      },
      {
        kind: "tool",
        elapsedMs: 3,
        name: "run_check",
        status: "failed",
        resultChars: null,
        reason: "unknown check",
      },
      {
        kind: "validation",
        elapsedMs: 1,
        status: "rejected",
        reason: "invalid effect id",
      },
    ],
    dropped: 0,
  };
  const raw = new DatabaseSync(databasePath);
  raw
    .prepare(
      `INSERT INTO context_telemetry(
         session_id, request_id, context_chars, approximate_tokens,
         token_estimate_method, sections_json, selected_lore_ids_json,
         omissions_json, tool_calls, repairs, trace_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      session.id,
      "run-legacy",
      10,
      3,
      "test",
      "{}",
      "[]",
      "[]",
      0,
      0,
      JSON.stringify(legacyTrace),
      "2026-10-01T00:00:02.000Z",
    );
  raw.close();

  const legacy = db.getContextTelemetry(session.id, "run-legacy");
  assert.deepEqual(legacy.trace, {
    events: [
      {
        kind: "model",
        elapsedMs: 12,
        attempt: 1,
        phase: "initial",
        status: "succeeded",
        finishReason: "stop",
      },
      {
        kind: "tool",
        elapsedMs: 3,
        name: "run_check",
        status: "failed",
        resultChars: null,
        reason: "unknown check",
      },
      {
        kind: "validation",
        elapsedMs: 1,
        status: "rejected",
        reason: "invalid effect id",
        textChars: 0,
      },
    ],
    dropped: 0,
  });
  for (const event of legacy.trace.events) {
    assert.equal(Object.hasOwn(event, "outputMode"), false);
    assert.equal(Object.hasOwn(event, "classification"), false);
  }
  assert.equal(
    Object.hasOwn(legacy.trace.events[2], "attempt"),
    false,
    "old validation events must not gain an attempt field",
  );

  commit(db, session, "run-structured", [
    message(session.id, 1, "Structured."),
  ]);
  const structured = [
    {
      kind: "model",
      elapsedMs: 5,
      attempt: 1,
      phase: "initial",
      status: "succeeded",
      finishReason: "tool-calls",
      outputMode: "structured",
      classification: null,
    },
    {
      kind: "tool",
      elapsedMs: 2,
      name: "run_check",
      status: "succeeded",
      resultChars: 40,
      reason: null,
      classification: null,
    },
    {
      kind: "validation",
      elapsedMs: 1,
      status: "rejected",
      reason: "effect tidak dikenal",
      textChars: 120,
      attempt: 2,
      classification: "effect_id_invalid",
    },
    {
      kind: "validation",
      elapsedMs: 1,
      status: "accepted",
      reason: null,
      textChars: 300,
      attempt: 3,
      classification: null,
    },
    {
      kind: "model",
      elapsedMs: 7,
      attempt: 2,
      phase: "repair",
      status: "failed",
      finishReason: "content-filter",
      outputMode: "legacy_fallback",
      classification: "content_filtered",
    },
    ...[
      "json_syntax_invalid",
      "response_schema_invalid",
      "tool_input_invalid",
      "tool_name_unknown",
    ].map((classification) => ({
      kind: "validation",
      elapsedMs: 1,
      status: "rejected",
      reason: "rejected",
      textChars: 1,
      classification,
    })),
    { kind: "repair", elapsedMs: 0 },
    {
      kind: "cache",
      elapsedMs: 1,
      operation: "bypass",
      status: "succeeded",
      reason: "repair",
      tokenCount: null,
    },
    {
      kind: "outcome",
      elapsedMs: 30,
      status: "failed",
      classification: "content_filtered",
      attempt: 2,
      outputMode: "legacy_fallback",
    },
  ];
  const telemetry = traceTelemetry({
    events: structured,
    dropped: 1,
    version: 1,
  });
  db.saveContextTelemetry(session.id, "run-structured", telemetry);
  db.saveContextTelemetry(session.id, "run-structured", telemetry);
  assert.deepEqual(db.getContextTelemetry(session.id, "run-structured"), {
    ...telemetry,
    trace: { events: structured, dropped: 1, version: 1 },
  });

  commit(db, session, "run-accepted", [message(session.id, 2, "Accepted.")]);
  const accepted = traceTelemetry({
    events: [
      {
        kind: "outcome",
        elapsedMs: 30,
        status: "accepted",
        classification: null,
        attempt: 2,
        outputMode: "structured",
      },
    ],
    dropped: 0,
  });
  db.saveContextTelemetry(session.id, "run-accepted", accepted);
  assert.deepEqual(
    db.getContextTelemetry(session.id, "run-accepted").trace.events[0],
    {
      kind: "outcome",
      elapsedMs: 30,
      status: "accepted",
      classification: null,
      attempt: 2,
      outputMode: "structured",
    },
  );

  commit(db, session, "run-unclassified", [
    message(session.id, 3, "Unclassified failure."),
  ]);
  const unclassified = traceTelemetry({
    events: [
      {
        kind: "outcome",
        elapsedMs: 7,
        status: "failed",
        classification: null,
        attempt: null,
        outputMode: "legacy",
      },
    ],
    dropped: 0,
  });
  db.saveContextTelemetry(session.id, "run-unclassified", unclassified);
  assert.deepEqual(
    db.getContextTelemetry(session.id, "run-unclassified").trace.events[0],
    {
      kind: "outcome",
      elapsedMs: 7,
      status: "failed",
      classification: null,
      attempt: null,
      outputMode: "legacy",
    },
  );

  const invalid = [
    {
      events: [
        {
          kind: "model",
          elapsedMs: 5,
          attempt: 1,
          phase: "initial",
          status: "succeeded",
          finishReason: "stop",
          outputMode: "schema",
        },
      ],
      dropped: 0,
    },
    {
      events: [
        {
          kind: "validation",
          elapsedMs: 1,
          status: "rejected",
          reason: "x",
          textChars: 1,
          classification: "quality",
        },
      ],
      dropped: 0,
    },
    {
      events: [
        {
          kind: "validation",
          elapsedMs: 1,
          status: "accepted",
          reason: null,
          textChars: 1,
          attempt: 0,
          classification: null,
        },
      ],
      dropped: 0,
    },
    {
      events: [
        {
          kind: "outcome",
          elapsedMs: 30,
          status: "failed",
          classification: "timeout",
          attempt: 1,
          outputMode: "structured",
          mode: "structured",
        },
      ],
      dropped: 0,
    },
    {
      events: [
        { kind: "outcome", elapsedMs: 30, status: "failed", attempt: 1 },
      ],
      dropped: 0,
    },
    {
      events: [
        {
          kind: "outcome",
          elapsedMs: 30,
          status: "failed",
          classification: "timeout",
          attempt: 0,
          outputMode: "structured",
        },
      ],
      dropped: 0,
    },
    {
      events: [
        {
          kind: "outcome",
          elapsedMs: 30,
          status: "accepted",
          classification: null,
          attempt: 1,
          outputMode: "structured",
        },
        {
          kind: "outcome",
          elapsedMs: 31,
          status: "failed",
          classification: "timeout",
          attempt: 2,
          outputMode: "structured",
        },
      ],
      dropped: 0,
    },
  ];
  for (const trace of invalid) {
    assert.throws(
      () =>
        db.saveContextTelemetry(
          session.id,
          "run-accepted",
          traceTelemetry(trace),
        ),
      api.ValidationError,
      JSON.stringify(trace),
    );
  }
  db.close();
  const reopened = new api.GameDatabase(databasePath);
  track(reopened);
  assert.deepEqual(
    reopened.getContextTelemetry(session.id, "run-structured"),
    telemetry,
  );
  assert.deepEqual(
    reopened.getContextTelemetry(session.id, "run-legacy").trace,
    legacy.trace,
  );
});

test("schema 8 upgrades AI request ledger for world seed attempts", (t) => {
  const { db, databasePath, track } = withDb(t);
  const prior = db.startAiRequest({
    kind: "connection_test",
    attempt: 1,
    provider: "custom",
    model: "migration-model",
  });
  db.finishAiRequest(prior.id, {
    status: "succeeded",
    usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
    latencyMs: 42,
  });
  db.close();

  const legacy = new DatabaseSync(databasePath);
  legacy.exec(`
    DROP INDEX IF EXISTS ai_usage_by_session;
    DROP INDEX IF EXISTS ai_usage_by_run;
    DROP INDEX IF EXISTS ai_attempt_once;
    ALTER TABLE ai_requests RENAME TO ai_requests_schema_v8;
    CREATE TABLE ai_requests (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      request_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('turn','opening','choices','connection_test')),
      attempt INTEGER NOT NULL CHECK (attempt > 0),
      provider TEXT NOT NULL CHECK (provider IN ('gemini','openrouter','custom')),
      model TEXT NOT NULL,
      input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
      output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
      total_tokens INTEGER CHECK (total_tokens IS NULL OR total_tokens >= 0),
      cached_input_tokens INTEGER CHECK (cached_input_tokens IS NULL OR cached_input_tokens >= 0),
      reasoning_tokens INTEGER CHECK (reasoning_tokens IS NULL OR reasoning_tokens >= 0),
      status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','unknown')),
      latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
      finish_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO ai_requests (
      id,
      session_id,
      request_id,
      kind,
      attempt,
      provider,
      model,
      input_tokens,
      output_tokens,
      total_tokens,
      cached_input_tokens,
      reasoning_tokens,
      status,
      latency_ms,
      finish_reason,
      created_at,
      updated_at
    )
    SELECT
      id,
      session_id,
      request_id,
      kind,
      attempt,
      provider,
      model,
      input_tokens,
      output_tokens,
      total_tokens,
      cached_input_tokens,
      reasoning_tokens,
      status,
      latency_ms,
      finish_reason,
      created_at,
      updated_at
    FROM ai_requests_schema_v8;
    DROP TABLE ai_requests_schema_v8;
    PRAGMA user_version = 8;
  `);
  legacy.close();

  const upgraded = new api.GameDatabase(databasePath);
  track(upgraded);
  const worldSeed = upgraded.startAiRequest({
    kind: "world_seed",
    attempt: 1,
    provider: "custom",
    model: "migration-model",
  });
  upgraded.finishAiRequest(worldSeed.id, {
    status: "unknown",
    latencyMs: 10,
  });
  const inspect = new DatabaseSync(databasePath, { readOnly: true });
  try {
    assert.deepEqual(
      inspect
        .prepare(
          "SELECT kind, status, input_tokens, output_tokens, total_tokens FROM ai_requests ORDER BY rowid",
        )
        .all()
        .map((row) => ({ ...row })),
      [
        {
          kind: "connection_test",
          status: "succeeded",
          input_tokens: 5,
          output_tokens: 7,
          total_tokens: 12,
        },
        {
          kind: "world_seed",
          status: "unknown",
          input_tokens: null,
          output_tokens: null,
          total_tokens: null,
        },
      ],
    );
  } finally {
    inspect.close();
  }
});

test("schema 12 ai_requests ledger migrates to schema 13 and aggregates usage annotations", (t) => {
  const { db, databasePath, track } = withDb(t);
  const started = start(db, definition("game-v12-ledger"), "session-v12-ledger")
    .session.value;
  const currentSession = db.getSession(started.id);
  db.startRun({
    sessionId: started.id,
    requestId: "req-v12-existing",
    inputHash: "hash-v12-existing",
    expectedRevision: currentSession.revision,
  });
  const existingReq = db.startAiRequest({
    sessionId: started.id,
    requestId: "req-v12-existing",
    kind: "turn",
    attempt: 1,
    provider: "gemini",
    model: "gemini-4-hydrogen",
  });
  db.finishAiRequest(existingReq.id, {
    status: "succeeded",
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    latencyMs: 25,
    finishReason: "stop",
  });
  db.failRun(started.id, "req-v12-existing", {
    code: "ERR_DONE",
    message: "closed before migration",
  });
  db.close();

  const legacy = new DatabaseSync(databasePath);
  legacy.exec(`
    CREATE TABLE ai_requests_v13_backup AS SELECT
      id, session_id, request_id, kind, attempt, provider, model,
      input_tokens, output_tokens, total_tokens,
      cached_input_tokens, reasoning_tokens,
      status, latency_ms, finish_reason, created_at, updated_at
    FROM ai_requests;
    DROP TABLE ai_requests;
    CREATE TABLE ai_requests (
      id TEXT PRIMARY KEY,
      session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      request_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('opening', 'turn', 'choices', 'connection_test', 'world_seed')),
      attempt INTEGER NOT NULL,
      provider TEXT NOT NULL CHECK (provider IN ('gemini', 'openrouter', 'custom')),
      model TEXT NOT NULL,
      input_tokens INTEGER,
      output_tokens INTEGER,
      total_tokens INTEGER,
      cached_input_tokens INTEGER,
      reasoning_tokens INTEGER,
      status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'unknown')),
      latency_ms INTEGER,
      finish_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO ai_requests SELECT * FROM ai_requests_v13_backup;
    DROP TABLE ai_requests_v13_backup;
    PRAGMA user_version = 12;
  `);
  legacy.close();

  const upgraded = new api.GameDatabase(databasePath);
  track(upgraded);

  const inspectMigrated = new DatabaseSync(databasePath, { readOnly: true });
  let migratedRow;
  try {
    migratedRow = inspectMigrated
      .prepare(
        `SELECT phase, output_mode, schema_error_category, tool_error_category, run_outcome
         FROM ai_requests WHERE id = ?`,
      )
      .get(existingReq.id);
  } finally {
    inspectMigrated.close();
  }
  assert.equal(migratedRow?.phase, null);
  assert.equal(migratedRow?.output_mode, null);
  assert.equal(migratedRow?.schema_error_category, null);
  assert.equal(migratedRow?.tool_error_category, null);
  assert.equal(migratedRow?.run_outcome, null);

  upgraded.startRun({
    sessionId: started.id,
    requestId: "req-v13-annotated",
    inputHash: "hash-v13-annotated",
    expectedRevision: currentSession.revision,
  });
  const attempt1 = upgraded.startAiRequest({
    sessionId: started.id,
    requestId: "req-v13-annotated",
    kind: "turn",
    attempt: 1,
    provider: "openrouter",
    model: "openai/gpt-4o-mini",
  });
  upgraded.annotateAiRequest(attempt1.id, {
    phase: "initial",
    outputMode: "structured",
    schemaErrorCategory: "response_schema_invalid",
    toolErrorCategory: "tool_rejected",
  });
  upgraded.finishAiRequest(attempt1.id, {
    status: "succeeded",
    usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
    latencyMs: 30,
    finishReason: "stop",
  });

  const attempt2 = upgraded.startAiRequest({
    sessionId: started.id,
    requestId: "req-v13-annotated",
    kind: "turn",
    attempt: 2,
    provider: "openrouter",
    model: "openai/gpt-4o-mini",
  });
  upgraded.annotateAiRequest(attempt2.id, {
    phase: "repair",
    outputMode: "legacy_fallback",
  });
  upgraded.finishAiRequest(attempt2.id, {
    status: "succeeded",
    usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
    latencyMs: 18,
    finishReason: "stop",
  });
  upgraded.finishAiRunOutcome(started.id, "req-v13-annotated", "accepted");
  upgraded.close();

  const reopened = new api.GameDatabase(databasePath);
  track(reopened);
  const requestSummary = reopened.getUsageSummary(
    started.id,
    "req-v13-annotated",
  );
  assert.equal(requestSummary.requests, 2);
  assert.equal(requestSummary.repairs, 1);
  assert.deepEqual(requestSummary.outputModes, {
    structured: 1,
    legacy_fallback: 1,
  });
  assert.deepEqual(requestSummary.schemaErrorCategories, {
    response_schema_invalid: 1,
  });
  assert.deepEqual(requestSummary.toolErrorCategories, {
    tool_rejected: 1,
  });
  assert.equal(requestSummary.runOutcome, "accepted");

  const sessionSummary = reopened.getUsageSummary(started.id);
  assert.equal(sessionSummary.requests, 3);
  assert.equal(sessionSummary.repairs, 1);
  assert.equal(sessionSummary.runOutcome, null);
});

test("a backup that starts during a write transaction on its source still completes", async (t) => {
  // Regression for nodejs/node#66760: node:sqlite rejects with errcode 0
  // "not an error" when the first backup step meets SQLITE_BUSY/LOCKED.
  const directory = mkdtempSync(join(tmpdir(), "fworld-backup-"));
  const source = new DatabaseSync(join(directory, "source.sqlite"));
  t.after(() => {
    source.close();
    rmSync(directory, { recursive: true, force: true });
  });
  source.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x BLOB)");
  const insert = source.prepare("INSERT INTO t VALUES (randomblob(4000))");
  for (let index = 0; index < 300; index += 1) insert.run();

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const target = join(directory, `copy-${attempt}.sqlite`);
    source.exec("BEGIN IMMEDIATE");
    insert.run();
    const job = api.backupSqlite(source, target);
    const until = Date.now() + 30;
    while (Date.now() < until);
    source.exec("COMMIT");
    await job;
    const copy = new DatabaseSync(target, { readOnly: true });
    const rows = Number(copy.prepare("SELECT count(*) AS n FROM t").get().n);
    copy.close();
    assert.ok(rows >= 300 + attempt, `copy ${attempt} has ${rows} rows`);
  }
});

function schemaSnapshot(databasePath) {
  const inspect = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return {
      version: Number(
        inspect.prepare("PRAGMA user_version").get().user_version,
      ),
      tables: inspect
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .all()
        .map((row) => row.name),
      sessions: inspect
        .prepare("SELECT id, quest_state_json FROM sessions ORDER BY id")
        .all()
        .map((row) => ({ ...row })),
      messages: Number(
        inspect.prepare("SELECT COUNT(*) AS count FROM messages").get().count,
      ),
    };
  } finally {
    inspect.close();
  }
}

// Rollback safety: an older binary meets a newer file and the current binary
// meets a file from a future release. Either way the open must fail without
// touching the file, so the user can still go back to a matching binary.
test("a database from a newer schema is refused and left untouched", (t) => {
  const { db, databasePath } = withDb(t);
  start(db);
  db.close();
  const raw = new DatabaseSync(databasePath);
  raw.exec(`PRAGMA user_version = ${api.SCHEMA_VERSION + 1};`);
  raw.close();
  const before = schemaSnapshot(databasePath);

  assert.throws(
    () => new api.GameDatabase(databasePath),
    (error) => error.code === "SCHEMA_VERSION",
  );

  // The refused file is released, so it can be swapped for a backup now.
  renameSync(databasePath, `${databasePath}.refused`);
  renameSync(`${databasePath}.refused`, databasePath);
  assert.deepEqual(schemaSnapshot(databasePath), before);
});

test("a migration that fails part-way leaves the old schema and data in place", (t) => {
  const { db, databasePath } = withDb(t);
  const started = start(db);
  const sessionId = started.session.value.id;
  db.close();
  // A v11 file whose session lost its quest snapshot while its quest ledger
  // survived: the upgrade must stop, not invent state over the ledger.
  const raw = new DatabaseSync(databasePath);
  raw
    .prepare(
      `INSERT INTO quest_events (session_id, sequence, event_id, run_id, revision,
        actor, source, evidence_json, visibility, known_by_json, occurred_at)
       VALUES (?, 0, 'orphan-event', 'orphan-run', 0, 'player', 'player', '{}',
        'public', '[]', '2026-12-08T00:00:00.000Z')`,
    )
    .run(sessionId);
  raw
    .prepare("UPDATE sessions SET quest_state_json = NULL WHERE id = ?")
    .run(sessionId);
  raw.exec("DROP TABLE world_events; PRAGMA user_version = 11;");
  raw.close();
  const before = schemaSnapshot(databasePath);
  assert.equal(before.tables.includes("world_events"), false);

  assert.throws(
    () => new api.GameDatabase(databasePath),
    (error) => error instanceof api.CorruptDatabaseError,
  );
  // The tables the upgrade would have created and the version bump roll back
  // together, so the file still opens in a v11 binary.

  // The refused file is released, so it can be swapped for a backup now.
  renameSync(databasePath, `${databasePath}.refused`);
  renameSync(`${databasePath}.refused`, databasePath);
  assert.deepEqual(schemaSnapshot(databasePath), before);
});

function snapshotFiles(directory) {
  return readdirSync(directory).filter((name) => name.includes(".pre-v"));
}

function rewindToV10(databasePath) {
  const raw = new DatabaseSync(databasePath);
  raw.exec(
    "DROP TRIGGER session_start_result_tombstone; DROP TABLE session_start_results; DROP TABLE world_events; PRAGMA user_version = 10;",
  );
  raw.close();
}

// An in-place upgrade leaves the user no way back unless the old file is kept,
// so the first open by a newer binary copies it aside before migrating.
test("upgrading an older database keeps a snapshot the old binary can open", async (t) => {
  const { db, databasePath, directory, track } = withDb(t);
  assert.deepEqual(snapshotFiles(directory), []);
  start(db);
  db.close();
  rewindToV10(databasePath);
  const before = schemaSnapshot(databasePath);

  const upgraded = new api.GameDatabase(databasePath);
  track(upgraded);
  assert.equal(schemaSnapshot(databasePath).version, api.SCHEMA_VERSION);
  assert.deepEqual(snapshotFiles(directory), ["fworld.sqlite.pre-v10.sqlite"]);
  const snapshotPath = join(directory, "fworld.sqlite.pre-v10.sqlite");
  assert.deepEqual(schemaSnapshot(snapshotPath), before);

  // Opening an up-to-date file again copies nothing.
  upgraded.close();
  track(new api.GameDatabase(databasePath));
  assert.deepEqual(snapshotFiles(directory), ["fworld.sqlite.pre-v10.sqlite"]);

  // Restoring an old backup migrates a staged copy; the backup itself is the
  // way back, so no snapshot is left beside the restored file.
  const restorePath = join(directory, "restored", "fworld.sqlite");
  track(await api.GameDatabase.restoreFrom(snapshotPath, restorePath));
  assert.deepEqual(snapshotFiles(join(directory, "restored")), []);
});

test("an upgrade whose snapshot cannot be written leaves the database untouched", (t) => {
  const { db, databasePath, directory } = withDb(t);
  start(db);
  db.close();
  rewindToV10(databasePath);
  mkdirSync(join(directory, "fworld.sqlite.pre-v10.sqlite"));
  const before = schemaSnapshot(databasePath);

  assert.throws(
    () => new api.GameDatabase(databasePath),
    (error) => error.code === "MIGRATION_SNAPSHOT",
  );
  assert.deepEqual(schemaSnapshot(databasePath), before);
  assert.deepEqual(snapshotFiles(directory), ["fworld.sqlite.pre-v10.sqlite"]);
});

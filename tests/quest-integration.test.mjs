import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { narratorWireText } from "./narrator-wire.mjs";
import { createServer } from "vite";

let vite;
let databaseApi;
let serverApi;
let questStorageApi;
let questTurnApi;
let questProposalApi;

test.before(async () => {
  vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  [databaseApi, serverApi, questStorageApi, questTurnApi, questProposalApi] =
    await Promise.all([
      vite.ssrLoadModule("/server/db.ts"),
      vite.ssrLoadModule("/server/main.ts"),
      vite.ssrLoadModule("/server/quest-storage.ts"),
      vite.ssrLoadModule("/server/quest-turn.ts"),
      vite.ssrLoadModule("/server/quest-proposals.ts"),
    ]);
});

test.after(async () => {
  await vite?.close();
});

function withDb(t) {
  const directory = mkdtempSync(join(tmpdir(), "fworld-quest-integration-"));
  const databasePath = join(directory, "runtime.sqlite");
  let db = new databaseApi.GameDatabase(databasePath);
  const instances = [db];
  t.after(() => {
    for (const instance of instances) {
      try {
        instance.close();
      } catch {
        // already closed
      }
    }
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    directory,
    databasePath,
    get db() {
      return db;
    },
    track(instance) {
      instances.push(instance);
      return instance;
    },
    reopen() {
      db.close();
      db = new databaseApi.GameDatabase(databasePath);
      instances.push(db);
      return db;
    },
  };
}

function authoredQuest(id, overrides = {}) {
  return {
    version: 1,
    revision: 1,
    id,
    title: id,
    provenance: { kind: "authored", sourceId: "quest-world" },
    prerequisites: [],
    excludesQuestIds: [],
    stages: [
      {
        id: "finish",
        title: "Finish",
        objectives: [
          {
            id: "complete",
            description: "Use the proof token.",
            condition: {
              kind: "flag",
              flagId: "proof-found",
              equals: true,
            },
          },
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["finish"] },
    rewards: [],
    consequences: { failure: [], abandon: [] },
    ...overrides,
  };
}

function gameDefinition() {
  const id = "quest-world";
  return {
    id,
    title: "The Harbor Proof",
    scenario: {
      setting: "A small harbor town.",
      startingSituation: "Ren waits beside the harbor gate.",
    },
    attributes: [],
    resources: [
      { id: "health", name: "Health", min: 0, max: 20, initialValue: 5 },
    ],
    relationships: [],
    npcs: [
      {
        id: "harbor-keeper",
        name: "Keeper",
        personality: ["watchful"],
        goals: ["guard the harbor"],
        privateKnowledge: [],
        initialRelationships: {},
      },
    ],
    items: [
      {
        id: "proof-token",
        name: "Proof token",
        stackable: false,
        consumable: false,
        effects: [{ type: "SET_FLAG", target: "proof-found", value: true }],
        tags: ["evidence"],
      },
    ],
    player: { name: "Ren", attributes: {}, resources: {} },
    startingInventory: [{ itemId: "proof-token", quantity: 1 }],
    worldMap: {
      locations: [
        { id: "loc:harbor", name: "Harbor", aliases: [], npcIds: [] },
      ],
      connections: [],
      flags: { "proof-found": false, "north-abandoned": false },
    },
    startingLocationId: "loc:harbor",
    updatedAt: "2026-10-29T00:00:00.000Z",
    questCatalog: {
      version: 1,
      revision: 1,
      quests: [
        authoredQuest("find-proof", {
          sideId: "south",
          exclusiveGroupId: "allegiance",
          title: "Find the proof",
          stages: [
            {
              id: "present-proof",
              title: "Present the proof",
              objectives: [
                {
                  id: "recover-proof",
                  description: "Use the proof token.",
                  condition: {
                    kind: "flag",
                    flagId: "proof-found",
                    equals: true,
                  },
                },
              ],
            },
          ],
          completion: { mode: "all", stageIds: ["present-proof"] },
          rewards: [
            {
              type: "resource",
              targetId: "health",
              operation: "add",
              value: 3,
            },
          ],
        }),
        authoredQuest("north-side", {
          title: "Stand with the north",
          sideId: "north",
          exclusiveGroupId: "allegiance",
          consequences: {
            failure: [],
            abandon: [{ type: "flag", flagId: "north-abandoned", value: true }],
          },
        }),

        authoredQuest("locked-followup", {
          title: "The next lead",
          prerequisites: ["find-proof"],
        }),
        authoredQuest("keeper-task", {
          title: "Ask the keeper",
          issuerNpcId: "harbor-keeper",
        }),
      ],
    },
  };
}

function jsonRequest(method, body) {
  return {
    method,
    headers: {
      Origin: "http://127.0.0.1:5173",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

function startSession(db, definition, sessionId) {
  const existing = db.getGame(definition.id);
  db.startSessionForDefinition({
    definition: structuredClone(definition),
    ...(existing ? { expectedGameRevision: existing.revision } : {}),
    ai: { provider: "gemini", model: "gemini-4-hydrogen" },
    sessionId,
  });
  return db.getSession(sessionId);
}

async function waitForRun(db, sessionId, requestId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const run = db.getRun(sessionId, requestId);
    if (run && run.status !== "running") return run;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`Run ${requestId} did not finish after 100 event-loop turns.`);
}

test("questless opening world history survives retry, reopen and portable import", (t) => {
  const fixture = withDb(t);
  let db = fixture.db;
  const definition = gameDefinition();
  delete definition.questCatalog;
  const session = startSession(db, definition, "world-history-session");
  const start = {
    sessionId: session.id,
    requestId: "opening\u0001world-history",
    inputHash: "opening",
    expectedRevision: session.revision,
    kind: "opening",
  };
  db.startRun(start);
  const message = {
    id: "world-history-message",
    sessionId: session.id,
    turnId: "world-history-turn",
    sequence: session.nextSequence,
    role: "NARRATOR",
    content: "The harbor wakes.",
    visibility: "private",
    knownBy: ["player"],
    createdAt: new Date().toISOString(),
  };
  const commit = {
    state: session.state,
    messages: [message],
    result: { text: message.content },
  };
  const committed = db.commitRun(session.id, start.requestId, commit);
  assert.equal(committed.session.revision, session.revision + 1);
  assert.equal(
    db.commitRun(session.id, start.requestId, commit).session.revision,
    committed.session.revision,
  );
  const saved = db.exportSave(session.id);
  assert.equal(saved.version, 4);
  assert.equal(saved.quest, undefined);
  assert.equal(saved.worldEvents.events.length, 1);
  assert.equal(saved.worldEvents.events[0].runId, start.requestId);
  assert.deepEqual(saved.worldEvents.events[0].payload, { type: "opening" });
  assert.deepEqual(saved.worldEvents.events[0].evidence.messageIds, [
    message.id,
  ]);
  const tampered = structuredClone(saved);
  tampered.worldEvents.events[0].evidence.messageIds = [
    "another-session-message",
  ];
  assert.throws(() => db.importSave(tampered));
  const exhausted = structuredClone(saved);
  exhausted.worldEvents.events[0].revision = Number.MAX_SAFE_INTEGER;
  assert.throws(
    () => db.importSave(exhausted),
    (error) =>
      error.code === "INVALID_INPUT" &&
      /no safe next session revision/.test(error.message),
  );
  assert.deepEqual(db.exportSave(session.id).worldEvents, saved.worldEvents);
  db = fixture.reopen();
  assert.deepEqual(db.exportSave(session.id).worldEvents, saved.worldEvents);
  const imported = db.importSave(saved);
  const importedSave = db.exportSave(imported.sessionId);
  assert.equal(importedSave.quest, undefined);
  assert.equal(importedSave.worldEvents.events[0].runId, start.requestId);
  assert.equal(
    importedSave.worldEvents.events[0].sessionId,
    imported.sessionId,
  );
  assert.equal(
    importedSave.worldEvents.events[0].evidence.messageIds[0],
    importedSave.messages[0].id,
  );
  assert.deepEqual(db.exportSave(session.id).worldEvents, saved.worldEvents);
});

test("HTTP quest lifecycle persists rewards and isolates sessions", async (t) => {
  const fixture = withDb(t);
  let db = fixture.db;
  const definition = gameDefinition();
  const proof = definition.questCatalog.quests[0];
  proof.stages.push({
    id: "alternative-proof",
    title: "Alternative proof",
    excludesStageIds: ["present-proof"],
    objectives: [
      ...structuredClone(proof.stages[0].objectives),
      {
        id: "at-harbor",
        description: "Be at the harbor.",
        condition: { kind: "location", locationId: "loc:harbor" },
      },
    ],
  });
  const firstSession = startSession(db, definition, "quest-session-a");
  const isolatedSession = startSession(db, definition, "quest-session-b");
  const databaseRef = { current: db, path: fixture.databasePath };
  const server = serverApi.createHttpServer(databaseRef, {
    development: true,
    allowedHosts: ["*"],
    backupDirectory: join(fixture.directory, "backups"),
    envFilePath: join(fixture.directory, ".env"),
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const getQuests = async (sessionId) => {
      const response = await fetch(
        `${base}/sessions/${sessionId}/quests`,
        jsonRequest("GET"),
      );
      assert.equal(response.status, 200);
      return response.json();
    };
    const postCommand = (sessionId, body) =>
      fetch(
        `${base}/sessions/${sessionId}/quests/commands`,
        jsonRequest("POST", body),
      );
    const postItemUse = (sessionId, itemId, body) =>
      fetch(
        `${base}/sessions/${sessionId}/items/${itemId}/use`,
        jsonRequest("POST", body),
      );

    const initialQuestState = db.getQuestSessionState(firstSession.id);
    assert.equal(
      initialQuestState.progress.find(
        ({ questId }) => questId === "locked-followup",
      ).status,
      "locked",
    );
    assert.equal(
      initialQuestState.progress.find(
        ({ questId }) => questId === "keeper-task",
      ).status,
      "available",
    );
    assert.equal(
      firstSession.state.world.activeCharacters.includes("harbor-keeper"),
      false,
    );
    const initialList = await getQuests(firstSession.id);
    assert.deepEqual(
      initialList.quests.map(({ id }) => id),
      ["find-proof", "north-side"],
    );
    assert.equal(initialList.revision, firstSession.revision);

    const accept = {
      requestId: "accept-north-a",
      expectedRevision: initialList.revision,
      command: { type: "accept", questId: "north-side" },
    };
    const acceptedResponse = await postCommand(firstSession.id, accept);
    assert.equal(acceptedResponse.status, 202);
    assert.equal((await acceptedResponse.json()).requestId, accept.requestId);
    assert.equal(
      (await waitForRun(db, firstSession.id, accept.requestId)).status,
      "committed",
    );
    const accepted = db.getSession(firstSession.id);
    assert.equal(accepted.revision, firstSession.revision + 1);
    const offeredSwitch = await getQuests(firstSession.id);
    assert.equal(offeredSwitch.revision, accepted.revision);
    assert.deepEqual(
      offeredSwitch.quests.map(({ id }) => id),
      ["find-proof", "north-side"],
    );
    const switchTarget = offeredSwitch.quests.find(
      ({ id }) => id === "find-proof",
    );
    assert.equal(switchTarget.status, "locked");
    assert.equal(switchTarget.switchableFrom, "north-side");

    const acceptanceReplay = await postCommand(firstSession.id, accept);
    assert.equal(acceptanceReplay.status, 202);
    assert.equal((await acceptanceReplay.json()).status, "succeeded");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(db.getSession(firstSession.id), accepted);
    assert.equal(db.getQuestSessionState(firstSession.id).lastSequence, 1);

    const switchCommand = {
      requestId: "switch-proof-a",
      expectedRevision: accepted.revision,
      command: {
        type: "switch_side",
        fromQuestId: "north-side",
        toQuestId: "find-proof",
      },
    };
    const switchResponse = await postCommand(firstSession.id, switchCommand);
    assert.equal(switchResponse.status, 202);
    assert.equal(
      (await switchResponse.json()).requestId,
      switchCommand.requestId,
    );
    assert.equal(
      (await waitForRun(db, firstSession.id, switchCommand.requestId)).status,
      "committed",
    );
    const switched = db.getSession(firstSession.id);
    const switchedQuest = db.getQuestSessionState(firstSession.id);
    const northProgress = switchedQuest.progress.find(
      ({ questId }) => questId === "north-side",
    );
    const proofProgress = switchedQuest.progress.find(
      ({ questId }) => questId === "find-proof",
    );
    assert.equal(northProgress.abandonedEventId, proofProgress.acceptedEventId);
    assert.equal(
      northProgress.abandonedAtSequence,
      proofProgress.acceptedAtSequence,
    );
    assert.equal(
      switchedQuest.progress.find(({ questId }) => questId === "north-side")
        .status,
      "abandoned",
    );
    assert.equal(
      switchedQuest.progress.find(({ questId }) => questId === "find-proof")
        .status,
      "active",
    );
    assert.equal(switched.state.world.flags["north-abandoned"], true);
    const activeList = await getQuests(firstSession.id);
    assert.equal(
      activeList.quests.find(({ id }) => id === "find-proof").status,
      "active",
    );
    assert.equal(
      activeList.quests.find(({ id }) => id === "north-side").status,
      "abandoned",
    );
    const switchReplay = await postCommand(firstSession.id, switchCommand);
    assert.equal(switchReplay.status, 202);
    assert.equal((await switchReplay.json()).status, "succeeded");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(db.getSession(firstSession.id), switched);
    assert.deepEqual(db.getQuestSessionState(firstSession.id), switchedQuest);

    const stale = await postCommand(firstSession.id, {
      requestId: "stale-switch-proof",
      expectedRevision: accepted.revision,
      command: switchCommand.command,
    });
    assert.equal(stale.status, 409);
    await stale.arrayBuffer();
    assert.deepEqual(db.getSession(firstSession.id), switched);
    assert.equal(
      db
        .getQuestSessionState(firstSession.id)
        .progress.find(({ questId }) => questId === "north-side").status,
      "abandoned",
    );
    assert.equal(
      db
        .getQuestSessionState(firstSession.id)
        .progress.find(({ questId }) => questId === "find-proof").status,
      "active",
    );

    const beforeFailure = db.getSession(isolatedSession.id);
    const fault = new DatabaseSync(fixture.databasePath);
    fault.exec(`CREATE TRIGGER fail_world_event BEFORE INSERT ON world_events
      WHEN NEW.run_id = 'injected-world-failure'
      BEGIN SELECT RAISE(ABORT, 'injected world event failure'); END`);
    const failedResponse = await postCommand(isolatedSession.id, {
      requestId: "injected-world-failure",
      expectedRevision: beforeFailure.revision,
      command: { type: "accept", questId: "find-proof" },
    });
    assert.equal(failedResponse.status, 202);
    assert.equal(
      (await waitForRun(db, isolatedSession.id, "injected-world-failure"))
        .status,
      "failed",
    );
    fault.exec("DROP TRIGGER fail_world_event");
    fault.close();
    assert.deepEqual(db.getSession(isolatedSession.id), beforeFailure);
    assert.equal(db.getQuestSessionState(isolatedSession.id).lastSequence, 0);
    assert.equal(db.exportSave(isolatedSession.id).worldEvents, undefined);

    const isolatedInitialList = await getQuests(isolatedSession.id);
    assert.deepEqual(
      isolatedInitialList.quests.map(({ id }) => id),
      ["find-proof", "north-side"],
    );
    assert.equal(isolatedInitialList.revision, isolatedSession.revision);

    const expectedRevision = activeList.revision;
    const requestId = "use-proof-token";
    const itemUse = { requestId, expectedRevision };
    const itemUseResponse = await postItemUse(
      accepted.id,
      "proof-token",
      itemUse,
    );
    assert.equal(itemUseResponse.status, 202);
    assert.equal((await itemUseResponse.json()).requestId, requestId);
    assert.equal(
      (await waitForRun(db, accepted.id, requestId)).status,
      "committed",
    );

    const completed = db.getSession(accepted.id);
    const completedQuest = db.getQuestSessionState(accepted.id);
    assert.equal(completed.state.world.flags["proof-found"], true);
    assert.equal(completed.state.resources.health, 8);
    assert.equal(completedQuest.progress[0].status, "completed");
    assert.equal(completedQuest.progress[0].stages[1].status, "skipped");
    assert.equal(
      completedQuest.progress[0].stages[0].objectives[0].complete,
      true,
    );
    assert.equal(completedQuest.turnCount, 1);
    assert.equal(db.getSession(isolatedSession.id).state.resources.health, 5);
    assert.equal(
      db.getQuestSessionState(isolatedSession.id).progress[0].status,
      "available",
    );

    const isolatedAccept = {
      requestId: "accept-proof-b",
      expectedRevision: isolatedInitialList.revision,
      command: { type: "accept", questId: "find-proof" },
    };
    const isolatedAcceptResponse = await postCommand(
      isolatedSession.id,
      isolatedAccept,
    );
    assert.equal(isolatedAcceptResponse.status, 202);
    assert.equal(
      (await isolatedAcceptResponse.json()).requestId,
      isolatedAccept.requestId,
    );
    assert.equal(
      (await waitForRun(db, isolatedSession.id, isolatedAccept.requestId))
        .status,
      "committed",
    );
    const activeIsolatedList = await getQuests(isolatedSession.id);
    assert.equal(
      activeIsolatedList.quests.find(({ id }) => id === "find-proof").status,
      "active",
    );
    const acceptedIsolated = db.getSession(isolatedSession.id);
    const abandon = {
      requestId: "abandon-proof-b",
      expectedRevision: activeIsolatedList.revision,
      command: { type: "abandon", questId: "find-proof" },
    };
    const abandonedResponse = await postCommand(isolatedSession.id, abandon);
    assert.equal(abandonedResponse.status, 202);
    assert.equal((await abandonedResponse.json()).requestId, abandon.requestId);
    assert.equal(
      (await waitForRun(db, isolatedSession.id, abandon.requestId)).status,
      "committed",
    );
    assert.equal(
      db.getQuestSessionState(isolatedSession.id).progress[0].status,
      "abandoned",
    );
    assert.equal(
      (await getQuests(isolatedSession.id)).quests.find(
        ({ id }) => id === "find-proof",
      ).status,
      "abandoned",
    );
    assert.equal(db.getSession(firstSession.id).state.resources.health, 8);
    assert.equal(
      db.getQuestSessionState(firstSession.id).progress[0].status,
      "completed",
    );

    db = fixture.reopen();
    databaseRef.current = db;
    const persisted = db.getSession(firstSession.id);
    const persistedQuest = db.getQuestSessionState(firstSession.id);
    assert.equal(persisted.state.resources.health, 8);
    assert.equal(persistedQuest.progress[0].status, "completed");
    assert.equal(persistedQuest.progress[0].stages[1].status, "skipped");
    assert.equal(persisted.state.world.flags["north-abandoned"], true);
    assert.equal(
      persistedQuest.progress.find(({ questId }) => questId === "north-side")
        .status,
      "abandoned",
    );
    assert.equal(
      persistedQuest.progress[0].stages[0].objectives[0].complete,
      true,
    );
    assert.equal(db.getRun(firstSession.id, requestId).status, "committed");
    assert.equal(db.getSession(isolatedSession.id).state.resources.health, 5);
    assert.equal(
      db.getQuestSessionState(isolatedSession.id).progress[0].status,
      "abandoned",
    );

    const replayResponse = await postItemUse(
      firstSession.id,
      "proof-token",
      itemUse,
    );
    assert.equal(replayResponse.status, 202);
    assert.equal((await replayResponse.json()).status, "succeeded");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(db.getSession(firstSession.id), persisted);
    assert.deepEqual(db.getQuestSessionState(firstSession.id), persistedQuest);

    const inspect = new DatabaseSync(fixture.databasePath);
    try {
      const firstRecords = questStorageApi.exportQuestRecords(
        inspect,
        firstSession.id,
      );
      const isolatedRecords = questStorageApi.exportQuestRecords(
        inspect,
        isolatedSession.id,
      );
      assert.deepEqual(
        firstRecords.events
          .map(({ eventRecord }) => eventRecord)
          .filter(({ type }) => type === "signal_committed")
          .map(({ signalId }) => signalId),
        ["flag:north-abandoned:true", "flag:proof-found:true"],
      );
      assert.deepEqual(
        firstRecords.memoryNotes
          .map(({ transition }) => transition.kind)
          .sort(),
        [
          "abandoned",
          "accepted",
          "accepted",
          "completed",
          "objective_completed",
          "objective_completed",
          "stage_completed",
        ],
      );
      assert.ok(
        firstRecords.memoryNotes.some(
          ({ questId, transition }) =>
            questId === "find-proof" &&
            transition.kind === "objective_completed" &&
            transition.stageId === "alternative-proof" &&
            transition.objectiveId === "at-harbor",
        ),
      );
      const eventById = new Map(
        firstRecords.events.map((entry) => [entry.eventRecord.eventId, entry]),
      );
      for (const note of firstRecords.memoryNotes) {
        const stored = eventById.get(note.eventId);
        assert.ok(stored);
        assert.equal(note.runId, stored.runId);
        assert.equal(note.revision, stored.revision);
        assert.equal(note.actor, stored.actor);
        assert.equal(note.sequence, stored.eventRecord.sequence);
        assert.equal(note.visibility, stored.visibility);
        assert.deepEqual(note.knownBy, stored.knownBy);
        assert.equal(note.occurredAt, stored.occurredAt);
      }
      const switchEvents = firstRecords.events.filter(
        ({ eventRecord }) =>
          eventRecord.type === "command" &&
          eventRecord.command.type === "switch_side" &&
          eventRecord.command.fromQuestId === "north-side" &&
          eventRecord.command.toQuestId === "find-proof",
      );
      assert.equal(switchEvents.length, 1);
      assert.equal(
        switchEvents[0].eventRecord.eventId,
        northProgress.abandonedEventId,
      );
      assert.equal(
        switchEvents[0].eventRecord.sequence,
        northProgress.abandonedAtSequence,
      );
      assert.equal(
        firstRecords.outboxRecords.filter(
          ({ questId, kind }) => questId === "find-proof" && kind === "reward",
        ).length,
        1,
      );
      assert.equal(
        firstRecords.outboxRecords.filter(
          ({ questId, kind }) => questId === "north-side" && kind === "abandon",
        ).length,
        1,
      );
      assert.deepEqual(
        isolatedRecords.events.map(({ eventRecord }) => eventRecord.type),
        ["command", "command"],
      );
      assert.deepEqual(isolatedRecords.outboxRecords, []);
      const saved = db.exportSave(firstSession.id);
      assert.equal(saved.version, 4);
      assert.equal(saved.worldEvents.coverage, "legacy-incomplete");
      assert.deepEqual(
        saved.worldEvents.events.map((event) => event.runId),
        ["accept-north-a", "switch-proof-a", "use-proof-token"],
      );
      assert.deepEqual(
        saved.worldEvents.events.map((event) => event.sequence),
        [1, 2, 3],
      );
      assert.deepEqual(
        saved.worldEvents.events.map((event) => event.payload.type),
        ["quest_command", "quest_command", "item_use"],
      );
      assert.equal(saved.worldEvents.events[2].payload.itemId, "proof-token");
      assert.ok(
        saved.worldEvents.events.every(
          (event) => event.evidence.questEventIds.length > 0,
        ),
      );
      assert.ok(
        saved.worldEvents.events.every(
          (event) => event.visibility === "private",
        ),
      );
      assert.equal(saved.quest.version, 5);
      assert.equal(saved.quest.records.memoryNotes.length, 7);
      assert.equal(saved.quest.definitionSnapshots.length, 1);
      assert.ok(
        saved.quest.replayEvidence.every(
          (entry) => !("definitionSnapshot" in entry),
        ),
      );
      const imported = db.importSave(saved);
      assert.equal(
        db.getQuestSessionState(imported.sessionId).progress[0].stages[1]
          .status,
        "skipped",
      );
      const importedEvents = db.exportSave(imported.sessionId).worldEvents
        .events;
      assert.deepEqual(
        importedEvents.map((event) => event.runId),
        saved.worldEvents.events.map((event) => event.runId),
      );
      assert.ok(
        importedEvents.every((event) => event.sessionId === imported.sessionId),
      );
      assert.notDeepEqual(
        importedEvents[0].evidence.messageIds,
        saved.worldEvents.events[0].evidence.messageIds,
      );
      assert.equal(
        db.exportSave(isolatedSession.id).worldEvents.events.length,
        2,
      );
      assert.deepEqual(
        db.exportSave(imported.sessionId).quest.records.memoryNotes,
        saved.quest.records.memoryNotes,
      );
      const importedBefore = db.getSession(imported.sessionId);
      assert.equal(
        importedBefore.revision,
        Math.max(...saved.worldEvents.events.map((event) => event.revision)),
      );
      const reusedResponse = await postItemUse(
        imported.sessionId,
        "proof-token",
        {
          requestId,
          expectedRevision: importedBefore.revision,
        },
      );
      assert.equal(reusedResponse.status, 409);
      assert.equal(
        (await reusedResponse.json()).code,
        "IMPORTED_RUN_ID_CONFLICT",
      );
      assert.equal(db.getRun(imported.sessionId, requestId), undefined);
      assert.deepEqual(db.getSession(imported.sessionId), importedBefore);
      const continuedId = "imported-use-proof";
      const continuedResponse = await postItemUse(
        imported.sessionId,
        "proof-token",
        {
          requestId: continuedId,
          expectedRevision: importedBefore.revision,
        },
      );
      assert.equal(continuedResponse.status, 202);
      assert.equal(
        (await waitForRun(db, imported.sessionId, continuedId)).status,
        "committed",
      );
      assert.equal(
        db.getSession(imported.sessionId).revision,
        importedBefore.revision + 1,
      );
      const continued = db.exportSave(imported.sessionId);
      assert.equal(continued.worldEvents.events.at(-1).runId, continuedId);
      assert.equal(
        continued.quest.records.events.at(-1).revision,
        importedBefore.revision + 1,
      );
      assert.equal(db.getSession(imported.sessionId).state.resources.health, 8);
      assert.deepEqual(db.getSession(firstSession.id), persisted);
      const backupPath = join(fixture.directory, "quest-memory-backup.sqlite");
      const restoredPath = join(
        fixture.directory,
        "quest-memory-restored.sqlite",
      );
      await db.backupTo(backupPath);
      const restoredDb = await databaseApi.GameDatabase.restoreFrom(
        backupPath,
        restoredPath,
      );
      fixture.track(restoredDb);
      assert.deepEqual(
        restoredDb.exportSave(firstSession.id).worldEvents,
        saved.worldEvents,
      );
      assert.deepEqual(
        restoredDb.exportSave(firstSession.id).quest.records.memoryNotes,
        saved.quest.records.memoryNotes,
      );
    } finally {
      inspect.close();
    }
  } finally {
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }
});

test("quest issuer availability rejects a dead NPC in a stale presence snapshot", (t) => {
  const fixture = withDb(t);
  const sessionId = "quest-dead-issuer";
  const definition = gameDefinition();
  definition.worldMap.locations[0].npcIds = ["harbor-keeper"];
  startSession(fixture.db, definition, sessionId);
  const session = fixture.db.getSession(sessionId);
  const snapshot = fixture.db.getQuestSessionState(sessionId);
  const priorSnapshot = structuredClone(snapshot);
  const staleState = structuredClone(session.state);
  staleState.world.activeCharacters = [
    ...new Set([...staleState.world.activeCharacters, "harbor-keeper"]),
  ];
  staleState.world.npcLifecycle = { "harbor-keeper": "dead" };

  assert.throws(
    () =>
      questTurnApi.applyQuestEvent({
        sessionId,
        game: session.definitionSnapshot,
        state: staleState,
        snapshot,
        worldMap: fixture.db.getWorldMap(session),
        advancesTurn: false,
        event: {
          type: "command",
          command: { type: "accept", questId: "keeper-task" },
        },
      }),
    (error) => error.code === "NPC_UNAVAILABLE",
  );
  assert.deepEqual(snapshot, priorSnapshot);
});

test("item flag transitions propagate through quest rewards exactly once", async (t) => {
  const { db } = withDb(t);
  const turn = await vite.ssrLoadModule("/server/turn.ts");
  const game = gameDefinition();
  game.worldMap.flags = { "proof-found": false, "second-flag": false };
  const signalQuest = (id, signalId, rewards) =>
    authoredQuest(id, {
      stages: [
        {
          id: "finish",
          title: "Finish",
          objectives: [
            {
              id: "complete",
              description: "Follow the committed signal.",
              condition: { kind: "signal", signalId },
            },
          ],
        },
      ],
      rewards,
    });
  game.questCatalog.quests = [
    signalQuest("first", "flag:proof-found:true", [
      { type: "flag", flagId: "second-flag", value: true },
    ]),
    signalQuest("second", "flag:second-flag:true", [
      { type: "resource", targetId: "health", operation: "add", value: 3 },
    ]),
  ];
  const sessionId = "signal-item-session";
  startSession(db, game, sessionId);
  const run = async (requestId, work) => {
    turn.startSessionRun(db, {
      sessionId,
      requestId,
      expectedRevision: db.getSession(sessionId).revision,
      work,
    });
    const result = await waitForRun(db, sessionId, requestId);
    assert.equal(result.status, "committed", JSON.stringify(result.error));
  };
  await run("accept-first", {
    kind: "quest_command",
    command: { type: "accept", questId: "first" },
  });
  await run("accept-second", {
    kind: "quest_command",
    command: { type: "accept", questId: "second" },
  });
  await run("use-proof", { kind: "item_use", itemId: "proof-token" });
  assert.equal(db.getSession(sessionId).state.resources.health, 8);
  const state = db.getQuestSessionState(sessionId);
  assert.deepEqual(
    state.progress.map((entry) => entry.status),
    ["completed", "completed"],
  );
  const signals = db
    .exportSave(sessionId)
    .quest.records.events.map(({ eventRecord }) => eventRecord)
    .filter(({ type }) => type === "signal_committed")
    .map(({ signalId }) => signalId);
  assert.deepEqual(signals, ["flag:proof-found:true", "flag:second-flag:true"]);
  await run("use-proof-again", { kind: "item_use", itemId: "proof-token" });
  assert.equal(db.getSession(sessionId).state.resources.health, 8);
  assert.equal(
    db
      .exportSave(sessionId)
      .quest.records.events.filter(
        ({ eventRecord }) => eventRecord.type === "signal_committed",
      ).length,
    2,
  );
});

test("committed deadline failure and standalone abandonment persist their consequences", async (t) => {
  const fixture = withDb(t);
  let db = fixture.db;
  const turn = await vite.ssrLoadModule("/server/turn.ts");
  const game = gameDefinition();
  game.worldMap.flags["clock-ticked"] = false;
  game.items.push({
    id: "clock",
    name: "Clock",
    stackable: false,
    consumable: false,
    effects: [{ type: "SET_FLAG", target: "clock-ticked", value: true }],
    tags: ["tool"],
  });
  game.startingInventory.push({ itemId: "clock", quantity: 1 });
  game.questCatalog.quests = [
    authoredQuest("timed", {
      deadline: { turns: 1 },
      consequences: {
        failure: [
          { type: "resource", targetId: "health", operation: "add", value: 2 },
        ],
        abandon: [],
      },
    }),
    authoredQuest("abandonable", {
      consequences: {
        failure: [],
        abandon: [
          { type: "resource", targetId: "health", operation: "add", value: 3 },
        ],
      },
    }),
  ];
  const timedId = "committed-timeout-session";
  const abandonedId = "standalone-abandon-session";
  startSession(db, game, timedId);
  startSession(db, game, abandonedId);
  const run = async (sessionId, requestId, work) => {
    turn.startSessionRun(db, {
      sessionId,
      requestId,
      expectedRevision: db.getSession(sessionId).revision,
      work,
    });
    const result = await waitForRun(db, sessionId, requestId);
    assert.equal(result.status, "committed", JSON.stringify(result.error));
  };
  const status = (sessionId, questId) =>
    db
      .getQuestSessionState(sessionId)
      .progress.find((entry) => entry.questId === questId)?.status;

  await run(timedId, "timed-accept", {
    kind: "quest_command",
    command: { type: "accept", questId: "timed" },
  });
  await run(timedId, "timed-first-turn", { kind: "item_use", itemId: "clock" });
  assert.equal(status(timedId, "timed"), "active");
  assert.equal(db.getSession(timedId).state.resources.health, 5);
  await run(timedId, "timed-expiry", { kind: "item_use", itemId: "clock" });
  assert.equal(status(timedId, "timed"), "failed");
  assert.equal(db.getSession(timedId).state.resources.health, 7);
  await run(timedId, "timed-later-turn", { kind: "item_use", itemId: "clock" });
  assert.equal(db.getSession(timedId).state.resources.health, 7);

  await run(abandonedId, "abandon-accept", {
    kind: "quest_command",
    command: { type: "accept", questId: "abandonable" },
  });
  assert.equal(status(abandonedId, "abandonable"), "active");
  await run(abandonedId, "abandon-command", {
    kind: "quest_command",
    command: { type: "abandon", questId: "abandonable" },
  });
  assert.equal(status(abandonedId, "abandonable"), "abandoned");
  assert.equal(db.getSession(abandonedId).state.resources.health, 8);
  await run(abandonedId, "abandon-later-turn", {
    kind: "item_use",
    itemId: "clock",
  });
  assert.equal(db.getSession(abandonedId).state.resources.health, 8);

  db = fixture.reopen();
  assert.equal(status(timedId, "timed"), "failed");
  assert.equal(db.getSession(timedId).state.resources.health, 7);
  assert.equal(db.getSession(timedId).state.world.flags["clock-ticked"], true);
  assert.equal(status(abandonedId, "abandonable"), "abandoned");
  assert.equal(db.getSession(abandonedId).state.resources.health, 8);
  assert.equal(
    db.getSession(abandonedId).state.world.flags["clock-ticked"],
    true,
  );
});

test("3-A1 & 3-A2: rescue, robbery, and betrayal quest state transitions and consequences surviving save/reload", async (t) => {
  const fixture = withDb(t);
  let db = fixture.db;
  const turn = await vite.ssrLoadModule("/server/turn.ts");
  const game = gameDefinition();

  game.attributes = [
    { id: "courage", name: "Courage", min: 0, max: 20, defaultValue: 5 },
  ];
  game.resources = [
    { id: "health", name: "Health", min: 0, max: 20, initialValue: 10 },
    { id: "gold", name: "Gold", min: 0, max: 100, initialValue: 0 },
    { id: "bounty", name: "Bounty", min: 0, max: 50, initialValue: 0 },
  ];
  game.npcs = [
    {
      id: "captive",
      name: "Captive",
      personality: ["frightened"],
      goals: ["escape"],
      privateKnowledge: [],
      initialRelationships: {},
    },
    {
      id: "guard",
      name: "Guard",
      personality: ["corrupt"],
      goals: ["take bribes"],
      privateKnowledge: [],
      initialRelationships: {},
    },
  ];
  game.worldMap.locations[0].npcIds = ["captive", "guard"];
  game.worldMap.flags = {
    "cell-unlocked": false,
    "vault-looted": false,
    "guard-bribed": false,
    "captive-safe": false,
    "patrol-alerted": false,
    "escape-blocked": false,
  };
  game.items = [
    {
      id: "cell-key",
      name: "Cell key",
      stackable: false,
      consumable: false,
      effects: [{ type: "SET_FLAG", target: "cell-unlocked", value: true }],
      tags: ["tool"],
    },
    {
      id: "lockpick",
      name: "Lockpick",
      stackable: false,
      consumable: false,
      effects: [{ type: "SET_FLAG", target: "vault-looted", value: true }],
      tags: ["tool"],
    },
    {
      id: "bribe-purse",
      name: "Bribe purse",
      stackable: false,
      consumable: false,
      effects: [{ type: "SET_FLAG", target: "guard-bribed", value: true }],
      tags: ["currency"],
    },
    {
      id: "escort-pass",
      name: "Escort pass",
      stackable: false,
      consumable: false,
      effects: [{ type: "SET_FLAG", target: "captive-safe", value: true }],
      tags: ["tool"],
    },
  ];
  game.startingInventory = [
    { itemId: "cell-key", quantity: 1 },
    { itemId: "lockpick", quantity: 1 },
    { itemId: "bribe-purse", quantity: 1 },
    { itemId: "escort-pass", quantity: 1 },
  ];

  const rescueQuest = authoredQuest("rescue-captive", {
    title: "Rescue the Captive",
    sideId: "heroic",
    exclusiveGroupId: "moral-path",
    stages: [
      {
        id: "free-cell",
        title: "Unlock the cell",
        objectives: [
          {
            id: "use-cell-key",
            description: "Unlock the cell with the key.",
            condition: { kind: "flag", flagId: "cell-unlocked", equals: true },
          },
        ],
      },
      {
        id: "escort-captive",
        title: "Escort to safety",
        requires: { mode: "all", stageIds: ["free-cell"] },
        objectives: [
          {
            id: "secure-captive",
            description: "Ensure captive reaches safe location.",
            condition: { kind: "flag", flagId: "captive-safe", equals: true },
          },
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["escort-captive"] },
    rewards: [
      { type: "resource", targetId: "health", operation: "add", value: 5 },
      { type: "attribute", targetId: "courage", operation: "add", value: 2 },
    ],
    consequences: {
      failure: [{ type: "flag", flagId: "escape-blocked", value: true }],
      abandon: [{ type: "flag", flagId: "escape-blocked", value: true }],
    },
  });

  const robberyQuest = authoredQuest("vault-robbery", {
    title: "Rob the Harbor Vault",
    sideId: "criminal",
    exclusiveGroupId: "moral-path",
    stages: [
      {
        id: "crack-vault",
        title: "Crack the vault",
        objectives: [
          {
            id: "loot-vault",
            description: "Pick the vault lock.",
            condition: { kind: "flag", flagId: "vault-looted", equals: true },
          },
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["crack-vault"] },
    rewards: [
      { type: "resource", targetId: "gold", operation: "add", value: 50 },
      { type: "resource", targetId: "bounty", operation: "add", value: 20 },
    ],
    consequences: {
      failure: [{ type: "flag", flagId: "patrol-alerted", value: true }],
      abandon: [{ type: "flag", flagId: "patrol-alerted", value: true }],
    },
  });

  game.questCatalog = {
    version: 1,
    revision: 1,
    quests: [rescueQuest, robberyQuest],
  };

  const sessionId = "rescue-robbery-betrayal-session";
  startSession(db, game, sessionId);

  const run = async (requestId, work) => {
    turn.startSessionRun(db, {
      sessionId,
      requestId,
      expectedRevision: db.getSession(sessionId).revision,
      work,
    });
    const result = await waitForRun(db, sessionId, requestId);
    assert.equal(result.status, "committed", JSON.stringify(result.error));
    return result;
  };
  const heroSessionId = "rescue-completion-session";
  startSession(db, game, heroSessionId);
  for (const [requestId, work] of [
    [
      "hero-accept",
      {
        kind: "quest_command",
        command: { type: "accept", questId: "rescue-captive" },
      },
    ],
    ["hero-unlock", { kind: "item_use", itemId: "cell-key" }],
    ["hero-escort", { kind: "item_use", itemId: "escort-pass" }],
  ]) {
    turn.startSessionRun(db, {
      sessionId: heroSessionId,
      requestId,
      expectedRevision: db.getSession(heroSessionId).revision,
      work,
    });
    const result = await waitForRun(db, heroSessionId, requestId);
    assert.equal(result.status, "committed", JSON.stringify(result.error));
  }
  assert.equal(
    db
      .getQuestSessionState(heroSessionId)
      .progress.find((p) => p.questId === "rescue-captive")?.status,
    "completed",
  );
  assert.equal(db.getSession(heroSessionId).state.resources.health, 15);
  assert.equal(db.getSession(heroSessionId).state.attributes.courage, 7);

  // 1. Accept rescue quest
  await run("accept-rescue", {
    kind: "quest_command",
    command: { type: "accept", questId: "rescue-captive" },
  });

  let questState = db.getQuestSessionState(sessionId);
  assert.equal(
    questState.progress.find((p) => p.questId === "rescue-captive")?.status,
    "active",
  );
  assert.equal(
    questState.progress.find((p) => p.questId === "vault-robbery")?.status,
    "locked",
  );

  // 2. Advance rescue stage 1 via generic item_use
  await run("use-cell-key", { kind: "item_use", itemId: "cell-key" });
  questState = db.getQuestSessionState(sessionId);
  assert.equal(
    questState.progress.find((p) => p.questId === "rescue-captive")?.stages[0]
      .status,
    "completed",
  );
  assert.equal(
    questState.progress.find((p) => p.questId === "rescue-captive")?.stages[1]
      .status,
    "active",
  );

  // 3. Betrayal / side switch: switch from rescue to vault robbery
  await run("betray-rescue-for-robbery", {
    kind: "quest_command",
    command: {
      type: "switch_side",
      fromQuestId: "rescue-captive",
      toQuestId: "vault-robbery",
    },
  });

  questState = db.getQuestSessionState(sessionId);
  const rescueProgress = questState.progress.find(
    (p) => p.questId === "rescue-captive",
  );
  const robberyProgress = questState.progress.find(
    (p) => p.questId === "vault-robbery",
  );
  assert.equal(rescueProgress?.status, "abandoned");
  assert.equal(robberyProgress?.status, "active");

  // Abandon consequence of rescue quest was applied
  let session = db.getSession(sessionId);
  assert.equal(session.state.world.flags["escape-blocked"], true);

  // 4. Complete robbery quest
  await run("use-lockpick", { kind: "item_use", itemId: "lockpick" });
  questState = db.getQuestSessionState(sessionId);
  assert.equal(
    questState.progress.find((p) => p.questId === "vault-robbery")?.status,
    "completed",
  );
  session = db.getSession(sessionId);
  assert.equal(session.state.resources.gold, 50);
  assert.equal(session.state.resources.bounty, 20);

  // 5. Verify persistence across export/save and db reload
  const saved = db.exportSave(sessionId);
  assert.equal(saved.version, 4);
  assert.equal(saved.quest.replayCoverage, "complete");

  db = fixture.reopen();
  const reloadedSession = db.getSession(sessionId);
  const reloadedQuestState = db.getQuestSessionState(sessionId);
  const reloadedHero = db.getSession(heroSessionId);
  const reloadedRescue = db
    .getQuestSessionState(heroSessionId)
    .progress.find((p) => p.questId === "rescue-captive");
  assert.equal(reloadedHero.state.world.flags["captive-safe"], true);
  assert.equal(reloadedHero.state.resources.health, 15);
  assert.equal(reloadedHero.state.attributes.courage, 7);
  assert.equal(reloadedRescue?.status, "completed");
  assert.deepEqual(
    reloadedRescue.stages.map((stage) => stage.status),
    ["completed", "completed"],
  );
  assert.equal(reloadedSession.state.world.flags["escape-blocked"], true);
  assert.equal(reloadedSession.state.resources.gold, 50);
  assert.equal(reloadedSession.state.resources.bounty, 20);
  assert.equal(
    reloadedQuestState.progress.find((p) => p.questId === "rescue-captive")
      ?.status,
    "abandoned",
  );
  assert.equal(
    reloadedQuestState.progress.find((p) => p.questId === "vault-robbery")
      ?.status,
    "completed",
  );

  // Portable save import
  const imported = db.importSave(saved);
  const importedQuestState = db.getQuestSessionState(imported.sessionId);
  const importedSession = db.getSession(imported.sessionId);
  assert.equal(importedSession.state.world.flags["escape-blocked"], true);
  assert.equal(importedSession.state.resources.gold, 50);
  assert.equal(importedSession.state.resources.bounty, 20);
  assert.equal(
    importedQuestState.progress.find((p) => p.questId === "rescue-captive")
      ?.status,
    "abandoned",
  );
  assert.equal(
    importedQuestState.progress.find((p) => p.questId === "vault-robbery")
      ?.status,
    "completed",
  );
});

test("ordinary social turn and authored free-action solution persist without a proposal", async (t) => {
  const fixture = withDb(t);
  let db = fixture.db;
  const turn = await vite.ssrLoadModule("/server/turn.ts");
  const game = gameDefinition();
  game.worldMap.locations[0].npcIds = ["harbor-keeper"];
  const sessionId = "social-and-free-action-session";
  db.startSessionForDefinition({
    definition: game,
    ai: { provider: "openrouter", model: "openai/gpt-4o-mini" },
    sessionId,
  });
  const initialQuest = db.getQuestSessionState(sessionId);
  const initialRevision = db.getSession(sessionId).revision;
  const responses = [
    {
      narrative: "Keeper greets Ren and talks about the weather.",
      effects: [],
    },
    {
      narrative: "Keeper confirms the harbor records provide the proof.",
      effects: [{ type: "SET_FLAG", target: "proof-found", value: true }],
    },
  ];
  const originalFetch = globalThis.fetch;
  let responseIndex = 0;
  globalThis.fetch = async () => {
    const response = responses[responseIndex++];
    assert.ok(response, "Unexpected provider request");
    return new Response(
      JSON.stringify({
        id: `social-fixture-${responseIndex}`,
        object: "chat.completion",
        created: 1,
        model: "openai/gpt-4o-mini",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: narratorWireText(JSON.stringify(response)),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const run = async (requestId, work) => {
    turn.startSessionRun(db, {
      sessionId,
      requestId,
      expectedRevision: db.getSession(sessionId).revision,
      providerKey: "offline-fixture-key",
      work,
    });
    const result = await waitForRun(db, sessionId, requestId);
    assert.equal(result.status, "committed", JSON.stringify(result.error));
  };
  await run("social", {
    kind: "turn",
    input: "I greet Keeper and ask about the weather.",
  });
  const socialSave = db.exportSave(sessionId);
  assert.equal(db.getSession(sessionId).revision, initialRevision + 1);
  assert.ok(
    socialSave.messages.some((message) =>
      message.content.includes("ask about the weather"),
    ),
  );
  assert.ok(
    socialSave.messages.some((message) =>
      message.content.includes("talks about the weather"),
    ),
  );
  assert.deepEqual(
    db.getQuestSessionState(sessionId).progress,
    initialQuest.progress,
  );
  assert.equal(
    socialSave.quest.records.events.some(
      ({ eventRecord }) => eventRecord.type === "proposal",
    ),
    false,
  );
  db = fixture.reopen();
  assert.deepEqual(db.exportSave(sessionId).messages, socialSave.messages);
  assert.deepEqual(
    db.getQuestSessionState(sessionId).progress,
    initialQuest.progress,
  );

  await run("accept-proof", {
    kind: "quest_command",
    command: { type: "accept", questId: "find-proof" },
  });
  await run("free-action-proof", {
    kind: "turn",
    input: "I ask Keeper to verify the proof in the harbor records.",
  });
  const saved = db.exportSave(sessionId);
  assert.equal(db.getSession(sessionId).state.world.flags["proof-found"], true);
  assert.equal(db.getSession(sessionId).state.resources.health, 8);
  assert.equal(
    db
      .getQuestSessionState(sessionId)
      .progress.find((p) => p.questId === "find-proof").status,
    "completed",
  );
  assert.equal(
    saved.quest.records.events.some(
      ({ eventRecord }) => eventRecord.type === "proposal",
    ),
    false,
  );
  assert.equal(responseIndex, 2);
  db = fixture.reopen();
  assert.equal(db.getSession(sessionId).state.world.flags["proof-found"], true);
  assert.equal(db.getSession(sessionId).state.resources.health, 8);
  assert.deepEqual(db.exportSave(sessionId).messages, saved.messages);
  assert.deepEqual(db.exportSave(sessionId).quest, saved.quest);
});

test("3-A4: committed giver return enables a later proposal in the same scene", async (t) => {
  const fixture = withDb(t);
  let db = fixture.db;
  const turn = await vite.ssrLoadModule("/server/turn.ts");
  const sessionId = "giver-lifecycle-proposal-session";
  const game = gameDefinition();
  game.worldMap.locations[0].npcIds = ["harbor-keeper"];
  db.startSessionForDefinition({
    definition: game,
    ai: { provider: "openrouter", model: "openai/gpt-4o-mini" },
    sessionId,
  });

  const candidateProposal = {
    title: "Reopened Harbor Watch",
    description: null,
    grounds: ["I ask Keeper for a quest."],
    stages: [
      {
        title: "Check the perimeter",
        objectives: [
          {
            description: "Check the harbor flags.",
            condition: { kind: "flag", flagName: "proof-found", equals: true },
          },
        ],
      },
    ],
  };

  const responses = [
    {
      narrative: "The keeper falls.",
      effects: [
        {
          type: "NPC_LIFECYCLE_CHANGE",
          npcId: "harbor-keeper",
          transition: "ALIVE_TO_DEAD",
        },
      ],
    },
    {
      narrative: "The keeper returns to life and rejoins Ren.",
      effects: [
        {
          type: "NPC_LIFECYCLE_CHANGE",
          npcId: "harbor-keeper",
          transition: "DEAD_TO_ALIVE",
        },
        { type: "NPC_PRESENCE", npcId: "harbor-keeper", present: true },
      ],
    },
    {
      narrative: "The keeper asks Ren to check the harbor flags.",
      effects: [],
      questProposal: "requested",
    },
    { questProposal: candidateProposal },
  ];
  const originalFetch = globalThis.fetch;
  let responseIndex = 0;
  globalThis.fetch = async () => {
    const response = responses[responseIndex++];
    assert.ok(response, "Unexpected provider request");
    return new Response(
      JSON.stringify({
        id: `giver-fixture-${responseIndex}`,
        object: "chat.completion",
        created: 1,
        model: "openai/gpt-4o-mini",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: narratorWireText(JSON.stringify(response)),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const run = async (requestId, input) => {
    turn.startSessionRun(db, {
      sessionId,
      requestId,
      expectedRevision: db.getSession(sessionId).revision,
      providerKey: "offline-fixture-key",
      work: { kind: "turn", input },
    });
    const result = await waitForRun(db, sessionId, requestId);
    assert.equal(result.status, "committed", JSON.stringify(result.error));
  };

  await run("keeper-dies", "The keeper falls.");
  const dead = db.getSession(sessionId);
  assert.equal(dead.state.world.npcLifecycle["harbor-keeper"], "dead");
  assert.throws(
    () =>
      questProposalApi.compileQuestProposal(candidateProposal, {
        game: dead.definitionSnapshot,
        state: dead.state,
        worldMap: db.getWorldMap(dead),
        proposerNpcId: "harbor-keeper",
        eventId: "proposal-dead-test",
        evidence: {
          playerAction: "I ask Keeper for a quest.",
          narrative: "The keeper asks Ren to check the harbor flags.",
        },
      }),
    (error) => error.code === "NPC_UNAVAILABLE",
  );

  await run("keeper-returns", "I revive the keeper and help them rejoin me.");
  assert.equal(
    db.getSession(sessionId).state.world.npcLifecycle["harbor-keeper"],
    "alive",
  );
  assert.ok(
    db
      .getSession(sessionId)
      .state.world.activeCharacters.includes("harbor-keeper"),
  );
  await run("keeper-proposes", "I ask Keeper for a quest.");

  const saved = db.exportSave(sessionId);
  const events = saved.quest.records.events.map(
    ({ eventRecord }) => eventRecord,
  );
  const returned = events.find(
    (event) =>
      event.type === "npc_lifecycle_changed" &&
      event.from === "dead" &&
      event.to === "alive",
  );
  const proposed = events.find(
    (event) =>
      event.type === "proposal" &&
      event.definition.title === candidateProposal.title,
  );
  assert.ok(returned);
  assert.equal(returned.npcId, "harbor-keeper");
  assert.ok(proposed);
  assert.ok(events.indexOf(returned) < events.indexOf(proposed));
  assert.equal(proposed.definition.issuerNpcId, "harbor-keeper");
  assert.equal(
    saved.quest.snapshot.progress.find(
      (p) => p.questId === proposed.definition.id,
    )?.status,
    "available",
  );

  db = fixture.reopen();
  assert.equal(
    db.getSession(sessionId).state.world.npcLifecycle["harbor-keeper"],
    "alive",
  );
  assert.deepEqual(
    db.exportSave(sessionId).quest.records.events,
    saved.quest.records.events,
  );
  assert.equal(
    db
      .getQuestSessionState(sessionId)
      .progress.find((p) => p.questId === proposed.definition.id)?.status,
    "available",
  );
  turn.startSessionRun(db, {
    sessionId,
    requestId: "keeper-quest-accepted",
    expectedRevision: db.getSession(sessionId).revision,
    work: {
      kind: "quest_command",
      command: { type: "accept", questId: proposed.definition.id },
    },
  });
  const accepted = await waitForRun(db, sessionId, "keeper-quest-accepted");
  assert.equal(accepted.status, "committed", JSON.stringify(accepted.error));
  assert.equal(
    db
      .getQuestSessionState(sessionId)
      .progress.find((p) => p.questId === proposed.definition.id)?.status,
    "active",
  );
});

test("3-A5: alternate-solution quest completion fixture fulfilling a stage via alternative domain path", async (t) => {
  const fixture = withDb(t);
  let db = fixture.db;
  const turn = await vite.ssrLoadModule("/server/turn.ts");
  const game = gameDefinition();

  game.attributes = [
    { id: "stealth", name: "Stealth", min: 0, max: 20, defaultValue: 8 },
  ];
  game.resources = [
    { id: "health", name: "Health", min: 0, max: 20, initialValue: 10 },
  ];
  game.worldMap.flags = {
    "gate-smashed": false,
    "keycard-swiped": false,
    "guard-bribed": false,
  };
  game.items = [
    {
      id: "keycard",
      name: "Electronic keycard",
      stackable: false,
      consumable: false,
      effects: [{ type: "SET_FLAG", target: "keycard-swiped", value: true }],
      tags: ["key"],
    },
    {
      id: "sledgehammer",
      name: "Heavy sledgehammer",
      stackable: false,
      consumable: false,
      effects: [{ type: "SET_FLAG", target: "gate-smashed", value: true }],
      tags: ["weapon"],
    },
    {
      id: "coin-pouch",
      name: "Gold pouch",
      stackable: false,
      consumable: false,
      effects: [{ type: "SET_FLAG", target: "guard-bribed", value: true }],
      tags: ["currency"],
    },
  ];
  game.startingInventory = [
    { itemId: "keycard", quantity: 1 },
    { itemId: "sledgehammer", quantity: 1 },
    { itemId: "coin-pouch", quantity: 1 },
  ];

  // Multi-solution infiltration quest with 3 mutually exclusive solution paths:
  // Path A: brute force (sledgehammer)
  // Path B: tech/stealth (keycard)
  // Path C: bribery (coin pouch)
  // Converging on an exit gate
  const multiPathQuest = authoredQuest("infiltrate-facility", {
    title: "Infiltrate the Facility",
    stages: [
      {
        id: "path-brute-force",
        title: "Smash through the front gate",
        excludesStageIds: ["path-tech-stealth", "path-bribery"],
        objectives: [
          {
            id: "smash-gate",
            description: "Break the gate down.",
            condition: { kind: "flag", flagId: "gate-smashed", equals: true },
          },
        ],
      },
      {
        id: "path-tech-stealth",
        title: "Swipe the electronic keycard",
        excludesStageIds: ["path-brute-force", "path-bribery"],
        objectives: [
          {
            id: "swipe-card",
            description: "Use the electronic keycard.",
            condition: { kind: "flag", flagId: "keycard-swiped", equals: true },
          },
        ],
      },
      {
        id: "path-bribery",
        title: "Bribe the guard",
        excludesStageIds: ["path-brute-force", "path-tech-stealth"],
        objectives: [
          {
            id: "bribe-guard",
            description: "Offer the gold pouch.",
            condition: { kind: "flag", flagId: "guard-bribed", equals: true },
          },
        ],
      },
      {
        id: "reach-terminal",
        title: "Reach the inner terminal",
        requires: {
          mode: "any",
          stageIds: ["path-brute-force", "path-tech-stealth", "path-bribery"],
        },
        objectives: [
          {
            id: "at-location",
            description: "Stand at the harbor.",
            condition: { kind: "location", locationId: "loc:harbor" },
          },
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["reach-terminal"] },
    rewards: [
      { type: "resource", targetId: "health", operation: "add", value: 4 },
    ],
  });

  game.questCatalog = {
    version: 1,
    revision: 1,
    quests: [multiPathQuest],
  };

  const sessionId = "multi-solution-session";
  startSession(db, game, sessionId);

  const run = async (requestId, work) => {
    turn.startSessionRun(db, {
      sessionId,
      requestId,
      expectedRevision: db.getSession(sessionId).revision,
      work,
    });
    const result = await waitForRun(db, sessionId, requestId);
    assert.equal(result.status, "committed", JSON.stringify(result.error));
    return result;
  };

  await run("accept-infiltrate", {
    kind: "quest_command",
    command: { type: "accept", questId: "infiltrate-facility" },
  });

  // Player chooses alternative domain path B: tech keycard swipe
  await run("use-keycard", { kind: "item_use", itemId: "keycard" });

  const questState = db.getQuestSessionState(sessionId);
  const progress = questState.progress.find(
    (p) => p.questId === "infiltrate-facility",
  );
  assert.ok(progress);

  // Stage statuses: path-tech-stealth is completed, competing paths are skipped, reconvergent stage is completed
  const stageStatuses = Object.fromEntries(
    progress.stages.map((stage) => [stage.stageId, stage.status]),
  );
  assert.equal(stageStatuses["path-tech-stealth"], "completed");
  assert.equal(stageStatuses["path-brute-force"], "skipped");
  assert.equal(stageStatuses["path-bribery"], "skipped");
  assert.equal(stageStatuses["reach-terminal"], "completed");
  assert.equal(progress.status, "completed");

  // Reward was applied
  assert.equal(db.getSession(sessionId).state.resources.health, 14);

  const bruteSessionId = "multi-solution-brute-session";
  startSession(db, game, bruteSessionId);
  for (const [requestId, work] of [
    [
      "brute-accept",
      {
        kind: "quest_command",
        command: { type: "accept", questId: "infiltrate-facility" },
      },
    ],
    ["brute-smash", { kind: "item_use", itemId: "sledgehammer" }],
  ]) {
    turn.startSessionRun(db, {
      sessionId: bruteSessionId,
      requestId,
      expectedRevision: db.getSession(bruteSessionId).revision,
      work,
    });
    const result = await waitForRun(db, bruteSessionId, requestId);
    assert.equal(result.status, "committed", JSON.stringify(result.error));
  }
  db = fixture.reopen();
  const bruteProgress = db
    .getQuestSessionState(bruteSessionId)
    .progress.find((p) => p.questId === "infiltrate-facility");
  assert.equal(bruteProgress?.status, "completed");
  assert.deepEqual(
    Object.fromEntries(
      bruteProgress.stages.map((stage) => [stage.stageId, stage.status]),
    ),
    {
      "path-brute-force": "completed",
      "path-tech-stealth": "skipped",
      "path-bribery": "skipped",
      "reach-terminal": "completed",
    },
  );
  assert.equal(
    db.getSession(bruteSessionId).state.world.flags["gate-smashed"],
    true,
  );
  assert.equal(db.getSession(bruteSessionId).state.resources.health, 14);

  // Survives export and save reload
  const exported = db.exportSave(sessionId);
  assert.equal(exported.quest.replayCoverage, "complete");
  const imported = db.importSave(exported);
  const importedProgress = db
    .getQuestSessionState(imported.sessionId)
    .progress.find((p) => p.questId === "infiltrate-facility");
  assert.equal(importedProgress?.status, "completed");
  assert.equal(
    importedProgress.stages.find((s) => s.stageId === "path-tech-stealth")
      ?.status,
    "completed",
  );
  assert.equal(
    importedProgress.stages.find((s) => s.stageId === "path-brute-force")
      ?.status,
    "skipped",
  );
  assert.equal(
    importedProgress.stages.find((s) => s.stageId === "path-bribery")?.status,
    "skipped",
  );
});

test("mapless absent giver returns in a committed turn before a later proposal", async (t) => {
  const fixture = withDb(t);
  let db = fixture.db;
  const turn = await vite.ssrLoadModule("/server/turn.ts");
  const game = gameDefinition();
  delete game.worldMap;
  delete game.startingLocationId;
  delete game.questCatalog;
  game.items = [];
  game.startingInventory = [];
  const sessionId = "mapless-absent-giver";
  db.startSessionForDefinition({
    definition: game,
    ai: { provider: "openrouter", model: "openai/gpt-4o-mini" },
    sessionId,
  });
  const candidate = {
    title: "Harbor recovery",
    description: null,
    grounds: ["I ask Keeper for a quest."],
    stages: [
      {
        title: "Recover strength",
        objectives: [
          {
            description: "Recover health.",
            condition: {
              kind: "resource",
              targetName: "Health",
              operator: "gte",
              value: 10,
            },
          },
        ],
      },
    ],
  };
  const responses = [
    {
      narrative: "Keeper leaves.",
      effects: [
        { type: "NPC_PRESENCE", npcId: "harbor-keeper", present: false },
      ],
    },
    {
      narrative: "Keeper returns.",
      effects: [
        { type: "NPC_PRESENCE", npcId: "harbor-keeper", present: true },
      ],
    },
    {
      narrative: "Keeper asks Ren to recover.",
      effects: [],
      questProposal: "requested",
    },
    { questProposal: candidate },
  ];
  const originalFetch = globalThis.fetch;
  let responseIndex = 0;
  globalThis.fetch = async () => {
    const response = responses[responseIndex++];
    assert.ok(response, "Unexpected provider request");
    return new Response(
      JSON.stringify({
        id: `absent-giver-${responseIndex}`,
        object: "chat.completion",
        created: 1,
        model: "openai/gpt-4o-mini",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: narratorWireText(JSON.stringify(response)),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const run = async (requestId, input) => {
    turn.startSessionRun(db, {
      sessionId,
      requestId,
      expectedRevision: db.getSession(sessionId).revision,
      providerKey: "offline-fixture-key",
      work: { kind: "turn", input },
    });
    const result = await waitForRun(db, sessionId, requestId);
    assert.equal(result.status, "committed", JSON.stringify(result.error));
  };

  await run("keeper-leaves", "Keeper leaves the scene.");
  db = fixture.reopen();
  const absent = db.getSession(sessionId);
  assert.equal(absent.state.world.npcPresence["harbor-keeper"], "absent");
  assert.throws(
    () =>
      questProposalApi.compileQuestProposal(candidate, {
        game: absent.definitionSnapshot,
        state: absent.state,
        worldMap: undefined,
        proposerNpcId: "harbor-keeper",
        eventId: "absent-proposal",
        evidence: {
          playerAction: "I ask Keeper for a quest.",
          narrative: "Keeper asks Ren to recover.",
        },
      }),
    (error) => error.code === "NPC_UNAVAILABLE",
  );
  await run("keeper-returns", "Keeper returns to the scene.");
  db = fixture.reopen();
  assert.equal(
    db.getSession(sessionId).state.world.npcPresence["harbor-keeper"],
    "present",
  );
  await run("keeper-offers", "I ask Keeper for a quest.");
  const saved = db.exportSave(sessionId);
  const proposed = saved.quest.records.events
    .map(({ eventRecord }) => eventRecord)
    .find(
      (event) =>
        event.type === "proposal" && event.definition.title === candidate.title,
    );
  assert.ok(proposed);
  assert.equal(proposed.definition.issuerNpcId, "harbor-keeper");
  db = fixture.reopen();
  assert.deepEqual(
    db.exportSave(sessionId).quest.records.events,
    saved.quest.records.events,
  );
  assert.equal(
    db.getSession(sessionId).state.world.npcPresence["harbor-keeper"],
    "present",
  );
  assert.equal(responseIndex, 4);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "vite";

let vite;
let databaseApi;
let questDomain;
let knowledgeApi;
let harnessApi;

test.before(async () => {
  vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  [databaseApi, questDomain, knowledgeApi, harnessApi] = await Promise.all([
    vite.ssrLoadModule("/server/db.ts"),
    vite.ssrLoadModule("/shared/quest-domain.ts"),
    vite.ssrLoadModule("/server/agent/knowledge.ts"),
    vite.ssrLoadModule("/server/agent/harness.ts"),
  ]);
});

test.after(async () => {
  await vite?.close();
});

function questDefinition(id) {
  return {
    version: 1,
    revision: 1,
    id,
    title: id,
    prerequisites: [],
    excludesQuestIds: [],
    stages: [
      {
        id: "progress",
        title: "Progress",
        objectives: [
          {
            id: "talk-to-aiko",
            description: "Talk to Aiko.",
            condition: { kind: "dialogue_with_npc", npcId: "aiko" },
          },
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["progress"] },
    rewards: [],
    consequences: { failure: [], abandon: [] },
    provenance: { kind: "authored", sourceId: "quest-world" },
  };
}

function gameDefinition(id = "quest-world", questIds = []) {
  return {
    id,
    title: "Quest Memory World",
    scenario: {
      setting: "A harbor town.",
      startingSituation: "Ren waits by the harbor.",
    },
    attributes: [],
    resources: [],
    relationships: [],
    items: [],
    player: { name: "Ren", attributes: {}, resources: {} },
    npcs: [
      {
        id: "aiko",
        name: "Aiko",
        personality: ["quiet"],
        goals: ["find the lighthouse keeper"],
        privateKnowledge: [],
        initialRelationships: {},
      },
    ],
    startingInventory: [],
    questCatalog: {
      version: 1,
      revision: 1,
      quests: questIds.map(questDefinition),
    },
    updatedAt: "2026-10-30T00:00:00.000Z",
  };
}

function withDatabase(t) {
  const directory = mkdtempSync(join(tmpdir(), "fworld-quest-memory-"));
  const db = new databaseApi.GameDatabase(join(directory, "runtime.sqlite"));
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return db;
}

function commitQuestAcceptance(
  db,
  sessionId,
  questId,
  visibility,
  knownBy,
  messageContent = "A committed story beat.",
) {
  const session = db.getSession(sessionId);
  const previous = db.getQuestSessionState(sessionId);
  const sequence = previous.lastSequence + 1;
  const event = {
    type: "command",
    source: "player",
    eventId: `accept-${questId}`,
    sequence,
    turnCount: previous.turnCount,
    command: { type: "accept", questId },
  };
  const accepted = questDomain.reduceQuestSession(
    previous,
    event,
    questDomain.createQuestRuntimeContext({
      sessionId,
      sequence,
      turnCount: previous.turnCount,
      game: session.definitionSnapshot,
      state: session.state,
    }),
  );
  const requestId = `quest-run-${sequence}`;
  db.startRun({
    sessionId,
    requestId,
    inputHash: requestId,
    expectedRevision: session.revision,
  });
  db.commitRun(sessionId, requestId, {
    state: session.state,
    messages: [
      {
        id: `message-${requestId}`,
        sessionId,
        turnId: requestId,
        sequence: session.nextSequence,
        role: "NARRATOR",
        content: messageContent,
        visibility,
        knownBy,
        createdAt: "2026-10-30T00:00:00.000Z",
      },
    ],
    result: { ok: true },
    quest: {
      snapshot: accepted.session,
      actor: "player",
      visibility,
      knownBy,
      occurredAt: "2026-10-30T00:00:00.000Z",
      eventRecords: [accepted.eventRecord],
      outboxRecords: accepted.outboxRecords,
      actionState: session.state,
    },
  });
}

function memoryTool(db, session, playerAction) {
  const knowledge = knowledgeApi.loadNarratorKnowledge({
    db,
    session,
    kind: "turn",
    playerAction,
  });
  const harness = harnessApi.createNarratorHarness({
    input: {
      session,
      history: knowledge.history,
      kind: "turn",
      playerAction,
      ...(knowledge.worldMap ? { worldMap: knowledge.worldMap } : {}),
      ...(knowledge.movement ? { movement: knowledge.movement } : {}),
      lore: knowledge.lore,
      storySummaries: knowledge.storySummaries,
    },
    searchMemory: knowledge.searchMemory,
    signal: new AbortController().signal,
  });
  return {
    knowledge,
    search: (query) => harness.tools.search_memory.execute({ query }),
  };
}
test("quest memories remain reachable when matching messages fill the result limit", (t) => {
  const db = withDatabase(t);
  const questIds = Array.from({ length: 6 }, (_, index) => `recall-${index}`);
  const created = db.startSessionForDefinition({
    definition: gameDefinition("recall-world", questIds),
    ai: { provider: "gemini", model: "gemini-test" },
    sessionId: "recall-session",
  });
  const sessionId = created.session.value.id;
  for (const questId of questIds) {
    commitQuestAcceptance(
      db,
      sessionId,
      questId,
      "public",
      [],
      "The quest was accepted.",
    );
  }
  const hits = db.searchMemory(sessionId, "accepted");
  assert.equal(hits.length, 5);
  assert.ok(hits.some((hit) => hit.kind === "quest"));
  assert.ok(hits.some((hit) => hit.kind === "message"));
});

test("quest memory search respects scope before limiting", async (t) => {
  const db = withDatabase(t);
  const questIds = Array.from({ length: 7 }, (_, index) => `quest-${index}`);
  const created = db.startSessionForDefinition({
    definition: gameDefinition("quest-world", questIds),
    ai: { provider: "gemini", model: "gemini-test" },
    sessionId: "quest-memory-session",
  });
  const sessionId = created.session.value.id;

  commitQuestAcceptance(db, sessionId, "quest-0", "public", []);
  for (const questId of questIds.slice(1, -1)) {
    commitQuestAcceptance(db, sessionId, questId, "private", ["aiko"]);
  }
  commitQuestAcceptance(
    db,
    sessionId,
    "quest-6",
    "private",
    ["aiko"],
    "The lighthouse keeper mentioned the quest.",
  );

  const session = db.getSession(sessionId);
  const player = memoryTool(db, session, "Remember the accepted quests.");
  const playerHits = await player.search("accepted");
  const playerQuestHits = playerHits.filter((hit) => hit.kind === "quest");
  assert.deepEqual(
    playerQuestHits.map((hit) => hit.text),
    ["Quest quest-0 was accepted."],
  );
  assert.equal(
    playerQuestHits.some((hit) => hit.text.includes("quest-1")),
    false,
  );
  assert.equal(Object.hasOwn(playerQuestHits[0], "knownBy"), false);

  const aiko = memoryTool(db, session, "I ask Aiko.");
  assert.equal(aiko.knowledge.principalNpcId, "aiko");
  const aikoQuestHits = (await aiko.search("accepted")).filter(
    (hit) => hit.kind === "quest",
  );
  assert.equal(aikoQuestHits.length, 5);
  assert.ok(aikoQuestHits.every((hit) => hit.text.includes("quest-")));
  assert.ok(aikoQuestHits.every((hit) => !hit.text.includes("quest-0")));
  const aikoRelevance = memoryTool(db, session, "I ask Aiko.");
  const relevantAikoHits = await aikoRelevance.search("quest lighthouse");
  assert.ok(
    relevantAikoHits.some(
      (hit) =>
        hit.kind === "message" &&
        hit.text === "The lighthouse keeper mentioned the quest.",
    ),
  );
  assert.equal(
    relevantAikoHits.filter((hit) => hit.kind === "quest").length,
    4,
  );

  const otherSession = db.startSessionForDefinition({
    definition: gameDefinition("other-world"),
    ai: { provider: "gemini", model: "gemini-test" },
    sessionId: "other-memory-session",
  }).session.value;
  assert.deepEqual(
    db
      .searchMemory(otherSession.id, "accepted")
      .filter((hit) => hit.kind === "quest"),
    [],
  );
});

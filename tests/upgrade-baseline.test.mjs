import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "vite";
import { narratorWireText } from "./narrator-wire.mjs";
import {
  PHASE_ZERO_CASES,
  runPhaseZeroSuite,
} from "../scripts/upgrade-phase-zero.mjs";
const fixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/upgrade-legacy.json", import.meta.url),
    "utf8",
  ),
);
const ragnarokFixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/upgrade-ragnarok.json", import.meta.url),
    "utf8",
  ),
);
const providerKey = "upgrade-baseline-offline-key";
const choices = [
  { id: "ask-oren", label: "Ask Oren about the parcel" },
  { id: "inspect-tag", label: "Inspect the parcel tag" },
  { id: "follow-trail", label: "Follow the trail toward Reedbridge" },
];
const openingNarrative = "Mara notices a fresh blue mark on the parcel.";
const choicesNarrative = "The notice board offers three useful next steps.";
const turnNarrative = "Oren marks the route sketch with a blue thread.";
const factText = "Oren marked the route sketch with blue thread.";
const responses = [
  {
    narrative: openingNarrative,
    effects: [],
    world: {
      location: "Model-proposed display location",
      locationId: null,
      time: "18:45",
      scene: "Model-proposed display scene",
    },
    choices,
    questProposal: null,
  },
  {
    narrative: choicesNarrative,
    effects: [],
    world: {
      location: "Choices must not move the session",
      locationId: null,
      time: null,
      scene: null,
    },
    choices,
    questProposal: null,
  },
  {
    narrative: turnNarrative,
    effects: [
      {
        type: "RESOURCE_CHANGE",
        target: "coin",
        operation: "ADD",
        value: 7,
      },
      { type: "ADD_FACT", text: factText },
    ],
    choices,
    world: null,
    questProposal: null,
  },
];
const originalFetch = globalThis.fetch;
let providerCalls = 0;

let vite;
let databaseApi;
let turnApi;

test.before(async () => {
  vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  globalThis.fetch = async () => {
    const response = responses[providerCalls];
    if (!response) throw new Error("Unexpected provider request.");
    providerCalls += 1;
    return openRouterResponse(response, `offline-${providerCalls}`);
  };
  [databaseApi, turnApi] = await Promise.all([
    vite.ssrLoadModule("/server/db.ts"),
    vite.ssrLoadModule("/server/turn.ts"),
  ]);
});

test.after(async () => {
  await vite?.close();
  globalThis.fetch = originalFetch;
});

function openRouterResponse(content, id) {
  return new Response(
    JSON.stringify({
      id,
      object: "chat.completion",
      created: 1,
      model: "openai/gpt-4o-mini",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: narratorWireText(JSON.stringify(content)),
          },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { headers: { "Content-Type": "application/json" } },
  );
}

async function waitForRun(db, sessionId, requestId) {
  let run;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    run = db.getRun(sessionId, requestId);
    if (run && run.status !== "running") return run;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`Run ${requestId} did not finish after 100 event-loop turns.`);
}

function visibleHistory(history) {
  return history.map(({ sequence, role, content }) => ({
    sequence,
    role,
    content,
  }));
}

test("backend run baselines preserve state and retries", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "fworld-upgrade-baseline-"));
  const databasePath = join(directory, "data.sqlite");
  let database = new databaseApi.GameDatabase(databasePath);
  let databaseOpen = true;
  t.after(() => {
    if (databaseOpen) database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const sessionId = "upgrade-baseline-session";
  const started = database.startSessionForDefinition({
    definition: structuredClone(fixture.definition),
    ai: { provider: "openrouter", model: "openai/gpt-4o-mini" },
    sessionId,
  });
  const originalSession = database.getSession(sessionId);
  assert.ok(originalSession);
  assert.equal(originalSession.revision, started.session.revision);
  assert.equal(originalSession.state.resources.coin, 30);
  assert.deepEqual(originalSession.state.facts, []);

  try {
    const openingInput = {
      sessionId,
      requestId: "upgrade-opening",
      expectedRevision: originalSession.revision,
      work: { kind: "opening" },
      providerKey,
    };
    const openingStart = turnApi.startSessionRun(database, openingInput);
    const openingRun = await waitForRun(
      database,
      sessionId,
      openingInput.requestId,
    );
    assert.equal(
      openingRun.status,
      "committed",
      JSON.stringify(openingRun.error),
    );
    assert.equal(openingStart.status, "running");
    assert.equal(providerCalls, 1);

    const afterOpening = database.getSession(sessionId);
    assert.equal(afterOpening.revision, originalSession.revision + 1);
    assert.equal(afterOpening.nextSequence, 1);
    assert.deepEqual(afterOpening.state, originalSession.state);
    assert.deepEqual(visibleHistory(database.getHistory(sessionId)), [
      { sequence: 0, role: "NARRATOR", content: openingNarrative },
    ]);

    const beforeChoices = database.getSession(sessionId);
    const historyBeforeChoices = database.getHistory(sessionId);
    const choicesInput = {
      sessionId,
      requestId: "upgrade-choices",
      expectedRevision: beforeChoices.revision,
      work: { kind: "choices" },
      providerKey,
    };
    const choicesStart = turnApi.startSessionRun(database, choicesInput);
    const choicesRun = await waitForRun(
      database,
      sessionId,
      choicesInput.requestId,
    );
    assert.equal(
      choicesRun.status,
      "committed",
      JSON.stringify(choicesRun.error),
    );
    assert.equal(choicesStart.status, "running");
    assert.equal(providerCalls, 2);
    assert.deepEqual(choicesRun.result, {
      choices,
      boundRevision: beforeChoices.revision,
    });
    assert.deepEqual(database.getSession(sessionId), beforeChoices);
    assert.deepEqual(database.getHistory(sessionId), historyBeforeChoices);

    const beforeTurn = database.getSession(sessionId);
    const turnInput = {
      sessionId,
      requestId: "upgrade-no-lore-turn",
      expectedRevision: beforeTurn.revision,
      work: { kind: "turn", input: fixture.actions[0] },
      providerKey,
    };
    const turnStart = turnApi.startSessionRun(database, turnInput);
    const turnRun = await waitForRun(database, sessionId, turnInput.requestId);
    assert.equal(turnRun.status, "committed", JSON.stringify(turnRun.error));
    assert.equal(turnStart.status, "running");
    assert.equal(providerCalls, 3);

    const afterTurn = database.getSession(sessionId);
    assert.equal(afterTurn.revision, beforeTurn.revision + 1);
    assert.equal(afterTurn.nextSequence, beforeTurn.nextSequence + 3);
    assert.deepEqual(afterTurn.state.resources, { coin: 37 });
    assert.deepEqual(
      afterTurn.state.facts.map(({ text }) => text),
      [factText],
    );
    assert.deepEqual(afterTurn.state.attributes, beforeTurn.state.attributes);
    assert.deepEqual(afterTurn.state.inventory, beforeTurn.state.inventory);
    assert.deepEqual(
      afterTurn.state.relationships,
      beforeTurn.state.relationships,
    );
    assert.deepEqual(afterTurn.state.world, beforeTurn.state.world);
    const historyAfterTurn = database.getHistory(sessionId);
    const turnHistory = visibleHistory(historyAfterTurn);
    assert.deepEqual(turnHistory.slice(0, 3), [
      { sequence: 0, role: "NARRATOR", content: openingNarrative },
      { sequence: 1, role: "PLAYER", content: fixture.actions[0] },
      { sequence: 2, role: "NARRATOR", content: turnNarrative },
    ]);
    assert.deepEqual(
      turnHistory.slice(3).map(({ sequence, role }) => ({ sequence, role })),
      [{ sequence: 3, role: "SYSTEM_EVENT" }],
    );
    assert.ok(
      turnHistory[3].content.includes(
        "Sumber daya Coin berubah dari 30 menjadi 37",
      ),
    );
    assert.equal(turnHistory[3].content.includes(factText), false);

    await new Promise((resolve) => setImmediate(resolve));
    database.close();
    databaseOpen = false;
    database = new databaseApi.GameDatabase(databasePath);
    databaseOpen = true;

    const retriedRun = turnApi.startSessionRun(database, turnInput);
    assert.equal(retriedRun.status, "committed");
    assert.deepEqual(retriedRun.result, turnRun.result);
    assert.equal(providerCalls, 3);
    assert.deepEqual(database.getSession(sessionId), afterTurn);
    assert.deepEqual(database.getHistory(sessionId), historyAfterTurn);
    assert.deepEqual(database.getSession(sessionId).state.resources, {
      coin: 37,
    });
    assert.deepEqual(
      database.getSession(sessionId).state.facts.map(({ text }) => text),
      [factText],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("0-T2: conflicting quests with dynamic branch resolution, state divergence, reconvergence, visibility isolation, and restore comparison", async (t) => {
  const directory = mkdtempSync(
    join(tmpdir(), "fworld-upgrade-baseline-conflict-"),
  );
  const databasePath = join(directory, "data.sqlite");
  const backupPath = join(directory, "backup.sqlite");
  const restorePath = join(directory, "restored.sqlite");
  const instances = [];
  let database = new databaseApi.GameDatabase(databasePath);
  instances.push(database);
  t.after(async () => {
    for (const inst of instances) {
      try {
        inst.close();
      } catch {}
    }
    rmSync(directory, { recursive: true, force: true });
  });

  const game = structuredClone(fixture.definition);
  game.id = "game-conflict-0t2";
  game.worldMap = {
    locations: [
      {
        id: "loc:hearthvale",
        name: "Hearthvale",
        aliases: [],
        npcIds: ["npc:hearthvale_keeper", "npc:market_stallholder"],
      },
      {
        id: "loc:reedbridge",
        name: "Reedbridge",
        aliases: [],
        npcIds: ["npc:reedbridge_ferrier"],
      },
    ],
    connections: [],
    flags: {
      "ford-reopened": false,
      "ford-barred": false,
      "converg-reached": false,
      "ferry-abandoned": false,
      "miller-abandoned": false,
    },
  };
  game.startingLocationId = "loc:hearthvale";
  game.items.push(
    {
      id: "item:ford-lever",
      name: "Ford Lever",
      description: "A heavy lever to drain the ford.",
      stackable: false,
      consumable: false,
      effects: [{ type: "SET_FLAG", target: "ford-reopened", value: true }],
      tags: ["tool"],
    },
    {
      id: "item:ford-barricade",
      name: "Ford Barricade",
      description: "Timber to bar the ford completely.",
      stackable: false,
      consumable: false,
      effects: [{ type: "SET_FLAG", target: "ford-barred", value: true }],
      tags: ["tool"],
    },
    {
      id: "item:market-token",
      name: "Market Token",
      description: "A token marking arrival at Lantern Market.",
      stackable: false,
      consumable: false,
      effects: [{ type: "SET_FLAG", target: "converg-reached", value: true }],
      tags: ["token"],
    },
  );
  game.startingInventory.push(
    { itemId: "item:ford-lever", quantity: 1 },
    { itemId: "item:ford-barricade", quantity: 1 },
    { itemId: "item:market-token", quantity: 1 },
  );

  // Multi-branch quest with conflicting dynamic options, branch exclusion, and reconvergence
  const fordQuest = {
    version: 1,
    revision: 1,
    id: "quest:ford-dispute",
    title: "Resolve the Flooded Ford",
    provenance: { kind: "authored", sourceId: game.id },
    prerequisites: [],
    excludesQuestIds: [],
    stages: [
      {
        id: "stage:drain-ford",
        title: "Miller's Branch: Drain the Ford",
        excludesStageIds: ["stage:bar-ford"],
        objectives: [
          {
            id: "obj:drain",
            description: "Reopen the ford via lever.",
            condition: { kind: "flag", flagId: "ford-reopened", equals: true },
          },
        ],
      },
      {
        id: "stage:bar-ford",
        title: "Ferryman's Branch: Bar the Ford",
        excludesStageIds: ["stage:drain-ford"],
        objectives: [
          {
            id: "obj:bar",
            description: "Bar the ford with timbers.",
            condition: { kind: "flag", flagId: "ford-barred", equals: true },
          },
        ],
      },
      {
        id: "stage:reconverge-market",
        title: "Reconverge: Report to Lantern Market",
        requires: {
          mode: "any",
          stageIds: ["stage:drain-ford", "stage:bar-ford"],
        },
        objectives: [
          {
            id: "obj:market-reached",
            description: "Reach market post-conflict resolution.",
            condition: {
              kind: "flag",
              flagId: "converg-reached",
              equals: true,
            },
          },
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["stage:reconverge-market"] },
    rewards: [
      { type: "resource", targetId: "coin", operation: "add", value: 20 },
    ],
    consequences: {
      failure: [],
      abandon: [{ type: "flag", flagId: "ferry-abandoned", value: true }],
    },
  };

  // Conflicting rival quest with exclusiveGroupId
  const rivalQuest = {
    version: 1,
    revision: 1,
    id: "quest:rival-ford",
    title: "Smuggler's Ford Toll",
    provenance: { kind: "authored", sourceId: game.id },
    exclusiveGroupId: "valley-toll-dispute",
    prerequisites: [],
    excludesQuestIds: [],
    stages: [
      {
        id: "stage:smuggle",
        title: "Extort the crossing",
        objectives: [
          {
            id: "obj:smuggle",
            description: "Take control of the crossing.",
            condition: { kind: "flag", flagId: "ford-barred", equals: true },
          },
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["stage:smuggle"] },
    rewards: [
      { type: "resource", targetId: "coin", operation: "add", value: 5 },
    ],
    consequences: {
      failure: [],
      abandon: [{ type: "flag", flagId: "miller-abandoned", value: true }],
    },
  };

  // Add exclusiveGroupId to fordQuest as well for switch_side compatibility
  fordQuest.exclusiveGroupId = "valley-toll-dispute";
  game.questCatalog = {
    version: 1,
    revision: 1,
    quests: [fordQuest, rivalQuest],
  };

  const sessionAId = "conflict-session-a";
  const sessionBId = "conflict-session-b";
  database.startSessionForDefinition({
    definition: structuredClone(game),
    ai: { provider: "openrouter", model: "openai/gpt-4o-mini" },
    sessionId: sessionAId,
  });
  const existingGame = database.getGame(game.id);
  database.startSessionForDefinition({
    definition: structuredClone(game),
    expectedGameRevision: existingGame.revision,
    ai: { provider: "openrouter", model: "openai/gpt-4o-mini" },
    sessionId: sessionBId,
  });

  const sessionA = database.getSession(sessionAId);
  const sessionB = database.getSession(sessionBId);
  assert.ok(sessionA && sessionB);

  // Seed private and public facts with secret visibility on Session A
  const seededStateA = structuredClone(sessionA.state);
  seededStateA.facts.push(
    {
      id: "fact:ford-public",
      text: "The flooded ford divides the miller and the ferryman.",
      visibility: "public",
      knownBy: [],
      createdAt: "2026-11-03T00:00:00.000Z",
      source: "story",
    },
    {
      id: "fact:nessa-secret",
      text: "Nessa keeps the flooded ford dispute ledger at her counter.",
      visibility: "private",
      knownBy: ["npc:market_stallholder"],
      createdAt: "2026-11-03T00:00:01.000Z",
      source: "story",
    },
    {
      id: "fact:player-secret",
      text: "The traveler holds an old covenant sealing the ford.",
      visibility: "private",
      knownBy: ["player"],
      createdAt: "2026-11-03T00:00:02.000Z",
      source: "story",
    },
  );
  database.updateSession(
    sessionAId,
    { state: seededStateA },
    sessionA.revision,
  );

  // Verify visibility isolation on Session A
  const nessaMemories = database
    .searchMemory(sessionAId, "ledger", "npc:market_stallholder")
    .filter((hit) => hit.kind === "fact");
  assert.equal(nessaMemories.length, 1);
  assert.equal(nessaMemories[0].id, "fact:nessa-secret");

  const orenMemories = database
    .searchMemory(sessionAId, "ledger", "npc:hearthvale_keeper")
    .filter((hit) => hit.kind === "fact");
  assert.equal(
    orenMemories.length,
    0,
    "Oren must not see Nessa's private secret",
  );

  const playerMemories = database
    .searchMemory(sessionAId, "covenant")
    .filter((hit) => hit.kind === "fact");
  assert.equal(playerMemories.length, 1);
  assert.equal(playerMemories[0].id, "fact:player-secret");

  // Session B isolation: Session B must not see Session A's facts
  assert.equal(
    database.searchMemory(sessionBId, "ledger").length,
    0,
    "Session B must be isolated from Session A facts",
  );

  const assertSecretVisibility = (db, id) => {
    const factIds = (query, actor) =>
      db
        .searchMemory(id, query, actor)
        .filter((hit) => hit.kind === "fact")
        .map((hit) => hit.id);
    assert.deepEqual(factIds("ledger", "npc:market_stallholder"), [
      "fact:nessa-secret",
    ]);
    assert.deepEqual(factIds("ledger", "npc:hearthvale_keeper"), []);
    assert.deepEqual(factIds("covenant"), ["fact:player-secret"]);
    assert.deepEqual(factIds("covenant", "npc:market_stallholder"), []);
  };
  assertSecretVisibility(database, sessionAId);

  // Run helper for session A
  const runA = async (requestId, work) => {
    const s = database.getSession(sessionAId);
    turnApi.startSessionRun(database, {
      sessionId: sessionAId,
      requestId,
      expectedRevision: s.revision,
      work,
    });
    const res = await waitForRun(database, sessionAId, requestId);
    assert.equal(res.status, "committed", JSON.stringify(res.error));
    return res;
  };

  // Step 1: Accept the rival quest first on Session A
  await runA("run-accept-rival", {
    kind: "quest_command",
    command: { type: "accept", questId: "quest:rival-ford" },
  });

  let questStateA = database.getQuestSessionState(sessionAId);
  let rivalProgress = questStateA.progress.find(
    (p) => p.questId === "quest:rival-ford",
  );
  let fordProgress = questStateA.progress.find(
    (p) => p.questId === "quest:ford-dispute",
  );
  assert.equal(rivalProgress?.status, "active");
  assert.equal(
    fordProgress?.status,
    "locked",
    "Conflicting quest must be locked while rival is active",
  );

  // Step 2: Dynamic quest conflict resolution via switch_side
  await runA("run-switch-to-ford", {
    kind: "quest_command",
    command: {
      type: "switch_side",
      fromQuestId: "quest:rival-ford",
      toQuestId: "quest:ford-dispute",
      reason:
        "The traveler rejects the smuggler and resolves the dispute lawfully.",
    },
  });

  questStateA = database.getQuestSessionState(sessionAId);
  rivalProgress = questStateA.progress.find(
    (p) => p.questId === "quest:rival-ford",
  );
  fordProgress = questStateA.progress.find(
    (p) => p.questId === "quest:ford-dispute",
  );
  assert.equal(
    rivalProgress?.status,
    "abandoned",
    "Prior quest must be abandoned on switch_side",
  );
  assert.equal(
    fordProgress?.status,
    "active",
    "New quest must become active on switch_side",
  );

  // Verify abandon consequence was applied to session world flags
  const sessionAfterSwitch = database.getSession(sessionAId);
  assert.equal(
    sessionAfterSwitch.state.world.flags["miller-abandoned"],
    true,
    "Abandon consequence must be committed to world flags",
  );

  // Step 3: Advance Ferryman's branch (bar the ford) -> Stage divergence with mutual exclusion
  await runA("run-use-barricade", {
    kind: "item_use",
    itemId: "item:ford-barricade",
  });

  questStateA = database.getQuestSessionState(sessionAId);
  fordProgress = questStateA.progress.find(
    (p) => p.questId === "quest:ford-dispute",
  );
  const stageStatuses = Object.fromEntries(
    fordProgress.stages.map((stage) => [stage.stageId, stage.status]),
  );
  assert.equal(stageStatuses["stage:bar-ford"], "completed");
  assert.equal(
    stageStatuses["stage:drain-ford"],
    "skipped",
    "Competing branch must be skipped by excludesStageIds",
  );
  assert.equal(
    database.getSession(sessionAId).state.world.flags["ford-barred"],
    true,
  );

  // Step 4: Reconvergence stage completion via item use
  await runA("run-reconverge-eval", {
    kind: "item_use",
    itemId: "item:market-token",
  });

  questStateA = database.getQuestSessionState(sessionAId);
  fordProgress = questStateA.progress.find(
    (p) => p.questId === "quest:ford-dispute",
  );
  const reconvergeStage = fordProgress.stages.find(
    (s) => s.stageId === "stage:reconverge-market",
  );
  assert.equal(
    reconvergeStage?.status,
    "completed",
    "Reconvergent stage must be completed",
  );
  assert.equal(
    fordProgress?.status,
    "completed",
    "Ford dispute quest must be completed",
  );

  // Reward applied: initial coin 30 + 20 = 50
  const sessionACompleted = database.getSession(sessionAId);
  assert.equal(
    sessionACompleted.state.resources.coin,
    50,
    "Quest reward (20 coin) must be applied",
  );

  // Session B takes the other branch and reaches the same final stage.
  const runB = async (requestId, work) => {
    const session = database.getSession(sessionBId);
    turnApi.startSessionRun(database, {
      sessionId: sessionBId,
      requestId,
      expectedRevision: session.revision,
      work,
    });
    const result = await waitForRun(database, sessionBId, requestId);
    assert.equal(result.status, "committed", JSON.stringify(result.error));
  };
  await runB("run-b-accept-ford", {
    kind: "quest_command",
    command: { type: "accept", questId: "quest:ford-dispute" },
  });
  await runB("run-b-use-lever", {
    kind: "item_use",
    itemId: "item:ford-lever",
  });
  let fordProgressB = database
    .getQuestSessionState(sessionBId)
    .progress.find((p) => p.questId === "quest:ford-dispute");
  assert.equal(
    fordProgressB.stages.find((s) => s.stageId === "stage:drain-ford")?.status,
    "completed",
  );
  assert.equal(
    fordProgressB.stages.find((s) => s.stageId === "stage:bar-ford")?.status,
    "skipped",
  );
  await runB("run-b-reconverge", {
    kind: "item_use",
    itemId: "item:market-token",
  });
  fordProgressB = database
    .getQuestSessionState(sessionBId)
    .progress.find((p) => p.questId === "quest:ford-dispute");
  assert.equal(fordProgressB.status, "completed");
  assert.equal(
    fordProgressB.stages.find((s) => s.stageId === "stage:reconverge-market")
      ?.status,
    "completed",
  );
  assert.equal(database.getSession(sessionBId).state.resources.coin, 50);
  const expectedStagesA = Object.fromEntries(
    fordProgress.stages.map((stage) => [stage.stageId, stage.status]),
  );
  const expectedStagesB = Object.fromEntries(
    fordProgressB.stages.map((stage) => [stage.stageId, stage.status]),
  );

  // Step 5: Export save, portable save import comparison
  const exportedA = database.exportSave(sessionAId);
  assert.equal(exportedA.version, 4);
  assert.ok(
    exportedA.quest.replayCoverage === "complete" ||
      exportedA.quest.replayCoverage === "legacy-incomplete",
  );

  // Import portable save into a fresh session
  const importedRecord = database.importSave(exportedA);
  const importedQuestState = database.getQuestSessionState(
    importedRecord.sessionId,
  );
  const importedSession = database.getSession(importedRecord.sessionId);
  assert.equal(
    importedQuestState.progress.find((p) => p.questId === "quest:ford-dispute")
      ?.status,
    "completed",
  );
  assert.equal(
    importedQuestState.progress.find((p) => p.questId === "quest:rival-ford")
      ?.status,
    "abandoned",
  );
  assert.equal(importedSession.state.resources.coin, 50);
  assert.equal(importedSession.state.world.flags["miller-abandoned"], true);
  assert.equal(importedSession.state.world.flags["ford-barred"], true);
  assert.equal(importedSession.state.world.flags["converg-reached"], true);
  assert.deepEqual(
    Object.fromEntries(
      importedQuestState.progress
        .find((p) => p.questId === "quest:ford-dispute")
        .stages.map((stage) => [stage.stageId, stage.status]),
    ),
    expectedStagesA,
  );
  assertSecretVisibility(database, importedRecord.sessionId);

  // Step 6: SQLite backup and restore comparison
  await database.backupTo(backupPath);
  const restoredDb = await databaseApi.GameDatabase.restoreFrom(
    backupPath,
    restorePath,
  );
  instances.push(restoredDb);

  const restoredSessionA = restoredDb.getSession(sessionAId);
  const restoredQuestStateA = restoredDb.getQuestSessionState(sessionAId);
  assert.equal(
    restoredSessionA.state.resources.coin,
    sessionACompleted.state.resources.coin,
  );
  assert.deepEqual(
    restoredSessionA.state.world.flags,
    sessionACompleted.state.world.flags,
  );
  assert.equal(
    restoredQuestStateA.progress.find((p) => p.questId === "quest:ford-dispute")
      ?.status,
    "completed",
  );
  assert.equal(
    restoredQuestStateA.progress.find((p) => p.questId === "quest:rival-ford")
      ?.status,
    "abandoned",
  );
  assert.deepEqual(
    Object.fromEntries(
      restoredQuestStateA.progress
        .find((p) => p.questId === "quest:ford-dispute")
        .stages.map((stage) => [stage.stageId, stage.status]),
    ),
    expectedStagesA,
  );
  assertSecretVisibility(restoredDb, sessionAId);
  const restoredQuestStateB = restoredDb.getQuestSessionState(sessionBId);
  const restoredFordB = restoredQuestStateB.progress.find(
    (p) => p.questId === "quest:ford-dispute",
  );
  assert.equal(restoredFordB.status, "completed");
  assert.deepEqual(
    Object.fromEntries(
      restoredFordB.stages.map((stage) => [stage.stageId, stage.status]),
    ),
    expectedStagesB,
  );
  assert.equal(restoredDb.getSession(sessionBId).state.resources.coin, 50);

  const restoredExportA = restoredDb.exportSave(sessionAId);
  assert.deepEqual(restoredExportA.worldEvents, exportedA.worldEvents);
  assert.deepEqual(
    restoredExportA.quest.records.memoryNotes,
    exportedA.quest.records.memoryNotes,
  );
});

test("0-T1/0-T2/0-T4: runPhaseZeroSuite exercises all 10 baseline scenarios with failure/repair telemetry and latency percentiles", async () => {
  const report = await runPhaseZeroSuite({
    databaseApi,
    turnApi,
    fixtures: {
      legacy: structuredClone(fixture),
      ragnarok: structuredClone(ragnarokFixture),
    },
    providerKey,
  });

  assert.equal(report.caseCount, PHASE_ZERO_CASES.length);
  assert.equal(report.caseCount, 10);
  assert.equal(
    report.deterministicPass,
    true,
    JSON.stringify(
      report.cases
        .filter((c) => !Object.values(c.deterministic).every((g) => g.pass))
        .map((c) => ({
          id: c.id,
          failed: Object.entries(c.deterministic).flatMap(([k, g]) =>
            g.checks
              .filter((ch) => !ch.pass)
              .map((ch) => ({ group: k, ...ch })),
          ),
        })),
      null,
      2,
    ),
  );
  assert.deepEqual(report.fixtureIds, [
    "upgrade-legacy-baseline",
    "upgrade-ragnarok-baseline",
  ]);
  assert.equal(report.totals.failedRuns, 1);
  assert.ok(report.totals.repairs >= 3);
  assert.equal(report.totals.schemaFailures.status, "observed");
  assert.ok(report.totals.schemaFailures.count >= 1);
  assert.equal(report.totals.jsonSyntaxFailures.status, "observed");
  assert.ok(report.totals.jsonSyntaxFailures.count >= 1);
  assert.equal(report.totals.domainFailures.status, "observed");
  assert.ok(report.totals.domainFailures.count >= 1);
  assert.equal(report.totals.latency.percentileStatus, "observed");
  assert.equal(typeof report.totals.latency.p50, "number");
  assert.equal(typeof report.totals.latency.p95, "number");

  const conflictCase = report.cases.find((c) => c.id === "conflicting-quests");
  assert.ok(conflictCase);
  assert.deepEqual(conflictCase.unsupported, []);
  const branchesCase = report.cases.find(
    (c) => c.id === "hero-criminal-redemption",
  );
  assert.ok(branchesCase);
  assert.equal(branchesCase.sessions.length, 3);
  assert.deepEqual(branchesCase.unsupported, []);
  const failureCase = report.cases.find((c) => c.id === "failure-repair-retry");
  assert.ok(failureCase);
  assert.equal(failureCase.telemetry.failedRuns, 1);
  assert.equal(failureCase.telemetry.repairs, 3);
  assert.equal(failureCase.telemetry.domainFailures.status, "observed");
  assert.equal(failureCase.telemetry.domainFailures.count, 1);
  assert.equal(failureCase.telemetry.schemaFailures.status, "observed");
  assert.ok(failureCase.telemetry.schemaFailures.count >= 3);
});

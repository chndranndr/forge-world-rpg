import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createServer } from "vite";
import { narratorWireText } from "./narrator-wire.mjs";

const providerKey = "upgrade-runtime-offline-key";
let vite;
let databaseApi;
let turnApi;

test.before(async () => {
  vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  [databaseApi, turnApi] = await Promise.all([
    vite.ssrLoadModule("/server/db.ts"),
    vite.ssrLoadModule("/server/turn.ts"),
  ]);
});

test.after(async () => {
  await vite?.close();
});

function definition(id) {
  return {
    id,
    title: "The Gate Letter",
    description: "A small route-finding story.",
    scenario: {
      setting: "Prontera and Morroc are connected by a direct road.",
      startingSituation: "A traveler waits at the Prontera gate.",
      worldRules: "Travel follows the validated road map.",
    },
    attributes: [{ id: "wit", name: "Wit", min: 0, max: 10, defaultValue: 4 }],
    resources: [
      { id: "coin", name: "Coin", min: 0, max: 100, initialValue: 30 },
    ],
    relationships: [
      { id: "trust", name: "Trust", min: -10, max: 10, defaultValue: 0 },
    ],
    items: [],
    player: { name: "Ren", attributes: {}, resources: {} },
    npcs: [
      {
        id: "aiko",
        name: "Aiko",
        personality: ["watchful"],
        goals: ["keep the gate safe"],
        privateKnowledge: ["Aiko's private gate note."],
        initialRelationships: { trust: 1 },
      },
      {
        id: "bima",
        name: "Bima",
        personality: ["curious"],
        goals: ["learn the road"],
        privateKnowledge: ["Bima's private market note."],
        initialRelationships: { trust: 0 },
      },
    ],
    startingInventory: [],
    worldMap: {
      locations: [
        { id: "loc:prontera", name: "Prontera", aliases: [], npcIds: ["aiko"] },
        { id: "loc:morroc", name: "Morroc", aliases: [], npcIds: ["bima"] },
      ],
      connections: [{ fromId: "loc:prontera", toId: "loc:morroc" }],
      flags: {},
    },
    startingLocationId: "loc:prontera",
    updatedAt: "2026-10-12T00:00:00.000Z",
  };
}

function startSession(db, game, sessionId) {
  const existing = db.getGame(game.id);
  return db.startSessionForDefinition({
    definition: game,
    ...(existing ? { expectedGameRevision: existing.revision } : {}),
    ai: { provider: "openrouter", model: "openai/gpt-4o-mini" },
    sessionId,
  });
}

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
      usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
    }),
    { headers: { "Content-Type": "application/json" } },
  );
}

function promptFromRequest(body) {
  for (const message of body.messages ?? []) {
    const parts = Array.isArray(message.content)
      ? message.content.map((part) => part.text)
      : [message.content];
    for (const part of parts) {
      if (typeof part !== "string") continue;
      try {
        const value = JSON.parse(part);
        if (value && typeof value === "object" && "playerAction" in value) {
          return value;
        }
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

// A scripted narrator reply that carries a quest candidate becomes the two real
// provider calls: the narrator signals "requested", then the separate
// player-visible proposal call returns the candidate. The script is read lazily
// so tests may still assign later entries after the stub is installed.
function stubProvider(t, scripted, beforeRequest = () => {}) {
  const originalFetch = globalThis.fetch;
  let requestNumber = 0;
  let scriptIndex = 0;
  let pendingProposal;
  globalThis.fetch = async (input, init) => {
    const raw =
      init?.body ??
      (input instanceof Request ? await input.clone().text() : "");
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    const body = JSON.parse(text);
    const prompt = promptFromRequest(body);
    let planned;
    if (pendingProposal) {
      planned = pendingProposal;
      pendingProposal = undefined;
    } else {
      beforeRequest(prompt, body, scriptIndex);
      planned = scripted[scriptIndex];
      if (typeof planned === "function") {
        planned = planned(prompt, body, scriptIndex);
      }
      if (planned) scriptIndex += 1;
      // { rawResponse } is sent as-is, e.g. a proposal-call repair reply.
      if (planned && Object.hasOwn(planned, "rawResponse")) {
        planned = planned.rawResponse;
      } else if (
        planned?.questProposal &&
        typeof planned.questProposal === "object"
      ) {
        pendingProposal = { questProposal: planned.questProposal };
        planned = { ...planned, questProposal: "requested" };
      }
    }
    if (!planned)
      throw new Error(`Unexpected provider request ${requestNumber + 1}.`);
    requestNumber += 1;
    return openRouterResponse(planned, `runtime-${requestNumber}`);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
}

async function waitForRun(db, sessionId, requestId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const run = db.getRun(sessionId, requestId);
    if (run && run.status !== "running") return run;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`Run ${requestId} did not finish after 100 event-loop turns.`);
}

async function run(db, input) {
  const session = db.getSession(input.sessionId);
  const started = turnApi.startSessionRun(db, {
    ...input,
    expectedRevision: session.revision,
    providerKey,
  });
  return {
    started,
    run: await waitForRun(db, input.sessionId, input.requestId),
  };
}

function withDb(t) {
  const directory = mkdtempSync(join(tmpdir(), "fworld-upgrade-runtime-"));
  const db = new databaseApi.GameDatabase(join(directory, "runtime.sqlite"));
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return db;
}

test("runtime commits only validated travel and ignores narrator destinations", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-map-session";
  startSession(db, definition("runtime-map-game"), sessionId);
  const responses = [
    {
      narrative: "The gate opens for the traveler.",
      effects: [{ type: "ADD_FACT", text: "Ignored opening proposal." }],
      world: { location: "Model destination" },
    },
    {
      narrative: "No suggestion is needed yet.",
      effects: [],
      world: { location: "Model destination" },
      choices: [],
    },
    {
      narrative: "Aiko shares her private gate note as Ren heads to Morroc.",
      effects: [],
      world: { location: "Prontera", scene: "Market gate." },
    },
    {
      narrative: "No route reaches the Moon Archive.",
      effects: [],
      world: { location: "Prontera" },
    },
  ];
  let phase = "opening";
  stubProvider(t, responses, (prompt) => {
    assert.ok(prompt);
    const expectedLocation =
      phase === "unknown-move" ? "loc:morroc" : "loc:prontera";
    assert.equal(
      db.getSession(sessionId).state.world.locationId,
      expectedLocation,
    );
    if (phase === "travel") {
      assert.deepEqual(prompt.context.npcKnowledge.privateKnowledge, [
        "Aiko's private gate note.",
      ]);
      assert.deepEqual(prompt.context.state.world.activeCharacters, [
        "player",
        "aiko",
      ]);
      assert.deepEqual(prompt.context.state.world.movement, {
        kind: "allowed",
        fromId: "loc:prontera",
        toId: "loc:morroc",
      });
    }
  });

  const original = db.getSession(sessionId);
  const opening = await run(db, {
    sessionId,
    requestId: "runtime-opening",
    work: { kind: "opening" },
  });
  assert.equal(
    opening.run.status,
    "committed",
    JSON.stringify(opening.run.error),
  );
  assert.deepEqual(db.getSession(sessionId).state, original.state);
  assert.equal(db.getSession(sessionId).state.world.locationId, "loc:prontera");
  assert.deepEqual(db.getSession(sessionId).state.facts, []);

  phase = "choices";
  const beforeChoices = db.getSession(sessionId);
  const historyBeforeChoices = db.getHistory(sessionId);
  const choices = await run(db, {
    sessionId,
    requestId: "runtime-empty-choices",
    work: { kind: "choices" },
  });
  assert.equal(
    choices.run.status,
    "committed",
    JSON.stringify(choices.run.error),
  );
  assert.deepEqual(choices.run.result, {
    choices: [],
    boundRevision: beforeChoices.revision,
  });
  assert.deepEqual(db.getSession(sessionId), beforeChoices);
  assert.deepEqual(db.getHistory(sessionId), historyBeforeChoices);

  phase = "travel";
  const beforeTravel = db.getSession(sessionId);
  const travel = await run(db, {
    sessionId,
    requestId: "runtime-travel",
    work: {
      kind: "turn",
      input: "Ask Aiko about the gate, then travel to Morroc.",
    },
  });
  assert.equal(
    travel.run.status,
    "committed",
    JSON.stringify(travel.run.error),
  );
  const afterTravel = db.getSession(sessionId);
  assert.equal(afterTravel.state.world.locationId, "loc:morroc");
  assert.deepEqual(afterTravel.state.world.activeCharacters, [
    "player",
    "bima",
  ]);
  assert.equal(
    afterTravel.state.resources.coin,
    beforeTravel.state.resources.coin,
  );
  const travelMessages = travel.run.result.messages;
  assert.equal(travelMessages.length, 2);
  assert.deepEqual(
    travelMessages.map((message) => message.knownBy),
    [
      ["player", "aiko"],
      ["player", "aiko"],
    ],
  );
  assert.equal(
    db
      .searchMemory(sessionId, "private gate note", "aiko")
      .some((hit) => hit.kind === "message"),
    true,
  );
  assert.equal(
    db
      .searchMemory(sessionId, "private gate note", "bima")
      .some((hit) => hit.kind === "message"),
    false,
  );
  const telemetry = db.getContextTelemetry(sessionId, "runtime-travel");
  assert.ok(telemetry.contextChars <= 24_000);
  assert.ok(telemetry.sections.world.count > 0);
  assert.equal(Object.hasOwn(telemetry, "prompt"), false);
  assert.equal(Object.hasOwn(telemetry, "playerAction"), false);

  phase = "unknown-move";
  const beforeUnknownMove = db.getSession(sessionId);
  const unknownMove = await run(db, {
    sessionId,
    requestId: "runtime-unknown-move",
    work: { kind: "turn", input: "Travel to Moon Archive." },
  });
  assert.equal(unknownMove.run.status, "committed");
  const afterUnknownMove = db.getSession(sessionId);
  assert.equal(afterUnknownMove.state.world.locationId, "loc:morroc");
  assert.deepEqual(afterUnknownMove.state.world.activeCharacters, [
    "player",
    "bima",
  ]);
  assert.equal(
    afterUnknownMove.state.resources.coin,
    beforeUnknownMove.state.resources.coin,
  );
  assert.equal(unknownMove.run.result.messages.length, 2);
  assert.deepEqual(
    unknownMove.run.result.messages.map((message) => message.knownBy),
    [
      ["player", "bima"],
      ["player", "bima"],
    ],
  );
});

test("runtime loads exact pinned discovery entries and rejects unauthorized or remote discovery atomically", async (t) => {
  const db = withDb(t);
  const pack = {
    format: "fworld-lorebook",
    version: 1,
    pack: {
      id: "runtime-discoveries",
      version: 1,
      name: "Runtime discoveries",
    },
    entries: [
      {
        id: "secret:mural",
        kind: "other",
        name: "Gate mural",
        aliases: [],
        summary: "An old gate mural.",
        body: "A hidden route is painted beneath the mural.",
        tags: ["mural"],
        visibility: "discovery",
        metadata: {
          discoverAt: ["loc:prontera"],
          discoveryKeywords: ["mural"],
        },
        provenance: { sourceId: "runtime-test" },
      },
      {
        id: "secret:aiko-mural",
        kind: "other",
        name: "Aiko's private mural",
        aliases: [],
        summary: "A mural known only by Aiko.",
        body: "Aiko privately knows a route beneath the mural.",
        tags: ["mural"],
        visibility: "discovery",
        metadata: {
          actorId: "aiko",
          discoverAt: ["loc:prontera"],
          discoveryKeywords: ["mural"],
        },
        provenance: { sourceId: "runtime-test" },
      },
    ],
    links: [],
  };
  const published = db.importLorebook(pack);
  const ref = { packId: pack.pack.id, version: pack.pack.version };
  assert.equal(
    db
      .retrieveLore([ref], {
        locationId: "loc:prontera",
        query: "I inspect the mural at the gate.",
        narrator: true,
      })
      .some((entry) => entry.id === "secret:mural"),
    false,
  );
  const localCandidates = db.retrieveLoreForTurn([ref], {
    locationId: "loc:prontera",
    query: "mural",
    discoveredLoreIds: [],
    limit: 18,
  });
  const remoteCandidates = db.retrieveLoreForTurn([ref], {
    locationId: "loc:morroc",
    query: "mural",
    discoveredLoreIds: [],
    limit: 18,
  });
  assert.equal(
    localCandidates.some((entry) => entry.id === "secret:mural"),
    true,
  );
  assert.equal(
    remoteCandidates.some((entry) => entry.id === "secret:mural"),
    false,
  );
  const baseGame = definition("runtime-discovery-game");
  baseGame.lorebookRefs = [ref];
  baseGame.startingLocationId = "loc:prontera";
  const allowedSessionId = "runtime-discovery-allowed";
  startSession(db, baseGame, allowedSessionId);
  const deniedGame = {
    ...structuredClone(baseGame),
    id: "runtime-discovery-denied",
  };
  deniedGame.startingLocationId = "loc:morroc";
  const deniedLocationId = "runtime-discovery-wrong-location";
  startSession(db, deniedGame, deniedLocationId);

  const discoveryEffect = { type: "DISCOVER_LORE", loreId: "secret:mural" };
  const actorDiscoveryEffect = {
    type: "DISCOVER_LORE",
    loreId: "secret:aiko-mural",
  };
  const resourceEffect = {
    type: "RESOURCE_CHANGE",
    target: "coin",
    operation: "ADD",
    value: 5,
  };
  const invalidProposal = {
    narrative: "The narrator claims the hidden mural was found.",
    effects: [resourceEffect, discoveryEffect],
  };
  let actorCandidateVisible = false;
  stubProvider(
    t,
    [
      {
        narrative: "The player examines Aiko's private mural.",
        effects: [resourceEffect, actorDiscoveryEffect],
      },
      (prompt) => {
        const candidate = prompt.context.lore.find(
          (entry) => entry.discoveryCandidate,
        );
        assert.ok(candidate);
        return {
          narrative:
            "The player examines the mural and finds the hidden route.",
          effects: [
            resourceEffect,
            { type: "DISCOVER_LORE", loreId: candidate.id },
          ],
        };
      },
      invalidProposal,
      invalidProposal,
    ],
    (prompt, _body, requestNumber) => {
      if (requestNumber === 0) {
        const serialized = JSON.stringify(prompt);
        actorCandidateVisible = prompt.context.lore.some(
          (entry) => entry.id === "secret:aiko-mural",
        );
        const candidate = prompt.context.lore.find(
          (entry) => entry.discoveryCandidate,
        );
        assert.ok(candidate);
        assert.match(candidate.id, /^discovery-candidate:[0-9a-f-]{36}$/);
        assert.deepEqual(Object.keys(candidate).sort(), [
          "discoveryCandidate",
          "id",
        ]);
        assert.equal(serialized.includes("secret:mural"), false);
        assert.equal(serialized.includes("secret:aiko-mural"), false);
      }
    },
  );

  const allowed = await run(db, {
    sessionId: allowedSessionId,
    requestId: "runtime-discovery-commit",
    work: { kind: "turn", input: "I inspect the mural at the gate." },
  });
  assert.equal(
    allowed.run.status,
    "committed",
    JSON.stringify(allowed.run.error),
  );
  assert.equal(
    actorCandidateVisible,
    false,
    "actor-scoped discovery candidate leaked into the prompt",
  );
  const discovered = db.getSession(allowedSessionId);
  assert.equal(discovered.state.resources.coin, 35);
  assert.deepEqual(discovered.state.world.discoveredLoreIds, ["secret:mural"]);
  assert.equal(
    db.getLoreEntry([ref], "secret:mural").provenance.sourceId,
    "runtime-test",
  );
  assert.equal(published.entries, 2);

  const beforeDenied = db.getSession(deniedLocationId);
  const denied = await run(db, {
    sessionId: deniedLocationId,
    requestId: "runtime-discovery-denied",
    work: { kind: "turn", input: "I inspect the mural at the gate." },
  });
  assert.equal(denied.run.status, "failed");
  assert.deepEqual(db.getSession(deniedLocationId), beforeDenied);
  assert.deepEqual(db.getHistory(deniedLocationId), []);
});
test("arrival effects validate against destination participants", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-arrival-effect-session";
  const game = definition("runtime-arrival-effect-game");
  startSession(db, game, sessionId);
  const initial = db.getSession(sessionId);
  const state = structuredClone(initial.state);
  state.facts.push({
    id: "arrival-secret",
    text: "Ren knows the sealed route.",
    visibility: "private",
    knownBy: ["player"],
    revealableTo: ["bima"],
    createdAt: "2026-10-12T00:00:00.000Z",
    source: "story",
  });
  db.updateSession(sessionId, { state }, initial.revision);
  const response = {
    narrative: "Ren tells Bima about the route after arriving in Morroc.",
    effects: [{ type: "REVEAL_FACT", factId: "arrival-secret", npcId: "bima" }],
  };
  stubProvider(t, [response, response]);

  const result = await run(db, {
    sessionId,
    requestId: "runtime-arrival-effect",
    work: {
      kind: "turn",
      input: "Travel to Morroc and tell Bima about the route.",
    },
  });
  assert.equal(
    result.run.status,
    "committed",
    JSON.stringify(result.run.error),
  );
  const committed = db.getSession(sessionId);
  assert.equal(committed.state.world.locationId, "loc:morroc");
  assert.deepEqual(
    committed.state.facts.find((fact) => fact.id === "arrival-secret").knownBy,
    ["player", "bima"],
  );
});
test("runtime repairs unknown lore IDs before committing discovery effects", async (t) => {
  const db = withDb(t);
  const pack = {
    format: "fworld-lorebook",
    version: 1,
    pack: { id: "runtime-invalid-discovery", version: 1, name: "Clues" },
    entries: [
      {
        id: "secret:mural",
        kind: "other",
        name: "Gate mural",
        aliases: [],
        summary: "A marked mural.",
        body: "The mural shows a hidden route.",
        tags: ["mural"],
        visibility: "discovery",
        metadata: {
          discoverAt: ["loc:prontera"],
          discoveryKeywords: ["mural"],
        },
        provenance: { sourceId: "runtime-test" },
      },
    ],
    links: [],
  };
  db.importLorebook(pack);
  const game = definition("runtime-invalid-discovery-game");
  game.lorebookRefs = [{ packId: pack.pack.id, version: pack.pack.version }];
  const sessionId = "runtime-invalid-discovery-session";
  startSession(db, game, sessionId);
  const responses = [
    {
      narrative: "The player claims to find an invented clue.",
      effects: [{ type: "DISCOVER_LORE", loreId: "secret:invented" }],
    },
    {
      narrative: "The player keeps searching for the clue.",
      effects: [],
    },
  ];
  let repairReason;
  stubProvider(t, responses, (prompt, _body, requestNumber) => {
    if (requestNumber === 1) repairReason = prompt.correction.reason;
  });

  const result = await run(db, {
    sessionId,
    requestId: "runtime-invalid-discovery",
    work: {
      kind: "turn",
      input: "I inspect the mural at the gate.",
    },
  });
  assert.equal(
    result.run.status,
    "committed",
    JSON.stringify(result.run.error),
  );
  assert.match(repairReason, /DISCOVER_LORE|discovery/i);
  assert.equal(
    db
      .getHistory(sessionId)
      .some(
        (message) =>
          message.role === "NARRATOR" &&
          message.content === "The player keeps searching for the clue.",
      ),
    true,
  );
  assert.deepEqual(db.getSession(sessionId).state.world.discoveredLoreIds, []);
});

for (const repairSucceeds of [true, false]) {
  test(`1-T8: mixed effects ${repairSucceeds ? "commit only the repaired response" : "leave no gameplay writes after repairs are exhausted"}`, async (t) => {
    const db = withDb(t);
    const sessionId = `runtime-atomic-effects-${repairSucceeds}`;
    const requestId = `runtime-atomic-effects-request-${repairSucceeds}`;
    startSession(
      db,
      definition(`runtime-atomic-effects-game-${repairSucceeds}`),
      sessionId,
    );
    const before = db.getSession(sessionId);
    const history = db.getHistory(sessionId);
    const quest = db.getQuestSessionState(sessionId);
    const rejected = {
      narrative: "Ren gains five coins and an impossible resource.",
      effects: [
        {
          type: "RESOURCE_CHANGE",
          target: "coin",
          operation: "ADD",
          value: 5,
        },
        {
          type: "RESOURCE_CHANGE",
          target: "nonexistent",
          operation: "ADD",
          value: 1,
        },
      ],
    };
    const repaired = {
      narrative: "Ren gains two coins.",
      effects: [
        { type: "RESOURCE_CHANGE", target: "coin", operation: "ADD", value: 2 },
      ],
    };
    let calls = 0;
    stubProvider(
      t,
      repairSucceeds ? [rejected, repaired] : [rejected, rejected, rejected],
      (_prompt, _body, requestNumber) => {
        calls += 1;
        if (requestNumber > 0) {
          assert.deepEqual(db.getSession(sessionId), before);
          assert.deepEqual(db.getHistory(sessionId), history);
          assert.deepEqual(db.getQuestSessionState(sessionId), quest);
        }
      },
    );

    const result = await run(db, {
      sessionId,
      requestId,
      work: { kind: "turn", input: "I search for coins." },
    });
    assert.equal(result.run.status, repairSucceeds ? "committed" : "failed");
    assert.equal(calls, repairSucceeds ? 2 : 3);
    const validations = db
      .getContextTelemetry(sessionId, requestId)
      .trace.events.filter((event) => event.kind === "validation");
    const rejections = validations.filter(
      (event) => event.status === "rejected",
    );
    assert.equal(rejections.length, repairSucceeds ? 1 : 3);
    for (const rejection of rejections) {
      assert.equal(rejection.classification, "effect_id_invalid");
    }
    if (repairSucceeds) {
      assert.equal(validations.at(-1).status, "accepted");
    }
    const after = db.getSession(sessionId);
    const afterHistory = db.getHistory(sessionId);
    const afterQuest = db.getQuestSessionState(sessionId);
    assert.equal(
      afterHistory.some((message) => message.content === rejected.narrative),
      false,
    );
    if (repairSucceeds) {
      assert.equal(after.revision, before.revision + 1);
      assert.equal(after.state.resources.coin, before.state.resources.coin + 2);
      assert.equal(
        afterHistory.filter(
          (message) =>
            message.role === "NARRATOR" &&
            message.content === repaired.narrative,
        ).length,
        1,
      );
    } else {
      assert.deepEqual(after, before);
      assert.deepEqual(afterHistory, history);
      assert.deepEqual(afterQuest, quest);
    }
    const replay = turnApi.startSessionRun(db, {
      sessionId,
      requestId,
      expectedRevision: before.revision,
      providerKey,
      work: { kind: "turn", input: "I search for coins." },
    });
    assert.equal(replay.status, result.run.status);
    assert.equal(calls, repairSucceeds ? 2 : 3);
    assert.deepEqual(db.getSession(sessionId), after);
    assert.deepEqual(db.getHistory(sessionId), afterHistory);
    assert.deepEqual(db.getQuestSessionState(sessionId), afterQuest);
  });
}

for (const validRepair of [true, false]) {
  test(`Gemini fallback keeps the canonical contract through ${validRepair ? "successful" : "invalid"} repair`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "fworld-upgrade-telemetry-"));
    const databasePath = join(directory, "runtime.sqlite");
    let db = new databaseApi.GameDatabase(databasePath);
    t.after(() => {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const sessionId = `runtime-contract-${validRepair}`;
    const customPrompt = "Narrate this story in a measured voice.";
    const started = db.startSessionForDefinition({
      definition: definition(`runtime-contract-game-${validRepair}`),
      ai: {
        provider: "gemini",
        model: "gemini-4-hydrogen",
        systemPrompt: customPrompt,
      },
      sessionId,
    });
    const calls = [];
    const originalFetch = globalThis.fetch;
    const npc = {
      type: "REGISTER_NPC",
      id: "stranger-1",
      name: "Lina",
      personality: ["watchful"],
      goals: ["deliver a note"],
    };
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (calls.length === 1) {
        return new Response(
          JSON.stringify({
            error: {
              code: 400,
              message: "Request contains an invalid argument.",
              status: "INVALID_ARGUMENT",
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      assert.ok(calls.length <= 4);
      const effect =
        calls.length === 2 || !validRepair
          ? { ...npc, personality: "watchful" }
          : npc;
      const text = narratorWireText(
        JSON.stringify({
          narrative: "Lina greets the traveler.",
          effects: [
            { type: "ADD_FACT", text: "Lina arrived.", visibility: "public" },
            effect,
          ],
          choices: [],
        }),
      );
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: [{ text }] },
              finishReason: "STOP",
              index: 0,
            },
          ],
          usageMetadata: {
            promptTokenCount: 11,
            candidatesTokenCount: 7,
            totalTokenCount: 18,
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    };
    t.after(() => {
      globalThis.fetch = originalFetch;
    });

    const result = await run(db, {
      sessionId,
      requestId: `runtime-contract-${validRepair}`,
      work: { kind: "turn", input: "I greet the stranger." },
    });
    assert.equal(calls.length, validRepair ? 3 : 4);
    for (const body of calls) {
      const system = body.systemInstruction.parts
        .map((part) => part.text)
        .join("\n");
      assert.ok(system.includes(customPrompt));
      const schemaText = system
        .split("\n")
        .find((line) => line.startsWith('{"$schema"'));
      assert.ok(schemaText, "the request includes a JSON Schema contract");
      const schema = JSON.parse(schemaText);
      assert.ok(schema.properties.narrative);
      assert.ok(schema.properties.effects);
      assert.ok(schema.properties.world);
      assert.ok(schema.properties.choices);
      assert.ok(schema.properties.questProposal);
      assert.match(schemaText, /REGISTER_NPC/);
      assert.match(schemaText, /REGISTER_ITEM/);
      assert.match(schemaText, /personality/);
      assert.match(schemaText, /visibility/);
    }
    for (const body of calls.slice(1)) {
      assert.equal(body.generationConfig?.responseJsonSchema, undefined);
    }
    const session = db.getSession(sessionId);
    if (validRepair) {
      assert.equal(
        result.run.status,
        "committed",
        JSON.stringify(result.run.error),
      );
      assert.equal(session.revision, started.session.revision + 1);
      assert.equal(
        session.definitionSnapshot.npcs.filter((entry) => entry.id === npc.id)
          .length,
        1,
      );
      const history = db.getHistory(sessionId);
      assert.equal(
        history.filter((message) => message.role === "PLAYER").length,
        1,
      );
      assert.equal(
        history.filter((message) => message.role === "NARRATOR").length,
        1,
      );
      assert.equal(
        session.state.facts.filter((fact) => fact.text === "Lina arrived.")
          .length,
        1,
      );
    } else {
      assert.equal(result.run.status, "failed");
      assert.equal(result.run.error.code, "AI_RESPONSE_INVALID");
      assert.equal(session.revision, started.session.revision);
      assert.equal(
        session.definitionSnapshot.npcs.some((entry) => entry.id === npc.id),
        false,
      );
      assert.equal(db.getHistory(sessionId).length, 0);
    }

    const requestId = `runtime-contract-${validRepair}`;
    const beforeReopen = {
      run: db.getRun(sessionId, requestId),
      telemetry: db.getContextTelemetry(sessionId, requestId),
      usage: db.getUsageSummary(sessionId, requestId),
      session: db.getSession(sessionId),
      history: db.getHistory(sessionId),
    };
    db.close();
    db = new databaseApi.GameDatabase(databasePath);
    assert.deepEqual(db.getRun(sessionId, requestId), beforeReopen.run);
    assert.deepEqual(
      db.getContextTelemetry(sessionId, requestId),
      beforeReopen.telemetry,
    );
    assert.deepEqual(
      db.getUsageSummary(sessionId, requestId),
      beforeReopen.usage,
    );
    assert.equal(beforeReopen.usage.requests, validRepair ? 3 : 4);
    assert.deepEqual(beforeReopen.usage.statuses, {
      running: 0,
      succeeded: validRepair ? 2 : 3,
      failed: 1,
      unknown: 0,
    });
    assert.equal(beforeReopen.usage.inputTokens, validRepair ? 22 : 33);
    assert.equal(beforeReopen.usage.outputTokens, validRepair ? 14 : 21);
    assert.equal(beforeReopen.usage.totalTokens, validRepair ? 36 : 54);
    assert.equal(beforeReopen.usage.unknownUsageRequests, 1);
    assert.deepEqual(db.getSession(sessionId), beforeReopen.session);
    assert.deepEqual(db.getHistory(sessionId), beforeReopen.history);

    const inspect = new DatabaseSync(databasePath, { readOnly: true });
    let attempts;
    try {
      attempts = inspect
        .prepare(
          `SELECT attempt, status, finish_reason, input_tokens, output_tokens, total_tokens FROM ai_requests
           WHERE session_id = ? AND request_id = ? ORDER BY attempt`,
        )
        .all(sessionId, requestId)
        .map((row) => ({ ...row }));
    } finally {
      inspect.close();
    }
    assert.deepEqual(attempts, [
      {
        attempt: 1,
        status: "failed",
        finish_reason: null,
        input_tokens: null,
        output_tokens: null,
        total_tokens: null,
      },
      ...Array.from({ length: validRepair ? 2 : 3 }, (_, index) => ({
        attempt: index + 2,
        status: "succeeded",
        finish_reason: "stop",
        input_tokens: 11,
        output_tokens: 7,
        total_tokens: 18,
      })),
    ]);
    const events = db.getContextTelemetry(sessionId, requestId).trace.events;
    assert.deepEqual(
      events
        .filter((event) => event.kind === "model" && event.status !== "started")
        .map(({ attempt, phase, status, finishReason, classification }) => ({
          attempt,
          phase,
          status,
          finishReason,
          classification,
        })),
      [
        {
          attempt: 1,
          phase: "initial",
          status: "failed",
          finishReason: null,
          classification: "provider_incompatible",
        },
        ...Array.from({ length: validRepair ? 2 : 3 }, (_, index) => ({
          attempt: index + 2,
          phase: index === 0 ? "initial" : "repair",
          status: "succeeded",
          finishReason: "stop",
          classification: null,
        })),
      ],
    );
    assert.deepEqual(
      events
        .filter((event) => event.kind === "validation")
        .map(({ attempt, status, classification }) => ({
          attempt,
          status,
          classification,
        })),
      [
        ...Array.from({ length: validRepair ? 1 : 3 }, (_, index) => ({
          attempt: index + 2,
          status: "rejected",
          classification: "response_schema_invalid",
        })),
        ...(validRepair
          ? [{ attempt: 3, status: "accepted", classification: null }]
          : []),
      ],
    );
    const outcome = events.find((event) => event.kind === "outcome");
    assert.equal(outcome.status, validRepair ? "accepted" : "failed");
    assert.equal(outcome.attempt, validRepair ? 3 : 4);
    assert.equal(
      outcome.classification,
      validRepair ? null : "response_schema_invalid",
    );
    assert.equal(outcome.outputMode, "legacy_fallback");
  });
}

test("simulated Gemini safety refusal persists after fallback and reopen", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "fworld-upgrade-refusal-"));
  const databasePath = join(directory, "runtime.sqlite");
  let db = new databaseApi.GameDatabase(databasePath);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const sessionId = "runtime-safety-refusal-session";
  const requestId = "runtime-safety-refusal-request";
  const started = db.startSessionForDefinition({
    definition: definition("runtime-safety-refusal-game"),
    ai: { provider: "gemini", model: "gemini-4-hydrogen" },
    sessionId,
  });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    assert.ok(calls <= 2);
    const error =
      calls === 1
        ? {
            code: 400,
            message: "Request contains an invalid argument.",
            status: "INVALID_ARGUMENT",
          }
        : {
            code: 400,
            message: "PROHIBITED_CONTENT: content policy blocked the request",
            status: "FAILED_PRECONDITION",
          };
    return new Response(JSON.stringify({ error }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  };
  const result = await run(db, {
    sessionId,
    requestId,
    work: { kind: "turn", input: "I greet the stranger." },
  });
  assert.equal(calls, 2);
  assert.equal(result.run.status, "failed");
  assert.equal(result.run.error.code, "AI_CONTENT_BLOCKED");
  assert.equal(db.getSession(sessionId).revision, started.session.revision);
  assert.equal(db.getHistory(sessionId).length, 0);
  const beforeReopen = {
    run: db.getRun(sessionId, requestId),
    telemetry: db.getContextTelemetry(sessionId, requestId),
    usage: db.getUsageSummary(sessionId, requestId),
  };
  db.close();
  db = new databaseApi.GameDatabase(databasePath);
  assert.deepEqual(db.getRun(sessionId, requestId), beforeReopen.run);
  assert.deepEqual(
    db.getContextTelemetry(sessionId, requestId),
    beforeReopen.telemetry,
  );
  assert.deepEqual(
    db.getUsageSummary(sessionId, requestId),
    beforeReopen.usage,
  );
  assert.equal(beforeReopen.usage.requests, 2);
  assert.deepEqual(beforeReopen.usage.statuses, {
    running: 0,
    succeeded: 0,
    failed: 2,
    unknown: 0,
  });
  assert.equal(beforeReopen.usage.unknownUsageRequests, 2);
  const inspect = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const attempts = inspect
      .prepare(
        `SELECT attempt, status, finish_reason, input_tokens, output_tokens, total_tokens FROM ai_requests
         WHERE session_id = ? AND request_id = ? ORDER BY attempt`,
      )
      .all(sessionId, requestId)
      .map((row) => ({ ...row }));
    assert.deepEqual(
      attempts,
      [1, 2].map((attempt) => ({
        attempt,
        status: "failed",
        finish_reason: null,
        input_tokens: null,
        output_tokens: null,
        total_tokens: null,
      })),
    );
  } finally {
    inspect.close();
  }
  const events = db.getContextTelemetry(sessionId, requestId).trace.events;
  assert.deepEqual(
    events
      .filter((event) => event.kind === "model" && event.status !== "started")
      .map(({ attempt, status, finishReason, classification }) => ({
        attempt,
        status,
        finishReason,
        classification,
      })),
    [
      {
        attempt: 1,
        status: "failed",
        finishReason: null,
        classification: "provider_incompatible",
      },
      {
        attempt: 2,
        status: "failed",
        finishReason: null,
        classification: "content_filtered",
      },
    ],
  );
  const outcome = events.find((event) => event.kind === "outcome");
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.attempt, 2);
  assert.equal(outcome.classification, "content_filtered");
});

test("direct Gemini schema refusal falls back once and commits one turn", async (t) => {
  const db = withDb(t);
  const game = definition("runtime-gemini-fallback-game");
  const sessionId = "runtime-gemini-fallback-session";
  const requestId = "runtime-gemini-fallback";
  const model = "gemini-4-hydrogen";
  const action = "I greet Aiko at the gate.";
  const narrative = "Aiko answers with a tired nod.";
  const started = db.startSessionForDefinition({
    definition: game,
    ai: { provider: "gemini", model },
    sessionId,
  });

  const googleUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const googleReply = (text) => ({
    candidates: [
      {
        content: { role: "model", parts: [{ text }] },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7 },
  });
  const jsonResponse = (value, status = 200) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    assert.equal(url, googleUrl);
    const raw =
      init?.body ??
      (input instanceof Request ? await input.clone().text() : "");
    const body = JSON.parse(
      typeof raw === "string" ? raw : new TextDecoder().decode(raw),
    );
    calls.push({ url, headers: new Headers(init?.headers), body });
    if (calls.length === 1) {
      return jsonResponse(
        {
          error: {
            code: 400,
            message:
              "The specified schema produces a constraint that has too many states for serving.",
            status: "INVALID_ARGUMENT",
          },
        },
        400,
      );
    }
    assert.equal(calls.length, 2, "legacy fallback must retry exactly once");
    return jsonResponse(
      googleReply(
        narratorWireText(
          JSON.stringify({ narrative, effects: [], choices: [] }),
        ),
      ),
    );
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const finished = await run(db, {
    sessionId,
    requestId,
    work: { kind: "turn", input: action },
  });
  assert.equal(
    finished.run.status,
    "committed",
    JSON.stringify(finished.run.error),
  );

  assert.equal(calls.length, 2);
  assert.equal(
    calls[0].body.generationConfig.responseMimeType,
    "application/json",
  );
  assert.equal(
    typeof calls[0].body.generationConfig.responseJsonSchema,
    "object",
  );
  assert.equal(calls[1].url, calls[0].url);
  assert.equal(
    JSON.stringify(calls[1].body).includes("responseJsonSchema"),
    false,
  );
  assert.equal(calls[1].body.generationConfig?.responseMimeType, undefined);
  assert.equal(calls[1].body.generationConfig?.responseSchema, undefined);
  assert.deepEqual(
    calls.map(({ headers }) => headers.get("x-goog-api-key")),
    [providerKey, providerKey],
  );

  const committed = db.getSession(sessionId);
  assert.equal(committed.revision, started.session.revision + 1);
  assert.equal(committed.nextSequence, started.session.value.nextSequence + 2);
  assert.equal(committed.ai.provider, "gemini");
  assert.equal(committed.ai.model, model);

  const history = db.getHistory(sessionId);
  assert.deepEqual(
    history.map(({ role, content, sequence }) => ({ role, content, sequence })),
    [
      { role: "PLAYER", content: action, sequence: 0 },
      { role: "NARRATOR", content: narrative, sequence: 1 },
    ],
  );
  assert.deepEqual(
    finished.run.result.messages,
    history,
    "the committed run must not duplicate the turn",
  );
  assert.equal(finished.run.result.session.revision, committed.revision);

  const usage = db.getUsageSummary(sessionId, requestId);
  assert.equal(usage.requests, 2);
  assert.deepEqual(usage.statuses, {
    running: 0,
    succeeded: 1,
    failed: 1,
    unknown: 0,
  });
  assert.equal(usage.inputTokens, 11);
  assert.equal(usage.outputTokens, 7);
  assert.equal(usage.unknownUsageRequests, 1);

  const telemetry = db.getContextTelemetry(sessionId, requestId);
  const events = telemetry.trace.events;
  assert.deepEqual(
    events
      .filter((event) => event.kind === "model")
      .map(({ attempt, phase, status, outputMode, classification }) => ({
        attempt,
        phase,
        status,
        outputMode,
        classification,
      })),
    [
      {
        attempt: 1,
        phase: "initial",
        status: "started",
        outputMode: "structured",
        classification: null,
      },
      {
        attempt: 1,
        phase: "initial",
        status: "failed",
        outputMode: "structured",
        classification: "provider_incompatible",
      },
      {
        attempt: 2,
        phase: "initial",
        status: "started",
        outputMode: "legacy_fallback",
        classification: null,
      },
      {
        attempt: 2,
        phase: "initial",
        status: "succeeded",
        outputMode: "legacy_fallback",
        classification: null,
      },
    ],
  );
  const outcome = events.find((event) => event.kind === "outcome");
  assert.equal(outcome.status, "accepted");
  assert.equal(outcome.attempt, 2);
  assert.equal(outcome.outputMode, "legacy_fallback");
  assert.equal(
    events.some(
      (event) =>
        event.kind === "validation" &&
        event.status === "accepted" &&
        event.attempt === 2,
    ),
    true,
  );

  for (const call of calls) {
    assert.equal(call.url.includes(providerKey), false);
    assert.equal(call.url.includes("key="), false);
  }
  assert.equal(
    JSON.stringify({
      session: committed,
      history: db.getHistory(sessionId),
      telemetry: db.getContextTelemetry(sessionId, requestId),
      run: db.getRun(sessionId, requestId),
    }).includes(providerKey),
    false,
  );
});
test("runtime persists an addressed NPC quest proposal as available and rolls back invalid candidates", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "fworld-upgrade-runtime-"));
  const databasePath = join(directory, "runtime.sqlite");
  let db = new databaseApi.GameDatabase(databasePath);
  t.after(() => {
    try {
      db.close();
    } catch {
      // already closed
    }
    rmSync(directory, { recursive: true, force: true });
  });

  const sessionId = "runtime-quest-proposal-session";
  startSession(db, definition("runtime-quest-proposal-game"), sessionId);
  const candidate = {
    title: "Find the sealed route",
    description: null,
    grounds: ["I ask Aiko for a quest."],
    stages: [
      {
        title: "Reach Morroc",
        objectives: [
          {
            description: "Travel to Morroc.",
            condition: { kind: "location", locationName: "Morroc" },
          },
        ],
      },
    ],
  };
  const effect = {
    type: "RESOURCE_CHANGE",
    target: "coin",
    operation: "ADD",
    value: 5,
  };
  const validResponse = {
    narrative: "Aiko offers Ren a lead on the sealed route.",
    effects: [effect],
    questProposal: candidate,
  };
  const invalidCandidate = structuredClone(candidate);
  invalidCandidate.title = "Find the moon archive";
  invalidCandidate.grounds = ["I ask Aiko for a quest about the Moon Archive."];
  invalidCandidate.stages[0].objectives[0].condition.locationName =
    "Moon Archive";
  const invalidResponse = {
    narrative: "Aiko offers Ren a lead to an unknown destination.",
    effects: [effect],
    questProposal: invalidCandidate,
  };
  let promptCount = 0;
  const repeatedResponse = {
    ...validResponse,
    questProposal: { ...candidate, grounds: ["I ask Aiko again."] },
  };
  stubProvider(
    t,
    [validResponse, invalidResponse, repeatedResponse],
    (prompt) => {
      assert.ok(prompt);
      assert.deepEqual(prompt.context.actorScope, {
        kind: "npc",
        npcId: "aiko",
      });
      promptCount += 1;
    },
  );

  const committed = await run(db, {
    sessionId,
    requestId: "runtime-quest-proposal",
    work: { kind: "turn", input: "I ask Aiko for a quest." },
  });
  assert.equal(
    committed.run.status,
    "committed",
    JSON.stringify(committed.run.error),
  );
  assert.equal(promptCount, 1);
  assert.equal(db.getSession(sessionId).state.resources.coin, 35);

  const questState = db.getQuestSessionState(sessionId);
  assert.equal(questState.definitions.length, 1);
  const proposal = questState.definitions[0];
  assert.ok(proposal);
  assert.match(proposal.id, /^quest-[a-f0-9]{64}$/u);
  assert.equal(proposal.issuerNpcId, "aiko");
  assert.equal(proposal.provenance.kind, "proposal");
  assert.equal(proposal.provenance.proposerNpcId, "aiko");
  const progress = questState.progress.find(
    ({ questId }) => questId === proposal.id,
  );
  assert.equal(progress?.status, "available");
  assert.equal(Object.hasOwn(progress, "acceptedAtSequence"), false);
  assert.ok(
    db.getSession(sessionId).state.world.activeCharacters.includes("aiko"),
  );

  const savedQuest = db.exportSave(sessionId).quest;
  assert.ok(savedQuest);
  const eventRecords = savedQuest.records.events.map(
    ({ eventRecord }) => eventRecord,
  );
  const actionEvent = eventRecords.find(
    ({ type }) => type === "state_committed",
  );
  const playerMessage = db
    .getHistory(sessionId)
    .find(({ id }) => id === actionEvent.playerMessageId);
  const proposalEvent = eventRecords.find(({ type }) => type === "proposal");
  assert.equal(actionEvent.npcLifecycleCoverage, "complete");
  assert.equal(playerMessage?.role, "PLAYER");
  assert.equal(playerMessage?.visibility, "private");
  assert.equal(
    proposalEvent.definition.provenance.actionEventId,
    actionEvent.eventId,
  );
  assert.ok(
    savedQuest.records.events.every(
      ({ visibility, knownBy }) =>
        visibility === "private" &&
        knownBy.length === 1 &&
        knownBy[0] === "player",
    ),
  );
  assert.equal(
    savedQuest.records.events.filter(
      ({ eventRecord }) => eventRecord.type === "proposal",
    ).length,
    1,
  );
  assert.equal(
    savedQuest.records.events.filter(
      ({ eventRecord }) =>
        eventRecord.type === "command" && eventRecord.command.type === "accept",
    ).length,
    0,
  );

  db.close();
  db = new databaseApi.GameDatabase(databasePath);
  assert.deepEqual(db.getQuestSessionState(sessionId), questState);
  assert.deepEqual(db.exportSave(sessionId).quest, savedQuest);

  const beforeInvalid = db.getSession(sessionId);
  const beforeInvalidHistory = db.getHistory(sessionId);
  const beforeInvalidQuest = db.exportSave(sessionId).quest;
  const invalid = await run(db, {
    sessionId,
    requestId: "runtime-invalid-quest-proposal",
    work: {
      kind: "turn",
      input: "I ask Aiko for a quest about the Moon Archive.",
    },
  });
  assert.equal(invalid.run.status, "failed");
  assert.equal(invalid.run.error.code, "INVALID_PROPOSAL");
  assert.equal(promptCount, 2);
  assert.deepEqual(db.getSession(sessionId), beforeInvalid);
  assert.deepEqual(db.getHistory(sessionId), beforeInvalidHistory);
  assert.deepEqual(db.getQuestSessionState(sessionId), questState);
  assert.deepEqual(db.exportSave(sessionId).quest, beforeInvalidQuest);

  const repeated = await run(db, {
    sessionId,
    requestId: "runtime-repeated-quest-proposal",
    work: { kind: "turn", input: "I ask Aiko again." },
  });
  assert.equal(repeated.run.status, "failed");
  assert.equal(repeated.run.error.code, "INVALID_PROPOSAL");
  assert.match(repeated.run.error.message, /equivalent structured proposal/i);
  assert.deepEqual(db.getSession(sessionId), beforeInvalid);
  assert.deepEqual(db.getHistory(sessionId), beforeInvalidHistory);
  assert.deepEqual(db.exportSave(sessionId).quest, beforeInvalidQuest);
});

test("runtime commits a player-origin quest proposal without an NPC", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-player-quest-proposal";
  const game = definition("runtime-player-quest-game");
  game.worldMap.locations[0].npcIds = [];
  startSession(db, game, sessionId);
  const candidate = {
    title: "Find the sealed route",
    description: null,
    grounds: ["I inspect the route marker."],
    stages: [
      {
        title: "Reach Morroc",
        objectives: [
          {
            description: "Travel to Morroc.",
            condition: { kind: "location", locationName: "Morroc" },
          },
        ],
      },
    ],
  };
  stubProvider(
    t,
    [
      {
        narrative: "Ren notices the route marker beyond the gate.",
        effects: [],
        questProposal: candidate,
      },
    ],
    (prompt) => {
      assert.deepEqual(prompt.context.actorScope, { kind: "player-narrator" });
    },
  );
  const committed = await run(db, {
    sessionId,
    requestId: "runtime-player-quest-proposal-run",
    work: { kind: "turn", input: "I inspect the route marker." },
  });
  assert.equal(
    committed.run.status,
    "committed",
    JSON.stringify(committed.run.error),
  );

  const quest = db.exportSave(sessionId).quest;
  assert.ok(quest);
  const events = quest.records.events.map(({ eventRecord }) => eventRecord);
  const root = events.find(({ type }) => type === "state_committed");
  const proposalEvent = events.find(({ type }) => type === "proposal");
  const proposal = quest.snapshot.definitions[0];
  assert.ok(root);
  assert.ok(proposalEvent);
  assert.ok(proposal);
  const playerMessage = db
    .getHistory(sessionId)
    .find(({ id }) => id === root.playerMessageId);
  assert.equal(proposal.issuerNpcId, undefined);
  assert.equal(Object.hasOwn(proposal, "issuerNpcId"), false);
  assert.equal(proposal.provenance.proposerNpcId, undefined);
  assert.equal(Object.hasOwn(proposal.provenance, "proposerNpcId"), false);
  assert.equal(proposal.provenance.actionEventId, root.eventId);
  assert.equal(proposalEvent.definition.provenance.actionEventId, root.eventId);
  assert.equal(root.npcLifecycleCoverage, "complete");
  assert.equal(playerMessage?.role, "PLAYER");
  assert.equal(playerMessage?.visibility, "private");
  assert.equal(playerMessage?.sessionId, sessionId);
  assert.ok(
    quest.records.memoryNotes.some(
      (note) =>
        note.eventId === proposalEvent.eventId &&
        note.visibility === "private" &&
        note.knownBy.length === 1 &&
        note.knownBy[0] === "player",
    ),
  );
  assert.equal(
    quest.snapshot.progress.find(({ questId }) => questId === proposal.id)
      ?.status,
    "available",
  );
  assert.equal(quest.npcLifecycleCoverage, "complete");

  const imported = db.importSave(db.exportSave(sessionId));
  const restored = db.exportSave(imported.sessionId);
  const restoredEvents = restored.quest.records.events.map(
    ({ eventRecord }) => eventRecord,
  );
  const restoredRoot = restoredEvents.find(
    ({ type }) => type === "state_committed",
  );
  assert.notEqual(restoredRoot.playerMessageId, root.playerMessageId);
  assert.equal(
    restored.messages.find(({ id }) => id === restoredRoot.playerMessageId)
      ?.role,
    "PLAYER",
  );
  assert.equal(
    restoredEvents.find(({ type }) => type === "proposal").definition.provenance
      .actionEventId,
    root.eventId,
  );
  assert.deepEqual(
    db.getQuestSessionState(imported.sessionId),
    restored.quest.snapshot,
  );
});

function routeMarkerProposal(grounds) {
  return {
    title: "Find the sealed route",
    description: null,
    grounds,
    stages: [
      {
        title: "Reach Morroc",
        objectives: [
          {
            description: "Travel to Morroc.",
            condition: { kind: "location", locationName: "Morroc" },
          },
        ],
      },
    ],
  };
}

test("an ungrounded quest proposal is repaired inside the run cap before commit", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-ungrounded-repaired";
  const game = definition("runtime-ungrounded-repaired-game");
  game.worldMap.locations[0].npcIds = [];
  startSession(db, game, sessionId);
  stubProvider(t, [
    {
      narrative: "Ren notices the route marker beyond the gate.",
      effects: [],
      questProposal: routeMarkerProposal(["I promised the mayor a dragon."]),
    },
    {
      rawResponse: {
        questProposal: routeMarkerProposal(["I inspect the route marker."]),
      },
    },
  ]);
  const requestId = "runtime-ungrounded-repaired-run";
  const committed = await run(db, {
    sessionId,
    requestId,
    work: { kind: "turn", input: "I inspect the route marker." },
  });
  assert.equal(
    committed.run.status,
    "committed",
    JSON.stringify(committed.run.error),
  );
  const quest = db.exportSave(sessionId).quest.snapshot.definitions[0];
  assert.deepEqual(quest.provenance.grounds, [
    { source: "player_action", quote: "I inspect the route marker." },
  ]);
  const rejections = db
    .getContextTelemetry(sessionId, requestId)
    .trace.events.filter(
      (event) => event.kind === "validation" && event.status === "rejected",
    );
  assert.deepEqual(
    rejections.map(({ classification }) => classification),
    ["domain_rejected"],
  );
});

test("an ungrounded quest proposal that is never repaired is dropped and the turn commits", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-ungrounded-dropped";
  const game = definition("runtime-ungrounded-dropped-game");
  game.worldMap.locations[0].npcIds = [];
  startSession(db, game, sessionId);
  const ungrounded = {
    rawResponse: {
      questProposal: routeMarkerProposal(["I promised the mayor a dragon."]),
    },
  };
  stubProvider(t, [
    {
      narrative: "Ren notices the route marker beyond the gate.",
      effects: [],
      questProposal: routeMarkerProposal(["I promised the mayor a dragon."]),
    },
    ungrounded,
    ungrounded,
  ]);
  const before = db.getSession(sessionId);
  const beforeQuest = db.exportSave(sessionId).quest;
  const requestId = "runtime-ungrounded-dropped-run";
  const work = { kind: "turn", input: "I inspect the route marker." };
  const committed = await run(db, { sessionId, requestId, work });
  assert.equal(
    committed.run.status,
    "committed",
    JSON.stringify(committed.run.error),
  );
  const session = db.getSession(sessionId);
  assert.equal(session.revision, before.revision + 1);
  assert.deepEqual(
    db
      .getHistory(sessionId)
      .slice(-2)
      .map(({ role, content }) => [role, content]),
    [
      ["PLAYER", "I inspect the route marker."],
      ["NARRATOR", "Ren notices the route marker beyond the gate."],
    ],
  );
  // No quest was proposed or stored.
  assert.equal(beforeQuest?.snapshot.definitions.length ?? 0, 0);
  assert.equal(
    db.exportSave(sessionId).quest?.snapshot.definitions.length ?? 0,
    0,
  );
  const telemetry = db.getContextTelemetry(sessionId, requestId);
  const rejections = telemetry.trace.events.filter(
    (event) => event.kind === "validation" && event.status === "rejected",
  );
  assert.ok(rejections.length >= 2, String(rejections.length));
  for (const rejection of rejections) {
    assert.equal(rejection.classification, "domain_rejected");
  }
  const outcome = telemetry.trace.events.findLast(
    (event) => event.kind === "outcome",
  );
  assert.equal(outcome.status, "accepted");

  // Retrying the same request id returns the committed run without new writes.
  const retry = turnApi.startSessionRun(db, {
    sessionId,
    requestId,
    expectedRevision: before.revision,
    work,
    providerKey,
  });
  assert.equal(retry.status, "committed");
  assert.deepEqual(db.getSession(sessionId), session);
});

for (const scenario of [
  {
    id: "rescue",
    title: "Bring the captive to safety",
    flag: "captive-safe",
    proposalInput: "I decide to rescue the captive.",
    resolutionInput: "I lead the captive to safety.",
    narrative: "The captive reaches safety.",
    coinChange: 0,
  },
  {
    id: "robbery",
    title: "Take the vault contents",
    flag: "vault-opened",
    proposalInput: "I decide to rob the vault.",
    resolutionInput: "I open the vault and take the coins.",
    narrative: "The vault opens and Ren takes the coins.",
    coinChange: 5,
  },
]) {
  test(`player-origin ${scenario.id} proposal and consequences persist through retry and reopen`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "fworld-quest-scenario-"));
    const databasePath = join(directory, "runtime.sqlite");
    let db = new databaseApi.GameDatabase(databasePath);
    t.after(() => {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const sessionId = `runtime-${scenario.id}`;
    const game = definition(`runtime-${scenario.id}-game`);
    game.worldMap.locations[0].npcIds = [];
    game.worldMap.flags = { [scenario.flag]: false };
    startSession(db, game, sessionId);

    // Scripted provider output exercises the runtime contract, not semantic grounding.
    stubProvider(t, [
      {
        narrative: "Ren considers a course of action.",
        effects: [],
        questProposal: {
          title: scenario.title,
          description: null,
          grounds: [scenario.proposalInput],
          stages: [
            {
              title: scenario.title,
              objectives: [
                {
                  description: scenario.title,
                  condition: {
                    kind: "flag",
                    flagName: scenario.flag,
                    equals: true,
                  },
                },
              ],
            },
          ],
        },
      },
      {
        narrative: scenario.narrative,
        effects: [
          { type: "SET_FLAG", target: scenario.flag, value: true },
          ...(scenario.coinChange
            ? [
                {
                  type: "RESOURCE_CHANGE",
                  target: "coin",
                  operation: "ADD",
                  value: scenario.coinChange,
                },
              ]
            : []),
        ],
        questProposal: null,
      },
    ]);

    const proposed = await run(db, {
      sessionId,
      requestId: `${scenario.id}-proposal`,
      work: { kind: "turn", input: scenario.proposalInput },
    });
    assert.equal(
      proposed.run.status,
      "committed",
      JSON.stringify(proposed.run.error),
    );
    const proposalSave = db.exportSave(sessionId);
    const quest = proposalSave.quest.snapshot.definitions[0];
    assert.ok(quest);
    assert.equal(quest.title, scenario.title);
    assert.equal(Object.hasOwn(quest, "issuerNpcId"), false);
    const proposalEvent = proposalSave.quest.records.events
      .map(({ eventRecord }) => eventRecord)
      .find(({ type }) => type === "proposal");
    assert.ok(proposalEvent);
    assert.equal(
      quest.provenance.actionEventId,
      proposalEvent.definition.provenance.actionEventId,
    );
    // The proposal cites the committed player message of its own run.
    assert.deepEqual(quest.provenance.grounds, [
      { source: "player_action", quote: scenario.proposalInput },
    ]);
    assert.deepEqual(
      proposalEvent.definition.provenance.grounds,
      quest.provenance.grounds,
    );
    assert.ok(
      proposalSave.messages.some(
        ({ role, content }) =>
          role === "PLAYER" && content === scenario.proposalInput,
      ),
    );
    assert.equal(
      proposalSave.quest.snapshot.progress.find(
        ({ questId }) => questId === quest.id,
      ).status,
      "available",
    );

    const accepted = await run(db, {
      sessionId,
      requestId: `${scenario.id}-accept`,
      work: {
        kind: "quest_command",
        command: { type: "accept", questId: quest.id },
      },
    });
    assert.equal(
      accepted.run.status,
      "committed",
      JSON.stringify(accepted.run.error),
    );
    assert.equal(
      db
        .getQuestSessionState(sessionId)
        .progress.find(({ questId }) => questId === quest.id).status,
      "active",
    );
    const beforeResolution = db.getSession(sessionId);
    const work = { kind: "turn", input: scenario.resolutionInput };
    const resolved = await run(db, {
      sessionId,
      requestId: `${scenario.id}-resolve`,
      work,
    });
    assert.equal(
      resolved.run.status,
      "committed",
      JSON.stringify(resolved.run.error),
    );
    const session = db.getSession(sessionId);
    const saved = db.exportSave(sessionId);
    assert.equal(session.state.world.flags[scenario.flag], true);
    assert.equal(session.state.resources.coin, 30 + scenario.coinChange);
    assert.equal(
      saved.quest.snapshot.progress.find(({ questId }) => questId === quest.id)
        .status,
      "completed",
    );
    assert.ok(
      saved.quest.records.events.some(
        ({ eventRecord }) =>
          eventRecord.type === "signal_committed" &&
          eventRecord.signalId === `flag:${scenario.flag}:true`,
      ),
    );

    const retry = turnApi.startSessionRun(db, {
      sessionId,
      requestId: `${scenario.id}-resolve`,
      expectedRevision: beforeResolution.revision,
      work,
      providerKey,
    });
    assert.equal(retry.status, "committed");
    assert.deepEqual(db.getSession(sessionId), session);
    assert.deepEqual(db.exportSave(sessionId).quest, saved.quest);
    assert.deepEqual(db.exportSave(sessionId).messages, saved.messages);

    db.close();
    db = new databaseApi.GameDatabase(databasePath);
    assert.deepEqual(db.getSession(sessionId), session);
    assert.deepEqual(db.exportSave(sessionId).quest, saved.quest);
    assert.deepEqual(db.exportSave(sessionId).messages, saved.messages);

    // Grounds survive export, import validation and replay into a new session.
    const imported = db.importSave(saved);
    assert.deepEqual(
      db
        .exportSave(imported.sessionId)
        .quest.snapshot.definitions.find(({ id }) => id === quest.id).provenance
        .grounds,
      quest.provenance.grounds,
    );
  });
}

test("flag signals preserve action and reward transitions when the flag returns to its original value", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-flag-toggle";
  const game = definition("runtime-flag-toggle-game");
  game.worldMap.flags = { relay: false };
  const quest = (id, objectives, rewards = []) => ({
    version: 1,
    revision: 1,
    id,
    title: id,
    provenance: { kind: "authored", sourceId: game.id },
    prerequisites: [],
    excludesQuestIds: [],
    stages: [{ id: "finish", title: "Finish", objectives }],
    completion: { mode: "all", stageIds: ["finish"] },
    rewards,
    consequences: { failure: [], abandon: [] },
  });
  game.questCatalog = {
    version: 1,
    revision: 1,
    quests: [
      quest(
        "reset",
        [
          {
            id: "on",
            description: "Relay on",
            condition: { kind: "flag", flagId: "relay", equals: true },
          },
        ],
        [{ type: "flag", flagId: "relay", value: false }],
      ),
      quest("observe", [
        {
          id: "on",
          description: "Relay turned on",
          condition: { kind: "signal", signalId: "flag:relay:true" },
        },
        {
          id: "off",
          description: "Relay turned off",
          condition: { kind: "signal", signalId: "flag:relay:false" },
        },
      ]),
    ],
  };
  startSession(db, game, sessionId);
  for (const questId of ["reset", "observe"]) {
    const accepted = await run(db, {
      sessionId,
      requestId: `accept-${questId}`,
      work: { kind: "quest_command", command: { type: "accept", questId } },
    });
    assert.equal(
      accepted.run.status,
      "committed",
      JSON.stringify(accepted.run.error),
    );
  }
  stubProvider(t, [
    {
      narrative: "The relay is switched on and immediately reset.",
      effects: [{ type: "SET_FLAG", target: "relay", value: true }],
      questProposal: null,
    },
  ]);
  const result = await run(db, {
    sessionId,
    requestId: "toggle-relay",
    work: { kind: "turn", input: "I switch on the relay." },
  });
  assert.equal(
    result.run.status,
    "committed",
    JSON.stringify(result.run.error),
  );
  const save = db.exportSave(sessionId);
  assert.equal(save.session.state.world.flags.relay, false);
  assert.equal(
    save.quest.snapshot.progress.find(({ questId }) => questId === "observe")
      .status,
    "completed",
  );
  assert.deepEqual(
    save.quest.records.events
      .map(({ eventRecord }) => eventRecord)
      .filter(({ type }) => type === "signal_committed")
      .map(({ signalId }) => signalId),
    ["flag:relay:true", "flag:relay:false"],
  );
  const imported = db.importSave(save);
  assert.equal(
    db
      .getQuestSessionState(imported.sessionId)
      .progress.find(({ questId }) => questId === "observe").status,
    "completed",
  );
});

test("narrator flag toggles emit both transitions even when the final flag is unchanged", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-narrator-flag-toggle";
  const game = definition("runtime-narrator-flag-toggle-game");
  game.worldMap.flags = { relay: false };
  game.questCatalog = {
    version: 1,
    revision: 1,
    quests: [
      {
        version: 1,
        revision: 1,
        id: "observe",
        title: "Observe",
        provenance: { kind: "authored", sourceId: game.id },
        prerequisites: [],
        excludesQuestIds: [],
        stages: [
          {
            id: "finish",
            title: "Finish",
            objectives: [
              {
                id: "on",
                description: "Relay turned on",
                condition: { kind: "signal", signalId: "flag:relay:true" },
              },
              {
                id: "off",
                description: "Relay turned off",
                condition: { kind: "signal", signalId: "flag:relay:false" },
              },
            ],
          },
        ],
        completion: { mode: "all", stageIds: ["finish"] },
        rewards: [],
        consequences: { failure: [], abandon: [] },
      },
    ],
  };
  startSession(db, game, sessionId);
  const accepted = await run(db, {
    sessionId,
    requestId: "narrator-toggle-accept",
    work: {
      kind: "quest_command",
      command: { type: "accept", questId: "observe" },
    },
  });
  assert.equal(
    accepted.run.status,
    "committed",
    JSON.stringify(accepted.run.error),
  );
  stubProvider(t, [
    {
      narrative: "The relay flashes and turns off.",
      effects: [
        { type: "SET_FLAG", target: "relay", value: true },
        { type: "SET_FLAG", target: "relay", value: false },
      ],
      questProposal: null,
    },
  ]);
  const result = await run(db, {
    sessionId,
    requestId: "narrator-toggle-turn",
    work: { kind: "turn", input: "I toggle the relay." },
  });
  assert.equal(
    result.run.status,
    "committed",
    JSON.stringify(result.run.error),
  );
  const save = db.exportSave(sessionId);
  assert.equal(save.session.state.world.flags.relay, false);
  assert.equal(save.quest.snapshot.progress[0].status, "completed");
  assert.deepEqual(
    save.quest.records.events
      .map(({ eventRecord }) => eventRecord)
      .filter(({ type }) => type === "signal_committed")
      .map(({ signalId }) => signalId),
    ["flag:relay:true", "flag:relay:false"],
  );
  const imported = db.importSave(save);
  assert.equal(
    db.getQuestSessionState(imported.sessionId).progress[0].status,
    "completed",
  );
});

test("item flag toggles cascade rewards privately and replay on import", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-item-flag-cascade";
  const game = definition("runtime-item-flag-cascade-game");
  game.worldMap.flags = { relay: false };
  game.items = [
    {
      id: "switch",
      name: "Switch",
      stackable: false,
      consumable: false,
      effects: [
        { type: "SET_FLAG", target: "relay", value: true },
        { type: "SET_FLAG", target: "relay", value: false },
      ],
      tags: [],
    },
    {
      id: "prize",
      name: "Secret prize",
      stackable: false,
      consumable: false,
      effects: [],
      tags: [],
    },
  ];
  game.startingInventory = [{ itemId: "switch", quantity: 1 }];
  const quest = (id, objectives, rewards = []) => ({
    version: 1,
    revision: 1,
    id,
    title: id,
    provenance: { kind: "authored", sourceId: game.id },
    prerequisites: [],
    excludesQuestIds: [],
    stages: [{ id: "finish", title: "Finish", objectives }],
    completion: { mode: "all", stageIds: ["finish"] },
    rewards,
    consequences: { failure: [], abandon: [] },
  });
  const signal = (id, value) => ({
    id,
    description: id,
    condition: { kind: "signal", signalId: `flag:relay:${value}` },
  });
  game.questCatalog = {
    version: 1,
    revision: 1,
    quests: [
      quest("observer", [signal("on", true), signal("off", false)]),
      quest("collector", [
        {
          id: "prize",
          description: "Receive the prize",
          condition: {
            kind: "item_quantity",
            itemId: "prize",
            operator: "gte",
            quantity: 1,
          },
        },
      ]),
      quest(
        "rewarder",
        [signal("on", true)],
        [{ type: "item", itemId: "prize", operation: "add", quantity: 1 }],
      ),
    ],
  };
  startSession(db, game, sessionId);
  for (const questId of ["observer", "collector", "rewarder"]) {
    const accepted = await run(db, {
      sessionId,
      requestId: `cascade-accept-${questId}`,
      work: { kind: "quest_command", command: { type: "accept", questId } },
    });
    assert.equal(
      accepted.run.status,
      "committed",
      JSON.stringify(accepted.run.error),
    );
  }
  const result = await run(db, {
    sessionId,
    requestId: "cascade-use-switch",
    work: { kind: "item_use", itemId: "switch" },
  });
  assert.equal(
    result.run.status,
    "committed",
    JSON.stringify(result.run.error),
  );
  const save = db.exportSave(sessionId);
  assert.equal(save.session.state.world.flags.relay, false);
  assert.ok(
    save.quest.snapshot.progress.every(({ status }) => status === "completed"),
  );
  assert.deepEqual(
    save.quest.records.events
      .map(({ eventRecord }) => eventRecord)
      .filter(({ type }) => type === "signal_committed")
      .map(({ signalId }) => signalId),
    ["flag:relay:true", "flag:relay:false"],
  );
  const reward = save.messages.find(({ content }) =>
    content.includes("Secret prize"),
  );
  assert.ok(reward);
  assert.deepEqual(reward.knownBy, ["player"]);
  const action = save.messages.find(({ content }) =>
    content.includes("Switch digunakan"),
  );
  assert.ok(action.knownBy.includes("aiko"));
  assert.ok(!action.content.includes("Secret prize"));
  const imported = db.importSave(save);
  assert.ok(
    db
      .getQuestSessionState(imported.sessionId)
      .progress.every(({ status }) => status === "completed"),
  );
});

test("quest command rewards reevaluate other active quests without a signal", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-command-reward-cascade";
  const game = definition("runtime-command-reward-cascade-game");
  game.items = [
    {
      id: "proof",
      name: "Proof",
      stackable: false,
      consumable: false,
      effects: [],
      tags: [],
    },
  ];
  const quest = (id, condition, rewards = []) => ({
    version: 1,
    revision: 1,
    id,
    title: id,
    provenance: { kind: "authored", sourceId: game.id },
    prerequisites: [],
    excludesQuestIds: [],
    stages: [
      {
        id: "finish",
        title: "Finish",
        objectives: [{ id: "objective", description: id, condition }],
      },
    ],
    completion: { mode: "all", stageIds: ["finish"] },
    rewards,
    consequences: { failure: [], abandon: [] },
  });
  game.questCatalog = {
    version: 1,
    revision: 1,
    quests: [
      quest("collector", {
        kind: "item_quantity",
        itemId: "proof",
        operator: "gte",
        quantity: 1,
      }),
      quest("giver", { kind: "location", locationId: "loc:prontera" }, [
        { type: "item", itemId: "proof", operation: "add", quantity: 1 },
      ]),
    ],
  };
  startSession(db, game, sessionId);
  for (const questId of ["collector", "giver"]) {
    const result = await run(db, {
      sessionId,
      requestId: `command-accept-${questId}`,
      work: { kind: "quest_command", command: { type: "accept", questId } },
    });
    assert.equal(
      result.run.status,
      "committed",
      JSON.stringify(result.run.error),
    );
  }
  const save = db.exportSave(sessionId);
  assert.ok(
    save.quest.snapshot.progress.every(({ status }) => status === "completed"),
  );
  assert.equal(save.quest.snapshot.turnCount, 0);
  assert.equal(
    save.quest.records.events.filter(
      ({ eventRecord }) => eventRecord.type === "signal_committed",
    ).length,
    0,
  );
  const imported = db.importSave(save);
  assert.ok(
    db
      .getQuestSessionState(imported.sessionId)
      .progress.every(({ status }) => status === "completed"),
  );
});

test("runtime commits dialogue and flag signals as one replayable turn batch", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-quest-event-batch";
  const game = definition("runtime-quest-event-game");
  game.worldMap.flags = { "z-relay": false, "a-relay": false };
  game.questCatalog = {
    version: 1,
    revision: 1,
    quests: [
      {
        version: 1,
        revision: 1,
        id: "keeper-relays",
        title: "Open the relays",
        provenance: { kind: "authored", sourceId: game.id },
        prerequisites: [],
        excludesQuestIds: [],
        stages: [
          {
            id: "meet",
            title: "Meet Aiko",
            objectives: [
              {
                id: "speak",
                description: "Speak with Aiko.",
                condition: { kind: "dialogue_with_npc", npcId: "aiko" },
              },
            ],
          },
          {
            id: "relays",
            title: "Open both relays",
            requires: { mode: "all", stageIds: ["meet"] },
            objectives: [
              {
                id: "first",
                description: "Activate the first relay.",
                condition: {
                  kind: "signal",
                  signalId: "flag:a-relay:true",
                },
              },
              {
                id: "second",
                description: "Activate the second relay.",
                condition: {
                  kind: "signal",
                  signalId: "flag:z-relay:true",
                },
              },
            ],
          },
        ],
        completion: { mode: "all", stageIds: ["meet", "relays"] },
        rewards: [
          { type: "resource", targetId: "coin", operation: "add", value: 2 },
        ],
        consequences: { failure: [], abandon: [] },
      },
    ],
  };
  startSession(db, game, sessionId);
  assert.ok(
    db.getSession(sessionId).state.world.activeCharacters.includes("aiko"),
  );

  const accepted = await run(db, {
    sessionId,
    requestId: "runtime-quest-event-accept",
    work: {
      kind: "quest_command",
      command: { type: "accept", questId: "keeper-relays" },
    },
  });
  assert.equal(accepted.run.status, "committed");

  const candidate = {
    title: "Find the sealed route",
    description: null,
    grounds: ["I ask Aiko to open the relays."],
    stages: [
      {
        title: "Reach Morroc",
        objectives: [
          {
            description: "Travel to Morroc.",
            condition: { kind: "location", locationName: "Morroc" },
          },
        ],
      },
    ],
  };
  const firstInput = "I ask Aiko to open the relays.";
  const invalidCandidate = structuredClone(candidate);
  invalidCandidate.grounds = ["I ask Aiko about the Moon Archive."];
  invalidCandidate.stages[0].objectives[0].condition.locationName =
    "Moon Archive";
  stubProvider(t, [
    {
      narrative: "Aiko describes both relays and offers a sealed-route lead.",
      effects: [
        { type: "SET_FLAG", target: "z-relay", value: true },
        { type: "SET_FLAG", target: "a-relay", value: true },
      ],
      questProposal: candidate,
    },
    {
      narrative: "Aiko speaks from the harbor while Ren studies the map.",
      effects: [{ type: "SET_FLAG", target: "z-relay", value: true }],
      questProposal: null,
    },
    {
      narrative: "Ren asks Aiko to close the route.",
      effects: [{ type: "SET_FLAG", target: "z-relay", value: false }],
      questProposal: null,
    },
    {
      narrative: "Aiko claims the Moon Archive route is available.",
      effects: [{ type: "SET_FLAG", target: "z-relay", value: true }],
      questProposal: invalidCandidate,
    },
  ]);

  const beforeFirstTurn = db.getSession(sessionId);
  const first = await run(db, {
    sessionId,
    requestId: "runtime-quest-event-first-turn",
    work: { kind: "turn", input: firstInput },
  });
  assert.equal(first.run.status, "committed", JSON.stringify(first.run.error));
  assert.equal(db.getSession(sessionId).state.resources.coin, 32);
  const firstSave = db.exportSave(sessionId);
  const rewardMessage = firstSave.messages.find(
    ({ role, content }) => role === "SYSTEM_EVENT" && content.includes("Coin"),
  );
  assert.ok(rewardMessage);
  assert.deepEqual(rewardMessage.knownBy, ["player"]);
  const firstEvents = firstSave.quest.records.events.map(
    ({ eventRecord }) => eventRecord,
  );
  assert.deepEqual(
    firstEvents.map(({ type }) => type),
    [
      "command",
      "state_committed",
      "dialogue_committed",
      "signal_committed",
      "signal_committed",
      "state_committed",
      "proposal",
    ],
  );
  assert.deepEqual(
    firstEvents.map(({ sequence, turnCount }) => [sequence, turnCount]),
    [
      [1, 0],
      [2, 1],
      [3, 1],
      [4, 1],
      [5, 1],
      [6, 1],
      [7, 1],
    ],
  );
  assert.equal(firstEvents[2].npcId, "aiko");
  assert.equal(firstEvents[2].source, "canonical-dialogue");
  assert.deepEqual(
    firstEvents
      .filter(({ type }) => type === "signal_committed")
      .map(({ source, signalId }) => [source, signalId]),
    [
      ["trusted-signal", "flag:z-relay:true"],
      ["trusted-signal", "flag:a-relay:true"],
    ],
  );
  assert.equal(firstSave.quest.replayCoverage, "complete");
  const turnEvidence = firstSave.quest.replayEvidence.find(
    ({ runId, version, actionState }) =>
      runId === first.run.requestId &&
      version === 2 &&
      actionState.resources.coin === 30,
  );
  assert.ok(turnEvidence);
  assert.equal(turnEvidence.firstSequence, 2);
  assert.deepEqual(turnEvidence.actionState.world.flags, {
    "a-relay": true,
    "z-relay": true,
  });
  assert.ok(turnEvidence.actionMessageId);
  assert.ok(turnEvidence.runMessageIds.includes(turnEvidence.actionMessageId));
  const actionMessage = firstSave.messages.find(
    ({ id }) => id === turnEvidence.actionMessageId,
  );
  assert.equal(actionMessage?.role, "PLAYER");
  assert.equal(actionMessage?.visibility, "private");
  const rewards = firstSave.quest.records.outboxRecords.filter(
    ({ questId, kind }) => questId === "keeper-relays" && kind === "reward",
  );
  assert.equal(rewards.length, 1);
  assert.equal(rewards[0].sequence, 5);
  assert.equal(rewards[0].eventId, firstEvents[4].eventId);

  assert.equal(
    firstSave.quest.snapshot.progress.find(
      ({ questId }) => questId === "keeper-relays",
    ).status,
    "completed",
  );
  const committedSession = db.getSession(sessionId);
  const replay = turnApi.startSessionRun(db, {
    sessionId,
    requestId: "runtime-quest-event-first-turn",
    expectedRevision: beforeFirstTurn.revision,
    work: { kind: "turn", input: firstInput },
    providerKey,
  });
  assert.equal(replay.status, "committed");
  assert.deepEqual(db.getSession(sessionId), committedSession);
  assert.deepEqual(
    db.exportSave(sessionId).quest.records.events,
    firstSave.quest.records.events,
  );

  const unaddressed = await run(db, {
    sessionId,
    requestId: "runtime-quest-event-no-op",
    work: { kind: "turn", input: "I study the harbor map." },
  });
  assert.equal(unaddressed.run.status, "committed");
  const afterNoOp = db
    .exportSave(sessionId)
    .quest.records.events.map(({ eventRecord }) => eventRecord);
  assert.deepEqual(
    afterNoOp
      .slice(firstEvents.length)
      .map(({ type, sequence, turnCount }) => [type, sequence, turnCount]),
    [["state_committed", 8, 2]],
  );

  const falseTransition = await run(db, {
    sessionId,
    requestId: "runtime-quest-event-false-transition",
    work: { kind: "turn", input: "I ask Aiko to close the route." },
  });
  assert.equal(falseTransition.run.status, "committed");
  assert.equal(db.getSession(sessionId).state.world.flags["z-relay"], false);
  const afterFalseTransition = db
    .exportSave(sessionId)
    .quest.records.events.map(({ eventRecord }) => eventRecord);
  assert.deepEqual(
    afterFalseTransition
      .slice(afterNoOp.length)
      .map(({ type, sequence, turnCount, signalId }) => [
        type,
        sequence,
        turnCount,
        ...(signalId === undefined ? [] : [signalId]),
      ]),
    [
      ["state_committed", 9, 3],
      ["dialogue_committed", 10, 3],
      ["signal_committed", 11, 3, "flag:z-relay:false"],
    ],
  );

  const beforeInvalid = db.getSession(sessionId);
  const beforeInvalidHistory = db.getHistory(sessionId);
  const beforeInvalidSave = db.exportSave(sessionId);
  const invalid = await run(db, {
    sessionId,
    requestId: "runtime-quest-event-invalid-proposal",
    work: { kind: "turn", input: "I ask Aiko about the Moon Archive." },
  });
  assert.equal(invalid.run.status, "failed");
  assert.equal(invalid.run.error.code, "INVALID_PROPOSAL");
  assert.deepEqual(db.getSession(sessionId), beforeInvalid);
  assert.deepEqual(db.getHistory(sessionId), beforeInvalidHistory);
  assert.deepEqual(
    db.getQuestSessionState(sessionId),
    beforeInvalidSave.quest.snapshot,
  );
  assert.deepEqual(db.exportSave(sessionId).quest, beforeInvalidSave.quest);

  const imported = db.importSave(beforeInvalidSave);
  const canonicalizeEvents = (save) => {
    const messagesById = new Map(
      save.messages.map(({ id, sequence, role }) => [id, { sequence, role }]),
    );
    return save.quest.records.events.map((event) => {
      const { playerMessageId } = event.eventRecord;
      if (playerMessageId === undefined) return event;
      const playerMessage = messagesById.get(playerMessageId);
      assert.ok(playerMessage);
      assert.equal(playerMessage.role, "PLAYER");
      return {
        ...event,
        eventRecord: {
          ...event.eventRecord,
          playerMessageId: playerMessage.sequence,
        },
      };
    });
  };
  assert.deepEqual(
    canonicalizeEvents(db.exportSave(imported.sessionId)),
    canonicalizeEvents(beforeInvalidSave),
  );
  assert.equal(
    db.exportSave(imported.sessionId).quest.replayCoverage,
    "complete",
  );
});

test("NPC lifecycle transitions persist as validated ordered quest events", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "fworld-npc-lifecycle-"));
  const databasePath = join(directory, "runtime.sqlite");
  let db = new databaseApi.GameDatabase(databasePath);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const sessionId = "npc-lifecycle-runtime";
  startSession(db, definition("npc-lifecycle-game"), sessionId);
  const responses = [
    {
      narrative: "Aiko falls.",
      effects: [
        {
          type: "NPC_LIFECYCLE_CHANGE",
          npcId: "aiko",
          transition: "ALIVE_TO_DEAD",
        },
      ],
    },
    {
      narrative: "Aiko falls again.",
      effects: [
        {
          type: "NPC_LIFECYCLE_CHANGE",
          npcId: "aiko",
          transition: "ALIVE_TO_DEAD",
        },
      ],
    },
  ];
  stubProvider(t, responses);
  const died = await run(db, {
    sessionId,
    requestId: "npc-death",
    work: { kind: "turn", input: "The battle ends." },
  });
  assert.equal(died.run.status, "committed", JSON.stringify(died.run.error));
  assert.equal(db.getSession(sessionId).state.world.npcLifecycle.aiko, "dead");
  assert.equal(
    db.getSession(sessionId).state.world.activeCharacters.includes("aiko"),
    false,
  );
  const deathSave = db.exportSave(sessionId);
  const deathEvents = deathSave.quest.records.events.map(
    ({ eventRecord }) => eventRecord,
  );
  const deathRoot = deathEvents.find(({ type }) => type === "state_committed");
  const deathTransition = deathEvents.find(
    ({ type }) => type === "npc_lifecycle_changed",
  );
  assert.ok(deathRoot);
  assert.ok(deathTransition);
  assert.ok(
    deathEvents.indexOf(deathRoot) < deathEvents.indexOf(deathTransition),
  );
  assert.equal(deathRoot.npcLifecycleCoverage, "complete");
  assert.equal(deathTransition.parentEventId, deathRoot.eventId);
  assert.equal(deathTransition.effectIndex, 0);
  assert.equal(deathTransition.npcId, "aiko");
  assert.equal(deathTransition.from, "alive");
  assert.equal(deathTransition.to, "dead");
  assert.equal(
    db.getHistory(sessionId).find(({ id }) => id === deathRoot.playerMessageId)
      ?.role,
    "PLAYER",
  );
  assert.equal(deathSave.quest.npcLifecycleCoverage, "complete");

  const beforeInvalid = db.getSession(sessionId);
  const beforeInvalidHistory = db.getHistory(sessionId);
  const beforeInvalidSave = db.exportSave(sessionId);
  const invalid = await run(db, {
    sessionId,
    requestId: "npc-invalid-repeat-death",
    work: { kind: "turn", input: "Aiko falls again." },
  });
  assert.equal(invalid.run.status, "failed");
  assert.deepEqual(db.getSession(sessionId), beforeInvalid);
  assert.deepEqual(db.getHistory(sessionId), beforeInvalidHistory);
  assert.deepEqual(db.exportSave(sessionId).quest, beforeInvalidSave.quest);
  responses[2] = {
    narrative: "Aiko returns to life.",
    effects: [
      {
        type: "NPC_LIFECYCLE_CHANGE",
        npcId: "aiko",
        transition: "DEAD_TO_ALIVE",
      },
    ],
  };

  db.close();
  db = new databaseApi.GameDatabase(databasePath);
  assert.equal(db.getSession(sessionId).state.world.npcLifecycle.aiko, "dead");
  const revived = await run(db, {
    sessionId,
    requestId: "npc-return",
    work: { kind: "turn", input: "I use the resurrection ritual." },
  });
  assert.equal(
    revived.run.status,
    "committed",
    JSON.stringify(revived.run.error),
  );
  assert.equal(db.getSession(sessionId).state.world.npcLifecycle.aiko, "alive");
  assert.equal(
    db.getSession(sessionId).state.world.activeCharacters.includes("aiko"),
    false,
  );

  const saved = db.exportSave(sessionId);
  const events = saved.quest.records.events.map(
    ({ eventRecord }) => eventRecord,
  );
  const transitions = events.filter(
    ({ type }) => type === "npc_lifecycle_changed",
  );
  assert.deepEqual(
    transitions.map(({ from, to }) => [from, to]),
    [
      ["alive", "dead"],
      ["dead", "alive"],
    ],
  );
  assert.equal(saved.quest.replayCoverage, "complete");
  assert.equal(saved.quest.npcLifecycleCoverage, "complete");
  const imported = db.importSave(saved);
  const restored = db.exportSave(imported.sessionId);
  assert.equal(restored.quest.replayCoverage, "complete");
  assert.equal(restored.quest.npcLifecycleCoverage, "complete");
  assert.deepEqual(
    restored.quest.records.events
      .map(({ eventRecord }) => eventRecord)
      .filter(({ type }) => type === "npc_lifecycle_changed")
      .map(({ from, to }) => [from, to]),
    [
      ["alive", "dead"],
      ["dead", "alive"],
    ],
  );
  for (const event of restored.quest.records.events) {
    if (event.eventRecord.type !== "state_committed") continue;
    assert.equal(
      restored.messages.find(
        ({ id }) => id === event.eventRecord.playerMessageId,
      )?.role,
      "PLAYER",
    );
  }
});

test("provider error diagnostics never persist the active credential", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-provider-secret";
  startSession(db, definition("runtime-provider-secret-game"), sessionId);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ error: { message: `Rejected ${providerKey}` } }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      },
    );
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const result = await run(db, {
    sessionId,
    requestId: "runtime-provider-secret",
    work: { kind: "turn", input: "I wait." },
  });
  assert.equal(result.run.status, "failed");
  assert.equal(JSON.stringify(result.run.error).includes(providerKey), false);
  assert.match(JSON.stringify(result.run.error), /\[redacted\]/);
  assert.equal(db.getSession(sessionId).revision, 1);
});

test("credential redaction applies to classified provider errors", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-classified-secret";
  startSession(db, definition("runtime-classified-secret-game"), sessionId);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        error: { message: `profil ai rejected ${providerKey}` },
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const result = await run(db, {
    sessionId,
    requestId: "runtime-classified-secret",
    work: { kind: "turn", input: "I wait." },
  });
  assert.equal(result.run.status, "failed");
  assert.equal(result.run.error.code, "AI_PROFILE_REQUIRED");
  assert.equal(JSON.stringify(result.run.error).includes(providerKey), false);
  assert.match(result.run.error.message, /\[redacted\]/);
});

test("failed narrator responses retain late effects and redact credentials", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-invalid-diagnostics";
  startSession(db, definition("runtime-invalid-diagnostics-game"), sessionId);
  const fakeKey = "sk-or-v1-abcdefghijklmnopqrstuvwx";
  const response = {
    narrative: `${"A".repeat(2200)} ${providerKey} ${fakeKey}`,
    effects: [{ type: "RESOURCE_CHANGE", operation: "ADD", value: 3 }],
    choices: [],
  };
  stubProvider(t, [response, response, response, response]);
  const result = await run(db, {
    sessionId,
    requestId: "runtime-invalid-diagnostics",
    work: { kind: "turn", input: "I check my supplies." },
  });
  assert.equal(result.run.status, "failed");
  assert.equal(result.run.error.code, "AI_RESPONSE_INVALID");
  const sample = result.run.error.textSample;
  assert.ok(sample.includes('"RESOURCE_CHANGE"'));
  assert.ok(sample.includes('"effects"'));
  assert.ok(sample.includes("[redacted]"));
  assert.equal(sample.includes(providerKey), false);
  assert.equal(sample.includes(fakeKey), false);
  assert.equal(result.run.error.textSampleTruncated, undefined);
  assert.equal(db.getSession(sessionId).revision, 1);
});

test("failed narrator response storage marks its size limit", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-long-diagnostics";
  startSession(db, definition("runtime-long-diagnostics-game"), sessionId);
  const response = {
    narrative: "A".repeat(70_000),
    effects: [{ type: "RESOURCE_CHANGE", operation: "ADD", value: 3 }],
    choices: [],
  };
  stubProvider(t, [response, response, response, response]);
  const result = await run(db, {
    sessionId,
    requestId: "runtime-long-diagnostics",
    work: { kind: "turn", input: "I wait." },
  });
  assert.equal(result.run.status, "failed");
  assert.equal(result.run.error.textSample.length, 65_536);
  assert.equal(result.run.error.textSampleTruncated, true);
});

test("narrator deadline during repair fails without committing a late response", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-timeout-session";
  const requestId = "runtime-timeout-turn";
  startSession(db, definition("runtime-timeout-game"), sessionId);
  const before = db.getSession(sessionId);
  const history = db.getHistory(sessionId);
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  let expire;
  let release;
  let providerSignal;
  let calls = 0;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay === 60_000) expire = () => callback(...args);
    return originalSetTimeout(callback, delay, ...args);
  };
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    if (calls === 1) {
      return openRouterResponse(
        {
          narrative: "Invalid effect.",
          effects: [{ type: "RESOURCE_CHANGE", operation: "ADD", value: 3 }],
          choices: [],
        },
        "timeout-invalid",
      );
    }
    assert.equal(calls, 2);
    providerSignal = init.signal;
    return new Promise((resolve) => {
      release = () =>
        resolve(
          openRouterResponse(
            { narrative: "Too late.", effects: [], choices: [] },
            "timeout-late",
          ),
        );
      assert.ok(expire);
      expire();
    });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  });
  const result = await run(db, {
    sessionId,
    requestId,
    work: { kind: "turn", input: "I wait." },
  });
  assert.equal(result.run.status, "failed");
  assert.equal(result.run.error.code, "AI_TIMEOUT");
  assert.match(result.run.error.message, /60 detik.*Coba lagi/);
  assert.equal(providerSignal.aborted, true);
  assert.equal(calls, 2);
  assert.deepEqual(db.getSession(sessionId), before);
  assert.deepEqual(db.getHistory(sessionId), history);
  const outcome = db
    .getContextTelemetry(sessionId, requestId)
    .trace.events.find((event) => event.kind === "outcome");
  assert.equal(outcome.classification, "timeout");
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(db.getSession(sessionId), before);
  assert.deepEqual(db.getHistory(sessionId), history);
  assert.equal(db.getRun(sessionId, requestId).status, "failed");
});

test("turn records structured fallback warning, ledger categories, quest proposal trace, and run outcome", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-usage-ledger-session";
  const requestId = "runtime-usage-ledger-turn";
  startSession(db, definition("runtime-usage-ledger-game"), sessionId);

  const candidate = {
    title: "Deliver the harbor letter",
    description: null,
    grounds: ["I ask Aiko about the road."],
    stages: [
      {
        title: "Visit Morroc",
        objectives: [
          {
            description: "Reach Morroc gate.",
            condition: { kind: "location", locationName: "Morroc" },
          },
        ],
      },
    ],
  };

  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings = [];
  let calls = 0;
  console.warn = (...args) => warnings.push(args.map(String).join(" "));
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(
        JSON.stringify({
          error: { message: "response_format json_schema unsupported" },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    if (calls === 2) {
      return openRouterResponse(
        {
          narrative: "Invalid first draft.",
          effects: [{ type: "RESOURCE_CHANGE", operation: "ADD", value: 3 }],
          choices: [],
        },
        "ledger-invalid-draft",
      );
    }
    if (calls === 3) {
      return openRouterResponse(
        {
          narrative: "Aiko hands over a sealed letter.",
          effects: [
            {
              type: "RESOURCE_CHANGE",
              target: "coin",
              operation: "ADD",
              value: 5,
            },
          ],
          choices: [],
          questProposal: "requested",
        },
        "ledger-accepted-draft",
      );
    }
    return openRouterResponse({ questProposal: candidate }, "ledger-proposal");
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  });

  const result = await run(db, {
    sessionId,
    requestId,
    work: { kind: "turn", input: "I ask Aiko about the road." },
  });
  assert.equal(
    result.run.status,
    "committed",
    JSON.stringify(result.run.error),
  );
  assert.equal(calls, 4);
  assert.ok(
    warnings.some((entry) =>
      entry.includes("[fworld] structured output fallback"),
    ),
  );
  assert.equal(
    warnings.some((entry) => entry.includes(providerKey)),
    false,
  );

  const summary = db.getUsageSummary(sessionId, requestId);
  assert.equal(summary.requests, 4);
  assert.equal(summary.repairs, 1);
  assert.deepEqual(summary.outputModes, {
    structured: 2,
    legacy_fallback: 2,
  });
  assert.deepEqual(summary.schemaErrorCategories, {
    provider_incompatible: 1,
    response_schema_invalid: 1,
  });
  assert.equal(summary.runOutcome, "accepted");

  const trace = db.getContextTelemetry(sessionId, requestId).trace;
  assert.equal(
    trace.events.filter((event) => event.kind === "outcome").length,
    1,
  );
  assert.ok(
    trace.events.some(
      (event) =>
        event.kind === "model" &&
        event.attempt === 4 &&
        event.outputMode === "structured",
    ),
  );
});

test("cumulative token budget failure leaves SQLite state unchanged and records AI_TOKEN_BUDGET_EXCEEDED", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-budget-session";
  const requestId = "runtime-budget-turn";
  startSession(db, definition("runtime-budget-game"), sessionId);
  const before = db.getSession(sessionId);
  const history = db.getHistory(sessionId);

  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(
      JSON.stringify({
        id: "budget-overrun",
        object: "chat.completion",
        created: 1,
        model: "openai/gpt-4o-mini",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: narratorWireText(
                JSON.stringify({
                  narrative: "Huge response draft.",
                  effects: [
                    { type: "RESOURCE_CHANGE", operation: "ADD", value: 1 },
                  ],
                  choices: [],
                }),
              ),
            },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 100_000,
          completion_tokens: 70_000,
          total_tokens: 170_000,
        },
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const result = await run(db, {
    sessionId,
    requestId,
    work: { kind: "turn", input: "I wait." },
  });
  assert.equal(calls, 1);
  assert.equal(result.run.status, "failed");
  assert.equal(result.run.error.code, "AI_TOKEN_BUDGET_EXCEEDED");
  assert.deepEqual(db.getSession(sessionId), before);
  assert.deepEqual(db.getHistory(sessionId), history);
  assert.equal(db.getUsageSummary(sessionId, requestId).runOutcome, "failed");
  const outcome = db
    .getContextTelemetry(sessionId, requestId)
    .trace.events.find((event) => event.kind === "outcome");
  assert.equal(outcome.classification, "token_budget_exceeded");
});

test("a quest flag stored past the first 64 world flags reaches the narrator prompt", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-required-flag";
  const game = definition("runtime-required-flag-game");
  game.worldMap.flags = {
    ...Object.fromEntries(
      Array.from({ length: 70 }, (_, index) => [`filler_${index}`, false]),
    ),
    vault_open: false,
  };
  game.questCatalog = {
    version: 1,
    revision: 1,
    quests: [
      {
        version: 1,
        revision: 1,
        id: "open-vault",
        title: "Open the vault",
        provenance: { kind: "authored", sourceId: game.id },
        prerequisites: [],
        excludesQuestIds: [],
        stages: [
          {
            id: "finish",
            title: "Finish",
            objectives: [
              {
                id: "open",
                description: "Open the vault",
                condition: { kind: "flag", flagId: "vault_open", equals: true },
              },
            ],
          },
        ],
        completion: { mode: "all", stageIds: ["finish"] },
        rewards: [],
        consequences: { failure: [], abandon: [] },
      },
    ],
  };
  startSession(db, game, sessionId);
  const accepted = await run(db, {
    sessionId,
    requestId: "accept-open-vault",
    work: {
      kind: "quest_command",
      command: { type: "accept", questId: "open-vault" },
    },
  });
  assert.equal(accepted.run.status, "committed");
  const prompts = [];
  stubProvider(
    t,
    [{ narrative: "The vault stays shut.", effects: [], questProposal: null }],
    (prompt) => prompts.push(prompt),
  );
  const result = await run(db, {
    sessionId,
    requestId: "look-at-vault",
    work: { kind: "turn", input: "I study the vault door." },
  });
  assert.equal(
    result.run.status,
    "committed",
    JSON.stringify(result.run.error),
  );
  assert.equal(prompts.length, 1);
  const flags = prompts[0].context.state.world.flags;
  assert.equal(flags.vault_open, false);
  assert.equal(Object.keys(flags).length, 64);
  assert.equal("filler_69" in flags, false);
});

test("a server context policy bounds the narrator prompt of a real turn", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-context-policy";
  const game = definition("runtime-context-policy-game");
  game.worldMap.flags = Object.fromEntries(
    Array.from({ length: 20 }, (_, index) => [`flag_${index}`, false]),
  );
  startSession(db, game, sessionId);
  const prompts = [];
  stubProvider(
    t,
    [{ narrative: "Nothing changes.", effects: [], questProposal: null }],
    (prompt) => prompts.push(prompt),
  );
  const contextModule = await vite.ssrLoadModule("/server/agent/context.ts");
  const result = await run(db, {
    sessionId,
    requestId: "bounded-turn",
    work: { kind: "turn", input: "I wait." },
    contextPolicy: contextModule.parseContextPolicy({ maxWorldFlags: 3 }),
  });
  assert.equal(
    result.run.status,
    "committed",
    JSON.stringify(result.run.error),
  );
  assert.equal(Object.keys(prompts[0].context.state.world.flags).length, 3);
});

test("usage accounting reconciles every provider request of a turn, including failures and repairs", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-usage-reconcile";
  const game = definition("runtime-usage-reconcile-game");
  game.worldMap.locations[0].npcIds = [];
  startSession(db, game, sessionId);
  stubProvider(t, [
    { rawResponse: { narrative: 42, effects: "none" } },
    {
      narrative: "Ren notices the route marker beyond the gate.",
      effects: [],
      questProposal: routeMarkerProposal(["I promised the mayor a dragon."]),
    },
    {
      rawResponse: {
        questProposal: routeMarkerProposal(["I inspect the route marker."]),
      },
    },
  ]);
  const stubbedFetch = globalThis.fetch;
  let providerRequests = 0;
  globalThis.fetch = (...args) => {
    providerRequests += 1;
    return stubbedFetch(...args);
  };
  const requestId = "runtime-usage-reconcile-run";
  const committed = await run(db, {
    sessionId,
    requestId,
    work: { kind: "turn", input: "I inspect the route marker." },
  });
  globalThis.fetch = stubbedFetch;
  assert.equal(
    committed.run.status,
    "committed",
    JSON.stringify(committed.run.error),
  );
  assert.equal(providerRequests, 4);
  const usage = db.getUsageSummary(sessionId, requestId);
  assert.equal(usage.requests, providerRequests);
  assert.equal(usage.repairs, 2);
  assert.equal(usage.unknownUsageRequests, 0);
  assert.equal(usage.inputTokens, 8 * providerRequests);
  assert.equal(usage.outputTokens, 5 * providerRequests);
  assert.equal(usage.totalTokens, 13 * providerRequests);
  const kinds = Object.values(usage.byKind);
  assert.equal(
    kinds.reduce((sum, kind) => sum + kind.requests, 0),
    usage.requests,
  );
  assert.equal(
    kinds.reduce((sum, kind) => sum + kind.totalTokens, 0),
    usage.totalTokens,
  );
  assert.deepEqual(db.getUsageSummary(sessionId).requests, usage.requests);
});

test("the quest journal and recap project committed quest state without hidden data", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-journal";
  const game = definition("runtime-journal-game");
  game.worldMap.flags = { relay: false, gate: false, beacon: false };
  const flagObjective = (id, flagId) => ({
    id,
    description: `Turn on the ${flagId}`,
    condition: { kind: "flag", flagId, equals: true },
  });
  const quest = (id, overrides) => ({
    version: 1,
    revision: 1,
    id,
    title: `Quest ${id}`,
    provenance: { kind: "authored", sourceId: game.id },
    prerequisites: [],
    excludesQuestIds: [],
    rewards: [],
    consequences: { failure: [], abandon: [] },
    ...overrides,
  });
  game.questCatalog = {
    version: 1,
    revision: 1,
    quests: [
      quest("deliver", {
        stages: [
          {
            id: "main",
            title: "Main road",
            objectives: [flagObjective("relay", "relay")],
          },
        ],
        completion: { mode: "all", stageIds: ["main"] },
        rewards: [
          { type: "resource", targetId: "coin", operation: "add", value: 10 },
          {
            type: "relationship",
            npcId: "bima",
            relationshipId: "trust",
            operation: "add",
            value: 2,
          },
          { type: "flag", flagId: "beacon", value: true },
        ],
        consequences: {
          failure: [
            {
              type: "resource",
              targetId: "coin",
              operation: "subtract",
              value: 5,
            },
          ],
          abandon: [
            {
              type: "relationship",
              npcId: "aiko",
              relationshipId: "trust",
              operation: "subtract",
              value: 1,
            },
          ],
        },
      }),
      quest("watch", {
        stages: [
          {
            id: "finish",
            title: "Watch",
            objectives: [flagObjective("gate", "gate")],
          },
        ],
        completion: { mode: "all", stageIds: ["finish"] },
      }),
      quest("scout", {
        stages: [
          {
            id: "finish",
            title: "Scout",
            objectives: [flagObjective("beacon-check", "gate")],
          },
          {
            id: "bonus",
            title: "Side path",
            objectives: [flagObjective("side", "beacon")],
          },
        ],
        completion: { mode: "all", stageIds: ["finish"] },
      }),
    ],
  };
  startSession(db, game, sessionId);
  const command = async (requestId, questCommand) => {
    const result = await run(db, {
      sessionId,
      requestId,
      work: { kind: "quest_command", command: questCommand },
    });
    assert.equal(
      result.run.status,
      "committed",
      JSON.stringify(result.run.error),
    );
  };
  for (const questId of ["deliver", "watch", "scout"]) {
    await command(`accept-${questId}`, { type: "accept", questId });
  }
  stubProvider(t, [
    {
      narrative: "The relay hums to life.",
      effects: [{ type: "SET_FLAG", target: "relay", value: true }],
      questProposal: null,
    },
  ]);
  const turn = await run(db, {
    sessionId,
    requestId: "relay-on",
    work: { kind: "turn", input: "I switch on the relay." },
  });
  assert.equal(turn.run.status, "committed", JSON.stringify(turn.run.error));
  await command("abandon-watch", { type: "abandon", questId: "watch" });

  const journalApi = await vite.ssrLoadModule("/server/quest-journal.ts");
  const session = db.getSession(sessionId);
  const questState = db.getQuestSessionState(sessionId);
  const journal = journalApi.buildQuestJournal({
    session,
    questState,
    activeCharacters: ["aiko"],
  });
  const byId = Object.fromEntries(journal.map((entry) => [entry.id, entry]));
  assert.equal(byId.deliver.status, "completed");
  assert.equal(byId.watch.status, "abandoned");
  assert.equal(byId.scout.status, "active");
  assert.deepEqual(
    byId.scout.stages.map(({ title, optional }) => ({ title, optional })),
    [
      { title: "Scout", optional: false },
      { title: "Side path", optional: true },
    ],
  );
  assert.deepEqual(byId.deliver.rewards, [
    { kind: "resource", name: "Coin", operation: "add", amount: 10 },
    { kind: "relationship", name: "Trust", operation: "add", amount: 2 },
  ]);
  assert.deepEqual(byId.deliver.abandonConsequences, [
    {
      kind: "relationship",
      name: "Trust",
      npcName: "Aiko",
      operation: "subtract",
      amount: 1,
    },
  ]);
  assert.equal(JSON.stringify(journal).includes("Bima"), false);
  assert.equal(JSON.stringify(journal).includes('"beacon"'), false);

  const recap = journalApi.buildStoryRecap({
    questState,
    journal,
    playerMemory: db.wakeMemory(sessionId, { audienceId: "player" }),
  });
  assert.deepEqual(
    recap.decisions.map(({ kind, questId }) => `${kind}:${questId}`),
    [
      "accepted:deliver",
      "accepted:watch",
      "accepted:scout",
      "completed:deliver",
      "abandoned:watch",
    ],
  );
  assert.deepEqual(recap.unresolved, [
    {
      questId: "scout",
      questTitle: "Quest scout",
      objective: "Turn on the gate",
    },
  ]);
  // The deliver reward set the beacon flag, so the optional side objective
  // is complete and no longer an unresolved thread.
  assert.equal(byId.scout.stages[1].objectives[0].complete, true);
  assert.equal(JSON.stringify(recap).includes("private"), false);
});

// Narrative quest intents (issue 1, 7.7): the narrator reports that the
// player's own words take or drop a listed quest; the server checks the quote,
// the listed id and the quest status, then applies an ordinary quest command.

function questIdOf(db, sessionId, title) {
  return db
    .getQuestSessionState(sessionId)
    .definitions.find((quest) => quest.title === title)?.id;
}

function questStatus(db, sessionId, questId) {
  return db
    .getQuestSessionState(sessionId)
    .progress.find((entry) => entry.questId === questId)?.status;
}

function questCommandEvents(db, sessionId) {
  return db
    .exportSave(sessionId)
    .quest.records.events.map(({ eventRecord }) => eventRecord)
    .filter(({ type }) => type === "command");
}

function abandonableGame(id) {
  const game = definition(id);
  game.worldMap.locations[0].npcIds = [];
  game.questCatalog = {
    version: 1,
    revision: 1,
    quests: [
      {
        version: 1,
        revision: 1,
        id: "escort",
        title: "Escort the courier",
        provenance: { kind: "authored", sourceId: game.id },
        prerequisites: [],
        excludesQuestIds: [],
        stages: [
          {
            id: "road",
            title: "Road",
            objectives: [
              {
                id: "arrive",
                description: "Reach Morroc.",
                condition: { kind: "location", locationId: "loc:morroc" },
              },
            ],
          },
        ],
        completion: { mode: "all", stageIds: ["road"] },
        rewards: [],
        consequences: {
          failure: [],
          abandon: [
            {
              type: "resource",
              targetId: "coin",
              operation: "subtract",
              value: 4,
            },
          ],
        },
      },
    ],
  };
  return game;
}

test("a player accepts and abandons a generated quest through free actions", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-intent-generated";
  const game = definition("runtime-intent-generated-game");
  game.worldMap.locations[0].npcIds = [];
  startSession(db, game, sessionId);
  const prompts = [];
  stubProvider(
    t,
    [
      {
        narrative: "Ren notices the route marker beyond the gate.",
        effects: [],
        questProposal: routeMarkerProposal(["I inspect the route marker."]),
      },
      (prompt) => ({
        narrative: "Ren commits to finding the sealed route.",
        effects: [],
        questIntent: {
          type: "accept",
          questId: prompt.context.quests[0].id,
          quote: "I will find the sealed route",
        },
      }),
      (prompt) => ({
        narrative: "Ren lets the sealed route go.",
        effects: [],
        questIntent: {
          type: "abandon",
          questId: prompt.context.quests[0].id,
          quote: "I give up on the sealed route",
        },
      }),
    ],
    (prompt) => prompts.push(prompt),
  );
  const turns = [
    ["intent-propose", "I inspect the route marker."],
    ["intent-accept", "I will find the sealed route, whatever it takes."],
    ["intent-abandon", "I give up on the sealed route and head home."],
  ];
  for (const [requestId, input] of turns) {
    const result = await run(db, {
      sessionId,
      requestId,
      work: { kind: "turn", input },
    });
    assert.equal(
      result.run.status,
      "committed",
      JSON.stringify(result.run.error),
    );
  }
  const questId = questIdOf(db, sessionId, "Find the sealed route");
  assert.ok(questId);
  // The narrator only sees player-visible quests it can act on, by id and title.
  assert.deepEqual(prompts[1].context.quests, [
    { id: questId, title: "Find the sealed route", status: "available" },
  ]);
  assert.deepEqual(prompts[2].context.quests, [
    { id: questId, title: "Find the sealed route", status: "active" },
  ]);
  assert.equal(questStatus(db, sessionId, questId), "abandoned");
  assert.deepEqual(
    questCommandEvents(db, sessionId).map(({ command }) => command),
    [
      { type: "accept", questId, utterance: "I will find the sealed route" },
      { type: "abandon", questId, utterance: "I give up on the sealed route" },
    ],
  );
});

test("a narrative abandon applies the quest's abandon consequences once", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-intent-consequence";
  startSession(
    db,
    abandonableGame("runtime-intent-consequence-game"),
    sessionId,
  );
  stubProvider(t, [
    {
      narrative: "Ren agrees to escort the courier.",
      effects: [],
      questIntent: {
        type: "accept",
        questId: "escort",
        quote: "I will escort the courier",
      },
    },
    {
      narrative: "Ren leaves the courier at the gate.",
      effects: [],
      questIntent: {
        type: "abandon",
        questId: "escort",
        quote: "I am done escorting the courier",
      },
    },
  ]);
  await run(db, {
    sessionId,
    requestId: "consequence-accept",
    work: { kind: "turn", input: "I will escort the courier to Morroc." },
  });
  const before = db.getSession(sessionId);
  const abandonInput = {
    sessionId,
    requestId: "consequence-abandon",
    work: { kind: "turn", input: "I am done escorting the courier." },
  };
  const abandoned = await run(db, abandonInput);
  assert.equal(
    abandoned.run.status,
    "committed",
    JSON.stringify(abandoned.run.error),
  );
  assert.equal(questStatus(db, sessionId, "escort"), "abandoned");
  const after = db.getSession(sessionId);
  assert.equal(after.state.resources.coin, before.state.resources.coin - 4);

  // Replaying the same request changes nothing and calls no provider.
  turnApi.startSessionRun(db, {
    ...abandonInput,
    expectedRevision: before.revision,
    providerKey,
  });
  await waitForRun(db, sessionId, abandonInput.requestId);
  const replayed = db.getSession(sessionId);
  assert.equal(replayed.revision, after.revision);
  assert.equal(replayed.state.resources.coin, after.state.resources.coin);
  assert.equal(
    questCommandEvents(db, sessionId).filter(
      ({ command }) => command.type === "abandon",
    ).length,
    1,
  );
});

test("unsupported narrative quest intents are dropped and the turn still commits", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-intent-dropped";
  startSession(db, abandonableGame("runtime-intent-dropped-game"), sessionId);
  const cases = [
    // The quote is not in the player's action.
    [
      "I keep walking.",
      { type: "accept", questId: "escort", quote: "I will escort the courier" },
    ],
    // The quest id was never listed.
    [
      "I will escort the stranger.",
      {
        type: "accept",
        questId: "invented",
        quote: "I will escort the stranger",
      },
    ],
    // Abandoning a quest that is not active.
    [
      "I abandon the escort job.",
      { type: "abandon", questId: "escort", quote: "I abandon the escort job" },
    ],
  ];
  stubProvider(
    t,
    cases.map(([, questIntent]) => ({
      narrative: "Ren keeps to the road.",
      effects: [],
      questIntent,
    })),
  );
  const coin = db.getSession(sessionId).state.resources.coin;
  for (const [index, [input]] of cases.entries()) {
    const result = await run(db, {
      sessionId,
      requestId: `dropped-${index}`,
      work: { kind: "turn", input },
    });
    assert.equal(
      result.run.status,
      "committed",
      JSON.stringify(result.run.error),
    );
  }
  assert.equal(questStatus(db, sessionId, "escort"), "available");
  assert.deepEqual(questCommandEvents(db, sessionId), []);
  assert.equal(db.getSession(sessionId).state.resources.coin, coin);
});

test("an NPC-scoped narrator gets no player quest list and its intents are ignored", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-intent-npc-scope";
  const game = abandonableGame("runtime-intent-npc-scope-game");
  game.worldMap.locations[0].npcIds = ["aiko"];
  startSession(db, game, sessionId);
  let scope;
  stubProvider(t, [
    (prompt) => {
      scope = prompt.context;
      return {
        narrative: "Aiko nods.",
        effects: [],
        questIntent: {
          type: "accept",
          questId: "escort",
          quote: "I will escort the courier",
        },
      };
    },
  ]);
  const result = await run(db, {
    sessionId,
    requestId: "npc-scope-intent",
    work: { kind: "turn", input: "Ask Aiko: I will escort the courier, yes?" },
  });
  assert.equal(
    result.run.status,
    "committed",
    JSON.stringify(result.run.error),
  );
  assert.deepEqual(scope.actorScope, { kind: "npc", npcId: "aiko" });
  assert.equal(Object.hasOwn(scope, "quests"), false);
  assert.equal(questStatus(db, sessionId, "escort"), "available");
});

test("a turn can abandon one quest and propose a new one", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-intent-and-proposal";
  startSession(
    db,
    abandonableGame("runtime-intent-and-proposal-game"),
    sessionId,
  );
  stubProvider(t, [
    {
      narrative: "Ren agrees to escort the courier.",
      effects: [],
      questIntent: {
        type: "accept",
        questId: "escort",
        quote: "I will escort the courier",
      },
    },
    {
      narrative: "Ren leaves the courier and studies the route marker.",
      effects: [],
      questIntent: {
        type: "abandon",
        questId: "escort",
        quote: "I drop the escort job",
      },
      questProposal: routeMarkerProposal(["I inspect the route marker"]),
    },
  ]);
  await run(db, {
    sessionId,
    requestId: "both-accept",
    work: { kind: "turn", input: "I will escort the courier to Morroc." },
  });
  const result = await run(db, {
    sessionId,
    requestId: "both-abandon-propose",
    work: {
      kind: "turn",
      input: "I drop the escort job. I inspect the route marker instead.",
    },
  });
  assert.equal(
    result.run.status,
    "committed",
    JSON.stringify(result.run.error),
  );
  assert.equal(questStatus(db, sessionId, "escort"), "abandoned");
  const proposed = questIdOf(db, sessionId, "Find the sealed route");
  assert.ok(proposed);
  assert.equal(questStatus(db, sessionId, proposed), "available");
});

// World event ledger (issue 1, 3-T2): each committed run's event records what
// actually changed, derived from committed state, not from model labels.

function worldEventsOf(db, sessionId) {
  return db.exportSave(sessionId).worldEvents?.events ?? [];
}

function ledgerGame(id) {
  const game = abandonableGame(id);
  game.worldMap.locations[0].npcIds = ["aiko"];
  game.worldMap.flags = { gate: false };
  return game;
}

test("a committed turn records its typed outcomes once in the world event ledger", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-ledger-outcomes";
  startSession(db, ledgerGame("runtime-ledger-outcomes-game"), sessionId);
  stubProvider(t, [
    {
      narrative: "Ren pays the toll, the gate opens and the escort begins.",
      effects: [
        { type: "RESOURCE_CHANGE", target: "coin", operation: "ADD", value: 2 },
        { type: "SET_FLAG", target: "gate", value: true },
      ],
      questIntent: {
        type: "accept",
        questId: "escort",
        quote: "I will escort the courier",
      },
    },
    {
      narrative: "Aiko falls at the gate.",
      effects: [
        {
          type: "NPC_LIFECYCLE_CHANGE",
          npcId: "aiko",
          transition: "ALIVE_TO_DEAD",
        },
      ],
    },
  ]);
  const first = {
    sessionId,
    requestId: "ledger-first",
    work: {
      kind: "turn",
      input: "I will escort the courier and pay the toll.",
    },
  };
  const before = db.getSession(sessionId);
  const committed = await run(db, first);
  assert.equal(
    committed.run.status,
    "committed",
    JSON.stringify(committed.run.error),
  );
  const [event] = worldEventsOf(db, sessionId).filter(
    ({ runId }) => runId === "ledger-first",
  );
  assert.equal(event.version, 2);
  assert.deepEqual(
    [...event.outcomes].sort((a, b) => a.type.localeCompare(b.type)),
    [
      {
        type: "flag_changed",
        flagId: "gate",
        from: false,
        to: true,
        visibility: "system",
      },
      {
        type: "quest_status_changed",
        questId: "escort",
        from: "available",
        to: "active",
        visibility: "player",
      },
      {
        type: "resource_changed",
        resourceId: "coin",
        from: 30,
        to: 32,
        visibility: "player",
      },
    ],
  );

  // A replayed request adds no event.
  const count = worldEventsOf(db, sessionId).length;
  turnApi.startSessionRun(db, {
    ...first,
    expectedRevision: before.revision,
    providerKey,
  });
  await waitForRun(db, sessionId, first.requestId);
  assert.equal(worldEventsOf(db, sessionId).length, count);

  const second = await run(db, {
    sessionId,
    requestId: "ledger-second",
    work: { kind: "turn", input: "I watch over Aiko at the gate." },
  });
  assert.equal(
    second.run.status,
    "committed",
    JSON.stringify(second.run.error),
  );
  const last = worldEventsOf(db, sessionId).at(-1);
  assert.equal(last.runId, "ledger-second");
  assert.deepEqual(
    last.outcomes.filter(({ type }) => type === "npc_lifecycle_changed"),
    [
      {
        type: "npc_lifecycle_changed",
        npcId: "aiko",
        from: "alive",
        to: "dead",
        visibility: "player",
      },
    ],
  );

  // Outcomes survive export and import; a v1 ledger without outcomes still imports.
  const exported = db.exportSave(sessionId);
  const imported = db.importSave(exported);
  assert.deepEqual(
    worldEventsOf(db, imported.sessionId).map(({ outcomes }) => outcomes),
    exported.worldEvents.events.map(({ outcomes }) => outcomes),
  );
  const legacy = structuredClone(exported);
  legacy.worldEvents.events = legacy.worldEvents.events.map(
    ({ outcomes: _outcomes, ...event }) => ({ ...event, version: 1 }),
  );
  const legacyImport = db.importSave(legacy);
  assert.deepEqual(
    worldEventsOf(db, legacyImport.sessionId).map(({ version }) => version),
    legacy.worldEvents.events.map(() => 1),
  );
});

test("a failed run leaves no world event", async (t) => {
  const db = withDb(t);
  const sessionId = "runtime-ledger-failed";
  startSession(db, ledgerGame("runtime-ledger-failed-game"), sessionId);
  const invalid = { rawResponse: { narrative: 7 } };
  stubProvider(t, [invalid, invalid, invalid]);
  const count = worldEventsOf(db, sessionId).length;
  const failed = await run(db, {
    sessionId,
    requestId: "ledger-failed",
    work: { kind: "turn", input: "I wait." },
  });
  assert.equal(failed.run.status, "failed");
  assert.equal(worldEventsOf(db, sessionId).length, count);
});

test("world outcomes about NPCs the player has not seen are internal", async () => {
  const { deriveWorldOutcomes } = await vite.ssrLoadModule(
    "/shared/world-events.ts",
  );
  const state = (lifecycle, trust) => ({
    attributes: {},
    resources: {},
    inventory: [],
    relationships: [{ npcId: "bima", values: { trust } }],
    facts: [],
    world: {
      location: "Prontera",
      time: "",
      scene: "",
      activeCharacters: ["aiko"],
      npcPresence: { aiko: "present" },
      npcLifecycle: lifecycle,
    },
  });
  const quests = {
    definitions: [],
    progress: [],
    lastSequence: 0,
    turnCount: 0,
  };
  const outcomes = deriveWorldOutcomes({
    before: state({}, 0),
    after: state({ bima: "dead", aiko: "dead" }, -3),
    questBefore: quests,
    questAfter: quests,
  });
  assert.deepEqual(
    outcomes.map(
      ({ type, npcId, visibility }) => `${type}:${npcId}:${visibility}`,
    ),
    [
      "npc_lifecycle_changed:aiko:player",
      "npc_lifecycle_changed:bima:system",
      "relationship_changed:bima:system",
    ],
  );
});

// Branches and narrative beats together (issue 1, 3-T5): quest stages branch
// and reconverge in the reducer, and Director beats gated on quest completion
// follow whichever branch the committed state took.

function branchingGame(id) {
  const game = definition(id);
  game.worldMap.locations[0].npcIds = [];
  game.worldMap.flags = { bridge: false, ford: false };
  const quest = (questId, title, overrides) => ({
    version: 1,
    revision: 1,
    id: questId,
    title,
    provenance: { kind: "authored", sourceId: game.id },
    prerequisites: [],
    excludesQuestIds: [],
    rewards: [],
    consequences: { failure: [], abandon: [] },
    ...overrides,
  });
  const flagStage = (stageId, flagId, excludes) => ({
    id: stageId,
    title: `Cross by ${flagId}`,
    excludesStageIds: [excludes],
    objectives: [
      {
        id: `${stageId}-done`,
        description: `Use the ${flagId}.`,
        condition: { kind: "flag", flagId, equals: true },
      },
    ],
  });
  const sideQuest = (questId, flagId, rival) =>
    quest(questId, `Side with the ${questId}`, {
      excludesQuestIds: [rival],
      stages: [
        {
          id: "join",
          title: "Join",
          objectives: [
            {
              id: "join-done",
              description: `Use the ${flagId}.`,
              condition: { kind: "flag", flagId, equals: true },
            },
          ],
        },
      ],
      completion: { mode: "all", stageIds: ["join"] },
    });
  game.questCatalog = {
    version: 1,
    revision: 1,
    quests: [
      quest("crossing", "Cross the river", {
        stages: [
          flagStage("bridge", "bridge", "ford"),
          flagStage("ford", "ford", "bridge"),
        ],
        completion: { mode: "any", stageIds: ["bridge", "ford"] },
      }),
      sideQuest("guards", "bridge", "smugglers"),
      sideQuest("smugglers", "ford", "guards"),
    ],
  };
  return game;
}

function branchingDirector(sessionId) {
  const beat = (id, dependencies) => ({
    id,
    summary: `Beat ${id}.`,
    triggerHint: "When the river is behind Ren.",
    status: "proposed",
    requiredNpcIds: [],
    requiredLocationIds: [],
    dependencies,
    visibility: "public",
    knownBy: [],
  });
  return {
    version: 1,
    sessionId,
    lastEvaluatedTurn: 0,
    lastDirectorTurn: 0,
    lastDirectorRevision: 1,
    stagnationTurns: 0,
    trajectoryNote: "The river splits the road.",
    arcs: [
      {
        id: "arc-river",
        title: "The River",
        status: "active",
        phase: "rising",
        conflict: "The road is cut by the river.",
        stakes: "Who controls the crossing.",
        pacing: "urgent",
        unresolvedThreads: [],
        candidateBeats: [
          beat("beat-reunion", ["crossing"]),
          beat("beat-guards", ["guards"]),
          beat("beat-smugglers", ["smugglers"]),
        ],
        npcAgendas: [],
        provenance: {
          createdAtTurn: 0,
          updatedAtTurn: 0,
          triggerReason: "major_world_change",
          runId: "branching-director-run",
          revision: 1,
        },
      },
    ],
    questCandidates: [],
    rejectedProposalsCount: 0,
  };
}

function guidedBeatIds(prompt) {
  return (prompt.context.directorGuidance?.arcs ?? [])
    .flatMap(({ candidateBeats }) => candidateBeats)
    .map(({ id }) => id)
    .sort();
}

async function playBranch(t, db, path) {
  const sessionId = `runtime-branch-${path}`;
  // Both paths start from the same game, so their definitions are comparable.
  startSession(db, branchingGame("runtime-branch-game"), sessionId);
  db.saveNarrativeDirectorState(branchingDirector(sessionId));
  const side = path === "bridge" ? "guards" : "smugglers";
  for (const questId of ["crossing", side]) {
    const accepted = await run(db, {
      sessionId,
      requestId: `${path}-accept-${questId}`,
      skipDirector: true,
      work: { kind: "quest_command", command: { type: "accept", questId } },
    });
    assert.equal(
      accepted.run.status,
      "committed",
      JSON.stringify(accepted.run.error),
    );
  }
  const prompts = [];
  stubProvider(
    t,
    [
      {
        narrative: `Ren crosses by the ${path}.`,
        effects: [{ type: "SET_FLAG", target: path, value: true }],
      },
      { narrative: "Ren walks on.", effects: [] },
    ],
    (prompt) => prompts.push(prompt),
  );
  for (const [index, input] of [
    `I cross by the ${path}.`,
    "I walk on.",
  ].entries()) {
    const turn = await run(db, {
      sessionId,
      requestId: `${path}-turn-${index}`,
      skipDirector: true,
      work: { kind: "turn", input },
    });
    assert.equal(turn.run.status, "committed", JSON.stringify(turn.run.error));
  }
  return { sessionId, prompts };
}

test("quest branches reconverge and Director beats follow the committed branch", async (t) => {
  const db = withDb(t);
  const bridge = await playBranch(t, db, "bridge");
  const ford = await playBranch(t, db, "ford");

  for (const [path, played, side, rival] of [
    ["bridge", bridge, "guards", "smugglers"],
    ["ford", ford, "smugglers", "guards"],
  ]) {
    const quests = db.getQuestSessionState(played.sessionId);
    const status = (questId) =>
      quests.progress.find((entry) => entry.questId === questId)?.status;
    const stages = Object.fromEntries(
      quests.progress
        .find((entry) => entry.questId === "crossing")
        .stages.map(({ stageId, status: stageStatus }) => [
          stageId,
          stageStatus,
        ]),
    );
    const other = path === "bridge" ? "ford" : "bridge";
    // One branch completes, the other is skipped, and the quest reconverges.
    assert.equal(stages[path], "completed");
    assert.equal(stages[other], "skipped");
    assert.equal(status("crossing"), "completed");
    assert.equal(status(side), "completed");
    assert.notEqual(status(rival), "completed");
    // Before the crossing no beat is eligible; afterwards the shared beat and
    // only this branch's side beat are.
    assert.deepEqual(guidedBeatIds(played.prompts[0]), []);
    assert.deepEqual(
      guidedBeatIds(played.prompts[1]),
      [`beat-${side}`, "beat-reunion"].sort(),
    );
  }

  // Both paths keep the same definitions and beats; only progress differs.
  assert.deepEqual(
    db.getQuestSessionState(bridge.sessionId).definitions,
    db.getQuestSessionState(ford.sessionId).definitions,
  );
  assert.deepEqual(
    db.getNarrativeDirectorState(bridge.sessionId).arcs[0].candidateBeats,
    db.getNarrativeDirectorState(ford.sessionId).arcs[0].candidateBeats,
  );
});

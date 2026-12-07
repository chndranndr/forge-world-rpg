import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

let vite;
let domain;
let turn;
test.before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  domain = await vite.ssrLoadModule("/shared/quest-domain.ts");
  turn = await vite.ssrLoadModule("/server/quest-turn.ts");
});
test.after(async () => {
  await vite.close();
});

test("a committed quest completion applies its reward once", () => {
  const game = {
    id: "game",
    title: "World",
    attributes: [],
    resources: [{ id: "health", min: 0, max: 10, defaultValue: 5 }],
    relationships: [],
    npcs: [],
    items: [],
    worldMap: { locations: [], flags: { done: false } },
  };
  const state = {
    attributes: {},
    resources: { health: 5 },
    relationships: [],
    inventory: [],
    facts: [],
    world: {
      location: "",
      time: "",
      scene: "",
      activeCharacters: ["player"],
      flags: { done: false },
    },
  };
  const context = (sequence, turnCount, current) =>
    domain.createQuestRuntimeContext({
      sessionId: "session",
      sequence,
      turnCount,
      game,
      state: current,
      questIds: ["quest"],
    });
  const quest = {
    version: 1,
    revision: 1,
    id: "quest",
    title: "Quest",
    prerequisites: [],
    excludesQuestIds: [],
    stages: [
      {
        id: "finish",
        title: "Finish",
        objectives: [
          {
            id: "done",
            description: "Finish",
            condition: { kind: "flag", flagId: "done", equals: true },
          },
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["finish"] },
    rewards: [
      { type: "resource", targetId: "health", operation: "add", value: 2 },
    ],
    consequences: { failure: [], abandon: [] },
    provenance: { kind: "authored", sourceId: "game" },
  };
  const initial = domain.createQuestSessionState({
    sessionId: "session",
    catalog: { version: 1, revision: 1, quests: [quest] },
    context: context(0, 0, state),
  });
  const accepted = domain.reduceQuestSession(
    initial,
    {
      type: "command",
      source: "player",
      eventId: "accept",
      sequence: 1,
      turnCount: 0,
      command: { type: "accept", questId: "quest" },
    },
    context(1, 0, state),
  ).session;
  const current = structuredClone(state);
  current.world.flags.done = true;
  const before = structuredClone(accepted);
  const limitedGame = {
    ...game,
    resources: [{ ...game.resources[0], max: 6 }],
  };
  assert.throws(() =>
    turn.applyQuestEvent({
      sessionId: "session",
      game: limitedGame,
      state: current,
      snapshot: accepted,
      advancesTurn: true,
    }),
  );
  assert.deepEqual(accepted, before);
  assert.equal(current.resources.health, 5);
  const result = turn.applyQuestEvent({
    sessionId: "session",
    game,
    state: current,
    snapshot: accepted,
    advancesTurn: true,
  });
  assert.equal(result.state.resources.health, 7);
  assert.equal(result.session.progress[0].status, "completed");
  assert.equal(current.resources.health, 5);
  const later = turn.applyQuestEvent({
    sessionId: "session",
    game,
    state: result.state,
    snapshot: result.session,
    advancesTurn: true,
  });
  assert.equal(later.state.resources.health, 7);
});

test("quest rewards retain each flag transition in order", () => {
  const game = {
    id: "game",
    title: "World",
    attributes: [],
    resources: [],
    relationships: [],
    npcs: [],
    items: [],
    worldMap: { locations: [], flags: { relay: false, trigger: false } },
  };
  const state = {
    attributes: {},
    resources: {},
    relationships: [],
    inventory: [],
    facts: [],
    world: {
      location: "",
      time: "",
      scene: "",
      activeCharacters: ["player"],
      flags: { relay: false, trigger: false },
    },
  };
  const quest = {
    version: 1,
    revision: 1,
    id: "quest",
    title: "Quest",
    prerequisites: [],
    excludesQuestIds: [],
    stages: [
      {
        id: "finish",
        title: "Finish",
        objectives: [
          {
            id: "done",
            description: "Finish",
            condition: { kind: "flag", flagId: "trigger", equals: true },
          },
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["finish"] },
    rewards: [
      { type: "flag", flagId: "relay", value: true },
      { type: "flag", flagId: "relay", value: false },
    ],
    consequences: { failure: [], abandon: [] },
    provenance: { kind: "authored", sourceId: "game" },
  };
  const context = (sequence, current) =>
    domain.createQuestRuntimeContext({
      sessionId: "session",
      sequence,
      turnCount: 0,
      game,
      state: current,
      questIds: ["quest"],
    });
  const initial = domain.createQuestSessionState({
    sessionId: "session",
    catalog: { version: 1, revision: 1, quests: [quest] },
    context: context(0, state),
  });
  const accepted = domain.reduceQuestSession(
    initial,
    {
      type: "command",
      source: "player",
      eventId: "accept",
      sequence: 1,
      turnCount: 0,
      command: { type: "accept", questId: "quest" },
    },
    context(1, state),
  ).session;
  const current = structuredClone(state);
  current.world.flags.trigger = true;
  const result = turn.applyQuestEvent({
    sessionId: "session",
    game,
    state: current,
    snapshot: accepted,
    worldMap: game.worldMap,
    advancesTurn: true,
  });
  assert.equal(result.state.world.flags.relay, false);
  assert.deepEqual(result.flagChanges, [
    { id: "relay", value: true },
    { id: "relay", value: false },
  ]);
});

test("removing a known fact completes a presence-false objective", () => {
  const game = {
    id: "game",
    title: "World",
    attributes: [],
    resources: [],
    relationships: [],
    npcs: [],
    items: [],
  };
  const state = {
    attributes: {},
    resources: {},
    relationships: [],
    inventory: [],
    facts: [
      {
        id: "clue",
        text: "The clue exists",
        visibility: "private",
        knownBy: ["player"],
        createdAt: "2026-01-01T00:00:00.000Z",
        source: "story",
      },
    ],
    world: { location: "", time: "", scene: "", activeCharacters: ["player"] },
  };
  const quest = {
    version: 1,
    revision: 1,
    id: "quest",
    title: "Quest",
    prerequisites: [],
    excludesQuestIds: [],
    stages: [
      {
        id: "finish",
        title: "Finish",
        objectives: [
          {
            id: "removed",
            description: "Remove the clue",
            condition: { kind: "fact", factId: "clue", present: false },
          },
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["finish"] },
    rewards: [],
    consequences: { failure: [], abandon: [] },
    provenance: { kind: "authored", sourceId: "game" },
  };
  const context = (sequence) =>
    domain.createQuestRuntimeContext({
      sessionId: "session",
      sequence,
      turnCount: 0,
      game,
      state,
      questIds: ["quest"],
    });
  const initial = domain.createQuestSessionState({
    sessionId: "session",
    catalog: { version: 1, revision: 1, quests: [quest] },
    context: context(0),
  });
  const accepted = domain.reduceQuestSession(
    initial,
    {
      type: "command",
      source: "player",
      eventId: "accept",
      sequence: 1,
      turnCount: 0,
      command: { type: "accept", questId: "quest" },
    },
    context(1),
  ).session;
  const removed = { ...state, facts: [] };
  const result = turn.applyWorldAction({
    sessionId: "session",
    game,
    state: removed,
    knownFactIds: state.facts.map(({ id }) => id),
    snapshot: accepted,
    action: { type: "item_use", itemId: "item" },
  });
  assert.equal(result.session.progress[0].status, "completed");
});

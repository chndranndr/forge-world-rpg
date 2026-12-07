import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

let server;
let engine;
let sharedEngine;

test.before(async () => {
  server = await createServer({
    server: { port: 0, open: false, hmr: false, ws: false },
  });
  await server.listen();
  engine = await server.ssrLoadModule("/src/engine.ts");
  sharedEngine = await server.ssrLoadModule("/shared/engine.ts");
});

test.after(async () => {
  await server.close();
});

function makeGame() {
  return {
    id: "game-1",
    title: "Uji",
    scenario: { setting: "s", startingSituation: "s" },
    attributes: [
      { id: "str", name: "Kekuatan", min: 0, max: 10, defaultValue: 5 },
    ],
    resources: [
      { id: "hp", name: "Nyawa", min: 0, max: 20, initialValue: 10 },
      { id: "gold", name: "Emas", min: 0, initialValue: 0 },
    ],
    relationships: [
      { id: "trust", name: "Kepercayaan", min: -5, max: 5, defaultValue: 0 },
    ],
    items: [
      {
        id: "potion",
        name: "Ramuan",
        stackable: true,
        maxStack: 3,
        consumable: true,
        effects: [
          { type: "RESOURCE_CHANGE", target: "hp", operation: "ADD", value: 5 },
        ],
        tags: [],
      },
      {
        id: "sword",
        name: "Pedang",
        stackable: false,
        consumable: false,
        effects: [
          {
            type: "ATTRIBUTE_CHANGE",
            target: "str",
            operation: "ADD",
            value: 1,
          },
        ],
        tags: [],
      },
      {
        id: "empty",
        name: "Kosong",
        stackable: true,
        consumable: false,
        effects: [],
        tags: [],
      },
    ],
    player: {
      name: "Pemain",
      attributes: { str: 5 },
      resources: { hp: 10, gold: 0 },
    },
    npcs: [
      {
        id: "npc-1",
        name: "Budi",
        personality: [],
        goals: [],
        privateKnowledge: [],
        initialRelationships: { trust: 0 },
        attributes: { str: 7 },
      },
    ],
    startingInventory: [],
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeState() {
  return {
    attributes: { str: 5 },
    resources: { hp: 10, gold: 5 },
    inventory: [
      { itemId: "potion", quantity: 2 },
      { itemId: "sword", quantity: 1 },
    ],
    relationships: [{ npcId: "npc-1", values: { trust: 0 } }],
    facts: [],
    world: { location: "l", time: "t", scene: "s", activeCharacters: [] },
  };
}

test("shared engine initializes RPG state without the database module", () => {
  const state = sharedEngine.buildInitialState(makeGame());
  assert.deepEqual(state.attributes, { str: 5 });
  assert.deepEqual(state.world, {
    location: "",
    time: "",
    scene: "s",
    activeCharacters: ["player", "npc-1"],
  });
});

test("starting inventory metadata survives stack additions without labeling new items", () => {
  const game = makeGame();
  game.startingInventory = [
    { itemId: "potion", quantity: 2, owner: "Pemain", place: "tas kecil" },
  ];
  const state = sharedEngine.buildInitialState(game);
  assert.deepEqual(state.inventory, [
    { itemId: "potion", quantity: 2, owner: "Pemain", place: "tas kecil" },
  ]);

  const stacked = engine.applyEffects(game, state, [
    { type: "ADD_ITEM", target: "potion", quantity: 1 },
  ]);
  assert.deepEqual(stacked.state.inventory[0], {
    itemId: "potion",
    quantity: 3,
    owner: "Pemain",
    place: "tas kecil",
  });

  const acquired = engine.applyEffects(game, stacked.state, [
    { type: "ADD_ITEM", target: "empty", quantity: 1 },
  ]);
  assert.deepEqual(acquired.state.inventory[1], {
    itemId: "empty",
    quantity: 1,
  });
});

test("valid batch applies all effects and returns summaries", () => {
  const game = makeGame();
  const state = makeState();
  const snapshot = structuredClone(state);
  const result = engine.applyEffects(game, state, [
    { type: "ATTRIBUTE_CHANGE", target: "str", operation: "ADD", value: 2 },
    {
      type: "RESOURCE_CHANGE",
      target: "hp",
      operation: "SUBTRACT",
      value: 3,
    },
    {
      type: "RELATIONSHIP_CHANGE",
      target: "trust",
      npcId: "npc-1",
      operation: "ADD",
      value: 1,
    },
    { type: "ADD_ITEM", target: "potion", quantity: 1 },
    { type: "ADD_FACT", text: "rahasia besar" },
  ]);
  assert.deepEqual(state, snapshot);
  assert.equal(result.applied.length, 5);
  for (const summary of result.applied) {
    assert.equal(typeof summary, "string");
    assert.ok(summary.length > 0);
  }
  assert.equal(result.state.attributes.str, 7);
  assert.equal(result.state.resources.hp, 7);
  assert.equal(result.state.relationships[0].values.trust, 1);
  assert.equal(result.state.inventory[0].quantity, 3);
  assert.equal(result.state.facts.length, 1);
  assert.equal(result.state.facts[0].text, "rahasia besar");
  assert.equal(result.state.facts[0].source, "story");
  assert.equal(result.state.facts[0].visibility, "public");
  assert.ok(result.state.facts[0].id);
});

test("NPC lifecycle transitions are explicit, validated, and reversible", () => {
  const game = makeGame();
  const state = makeState();
  const snapshot = structuredClone(state);
  const death = {
    type: "NPC_LIFECYCLE_CHANGE",
    npcId: "npc-1",
    transition: "ALIVE_TO_DEAD",
  };
  const died = sharedEngine.applyNarratorEffects(game, state, [death]);
  assert.deepEqual(died.lifecycleTransitions, [
    { effectIndex: 0, npcId: "npc-1", from: "alive", to: "dead" },
  ]);

  const returned = sharedEngine.applyNarratorEffects(game, state, [
    { type: "ATTRIBUTE_CHANGE", target: "str", operation: "ADD", value: 1 },
    death,
    {
      type: "NPC_LIFECYCLE_CHANGE",
      npcId: "npc-1",
      transition: "DEAD_TO_ALIVE",
    },
  ]);
  assert.deepEqual(returned.lifecycleTransitions, [
    { effectIndex: 1, npcId: "npc-1", from: "alive", to: "dead" },
    { effectIndex: 2, npcId: "npc-1", from: "dead", to: "alive" },
  ]);
  assert.equal(returned.state.world.npcLifecycle["npc-1"], "alive");
  assert.deepEqual(returned.state.world.activeCharacters, ["player"]);
  assert.throws(
    () =>
      sharedEngine.applyNarratorEffects(game, state, [
        death,
        {
          type: "NPC_LIFECYCLE_CHANGE",
          npcId: "npc-1",
          transition: "ALIVE_TO_DEAD",
        },
      ]),
    sharedEngine.EngineError,
  );

  assert.equal(died.state.world.npcLifecycle["npc-1"], "dead");
  assert.deepEqual(died.state.world.activeCharacters, ["player"]);
  assert.equal(
    game.npcs.some((npc) => npc.id === "npc-1"),
    true,
  );
  assert.throws(
    () =>
      sharedEngine.applyNarratorEffects(game, died.state, [
        {
          type: "NPC_LIFECYCLE_CHANGE",
          npcId: "npc-1",
          transition: "ALIVE_TO_DEAD",
        },
      ]),
    sharedEngine.EngineError,
  );
  assert.throws(
    () =>
      sharedEngine.applyNarratorEffects(game, state, [
        {
          type: "NPC_LIFECYCLE_CHANGE",
          npcId: "npc-1",
          transition: "DEAD_TO_ALIVE",
        },
      ]),
    sharedEngine.EngineError,
  );
  assert.throws(
    () =>
      sharedEngine.applyNarratorEffects(game, state, [
        {
          type: "NPC_LIFECYCLE_CHANGE",
          npcId: "missing",
          transition: "ALIVE_TO_DEAD",
        },
      ]),
    sharedEngine.EngineError,
  );

  const revived = sharedEngine.applyNarratorEffects(game, died.state, [
    {
      type: "NPC_LIFECYCLE_CHANGE",
      npcId: "npc-1",
      transition: "DEAD_TO_ALIVE",
    },
  ]);
  assert.equal(revived.state.world.npcLifecycle["npc-1"], "alive");
  assert.equal(revived.state.world.npcPresence["npc-1"], "absent");
  assert.deepEqual(revived.state.world.activeCharacters, ["player"]);
  const reentered = sharedEngine.applyNarratorEffects(game, revived.state, [
    { type: "NPC_PRESENCE", npcId: "npc-1", present: true },
  ]);
  assert.deepEqual(reentered.state.world.activeCharacters, ["player", "npc-1"]);
  assert.deepEqual(state, snapshot);
});

test("NPC death blocks presence and does not infer lifecycle from prose", () => {
  const game = makeGame();
  const state = makeState();
  const present = sharedEngine.applyNarratorEffects(game, state, [
    { type: "NPC_PRESENCE", npcId: "npc-1", present: true },
  ]);
  const died = sharedEngine.applyNarratorEffects(game, present.state, [
    {
      type: "NPC_LIFECYCLE_CHANGE",
      npcId: "npc-1",
      transition: "ALIVE_TO_DEAD",
    },
  ]);

  assert.equal(died.state.world.npcPresence["npc-1"], "absent");
  assert.deepEqual(died.state.world.activeCharacters, ["player"]);
  assert.throws(
    () =>
      sharedEngine.applyNarratorEffects(game, died.state, [
        { type: "NPC_PRESENCE", npcId: "npc-1", present: true },
      ]),
    sharedEngine.EngineError,
  );

  const narrative = engine.parseNarratorResponse({
    narrative: "Budi meninggal.",
    effects: [],
  });
  const noTransition = sharedEngine.applyNarratorEffects(
    game,
    state,
    narrative.effects,
  );
  assert.equal(noTransition.state.world.npcLifecycle, undefined);
});

test("NPC return does not restore independently absent scene presence", () => {
  const game = makeGame();
  game.worldMap = {
    locations: [
      { id: "loc-town", name: "Town", aliases: [], npcIds: ["npc-1"] },
    ],
    connections: [],
  };
  const state = makeState();
  state.world.location = "Town";
  state.world.locationId = "loc-town";
  state.world.npcPresence = {};
  state.world.activeCharacters = ["player", "npc-1"];

  const died = sharedEngine.applyNarratorEffects(game, state, [
    {
      type: "NPC_LIFECYCLE_CHANGE",
      npcId: "npc-1",
      transition: "ALIVE_TO_DEAD",
    },
  ]);
  assert.equal(died.state.world.npcPresence["npc-1"], "absent");
  const returned = sharedEngine.applyNarratorEffects(game, died.state, [
    {
      type: "NPC_LIFECYCLE_CHANGE",
      npcId: "npc-1",
      transition: "DEAD_TO_ALIVE",
    },
  ]);

  assert.equal(returned.state.world.npcLifecycle["npc-1"], "alive");
  assert.equal(returned.state.world.npcPresence["npc-1"], "absent");
  assert.deepEqual(returned.state.world.activeCharacters, ["player"]);
});

test("dynamic NPCs can transition without deleting their definition", () => {
  const game = makeGame();
  const result = sharedEngine.applyNarratorEffects(game, makeState(), [
    registerNpc(),
    {
      type: "NPC_LIFECYCLE_CHANGE",
      npcId: "npc-lina",
      transition: "ALIVE_TO_DEAD",
    },
  ]);

  assert.equal(game.npcs.length, 1);
  assert.equal(
    result.definition.npcs.some((npc) => npc.id === "npc-lina"),
    true,
  );
  assert.equal(result.state.world.npcLifecycle["npc-lina"], "dead");
  assert.deepEqual(result.state.world.activeCharacters, ["player", "npc-1"]);
});

test("resource below minimum rejects whole batch and leaves state untouched", () => {
  const game = makeGame();
  const state = makeState();
  const snapshot = structuredClone(state);
  assert.throws(
    () =>
      engine.applyEffects(game, state, [
        {
          type: "ATTRIBUTE_CHANGE",
          target: "str",
          operation: "ADD",
          value: 1,
        },
        {
          type: "RESOURCE_CHANGE",
          target: "hp",
          operation: "SUBTRACT",
          value: 999,
        },
      ]),
    engine.EngineError,
  );
  assert.deepEqual(state, snapshot);
});

test("unknown attribute, resource, item, relationship, and NPC ids rejected", () => {
  const game = makeGame();
  const state = makeState();
  assert.throws(
    () =>
      engine.applyEffects(game, state, [
        {
          type: "ATTRIBUTE_CHANGE",
          target: "nope",
          operation: "ADD",
          value: 1,
        },
      ]),
    engine.EngineError,
  );
  assert.throws(
    () =>
      engine.applyEffects(game, state, [
        {
          type: "RESOURCE_CHANGE",
          target: "nope",
          operation: "ADD",
          value: 1,
        },
      ]),
    engine.EngineError,
  );
  assert.throws(
    () =>
      engine.applyEffects(game, state, [
        { type: "ADD_ITEM", target: "nope", quantity: 1 },
      ]),
    engine.EngineError,
  );
  assert.throws(
    () =>
      engine.applyEffects(game, state, [
        {
          type: "RELATIONSHIP_CHANGE",
          target: "nope",
          npcId: "npc-1",
          operation: "ADD",
          value: 1,
        },
      ]),
    engine.EngineError,
  );
  assert.throws(
    () =>
      engine.applyEffects(game, state, [
        {
          type: "RELATIONSHIP_CHANGE",
          target: "trust",
          npcId: "nope",
          operation: "ADD",
          value: 1,
        },
      ]),
    engine.EngineError,
  );
});

test("attribute result out of range rejected naming attribute and bounds", () => {
  const game = makeGame();
  const state = makeState();
  assert.throws(
    () =>
      engine.applyEffects(game, state, [
        {
          type: "ATTRIBUTE_CHANGE",
          target: "str",
          operation: "SET",
          value: 99,
        },
      ]),
    (error) => {
      assert.ok(error instanceof engine.EngineError);
      assert.match(error.message, /Kekuatan/);
      assert.match(error.message, /0/);
      assert.match(error.message, /10/);
      return true;
    },
  );
});

test("stackable ADD respects maxStack", () => {
  const game = makeGame();
  const state = makeState();
  assert.throws(
    () =>
      engine.applyEffects(game, state, [
        { type: "ADD_ITEM", target: "potion", quantity: 2 },
      ]),
    (error) => {
      assert.ok(error instanceof engine.EngineError);
      assert.match(error.message, /3/);
      return true;
    },
  );
  const ok = engine.applyEffects(game, state, [
    { type: "ADD_ITEM", target: "potion", quantity: 1 },
  ]);
  assert.equal(ok.state.inventory[0].quantity, 3);
});

test("non-stackable ADD rejects quantity above 1", () => {
  const game = makeGame();
  const state = makeState();
  assert.throws(
    () =>
      engine.applyEffects(game, state, [
        { type: "ADD_ITEM", target: "sword", quantity: 2 },
      ]),
    engine.EngineError,
  );
});

test("REMOVE_ITEM beyond owned quantity rejected", () => {
  const game = makeGame();
  const state = makeState();
  assert.throws(
    () =>
      engine.applyEffects(game, state, [
        { type: "REMOVE_ITEM", target: "potion", quantity: 5 },
      ]),
    engine.EngineError,
  );
});

test("REMOVE_ITEM drops entry at zero quantity", () => {
  const game = makeGame();
  const state = makeState();
  const result = engine.applyEffects(game, state, [
    { type: "REMOVE_ITEM", target: "potion", quantity: 2 },
  ]);
  assert.equal(
    result.state.inventory.some((entry) => entry.itemId === "potion"),
    false,
  );
});

test("ADD_FACT then REMOVE_FACT round-trips", () => {
  const game = makeGame();
  const state = makeState();
  const added = engine.applyEffects(game, state, [
    { type: "ADD_FACT", text: "rahasia" },
  ]);
  const factId = added.state.facts[0].id;
  const removed = engine.applyEffects(game, added.state, [
    { type: "REMOVE_FACT", target: factId },
  ]);
  assert.equal(removed.state.facts.length, 0);
  assert.throws(
    () =>
      engine.applyEffects(game, removed.state, [
        { type: "REMOVE_FACT", target: factId },
      ]),
    engine.EngineError,
  );
});

test("RELATIONSHIP_CHANGE without npcId rejected; with npcId applies", () => {
  const game = makeGame();
  const state = makeState();
  assert.throws(
    () =>
      engine.applyEffects(game, state, [
        {
          type: "RELATIONSHIP_CHANGE",
          target: "trust",
          operation: "ADD",
          value: 1,
        },
      ]),
    engine.EngineError,
  );
  const ok = engine.applyEffects(game, state, [
    {
      type: "RELATIONSHIP_CHANGE",
      target: "trust",
      npcId: "npc-1",
      operation: "ADD",
      value: 2,
    },
  ]);
  assert.equal(ok.state.relationships[0].values.trust, 2);
});

test("dead NPCs cannot receive relationship effects", () => {
  const game = makeGame();
  const state = makeState();
  state.world.npcLifecycle = { "npc-1": "dead" };

  assert.throws(
    () =>
      engine.applyEffects(game, state, [
        {
          type: "RELATIONSHIP_CHANGE",
          target: "trust",
          npcId: "npc-1",
          operation: "ADD",
          value: 1,
        },
      ]),
    engine.EngineError,
  );
});

test("useItem consumable decrements and applies effects", () => {
  const game = makeGame();
  const state = makeState();
  const result = engine.useItem(game, state, "potion");
  assert.equal(result.state.resources.hp, 15);
  assert.equal(
    result.state.inventory.find((entry) => entry.itemId === "potion").quantity,
    1,
  );
});

test("useItem non-consumable keeps quantity", () => {
  const game = makeGame();
  const state = makeState();
  const result = engine.useItem(game, state, "sword");
  assert.equal(result.state.attributes.str, 6);
  assert.equal(
    result.state.inventory.find((entry) => entry.itemId === "sword").quantity,
    1,
  );
});

test("useItem on missing item throws", () => {
  const game = makeGame();
  const state = makeState();
  state.inventory = [];
  assert.throws(
    () => engine.useItem(game, state, "potion"),
    engine.EngineError,
  );
});

test("useItem consumable decrements to zero and drops the entry", () => {
  const game = makeGame();
  const state = makeState();
  state.inventory = [{ itemId: "potion", quantity: 1 }];
  const result = engine.useItem(game, state, "potion");
  assert.equal(
    result.state.inventory.some((entry) => entry.itemId === "potion"),
    false,
  );
});

test("runCheck boundaries with injected random", () => {
  const game = makeGame();
  const state = makeState();
  const params = { attributeId: "str", difficulty: 5, mode: "NORMAL" };
  // base 5 + modifier -3 = 2 ... modifier +3 = 8
  const at = (modifier) => {
    // MODIFIER = floor(r * span+1) + min; NORMAL min -3 span 7
    const r = (modifier + 3.5) / 7;
    return engine.runCheck(game, state, params, () => r);
  };
  assert.equal(at(0).score, 5);
  assert.equal(at(0).outcome, "SUCCESS");
  assert.equal(at(-1).score, 4);
  assert.equal(at(-1).outcome, "PARTIAL_SUCCESS");
  assert.equal(at(-2).score, 3);
  assert.equal(at(-2).outcome, "PARTIAL_SUCCESS");
  assert.equal(at(-3).score, 2);
  assert.equal(at(-3).outcome, "FAILURE");
});
test("runCheck OFF mode modifier always zero", () => {
  const game = makeGame();
  const state = makeState();
  const params = { attributeId: "str", difficulty: 5, mode: "OFF" };
  assert.equal(engine.runCheck(game, state, params, () => 0).score, 5);
  assert.equal(engine.runCheck(game, state, params, () => 0.99).score, 5);
});

test("runCheck reads NPC attribute when npcId given", () => {
  const game = makeGame();
  const state = makeState();
  const record = engine.runCheck(
    game,
    state,
    {
      attributeId: "str",
      difficulty: 7,
      mode: "OFF",
      npcId: "npc-1",
    },
    () => 0,
  );
  assert.equal(record.score, 7);
  assert.equal(record.outcome, "SUCCESS");
});

test("runCheck rejects a dead NPC", () => {
  const game = makeGame();
  const deadState = makeState();
  deadState.world.npcLifecycle = { "npc-1": "dead" };

  assert.throws(
    () =>
      engine.runCheck(
        game,
        deadState,
        {
          attributeId: "str",
          difficulty: 7,
          mode: "OFF",
          npcId: "npc-1",
        },
        () => 0,
      ),
    engine.EngineError,
  );
});
test("validateCheckRequest catches unknown attribute and negative difficulty", () => {
  const game = makeGame();
  const state = makeState();
  const problems = engine.validateCheckRequest(game, state, {
    attributeId: "nope",
    difficulty: -1,
    mode: "NORMAL",
  });
  assert.equal(problems.length, 2);
  assert.equal(
    engine.validateCheckRequest(game, state, {
      attributeId: "str",
      difficulty: 0,
      mode: "NORMAL",
    }).length,
    0,
  );
});

test("validateCheckRequest checks NPC existence and attribute", () => {
  const game = makeGame();
  const state = makeState();
  assert.equal(
    engine.validateCheckRequest(game, state, {
      attributeId: "str",
      difficulty: 1,
      mode: "NORMAL",
      npcId: "npc-1",
    }).length,
    0,
  );
  assert.equal(
    engine.validateCheckRequest(game, state, {
      attributeId: "str",
      difficulty: 1,
      mode: "NORMAL",
      npcId: "nope",
    }).length,
    1,
  );
});

test("validateCheckRequest rejects a dead NPC", () => {
  const game = makeGame();
  const deadState = makeState();
  deadState.world.npcLifecycle = { "npc-1": "dead" };

  assert.ok(
    engine
      .validateCheckRequest(game, deadState, {
        attributeId: "str",
        difficulty: 1,
        mode: "NORMAL",
        npcId: "npc-1",
      })
      .some((problem) => problem.includes("sudah mati")),
  );
});

const ALL_EFFECTS = [
  { type: "ATTRIBUTE_CHANGE", target: "str", operation: "ADD", value: 1 },
  { type: "RESOURCE_CHANGE", target: "hp", operation: "SUBTRACT", value: 2 },
  { type: "RELATIONSHIP_CHANGE", target: "trust", operation: "SET", value: 3 },
  { type: "ADD_ITEM", target: "potion", quantity: 2 },
  { type: "REMOVE_ITEM", target: "potion", quantity: 1 },
  {
    type: "ADD_FACT",
    text: "Pintu terkunci.",
    visibility: "private",
    knownBy: ["npc-1"],
  },
  { type: "REMOVE_FACT", target: "fact-1" },
  { type: "DISCOVER_LORE", loreId: "lore-1" },
  { type: "REVEAL_FACT", factId: "fact-1", npcId: "npc-1" },
  { type: "SET_FLAG", target: "door", value: true },
  { type: "NPC_PRESENCE", npcId: "npc-1", present: false },
  {
    type: "NPC_LIFECYCLE_CHANGE",
    npcId: "npc-1",
    transition: "ALIVE_TO_DEAD",
  },
  {
    type: "REGISTER_NPC",
    id: "npc-lina",
    name: "Lina",
    personality: ["tenang"],
    goals: ["membantu"],
  },
  {
    type: "REGISTER_ITEM",
    id: "item-surat",
    name: "Surat",
    stackable: false,
    consumable: true,
    effects: [{ type: "ADD_ITEM", target: "potion", quantity: 1 }],
    tags: ["dokumen"],
    quantity: 1,
  },
];

function registerNpc(patch = {}) {
  return {
    type: "REGISTER_NPC",
    id: "npc-lina",
    name: "Lina",
    personality: ["tenang"],
    goals: ["membantu"],
    ...patch,
  };
}

function registerItem(patch = {}) {
  return {
    type: "REGISTER_ITEM",
    id: "item-surat",
    name: "Surat",
    stackable: false,
    consumable: true,
    effects: [],
    tags: ["dokumen"],
    quantity: 1,
    ...patch,
  };
}

test("parseNarratorResponse trims and normalizes a narrative response", () => {
  const result = engine.parseNarratorResponse({
    narrative: "  Aiko mengangkat alis.  ",
    effects: [
      { type: "RESOURCE_CHANGE", target: "gold", operation: "ADD", value: 5 },
      {
        type: "RELATIONSHIP_CHANGE",
        target: "trust",
        npcId: " npc-1 ",
        operation: "ADD",
        value: 1,
      },
    ],
    world: {
      location: " Kafe ",
      locationId: "loc:cafe",
      time: "   ",
      scene: "Malam",
    },
    choices: [{ id: " pergi ", label: " Pergi " }],
  });
  assert.equal(result.type, "narrative");
  assert.equal(result.narrative, "Aiko mengangkat alis.");
  assert.equal(result.effects.length, 2);
  assert.equal(result.effects[1].npcId, "npc-1");
  assert.deepEqual(result.world, {
    location: "Kafe",
    locationId: "loc:cafe",
    scene: "Malam",
  });
  assert.deepEqual(result.choices, [{ id: "pergi", label: "Pergi" }]);
});

test("parseNarratorResponse defaults effects and choices and drops an empty world", () => {
  const minimal = engine.parseNarratorResponse({ narrative: " Hening. " });
  assert.equal(minimal.type, "narrative");
  assert.equal(minimal.narrative, "Hening.");
  assert.deepEqual(minimal.effects, []);
  assert.deepEqual(minimal.choices, []);
  assert.equal(minimal.world, undefined);
  const nullWorld = { narrative: "x", world: null };
  const blankWorld = { narrative: "x", world: { time: " " } };
  const blankLocationId = { narrative: "x", world: { locationId: " " } };
  assert.equal(engine.parseNarratorResponse(nullWorld).world, undefined);
  assert.equal(engine.parseNarratorResponse(blankWorld).world, undefined);
  assert.throws(
    () => engine.parseNarratorResponse(blankLocationId),
    engine.EngineError,
  );
});

test("parseNarratorResponse accepts all fourteen effect variants", () => {
  const result = engine.parseNarratorResponse({
    narrative: "x",
    effects: ALL_EFFECTS,
  });
  assert.equal(result.effects.length, 14);
  assert.deepEqual(
    result.effects.map((effect) => effect.type),
    ALL_EFFECTS.map((effect) => effect.type),
  );
  const registeredItem = result.effects.at(-1);
  assert.deepEqual(registeredItem.effects, [
    { type: "ADD_ITEM", target: "potion", quantity: 1 },
  ]);
  assert.equal(registeredItem.maxStack, undefined);
  assert.equal(registeredItem.description, undefined);
  assert.equal(result.effects.at(-2).role, undefined);
});

test("parseNarratorResponse applies the remaining registration limits", () => {
  const parse = (effect) =>
    engine.parseNarratorResponse({ narrative: "x", effects: [effect] });

  assert.deepEqual(parse(registerNpc()).effects[0], registerNpc());
  assert.deepEqual(parse(registerItem()).effects[0], registerItem());

  for (const effect of [
    registerNpc({ id: "-bad" }),
    registerNpc({ id: "a".repeat(129) }),
    registerNpc({ name: "n".repeat(101) }),
    registerNpc({ personality: Array(7).fill("tenang") }),
    registerNpc({ goals: ["membantu".repeat(21)] }),
    registerNpc({ description: "d".repeat(501) }),
    registerNpc({ role: "r".repeat(121) }),
    registerItem({ tags: Array(9).fill("dokumen") }),
    registerItem({ tags: ["d".repeat(101)] }),
    registerItem({
      effects: Array(17).fill({ type: "REMOVE_FACT", target: "fact-1" }),
    }),
    registerItem({ maxStack: 0 }),
    registerItem({ quantity: 1.5 }),
  ]) {
    assert.throws(() => parse(effect), engine.EngineError);
  }
});

test("parseNarratorResponse forbids nested registration effects", () => {
  for (const nested of [registerNpc(), registerItem()]) {
    assert.throws(
      () =>
        engine.parseNarratorResponse({
          narrative: "x",
          effects: [{ ...registerItem(), effects: [nested] }],
        }),
      engine.EngineError,
    );
  }
});

test("NPC lifecycle changes are top-level narrator effects only", () => {
  assert.throws(
    () =>
      engine.parseNarratorResponse({
        narrative: "Budi kembali.",
        effects: [
          registerItem({
            effects: [
              {
                type: "NPC_LIFECYCLE_CHANGE",
                npcId: "npc-1",
                transition: "DEAD_TO_ALIVE",
              },
            ],
          }),
        ],
      }),
    engine.EngineError,
  );
});

test("parseNarratorResponse rejects invalid values and enums", () => {
  const parse = (effects) =>
    engine.parseNarratorResponse({ narrative: "x", effects });

  for (const effect of [
    { type: "ATTRIBUTE_CHANGE", target: "str", operation: "add", value: 1 },
    {
      type: "ATTRIBUTE_CHANGE",
      target: "str",
      operation: "ADD",
      value: Number.POSITIVE_INFINITY,
    },
    { type: "ATTRIBUTE_CHANGE", target: "  ", operation: "ADD", value: 1 },
    { type: "RESOURCE_CHANGE", target: "hp", operation: "ADD" },
    { type: "ADD_ITEM", target: "potion", quantity: 0 },
    { type: "ADD_ITEM", target: "potion", quantity: 1.5 },
    { type: "ADD_ITEM", target: "potion" },
    { type: "ADD_FACT", text: "x", visibility: "secret" },
    { type: "ADD_FACT", text: "x", knownBy: [""] },
    { type: "DISCOVER_LORE", loreId: " " },
    { type: "SET_FLAG", target: "door", value: "yes" },
    { type: "NPC_PRESENCE", npcId: "npc-1", present: "yes" },
    {
      type: "NPC_LIFECYCLE_CHANGE",
      npcId: "npc-1",
      transition: "kill",
    },
    {
      type: "NPC_LIFECYCLE_CHANGE",
      npcId: " ",
      transition: "ALIVE_TO_DEAD",
    },
    { type: "EXPLODE" },
  ]) {
    assert.throws(() => parse([effect]), engine.EngineError);
  }
});

test("narrator effect contract identifies invalid fields for every variant", () => {
  const parse = (effect) =>
    engine.parseNarratorResponse({ narrative: "x", effects: [effect] });
  const cases = [
    [0, "target", " "],
    [0, "operation", "MULTIPLY"],
    [0, "value", "1"],
    [1, "target", ""],
    [1, "operation", "INCREMENT"],
    [1, "value", null],
    [2, "target", ""],
    [2, "npcId", ""],
    [2, "operation", "CHANGE"],
    [2, "value", "3"],
    [3, "target", ""],
    [3, "quantity", 0],
    [4, "target", ""],
    [4, "quantity", 1.5],
    [5, "text", " "],
    [5, "visibility", "secret"],
    [5, "knownBy", [""]],
    [5, "revealableTo", [""]],
    [6, "target", ""],
    [7, "loreId", ""],
    [8, "factId", ""],
    [8, "npcId", ""],
    [9, "target", ""],
    [9, "value", "true"],
    [10, "npcId", ""],
    [10, "present", "false"],
    [11, "npcId", ""],
    [11, "transition", "KILL"],
    [12, "id", "-bad"],
    [12, "name", ""],
    [12, "personality", [""]],
    [12, "goals", [""]],
    [13, "id", "-bad"],
    [13, "name", ""],
    [13, "stackable", "false"],
    [13, "consumable", "true"],
    [13, "effects", "invalid"],
    [13, "tags", [""]],
    [13, "quantity", 0],
  ];
  for (const [index, field, value] of cases) {
    const valid = ALL_EFFECTS[index];
    assert.equal(parse(valid).effects[0].type, valid.type);
    for (const invalid of [
      { ...valid, [field]: value },
      ...(Object.hasOwn(valid, field)
        ? [
            Object.fromEntries(
              Object.entries(valid).filter(([key]) => key !== field),
            ),
          ]
        : []),
    ]) {
      // Optional fields may be omitted, but invalid supplied values must fail.
      if (
        ["visibility", "knownBy"].includes(field) &&
        !Object.hasOwn(invalid, field)
      )
        continue;
      assert.throws(
        () => parse(invalid),
        (error) =>
          error instanceof engine.EngineError &&
          error.message.includes(`effects.0.${field}`),
        `${valid.type}.${field}`,
      );
    }
  }
});

test("narrator contract rejects extra fields and forbidden nested effects", () => {
  const parse = (effect) =>
    engine.parseNarratorResponse({ narrative: "x", effects: [effect] });
  for (const valid of ALL_EFFECTS) {
    assert.equal(parse(valid).effects[0].type, valid.type);
    assert.throws(
      () => parse({ ...valid, unexpected: true }),
      (error) =>
        error instanceof engine.EngineError &&
        error.message.includes("effects.0") &&
        error.message.includes("unexpected"),
      valid.type,
    );
  }
  for (const nested of [registerNpc(), registerItem(), ALL_EFFECTS[11]]) {
    assert.throws(
      () => parse(registerItem({ effects: [nested] })),
      (error) =>
        error instanceof engine.EngineError &&
        error.message.includes("effects.0.effects.0.type"),
      nested.type,
    );
  }
  assert.throws(
    () =>
      parse(registerItem({ effects: [{ ...ALL_EFFECTS[3], quantity: 0 }] })),
    /effects\.0\.effects\.0\.quantity/,
  );
  assert.throws(() => parse({ type: "EXPLODE" }), /effects\.0\.type/);
});

test("narrator effects reject unknown domain references after parsing", () => {
  const cases = [
    [{ ...ALL_EFFECTS[0] }, "target", /Atribut "missing"/],
    [{ ...ALL_EFFECTS[1] }, "target", /Sumber daya "missing"/],
    [{ ...ALL_EFFECTS[2], npcId: "npc-1" }, "target", /Hubungan "missing"/],
    [{ ...ALL_EFFECTS[2], npcId: "npc-1" }, "npcId", /NPC "missing"/],
    [{ ...ALL_EFFECTS[3], quantity: 1 }, "target", /Item "missing"/],
    [{ ...ALL_EFFECTS[4] }, "target", /Item "missing"/],
    [{ ...ALL_EFFECTS[5] }, "knownBy", /knownBy/],
    [{ ...ALL_EFFECTS[10] }, "npcId", /NPC "missing"/],
  ];
  for (const [valid, field, message] of cases) {
    const apply = (effect) => {
      const parsed = engine.parseNarratorResponse({
        narrative: "x",
        effects: [effect],
      });
      return engine.applyEffects(makeGame(), makeState(), parsed.effects);
    };
    assert.doesNotThrow(() => apply(valid), valid.type);
    assert.throws(
      () =>
        apply({
          ...valid,
          [field]: field === "knownBy" ? ["missing"] : "missing",
        }),
      message,
      `${valid.type}.${field}`,
    );
  }
});

test("parseNarratorResponse rejects check request payloads", () => {
  assert.throws(
    () =>
      engine.parseNarratorResponse({
        requiresCheck: true,
        attribute: "str",
        difficulty: 7,
      }),
    engine.EngineError,
  );
  assert.throws(
    () =>
      engine.parseNarratorResponse({ narrative: "x", requiresCheck: false }),
    /requiresCheck/,
  );
  assert.throws(
    () =>
      engine.parseNarratorResponse({
        narrative: "x",
        check_request: { attribute: "str", difficulty: 7 },
      }),
    /check_request/,
  );
});

test("parseNarratorResponse rejects unknown fields and non-object input", () => {
  assert.throws(
    () => engine.parseNarratorResponse({ narrative: "x", type: "narrative" }),
    /type/,
  );
  assert.throws(
    () =>
      engine.parseNarratorResponse({
        narrative: "x",
        effects: [{ type: "REMOVE_FACT", target: "fact-1", extra: 1 }],
      }),
    /extra/,
  );
  assert.throws(
    () =>
      engine.parseNarratorResponse({
        narrative: "x",
        world: { location: "Kafe", map: "x" },
      }),
    /map/,
  );
  assert.throws(
    () =>
      engine.parseNarratorResponse({
        narrative: "x",
        choices: [{ id: "a", label: "A", hint: "x" }],
      }),
    /hint/,
  );
  assert.throws(() => engine.parseNarratorResponse("halo"), engine.EngineError);
  assert.throws(() => engine.parseNarratorResponse(null), engine.EngineError);
  assert.throws(() => engine.parseNarratorResponse([]), engine.EngineError);
  assert.throws(
    () => engine.parseNarratorResponse({ effects: [] }),
    /narrative/,
  );
  assert.throws(
    () => engine.parseNarratorResponse({ narrative: "   " }),
    /narrative/,
  );
});

test("parseNarratorResponse rejects malformed effects on opening responses", () => {
  assert.throws(
    () =>
      engine.parseNarratorResponse({
        narrative: "Pagi yang tenang.",
        effects: [{ type: "REGISTER_ITEM", id: "item-surat", name: "Surat" }],
      }),
    engine.EngineError,
  );
});

test("parseNarratorResponse enforces choice limits and unique ids", () => {
  const parse = (choices) =>
    engine.parseNarratorResponse({ narrative: "x", choices });

  const distinct = parse([
    { id: "a", label: "A" },
    { id: "b", label: "B" },
  ]);
  assert.equal(distinct.choices.length, 2);
  assert.deepEqual(parse([]).choices, []);
  assert.throws(
    () =>
      parse([
        { id: "a", label: "A" },
        { id: " a ", label: "B" },
      ]),
    /unique/,
  );
  const tooMany = Array(4).fill({ id: "a", label: "A" });
  assert.throws(() => parse(tooMany), engine.EngineError);
  assert.throws(() => parse([{ id: "a", label: " " }]), engine.EngineError);
  assert.throws(() => parse([{ id: "", label: "A" }]), engine.EngineError);
});

test("narrator response schema keeps every strict-output field required", async () => {
  const { NarratorResponseSchema } = await server.ssrLoadModule(
    "/shared/narrator-response.ts",
  );
  const { toJSONSchema } = await import("zod/v4/core");
  const schema = toJSONSchema(NarratorResponseSchema, {
    target: "draft-7",
    io: "input",
  });
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, [
    "narrative",
    "effects",
    "world",
    "choices",
    "questProposal",
    "questIntent",
  ]);
  assert.equal(schema.properties.effects.items.oneOf.length, 14);
  const lifecycleEffect = schema.properties.effects.items.oneOf.find(
    (option) => option.properties.type.const === "NPC_LIFECYCLE_CHANGE",
  );
  assert.deepEqual(lifecycleEffect.properties.transition.enum, [
    "ALIVE_TO_DEAD",
    "DEAD_TO_ALIVE",
  ]);
  const registered = schema.properties.effects.items.oneOf.find(
    (option) => option.properties.type.const === "REGISTER_ITEM",
  );
  assert.equal(registered.properties.effects.items.oneOf.length, 11);
  const assertRequiredObjectFields = (value) => {
    if (!value || typeof value !== "object") return;
    if (value.type === "object" && value.properties) {
      assert.equal(value.additionalProperties, false);
      assert.deepEqual(
        [...value.required].sort(),
        Object.keys(value.properties).sort(),
      );
    }
    for (const child of Object.values(value)) {
      if (Array.isArray(child)) child.forEach(assertRequiredObjectFields);
      else assertRequiredObjectFields(child);
    }
  };
  assertRequiredObjectFields(schema);
});

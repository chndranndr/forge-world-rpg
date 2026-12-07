import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

let server;
let compiler;
let questDomain;

test.before(async () => {
  server = await createServer({
    server: { port: 0, open: false, hmr: false, ws: false },
  });
  await server.listen();
  [compiler, questDomain] = await Promise.all([
    server.ssrLoadModule("/server/quest-proposals.ts"),
    server.ssrLoadModule("/shared/quest-domain.ts"),
  ]);
});

test.after(async () => {
  await server?.close();
});

function makeWorldMap() {
  return {
    locations: [
      { id: "harbor", name: "Harbor", aliases: ["Docks"], npcIds: ["aiko"] },
      {
        id: "lighthouse",
        name: "Lighthouse",
        aliases: ["Light house"],
        npcIds: ["bo"],
      },
      {
        id: "vault",
        name: "Vault",
        aliases: [],
        npcIds: [],
        requiredFlag: "vault-open",
      },
      { id: "remote", name: "Remote", aliases: [], npcIds: [] },
    ],
    connections: [
      { fromId: "harbor", toId: "lighthouse" },
      { fromId: "lighthouse", toId: "vault", blockedByFlag: "door-locked" },
    ],
    flags: {
      "lantern-found": false,
      "door-locked": true,
      "vault-open": false,
    },
  };
}

function makeGame() {
  return {
    id: "game-1",
    title: "Harbor story",
    scenario: {
      setting: "A harbor town.",
      startingSituation: "The tide is low.",
    },
    attributes: [
      { id: "charm", name: "Charm", min: 0, max: 10, defaultValue: 5 },
    ],
    resources: [{ id: "yen", name: "Yen", min: 0, max: 100, initialValue: 20 }],
    relationships: [
      { id: "trust", name: "Trust", min: -5, max: 5, defaultValue: 0 },
    ],
    items: [
      {
        id: "lantern",
        name: "Lantern",
        stackable: false,
        consumable: false,
        effects: [],
        tags: [],
      },
    ],
    player: { name: "Ren", attributes: {}, resources: {} },
    npcs: [
      {
        id: "aiko",
        name: "Aiko",
        personality: [],
        goals: [],
        privateKnowledge: [],
        initialRelationships: { trust: 0 },
      },
      {
        id: "bo",
        name: "Bo",
        personality: [],
        goals: [],
        privateKnowledge: [],
        initialRelationships: { trust: 0 },
      },
      {
        id: "mori",
        name: "Mori",
        personality: [],
        goals: [],
        privateKnowledge: [],
        initialRelationships: { trust: 0 },
      },
    ],
    startingInventory: [],
    worldMap: {
      locations: [
        { id: "harbor", name: "Old Harbor", aliases: [], npcIds: ["aiko"] },
      ],
      connections: [],
      flags: {},
    },
    updatedAt: "2026-10-29T00:00:00.000Z",
  };
}

function makeState() {
  return {
    attributes: { charm: 5 },
    resources: { yen: 20 },
    inventory: [],
    relationships: [
      { npcId: "aiko", values: { trust: 0 } },
      { npcId: "bo", values: { trust: 0 } },
      { npcId: "mori", values: { trust: 0 } },
    ],
    facts: [
      {
        id: "fact-lantern",
        text: "Aiko saw the lantern.",
        visibility: "public",
        knownBy: ["player", "aiko"],
        createdAt: "2026-10-29T00:00:00.000Z",
        source: "story",
      },
      {
        id: "fact-secret",
        text: "Mori hid the key.",
        visibility: "private",
        knownBy: ["player"],
        createdAt: "2026-10-29T00:00:00.000Z",
        source: "story",
      },
      {
        id: "fact-npc-only",
        text: "Aiko knows where Mori hid the key.",
        visibility: "private",
        knownBy: ["aiko"],
        createdAt: "2026-10-29T00:00:00.000Z",
        source: "story",
      },
    ],
    world: {
      location: "Harbor",
      locationId: "harbor",
      time: "Evening",
      scene: "The docks are quiet.",
      activeCharacters: ["player", "aiko"],
      flags: {
        "lantern-found": false,
        "door-locked": true,
        "vault-open": false,
      },
      npcPresence: {},
    },
  };
}

const EVIDENCE = {
  playerAction: "I ask Aiko about the lost lantern.",
  narrative: "Aiko frowns. The lantern vanished near the lighthouse.",
};

function makeCandidate(
  condition = { kind: "location", locationName: "Lighthouse" },
) {
  return {
    title: "Find the lantern",
    grounds: ["I ask Aiko about the lost lantern"],
    description: null,
    stages: [
      {
        title: "Search the harbor",
        objectives: [{ description: "Follow the lead.", condition }],
      },
      {
        title: "Confirm the story",
        objectives: [
          {
            description: "Find the lantern.",
            condition: {
              kind: "item_quantity",
              itemName: "Lantern",
              operator: "gte",
              quantity: 1,
            },
          },
        ],
      },
    ],
  };
}

function compile(candidate, overrides = {}) {
  const game = overrides.game ?? makeGame();
  const state = overrides.state ?? makeState();
  const worldMap = overrides.worldMap ?? makeWorldMap();
  return compiler.compileQuestProposal(candidate, {
    game,
    state,
    worldMap,
    ...(Object.hasOwn(overrides, "proposerNpcId")
      ? { proposerNpcId: overrides.proposerNpcId }
      : { proposerNpcId: "aiko" }),
    eventId: overrides.eventId ?? "run-quest-proposal-1",
    evidence: overrides.evidence ?? EVIDENCE,
    ...(overrides.questIds === undefined
      ? {}
      : { questIds: overrides.questIds }),
  });
}

function assertQuestError(code, action) {
  assert.throws(action, (error) => error?.code === code);
}

test("mapless explicit absence disqualifies a quest giver", () => {
  const game = makeGame();
  delete game.worldMap;
  const state = makeState();
  const candidate = makeCandidate({
    kind: "resource",
    targetName: "Yen",
    operator: "gte",
    value: 10,
  });
  const options = {
    game,
    state,
    worldMap: undefined,
    proposerNpcId: "aiko",
    eventId: "mapless-proposal",
    evidence: EVIDENCE,
  };
  for (const presence of ["absent", { present: false }]) {
    state.world.npcPresence = { aiko: presence };
    assertQuestError("NPC_UNAVAILABLE", () =>
      compiler.compileQuestProposal(candidate, options),
    );
  }
  state.world.npcPresence = {};
  assert.equal(
    compiler.compileQuestProposal(candidate, options).issuerNpcId,
    "aiko",
  );
});

test("proposal queue and active limits apply only to proposed quests", () => {
  const definitions = Array.from({ length: 9 }, (_, i) => ({
    ...compile(makeCandidate(), { eventId: `proposal-${i}` }),
    provenance: {
      kind: "proposal",
      sourceEventId: `proposal-${i}`,
      sequence: i + 1,
    },
  }));
  const state = {
    definitions,
    progress: definitions.map(({ id }) => ({
      questId: id,
      status: "available",
    })),
  };
  const candidate = compile(
    makeCandidate({ kind: "location", locationName: "Harbor" }),
  );
  state.progress[8].status = "completed";
  assertQuestError("PROPOSAL_LIMIT", () =>
    compiler.assertProposalAllowed(state, candidate),
  );
  state.progress[7].status = "completed";
  assert.doesNotThrow(() => compiler.assertProposalAllowed(state, candidate));

  state.progress.forEach((entry, index) => {
    entry.status = index < 4 ? "active" : "available";
  });
  assertQuestError("PROPOSAL_LIMIT", () =>
    compiler.assertProposalCommandAllowed(state, {
      type: "accept",
      questId: definitions[4].id,
    }),
  );
  assert.doesNotThrow(() =>
    compiler.assertProposalCommandAllowed(state, {
      type: "switch_side",
      fromQuestId: definitions[0].id,
      toQuestId: definitions[4].id,
    }),
  );
  state.progress[3].status = "completed";
  assert.doesNotThrow(() =>
    compiler.assertProposalCommandAllowed(state, {
      type: "accept",
      questId: definitions[4].id,
    }),
  );
});

test("repetition uses canonical issuer and ordered objective conditions, not prose or generated IDs", () => {
  const first = compile(makeCandidate());
  const session = {
    definitions: [
      {
        ...first,
        provenance: { kind: "proposal", sourceEventId: "first", sequence: 1 },
      },
    ],
    progress: [{ questId: first.id, status: "completed" }],
  };
  const repeated = makeCandidate({
    kind: "location",
    locationName: "Light house",
  });
  repeated.title = "A different title";
  repeated.stages[0].objectives[0].description = "Different wording.";
  repeated.grounds = ["about the lost lantern", "vanished near the lighthouse"];
  assertQuestError("PROPOSAL_DUPLICATE", () =>
    compiler.assertProposalAllowed(
      session,
      compile(repeated, { eventId: "second" }),
    ),
  );
  assert.doesNotThrow(() =>
    compiler.assertProposalAllowed(
      session,
      compile(makeCandidate({ kind: "location", locationName: "Harbor" }), {
        eventId: "third",
      }),
    ),
  );
  assert.doesNotThrow(() =>
    compiler.assertProposalAllowed(
      session,
      compile(repeated, { eventId: "fourth", proposerNpcId: undefined }),
    ),
  );
});
test("compiler resolves pinned references and creates stable server-owned definition IDs", () => {
  const candidate = makeCandidate();
  const first = compile(candidate);
  const second = compile(candidate);

  assert.deepEqual(first, second);
  assert.match(first.id, /^quest-[a-f0-9]{64}$/u);
  assert.equal(first.issuerNpcId, "aiko");
  assert.equal(
    first.stages[0].objectives[0].condition.locationId,
    "lighthouse",
  );
  assert.equal(first.stages[1].requires.stageIds[0], first.stages[0].id);
  assert.deepEqual(first.completion, {
    mode: "all",
    stageIds: first.stages.map((stage) => stage.id),
  });
  assert.deepEqual(first.rewards, []);
  assert.deepEqual(first.consequences, { failure: [], abandon: [] });
  assert.equal(Object.hasOwn(first, "provenance"), false);
  assert.equal(Object.hasOwn(first, "progress"), false);
});

test("compiler resolves every supported condition to canonical IDs", () => {
  const cases = [
    [
      { kind: "flag", flagName: "lantern-found", equals: true },
      { kind: "flag", flagId: "lantern-found", equals: true },
    ],
    [
      { kind: "location", locationName: "Light house" },
      { kind: "location", locationId: "lighthouse" },
    ],
    [
      { kind: "npc_presence", npcName: "Bo", present: true },
      { kind: "npc_presence", npcId: "bo", present: true },
    ],
    [
      { kind: "npc_lifecycle", npcName: "Aiko", status: "dead" },
      { kind: "npc_lifecycle", npcId: "aiko", status: "dead" },
    ],
    [
      {
        kind: "npc_lifecycle_changed",
        npcName: "Aiko",
        from: "alive",
        to: "dead",
      },
      {
        kind: "npc_lifecycle_changed",
        npcId: "aiko",
        from: "alive",
        to: "dead",
      },
    ],
    [
      { kind: "attribute", targetName: "Charm", operator: "gte", value: 6 },
      { kind: "attribute", id: "charm", operator: "gte", value: 6 },
    ],
    [
      { kind: "resource", targetName: "Yen", operator: "lte", value: 30 },
      { kind: "resource", id: "yen", operator: "lte", value: 30 },
    ],
    [
      {
        kind: "relationship",
        npcName: "Aiko",
        relationshipName: "Trust",
        operator: "gte",
        value: 1,
      },
      {
        kind: "relationship",
        npcId: "aiko",
        relationshipId: "trust",
        operator: "gte",
        value: 1,
      },
    ],
    [
      {
        kind: "item_quantity",
        itemName: "Lantern",
        operator: "gte",
        quantity: 1,
      },
      {
        kind: "item_quantity",
        itemId: "lantern",
        operator: "gte",
        quantity: 1,
      },
    ],
    [
      { kind: "fact", factText: "Aiko saw the lantern.", present: true },
      { kind: "fact", factId: "fact-lantern", present: true },
    ],
  ];

  for (const [input, expected] of cases) {
    const draft = compile(makeCandidate(input));
    assert.deepEqual(draft.stages[0].objectives[0].condition, expected);
  }
});
test("player-origin proposals use public and player-known facts only", () => {
  const publicQuest = compile(
    makeCandidate({
      kind: "fact",
      factText: "Aiko saw the lantern.",
      present: true,
    }),
    { proposerNpcId: undefined },
  );
  assert.equal(Object.hasOwn(publicQuest, "issuerNpcId"), false);
  assert.deepEqual(publicQuest.stages[0].objectives[0].condition, {
    kind: "fact",
    factId: "fact-lantern",
    present: true,
  });

  const playerKnownQuest = compile(
    makeCandidate({
      kind: "fact",
      factText: "Mori hid the key.",
      present: true,
    }),
    { proposerNpcId: undefined },
  );
  assert.equal(
    playerKnownQuest.stages[0].objectives[0].condition.factId,
    "fact-secret",
  );
  assertQuestError("INVALID_REFERENCE", () =>
    compile(
      makeCandidate({
        kind: "fact",
        factText: "Aiko knows where Mori hid the key.",
        present: true,
      }),
      { proposerNpcId: undefined },
    ),
  );
  assert.equal(
    compile(
      makeCandidate({
        kind: "fact",
        factText: "Aiko knows where Mori hid the key.",
        present: true,
      }),
    ).stages[0].objectives[0].condition.factId,
    "fact-npc-only",
  );
});

test("database proposal parsing adds only canonical event provenance", () => {
  const game = makeGame();
  const worldMap = makeWorldMap();
  const state = makeState();
  const eventId = "run-quest-proposal-1";
  const draft = compiler.compileQuestProposal(makeCandidate(), {
    game,
    state,
    worldMap,
    proposerNpcId: "aiko",
    eventId,
    evidence: EVIDENCE,
  });
  const runtime = questDomain.createQuestRuntimeContext({
    sessionId: "session-1",
    sequence: 4,
    turnCount: 2,
    game: { ...game, worldMap },
    state,
  });
  const definition = questDomain.parseQuestProposal(
    draft,
    { eventId, sequence: 4, proposerNpcId: "aiko" },
    runtime,
  );

  assert.equal(definition.provenance.kind, "proposal");
  assert.equal(definition.provenance.sourceEventId, eventId);
  assert.equal(definition.provenance.sequence, 4);
  assert.equal(definition.provenance.proposerNpcId, "aiko");
  assert.deepEqual(definition.provenance.grounds, [
    { source: "player_action", quote: "I ask Aiko about the lost lantern" },
  ]);
  assert.equal(Object.hasOwn(definition, "grounds"), false);
  assert.equal(definition.issuerNpcId, "aiko");
});

test("proposals must cite the committed player action of their turn", () => {
  const fabricated = makeCandidate();
  fabricated.grounds = ["I swear to rob the harbor bank"];
  assertQuestError("UNGROUNDED_PROPOSAL", () => compile(fabricated));

  const narrativeOnly = makeCandidate();
  narrativeOnly.grounds = ["The lantern vanished near the lighthouse"];
  assertQuestError("UNGROUNDED_PROPOSAL", () => compile(narrativeOnly));

  const withNarrative = makeCandidate();
  withNarrative.grounds = [
    "about the lost lantern",
    "vanished near the lighthouse",
  ];
  assert.deepEqual(compile(withNarrative).grounds, [
    { source: "player_action", quote: "about the lost lantern" },
    { source: "narrative", quote: "vanished near the lighthouse" },
  ]);

  // The same quote is not evidence for a different turn.
  assertQuestError("UNGROUNDED_PROPOSAL", () =>
    compile(makeCandidate(), {
      evidence: { playerAction: "I rest by the fire.", narrative: "Quiet." },
    }),
  );
});

test("legacy proposal provenance without grounds still parses", () => {
  const game = makeGame();
  const worldMap = makeWorldMap();
  const draft = compile(makeCandidate());
  delete draft.grounds;
  const definition = questDomain.parseQuestProposal(
    draft,
    { eventId: "run-quest-proposal-1", sequence: 4, proposerNpcId: "aiko" },
    questDomain.createQuestRuntimeContext({
      sessionId: "session-1",
      sequence: 4,
      turnCount: 2,
      game: { ...game, worldMap },
      state: makeState(),
    }),
  );
  assert.equal(Object.hasOwn(definition.provenance, "grounds"), false);
});

test("compiler rejects unknown and ambiguous references", () => {
  assertQuestError("INVALID_REFERENCE", () =>
    compile(
      makeCandidate({
        kind: "attribute",
        targetName: "Wisdom",
        operator: "gte",
        value: 1,
      }),
    ),
  );

  const ambiguousMap = makeWorldMap();
  ambiguousMap.locations.push({
    id: "harbor-2",
    name: "Harbor",
    aliases: [],
    npcIds: [],
  });
  assertQuestError("AMBIGUOUS_REFERENCE", () =>
    compile(makeCandidate({ kind: "location", locationName: "Harbor" }), {
      worldMap: ambiguousMap,
    }),
  );
});

test("compiler rejects unreachable and unsatisfiable references", () => {
  assertQuestError("UNREACHABLE_REFERENCE", () =>
    compile(makeCandidate({ kind: "location", locationName: "Vault" })),
  );
  assertQuestError("UNREACHABLE_REFERENCE", () =>
    compile(
      makeCandidate({ kind: "npc_presence", npcName: "Mori", present: true }),
    ),
  );
  assertQuestError("UNSATISFIABLE_CONDITION", () =>
    compile(
      makeCandidate({
        kind: "attribute",
        targetName: "Charm",
        operator: "gte",
        value: 11,
      }),
    ),
  );
  assertQuestError("INVALID_REFERENCE", () =>
    compile(
      makeCandidate({
        kind: "fact",
        factText: "Mori hid the key.",
        present: true,
      }),
    ),
  );
});

test("explicit NPC absence overrides authored map presence", () => {
  const state = makeState();
  state.world.npcPresence.bo = "absent";
  assertQuestError("UNREACHABLE_REFERENCE", () =>
    compile(
      makeCandidate({ kind: "npc_presence", npcName: "Bo", present: true }),
      { state },
    ),
  );
  const absent = compile(
    makeCandidate({ kind: "npc_presence", npcName: "Bo", present: false }),
    { state },
  );
  assert.equal(absent.stages[0].objectives[0].condition.present, false);
});

test("dead NPCs are excluded from proposal speakers and present targets", () => {
  const deadSpeaker = makeState();
  deadSpeaker.world.npcLifecycle = { aiko: "dead" };
  assertQuestError("NPC_UNAVAILABLE", () =>
    compile(makeCandidate(), { state: deadSpeaker }),
  );

  const deadTarget = makeState();
  deadTarget.world.npcLifecycle = { bo: "dead" };
  assertQuestError("UNREACHABLE_REFERENCE", () =>
    compile(
      makeCandidate({
        kind: "npc_presence",
        npcName: "Bo",
        present: true,
      }),
      { state: deadTarget },
    ),
  );
});

test("compiler rejects unavailable issuer and unsupported event conditions", () => {
  assertQuestError("NPC_UNAVAILABLE", () =>
    compile(makeCandidate(), { proposerNpcId: "bo" }),
  );
  for (const condition of [
    { kind: "signal", signalId: "forged-signal" },
    { kind: "dialogue_with_npc", npcName: "Aiko" },
  ]) {
    assertQuestError("INVALID_PROPOSAL", () =>
      compile(makeCandidate(condition)),
    );
  }
});

test("compiler rejects generated quest IDs that collide with session IDs", () => {
  const first = compile(makeCandidate());
  assertQuestError("ID_COLLISION", () =>
    compile(makeCandidate(), { questIds: [first.id] }),
  );
});

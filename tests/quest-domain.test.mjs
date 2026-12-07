import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

let server;
let domain;

test.before(async () => {
  server = await createServer({
    server: { port: 0, open: false, hmr: false, ws: false },
  });
  await server.listen();
  domain = await server.ssrLoadModule("/shared/quest-domain.ts");
});

test.after(async () => {
  await server.close();
});

function game() {
  return {
    attributes: [{ id: "courage" }],
    resources: [{ id: "health" }],
    relationships: [{ id: "trust" }],
    items: [{ id: "key" }],
    npcs: [{ id: "guide" }, { id: "captain" }],
    worldMap: {
      locations: [
        { id: "village", npcIds: ["guide"] },
        { id: "harbor", npcIds: ["captain"] },
      ],
      flags: {
        gate_open: false,
        found_clue: false,
        branch_a: false,
        branch_b: false,
      },
    },
  };
}

function state(overrides = {}) {
  return {
    attributes: { courage: 0 },
    resources: { health: 10 },
    inventory: [],
    relationships: [
      { npcId: "guide", values: { trust: 0 } },
      { npcId: "captain", values: { trust: 0 } },
    ],
    facts: [],
    world: {
      location: "Village",
      time: "",
      scene: "",
      locationId: "village",
      activeCharacters: ["player", "guide"],
      flags: {
        gate_open: false,
        found_clue: false,
        branch_a: false,
        branch_b: false,
      },
    },
    ...overrides,
  };
}

function context(
  sequence,
  stateOverrides = {},
  activeCharacters,
  turnCount = sequence,
) {
  const sessionState = state({
    ...stateOverrides,
    world: {
      ...state().world,
      ...(stateOverrides.world ?? {}),
      ...(activeCharacters === undefined ? {} : { activeCharacters }),
    },
  });
  return domain.createQuestRuntimeContext({
    sessionId: "session-1",
    sequence,
    turnCount,
    game: game(),
    state: sessionState,
  });
}

function objective(id, condition) {
  return { id, description: `Complete ${id}`, condition };
}

function definition(id, overrides = {}) {
  return {
    version: 1,
    revision: 1,
    id,
    title: `Quest ${id}`,
    provenance: { kind: "authored", sourceId: "game-definition" },
    prerequisites: [],
    excludesQuestIds: [],
    stages: [
      {
        id: "finish",
        title: "Finish",
        objectives: [
          objective("goal", {
            kind: "flag",
            flagId: "gate_open",
            equals: true,
          }),
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["finish"] },
    rewards: [],
    consequences: { failure: [], abandon: [] },
    ...overrides,
  };
}

function catalog(...quests) {
  return { version: 1, revision: 1, quests };
}

function startSession(quests = [], sequence = 0, initialState = {}) {
  const ctx = context(sequence, initialState);
  return {
    ctx,
    session: domain.createQuestSessionState({
      sessionId: "session-1",
      catalog: catalog(...quests),
      context: ctx,
    }),
  };
}

function progress(session, questId) {
  const result = session.progress.find((entry) => entry.questId === questId);
  assert.ok(result, `missing progress for ${questId}`);
  return result;
}

function apply(session, type, eventId, sequence, ctx, extra = {}) {
  const source = {
    state_committed: "canonical-state",
    command: "player",
    proposal: "validated-proposal",
    dialogue_committed: "canonical-dialogue",
    signal_committed: "trusted-signal",
    npc_lifecycle_changed: "canonical-state",
  }[type];
  return domain.reduceQuestSession(
    session,
    {
      type,
      source,
      eventId,
      sequence,
      turnCount: ctx.turnCount,
      ...extra,
    },
    ctx,
  );
}

test("validates bounded definitions, references, and available NPC proposals", () => {
  const ctx = context(0);
  const valid = definition("deliver", {
    issuerNpcId: "guide",
    deadline: { turns: 5 },
    rewards: [{ type: "item", itemId: "key", operation: "add", quantity: 1 }],
  });
  assert.equal(
    domain.parseQuestDefinition(valid, ctx.references).id,
    "deliver",
  );

  assert.throws(
    () =>
      domain.parseQuestDefinition(
        definition("bad", {
          stages: [
            {
              id: "finish",
              title: "Finish",
              objectives: [
                objective("goal", { kind: "location", locationId: "unknown" }),
              ],
            },
          ],
        }),
        ctx.references,
      ),
    (error) => error.code === "INVALID_REFERENCE",
  );
  assert.throws(
    () =>
      domain.parseQuestDefinition(
        definition("too-many", {
          stages: Array.from(
            { length: domain.MAX_STAGES_PER_QUEST + 1 },
            (_, index) => ({
              id: `stage-${index}`,
              title: `Stage ${index}`,
              objectives: [
                objective(`obj-${index}`, { kind: "signal", signalId: "done" }),
              ],
            }),
          ),
          completion: { mode: "all", stageIds: ["stage-0"] },
        }),
        ctx.references,
      ),
    (error) => error.code === "INVALID_SHAPE",
  );

  const proposal = definition("offered", { issuerNpcId: "guide" });
  delete proposal.provenance;
  assert.deepEqual(
    domain.parseQuestProposal(
      proposal,
      { eventId: "proposal-1", sequence: 0, proposerNpcId: "guide" },
      ctx,
    ).provenance,
    {
      kind: "proposal",
      sourceEventId: "proposal-1",
      sequence: 0,
      proposerNpcId: "guide",
    },
  );
  const playerProposal = definition("player-offered");
  delete playerProposal.provenance;
  const anchoredPlayerProposal = domain.parseQuestProposal(
    playerProposal,
    {
      eventId: "player-proposal",
      sequence: 0,
      actionEventId: "player-action",
    },
    ctx,
  );
  assert.deepEqual(anchoredPlayerProposal.provenance, {
    kind: "proposal",
    sourceEventId: "player-proposal",
    sequence: 0,
    actionEventId: "player-action",
  });
  assert.equal(Object.hasOwn(anchoredPlayerProposal, "issuerNpcId"), false);
  const legacyStateEvent = domain.parseQuestEventRecord(
    {
      type: "state_committed",
      source: "canonical-state",
      eventId: "legacy-state",
      sequence: 1,
      turnCount: 1,
    },
    ctx.references,
  );
  assert.equal(legacyStateEvent.type, "state_committed");
  assert.equal(legacyStateEvent.npcLifecycleCoverage, undefined);
  const coveredStateEvent = domain.parseQuestEventRecord(
    {
      type: "state_committed",
      source: "canonical-state",
      eventId: "covered-state",
      sequence: 2,
      turnCount: 1,
      playerMessageId: "player-message",
      npcLifecycleCoverage: "complete",
    },
    ctx.references,
  );
  assert.equal(coveredStateEvent.type, "state_committed");
  assert.equal(coveredStateEvent.playerMessageId, "player-message");
  assert.equal(coveredStateEvent.npcLifecycleCoverage, "complete");
  const lifecycleEvent = domain.parseQuestEventRecord(
    {
      type: "npc_lifecycle_changed",
      source: "canonical-state",
      eventId: "lifecycle-event",
      sequence: 3,
      turnCount: 1,
      parentEventId: "covered-state",
      effectIndex: 2,
      npcId: "guide",
      from: "alive",
      to: "dead",
    },
    ctx.references,
  );
  assert.equal(lifecycleEvent.type, "npc_lifecycle_changed");
  assert.equal(lifecycleEvent.effectIndex, 2);
  const proposalRecord = domain.parseQuestEventRecord(
    {
      type: "proposal",
      source: "validated-proposal",
      eventId: "player-proposal",
      sequence: 4,
      turnCount: 1,
      definition: {
        ...anchoredPlayerProposal,
        provenance: {
          ...anchoredPlayerProposal.provenance,
          sequence: 4,
        },
      },
    },
    ctx.references,
  );
  assert.equal(proposalRecord.type, "proposal");
  assert.equal(
    proposalRecord.definition.provenance.actionEventId,
    "player-action",
  );
  assert.throws(
    () =>
      domain.parseQuestProposal(
        proposal,
        { eventId: "proposal-2", sequence: 0, proposerNpcId: "captain" },
        ctx,
      ),
    (error) => error.code === "NPC_UNAVAILABLE",
  );
  const unavailableIssuer = definition("missing-issuer");
  delete unavailableIssuer.provenance;
  unavailableIssuer.issuerNpcId = "captain";
  assert.throws(
    () =>
      domain.parseQuestProposal(
        unavailableIssuer,
        { eventId: "proposal-3", sequence: 0, proposerNpcId: "captain" },
        ctx,
      ),
    (error) => error.code === "NPC_UNAVAILABLE",
  );
  const { session: empty } = startSession([]);
  const added = apply(empty, "proposal", "proposal-event", 1, context(1), {
    definition: proposal,
    proposerNpcId: "guide",
  });
  assert.equal(added.eventRecord.type, "proposal");
  assert.equal(
    added.session.definitions[0].provenance.sourceEventId,
    "proposal-event",
  );
  assert.equal(progress(added.session, "offered").status, "available");
});

test("canonical state and trusted events drive objective completion and once-only rewards", () => {
  const quest = definition("open-gate", {
    rewards: [
      { type: "resource", targetId: "health", operation: "add", value: 2 },
    ],
  });
  const { session: initial } = startSession([quest]);
  assert.equal(progress(initial, "open-gate").status, "available");

  const accepted = apply(initial, "command", "accept-1", 1, context(1), {
    command: {
      type: "accept",
      questId: "open-gate",
      utterance: "I accept the work.",
    },
  }).session;
  assert.equal(progress(accepted, "open-gate").status, "active");

  const dialogueOnly = apply(
    accepted,
    "state_committed",
    "turn-2",
    2,
    context(2),
  ).session;
  assert.equal(progress(dialogueOnly, "open-gate").status, "active");
  assert.equal(
    progress(dialogueOnly, "open-gate").stages[0].objectives[0].complete,
    false,
  );

  const completed = apply(
    dialogueOnly,
    "state_committed",
    "turn-3",
    3,
    context(3, {
      world: {
        flags: {
          gate_open: true,
          found_clue: false,
          branch_a: false,
          branch_b: false,
        },
      },
    }),
  );
  assert.equal(progress(completed.session, "open-gate").status, "completed");
  assert.equal(completed.eventRecord.eventId, "turn-3");
  assert.equal(completed.outboxRecords.length, 1);
  assert.equal(completed.outboxRecords[0].kind, "reward");
  assert.deepEqual(completed.outboxRecords[0].effects, quest.rewards);

  const later = apply(
    completed.session,
    "state_committed",
    "turn-4",
    4,
    context(4, {
      world: {
        flags: {
          gate_open: true,
          found_clue: false,
          branch_a: false,
          branch_b: false,
        },
      },
    }),
  );
  assert.equal(later.outboxRecords.length, 0);
  assert.equal(Object.hasOwn(later.session, "eventLog"), false);
});
test("stable lifecycle state and typed transitions advance only matching objectives", () => {
  const quest = definition("lifecycle-objectives", {
    stages: [
      {
        id: "stable-state",
        title: "Confirm the loss",
        objectives: [
          objective("dead", {
            kind: "npc_lifecycle",
            npcId: "guide",
            status: "dead",
          }),
        ],
      },
      {
        id: "record-transition",
        title: "Record the change",
        requires: { mode: "all", stageIds: ["stable-state"] },
        objectives: [
          objective("death-event", {
            kind: "npc_lifecycle_changed",
            npcId: "guide",
            from: "alive",
            to: "dead",
          }),
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["record-transition"] },
  });
  const { session: initial } = startSession([quest]);
  let current = apply(
    initial,
    "command",
    "accept-lifecycle",
    1,
    context(1, {}, undefined, 0),
    {
      command: { type: "accept", questId: "lifecycle-objectives" },
    },
  ).session;
  const deadState = {
    world: { npcLifecycle: { guide: "dead" } },
  };
  current = apply(
    current,
    "state_committed",
    "life-root",
    2,
    context(2, deadState, undefined, 1),
  ).session;
  let currentProgress = progress(current, "lifecycle-objectives");
  assert.equal(currentProgress.stages[0].objectives[0].complete, true);
  assert.equal(currentProgress.stages[1].objectives[0].complete, false);

  current = apply(
    current,
    "npc_lifecycle_changed",
    "wrong-transition",
    3,
    context(3, deadState, undefined, 1),
    {
      parentEventId: "life-root",
      effectIndex: 1,
      npcId: "captain",
      from: "alive",
      to: "dead",
    },
  ).session;
  assert.equal(
    progress(current, "lifecycle-objectives").stages[1].objectives[0].complete,
    false,
  );

  current = apply(
    current,
    "npc_lifecycle_changed",
    "matching-transition",
    4,
    context(4, deadState, undefined, 1),
    {
      parentEventId: "life-root",
      effectIndex: 0,
      npcId: "guide",
      from: "alive",
      to: "dead",
    },
  ).session;
  assert.equal(progress(current, "lifecycle-objectives").status, "completed");
});

test("stage exclusions reject invalid references and choose one competing branch", () => {
  const makeQuest = () =>
    definition("exclusive-branches", {
      stages: [
        {
          id: "a",
          title: "A",
          objectives: [
            objective("a1", { kind: "flag", flagId: "branch_a", equals: true }),
            objective("a2", { kind: "flag", flagId: "branch_b", equals: true }),
          ],
        },
        {
          id: "b",
          title: "B",
          excludesStageIds: ["a"],
          objectives: [
            objective("b", { kind: "flag", flagId: "branch_b", equals: true }),
          ],
        },
        {
          id: "join",
          title: "Join",
          requires: { mode: "any", stageIds: ["a", "b"] },
          objectives: [
            objective("join", {
              kind: "flag",
              flagId: "gate_open",
              equals: true,
            }),
          ],
        },
      ],
      completion: { mode: "all", stageIds: ["join"] },
    });
  for (const invalid of ["missing", "b"]) {
    const quest = makeQuest();
    quest.stages[1].excludesStageIds = [invalid];
    assert.throws(
      () => domain.parseQuestDefinition(quest, context(0).references),
      /stage/i,
    );
  }
  const impossiblePrerequisite = makeQuest();
  impossiblePrerequisite.stages[1].requires = { mode: "all", stageIds: ["a"] };
  assert.throws(
    () =>
      domain.parseQuestDefinition(
        impossiblePrerequisite,
        context(0).references,
      ),
    /incompatible/,
  );
  const impossibleCompletion = makeQuest();
  impossibleCompletion.completion = { mode: "all", stageIds: ["a", "b"] };
  assert.throws(
    () =>
      domain.parseQuestDefinition(impossibleCompletion, context(0).references),
    /incompatible/,
  );
  const transitive = makeQuest();
  transitive.stages[2].requires = { mode: "all", stageIds: ["a", "b"] };
  assert.throws(
    () => domain.parseQuestDefinition(transitive, context(0).references),
    /incompatible/,
  );
  assert.doesNotThrow(() =>
    domain.parseQuestDefinition(makeQuest(), context(0).references),
  );
  const dominated = makeQuest();
  dominated.stages[1].objectives = structuredClone(
    dominated.stages[0].objectives,
  );
  dominated.completion = { mode: "all", stageIds: ["b"] };
  assert.throws(
    () => domain.parseQuestDefinition(dominated, context(0).references),
    /incompatible/,
  );
  dominated.completion = { mode: "any", stageIds: ["a", "b"] };
  assert.doesNotThrow(() =>
    domain.parseQuestDefinition(dominated, context(0).references),
  );
  const { session } = startSession([makeQuest()]);
  let current = apply(session, "command", "accept-exclusive", 1, context(1), {
    command: { type: "accept", questId: "exclusive-branches" },
  }).session;
  const both = context(2, {
    world: {
      flags: {
        gate_open: false,
        found_clue: false,
        branch_a: true,
        branch_b: true,
      },
    },
  });
  current = apply(current, "state_committed", "both-branches", 2, both).session;
  assert.deepEqual(
    progress(current, "exclusive-branches").stages.map((stage) => stage.status),
    ["completed", "skipped", "active"],
  );
  current = apply(
    current,
    "state_committed",
    "later-branches",
    3,
    context(3, {
      world: {
        flags: {
          gate_open: false,
          found_clue: false,
          branch_a: true,
          branch_b: true,
        },
      },
    }),
  ).session;
  assert.deepEqual(
    progress(current, "exclusive-branches").stages.map((stage) => stage.status),
    ["completed", "skipped", "active"],
  );
  const malformed = structuredClone(current);
  const skipped = malformed.progress[0].stages[1];
  skipped.status = "completed";
  skipped.completedAtSequence = 2;
  skipped.objectives[0].complete = true;
  skipped.objectives[0].completedAtSequence = 2;
  assert.throws(
    () => domain.parseQuestSessionState(malformed, context(3).references),
    /excluded stages/,
  );
  skipped.status = "active";
  delete skipped.completedAtSequence;
  assert.throws(
    () => domain.parseQuestSessionState(malformed, context(3).references),
    /excluded stages/,
  );
});

test("supports reconvergent all/any stage gates using canonical state", () => {
  for (const mode of ["any", "all"]) {
    const quest = definition(`branch-${mode}`, {
      stages: [
        {
          id: "root",
          title: "Find the route",
          objectives: [
            objective("route", {
              kind: "flag",
              flagId: "found_clue",
              equals: true,
            }),
          ],
        },
        {
          id: "branch-a",
          title: "Ask the guide",
          requires: { mode: "all", stageIds: ["root"] },
          objectives: [
            objective("a", { kind: "flag", flagId: "branch_a", equals: true }),
          ],
        },
        {
          id: "branch-b",
          title: "Ask the captain",
          requires: { mode: "all", stageIds: ["root"] },
          objectives: [
            objective("b", { kind: "flag", flagId: "branch_b", equals: true }),
          ],
        },
        {
          id: "join",
          title: "Meet at the harbor",
          requires: { mode, stageIds: ["branch-a", "branch-b"] },
          objectives: [
            objective("meet", { kind: "location", locationId: "harbor" }),
          ],
        },
      ],
      completion: { mode: "all", stageIds: ["join"] },
    });
    const { session } = startSession([quest]);
    let current = apply(session, "command", `accept-${mode}`, 1, context(1), {
      command: { type: "accept", questId: `branch-${mode}` },
    }).session;
    current = apply(
      current,
      "state_committed",
      `root-${mode}`,
      2,
      context(2, {
        world: {
          flags: {
            gate_open: false,
            found_clue: true,
            branch_a: false,
            branch_b: false,
          },
        },
      }),
    ).session;
    assert.equal(
      progress(current, `branch-${mode}`).stages[1].status,
      "active",
    );
    assert.equal(
      progress(current, `branch-${mode}`).stages[2].status,
      "active",
    );

    current = apply(
      current,
      "state_committed",
      `a-${mode}`,
      3,
      context(3, {
        world: {
          flags: {
            gate_open: false,
            found_clue: true,
            branch_a: true,
            branch_b: false,
          },
        },
      }),
    ).session;
    if (mode === "any") {
      assert.equal(
        progress(current, `branch-${mode}`).stages[3].status,
        "active",
      );
      current = apply(
        current,
        "state_committed",
        `join-${mode}`,
        4,
        context(4, {
          world: {
            locationId: "harbor",
            flags: {
              gate_open: false,
              found_clue: true,
              branch_a: true,
              branch_b: false,
            },
          },
        }),
      ).session;
      assert.equal(progress(current, `branch-${mode}`).status, "completed");
      assert.equal(
        progress(current, `branch-${mode}`).stages[2].status,
        "skipped",
      );
    } else {
      assert.equal(
        progress(current, `branch-${mode}`).stages[3].status,
        "locked",
      );
      current = apply(
        current,
        "state_committed",
        `b-${mode}`,
        4,
        context(4, {
          world: {
            flags: {
              gate_open: false,
              found_clue: true,
              branch_a: true,
              branch_b: true,
            },
          },
        }),
      ).session;
      assert.equal(
        progress(current, `branch-${mode}`).stages[3].status,
        "active",
      );
      current = apply(
        current,
        "state_committed",
        `join-${mode}`,
        5,
        context(5, {
          world: {
            locationId: "harbor",
            flags: {
              gate_open: false,
              found_clue: true,
              branch_a: true,
              branch_b: true,
            },
          },
        }),
      ).session;
      assert.equal(progress(current, `branch-${mode}`).status, "completed");
    }
  }
});

test("explicit switch-side abandons the prior quest atomically and enforces exclusivity", () => {
  const first = definition("north", {
    sideId: "north",
    exclusiveGroupId: "allegiance",
    consequences: {
      failure: [],
      abandon: [{ type: "flag", flagId: "gate_open", value: false }],
    },
  });
  const second = definition("south", {
    sideId: "south",
    exclusiveGroupId: "allegiance",
    issuerNpcId: "guide",
  });
  const { session: initial } = startSession([first, second]);
  const accepted = apply(initial, "command", "take-north", 1, context(1), {
    command: {
      type: "accept",
      questId: "north",
      utterance: "I will stand with the north.",
    },
  }).session;
  assert.equal(progress(accepted, "north").status, "active");
  assert.equal(progress(accepted, "south").status, "locked");

  const before = structuredClone(accepted);
  assert.throws(
    () =>
      apply(accepted, "command", "illegal-second-side", 2, context(2), {
        command: { type: "accept", questId: "south" },
      }),
    (error) => error.code === "QUEST_UNAVAILABLE",
  );
  assert.deepEqual(accepted, before);

  const switched = apply(accepted, "command", "switch-south", 2, context(2), {
    command: {
      type: "switch_side",
      fromQuestId: "north",
      toQuestId: "south",
      reason: "The south offered a safer route.",
      utterance: "I am changing sides.",
    },
  });
  assert.equal(progress(switched.session, "north").status, "abandoned");
  assert.equal(progress(switched.session, "south").status, "active");
  assert.equal(switched.outboxRecords.length, 1);
  assert.equal(switched.outboxRecords[0].kind, "abandon");

  const abandoned = apply(
    switched.session,
    "command",
    "abandon-south",
    3,
    context(3),
    {
      command: {
        type: "abandon",
        questId: "south",
        reason: "No longer interested.",
      },
    },
  ).session;
  assert.equal(progress(abandoned, "south").status, "abandoned");
});

test("deadline failure emits consequences once; event records stay outside progress state", () => {
  const quest = definition("timed", {
    deadline: { turns: 1 },
    consequences: {
      failure: [{ type: "flag", flagId: "gate_open", value: true }],
      abandon: [],
    },
  });
  let { session } = startSession([quest]);
  session = apply(session, "command", "accept-timed", 1, context(1), {
    command: { type: "accept", questId: "timed" },
  }).session;
  session = apply(session, "state_committed", "on-time", 2, context(2)).session;
  const failed = apply(session, "state_committed", "late-turn", 3, context(3));
  assert.equal(progress(failed.session, "timed").status, "failed");
  assert.equal(failed.outboxRecords.length, 1);
  assert.equal(failed.outboxRecords[0].kind, "failure");
  const after = apply(
    failed.session,
    "state_committed",
    "later-turn",
    4,
    context(4),
  );
  assert.equal(after.outboxRecords.length, 0);

  const noQuests = startSession([]).session;
  const ordinaryDialogue = apply(
    noQuests,
    "dialogue_committed",
    "ordinary-dialogue",
    1,
    context(1),
    { npcId: "captain" },
  );
  assert.equal(ordinaryDialogue.session.progress.length, 0);
  let empty = ordinaryDialogue.session;
  const records = [ordinaryDialogue.eventRecord];
  for (let sequence = 2; sequence <= 70; sequence += 1) {
    const next = apply(
      empty,
      "state_committed",
      `dialogue-${sequence}`,
      sequence,
      context(sequence),
    );
    empty = next.session;
    records.push(next.eventRecord);
  }
  assert.equal(records.length, 70);
  assert.equal(Object.hasOwn(empty, "eventLog"), false);
});
test("deadlines count committed gameplay turns, not quest event records", () => {
  const quest = definition("turn-deadline", { deadline: { turns: 1 } });
  let { session } = startSession([quest]);
  session = apply(
    session,
    "command",
    "accept-without-turn",
    1,
    context(1, {}, undefined, 0),
    { command: { type: "accept", questId: "turn-deadline" } },
  ).session;
  session = apply(
    session,
    "state_committed",
    "first-nonturn-event",
    2,
    context(2, {}, undefined, 0),
  ).session;
  session = apply(
    session,
    "state_committed",
    "second-nonturn-event",
    3,
    context(3, {}, undefined, 0),
  ).session;
  assert.equal(progress(session, "turn-deadline").status, "active");
  session = apply(
    session,
    "state_committed",
    "first-turn",
    4,
    context(4, {}, undefined, 1),
  ).session;
  const failed = apply(
    session,
    "state_committed",
    "after-two-gameplay-turns",
    5,
    context(5, {}, undefined, 2),
  );
  assert.equal(progress(failed.session, "turn-deadline").status, "failed");
});

test("trusted dialogue/signals advance only matching objectives; invalid events do not mutate", () => {
  const quest = definition("listen", {
    stages: [
      {
        id: "finish",
        title: "Hear the signal",
        objectives: [
          objective("heard", { kind: "signal", signalId: "harbor-bell" }),
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["finish"] },
  });
  const { session: initial } = startSession([quest]);
  const accepted = apply(initial, "command", "accept-listen", 1, context(1), {
    command: { type: "accept", questId: "listen" },
  }).session;
  const before = structuredClone(accepted);
  assert.throws(
    () =>
      domain.reduceQuestSession(
        accepted,
        {
          type: "signal_committed",
          source: "model-claim",
          eventId: "ai-signal",
          sequence: 2,
          turnCount: 2,
          signalId: "harbor-bell",
        },
        context(2),
      ),
    (error) => error.code === "INVALID_EVENT",
  );
  assert.deepEqual(accepted, before);
  assert.throws(
    () =>
      apply(accepted, "signal_committed", "wrong-signal", 2, context(2), {
        signalId: "invalid signal id",
      }),
    (error) => error.code === "INVALID_REFERENCE",
  );
  assert.deepEqual(accepted, before);
  const claimed = apply(
    accepted,
    "signal_committed",
    "right-signal",
    2,
    context(2),
    { signalId: "harbor-bell" },
  );
  assert.equal(progress(claimed.session, "listen").status, "completed");
  assert.throws(
    () =>
      apply(claimed.session, "state_committed", "ai-claim", 3, context(3), {
        complete: true,
      }),
    (error) => error.code === "INVALID_SHAPE",
  );

  const talk = definition("talk", {
    stages: [
      {
        id: "finish",
        title: "Speak with the guide",
        objectives: [
          objective("talked", { kind: "dialogue_with_npc", npcId: "guide" }),
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["finish"] },
  });
  let talkSession = startSession([talk]).session;
  talkSession = apply(talkSession, "command", "accept-talk", 1, context(1), {
    command: { type: "accept", questId: "talk" },
  }).session;
  const conversation = apply(
    talkSession,
    "dialogue_committed",
    "talk-guide",
    2,
    context(2),
    { npcId: "guide" },
  );
  assert.equal(progress(conversation.session, "talk").status, "completed");
});

test("failed command validation leaves the persisted session untouched", () => {
  const { session } = startSession([definition("known")]);
  const before = structuredClone(session);
  assert.throws(
    () =>
      apply(session, "command", "accept-unknown", 1, context(1), {
        command: { type: "accept", questId: "missing" },
      }),
    (error) => error.code === "QUEST_NOT_FOUND",
  );
  assert.deepEqual(session, before);
});

test("portable quest records reject duplicate event IDs", () => {
  const record = (sequence) => ({
    eventRecord: {
      type: "state_committed",
      source: "canonical-state",
      eventId: "same-event",
      sequence,
      turnCount: sequence,
    },
    runId: `run-${sequence}`,
    revision: sequence,
    actor: "player",
    visibility: "public",
    knownBy: [],
    occurredAt: "2026-10-29T12:00:00Z",
  });
  assert.throws(
    () =>
      domain.parseQuestPortableRecords(
        { version: 1, events: [record(1), record(2)], outboxRecords: [] },
        context(0).references,
      ),
    (error) => error.code === "INVALID_STATE",
  );
});

test("portable quest rewards must reference a known quest", () => {
  const eventRecord = {
    type: "state_committed",
    source: "canonical-state",
    eventId: "event-1",
    sequence: 1,
    turnCount: 1,
  };
  const events = [
    {
      eventRecord,
      runId: "run-1",
      revision: 1,
      actor: "player",
      visibility: "public",
      knownBy: [],
      occurredAt: "2026-10-29T12:00:00Z",
    },
  ];
  const outboxRecords = [
    {
      id: "reward-1",
      eventId: "event-1",
      questId: "unknown-quest",
      kind: "reward",
      sequence: 1,
      effects: [],
    },
  ];
  assert.throws(
    () =>
      domain.parseQuestPortableRecords(
        { version: 1, events, outboxRecords },
        context(0).references,
      ),
    (error) => error.code === "INVALID_REFERENCE",
  );
});

test("legacy entity IDs stay exact references while quest-owned IDs stay strict", () => {
  const ids = {
    attribute: "Focus level 強さ",
    resource: "Mana pool 魔力",
    item: "Old key 古い鍵",
    npc: "Guide 太郎",
    relationship: "Trust score 信頼",
  };
  const legacyGame = {
    ...game(),
    attributes: [{ id: ids.attribute }],
    resources: [{ id: ids.resource }],
    items: [{ id: ids.item }],
    npcs: [{ id: ids.npc }],
    relationships: [{ id: ids.relationship }],
  };
  legacyGame.worldMap.locations[0].npcIds = [ids.npc];
  const baseState = state();
  const legacyState = {
    ...baseState,
    attributes: { [ids.attribute]: 4 },
    resources: { [ids.resource]: 8 },
    inventory: [{ itemId: ids.item, quantity: 2 }],
    relationships: [{ npcId: ids.npc, values: { [ids.relationship]: 5 } }],
    world: { ...baseState.world, activeCharacters: ["player", ids.npc] },
  };
  const runtime = domain.createQuestRuntimeContext({
    sessionId: "session-1",
    sequence: 0,
    game: legacyGame,
    state: legacyState,
  });
  assert.deepEqual(runtime.canonical.attributes, { [ids.attribute]: 4 });
  assert.deepEqual(runtime.canonical.resources, { [ids.resource]: 8 });
  assert.deepEqual(runtime.canonical.inventory, [
    { itemId: ids.item, quantity: 2 },
  ]);
  assert.deepEqual(runtime.canonical.relationships, [
    { npcId: ids.npc, values: { [ids.relationship]: 5 } },
  ]);

  const quest = definition("legacy-references", {
    issuerNpcId: ids.npc,
    rewards: [
      {
        type: "attribute",
        targetId: ids.attribute,
        operation: "add",
        value: 1,
      },
      { type: "resource", targetId: ids.resource, operation: "add", value: 1 },
      { type: "item", itemId: ids.item, operation: "add", quantity: 1 },
      {
        type: "relationship",
        npcId: ids.npc,
        relationshipId: ids.relationship,
        operation: "add",
        value: 1,
      },
    ],
    stages: [
      {
        id: "finish",
        title: "Legacy references",
        objectives: [
          objective("attribute", {
            kind: "attribute",
            id: ids.attribute,
            operator: "gte",
            value: 4,
          }),
          objective("resource", {
            kind: "resource",
            id: ids.resource,
            operator: "gte",
            value: 8,
          }),
          objective("item", {
            kind: "item_quantity",
            itemId: ids.item,
            operator: "gte",
            quantity: 2,
          }),
          objective("relationship", {
            kind: "relationship",
            npcId: ids.npc,
            relationshipId: ids.relationship,
            operator: "gte",
            value: 5,
          }),
          objective("npc", {
            kind: "npc_presence",
            npcId: ids.npc,
            present: true,
          }),
          objective("dialogue", { kind: "dialogue_with_npc", npcId: ids.npc }),
        ],
      },
    ],
  });
  assert.equal(
    domain.parseQuestDefinition(quest, runtime.references).issuerNpcId,
    ids.npc,
  );
  assert.deepEqual(
    domain.parseQuestDefinition(quest, runtime.references).rewards,
    quest.rewards,
  );
  assert.throws(
    () =>
      domain.parseQuestDefinition(
        definition("unknown-reference", {
          stages: [
            {
              id: "finish",
              title: "Unknown reference",
              objectives: [
                objective("missing", {
                  kind: "attribute",
                  id: "Unknown value 事実",
                  operator: "eq",
                  value: 1,
                }),
              ],
            },
          ],
        }),
        runtime.references,
      ),
    (error) => error.code === "INVALID_REFERENCE",
  );
  assert.throws(
    () =>
      domain.parseQuestDefinition(
        definition("invalid quest id"),
        runtime.references,
      ),
    (error) => error.code === "INVALID_REFERENCE",
  );
  assert.throws(
    () =>
      domain.parseQuestDefinition(
        definition("invalid-signal", {
          stages: [
            {
              id: "finish",
              title: "Signal",
              objectives: [
                objective("signal", {
                  kind: "signal",
                  signalId: "bell rings 🔔",
                }),
              ],
            },
          ],
        }),
        runtime.references,
      ),
    (error) => error.code === "INVALID_REFERENCE",
  );

  const proposal = definition("legacy-offer", { issuerNpcId: ids.npc });
  delete proposal.provenance;
  assert.equal(
    domain.parseQuestProposal(
      proposal,
      { eventId: "legacy-proposal", sequence: 0, proposerNpcId: ids.npc },
      runtime,
    ).issuerNpcId,
    ids.npc,
  );
  const session = domain.createQuestSessionState({
    sessionId: "session-1",
    catalog: catalog(quest),
    context: runtime,
  });
  const dialogueContext = domain.createQuestRuntimeContext({
    sessionId: "session-1",
    sequence: 1,
    game: legacyGame,
    state: legacyState,
  });
  const dialogue = domain.reduceQuestSession(
    session,
    {
      type: "dialogue_committed",
      source: "canonical-dialogue",
      eventId: "legacy-dialogue",
      sequence: 1,
      turnCount: 1,
      npcId: ids.npc,
    },
    dialogueContext,
  );
  assert.equal(dialogue.eventRecord.npcId, ids.npc);

  const dangerous = structuredClone(runtime);
  dangerous.canonical.attributes = JSON.parse('{"__proto__": 1}');
  assert.throws(
    () => domain.parseQuestRuntimeContext(dangerous),
    (error) => error.code === "INVALID_SHAPE",
  );
});

test("duplicate legacy facts project once and presence conditions use exact references", () => {
  const factId = "A clue 事実";
  const initialState = {
    ...state(),
    facts: [{ id: factId }, { id: factId }],
  };
  const at = (sequence) =>
    domain.createQuestRuntimeContext({
      sessionId: "session-1",
      sequence,
      game: game(),
      state: initialState,
    });
  const initialContext = at(0);
  assert.deepEqual(initialContext.references.factIds, [factId]);
  assert.deepEqual(initialContext.canonical.facts, [{ id: factId }]);

  const quest = definition("fact-presence", {
    stages: [
      {
        id: "finish",
        title: "Find the clue",
        objectives: [
          objective("found", { kind: "fact", factId, present: true }),
        ],
      },
    ],
  });
  assert.equal(
    domain.parseQuestDefinition(quest, initialContext.references).stages[0]
      .objectives[0].condition.factId,
    factId,
  );
  assert.throws(
    () =>
      domain.parseQuestDefinition(
        definition("unknown-fact", {
          stages: [
            {
              id: "finish",
              title: "Unknown fact",
              objectives: [
                objective("missing", {
                  kind: "fact",
                  factId: "not in session",
                  present: false,
                }),
              ],
            },
          ],
        }),
        initialContext.references,
      ),
    (error) => error.code === "INVALID_REFERENCE",
  );

  let session = domain.createQuestSessionState({
    sessionId: "session-1",
    catalog: catalog(quest),
    context: initialContext,
  });
  session = domain.reduceQuestSession(
    session,
    {
      type: "command",
      source: "player",
      eventId: "accept-fact",
      sequence: 1,
      turnCount: 1,
      command: { type: "accept", questId: "fact-presence" },
    },
    at(1),
  ).session;
  const committed = domain.reduceQuestSession(
    session,
    {
      type: "state_committed",
      source: "canonical-state",
      eventId: "fact-present",
      sequence: 2,
      turnCount: 2,
    },
    at(2),
  );
  assert.equal(
    progress(committed.session, "fact-presence").status,
    "completed",
  );
});

test("quest state preserves legacy session identifiers accepted by the database", () => {
  const sessionId = "session-" + "s".repeat(180);
  const ctx = domain.createQuestRuntimeContext({
    sessionId,
    sequence: 0,
    turnCount: 0,
    game: game(),
    state: state(),
  });
  const snapshot = domain.createQuestSessionState({
    sessionId,
    catalog: catalog(),
    context: ctx,
  });
  assert.equal(snapshot.sessionId, sessionId);
  assert.equal(
    domain.parseQuestSessionState(snapshot, ctx.references).sessionId,
    sessionId,
  );
});

test("3-T3: pathological stage-exclusion graph triggers complexity limit error", () => {
  const levels = 10;
  const stages = [];
  const flags = ["f_pre", "f_0"];

  stages.push({
    id: "s_pre",
    title: "S pre",
    requires: { mode: "all", stageIds: ["s_0"] },
    objectives: [
      objective("obj_pre", { kind: "flag", flagId: "f_pre", equals: true }),
    ],
  });

  stages.push({
    id: "s_0",
    title: "S 0",
    requires: { mode: "any", stageIds: ["s_1_0", "s_1_1", "s_1_2"] },
    objectives: [
      objective("obj_0", { kind: "flag", flagId: "f_0", equals: true }),
    ],
  });

  const sLast2Excludes = [`s_${levels}_0`, `s_${levels}_1`];
  for (let i = 1; i < levels; i++) {
    sLast2Excludes.push(`s_${i}_0`, `s_${i}_1`);
    const nextIds = [`s_${i + 1}_0`, `s_${i + 1}_1`, `s_${i + 1}_2`];
    for (let j = 0; j < 3; j++) {
      const flagId = `f_${i}_${j}`;
      flags.push(flagId);
      stages.push({
        id: `s_${i}_${j}`,
        title: `S ${i} ${j}`,
        excludesStageIds: [`s_${i}_${(j + 1) % 3}`, `s_${i}_${(j + 2) % 3}`],
        requires: { mode: "any", stageIds: nextIds },
        objectives: [
          objective(`obj_${i}_${j}`, { kind: "flag", flagId, equals: true }),
        ],
      });
    }
  }

  flags.push("f_10_0", "f_10_1", "f_10_2");
  stages.push({
    id: `s_${levels}_0`,
    title: `S ${levels} 0`,
    excludesStageIds: [`s_${levels}_1`, `s_${levels}_2`],
    requires: { mode: "all", stageIds: [`s_${levels}_2`] },
    objectives: [
      objective("obj_10_0", {
        kind: "flag",
        flagId: "f_10_0",
        equals: true,
      }),
    ],
  });

  stages.push({
    id: `s_${levels}_1`,
    title: `S ${levels} 1`,
    excludesStageIds: [`s_${levels}_0`, `s_${levels}_2`],
    requires: { mode: "all", stageIds: [`s_${levels}_2`] },
    objectives: [
      objective("obj_10_1", {
        kind: "flag",
        flagId: "f_10_1",
        equals: true,
      }),
    ],
  });

  stages.push({
    id: `s_${levels}_2`,
    title: `S ${levels} 2`,
    excludesStageIds: sLast2Excludes,
    objectives: [
      objective("obj_10_2", {
        kind: "flag",
        flagId: "f_10_2",
        equals: true,
      }),
    ],
  });

  const quest = {
    version: 1,
    revision: 1,
    id: "complexity-cap-quest",
    title: "Complexity Cap Quest",
    provenance: { kind: "authored", sourceId: "game-definition" },
    prerequisites: [],
    excludesQuestIds: [],
    stages,
    completion: { mode: "all", stageIds: ["s_pre"] },
    rewards: [],
    consequences: { failure: [], abandon: [] },
  };

  const references = {
    npcIds: [],
    itemIds: [],
    attributeIds: [],
    resourceIds: [],
    relationshipIds: [],
    locationIds: [],
    factIds: [],
    flagIds: flags,
    questIds: [],
  };

  assert.throws(
    () => domain.parseQuestDefinition(quest, references),
    (error) =>
      error.code === "INVALID_SHAPE" &&
      error.message.includes(
        "Quest stage exclusion validation exceeds the complexity limit.",
      ),
  );
});

test("3-A3: conflicting stage completion and duplicate request ID safety with rollback", async () => {
  const { GameDatabase } = await server.ssrLoadModule("/server/db.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "fworld-stage-conflict-"));
  const dbPath = join(dir, "test.sqlite");
  const db = new GameDatabase(dbPath);

  try {
    const exclusiveQuest = definition("exclusive-choice", {
      stages: [
        {
          id: "path-alpha",
          title: "Path Alpha",
          excludesStageIds: ["path-beta"],
          objectives: [
            objective("obj-alpha", {
              kind: "flag",
              flagId: "branch_a",
              equals: true,
            }),
          ],
        },
        {
          id: "path-beta",
          title: "Path Beta",
          excludesStageIds: ["path-alpha"],
          objectives: [
            objective("obj-beta", {
              kind: "flag",
              flagId: "branch_b",
              equals: true,
            }),
          ],
        },
        {
          id: "finish",
          title: "Finish",
          requires: { mode: "any", stageIds: ["path-alpha", "path-beta"] },
          objectives: [
            objective("obj-finish", {
              kind: "flag",
              flagId: "gate_open",
              equals: true,
            }),
          ],
        },
      ],
      completion: { mode: "all", stageIds: ["finish"] },
      rewards: [
        { type: "resource", targetId: "health", operation: "add", value: 5 },
      ],
    });

    const gameDef = {
      id: "game-exclusive",
      title: "Exclusive Stage Game",
      scenario: {
        setting: "Setting",
        premise: "Premise",
        startingSituation: "Start",
      },
      attributes: [
        { id: "courage", name: "Courage", min: 0, max: 10, defaultValue: 0 },
      ],
      resources: [
        { id: "health", name: "Health", min: 0, max: 100, initialValue: 10 },
      ],
      relationships: [],
      items: [],
      startingInventory: [],
      npcs: [],
      player: { name: "Player", attributes: {}, resources: {} },
      startingLocationId: "village",
      worldMap: {
        locations: [
          { id: "village", name: "Village", aliases: [], npcIds: [] },
        ],
        connections: [],
        flags: { gate_open: false, branch_a: false, branch_b: false },
      },
      questCatalog: catalog(exclusiveQuest),
      updatedAt: "2026-10-01T00:00:00.000Z",
    };
    const started = db.startSessionForDefinition({
      requestId: "init-req",
      definition: gameDef,
      ai: { provider: "gemini", model: "gemini-4-hydrogen" },
    });
    const session = started.session.value;
    const sessionId = session.id;

    // Start run-1 with accept command
    const run1Id = "req-accept-quest";
    db.startRun({
      sessionId,
      requestId: run1Id,
      inputHash: "accept-hash",
      expectedRevision: started.session.revision,
    });

    const initialQuest = db.getQuestSessionState(sessionId);
    const acceptReduction = domain.reduceQuestSession(
      initialQuest,
      {
        type: "command",
        source: "player",
        eventId: "event-accept",
        sequence: initialQuest.lastSequence + 1,
        turnCount: initialQuest.turnCount,
        command: { type: "accept", questId: "exclusive-choice" },
      },
      domain.createQuestRuntimeContext({
        sessionId,
        sequence: initialQuest.lastSequence + 1,
        turnCount: initialQuest.turnCount,
        game: gameDef,
        state: session.state,
      }),
    );

    const run1OccurredAt = new Date().toISOString();
    const run1Messages = [
      {
        id: "msg-1",
        sessionId,
        turnId: run1Id,
        sequence: session.nextSequence,
        role: "PLAYER",
        content: "Accept exclusive choice",
        createdAt: run1OccurredAt,
      },
    ];
    const questCommitPayload = {
      snapshot: acceptReduction.session,
      actionState: session.state,
      actor: "player",
      visibility: "public",
      knownBy: ["player"],
      occurredAt: run1OccurredAt,
      eventRecords: [acceptReduction.eventRecord],
      outboxRecords: acceptReduction.outboxRecords,
    };

    const committed1 = db.commitRun(sessionId, run1Id, {
      state: session.state,
      messages: run1Messages,
      result: { ok: true },
      quest: questCommitPayload,
    });

    assert.equal(committed1.session.revision, started.session.revision + 1);

    // Duplicate request ID replay: committing the identical result with same requestId must succeed idempotently
    const replay = db.commitRun(sessionId, run1Id, {
      state: session.state,
      messages: run1Messages,
      result: { ok: true },
      quest: questCommitPayload,
    });
    assert.equal(replay.session.revision, committed1.session.revision);

    // Duplicate request ID with differing result or payload must throw ConflictError
    assert.throws(
      () =>
        db.commitRun(sessionId, run1Id, {
          state: session.state,
          messages: [],
          result: { ok: false },
        }),
      /ConflictError|telah commit/i,
    );

    // Now attempt a conflicting stage completion run:
    // Stage alpha and stage beta both marked completed (violating stage exclusion constraint)
    const run2Id = "req-conflicting-stages";
    db.startRun({
      sessionId,
      requestId: run2Id,
      inputHash: "conflict-hash",
      expectedRevision: committed1.session.revision,
    });

    const beforeRollback = {
      session: db.getSession(sessionId),
      quest: db.getQuestSessionState(sessionId),
      save: db.exportSave(sessionId),
    };

    const currentQuestState = structuredClone(
      db.getQuestSessionState(sessionId),
    );
    const questProgress = currentQuestState.progress.find(
      (p) => p.questId === "exclusive-choice",
    );
    assert.ok(questProgress);

    // Manually construct conflicting stages where both mutually exclusive stages are marked completed
    questProgress.stages[0].status = "completed";
    questProgress.stages[0].completedAtSequence =
      currentQuestState.lastSequence + 1;
    questProgress.stages[1].status = "completed";
    questProgress.stages[1].completedAtSequence =
      currentQuestState.lastSequence + 1;

    // Attempting to commit this invalid conflicting stage snapshot must fail validation and roll back
    assert.throws(
      () =>
        db.commitRun(sessionId, run2Id, {
          state: committed1.session.state,
          messages: [
            {
              id: "msg-2",
              sessionId,
              turnId: run2Id,
              sequence: committed1.session.nextSequence,
              role: "NARRATOR",
              content: "Conflicting stage event",
              createdAt: new Date().toISOString(),
            },
          ],
          result: { text: "conflicting" },
          quest: {
            snapshot: {
              ...currentQuestState,
              lastSequence: currentQuestState.lastSequence + 1,
              turnCount: currentQuestState.turnCount + 1,
            },
            actionState: committed1.session.state,
            actor: "narrator",
            visibility: "public",
            knownBy: [],
            occurredAt: new Date().toISOString(),
            eventRecords: [
              {
                type: "state_committed",
                source: "canonical-state",
                eventId: "event-conflicting",
                sequence: currentQuestState.lastSequence + 1,
                turnCount: currentQuestState.turnCount + 1,
              },
            ],
            outboxRecords: [],
          },
        }),
      /inconsistent excluded stages|ValidationError/i,
    );

    // Rollback verification: session revision, history, and quest state remain untouched
    assert.equal(
      db.getSession(sessionId).revision,
      committed1.session.revision,
    );
    assert.equal(db.getRun(sessionId, run2Id).status, "running");
    assert.deepEqual(db.getSession(sessionId), beforeRollback.session);
    const afterConflict = db.exportSave(sessionId);
    assert.deepEqual(afterConflict.messages, beforeRollback.save.messages);
    assert.deepEqual(
      afterConflict.quest.records,
      beforeRollback.save.quest.records,
    );
    assert.deepEqual(
      afterConflict.worldEvents,
      beforeRollback.save.worldEvents,
    );
    assert.deepEqual(db.getQuestSessionState(sessionId), beforeRollback.quest);
    const questAfterRollback = db.getQuestSessionState(sessionId);
    assert.equal(
      questAfterRollback.lastSequence,
      acceptReduction.session.lastSequence,
    );
    const rollbackProgress = questAfterRollback.progress.find(
      (p) => p.questId === "exclusive-choice",
    );
    assert.notEqual(rollbackProgress.stages[0].status, "completed");
    assert.notEqual(rollbackProgress.stages[1].status, "completed");

    const actionState = structuredClone(committed1.session.state);
    actionState.world.flags.branch_a = true;
    actionState.world.flags.gate_open = true;
    const sequence = beforeRollback.quest.lastSequence + 1;
    const turnCount = beforeRollback.quest.turnCount + 1;
    const completion = domain.reduceQuestSession(
      beforeRollback.quest,
      {
        type: "state_committed",
        source: "canonical-state",
        eventId: "event-completion",
        sequence,
        turnCount,
      },
      domain.createQuestRuntimeContext({
        sessionId,
        sequence,
        turnCount,
        game: gameDef,
        state: actionState,
      }),
    );
    assert.equal(
      completion.session.progress.find((p) => p.questId === "exclusive-choice")
        .status,
      "completed",
    );
    assert.equal(completion.outboxRecords.length, 1);
    assert.equal(completion.outboxRecords[0].kind, "reward");
    const rewardedState = structuredClone(actionState);
    rewardedState.resources.health += 5;
    const occurredAt = new Date().toISOString();
    const completionCommit = {
      state: rewardedState,
      messages: [
        {
          id: "msg-completion",
          sessionId,
          turnId: run2Id,
          sequence: committed1.session.nextSequence,
          role: "NARRATOR",
          content: "The gate opens and the reward is granted.",
          createdAt: occurredAt,
        },
      ],
      result: { text: "completed" },
      quest: {
        snapshot: completion.session,
        actionState,
        actor: "narrator",
        visibility: "public",
        knownBy: [],
        occurredAt,
        eventRecords: [completion.eventRecord],
        outboxRecords: completion.outboxRecords,
      },
    };
    const invalidRewardCommit = structuredClone(completionCommit);
    invalidRewardCommit.quest.outboxRecords[0].effects[0].targetId =
      "missing-resource";
    assert.throws(
      () => db.commitRun(sessionId, run2Id, invalidRewardCommit),
      /Quest commit payload is invalid/i,
    );
    assert.deepEqual(db.getSession(sessionId), beforeRollback.session);
    assert.deepEqual(db.getQuestSessionState(sessionId), beforeRollback.quest);
    assert.equal(db.getRun(sessionId, run2Id).status, "running");
    const afterInvalidReward = db.exportSave(sessionId);
    assert.deepEqual(afterInvalidReward.messages, beforeRollback.save.messages);
    assert.deepEqual(
      afterInvalidReward.quest.records,
      beforeRollback.save.quest.records,
    );
    assert.deepEqual(
      afterInvalidReward.worldEvents,
      beforeRollback.save.worldEvents,
    );

    const completed = db.commitRun(sessionId, run2Id, completionCommit);
    assert.equal(completed.session.revision, committed1.session.revision + 1);
    assert.equal(completed.session.state.resources.health, 15);
    const completedSave = db.exportSave(sessionId);
    assert.equal(
      completedSave.quest.records.outboxRecords.filter(
        (entry) =>
          entry.questId === "exclusive-choice" && entry.kind === "reward",
      ).length,
      1,
    );
    const completionReplay = db.commitRun(sessionId, run2Id, completionCommit);
    assert.equal(completionReplay.session.revision, completed.session.revision);
    assert.deepEqual(db.getSession(sessionId), completed.session);
    const replaySave = db.exportSave(sessionId);
    assert.deepEqual(replaySave.messages, completedSave.messages);
    assert.deepEqual(replaySave.quest.records, completedSave.quest.records);
    assert.deepEqual(replaySave.worldEvents, completedSave.worldEvents);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("quest-critical flags come from open objectives of available and active quests", () => {
  const flagGoal = (id, flagId) =>
    objective(id, { kind: "flag", flagId, equals: true });
  const twoStage = (id, firstFlag, secondFlag) =>
    definition(id, {
      stages: [
        { id: "first", title: "First", objectives: [flagGoal("a", firstFlag)] },
        {
          id: "second",
          title: "Second",
          objectives: [
            flagGoal("b", secondFlag),
            objective("c", { kind: "location", locationId: "harbor" }),
          ],
        },
      ],
      completion: { mode: "all", stageIds: ["first", "second"] },
    });
  const progress = (questId, status, firstStage, secondStage) => ({
    questId,
    status,
    stages: [
      { stageId: "first", status: firstStage, objectives: [] },
      { stageId: "second", status: secondStage, objectives: [] },
    ],
  });
  const sessionState = {
    version: 2,
    sessionId: "session-1",
    catalogRevision: 1,
    lastSequence: 0,
    turnCount: 0,
    definitions: [
      twoStage("active", "done_flag", "open_flag"),
      twoStage("offered", "offer_a", "offer_b"),
      twoStage("finished", "old_a", "old_b"),
      twoStage("locked", "locked_a", "locked_b"),
    ],
    progress: [
      progress("active", "active", "completed", "active"),
      progress("offered", "available", "locked", "locked"),
      progress("finished", "completed", "completed", "completed"),
      progress("locked", "locked", "locked", "locked"),
    ],
  };
  assert.deepEqual(domain.questCriticalFlagIds(sessionState), [
    "open_flag",
    "offer_a",
    "offer_b",
  ]);
});

test("quest-critical facts come from open objectives only", () => {
  const factGoal = (id, factId) =>
    objective(id, { kind: "fact", factId, present: true });
  const quest = (id, factId) =>
    definition(id, {
      stages: [
        { id: "finish", title: "Finish", objectives: [factGoal("f", factId)] },
      ],
    });
  const progress = (questId, status, stageStatus) => ({
    questId,
    status,
    stages: [{ stageId: "finish", status: stageStatus, objectives: [] }],
  });
  const sessionState = {
    version: 2,
    sessionId: "session-1",
    catalogRevision: 1,
    lastSequence: 0,
    turnCount: 0,
    definitions: [
      quest("open", "fact-open"),
      quest("done", "fact-done"),
      quest("failed", "fact-failed"),
    ],
    progress: [
      progress("open", "active", "active"),
      progress("done", "completed", "completed"),
      progress("failed", "failed", "active"),
    ],
  };
  assert.deepEqual(domain.questCriticalFactIds(sessionState), ["fact-open"]);
  assert.deepEqual(domain.questCriticalFlagIds(sessionState), []);
});

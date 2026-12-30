import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createServer as createViteServer } from "vite";
import { narratorWireText } from "./narrator-wire.mjs";

let vite;
let databaseApi;
let turnApi;
let directorDomain;
let directorRunner;
let knowledgeApi;
let contextApi;
let serverApi;

test.before(async () => {
  vite = await createViteServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  [
    databaseApi,
    turnApi,
    directorDomain,
    directorRunner,
    knowledgeApi,
    contextApi,
    serverApi,
  ] = await Promise.all([
    vite.ssrLoadModule("/server/db.ts"),
    vite.ssrLoadModule("/server/turn.ts"),
    vite.ssrLoadModule("/shared/narrative-director.ts"),
    vite.ssrLoadModule("/server/narrative-director.ts"),
    vite.ssrLoadModule("/server/agent/knowledge.ts"),
    vite.ssrLoadModule("/server/agent/context.ts"),
    vite.ssrLoadModule("/server/main.ts"),
  ]);
});

test.after(async () => {
  await vite?.close();
});

test("a handled director task failure does not leak a second rejection", async () => {
  const sessionId = "director-rejection-test";
  const failure = new Error("director task failed");
  const result = directorRunner.enqueueNarrativeDirectorTask(
    sessionId,
    async () => {
      throw failure;
    },
  );

  await assert.rejects(result, (error) => error === failure);
  // Let Node report any unhandled bookkeeping rejection before we enqueue again.
  await new Promise((resolve) => setImmediate(resolve));
  await directorRunner.awaitPendingDirectorRuns(sessionId);
  assert.equal(
    await directorRunner.enqueueNarrativeDirectorTask(
      sessionId,
      async () => "next",
    ),
    "next",
  );
});

test(
  "director failures do not break session queue ordering",
  { timeout: 5000 },
  async () => {
    const queue = directorRunner.enqueueNarrativeDirectorTask;
    const firstGate = Promise.withResolvers();
    const secondGate = Promise.withResolvers();
    const startedSecond = Promise.withResolvers();
    const order = [];

    const first = queue("busy-director", () => firstGate.promise);
    const second = queue("busy-director", async () => {
      order.push("second-start");
      startedSecond.resolve();
      await secondGate.promise;
      order.push("second-end");
    });
    // A busy session does not block an unrelated one.
    assert.equal(await queue("other-director", async () => 42), 42);
    assert.deepEqual(order, []);

    const failed = assert.rejects(first, /first failed/);
    firstGate.reject(new Error("first failed"));
    await failed;
    await startedSecond.promise;
    // Cleaning up the first task must not remove the still-active second one.
    const third = queue("busy-director", async () => order.push("third"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(order, ["second-start"]);
    secondGate.resolve();
    await Promise.all([second, third]);
    assert.deepEqual(order, ["second-start", "second-end", "third"]);
  },
);

function createDb(t) {
  const dir = mkdtempSync(join(tmpdir(), "fworld-director-"));
  const dbPath = join(dir, "data.sqlite");
  const db = new databaseApi.GameDatabase(dbPath);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, dir, dbPath };
}

function makeDefinition(id = "director-game") {
  return {
    id,
    title: "Crossroads Harbor",
    description: "Emergent branching harbor thriller.",
    genre: "thriller",
    tone: "grounded",
    language: "en",
    scenario: {
      setting: "A rain-slicked port district controlled by rival dock guilds.",
      startingSituation: "The player watches a courier cornered by dock thugs.",
      worldRules: "Actions carry lasting faction consequences.",
    },
    attributes: [{ id: "wit", name: "Wit", min: 0, max: 10, defaultValue: 5 }],
    resources: [
      { id: "coin", name: "Coin", min: 0, max: 1000, initialValue: 50 },
    ],
    relationships: [
      { id: "trust", name: "Trust", min: -100, max: 100, defaultValue: 0 },
    ],
    items: [],
    player: { name: "Ren", attributes: {}, resources: {} },
    npcs: [
      {
        id: "mara",
        name: "Mara",
        description: "Harbor informant.",
        personality: ["guarded"],
        role: "Informant",
        goals: ["Survive the dock purge"],
        privateKnowledge: ["Mara hid the stolen cipher in the cellar."],
        initialRelationships: { trust: 0 },
      },
      {
        id: "bima",
        name: "Bima",
        description: "Dock constable.",
        personality: ["stern"],
        role: "Constable",
        goals: ["Keep the harbor peaceful"],
        privateKnowledge: ["Bima secretly suspects the harbormaster."],
        initialRelationships: { trust: 0 },
      },
      {
        id: "corin",
        name: "Corin",
        description: "Courier.",
        personality: ["nervous"],
        role: "Courier",
        goals: ["Deliver the parcel"],
        privateKnowledge: [],
        initialRelationships: { trust: 0 },
      },
    ],
    startingInventory: [],
    worldMap: {
      locations: [
        {
          id: "docks",
          name: "Harbor Docks",
          aliases: [],
          npcIds: ["mara", "bima", "corin"],
        },
        {
          id: "cellar",
          name: "Old Cellar",
          aliases: [],
          npcIds: [],
        },
      ],
      connections: [{ fromId: "docks", toId: "cellar" }],
      flags: { courier_saved: false },
    },
    startingLocationId: "docks",
    questCatalog: {
      version: 1,
      revision: 1,
      quests: [
        {
          version: 1,
          revision: 1,
          id: "quest-rescue",
          title: "Save the Courier",
          description: "Protect Corin from the dock ambush.",
          issuerNpcId: "bima",
          prerequisites: [],
          excludesQuestIds: [],
          stages: [
            {
              id: "stage-1",
              title: "Stop the ambush",
              objectives: [
                {
                  id: "obj-1",
                  description: "Resolve the dock confrontation",
                  condition: {
                    kind: "flag",
                    flagId: "courier_saved",
                    equals: true,
                  },
                },
              ],
            },
          ],
          completion: { mode: "all", stageIds: ["stage-1"] },
          rewards: [],
          consequences: { failure: [], abandon: [] },
          provenance: { kind: "authored", sourceId: id },
        },
      ],
    },
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

function makeMockNarrator(payload) {
  return async (opts) => {
    const callId = "narrator-call";
    await opts.onLanguageModelCallStart?.({ callId });
    const usage = { inputTokens: 120, outputTokens: 40, totalTokens: 160 };
    await opts.onLanguageModelCallEnd?.({
      callId,
      usage,
      finishReason: "stop",
      content: [],
      performance: { responseTimeMs: 10 },
    });
    return {
      text: narratorWireText(payload),
      output: payload,
      usage,
      finishReason: "stop",
      steps: [],
      toolCalls: [],
      toolResults: [],
    };
  };
}

function makeMockDirector(
  proposal,
  usage = { inputTokens: 90, outputTokens: 55, totalTokens: 145 },
) {
  const calls = [];
  const fn = async (opts) => {
    calls.push(opts);
    const callId = `director-call-${calls.length}`;
    await opts.onLanguageModelCallStart?.({ callId });
    await opts.onLanguageModelCallEnd?.({
      callId,
      usage,
      finishReason: "stop",
      content: [],
      performance: { responseTimeMs: 12 },
    });
    return {
      text: JSON.stringify(proposal),
      output: proposal,
      usage,
      finishReason: "stop",
      steps: [],
      toolCalls: [],
      toolResults: [],
    };
  };
  fn.calls = calls;
  return fn;
}

async function waitForRun(db, sessionId, requestId) {
  for (let i = 0; i < 80; i += 1) {
    const run = db.getRun(sessionId, requestId);
    if (run && run.status !== "running") return run;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Run ${requestId} did not settle`);
}

test("routine dialogue does not trigger a Director LLM call, while stagnation does and cooldown blocks rapid repeats", async (t) => {
  const { db } = createDb(t);
  const started = db.startSessionForDefinition({
    definition: makeDefinition(),
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-routine",
  });
  let session = started.session.value;
  let rev = started.session.revision;

  const directorMock = makeMockDirector({
    trajectoryNote: "Harbor tension simmers quietly.",
    arcUpdates: [],
    newArcs: [
      {
        id: "arc-simmer",
        title: "Simmering Harbor Rumors",
        phase: "setup",
        conflict: "Guild informants are watching the docks.",
        stakes: "A quiet lead may slip away.",
        pacing: "steady",
        threads: [
          {
            id: "thread-rumor",
            summary: "Dock workers murmur about missing manifests.",
            status: "open",
            relatedNpcIds: ["mara"],
            relatedQuestIds: [],
          },
        ],
        beats: [
          {
            id: "beat-hint",
            summary: "Mara drops a cryptic clue about the manifest.",
            triggerHint: "player lingers at docks",
            status: "proposed",
            requiredNpcIds: ["mara"],
            requiredLocationIds: ["docks"],
            dependencies: [],
            visibility: "public",
            knownBy: ["player", "mara"],
          },
        ],
        npcAgendas: [],
      },
    ],
    questCandidates: [],
  });

  // Turns 1-4: ordinary routine dialogue -> must NOT trigger Director
  for (let i = 1; i <= 4; i += 1) {
    const reqId = `routine-${i}`;
    turnApi.startSessionRun(db, {
      sessionId: session.id,
      requestId: reqId,
      expectedRevision: rev,
      work: { kind: "turn", input: `Ask Mara about the harbor weather #${i}.` },
      providerKey: "test-key",
      narratorGenerateText: makeMockNarrator({
        narrative: "Mara shrugs and watches the fog roll across the piers.",
        effects: [],
        choices: [],
        world: null,
        questProposal: null,
      }),
      directorGenerateText: directorMock,
    });
    const run = await waitForRun(db, session.id, reqId);
    assert.equal(run.status, "committed");
    await directorRunner.awaitPendingDirectorRuns(session.id);
    rev = run.result.session.revision;
    session = run.result.session.value;
    assert.equal(directorMock.calls.length, 0);
    assert.equal(db.getNarrativeDirectorState(session.id).stagnationTurns, i);
  }

  // Turn 5 hits DIRECTOR_STAGNATION_THRESHOLD (5) -> triggers Director once
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "routine-5",
    expectedRevision: rev,
    work: { kind: "turn", input: "Watch the rain fall over the crates." },
    providerKey: "test-key",
    narratorGenerateText: makeMockNarrator({
      narrative: "Rain patters steadily against the timber crates.",
      effects: [],
      choices: [],
      world: null,
      questProposal: null,
    }),
    directorGenerateText: directorMock,
  });
  const run5 = await waitForRun(db, session.id, "routine-5");
  assert.equal(run5.status, "committed");
  await directorRunner.awaitPendingDirectorRuns(session.id);
  rev = run5.result.session.revision;
  assert.equal(directorMock.calls.length, 1);

  const dirState5 = db.getNarrativeDirectorState(session.id);
  assert.equal(dirState5.stagnationTurns, 0);
  assert.equal(dirState5.arcs.length, 1);
  assert.equal(dirState5.arcs[0].id, "arc-simmer");

  const runs = db.listNarrativeDirectorRuns(session.id);
  assert.equal(runs.length, 5); // 4 skipped routine_turn + 1 succeeded stagnation
  assert.equal(runs.filter((r) => r.status === "skipped").length, 4);
  assert.equal(runs.filter((r) => r.status === "succeeded").length, 1);
  assert.equal(runs[0].triggerReason, "stagnation");
  assert.equal(runs[0].status, "succeeded");
  assert.equal(runs[0].totalTokens, 145);

  // Routine room-to-room movement alone must NOT trigger Director even outside cooldown
  const routineMoveCheck = directorDomain.evaluateDirectorTrigger({
    state: { ...dirState5, lastDirectorTurn: 0 },
    turnCount: dirState5.lastDirectorTurn + 5,
    previousState: session.state,
    nextState: {
      ...session.state,
      world: {
        ...session.state.world,
        locationId: "cellar",
        location: "Old Cellar",
      },
    },
    questEvents: [],
    playerAction: "Walk into the cellar.",
  });
  assert.equal(routineMoveCheck.shouldRun, false);
  assert.equal(routineMoveCheck.reason, "routine_turn");

  // Cooldown blocks non-critical major_world_change (e.g., world flag change) on the immediate next turn
  const cooldownCheck = directorDomain.evaluateDirectorTrigger({
    state: dirState5,
    turnCount: dirState5.lastDirectorTurn + 1,
    previousState: session.state,
    nextState: {
      ...session.state,
      world: {
        ...session.state.world,
        flags: {
          ...session.state.world.flags,
          courier_saved: true,
        },
      },
    },
    questEvents: [],
    playerAction: "Signal the dock lantern.",
  });
  assert.equal(cooldownCheck.shouldRun, false);
  assert.equal(cooldownCheck.reason, "cooldown");
});

test("hero -> criminal -> redemption and neutral off-script path switching preserves state and avoids forced endings", async (t) => {
  const { db } = createDb(t);
  const started = db.startSessionForDefinition({
    definition: makeDefinition(),
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-branch",
  });
  let session = started.session.value;
  let rev = started.session.revision;

  // Accept quest-rescue
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "accept-rescue",
    expectedRevision: rev,
    work: {
      kind: "quest_command",
      command: { type: "accept", questId: "quest-rescue" },
    },
  });
  const acceptRun = await waitForRun(db, session.id, "accept-rescue");
  rev = acceptRun.result.session.revision;

  // Turn 1: Hero path (saves courier -> sets courier_saved flag, completes quest)
  const heroDirector = makeMockDirector({
    trajectoryNote: "Ren intervened as a protector of the harbor.",
    arcUpdates: [],
    newArcs: [
      {
        id: "arc-hero",
        title: "Harbor Vigilante",
        phase: "rising",
        conflict: "Syndicate enforcers target couriers.",
        stakes: "Control of the docks.",
        pacing: "steady",
        threads: [
          {
            id: "t-syndicate",
            summary: "Find who hired the ambushers.",
            status: "open",
            relatedNpcIds: ["bima"],
            relatedQuestIds: ["quest-rescue"],
          },
        ],
        beats: [],
        npcAgendas: [],
      },
    ],
    questCandidates: [],
  });
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "turn-hero",
    expectedRevision: rev,
    work: { kind: "turn", input: "Drive off the thugs and rescue Corin." },
    providerKey: "test-key",
    narratorGenerateText: makeMockNarrator({
      narrative: "You pull Corin to safety as the thugs scatter.",
      effects: [
        { type: "SET_FLAG", target: "courier_saved", value: true },
        {
          type: "RESOURCE_CHANGE",
          target: "coin",
          operation: "ADD",
          value: 25,
        },
      ],
      choices: [],
      world: null,
      questProposal: null,
    }),
    directorGenerateText: heroDirector,
  });
  const heroRun = await waitForRun(db, session.id, "turn-hero");
  await directorRunner.awaitPendingDirectorRuns(session.id);
  rev = heroRun.result.session.revision;
  session = heroRun.result.session.value;
  assert.equal(session.state.resources.coin, 75);
  assert.equal(db.getNarrativeDirectorState(session.id).arcs[0].id, "arc-hero");

  // Turn 2: Off-script pivot -> criminal path (betrays Bima, drops trust by -30)
  const criminalDirector = makeMockDirector({
    trajectoryNote: "Ren broke with Bima and seized the contraband.",
    arcUpdates: [
      {
        arcId: "arc-hero",
        status: "abandoned",
        phase: "fallout",
        conflict: null,
        stakes: null,
        pacing: null,
        threadUpdates: [
          {
            id: "t-syndicate",
            summary: "Player joined the syndicate side instead.",
            status: "superseded",
            relatedNpcIds: ["bima"],
            relatedQuestIds: [],
          },
        ],
        beatUpdates: [],
        agendaUpdates: [],
      },
    ],
    newArcs: [
      {
        id: "arc-criminal",
        title: "Syndicate Takeover",
        phase: "rising",
        conflict: "Constable Bima hunts Ren across the port.",
        stakes: "Criminal dominance vs arrest.",
        pacing: "urgent",
        threads: [
          {
            id: "t-heat",
            summary: "Evade Bima's harbor patrol.",
            status: "open",
            relatedNpcIds: ["bima"],
            relatedQuestIds: [],
          },
        ],
        beats: [],
        npcAgendas: [],
      },
    ],
    questCandidates: [],
  });
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "turn-criminal",
    expectedRevision: rev,
    work: { kind: "turn", input: "Betray Bima and take the smuggler's bribe." },
    providerKey: "test-key",
    narratorGenerateText: makeMockNarrator({
      narrative: "You pocket the smuggler's coin and slip into the alley.",
      effects: [
        {
          type: "RELATIONSHIP_CHANGE",
          target: "trust",
          npcId: "bima",
          operation: "SUBTRACT",
          value: 30,
        },
        {
          type: "RESOURCE_CHANGE",
          target: "coin",
          operation: "ADD",
          value: 100,
        },
      ],
      choices: [],
      world: null,
      questProposal: null,
    }),
    directorGenerateText: criminalDirector,
  });
  const crimRun = await waitForRun(db, session.id, "turn-criminal");
  await directorRunner.awaitPendingDirectorRuns(session.id);
  rev = crimRun.result.session.revision;
  session = crimRun.result.session.value;
  // Canonical world & resources stay preserved, never reset
  assert.equal(session.state.resources.coin, 175);
  assert.equal(session.state.world.flags.courier_saved, true);
  let dirState = db.getNarrativeDirectorState(session.id);
  assert.equal(
    dirState.arcs.find((a) => a.id === "arc-hero").status,
    "abandoned",
  );
  assert.equal(
    dirState.arcs.find((a) => a.id === "arc-criminal").status,
    "active",
  );

  // Turn 3: Off-script pivot -> redemption path
  const redemptionDirector = makeMockDirector({
    trajectoryNote: "Ren turns informant to make amends.",
    arcUpdates: [
      {
        arcId: "arc-criminal",
        status: "abandoned",
        phase: "fallout",
        conflict: null,
        stakes: null,
        pacing: null,
        threadUpdates: [],
        beatUpdates: [],
        agendaUpdates: [],
      },
    ],
    newArcs: [
      {
        id: "arc-redemption",
        title: "Quiet Atonement",
        phase: "setup",
        conflict:
          "Repair shattered trust while avoiding syndicate retaliation.",
        stakes: "A second chance at the harbor.",
        pacing: "steady",
        threads: [
          {
            id: "t-amends",
            summary: "Prove loyalty by turning over the ledger.",
            status: "open",
            relatedNpcIds: ["bima"],
            relatedQuestIds: [],
          },
        ],
        beats: [],
        npcAgendas: [],
      },
    ],
    questCandidates: [],
  });
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "turn-redeem",
    expectedRevision: rev,
    work: {
      kind: "turn",
      input:
        "Turn myself in to Bima and seek redemption by exposing the smugglers.",
    },
    providerKey: "test-key",
    narratorGenerateText: makeMockNarrator({
      narrative: "You place the smuggler ledger on Bima's desk in silence.",
      effects: [
        {
          type: "RELATIONSHIP_CHANGE",
          target: "trust",
          npcId: "bima",
          operation: "ADD",
          value: 20,
        },
      ],
      choices: [],
      world: null,
      questProposal: null,
    }),
    directorGenerateText: redemptionDirector,
  });
  const redeemRun = await waitForRun(db, session.id, "turn-redeem");
  await directorRunner.awaitPendingDirectorRuns(session.id);
  assert.equal(redeemRun.status, "committed");
  rev = redeemRun.result.session.revision;
  session = redeemRun.result.session.value;
  dirState = db.getNarrativeDirectorState(session.id);
  assert.equal(
    dirState.arcs.find((a) => a.id === "arc-redemption").status,
    "active",
  );
  assert.equal(
    dirState.arcs.find((a) => a.id === "arc-criminal").status,
    "abandoned",
  );

  // Turn 4: Unforeseen neutral path -> player refuses both sides without world reset or forced ending
  const neutralDirector = makeMockDirector({
    trajectoryNote: "Ren walks away from both factions as a neutral broker.",
    arcUpdates: [
      {
        arcId: "arc-redemption",
        status: "abandoned",
        phase: "fallout",
        conflict: null,
        stakes: null,
        pacing: null,
        threadUpdates: [],
        beatUpdates: [],
        agendaUpdates: [],
      },
    ],
    newArcs: [
      {
        id: "arc-neutral",
        title: "Independent Harbor Broker",
        phase: "setup",
        conflict: "Both Bima and the syndicate pressure Ren to choose a side.",
        stakes: "Maintaining independence in a polarized port.",
        pacing: "steady",
        threads: [
          {
            id: "t-neutral",
            summary: "Negotiate safe passage without swearing allegiance.",
            status: "open",
            relatedNpcIds: ["mara"],
            relatedQuestIds: [],
          },
        ],
        beats: [],
        npcAgendas: [],
      },
    ],
    questCandidates: [],
  });
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "turn-neutral",
    expectedRevision: rev,
    work: {
      kind: "turn",
      input:
        "Refuse both sides and stay neutral as an independent harbor broker.",
    },
    providerKey: "test-key",
    narratorGenerateText: makeMockNarrator({
      narrative:
        "You return the badge and the contraband key, choosing your own neutral path.",
      effects: [],
      choices: [],
      world: null,
      questProposal: null,
    }),
    directorGenerateText: neutralDirector,
  });
  const neutralRun = await waitForRun(db, session.id, "turn-neutral");
  await directorRunner.awaitPendingDirectorRuns(session.id);
  assert.equal(neutralRun.status, "committed");
  assert.equal(neutralRun.result.session.value.state.resources.coin, 175);
  assert.equal(
    neutralRun.result.session.value.state.world.flags.courier_saved,
    true,
  );
  dirState = db.getNarrativeDirectorState(session.id);
  assert.equal(
    dirState.arcs.find((a) => a.id === "arc-neutral").status,
    "active",
  );
  assert.equal(
    dirState.arcs.find((a) => a.id === "arc-redemption").status,
    "abandoned",
  );

  // Verify Director telemetry recorded in ai_requests (linked by requestId + byKind) and narrative_director_runs
  const heroTurnUsage = db.getUsageSummary(session.id, "turn-hero");
  assert.equal(heroTurnUsage.requests, 2); // 1 narrator + 1 narrative_director
  assert.equal(heroTurnUsage.byKind.turn.requests, 1);
  assert.equal(heroTurnUsage.byKind.narrative_director.requests, 1);

  const dirAiRows = db.getUsageSummary(session.id);
  assert.ok(dirAiRows.requests >= 8); // 4 narrator + 4 director
  assert.equal(dirAiRows.byKind.narrative_director.requests, 4);
  const dirTelemetry = db.listNarrativeDirectorRuns(session.id);
  assert.equal(dirTelemetry.length, 4);
  assert.equal(dirTelemetry[0].triggerReason, "player_deviation");
  assert.ok(dirTelemetry[0].latencyMs >= 0);
  assert.equal(dirTelemetry[0].inputTokens, 90);
  assert.equal(dirTelemetry[0].outputTokens, 55);
  assert.ok(dirTelemetry[0].inputChars > 0);
  assert.ok(dirTelemetry[0].outputChars > 0);

  // Export and import preserves NarrativeDirector state under new session id
  const exported = db.exportSave(session.id);
  assert.equal(exported.narrativeDirector.state.arcs.length, 4);
  const imported = db.importSave(exported);
  const importedDir = db.getNarrativeDirectorState(imported.sessionId);
  assert.equal(importedDir.sessionId, imported.sessionId);
  assert.equal(importedDir.arcs.length, 4);
});

test("rejects dead NPCs, unknown locations/quests, historical thread reopening, and arc caps", async (t) => {
  const { db } = createDb(t);
  const started = db.startSessionForDefinition({
    definition: makeDefinition(),
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-reject",
  });
  const session = started.session.value;
  const deadState = structuredClone(session.state);
  deadState.world.npcLifecycle = { corin: "dead" };
  deadState.world.activeCharacters = ["player", "mara", "bima"];
  deadState.facts.push({
    id: "fact-secret-cipher",
    text: "MARA_SECRET_CIPHER_CODE_991",
    visibility: "private",
    knownBy: ["mara"],
    createdAt: "2026-11-01T00:00:30.000Z",
    source: "story",
  });
  const updated = db.updateSession(
    session.id,
    { state: deadState },
    started.session.revision,
  );

  // Resource grants / arbitrary state mutations via DirectorProposalSchema must be rejected
  const resourceGrantCheck = directorDomain.DirectorProposalSchema.safeParse({
    trajectoryNote: null,
    arcUpdates: [],
    newArcs: [],
    questCandidates: [],
    effects: [{ type: "RESOURCE_CHANGE", target: "coin", value: 999 }],
  });
  assert.equal(resourceGrantCheck.success, false);

  // Seed initial state with 3 active arcs (at MAX_ACTIVE_ARCS), 1 resolved thread, 1 realized beat, and 1 promoted candidate
  const initialState = directorDomain.createInitialDirectorState(session.id);
  const seed = directorDomain.validateAndApplyDirectorProposal({
    current: initialState,
    proposal: {
      trajectoryNote: null,
      arcUpdates: [],
      newArcs: [
        {
          id: "arc-1",
          title: "Arc 1",
          phase: "climax",
          conflict: "c1",
          stakes: "s1",
          pacing: "steady",
          threads: [
            {
              id: "t-done",
              summary: "Already closed.",
              status: "resolved",
              relatedNpcIds: ["mara"],
              relatedQuestIds: [],
            },
          ],
          beats: [
            {
              id: "b-realized",
              summary: "Dock bell already rang.",
              triggerHint: "done",
              status: "realized",
              requiredNpcIds: ["mara"],
              requiredLocationIds: ["docks"],
              dependencies: [],
              visibility: "public",
              knownBy: ["player", "mara"],
            },
          ],
          npcAgendas: [],
        },
        {
          id: "arc-2",
          title: "Arc 2",
          phase: "setup",
          conflict: "c2",
          stakes: "s2",
          pacing: "steady",
          threads: [],
          beats: [],
          npcAgendas: [],
        },
        {
          id: "arc-3",
          title: "Arc 3",
          phase: "setup",
          conflict: "c3",
          stakes: "s3",
          pacing: "steady",
          threads: [],
          beats: [],
          npcAgendas: [],
        },
      ],
      questCandidates: [
        {
          id: "qc-promoted",
          title: "Already Promoted",
          summary: "Promoted quest.",
          issuerNpcId: "mara",
          relatedLocationIds: ["docks"],
          triggerHint: "accepted",
          status: "promoted",
        },
      ],
    },
    game: updated.definitionSnapshot,
    sessionState: updated.state,
    worldMap: updated.definitionSnapshot.worldMap,
    questState: db.getQuestSessionState(session.id),
    turnCount: 1,
    triggerReason: "major_world_change",
    runId: "r-seed",
    revision: updated.revision,
  });
  assert.equal(seed.acceptedCount, 4);
  assert.equal(seed.rejectedCount, 0);

  // Now attempt invalid proposals: dead NPC in thread/beat/knownBy/agenda/issuer,
  // unknown location/quest, phase regression, thread summary rewrite, realized beat revert,
  // self/cyclic beat dependencies, private-fact leak in public scope, 4th active arc, and candidate revert
  const invalidCheck = directorDomain.validateAndApplyDirectorProposal({
    current: seed.nextState,
    proposal: {
      trajectoryNote: null,
      arcUpdates: [
        {
          arcId: "arc-1",
          status: null,
          phase: "setup",
          conflict: null,
          stakes: null,
          pacing: null,
          threadUpdates: [
            {
              id: "t-done",
              summary: "Try to reopen history.",
              status: "open",
              relatedNpcIds: [],
              relatedQuestIds: [],
            },
            {
              id: "t-done",
              summary: "Try to rewrite resolved summary.",
              status: "resolved",
              relatedNpcIds: [],
              relatedQuestIds: [],
            },
            {
              id: "t-dead-npc",
              summary: "Ask dead Corin.",
              status: "open",
              relatedNpcIds: ["corin"],
              relatedQuestIds: [],
            },
            {
              id: "t-bad-quest",
              summary: "Unknown quest thread.",
              status: "open",
              relatedNpcIds: [],
              relatedQuestIds: ["quest-does-not-exist"],
            },
            {
              id: "t-leak",
              summary: "Publicly reveal MARA_SECRET_CIPHER_CODE_991.",
              status: "open",
              relatedNpcIds: ["bima"],
              relatedQuestIds: [],
            },
          ],
          beatUpdates: [
            {
              id: "b-realized",
              summary: "Rewrite realized beat.",
              triggerHint: "done",
              status: "proposed",
              requiredNpcIds: ["mara"],
              requiredLocationIds: ["docks"],
              dependencies: [],
              visibility: "public",
              knownBy: ["player", "mara"],
            },
            {
              id: "b-bad-loc",
              summary: "Meet at ghost island.",
              triggerHint: "arrive",
              status: "proposed",
              requiredNpcIds: [],
              requiredLocationIds: ["unknown-island"],
              dependencies: [],
              visibility: "public",
              knownBy: ["player"],
            },
            {
              id: "b-dead-req",
              summary: "Dead Corin shows up.",
              triggerHint: "arrive",
              status: "proposed",
              requiredNpcIds: ["corin"],
              requiredLocationIds: ["docks"],
              dependencies: [],
              visibility: "public",
              knownBy: ["player"],
            },
            {
              id: "b-self-dep",
              summary: "Self dependent beat.",
              triggerHint: "loop",
              status: "proposed",
              requiredNpcIds: [],
              requiredLocationIds: ["docks"],
              dependencies: ["b-self-dep"],
              visibility: "public",
              knownBy: ["player"],
            },
          ],
          agendaUpdates: [
            {
              npcId: "corin",
              motivation: "Revive self",
              currentPlan: "Walk back",
              pressure: "None",
            },
          ],
        },
      ],
      newArcs: [
        {
          id: "arc-4",
          title: "Fourth Arc Over Limit",
          phase: "setup",
          conflict: "c4",
          stakes: "s4",
          pacing: "steady",
          threads: [],
          beats: [],
          npcAgendas: [],
        },
      ],
      questCandidates: [
        {
          id: "qc-dead",
          title: "Dead Giver Quest",
          summary: "Corin asks for help.",
          issuerNpcId: "corin",
          relatedLocationIds: [],
          triggerHint: "talk",
          status: "proposed",
        },
        {
          id: "qc-promoted",
          title: "Revert Promoted",
          summary: "Try reverting promoted to proposed.",
          issuerNpcId: "mara",
          relatedLocationIds: ["docks"],
          triggerHint: "talk",
          status: "proposed",
        },
      ],
    },
    game: updated.definitionSnapshot,
    sessionState: updated.state,
    worldMap: updated.definitionSnapshot.worldMap,
    questState: db.getQuestSessionState(session.id),
    turnCount: 2,
    triggerReason: "major_world_change",
    runId: "r-invalid",
    revision: updated.revision,
  });

  assert.equal(invalidCheck.acceptedCount, 0);
  assert.ok(invalidCheck.rejectedCount >= 12);
  assert.ok(
    invalidCheck.rejectionReasons.some((r) =>
      r.includes("cannot regress phase"),
    ),
  );
  assert.ok(
    invalidCheck.rejectionReasons.some((r) => r.includes("cannot reopen")),
  );
  assert.ok(
    invalidCheck.rejectionReasons.some((r) =>
      r.includes("cannot rewrite summary"),
    ),
  );
  assert.ok(
    invalidCheck.rejectionReasons.some((r) =>
      r.includes("cannot modify historical realized beat"),
    ),
  );
  assert.ok(
    invalidCheck.rejectionReasons.some((r) =>
      r.includes('unknown quest "quest-does-not-exist"'),
    ),
  );
  assert.ok(
    invalidCheck.rejectionReasons.some((r) => r.includes("leaks private fact")),
  );
  assert.ok(invalidCheck.rejectionReasons.some((r) => r.includes("dead")));
  assert.ok(
    invalidCheck.rejectionReasons.some((r) => r.includes("unknown location")),
  );
  assert.ok(
    invalidCheck.rejectionReasons.some((r) => r.includes("depend on itself")),
  );
  assert.ok(
    invalidCheck.rejectionReasons.some((r) => r.includes("active arc limit")),
  );
  assert.ok(
    invalidCheck.rejectionReasons.some((r) =>
      r.includes("cannot modify terminal promoted candidate"),
    ),
  );
  assert.equal(invalidCheck.nextState.arcs.length, 3);
  assert.equal(
    invalidCheck.nextState.rejectedProposalsCount,
    invalidCheck.rejectedCount,
  );

  // Dead NPC in beat.knownBy is also rejected
  const deadKnownCheck = directorDomain.validateAndApplyDirectorProposal({
    current: seed.nextState,
    proposal: {
      trajectoryNote: null,
      arcUpdates: [
        {
          arcId: "arc-2",
          status: null,
          phase: null,
          conflict: null,
          stakes: null,
          pacing: null,
          threadUpdates: [],
          beatUpdates: [
            {
              id: "b-dead-known",
              summary: "Private to dead Corin.",
              triggerHint: "arrive",
              status: "proposed",
              requiredNpcIds: [],
              requiredLocationIds: ["docks"],
              dependencies: [],
              visibility: "private",
              knownBy: ["corin"],
            },
          ],
          agendaUpdates: [],
        },
      ],
      newArcs: [],
      questCandidates: [],
    },
    game: updated.definitionSnapshot,
    sessionState: updated.state,
    worldMap: updated.definitionSnapshot.worldMap,
    questState: db.getQuestSessionState(session.id),
    turnCount: 2,
    triggerReason: "major_world_change",
    runId: "r-dead-known",
    revision: updated.revision,
  });
  assert.equal(deadKnownCheck.acceptedCount, 0);
  assert.ok(
    deadKnownCheck.rejectionReasons.some(
      (r) => r.includes("knownBy") && r.includes("dead"),
    ),
  );

  // Closed/abandoned arc cannot be mutated even when update.status is null, and cyclic dependencies are rejected
  const resolvedSeed = directorDomain.validateAndApplyDirectorProposal({
    current: seed.nextState,
    proposal: {
      trajectoryNote: null,
      arcUpdates: [
        {
          arcId: "arc-2",
          status: "resolved",
          phase: "resolution",
          conflict: null,
          stakes: null,
          pacing: null,
          threadUpdates: [],
          beatUpdates: [],
          agendaUpdates: [],
        },
      ],
      newArcs: [
        {
          id: "arc-cycle",
          title: "Cycle Check",
          phase: "setup",
          conflict: "c-cycle",
          stakes: "s-cycle",
          pacing: "steady",
          threads: [],
          beats: [
            {
              id: "b-a",
              summary: "A",
              triggerHint: "t",
              status: "proposed",
              requiredNpcIds: [],
              requiredLocationIds: ["docks"],
              dependencies: ["b-b"],
              visibility: "public",
              knownBy: ["player"],
            },
            {
              id: "b-b",
              summary: "B",
              triggerHint: "t",
              status: "proposed",
              requiredNpcIds: [],
              requiredLocationIds: ["docks"],
              dependencies: ["b-a"],
              visibility: "public",
              knownBy: ["player"],
            },
          ],
          npcAgendas: [],
        },
      ],
      questCandidates: [],
    },
    game: updated.definitionSnapshot,
    sessionState: updated.state,
    worldMap: updated.definitionSnapshot.worldMap,
    questState: db.getQuestSessionState(session.id),
    turnCount: 3,
    triggerReason: "major_world_change",
    runId: "r-cycle",
    revision: updated.revision,
  });
  assert.ok(
    resolvedSeed.rejectionReasons.some((r) =>
      r.includes("cyclic beat dependencies"),
    ),
  );

  const mutateResolved = directorDomain.validateAndApplyDirectorProposal({
    current: resolvedSeed.nextState,
    proposal: {
      trajectoryNote: null,
      arcUpdates: [
        {
          arcId: "arc-2",
          status: null,
          phase: null,
          conflict: "Rewrite closed conflict",
          stakes: null,
          pacing: null,
          threadUpdates: [],
          beatUpdates: [],
          agendaUpdates: [],
        },
      ],
      newArcs: [],
      questCandidates: [],
    },
    game: updated.definitionSnapshot,
    sessionState: updated.state,
    worldMap: updated.definitionSnapshot.worldMap,
    questState: db.getQuestSessionState(session.id),
    turnCount: 4,
    triggerReason: "major_world_change",
    runId: "r-closed-mut",
    revision: updated.revision,
  });
  assert.equal(mutateResolved.acceptedCount, 0);
  assert.ok(
    mutateResolved.rejectionReasons.some((r) =>
      r.includes("cannot modify historical resolved arc"),
    ),
  );
});

test("enforces strict per-NPC privacy across Director prompt, Narrator guidance, and HTTP endpoint", async (t) => {
  const { db, dir } = createDb(t);
  const started = db.startSessionForDefinition({
    definition: makeDefinition(),
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-privacy",
  });
  let session = started.session.value;
  let rev = started.session.revision;

  // Add Mara-only private fact and Bima-only private fact
  const nextState = structuredClone(session.state);
  nextState.facts.push(
    {
      id: "fact-mara-secret",
      text: "MARA_ONLY_CIPHER_LOCATION_CELLAR",
      visibility: "private",
      knownBy: ["mara"],
      createdAt: "2026-11-01T00:01:00.000Z",
      source: "story",
    },
    {
      id: "fact-bima-secret",
      text: "BIMA_ONLY_SUSPECT_HARBORMASTER",
      visibility: "private",
      knownBy: ["bima"],
      createdAt: "2026-11-01T00:01:01.000Z",
      source: "story",
    },
  );
  session = db.updateSession(session.id, { state: nextState }, rev);

  // Run Director directly and inspect the prompt sent to the LLM
  const directorMock = makeMockDirector({
    trajectoryNote: "Harbor factions maneuver quietly.",
    arcUpdates: [],
    newArcs: [
      {
        id: "arc-privacy",
        title: "Dock Intrigue",
        phase: "rising",
        conflict: "Multiple agendas collide.",
        stakes: "Harbor security.",
        pacing: "steady",
        threads: [
          {
            id: "t-public",
            summary: "Public tension at the pier.",
            status: "open",
            relatedNpcIds: ["mara", "bima"],
            relatedQuestIds: [],
          },
        ],
        beats: [
          {
            id: "beat-mara-private",
            summary: "MARA_PRIVATE_ESCAPE_PLAN",
            triggerHint: "mara cornered",
            status: "proposed",
            requiredNpcIds: ["mara"],
            requiredLocationIds: ["docks"],
            dependencies: [],
            visibility: "private",
            knownBy: ["mara"],
          },
          {
            id: "beat-public",
            summary: "PUBLIC_BELL_RINGS",
            triggerHint: "evening arrives",
            status: "proposed",
            requiredNpcIds: [],
            requiredLocationIds: ["docks"],
            dependencies: [],
            visibility: "public",
            knownBy: ["player", "mara", "bima"],
          },
        ],
        npcAgendas: [
          {
            npcId: "mara",
            motivation: "MARA_MOTIVATION_PROTECT_CIPHER",
            currentPlan: "Smuggle crate at midnight.",
            pressure: "Constable sweeps.",
          },
          {
            npcId: "bima",
            motivation: "BIMA_MOTIVATION_ARREST_SMUGGLER",
            currentPlan: "Seal harbor gates.",
            pressure: "Dock pressure.",
          },
        ],
      },
    ],
    questCandidates: [],
  });

  await directorRunner.runNarrativeDirector({
    db,
    session,
    turnRequestId: "dir-priv-run",
    triggerReason: "major_world_change",
    turnCount: 1,
    questState: db.getQuestSessionState(session.id),
    worldMap: session.definitionSnapshot.worldMap,
    providerKey: "test-key",
    options: { generateText: directorMock },
  });

  const capturedPrompt = directorMock.calls[0].prompt;
  assert.equal(
    capturedPrompt.includes("MARA_ONLY_CIPHER_LOCATION_CELLAR"),
    false,
  );
  assert.equal(
    capturedPrompt.includes("BIMA_ONLY_SUSPECT_HARBORMASTER"),
    false,
  );
  assert.equal(capturedPrompt.includes("Mara hid the stolen cipher"), false);
  assert.equal(capturedPrompt.includes("Bima secretly suspects"), false);

  // Narrator context for Bima must NOT include Mara's private beat or Mara's agenda
  const bimaKnowledge = knowledgeApi.loadNarratorKnowledge({
    db,
    session,
    kind: "turn",
    playerAction: "Ask Bima about tonight.",
  });
  assert.equal(bimaKnowledge.principalNpcId, "bima");
  const bimaContext = contextApi.buildNarratorContext({
    session,
    history: bimaKnowledge.history,
    kind: "turn",
    playerAction: "Ask Bima about tonight.",
    worldMap: bimaKnowledge.worldMap,
    movement: bimaKnowledge.movement,
    lore: bimaKnowledge.lore,
    storySummaries: bimaKnowledge.storySummaries,
    episodicMemory: bimaKnowledge.episodicMemory,
    directorGuidance: bimaKnowledge.directorGuidance,
  });
  assert.ok(bimaContext.prompt.includes("BIMA_MOTIVATION_ARREST_SMUGGLER"));
  assert.ok(bimaContext.prompt.includes("PUBLIC_BELL_RINGS"));
  assert.equal(
    bimaContext.prompt.includes("MARA_MOTIVATION_PROTECT_CIPHER"),
    false,
  );
  assert.equal(bimaContext.prompt.includes("MARA_PRIVATE_ESCAPE_PLAN"), false);

  // Narrator context for Player (no principal NPC) must NOT include any NPC private agenda or Mara private beat
  const playerKnowledge = knowledgeApi.loadNarratorKnowledge({
    db,
    session,
    kind: "turn",
    playerAction: "Inspect the crates.",
  });
  assert.equal(playerKnowledge.principalNpcId, undefined);
  const playerContext = contextApi.buildNarratorContext({
    session,
    history: playerKnowledge.history,
    kind: "turn",
    playerAction: "Inspect the crates.",
    worldMap: playerKnowledge.worldMap,
    movement: playerKnowledge.movement,
    lore: playerKnowledge.lore,
    storySummaries: playerKnowledge.storySummaries,
    episodicMemory: playerKnowledge.episodicMemory,
    directorGuidance: playerKnowledge.directorGuidance,
  });
  assert.ok(playerContext.prompt.includes("PUBLIC_BELL_RINGS"));
  assert.equal(
    playerContext.prompt.includes("MARA_MOTIVATION_PROTECT_CIPHER"),
    false,
  );
  assert.equal(
    playerContext.prompt.includes("BIMA_MOTIVATION_ARREST_SMUGGLER"),
    false,
  );
  assert.equal(
    playerContext.prompt.includes("MARA_PRIVATE_ESCAPE_PLAN"),
    false,
  );

  // HTTP GET /api/sessions/:id/director and /memory stay loopback-only and player-scoped
  const server = serverApi.createHttpServer(
    { current: db, path: join(dir, "data.sqlite") },
    {
      development: true,
      allowedHosts: ["*"],
      backupDirectory: join(dir, "backups"),
      envFilePath: join(dir, ".env"),
    },
  );
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const getJson = (path) =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, path, method: "GET" },
        (res) => {
          let data = "";
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.on("end", () =>
            resolve({ status: res.statusCode, body: JSON.parse(data) }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });

  const dirRes = await getJson(`/api/sessions/${session.id}/director`);
  assert.equal(dirRes.status, 200);
  const dirJsonStr = JSON.stringify(dirRes.body);
  assert.equal(dirJsonStr.includes("MARA_MOTIVATION_PROTECT_CIPHER"), false);
  assert.equal(dirJsonStr.includes("BIMA_MOTIVATION_ARREST_SMUGGLER"), false);
  assert.equal(dirJsonStr.includes("MARA_PRIVATE_ESCAPE_PLAN"), false);
  assert.ok(dirJsonStr.includes("PUBLIC_BELL_RINGS"));
  assert.equal(dirRes.body.runs.length, 1);

  const memRes = await getJson(`/api/sessions/${session.id}/memory`);
  assert.equal(memRes.status, 200);
  assert.ok(Array.isArray(memRes.body.wake));
  assert.ok(Array.isArray(memRes.body.compressionRuns));
  assert.equal(typeof memRes.body.metrics.rawNotesCount, "number");
});

test("stagnation failure recovery, quest_command trigger, thread revisit/conclusion, pertinence filtering, and restart/backup persistence", async (t) => {
  const { db, dir, dbPath } = createDb(t);
  const started = db.startSessionForDefinition({
    definition: makeDefinition(),
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-lifecycle",
  });
  let session = started.session.value;
  let rev = started.session.revision;

  // 1. Seed 4 routine turns -> stagnationTurns = 4
  for (let i = 1; i <= 4; i += 1) {
    turnApi.startSessionRun(db, {
      sessionId: session.id,
      requestId: `stag-${i}`,
      expectedRevision: rev,
      work: { kind: "turn", input: `Wait quietly on the pier #${i}.` },
      providerKey: "test-key",
      narratorGenerateText: makeMockNarrator({
        narrative: "Fog drifts past the pilings.",
        effects: [],
        choices: [],
        world: null,
        questProposal: null,
      }),
    });
    const r = await waitForRun(db, session.id, `stag-${i}`);
    rev = r.result.session.revision;
    session = r.result.session.value;
  }

  // Turn 5 fails Director run -> must record failed run, reset stagnation, update lastDirectorTurn, and NOT loop on Turn 6
  let failCalls = 0;
  const failingDirector = async () => {
    failCalls += 1;
    throw new Error("Simulated Director provider outage");
  };
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "stag-5-fail",
    expectedRevision: rev,
    work: { kind: "turn", input: "Watch the quiet pier #5." },
    providerKey: "test-key",
    narratorGenerateText: makeMockNarrator({
      narrative: "Still quiet.",
      effects: [],
      choices: [],
      world: null,
      questProposal: null,
    }),
    directorGenerateText: failingDirector,
  });
  const r5 = await waitForRun(db, session.id, "stag-5-fail");
  await directorRunner.awaitPendingDirectorRuns(session.id);
  rev = r5.result.session.revision;
  assert.equal(failCalls, 1);
  const afterFailState = db.getNarrativeDirectorState(session.id);
  assert.equal(afterFailState.stagnationTurns, 0);
  assert.equal(afterFailState.rejectedProposalsCount, 1);
  assert.ok(afterFailState.lastDirectorTurn > 0);
  assert.equal(db.listNarrativeDirectorRuns(session.id)[0].status, "failed");

  // Turn 6 must NOT re-trigger failing Director immediately
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "stag-6-no-loop",
    expectedRevision: rev,
    work: { kind: "turn", input: "Check the dock ropes." },
    providerKey: "test-key",
    narratorGenerateText: makeMockNarrator({
      narrative: "The ropes are dry.",
      effects: [],
      choices: [],
      world: null,
      questProposal: null,
    }),
    directorGenerateText: failingDirector,
  });
  const r6 = await waitForRun(db, session.id, "stag-6-no-loop");
  await directorRunner.awaitPendingDirectorRuns(session.id);
  rev = r6.result.session.revision;
  assert.equal(failCalls, 1);

  // 2. Accept quest, then abandon via quest_command -> triggers Director automatically
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "qc-accept",
    expectedRevision: rev,
    work: {
      kind: "quest_command",
      command: { type: "accept", questId: "quest-rescue" },
    },
  });
  const acc = await waitForRun(db, session.id, "qc-accept");
  rev = acc.result.session.revision;

  const threadDirector = makeMockDirector({
    trajectoryNote: "Harbor ledger mystery waits in the background.",
    arcUpdates: [],
    newArcs: [
      {
        id: "arc-ledger",
        title: "Missing Harbor Ledger",
        phase: "setup",
        conflict: "Mara's ledger vanished from the pier office.",
        stakes: "Exposure of harbor bribes.",
        pacing: "steady",
        threads: [
          {
            id: "t-ledger",
            summary: "Ask Mara about the missing harbor ledger.",
            status: "open",
            relatedNpcIds: ["mara"],
            relatedQuestIds: [],
          },
        ],
        beats: [],
        npcAgendas: [],
      },
    ],
    questCandidates: [],
  });
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "qc-abandon",
    expectedRevision: rev,
    work: {
      kind: "quest_command",
      command: { type: "abandon", questId: "quest-rescue" },
    },
    providerKey: "test-key",
    directorGenerateText: threadDirector,
  });
  const ab = await waitForRun(db, session.id, "qc-abandon");
  await directorRunner.awaitPendingDirectorRuns(session.id);
  rev = ab.result.session.revision;
  session = ab.result.session.value;
  assert.equal(threadDirector.calls.length, 1);

  // 3. Pertinence filtering: in cellar with no NPCs and unrelated action, openThread & bare trajectoryNote are NOT injected
  const cellarState = structuredClone(session.state);
  cellarState.world.locationId = "cellar";
  cellarState.world.location = "Old Cellar";
  const irrelevantGuidance = directorDomain.selectDirectorGuidance({
    directorState: db.getNarrativeDirectorState(session.id),
    sessionState: cellarState,
    locationId: "cellar",
    participantNpcIds: [],
    playerAction: "Examine the damp stone floor.",
  });
  assert.equal(irrelevantGuidance, undefined);

  // Revisiting docks/Mara surfaces the open thread coherently, and Director can explicitly conclude it to resolved
  const revisitGuidance = directorDomain.selectDirectorGuidance({
    directorState: db.getNarrativeDirectorState(session.id),
    sessionState: session.state,
    locationId: "docks",
    participantNpcIds: ["mara"],
    playerAction: "Ask Mara about the ledger.",
  });
  assert.ok(revisitGuidance);
  assert.equal(revisitGuidance.arcs[0].openThreads[0].id, "t-ledger");

  // Advance 1 routine turn so cooldown (2 turns) has elapsed before concluding the arc on a flag milestone
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "turn-pre-conclude",
    expectedRevision: rev,
    work: { kind: "turn", input: "Walk toward the harbormaster's office." },
    providerKey: "test-key",
    narratorGenerateText: makeMockNarrator({
      narrative: "You approach the harbormaster's office.",
      effects: [],
      choices: [],
      world: null,
      questProposal: null,
    }),
  });
  const preConc = await waitForRun(db, session.id, "turn-pre-conclude");
  rev = preConc.result.session.revision;

  const concludeDirector = makeMockDirector({
    trajectoryNote: "Ledger mystery resolved.",
    arcUpdates: [
      {
        arcId: "arc-ledger",
        status: "resolved",
        phase: "resolution",
        conflict: null,
        stakes: null,
        pacing: null,
        threadUpdates: [
          {
            id: "t-ledger",
            summary: "Ask Mara about the missing harbor ledger.",
            status: "resolved",
            relatedNpcIds: ["mara"],
            relatedQuestIds: [],
          },
        ],
        beatUpdates: [],
        agendaUpdates: [],
      },
    ],
    newArcs: [],
    questCandidates: [],
  });
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "turn-conclude",
    expectedRevision: rev,
    work: {
      kind: "turn",
      input: "Expose the harbormaster ledger to close the matter.",
    },
    providerKey: "test-key",
    narratorGenerateText: makeMockNarrator({
      narrative: "You hand over the missing ledger, settling the debt.",
      effects: [{ type: "SET_FLAG", target: "courier_saved", value: true }],
      choices: [],
      world: null,
      questProposal: null,
    }),
    directorGenerateText: concludeDirector,
  });
  const conc = await waitForRun(db, session.id, "turn-conclude");
  await directorRunner.awaitPendingDirectorRuns(session.id);
  assert.equal(conc.status, "committed");
  assert.equal(
    db.getNarrativeDirectorState(session.id).arcs[0].unresolvedThreads[0]
      .status,
    "resolved",
  );

  // 4. Backup -> Close -> Restore -> Reopen persists all Director state & runs cleanly
  const backupPath = join(dir, "director-backup.sqlite");
  await db.backupTo(backupPath);
  db.close();

  const restoredPath = join(dir, "restored.sqlite");
  const restored = await databaseApi.GameDatabase.restoreFrom(
    backupPath,
    restoredPath,
  );
  t.after(() => {
    try {
      restored.close();
    } catch {}
  });
  const reopenedState = restored.getNarrativeDirectorState(session.id);
  assert.equal(reopenedState.arcs[0].status, "resolved");
  assert.equal(reopenedState.arcs[0].unresolvedThreads[0].status, "resolved");
  assert.ok(restored.listNarrativeDirectorRuns(session.id).length >= 3);
  restored.close();
});

test("hardening: dead NPC importSave round-trip, privacy leaks, beat immutability, sibling deps, arc pruning, pacing, runNarrativeDirector rejection, HTTP switch_side, session isolation, and v13->v14 migration", async (t) => {
  const { db, dir, dbPath } = createDb(t);
  const def = makeDefinition();
  def.questCatalog.quests[0].exclusiveGroupId = "dock-allegiance";
  def.questCatalog.quests[0].excludesQuestIds = ["quest-smuggler"];
  def.questCatalog.quests.push({
    version: 1,
    revision: 1,
    id: "quest-smuggler",
    title: "Join the Smugglers",
    description: "Side with the dock syndicate.",
    issuerNpcId: "mara",
    exclusiveGroupId: "dock-allegiance",
    prerequisites: [],
    excludesQuestIds: ["quest-rescue"],
    stages: [
      {
        id: "s1",
        title: "Deliver parcel",
        objectives: [
          {
            id: "o1",
            description: "Clear dock",
            condition: {
              kind: "flag",
              flagId: "courier_saved",
              equals: true,
            },
          },
        ],
      },
    ],
    completion: { mode: "all", stageIds: ["s1"] },
    rewards: [],
    consequences: { failure: [], abandon: [] },
    provenance: { kind: "authored", sourceId: def.id },
  });

  const startedA = db.startSessionForDefinition({
    definition: def,
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-iso-a",
  });
  const startedB = db.startSessionForDefinition({
    definition: def,
    expectedGameRevision: startedA.game.revision,
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-iso-b",
  });
  let sessionA = startedA.session.value;
  let revA = startedA.session.revision;
  const sessionB = startedB.session.value;

  // 1. Dead NPC agenda cleanup + resolving thread with dead NPC + importSave compatibility & corrupt ref rejection
  const stateWithSecret = structuredClone(sessionA.state);
  stateWithSecret.facts.push({
    id: "f-short",
    text: "X7_KEY",
    visibility: "private",
    knownBy: ["mara"],
    createdAt: "2026-11-01T00:01:00.000Z",
    source: "story",
  });
  sessionA = db.updateSession(sessionA.id, { state: stateWithSecret }, revA);
  revA = sessionA.revision;

  const seeded = directorDomain.validateAndApplyDirectorProposal({
    current: directorDomain.createInitialDirectorState(sessionA.id),
    proposal: {
      trajectoryNote: null,
      arcUpdates: [],
      newArcs: [
        {
          id: "arc-dead-clean",
          title: "Corin Thread",
          phase: "setup",
          conflict: "Track Corin.",
          stakes: "Dock safety.",
          pacing: "steady",
          threads: [
            {
              id: "t-corin",
              summary: "Escort Corin safely.",
              status: "open",
              relatedNpcIds: ["corin"],
              relatedQuestIds: [],
            },
          ],
          beats: [
            {
              id: "b-realized-lock",
              summary: "Corin arrived.",
              triggerHint: "dock arrival",
              status: "realized",
              requiredNpcIds: ["corin"],
              requiredLocationIds: ["docks"],
              dependencies: [],
              visibility: "public",
              knownBy: ["player", "corin"],
            },
          ],
          npcAgendas: [
            {
              npcId: "corin",
              motivation: "Survive the night.",
              currentPlan: "Hide by pier two.",
              pressure: "Syndicate scouts.",
            },
            {
              npcId: "mara",
              motivation: "Protect MARA_VAULT_LEDGER_SECRET at all costs.",
              currentPlan: "Bribe dockmaster silently.",
              pressure: "Constable sweep.",
            },
          ],
        },
      ],
      questCandidates: [
        {
          id: "qc-done",
          title: "Promoted Quest",
          summary: "Already promoted.",
          issuerNpcId: "mara",
          relatedLocationIds: ["docks"],
          triggerHint: "talk",
          status: "promoted",
        },
      ],
    },
    game: sessionA.definitionSnapshot,
    sessionState: sessionA.state,
    worldMap: sessionA.definitionSnapshot.worldMap,
    questState: db.getQuestSessionState(sessionA.id),
    turnCount: 1,
    triggerReason: "major_world_change",
    runId: "r-clean-1",
    revision: revA,
  });
  assert.equal(seeded.rejectedCount, 0);

  // Now Corin dies -> Director resolves t-corin while stale Corin agenda is auto-pruned
  const deadCorinState = structuredClone(sessionA.state);
  deadCorinState.world.npcLifecycle = { corin: "dead" };
  deadCorinState.world.activeCharacters = ["player", "mara", "bima"];
  sessionA = db.updateSession(sessionA.id, { state: deadCorinState }, revA);
  revA = sessionA.revision;

  const afterDeath = directorDomain.validateAndApplyDirectorProposal({
    current: seeded.nextState,
    proposal: {
      trajectoryNote: null,
      arcUpdates: [
        {
          arcId: "arc-dead-clean",
          status: null,
          phase: null,
          conflict: null,
          stakes: null,
          pacing: null,
          threadUpdates: [
            {
              id: "t-corin",
              summary: "Escort Corin safely.",
              status: "resolved",
              relatedNpcIds: ["corin"],
              relatedQuestIds: [],
            },
          ],
          beatUpdates: [],
          agendaUpdates: [],
        },
      ],
      newArcs: [],
      questCandidates: [],
    },
    game: sessionA.definitionSnapshot,
    sessionState: sessionA.state,
    worldMap: sessionA.definitionSnapshot.worldMap,
    questState: db.getQuestSessionState(sessionA.id),
    turnCount: 2,
    triggerReason: "major_world_change",
    runId: "r-clean-2",
    revision: revA,
  });
  assert.equal(afterDeath.rejectedCount, 0);
  assert.equal(
    afterDeath.nextState.arcs[0].unresolvedThreads[0].status,
    "resolved",
  );
  assert.equal(
    afterDeath.nextState.arcs[0].npcAgendas.some((a) => a.npcId === "corin"),
    false,
  );
  db.saveNarrativeDirectorState(afterDeath.nextState);

  // exportSave + importSave succeeds even though Corin died after arc creation
  const validBundle = db.exportSave(sessionA.id);
  const reimported = db.importSave(validBundle);
  assert.equal(
    db.getNarrativeDirectorState(reimported.sessionId).arcs[0].id,
    "arc-dead-clean",
  );

  // importSave with corrupted/unknown NPC reference must reject
  const badRefBundle = structuredClone(validBundle);
  badRefBundle.narrativeDirector.state.arcs[0].npcAgendas.push({
    npcId: "npc-does-not-exist",
    motivation: "Invalid",
    currentPlan: "Invalid",
    pressure: "Invalid",
    visibility: "private",
    knownBy: ["npc-does-not-exist"],
  });
  assert.throws(() => db.importSave(badRefBundle), /unknown NPC/);

  // 2. Privacy leaks (arc.title, trajectoryNote, short >=6 char secret, private npcAgenda into public field),
  //    beat secondary-field immutability, questCandidate promoted->discarded & knownQuestIds collision,
  //    and sibling-beat broken dependency rejection
  const hardeningCheck = directorDomain.validateAndApplyDirectorProposal({
    current: afterDeath.nextState,
    proposal: {
      trajectoryNote: "Mara protects MARA_VAULT_LEDGER_SECRET in secret.",
      arcUpdates: [
        {
          arcId: "arc-dead-clean",
          status: null,
          phase: null,
          conflict: null,
          stakes: null,
          pacing: null,
          threadUpdates: [],
          beatUpdates: [
            {
              id: "b-realized-lock",
              summary: "Corin arrived.",
              triggerHint: "MODIFIED_TRIGGER_HINT",
              status: "realized",
              requiredNpcIds: ["corin"],
              requiredLocationIds: ["docks"],
              dependencies: [],
              visibility: "public",
              knownBy: ["player", "corin"],
            },
            {
              id: "b-bad-sibling",
              summary: "Depends on unknown location sibling.",
              triggerHint: "never",
              status: "proposed",
              requiredNpcIds: [],
              requiredLocationIds: ["nonexistent-loc"],
              dependencies: [],
              visibility: "public",
              knownBy: ["player"],
            },
            {
              id: "b-depends-on-rejected",
              summary: "Valid on its own, but depends on b-bad-sibling.",
              triggerHint: "after sibling",
              status: "proposed",
              requiredNpcIds: [],
              requiredLocationIds: ["docks"],
              dependencies: ["b-bad-sibling"],
              visibility: "public",
              knownBy: ["player"],
            },
          ],
          agendaUpdates: [],
        },
      ],
      newArcs: [
        {
          id: "arc-leak-title",
          title: "Hunt for X7_KEY",
          phase: "setup",
          conflict: "Public conflict.",
          stakes: "High stakes.",
          pacing: "steady",
          threads: [],
          beats: [],
          npcAgendas: [],
        },
      ],
      questCandidates: [
        {
          id: "quest-rescue",
          title: "Colliding Quest ID",
          summary: "Collides with known quest.",
          issuerNpcId: "mara",
          relatedLocationIds: ["docks"],
          triggerHint: "talk",
          status: "proposed",
        },
        {
          id: "qc-done",
          title: "Promoted Quest",
          summary: "Try switching promoted to discarded.",
          issuerNpcId: "mara",
          relatedLocationIds: ["docks"],
          triggerHint: "talk",
          status: "discarded",
        },
      ],
    },
    game: sessionA.definitionSnapshot,
    sessionState: sessionA.state,
    worldMap: sessionA.definitionSnapshot.worldMap,
    questState: db.getQuestSessionState(sessionA.id),
    turnCount: 3,
    triggerReason: "major_world_change",
    runId: "r-hardening",
    revision: revA,
  });
  assert.equal(hardeningCheck.acceptedCount, 0);
  assert.ok(
    hardeningCheck.rejectionReasons.some(
      (r) => r.includes("trajectoryNote") && r.includes("private agenda"),
    ),
  );
  assert.ok(
    hardeningCheck.rejectionReasons.some(
      (r) => r.includes("arc-leak-title") && r.includes("f-short"),
    ),
  );
  assert.ok(
    hardeningCheck.rejectionReasons.some((r) =>
      r.includes("cannot modify historical realized beat"),
    ),
  );
  assert.ok(
    hardeningCheck.rejectionReasons.some((r) =>
      r.includes("was rejected or missing"),
    ),
  );
  assert.ok(
    hardeningCheck.rejectionReasons.some((r) =>
      r.includes("conflicts with an existing quest"),
    ),
  );
  assert.ok(
    hardeningCheck.rejectionReasons.some((r) =>
      r.includes("cannot modify terminal promoted candidate"),
    ),
  );

  // 3. End-to-end runNarrativeDirector rejection preserves DB arcs & logs rejectedCount > 0
  const arcsBeforeReject = db.getNarrativeDirectorState(sessionA.id).arcs;
  const rejectResult = await directorRunner.runNarrativeDirector({
    db,
    session: db.getSession(sessionA.id),
    turnRequestId: "dir-reject-e2e",
    triggerReason: "major_world_change",
    turnCount: 4,
    questState: db.getQuestSessionState(sessionA.id),
    worldMap: sessionA.definitionSnapshot.worldMap,
    providerKey: "test-key",
    options: {
      generateText: makeMockDirector({
        trajectoryNote: null,
        arcUpdates: [
          {
            arcId: "arc-dead-clean",
            status: null,
            phase: null,
            conflict: null,
            stakes: null,
            pacing: null,
            threadUpdates: [
              {
                id: "t-dead-e2e",
                summary: "Meet Corin",
                status: "open",
                relatedNpcIds: ["corin"],
                relatedQuestIds: [],
              },
            ],
            beatUpdates: [],
            agendaUpdates: [],
          },
        ],
        newArcs: [
          {
            id: "arc-dead-e2e",
            title: "Hunt for X7_KEY",
            phase: "setup",
            conflict: "Leaked secret.",
            stakes: "Broken.",
            pacing: "steady",
            threads: [],
            beats: [],
            npcAgendas: [],
          },
        ],
        questCandidates: [],
      }),
    },
  });
  assert.equal(rejectResult.status, "succeeded");
  assert.ok(rejectResult.rejectedCount > 0);
  assert.deepEqual(
    db.getNarrativeDirectorState(sessionA.id).arcs,
    arcsBeforeReject,
  );
  // Session B remains completely isolated (0 arcs, 0 runs)
  assert.equal(db.getNarrativeDirectorState(sessionB.id).arcs.length, 0);
  assert.equal(db.listNarrativeDirectorRuns(sessionB.id).length, 0);

  // 4. Long-campaign arc pruning (MAX_TOTAL_ARCS = 12) + pacing ordering/throttling
  let manyState = directorDomain.createInitialDirectorState(sessionB.id);
  for (let i = 1; i <= 12; i += 1) {
    manyState.arcs.push({
      id: `arc-hist-${i}`,
      title: `Historical Arc ${i}`,
      status: i <= 10 ? "resolved" : "active",
      phase: i <= 10 ? "resolution" : "setup",
      conflict: `c-${i}`,
      stakes: `s-${i}`,
      pacing: i === 11 ? "slow" : "urgent",
      unresolvedThreads: [
        {
          id: `th-${i}-1`,
          summary: `Mara thread ${i}-1`,
          status: "open",
          relatedNpcIds: ["mara"],
          relatedQuestIds: [],
          openedAtTurn: i,
        },
        {
          id: `th-${i}-2`,
          summary: `Mara thread ${i}-2`,
          status: "open",
          relatedNpcIds: ["mara"],
          relatedQuestIds: [],
          openedAtTurn: i,
        },
        {
          id: `th-${i}-3`,
          summary: `Mara thread ${i}-3`,
          status: "open",
          relatedNpcIds: ["mara"],
          relatedQuestIds: [],
          openedAtTurn: i,
        },
      ],
      candidateBeats: [],
      npcAgendas: [],
      provenance: {
        createdAtTurn: i,
        updatedAtTurn: i,
        triggerReason: "major_world_change",
        runId: `r-${i}`,
        revision: i,
      },
    });
  }
  const prunedAdd = directorDomain.validateAndApplyDirectorProposal({
    current: manyState,
    proposal: {
      trajectoryNote: null,
      arcUpdates: [],
      newArcs: [
        {
          id: "arc-hist-13",
          title: "New Arc 13",
          phase: "setup",
          conflict: "c-13",
          stakes: "s-13",
          pacing: "urgent",
          threads: [],
          beats: [],
          npcAgendas: [],
        },
      ],
      questCandidates: [],
    },
    game: sessionB.definitionSnapshot,
    sessionState: sessionB.state,
    worldMap: sessionB.definitionSnapshot.worldMap,
    questState: db.getQuestSessionState(sessionB.id),
    turnCount: 13,
    triggerReason: "major_world_change",
    runId: "r-13",
    revision: 1,
  });
  assert.equal(prunedAdd.rejectedCount, 0);
  assert.equal(prunedAdd.nextState.arcs.length, 12);
  assert.equal(
    prunedAdd.nextState.arcs.some((a) => a.id === "arc-hist-1"),
    false,
  );
  assert.ok(prunedAdd.nextState.arcs.some((a) => a.id === "arc-hist-13"));

  const pacedGuidance = directorDomain.selectDirectorGuidance({
    directorState: prunedAdd.nextState,
    sessionState: sessionB.state,
    locationId: "docks",
    participantNpcIds: ["mara"],
    playerAction: "Speak to Mara",
  });
  assert.equal(pacedGuidance.arcs[0].pacing, "urgent");
  assert.equal(pacedGuidance.arcs[0].openThreads.length, 3);
  assert.equal(pacedGuidance.arcs[1].pacing, "slow");
  assert.equal(pacedGuidance.arcs[1].openThreads.length, 2); // throttled by slow pacing

  // 5. HTTP POST /api/sessions/:id/turns & /quest-command (switch_side)
  const server = serverApi.createHttpServer(
    { current: db, path: dbPath },
    {
      development: true,
      allowedHosts: ["*"],
      backupDirectory: join(dir, "backups"),
      envFilePath: join(dir, ".env"),
    },
  );
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const postJson = (path, payload) =>
    new Promise((resolve, reject) => {
      const body = JSON.stringify(payload);
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
        },
        (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () =>
            resolve({ status: res.statusCode, body: JSON.parse(data) }),
          );
        },
      );
      req.on("error", reject);
      req.write(body);
      req.end();
    });

  // Accept quest-rescue then switch_side to quest-smuggler over HTTP
  const httpAccept = await postJson(
    `/api/sessions/${sessionB.id}/quests/commands`,
    {
      requestId: "http-qc-accept",
      expectedRevision: startedB.session.revision,
      command: { type: "accept", questId: "quest-rescue" },
    },
  );
  assert.equal(httpAccept.status, 202);
  const accRun = await waitForRun(db, sessionB.id, "http-qc-accept");
  assert.equal(accRun.status, "committed");

  const httpSwitch = await postJson(
    `/api/sessions/${sessionB.id}/quests/commands`,
    {
      requestId: "http-qc-switch",
      expectedRevision: accRun.result.session.revision,
      command: {
        type: "switch_side",
        fromQuestId: "quest-rescue",
        toQuestId: "quest-smuggler",
      },
    },
  );
  assert.equal(httpSwitch.status, 202);
  const swRun = await waitForRun(db, sessionB.id, "http-qc-switch");
  assert.equal(swRun.status, "committed");
  await directorRunner.awaitPendingDirectorRuns(sessionB.id);
  const swRuns = db.listNarrativeDirectorRuns(sessionB.id);
  assert.ok(swRuns.some((r) => r.turnRequestId === "http-qc-switch"));

  // HTTP POST /turns with stale expectedRevision returns 409 cleanly without external call or phantom Director run
  const httpTurnStale = await postJson(`/api/sessions/${sessionB.id}/turns`, {
    requestId: "http-turn-stale",
    expectedRevision: 999,
    input: "Look around the docks.",
  });
  assert.equal(httpTurnStale.status, 409);
  assert.equal(
    db
      .listNarrativeDirectorRuns(sessionB.id)
      .some((r) => r.turnRequestId === "http-turn-stale"),
    false,
  );

  // 6. Explicit v13 -> v14 migration creates narrative_director_state & narrative_director_runs
  const v13Dir = mkdtempSync(join(tmpdir(), "fworld-v13-dir-"));
  t.after(() => rmSync(v13Dir, { recursive: true, force: true }));
  const v13Path = join(v13Dir, "v13.sqlite");
  const migDb = new databaseApi.GameDatabase(v13Path);
  migDb.close();
  const rawV13 = new DatabaseSync(v13Path);
  rawV13.exec(`
    PRAGMA foreign_keys = OFF;
    DROP TABLE narrative_director_runs;
    DROP TABLE narrative_director_state;
    PRAGMA user_version = 13;
  `);
  rawV13.close();
  const upgraded = new databaseApi.GameDatabase(v13Path);
  upgraded.close();
  const verifyTables = new DatabaseSync(v13Path, { readOnly: true });
  const tableNames = verifyTables
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name);
  assert.ok(tableNames.includes("narrative_director_state"));
  assert.ok(tableNames.includes("narrative_director_runs"));
  assert.equal(
    verifyTables.prepare("PRAGMA user_version").get().user_version,
    14,
  );
  verifyTables.close();

  // 7. Minor edge-case hardening checks:
  //    (a) same-turn quest_command abandon bypasses sameTurn cooldown
  const sameTurnAbandon = directorDomain.evaluateDirectorTrigger({
    state: {
      ...directorDomain.createInitialDirectorState(sessionA.id),
      lastDirectorTurn: 5,
    },
    turnCount: 5,
    previousState: sessionA.state,
    nextState: sessionA.state,
    questEvents: [
      {
        eventId: "ev-abandon-same-turn",
        sequence: 1,
        turnCount: 5,
        occurredAt: "2026-11-01T00:05:00.000Z",
        type: "command",
        command: { type: "abandon", questId: "quest-rescue" },
      },
    ],
    playerAction: "Abandon quest quest-rescue",
  });
  assert.equal(sameTurnAbandon.shouldRun, true);
  assert.equal(sameTurnAbandon.reason, "player_deviation");

  //    (b) terminal questCandidate rejects title/summary edits even if status stays promoted;
  //        discarding an existing beat referencing a dead NPC succeeds;
  //        same-turn proposed npcAgenda cannot leak into trajectoryNote / public conflict
  const arcWithDeadBeat = directorDomain.validateAndApplyDirectorProposal({
    current: directorDomain.createInitialDirectorState(sessionA.id),
    proposal: {
      trajectoryNote: null,
      arcUpdates: [],
      newArcs: [
        {
          id: "arc-corin-beat",
          title: "Corin Beat Arc",
          phase: "setup",
          conflict: "c",
          stakes: "s",
          pacing: "steady",
          threads: [],
          beats: [
            {
              id: "b-corin-live",
              summary: "Corin meets at docks.",
              triggerHint: "arrive",
              status: "proposed",
              requiredNpcIds: ["corin"],
              requiredLocationIds: ["docks"],
              dependencies: [],
              visibility: "public",
              knownBy: ["player", "corin"],
            },
          ],
          npcAgendas: [],
        },
      ],
      questCandidates: [
        {
          id: "qc-perm",
          title: "Locked Title",
          summary: "Locked Summary",
          issuerNpcId: "mara",
          relatedLocationIds: ["docks"],
          triggerHint: "talk",
          status: "promoted",
        },
      ],
    },
    game: sessionA.definitionSnapshot,
    sessionState: {
      ...sessionA.state,
      world: { ...sessionA.state.world, npcLifecycle: {} },
    },
    worldMap: sessionA.definitionSnapshot.worldMap,
    questState: db.getQuestSessionState(sessionA.id),
    turnCount: 1,
    triggerReason: "major_world_change",
    runId: "r-edge-seed",
    revision: revA,
  });
  assert.equal(arcWithDeadBeat.rejectedCount, 0);

  const edgeCheck = directorDomain.validateAndApplyDirectorProposal({
    current: arcWithDeadBeat.nextState,
    proposal: {
      trajectoryNote: "Leak SAME_TURN_AGENDA_TOKEN_777 to trajectoryNote.",
      arcUpdates: [
        {
          arcId: "arc-corin-beat",
          status: null,
          phase: null,
          conflict: null,
          stakes: null,
          pacing: null,
          threadUpdates: [],
          beatUpdates: [
            {
              id: "b-corin-live",
              summary: "Corin meets at docks.",
              triggerHint: "arrive",
              status: "discarded",
              requiredNpcIds: ["corin"],
              requiredLocationIds: ["docks"],
              dependencies: [],
              visibility: "public",
              knownBy: ["player", "corin"],
            },
          ],
          agendaUpdates: [],
        },
      ],
      newArcs: [
        {
          id: "arc-same-turn-agenda",
          title: "Same Turn Agenda Test",
          phase: "setup",
          conflict: "Normal public conflict.",
          stakes: "Normal stakes.",
          pacing: "steady",
          threads: [],
          beats: [],
          npcAgendas: [
            {
              npcId: "mara",
              motivation: "Guard SAME_TURN_AGENDA_TOKEN_777 in the cellar.",
              currentPlan: "Hide the ledger.",
              pressure: "Bima patrol.",
            },
          ],
        },
      ],
      questCandidates: [
        {
          id: "qc-perm",
          title: "Mutated Title",
          summary: "Locked Summary",
          issuerNpcId: "mara",
          relatedLocationIds: ["docks"],
          triggerHint: "talk",
          status: "promoted",
        },
      ],
    },
    game: sessionA.definitionSnapshot,
    sessionState: sessionA.state, // corin is dead in sessionA.state
    worldMap: sessionA.definitionSnapshot.worldMap,
    questState: db.getQuestSessionState(sessionA.id),
    turnCount: 2,
    triggerReason: "major_world_change",
    runId: "r-edge-verify",
    revision: revA,
  });
  assert.equal(
    edgeCheck.nextState.arcs[0].candidateBeats[0].status,
    "discarded",
  );
  assert.equal(edgeCheck.nextState.trajectoryNote, undefined);
  assert.ok(
    edgeCheck.rejectionReasons.some(
      (r) => r.includes("trajectoryNote") && r.includes("private agenda"),
    ),
  );
  assert.ok(
    edgeCheck.rejectionReasons.some((r) =>
      r.includes("cannot modify terminal promoted candidate"),
    ),
  );

  //    (c) milestone turn with Director disabled updates lastEvaluatedTurn & stagnationTurns while recording skipped
  const disabledSess = db.startSessionForDefinition({
    definition: def,
    expectedGameRevision: startedB.game.revision,
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-disabled-dir",
  }).session;
  turnApi.startSessionRun(db, {
    sessionId: disabledSess.value.id,
    requestId: "turn-disabled-milestone",
    expectedRevision: disabledSess.revision,
    enableDirector: false,
    work: { kind: "turn", input: "Trigger flag while director disabled." },
    providerKey: "test-key",
    narratorGenerateText: makeMockNarrator({
      narrative: "Flag flipped with director disabled.",
      effects: [{ type: "SET_FLAG", target: "courier_saved", value: true }],
      choices: [],
      world: null,
      questProposal: null,
    }),
  });
  const disRun = await waitForRun(
    db,
    disabledSess.value.id,
    "turn-disabled-milestone",
  );
  assert.equal(disRun.status, "committed");
  await directorRunner.awaitPendingDirectorRuns(disabledSess.value.id);
  const disDirState = db.getNarrativeDirectorState(disabledSess.value.id);
  assert.ok(disDirState.lastEvaluatedTurn > 0);
  assert.equal(disDirState.stagnationTurns, 0);
  assert.equal(
    db.listNarrativeDirectorRuns(disabledSess.value.id)[0].status,
    "skipped",
  );
});

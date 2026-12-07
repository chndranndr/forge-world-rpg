import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createServer as createViteServer } from "vite";

// Phase 6 criterion 6.3: player / NPC / narrator-Director / system knowledge
// scopes are enforced at retrieval and at narrator context assembly.
//
// Marker grammar: MARKER-<WHO>-<WHAT>. WHO names the audience set that is
// allowed to learn the text; the matrix below is the single source of truth.
const VISIBLE_TO = {
  PUB: ["player", "mara", "bima"],
  P: ["player"],
  A: ["mara"],
  B: ["bima"],
  AP: ["player", "mara"],
  AB: ["mara", "bima"],
  SYS: [],
};
const AUDIENCES = ["player", "mara", "bima"];
const MARKER_PATTERN = /MARKER-([A-Z]+)-([A-Z]+)/g;

let vite;
let databaseApi;
let optmem;
let memoryStorage;
let directorDomain;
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
    optmem,
    memoryStorage,
    directorDomain,
    knowledgeApi,
    contextApi,
    serverApi,
  ] = await Promise.all([
    vite.ssrLoadModule("/server/db.ts"),
    vite.ssrLoadModule("/shared/optmem.ts"),
    vite.ssrLoadModule("/server/memory-storage.ts"),
    vite.ssrLoadModule("/shared/narrative-director.ts"),
    vite.ssrLoadModule("/server/agent/knowledge.ts"),
    vite.ssrLoadModule("/server/agent/context.ts"),
    vite.ssrLoadModule("/server/main.ts"),
  ]);
});

test.after(async () => {
  await vite?.close();
});

const cleanupStacks = new WeakMap();

/** Registers a cleanup that runs LIFO so DBs close before their directory is removed. */
function onCleanup(t, fn) {
  let stack = cleanupStacks.get(t);
  if (!stack) {
    stack = [];
    cleanupStacks.set(t, stack);
    t.after(async () => {
      for (const cleanup of stack.reverse()) {
        try {
          await cleanup();
        } catch {}
      }
    });
  }
  stack.push(fn);
}

function createDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "fworld-scope-"));
  onCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openDb(t, dbPath) {
  const db = new databaseApi.GameDatabase(dbPath);
  onCleanup(t, () => db.close());
  return db;
}

function makeDefinition() {
  return {
    id: "scope-game",
    title: "Lantern Harbor",
    description: "Knowledge scope fixture.",
    genre: "mystery",
    tone: "noir",
    language: "en",
    scenario: {
      setting: "Harbor District",
      startingSituation: "Fog covers the old pier.",
      worldRules: "Secrets stay with their owners.",
    },
    attributes: [{ id: "wit", name: "Wit", min: 0, max: 10, defaultValue: 5 }],
    resources: [{ id: "coin", name: "Coin", min: 0, initialValue: 20 }],
    relationships: [
      { id: "trust", name: "Trust", min: -100, max: 100, defaultValue: 0 },
    ],
    items: [],
    player: { name: "Ren", attributes: {}, resources: {} },
    npcs: [
      {
        id: "mara",
        name: "Mara",
        description: "Archivist.",
        personality: ["sharp"],
        role: "Archivist",
        goals: ["Guard the ledger"],
        privateKnowledge: [
          "MARKER-A-PRIVKNOW the vault key hides in the lantern.",
        ],
        initialRelationships: { trust: 0 },
      },
      {
        id: "bima",
        name: "Bima",
        description: "Inspector.",
        personality: ["observant"],
        role: "Inspector",
        goals: ["Crack the smuggling ring"],
        privateKnowledge: ["MARKER-B-PRIVKNOW the warrant names the lantern."],
        initialRelationships: { trust: 0 },
      },
    ],
    startingInventory: [],
    worldMap: {
      locations: [
        {
          id: "pier",
          name: "Old Pier",
          aliases: [],
          npcIds: ["mara", "bima"],
        },
      ],
      connections: [],
      flags: {},
    },
    startingLocationId: "pier",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

function makeNote({ sessionId, visibility, knownBy, seq, content }) {
  const scope = optmem.buildMemoryScopeKey(visibility, knownBy);
  const contentDigest = optmem.computeMemoryDigest({
    scopeKey: scope.scopeKey,
    category: "event",
    content,
  });
  return {
    id: `mem-${contentDigest.slice(0, 24)}`,
    sessionId,
    scopeKey: scope.scopeKey,
    visibility: scope.visibility,
    knownBy: scope.knownBy,
    sourceKind: "message_turn",
    sourceFromSeq: seq,
    sourceToSeq: seq,
    sourceMessageIds: [],
    salience: 7,
    category: "event",
    entityIds: ["pier"],
    content,
    contentDigest,
    schemaVersion: optmem.OPTMEM_SCHEMA_VERSION,
    createdAt: "2026-11-01T00:00:00.000Z",
  };
}

function makeBeat(id, who, knownBy, visibility = "private") {
  return {
    id,
    summary: `Beat ${id} MARKER-${who}-BEAT near the lantern vault.`,
    triggerHint: `lantern vault ${id}`,
    status: "proposed",
    requiredNpcIds: [],
    requiredLocationIds: [],
    dependencies: [],
    visibility,
    knownBy,
  };
}

function makeAgenda(npcId, who) {
  return {
    npcId,
    motivation: `Agenda motive MARKER-${who}-AGENDA`,
    currentPlan: `Plan of ${npcId} around the lantern vault.`,
    pressure: `Pressure on ${npcId}.`,
    visibility: "private",
    knownBy: [npcId],
  };
}

function makeDirectorState(sessionId) {
  const provenance = {
    createdAtTurn: 1,
    updatedAtTurn: 1,
    triggerReason: "major_world_change",
    runId: "scope-run",
    revision: 1,
  };
  return {
    version: 1,
    sessionId,
    lastEvaluatedTurn: 1,
    lastDirectorTurn: 1,
    lastDirectorRevision: 1,
    stagnationTurns: 0,
    trajectoryNote: "MARKER-PUB-TRAJECTORY the harbor holds its breath.",
    arcs: [
      {
        id: "arc-one",
        title: "Lantern Vault Intrigue",
        status: "active",
        phase: "rising",
        conflict: "Everyone wants the lantern vault.",
        stakes: "Control of the harbor.",
        pacing: "urgent",
        unresolvedThreads: [
          {
            id: "thread-pub",
            summary: "MARKER-PUB-THREAD the lantern vault is watched.",
            status: "open",
            relatedNpcIds: ["mara", "bima"],
            relatedQuestIds: [],
            openedAtTurn: 1,
          },
        ],
        candidateBeats: [
          makeBeat("beat-pub", "PUB", ["player", "mara", "bima"], "public"),
          makeBeat("beat-a", "A", ["mara"]),
          makeBeat("beat-b", "B", ["bima"]),
          makeBeat("beat-ab", "AB", ["mara", "bima"]),
        ],
        npcAgendas: [makeAgenda("mara", "A"), makeAgenda("bima", "B")],
        provenance,
      },
      {
        id: "arc-two",
        title: "Quiet Lantern Rumours",
        status: "active",
        phase: "setup",
        conflict: "Rumours about the lantern spread.",
        stakes: "Public trust.",
        pacing: "urgent",
        unresolvedThreads: [],
        candidateBeats: [
          makeBeat("beat-p", "P", ["player"]),
          makeBeat("beat-sys", "SYS", []),
          makeBeat("beat-pub-2", "PUB", [], "public"),
        ],
        npcAgendas: [],
        provenance,
      },
    ],
    questCandidates: [],
    rejectedProposalsCount: 0,
  };
}

function seedFacts(state) {
  const fact = (id, who, knownBy, visibility = "private") => ({
    id,
    text: `Lantern vault fact MARKER-${who}-FACT`,
    visibility,
    knownBy,
    createdAt: "2026-11-01T00:01:00.000Z",
    source: "story",
  });
  state.facts.push(
    fact("fact-pub", "PUB", [], "public"),
    fact("fact-p", "P", ["player"]),
    fact("fact-a", "A", ["mara"]),
    fact("fact-b", "B", ["bima"]),
    fact("fact-ap", "AP", ["player", "mara"]),
    fact("fact-sys", "SYS", []),
  );
}

/** Creates the fixture session on a fresh disposable DB and returns handles. */
async function seedSession(t) {
  const dir = createDir(t);
  const dbPath = join(dir, "data.sqlite");
  let db = openDb(t, dbPath);
  const started = db.startSessionForDefinition({
    definition: makeDefinition(),
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "scope-start",
  });
  const session = started.session.value;

  // Private facts + private chat messages committed through the real pipeline.
  db.startRun({
    sessionId: session.id,
    requestId: "scope-turn-1",
    inputHash: "scope-1",
    expectedRevision: started.session.revision,
    kind: "turn",
  });
  const state = structuredClone(session.state);
  seedFacts(state);
  const message = (sequence, who, visibility, knownBy) => ({
    id: `scope-msg-${sequence}`,
    sessionId: session.id,
    turnId: `scope-turn-${sequence}`,
    sequence,
    role: "NARRATOR",
    content: `Lantern vault whisper MARKER-${who}-MSG`,
    visibility,
    knownBy,
    createdAt: "2026-11-01T00:01:00.000Z",
  });
  db.commitRun(session.id, "scope-turn-1", {
    state,
    messages: [
      message(0, "PUB", "public", ["player", "mara", "bima"]),
      message(1, "P", "private", ["player"]),
      message(2, "A", "private", ["mara"]),
      message(3, "B", "private", ["bima"]),
    ],
    result: {
      session: { value: session, revision: 2 },
      messages: [],
      choices: [],
    },
  });

  db.saveNarrativeDirectorState(makeDirectorState(session.id));
  db.close();

  // Private memory notes, two per scope so each scope gets a merged parent.
  const raw = new DatabaseSync(dbPath);
  raw.exec("BEGIN IMMEDIATE");
  const scopes = [
    ["PUB", "public", []],
    ["P", "private", ["player"]],
    ["A", "private", ["mara"]],
    ["B", "private", ["bima"]],
    ["AP", "private", ["player", "mara"]],
    ["AB", "private", ["mara", "bima"]],
    ["SYS", "private", []],
  ];
  let seq = 100;
  const notes = scopes.flatMap(([who, visibility, knownBy]) =>
    ["first", "second"].map((ordinal) =>
      makeNote({
        sessionId: session.id,
        visibility,
        knownBy,
        seq: (seq += 1),
        content: `Lantern vault ${ordinal} memory MARKER-${who}-MEM`,
      }),
    ),
  );
  memoryStorage.appendMemoryNotes(raw, session.id, notes);
  raw.exec("COMMIT");
  raw.close();

  db = openDb(t, dbPath);
  await db.rebuildMemoryTree(session.id);
  return { db, dbPath, dir, sessionId: session.id };
}

/** Returns the set of "WHO-WHAT" markers present in the serialized value. */
function markersIn(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return new Set(
    [...text.matchAll(MARKER_PATTERN)].map(
      (match) => `${match[1]}-${match[2]}`,
    ),
  );
}

function forbiddenMarkers(value, audience, extraAllowed = []) {
  return [...markersIn(value)].filter((marker) => {
    if (extraAllowed.includes(marker)) return false;
    const who = marker.split("-")[0];
    return !VISIBLE_TO[who].includes(audience);
  });
}

function assertScoped(label, value, audience, { expect, extraAllowed } = {}) {
  assert.deepEqual(
    forbiddenMarkers(value, audience, extraAllowed),
    [],
    `${label}: out-of-scope knowledge reached audience "${audience}"`,
  );
  const present = markersIn(value);
  for (const marker of expect ?? []) {
    assert.ok(
      present.has(marker),
      `${label}: expected ${marker} to be visible to "${audience}" (non-vacuous check)`,
    );
  }
}

function allTreeNodeIds(dbPath, sessionId) {
  const inspect = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return inspect
      .prepare("SELECT id FROM memory_tree_nodes WHERE session_id = ?")
      .all(sessionId)
      .map((row) => String(row.id));
  } finally {
    inspect.close();
  }
}

/** Memory markers each audience may see; non-vacuity expectations. */
const EXPECTED_MEMORY = {
  player: ["PUB-MEM", "P-MEM", "AP-MEM"],
  mara: ["PUB-MEM", "A-MEM", "AP-MEM", "AB-MEM"],
  bima: ["PUB-MEM", "B-MEM", "AB-MEM"],
};

/** Runs wake / recall / zoom / legacy search for every audience. */
function probeMemory(db, dbPath, sessionId, label) {
  const nodeIds = allTreeNodeIds(dbPath, sessionId);
  assert.ok(nodeIds.length >= 14, `${label}: tree has nodes for every scope`);
  const seen = {};
  for (const audience of AUDIENCES) {
    const wake = db.wakeMemory(sessionId, { audienceId: audience });
    assert.ok(wake.length > 0, `${label}: wake for ${audience} is non-empty`);
    const wakeLarge = db.wakeMemory(sessionId, {
      audienceId: audience,
      maxNodes: 64,
      maxChars: 50_000,
    });
    const recall = db.recallMemory(sessionId, {
      audienceId: audience,
      query: "lantern vault memory",
      limit: 50,
      maxChars: 50_000,
    });
    // Adversarial queries: name every foreign marker and its scope directly.
    const probing = db.recallMemory(sessionId, {
      audienceId: audience,
      query:
        "MARKER-A-MEM MARKER-B-MEM MARKER-P-MEM MARKER-SYS-MEM MARKER-AP-MEM MARKER-AB-MEM",
      entityIds: ["mara", "bima", "player", "pier"],
      limit: 50,
      maxChars: 50_000,
    });
    const zoomed = [];
    const zoomedIds = [];
    for (const nodeId of nodeIds) {
      const result = db.zoomMemory(sessionId, {
        audienceId: audience,
        nodeId,
        depth: 4,
      });
      if (result !== null) {
        zoomed.push(result);
        zoomedIds.push(nodeId);
      }
    }
    assert.ok(zoomed.length > 0, `${label}: ${audience} can zoom own nodes`);
    assert.ok(
      zoomed.length < nodeIds.length,
      `${label}: ${audience} cannot zoom every node`,
    );
    const search = db.searchMemory(
      sessionId,
      "lantern vault whisper",
      audience === "player" ? undefined : audience,
    );

    assertScoped(`${label} wake`, wake, audience);
    assertScoped(`${label} wake(max)`, wakeLarge, audience, {
      expect: EXPECTED_MEMORY[audience],
    });
    assertScoped(`${label} recall`, recall, audience, {
      expect: EXPECTED_MEMORY[audience],
    });
    assertScoped(`${label} adversarial recall`, probing, audience);
    assertScoped(`${label} zoom`, zoomed, audience, {
      expect: EXPECTED_MEMORY[audience],
    });
    assertScoped(`${label} searchMemory`, search, audience);
    seen[audience] = {
      wake: [...markersIn(wakeLarge)].sort(),
      recall: [...markersIn(recall)].sort(),
      zoom: [...markersIn(zoomed)].sort(),
      zoomableNodes: zoomed.length,
      search: [...markersIn(search)].sort(),
    };
  }
  return seen;
}

function seededDirectorState(db, sessionId) {
  return db.getNarrativeDirectorState(sessionId);
}

/** Director guidance for the player-audience turn and each NPC principal turn. */
function probeDirectorGuidance(db, sessionId, label) {
  const directorState = seededDirectorState(db, sessionId);
  const session = db.getSession(sessionId);
  const select = (principalNpcId) =>
    directorDomain.selectDirectorGuidance({
      directorState,
      sessionState: session.state,
      locationId: "pier",
      participantNpcIds: ["mara", "bima"],
      ...(principalNpcId ? { principalNpcId } : {}),
      playerAction: "Study the lantern vault.",
    });
  const expected = {
    player: ["PUB-BEAT", "P-BEAT", "PUB-TRAJECTORY"],
    mara: ["PUB-BEAT", "A-BEAT", "AB-BEAT", "A-AGENDA"],
    bima: ["PUB-BEAT", "B-BEAT", "AB-BEAT", "B-AGENDA"],
  };
  const seen = {};
  for (const [audience, principal] of [
    ["player", undefined],
    ["mara", "mara"],
    ["bima", "bima"],
  ]) {
    const guidance = select(principal);
    assert.ok(guidance, `${label}: guidance exists for ${audience}`);
    assertScoped(`${label} guidance`, guidance, audience, {
      expect: expected[audience],
    });
    seen[audience] = [...markersIn(guidance)].sort();
  }
  // Player-audience guidance must carry no agenda at all.
  assert.ok(
    select(undefined).arcs.every((arc) => arc.npcAgenda === undefined),
    `${label}: player-audience guidance has no NPC agenda`,
  );
  return seen;
}

function narratorPrompt(built) {
  return `${built.system}\n${built.prompt}`;
}

function buildScopedContext(db, sessionId, playerAction) {
  const session = db.getSession(sessionId);
  const knowledge = knowledgeApi.loadNarratorKnowledge({
    db,
    session,
    kind: "turn",
    playerAction,
  });
  const input = {
    session,
    history: knowledge.history,
    kind: "turn",
    playerAction,
    worldMap: knowledge.worldMap,
    movement: knowledge.movement,
    lore: knowledge.lore,
    storySummaries: knowledge.storySummaries,
    episodicMemory: knowledge.episodicMemory,
    directorGuidance: knowledge.directorGuidance,
  };
  return { knowledge, input, built: contextApi.buildNarratorContext(input) };
}

/** Full narrator context + repair prompt for player, A and B principals. */
function probeContextAndRepair(db, sessionId, label) {
  const cases = [
    {
      audience: "player",
      action: "Study the lantern vault.",
      principal: undefined,
      // Narrator-only (system) facts are legitimately given to the player-side
      // narrator; they are not NPC knowledge and never reach NPC prompts.
      extraAllowed: ["SYS-FACT"],
      expect: [
        "PUB-FACT",
        "P-FACT",
        "AP-FACT",
        "SYS-FACT",
        "PUB-BEAT",
        "P-MEM",
      ],
    },
    {
      audience: "mara",
      action: "Ask Mara about the lantern vault.",
      principal: "mara",
      extraAllowed: [],
      expect: [
        "PUB-FACT",
        "A-FACT",
        "AP-FACT",
        "A-PRIVKNOW",
        "A-AGENDA",
        "A-MEM",
      ],
    },
    {
      audience: "bima",
      action: "Ask Bima about the lantern vault.",
      principal: "bima",
      extraAllowed: [],
      expect: ["PUB-FACT", "B-FACT", "B-PRIVKNOW", "B-AGENDA", "B-MEM"],
    },
  ];
  const seen = {};
  for (const entry of cases) {
    const { knowledge, input, built } = buildScopedContext(
      db,
      sessionId,
      entry.action,
    );
    assert.equal(
      knowledge.principalNpcId,
      entry.principal,
      `${label}: principal`,
    );
    const prompt = narratorPrompt(built);
    assertScoped(`${label} context`, prompt, entry.audience, {
      expect: entry.expect,
      extraAllowed: entry.extraAllowed,
    });
    // Retrieval feeding the context is scoped too.
    assertScoped(
      `${label} episodic memory`,
      knowledge.episodicMemory,
      entry.audience,
    );
    assertScoped(`${label} history`, knowledge.history, entry.audience);

    const repair = contextApi.buildNarratorRepair(
      built.prompt,
      JSON.stringify({ narrative: "The lantern flickers.", effects: [] }),
      "Effect target is not a known entity.",
      undefined,
      input,
      built.telemetry,
    );
    assertScoped(`${label} repair`, repair.prompt, entry.audience, {
      expect: entry.expect,
      extraAllowed: entry.extraAllowed,
    });
    seen[entry.audience] = {
      context: [...markersIn(prompt)].sort(),
      repair: [...markersIn(repair.prompt)].sort(),
    };
  }
  return seen;
}

async function startHttp(t, db, dbPath, dir) {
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
  onCleanup(t, () => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return (path) =>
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
}

/** The /director and /memory HTTP projections are player-audience only. */
async function probeHttp(t, ctx, label) {
  const getJson = await startHttp(t, ctx.db, ctx.dbPath, ctx.dir);
  const director = await getJson(`/api/sessions/${ctx.sessionId}/director`);
  assert.equal(director.status, 200);
  assertScoped(`${label} GET /director`, director.body, "player", {
    expect: ["PUB-BEAT", "P-BEAT", "PUB-THREAD"],
  });
  const directorText = JSON.stringify(director.body);
  assert.equal(directorText.includes("AGENDA"), false, `${label}: no agenda`);
  assert.ok(
    director.body.state.arcs.every((arc) => arc.npcAgendas === undefined),
    `${label}: no npcAgendas field in projection`,
  );
  const memory = await getJson(`/api/sessions/${ctx.sessionId}/memory`);
  assert.equal(memory.status, 200);
  assertScoped(`${label} GET /memory`, memory.body, "player");
  return {
    director: [...markersIn(director.body)].sort(),
    memory: [...markersIn(memory.body)].sort(),
  };
}

test("memory wake/recall/zoom/search never cross principal scopes (player, NPC A, NPC B, system)", async (t) => {
  const ctx = await seedSession(t);
  const seen = probeMemory(ctx.db, ctx.dbPath, ctx.sessionId, "original");
  // System-scope (no known principal) memory is unreachable for everyone.
  for (const audience of AUDIENCES) {
    assert.equal(seen[audience].wake.includes("SYS-MEM"), false);
    assert.equal(seen[audience].zoom.includes("SYS-MEM"), false);
  }
  // A shared player+A scope is invisible to B; B-only is invisible to the rest.
  assert.equal(seen.bima.zoom.includes("AP-MEM"), false);
  assert.equal(seen.mara.zoom.includes("B-MEM"), false);
  assert.equal(seen.player.zoom.includes("B-MEM"), false);
  assert.equal(seen.player.zoom.includes("A-MEM"), false);
  // Legacy message search: private chat lines stay with their owners.
  assert.ok(seen.player.search.includes("P-MSG"));
  assert.ok(seen.mara.search.includes("A-MSG"));
  assert.ok(seen.bima.search.includes("B-MSG"));
});

test("Director guidance and the /director projection never expose other principals' agendas or non-visible beats", async (t) => {
  const ctx = await seedSession(t);
  probeDirectorGuidance(ctx.db, ctx.sessionId, "original");
  const http = await probeHttp(t, ctx, "original");
  assert.ok(http.director.includes("PUB-BEAT"));
  assert.equal(http.director.includes("SYS-BEAT"), false);
  assert.equal(http.director.includes("A-BEAT"), false);
  assert.equal(http.director.includes("B-BEAT"), false);
  assert.equal(http.director.includes("AB-BEAT"), false);
  // Wake projection served to the browser is the player's memory view only.
  assert.ok(http.memory.includes("P-MEM"));
  assert.equal(http.memory.includes("A-MEM"), false);
  assert.equal(http.memory.includes("B-MEM"), false);
});

test("narrator context and repair prompt built from an NPC-scoped context carry no foreign or player-only knowledge", async (t) => {
  const ctx = await seedSession(t);
  const seen = probeContextAndRepair(ctx.db, ctx.sessionId, "original");
  const maraRepair = seen.mara.repair;
  for (const marker of [
    "B-FACT",
    "B-PRIVKNOW",
    "B-AGENDA",
    "B-BEAT",
    "B-MSG",
    "B-MEM",
    "P-FACT",
    "P-BEAT",
    "P-MSG",
    "P-MEM",
    "SYS-FACT",
    "SYS-BEAT",
    "SYS-MEM",
  ]) {
    assert.equal(maraRepair.includes(marker), false, `repair leaked ${marker}`);
  }
  assert.ok(maraRepair.includes("A-FACT"));
  assert.ok(maraRepair.includes("A-AGENDA"));
});

test("scoped results are identical after exportSave->importSave and backupTo->restoreFrom", async (t) => {
  const original = await seedSession(t);
  const baseline = {
    memory: probeMemory(
      original.db,
      original.dbPath,
      original.sessionId,
      "baseline",
    ),
    director: probeDirectorGuidance(
      original.db,
      original.sessionId,
      "baseline",
    ),
    context: probeContextAndRepair(original.db, original.sessionId, "baseline"),
    http: await probeHttp(t, original, "baseline"),
  };

  // exportSave -> importSave into a second disposable DB.
  const bundle = JSON.parse(
    JSON.stringify(original.db.exportSave(original.sessionId)),
  );
  const importDir = createDir(t);
  const importPath = join(importDir, "imported.sqlite");
  const importDb = openDb(t, importPath);
  const imported = importDb.importSave(bundle);
  // Import queues tree compression; rebuild is what the maintenance worker does.
  await importDb.rebuildMemoryTree(imported.sessionId);
  const importCtx = {
    db: importDb,
    dbPath: importPath,
    dir: importDir,
    sessionId: imported.sessionId,
  };
  assert.deepEqual(
    probeMemory(importDb, importPath, imported.sessionId, "imported"),
    baseline.memory,
  );
  assert.deepEqual(
    probeDirectorGuidance(importDb, imported.sessionId, "imported"),
    baseline.director,
  );
  assert.deepEqual(
    probeContextAndRepair(importDb, imported.sessionId, "imported"),
    baseline.context,
  );
  assert.deepEqual(await probeHttp(t, importCtx, "imported"), baseline.http);

  // backupTo -> restoreFrom into another disposable path.
  const backupDir = createDir(t);
  const backupPath = join(backupDir, "backup.sqlite");
  await original.db.backupTo(backupPath);
  const restoredPath = join(backupDir, "restored.sqlite");
  const restored = await databaseApi.GameDatabase.restoreFrom(
    backupPath,
    restoredPath,
  );
  onCleanup(t, () => restored.close());
  const restoredCtx = {
    db: restored,
    dbPath: restoredPath,
    dir: backupDir,
    sessionId: original.sessionId,
  };
  assert.deepEqual(
    probeMemory(restored, restoredPath, original.sessionId, "restored"),
    baseline.memory,
  );
  assert.deepEqual(
    probeDirectorGuidance(restored, original.sessionId, "restored"),
    baseline.director,
  );
  assert.deepEqual(
    probeContextAndRepair(restored, original.sessionId, "restored"),
    baseline.context,
  );
  assert.deepEqual(await probeHttp(t, restoredCtx, "restored"), baseline.http);
});

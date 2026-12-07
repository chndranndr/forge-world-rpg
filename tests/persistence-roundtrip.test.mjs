import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createServer } from "vite";
import { narratorWireText } from "./narrator-wire.mjs";

const providerKey = "persistence-roundtrip-offline-key";
const ORIGIN = "http://127.0.0.1:5173";
const SECRET = "sk-FAKE-SECRET-123";
let vite;
let databaseApi;
let turnApi;
let directorRunner;
let memoryStorage;
let optmem;
let serverApi;

// Offline guard: no real provider key may leak into, or be read by, this file.
const strippedEnvironment = Object.keys(process.env).filter(
  (name) => name.startsWith("FWORLD_AI_KEY_") || name === "FWORLD_AI_REASONING",
);
const savedEnvironment = Object.fromEntries(
  strippedEnvironment.map((name) => [name, process.env[name]]),
);

test.before(async () => {
  for (const name of strippedEnvironment) delete process.env[name];
  vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  [databaseApi, turnApi, directorRunner, memoryStorage, optmem, serverApi] =
    await Promise.all([
      vite.ssrLoadModule("/server/db.ts"),
      vite.ssrLoadModule("/server/turn.ts"),
      vite.ssrLoadModule("/server/narrative-director.ts"),
      vite.ssrLoadModule("/server/memory-storage.ts"),
      vite.ssrLoadModule("/shared/optmem.ts"),
      vite.ssrLoadModule("/server/main.ts"),
    ]);
});

test.after(async () => {
  await vite?.close();
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("FWORLD_AI_KEY_")) delete process.env[name];
  }
  for (const [name, value] of Object.entries(savedEnvironment)) {
    if (value !== undefined) process.env[name] = value;
  }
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
    ],
    startingInventory: [],
    worldMap: {
      locations: [
        { id: "loc:prontera", name: "Prontera", aliases: [], npcIds: [] },
        { id: "loc:morroc", name: "Morroc", aliases: [], npcIds: ["aiko"] },
      ],
      connections: [{ fromId: "loc:prontera", toId: "loc:morroc" }],
      flags: {},
    },
    startingLocationId: "loc:prontera",
    updatedAt: "2026-10-12T00:00:00.000Z",
  };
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

// Same two-call shape the narrator uses for a quest proposal: the narrator
// signals "requested", then the proposal call returns the candidate. Any
// request that is not scripted fails loudly so nothing can reach a provider.
function stubProvider(t, scripted) {
  const originalFetch = globalThis.fetch;
  let scriptIndex = 0;
  let requestNumber = 0;
  let pendingProposal;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    // Loopback traffic (the in-process API server under test) is real.
    if (url.startsWith("http://127.0.0.1")) return originalFetch(input, init);
    let planned;
    if (pendingProposal) {
      planned = pendingProposal;
      pendingProposal = undefined;
    } else {
      planned = scripted[scriptIndex];
      if (planned) scriptIndex += 1;
      if (planned?.questProposal && typeof planned.questProposal === "object") {
        pendingProposal = { questProposal: planned.questProposal };
        planned = { ...planned, questProposal: "requested" };
      }
    }
    if (!planned) throw new Error(`Unexpected provider request ${url}.`);
    requestNumber += 1;
    return openRouterResponse(planned, `roundtrip-${requestNumber}`);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
}

async function waitForRun(db, sessionId, requestId) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const found = db.getRun(sessionId, requestId);
    if (found && found.status !== "running") return found;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`Run ${requestId} did not finish.`);
}

async function run(db, input) {
  const session = db.getSession(input.sessionId);
  turnApi.startSessionRun(db, {
    ...input,
    expectedRevision: session.revision,
    providerKey: input.providerKey ?? providerKey,
  });
  const finished = await waitForRun(db, input.sessionId, input.requestId);
  await directorRunner.awaitPendingDirectorRuns(input.sessionId);
  return finished;
}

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

function directorState(sessionId) {
  const provenance = {
    createdAtTurn: 1,
    updatedAtTurn: 1,
    triggerReason: "major_world_change",
    runId: "roundtrip-director-run",
    revision: 1,
  };
  return {
    version: 1,
    sessionId,
    lastEvaluatedTurn: 1,
    lastDirectorTurn: 1,
    lastDirectorRevision: 1,
    stagnationTurns: 2,
    trajectoryNote: "The sealed route pulls Ren toward Morroc.",
    arcs: [
      {
        id: "arc-route",
        title: "The Sealed Route",
        status: "active",
        phase: "rising",
        conflict: "Someone sealed the Morroc road.",
        stakes: "Whether the gate stays safe.",
        pacing: "steady",
        unresolvedThreads: [
          {
            id: "thread-seal",
            summary: "Who placed the route marker.",
            status: "open",
            relatedNpcIds: ["aiko"],
            relatedQuestIds: [],
            openedAtTurn: 1,
          },
        ],
        candidateBeats: [],
        npcAgendas: [],
        provenance,
      },
    ],
    questCandidates: [],
    rejectedProposalsCount: 0,
  };
}

function memoryNote(sessionId, seq, content) {
  const scope = optmem.buildMemoryScopeKey("private", ["player"]);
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
    entityIds: ["aiko"],
    content,
    contentDigest,
    schemaVersion: optmem.OPTMEM_SCHEMA_VERSION,
    createdAt: "2026-11-01T00:00:00.000Z",
  };
}

// Builds one session that holds every state family 7.5 must persist: a
// grounded AI-proposal quest that has been accepted, a world event stream,
// Narrative Director state, OptMem notes with a rebuilt wake tree and
// context telemetry for the committed runs.
async function seedSession(t, directory, options = {}) {
  const dbPath = join(directory, "data.sqlite");
  let db = options.db ?? openDatabase(dbPath);
  const sessionId = "roundtrip-session";
  const game = definition("roundtrip-game");
  db.startSessionForDefinition({
    definition: game,
    ...(options.profileId === undefined
      ? { ai: { provider: "openrouter", model: "openai/gpt-4o-mini" } }
      : { profileId: options.profileId }),
    sessionId,
  });
  stubProvider(t, [
    {
      narrative: "Ren notices the route marker beyond the gate.",
      effects: [],
      questProposal: routeMarkerProposal(["I inspect the route marker."]),
    },
  ]);
  const proposed = await run(db, {
    sessionId,
    requestId: "roundtrip-proposal-run",
    work: { kind: "turn", input: "I inspect the route marker." },
    providerKey: options.providerKey,
  });
  assert.equal(proposed.status, "committed", JSON.stringify(proposed.error));
  const questId = db.getQuestSessionState(sessionId).definitions[0].id;
  const accepted = await run(db, {
    sessionId,
    requestId: "roundtrip-accept-run",
    work: { kind: "quest_command", command: { type: "accept", questId } },
    providerKey: options.providerKey,
  });
  assert.equal(accepted.status, "committed", JSON.stringify(accepted.error));
  db.saveNarrativeDirectorState(directorState(sessionId));
  db.close();

  const raw = new DatabaseSync(dbPath);
  raw.exec("BEGIN IMMEDIATE");
  memoryStorage.appendMemoryNotes(raw, sessionId, [
    memoryNote(sessionId, 100, "Ren inspected the sealed route marker."),
    memoryNote(sessionId, 101, "Aiko promised to watch the Morroc road."),
  ]);
  raw.exec("COMMIT");
  raw.close();

  db = openDatabase(dbPath);
  await db.rebuildMemoryTree(sessionId);
  return { db, dbPath, sessionId, questId, game };
}

// Every database opened through openDatabase is closed before the temp
// directory is removed, whatever order the test body used.
const openDatabases = [];

function openDatabase(path) {
  const db = new databaseApi.GameDatabase(path);
  openDatabases.push(db);
  return db;
}

function withDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "fworld-roundtrip-"));
  t.after(() => {
    for (const db of openDatabases.splice(0)) {
      try {
        db.close();
      } catch {
        // Already closed by the test body.
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

// Everything 7.5 promises to persist, read through the public DB API.
function snapshotOf(db, sessionId) {
  const save = db.exportSave(sessionId);
  return {
    session: db.getSession(sessionId),
    save,
    quest: db.getQuestSessionState(sessionId),
    director: db.getNarrativeDirectorState(sessionId),
    wake: db.wakeMemory(sessionId, { audienceId: "player" }),
    telemetry: db
      .listContextTelemetryRequestIds(sessionId, 50)
      .sort()
      .map((requestId) => [
        requestId,
        db.getContextTelemetry(sessionId, requestId),
      ]),
  };
}

// Replaces ids the import documents as remapped (session, game and message
// ids) with stable placeholders so two sessions can be compared.
function normalize(value, replacements) {
  let text = JSON.stringify(value);
  for (const [from, to] of replacements) text = text.split(from).join(to);
  return JSON.parse(text);
}

function messageReplacements(db, sessionId) {
  return db
    .getHistory(sessionId)
    .map((message, index) => [message.id, `<message-${index}>`]);
}

test("exportSave then importSave preserves quests, grounds, world events, director state and memory", async (t) => {
  const directory = withDirectory(t);
  const { db, sessionId } = await seedSession(t, directory);

  const original = db.getSession(sessionId);
  const exported = db.exportSave(sessionId);
  const questDefinition = exported.quest.snapshot.definitions[0];
  assert.deepEqual(questDefinition.provenance.grounds, [
    { source: "player_action", quote: "I inspect the route marker." },
  ]);
  assert.ok(exported.worldEvents?.events.length > 0, "seed has world events");
  assert.ok(exported.narrativeDirector, "seed has director state");
  assert.ok(exported.episodicMemory, "seed has memory");
  assert.equal(
    exported.quest.snapshot.progress.find(
      ({ questId }) => questId === questDefinition.id,
    ).status,
    "active",
  );

  const imported = db.importSave(JSON.parse(JSON.stringify(exported)));
  assert.notEqual(imported.sessionId, sessionId);
  assert.notEqual(imported.gameId, original.gameId);
  await db.rebuildMemoryTree(imported.sessionId);

  const before = snapshotOf(db, sessionId);
  const after = snapshotOf(db, imported.sessionId);
  const originalIds = [
    ...messageReplacements(db, sessionId),
    [sessionId, "<session>"],
    [original.gameId, "<game>"],
  ];
  const importedIds = [
    ...messageReplacements(db, imported.sessionId),
    [imported.sessionId, "<session>"],
    [imported.gameId, "<game>"],
  ];
  const view = (snapshot, ids) => ({
    definitions: normalize(snapshot.quest.definitions, ids),
    progress: normalize(snapshot.quest.progress, ids),
    questEvents: normalize(
      snapshot.save.quest.records.events.map(({ eventRecord }) => eventRecord),
      ids,
    ),
    worldEvents: normalize(snapshot.save.worldEvents, ids),
    director: normalize(snapshot.director, ids),
    wake: normalize(snapshot.wake, ids),
    state: normalize(snapshot.session.state, ids),
    messages: normalize(
      snapshot.save.messages.map(({ role, content }) => [role, content]),
      ids,
    ),
  });
  assert.deepEqual(view(after, importedIds), view(before, originalIds));
  assert.deepEqual(
    after.quest.definitions[0].provenance.grounds,
    questDefinition.provenance.grounds,
  );
  assert.ok(after.wake.length > 0, "memory wake is non-empty after import");
  assert.equal(
    after.session.definitionSnapshot.title,
    before.session.definitionSnapshot.title,
  );
});

// The comparable view of a session: everything except the export timestamp.
function stable(snapshot) {
  const { exportedAt: _exportedAt, ...save } = snapshot.save;
  return { ...snapshot, save };
}

test("closing and reopening the database resumes the identical session", async (t) => {
  const directory = withDirectory(t);
  const { db, dbPath, sessionId, questId } = await seedSession(t, directory);
  const before = stable(snapshotOf(db, sessionId));
  const history = db.getHistory(sessionId);
  assert.ok(
    history.some(({ content }) => content === "I inspect the route marker."),
  );
  assert.ok(before.telemetry.length > 0, "seed recorded context telemetry");
  assert.ok(before.wake.length > 0, "seed has a memory wake");
  assert.equal(before.quest.progress[0].status, "active");
  db.close();

  const reopened = openDatabase(dbPath);
  const after = stable(snapshotOf(reopened, sessionId));
  assert.deepEqual(after, before);
  assert.deepEqual(reopened.getHistory(sessionId), history);

  // The resumed session is live: it still accepts the next quest command.
  const abandoned = await run(reopened, {
    sessionId,
    requestId: "roundtrip-resume-abandon",
    work: { kind: "quest_command", command: { type: "abandon", questId } },
  });
  assert.equal(abandoned.status, "committed", JSON.stringify(abandoned.error));
  assert.equal(
    reopened
      .getQuestSessionState(sessionId)
      .progress.find((entry) => entry.questId === questId).status,
    "abandoned",
  );
});

test("backupTo then restoreFrom yields an equal, still playable database", async (t) => {
  const directory = withDirectory(t);
  const { db, sessionId, questId } = await seedSession(t, directory);
  const before = stable(snapshotOf(db, sessionId));

  const backupPath = join(directory, "backup.sqlite");
  assert.equal(await db.backupTo(backupPath), backupPath);
  const restoredPath = join(directory, "restored.sqlite");
  const restored = await databaseApi.GameDatabase.restoreFrom(
    backupPath,
    restoredPath,
  );
  openDatabases.push(restored);

  assert.deepEqual(stable(snapshotOf(restored, sessionId)), before);
  assert.deepEqual(
    restored.getQuestSessionState(sessionId).definitions[0].provenance.grounds,
    [{ source: "player_action", quote: "I inspect the route marker." }],
  );

  const abandoned = await run(restored, {
    sessionId,
    requestId: "roundtrip-restored-abandon",
    work: { kind: "quest_command", command: { type: "abandon", questId } },
  });
  assert.equal(abandoned.status, "committed", JSON.stringify(abandoned.error));
  assert.equal(
    restored
      .getQuestSessionState(sessionId)
      .progress.find((entry) => entry.questId === questId).status,
    "abandoned",
  );
  // The source database is untouched by work done on the restored copy.
  assert.deepEqual(stable(snapshotOf(db, sessionId)), before);
});

test("editing the game definition leaves started sessions on their snapshot and applies to new sessions", async (t) => {
  const directory = withDirectory(t);
  const { db, sessionId, game } = await seedSession(t, directory);
  const savedBefore = db.saveTemplate(game.id, db.getGame(game.id).revision);

  const before = snapshotOf(db, sessionId);
  const edited = {
    ...game,
    title: "The Gate Letter, Revised",
    scenario: { ...game.scenario, setting: "A revised setting at the gate." },
    npcs: [{ ...game.npcs[0], name: "Aiko the Reviser" }],
  };
  const updated = db.updateGame(game.id, edited, db.getGame(game.id).revision);
  assert.equal(updated.title, "The Gate Letter, Revised");

  const after = snapshotOf(db, sessionId);
  assert.deepEqual(
    after.session.definitionSnapshot,
    before.session.definitionSnapshot,
  );
  assert.equal(after.session.definitionSnapshot.title, "The Gate Letter");
  assert.equal(after.session.definitionSnapshot.npcs[0].name, "Aiko");
  assert.deepEqual(after.quest, before.quest);
  assert.deepEqual(after.session.state, before.session.state);
  assert.deepEqual(
    after.save.session.definitionSnapshot,
    before.save.session.definitionSnapshot,
  );
  // A template saved before the edit keeps the pre-edit definition.
  assert.equal(db.getTemplate(savedBefore.id).game.title, "The Gate Letter");

  db.startSavedSession({
    gameId: game.id,
    expectedGameRevision: updated.revision,
    ai: { provider: "openrouter", model: "openai/gpt-4o-mini" },
    sessionId: "roundtrip-new-session",
  });
  const freshSession = db.getSession("roundtrip-new-session");
  assert.equal(freshSession.definitionSnapshot.title, edited.title);
  assert.equal(
    freshSession.definitionSnapshot.scenario.setting,
    "A revised setting at the gate.",
  );
  assert.equal(
    freshSession.definitionSnapshot.npcs[0].name,
    "Aiko the Reviser",
  );
  assert.equal(db.getQuestSessionState(freshSession.id).definitions.length, 0);
  // The old session is still unaffected after the new one exists.
  assert.deepEqual(
    db.getSession(sessionId).definitionSnapshot,
    before.session.definitionSnapshot,
  );
});

test("a configured AI credential never reaches exports, API responses or backups", async (t) => {
  const directory = withDirectory(t);
  const previous = Object.fromEntries(
    [
      "GEMINI_API_KEY",
      "OPENROUTER_API_KEY",
      "FWORLD_GEMINI_API_KEY",
      "FWORLD_OPENROUTER_API_KEY",
    ].map((name) => [name, process.env[name]]),
  );
  for (const name of Object.keys(previous)) delete process.env[name];
  const dbPath = join(directory, "data.sqlite");
  const envFilePath = join(directory, ".env");
  const ref = { current: openDatabase(dbPath), path: dbPath };
  const server = serverApi.createHttpServer(ref, {
    development: true,
    allowedHosts: ["*"],
    backupDirectory: join(directory, "backups"),
    envFilePath,
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("FWORLD_AI_KEY_")) delete process.env[name];
    }
    for (const [name, value] of Object.entries(previous)) {
      if (value !== undefined) process.env[name] = value;
    }
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const send = (method, path, body) =>
    fetch(`${base}${path}`, {
      method,
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const created = await send("POST", "/ai/profiles", {
    name: "Roundtrip profile",
    provider: "openrouter",
    model: "openai/gpt-4o-mini",
    systemPrompt: "Roundtrip prompt.",
  });
  assert.equal(created.status, 201);
  const profile = await created.json();
  const keyed = await send("PUT", `/ai/profiles/${profile.id}/credential`, {
    expectedRevision: profile.revision,
    apiKey: SECRET,
  });
  assert.equal(keyed.status, 200);
  // Non-vacuous: the secret really is configured, in the ignored env file.
  assert.ok(readFileSync(envFilePath, "utf8").includes(SECRET));

  // The seed turns run with the secret as their provider key, so a leak
  // through run records, telemetry or errors would be caught below.
  const { db, sessionId } = await seedSession(t, directory, {
    db: ref.current,
    profileId: profile.id,
    providerKey: SECRET,
  });
  ref.current = db;

  const exportedText = JSON.stringify(db.exportSave(sessionId));
  assert.ok(!exportedText.includes(SECRET));
  const imported = db.importSave(JSON.parse(exportedText));
  assert.ok(
    !JSON.stringify(db.exportSave(imported.sessionId)).includes(SECRET),
  );

  for (const path of [
    `/sessions/${sessionId}`,
    `/sessions/${sessionId}/save`,
    `/sessions/${sessionId}/quests`,
    `/sessions/${sessionId}/recap`,
    `/sessions/${sessionId}/director`,
    `/sessions/${sessionId}/memory`,
    `/sessions/${sessionId}/usage`,
    `/sessions/${sessionId}/runs/roundtrip-proposal-run`,
    "/ai/profiles",
  ]) {
    const response = await send("GET", path);
    assert.equal(response.status, 200, path);
    const text = await response.text();
    assert.ok(text.length > 2, `${path} returned a body`);
    assert.ok(!text.includes(SECRET), `${path} leaked the credential`);
  }

  const backup = await send("POST", "/backups", {});
  assert.equal(backup.status, 201);
  const backupFiles = readdirSync(join(directory, "backups"));
  assert.equal(backupFiles.length, 1);
  const direct = join(directory, "direct-backup.sqlite");
  await db.backupTo(direct);
  for (const file of [join(directory, "backups", backupFiles[0]), direct]) {
    const bytes = readFileSync(file);
    assert.ok(!bytes.includes(Buffer.from(SECRET, "utf8")), file);
    assert.ok(!bytes.includes(Buffer.from(SECRET, "utf16le")), file);
  }
  // The save still round-trips after the credential was configured.
  const restored = await databaseApi.GameDatabase.restoreFrom(
    direct,
    join(directory, "restored.sqlite"),
  );
  openDatabases.push(restored);
  assert.deepEqual(
    restored.getQuestSessionState(sessionId),
    db.getQuestSessionState(sessionId),
  );
});

// Removes only the grounds that the AI-proposal provenance gained, so the
// result is a save written before grounds existed.
function stripGrounds(value) {
  if (Array.isArray(value)) {
    for (const item of value) stripGrounds(item);
  } else if (value && typeof value === "object") {
    if (
      value.provenance &&
      typeof value.provenance === "object" &&
      "grounds" in value.provenance
    ) {
      delete value.provenance.grounds;
    }
    for (const item of Object.values(value)) stripGrounds(item);
  }
  return value;
}

test("a legacy save whose proposal provenance has no grounds still imports", async (t) => {
  const directory = withDirectory(t);
  const { db, sessionId } = await seedSession(t, directory);
  const legacy = stripGrounds(
    JSON.parse(JSON.stringify(db.exportSave(sessionId))),
  );
  assert.ok(!JSON.stringify(legacy).includes('"grounds"'));

  const imported = db.importSave(legacy);
  const importedQuest = db.getQuestSessionState(imported.sessionId);
  const original = db.getQuestSessionState(sessionId);
  assert.equal(importedQuest.definitions.length, 1);
  assert.equal(importedQuest.definitions[0].provenance.kind, "proposal");
  assert.equal("grounds" in importedQuest.definitions[0].provenance, false);
  assert.deepEqual(
    importedQuest.progress.map(({ questId, status }) => [questId, status]),
    original.progress.map(({ questId, status }) => [questId, status]),
  );
  // The legacy session is playable: its quest can still be abandoned.
  const abandoned = await run(db, {
    sessionId: imported.sessionId,
    requestId: "roundtrip-legacy-abandon",
    work: {
      kind: "quest_command",
      command: { type: "abandon", questId: importedQuest.definitions[0].id },
    },
  });
  assert.equal(abandoned.status, "committed", JSON.stringify(abandoned.error));
});

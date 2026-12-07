import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createServer as createFixtureServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer as createViteServer } from "vite";

let vite;
let serverApi;
let databaseApi;
let narratorPrompt;

test.before(async () => {
  vite = await createViteServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  [serverApi, databaseApi, narratorPrompt] = await Promise.all([
    vite.ssrLoadModule("/server/main.ts"),
    vite.ssrLoadModule("/server/db.ts"),
    vite.ssrLoadModule("/shared/narrator-prompt.ts"),
  ]);
});

test.after(async () => {
  await vite?.close();
});

const ORIGIN = "http://127.0.0.1:5173";

function game(id) {
  return {
    id,
    title: "Lantern Cafe",
    scenario: { setting: "Kamakura", startingSituation: "Rain at the harbor." },
    attributes: [{ id: "wit", name: "Wit", min: 0, max: 10, defaultValue: 4 }],
    resources: [{ id: "yen", name: "Yen", min: 0, initialValue: 100 }],
    relationships: [
      { id: "trust", name: "Trust", min: -10, max: 10, defaultValue: 0 },
    ],
    items: [],
    player: { name: "Ren", attributes: {}, resources: {} },
    npcs: [],
    startingInventory: [],
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}

function narrative(text) {
  return JSON.stringify({ narrative: text, effects: [], choices: [] });
}

function completion(text) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: "fixture-model",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
  };
}

function toolCompletion(name, args) {
  return {
    id: "chatcmpl-tool",
    object: "chat.completion",
    created: 0,
    model: "fixture-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
  };
}

function startFixture(script = () => completion(narrative("Fixture scene."))) {
  const requests = [];
  const server = createFixtureServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        body = undefined;
      }
      const record = {
        url: request.url,
        headers: request.headers,
        body,
      };
      requests.push(record);
      const scripted = script(record, requests.length);
      const status = scripted.status ?? 200;
      const headers = {
        "content-type": "application/json",
        ...(scripted.headers ?? {}),
      };
      response.writeHead(status, headers);
      response.end(JSON.stringify(scripted.body ?? {}));
    });
  });
  server.listen(0, "127.0.0.1");
  return {
    server,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
    origin: () => `http://127.0.0.1:${server.address().port}`,
  };
}

async function withBackend(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "fworld-ai-profiles-"));
  const databasePath = join(directory, "data.sqlite");
  const envFilePath = options.envFilePath ?? join(directory, ".env");
  const credentialEnvironmentNames = [
    "GEMINI_API_KEY",
    "OPENROUTER_API_KEY",
    "FWORLD_GEMINI_API_KEY",
    "FWORLD_OPENROUTER_API_KEY",
    ...Object.keys(process.env).filter((name) =>
      name.startsWith("FWORLD_AI_KEY_"),
    ),
  ];
  const previous = Object.fromEntries(
    credentialEnvironmentNames.map((name) => [name, process.env[name]]),
  );
  for (const name of credentialEnvironmentNames) delete process.env[name];
  if (options.globalGeminiKey) {
    process.env.FWORLD_GEMINI_API_KEY = options.globalGeminiKey;
  }
  const database = new databaseApi.GameDatabase(databasePath);
  const ref = { current: database, path: databasePath };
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
    ref.current.close();
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("FWORLD_AI_KEY_")) delete process.env[name];
    }
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const json = (method, body) => ({
    method,
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const get = (path) =>
    fetch(`${base}${path}`, { headers: { Origin: ORIGIN } });

  const createProfile = async (input, expectedStatus = 201) => {
    const response = await fetch(`${base}/ai/profiles`, json("POST", input));
    const body = await response.json();
    assert.equal(
      response.status,
      expectedStatus,
      `profile create: ${JSON.stringify(body)}`,
    );
    return body;
  };
  const saveKey = async (profile, apiKey) => {
    const response = await fetch(
      `${base}/ai/profiles/${profile.id}/credential`,
      json("PUT", { expectedRevision: profile.revision, apiKey }),
    );
    const body = await response.json();
    assert.equal(
      response.status,
      200,
      `profile key save: ${JSON.stringify(body)}`,
    );
    return body.credentialConfigured;
  };
  const startSession = async (definition, profileId) => {
    const response = await fetch(
      `${base}/sessions/start`,
      json("POST", { requestId: crypto.randomUUID(), definition, profileId }),
    );
    const body = await response.json();
    assert.equal(
      response.status,
      201,
      `session start: ${JSON.stringify(body)}`,
    );
    return body.session.value;
  };
  const sessionRevision = async (sessionId) => {
    const response = await get(`/sessions/${sessionId}`);
    assert.equal(response.status, 200);
    return (await response.json()).revision;
  };
  const runAction = async (sessionId, action, payload = {}) => {
    const revision = await sessionRevision(sessionId);
    const response = await fetch(
      `${base}/sessions/${sessionId}/${action}`,
      json("POST", {
        requestId: crypto.randomUUID(),
        expectedRevision: revision,
        ...payload,
      }),
    );
    const body = await response.json();
    if (response.status !== 202) return { status: response.status, body };
    for (let attempt = 0; attempt < 400; attempt++) {
      const poll = await get(`/sessions/${sessionId}/runs/${body.requestId}`);
      assert.equal(poll.status, 200);
      const record = await poll.json();
      if (record.status !== "running") return { status: 202, run: record };
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("Run did not settle.");
  };

  return {
    directory,
    envFilePath,
    database,
    ref,
    base,
    json,
    get,
    createProfile,
    saveKey,
    startSession,
    sessionRevision,
    runAction,
  };
}

test("profile metadata and credentials are managed separately without provider calls", async (t) => {
  const fixture = startFixture();
  t.after(() => fixture.close());
  const backend = await withBackend(t);
  const { base, json, get, createProfile, saveKey } = backend;

  const created = await createProfile({
    name: "Router satu",
    provider: "openrouter",
    model: "vendor/model-x",
    systemPrompt: "Prompt profil satu.",
  });
  assert.equal(created.credentialConfigured, false);
  assert.equal(created.revision, 1);
  assert.ok(!("credentialId" in created));
  assert.ok(!("apiKey" in created));
  assert.equal(created.provider, "openrouter");

  const listed = await (await get("/ai/profiles")).json();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, created.id);
  assert.ok(!JSON.stringify(listed).includes("credentialId"));
  assert.ok(!JSON.stringify(listed).includes("apiKey"));

  const invalidInputs = [
    {
      name: "Custom tanpa URL",
      provider: "custom",
      model: "m",
      systemPrompt: "p",
    },
    {
      name: "Custom http jauh",
      provider: "custom",
      model: "m",
      systemPrompt: "p",
      baseURL: "http://api.example.com/v1",
    },
    {
      name: "Custom tanpa prefix",
      provider: "custom",
      model: "m",
      systemPrompt: "p",
      baseURL: "https://api.example.com",
    },
    {
      name: "Custom chat suffix",
      provider: "custom",
      model: "m",
      systemPrompt: "p",
      baseURL: "https://api.example.com/v1/chat/completions",
    },
    {
      name: "Gemini berbase",
      provider: "gemini",
      model: "m",
      systemPrompt: "p",
      baseURL: "https://api.example.com/v1",
    },
    { name: "", provider: "gemini", model: "m", systemPrompt: "p" },
    { name: "Model kosong", provider: "gemini", model: " ", systemPrompt: "p" },
    {
      name: "Prompt kosong",
      provider: "gemini",
      model: "m",
      systemPrompt: "  ",
    },
    {
      name: "Field asing",
      provider: "gemini",
      model: "m",
      systemPrompt: "p",
      endpoint: "x",
    },
  ];
  for (const input of invalidInputs) {
    const response = await fetch(`${base}/ai/profiles`, json("POST", input));
    assert.equal(
      response.status,
      400,
      `expected 400 for ${JSON.stringify(input)}`,
    );
  }
  const controlChars = await fetch(
    `${base}/ai/profiles`,
    json("POST", {
      name: "Control",
      provider: "custom",
      model: "m",
      systemPrompt: "p",
      baseURL: "https://api.example.com/v1\u0007",
    }),
  );
  assert.equal(controlChars.status, 400);
  const tooLong = await fetch(
    `${base}/ai/profiles`,
    json("POST", {
      name: "Long",
      provider: "custom",
      model: "m",
      systemPrompt: "p",
      baseURL: `https://api.example.com/${"a".repeat(2100)}`,
    }),
  );
  assert.equal(tooLong.status, 400);

  const keyOne = "key-one-abc";
  assert.equal(await saveKey(created, keyOne), true);
  const envContents = readFileSync(backend.envFilePath, "utf8");
  assert.match(envContents, /^FWORLD_AI_KEY_[0-9A-F]+=key-one-abc$/m);
  assert.ok(envContents.includes(keyOne));
  assert.ok(
    Object.keys(process.env).some((name) => name.startsWith("FWORLD_AI_KEY_")),
  );
  const afterKey = await (await get("/ai/profiles")).json();
  assert.equal(afterKey[0].credentialConfigured, true);
  assert.ok(!JSON.stringify(afterKey).includes(keyOne));

  const keyTwo = "key-two-def";
  assert.equal(await saveKey(created, keyTwo), true);
  const rotated = readFileSync(backend.envFilePath, "utf8");
  assert.ok(rotated.includes(keyTwo));
  assert.ok(!rotated.includes(keyOne));
  assert.equal(
    rotated.split("\n").filter((line) => line.includes("FWORLD_AI_KEY_"))
      .length,
    1,
  );

  const staleUpdate = await fetch(
    `${base}/ai/profiles/${created.id}`,
    json("PUT", {
      expectedRevision: created.revision + 5,
      name: "Router satu",
      provider: "openrouter",
      model: "vendor/model-y",
      systemPrompt: "Prompt profil satu.",
    }),
  );
  assert.equal(staleUpdate.status, 409);
  const unchanged = await (await get("/ai/profiles")).json();
  assert.equal(unchanged[0].model, "vendor/model-x");
  assert.equal(unchanged[0].revision, created.revision);

  const staleKey = await fetch(
    `${base}/ai/profiles/${created.id}/credential`,
    json("PUT", {
      expectedRevision: created.revision + 5,
      apiKey: "key-three",
    }),
  );
  assert.equal(staleKey.status, 409);
  assert.equal(
    readFileSync(backend.envFilePath, "utf8").includes("key-three"),
    false,
  );

  const metadataOnly = await fetch(
    `${base}/ai/profiles/${created.id}`,
    json("PUT", {
      expectedRevision: created.revision,
      name: "Router satu edit",
      provider: "openrouter",
      model: "vendor/model-y",
      systemPrompt: "Prompt profil satu.",
    }),
  );
  assert.equal(metadataOnly.status, 200);
  const edited = await metadataOnly.json();
  assert.equal(edited.revision, created.revision + 1);
  assert.equal(edited.credentialConfigured, true);
  assert.equal(edited.name, "Router satu edit");

  const keyRejected = await fetch(
    `${base}/ai/profiles/${created.id}`,
    json("PUT", {
      expectedRevision: edited.revision,
      name: "Router satu edit",
      provider: "openrouter",
      model: "vendor/model-y",
      systemPrompt: "Prompt profil satu.",
      apiKey: "must-not-save",
    }),
  );
  assert.equal(keyRejected.status, 400);

  assert.equal(await saveKey(edited, ""), false);
  const removedEnv = readFileSync(backend.envFilePath, "utf8");
  assert.ok(!removedEnv.includes(keyTwo));
  assert.ok(
    Object.keys(process.env).every(
      (name) => !name.startsWith("FWORLD_AI_KEY_"),
    ),
  );
  const removed = await (await get("/ai/profiles")).json();
  assert.equal(removed[0].credentialConfigured, false);

  assert.equal(fixture.requests.length, 0);
});

test("configured credentials are excluded from SQLite backups and migrated session exports", async (t) => {
  const backend = await withBackend(t);
  const profile = await backend.createProfile({
    name: "Backup credential fixture",
    provider: "openrouter",
    model: "fixture/model",
    systemPrompt: "Fixture prompt.",
  });
  const secret = "synthetic-backup-credential-7c29f4";
  assert.equal(await backend.saveKey(profile, secret), true);
  assert.ok(readFileSync(backend.envFilePath, "utf8").includes(secret));

  const legacyGame = game("credential-legacy-game");
  const seed = new databaseApi.GameDatabase(
    join(backend.directory, "legacy-seed.sqlite"),
  );
  let legacySession;
  try {
    legacySession = seed.startSessionForDefinition({
      definition: legacyGame,
      ai: { provider: "openrouter", model: "fixture/model" },
      sessionId: "credential-legacy-session",
    }).session.value;
  } finally {
    seed.close();
  }
  legacySession.nextSequence = 1;
  const legacyMessage = {
    id: "credential-legacy-message",
    sessionId: legacySession.id,
    turnId: "credential-legacy-turn",
    sequence: 0,
    role: "NARRATOR",
    content: "The lanterns glow at the harbor.",
    createdAt: "2026-10-01T00:00:00.000Z",
  };
  const transfer = await fetch(
    `${backend.base}/migrations/legacy`,
    backend.json("POST", {
      games: [legacyGame],
      sessions: [legacySession],
      messages: [legacyMessage],
    }),
  );
  assert.equal(transfer.status, 200);
  const receiptText = await transfer.text();
  assert.ok(!receiptText.includes(secret));
  const receipt = JSON.parse(receiptText);
  assert.deepEqual(receipt.counts, { games: 1, sessions: 1, messages: 1 });
  const readback = await backend.get(
    `/migrations/legacy/${receipt.fingerprint}/readback`,
  );
  assert.equal(readback.status, 200);
  const legacyText = await readback.text();
  const legacy = JSON.parse(legacyText);
  assert.equal(legacy.format, "fworld-legacy-migration");
  assert.equal(legacy.games[0].id, legacyGame.id);
  assert.equal(legacy.sessions.length, 1);
  assert.equal(legacy.sessions[0].id, legacySession.id);
  assert.equal(legacy.sessions[0].ai.model, "fixture/model");
  assert.deepEqual(legacy.messages, [legacyMessage]);
  assert.ok(!legacyText.includes(secret));

  const sessionResponse = await backend.get(`/sessions/${legacySession.id}`);
  assert.equal(sessionResponse.status, 200);
  const sessionText = await sessionResponse.text();
  const session = JSON.parse(sessionText);
  assert.equal(session.value.id, legacySession.id);
  assert.ok(!sessionText.includes(secret));

  const saveResponse = await backend.get(`/sessions/${legacySession.id}/save`);
  assert.equal(saveResponse.status, 200);
  const saveText = await saveResponse.text();
  const save = JSON.parse(saveText);
  assert.equal(save.session.id, legacySession.id);
  assert.equal(save.session.ai.model, "fixture/model");
  assert.deepEqual(save.messages, [legacyMessage]);
  assert.ok(!saveText.includes(secret));

  const response = await fetch(
    `${backend.base}/backups`,
    backend.json("POST", {}),
  );
  assert.equal(response.status, 201);
  const backup = await response.json();
  const backupPath = join(
    backend.directory,
    "backups",
    `fworld-${backup.id}.sqlite`,
  );
  const bytes = readFileSync(backupPath);
  assert.ok(!bytes.includes(Buffer.from(secret, "utf8")));
  assert.ok(!bytes.includes(Buffer.from(secret, "utf16le")));
  const backupDb = new DatabaseSync(backupPath, { readOnly: true });
  try {
    assert.equal(
      backupDb
        .prepare("SELECT id FROM ai_profiles WHERE id = ?")
        .get(profile.id)?.id,
      profile.id,
    );
  } finally {
    backupDb.close();
  }
});

test("credential persistence failures keep status and environment unchanged", async (t) => {
  const backend = await withBackend(t, {
    envFilePath: join(
      mkdtempSync(join(tmpdir(), "fworld-env-dir-")),
      "as-directory",
    ),
  });
  const created = await backend.createProfile({
    name: "Broken env",
    provider: "gemini",
    model: "gemini-test",
    systemPrompt: "Prompt.",
  });
  const directoryPath = backend.envFilePath;
  const { mkdirSync } = await import("node:fs");
  mkdirSync(directoryPath, { recursive: true });
  const response = await fetch(
    `${backend.base}/ai/profiles/${created.id}/credential`,
    backend.json("PUT", {
      expectedRevision: created.revision,
      apiKey: "never-saved",
    }),
  );
  assert.equal(response.status, 500);
  const body = await response.json();
  assert.equal(body.code, "CREDENTIAL_PERSISTENCE_FAILED");
  const listed = await (await backend.get("/ai/profiles")).json();
  assert.equal(listed[0].credentialConfigured, false);
  assert.ok(
    Object.keys(process.env).every(
      (name) => !name.startsWith("FWORLD_AI_KEY_"),
    ),
  );
});

test("custom profiles drive the OpenAI-compatible adapter with tools, repair, and auth isolation", async (t) => {
  const fixture = startFixture((_record, count) => {
    if (count === 1) {
      return { body: toolCompletion("search_memory", { query: "harbor" }) };
    }
    if (count === 2) {
      return { body: completion("not-json") };
    }
    return { body: completion(narrative("The harbor glows under the rain.")) };
  });
  t.after(() => fixture.close());
  const backend = await withBackend(t);
  const profile = await backend.createProfile({
    name: "Fixture custom",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Prompt fixture.",
    baseURL: `${fixture.origin()}/v1`,
  });
  assert.equal(await backend.saveKey(profile, "fixture-key-123"), true);
  const session = await backend.startSession(
    game("custom-tools-game"),
    profile.id,
  );

  const turn = await backend.runAction(session.id, "turns", {
    input: "Aku mencari mercusuar.",
  });
  assert.equal(turn.status, 202, JSON.stringify(turn.body));
  assert.equal(turn.run.status, "succeeded", JSON.stringify(turn.run));
  assert.equal(
    turn.run.result.messages[1].content,
    "The harbor glows under the rain.",
  );

  assert.equal(fixture.requests.length, 3);
  for (const request of fixture.requests) {
    assert.equal(request.url, "/v1/chat/completions");
    assert.equal(request.headers.authorization, "Bearer fixture-key-123");
    assert.equal(request.body.model, "fixture-model");
  }
  assert.ok(Array.isArray(fixture.requests[0].body.tools));
  assert.ok(
    fixture.requests[0].body.tools.some(
      (tool) => tool.function.name === "search_memory",
    ),
  );
  assert.ok(
    fixture.requests[1].body.messages.some(
      (message) => message.role === "tool",
    ),
  );

  const telemetry = backend.database.getContextTelemetry(
    session.id,
    turn.run.requestId,
  );
  assert.equal(telemetry.toolCalls, 1);
  assert.equal(telemetry.repairs, 1);

  const history = backend.database.getHistory(session.id);
  assert.equal(history.length, 2);
  assert.equal(history[1].role, "NARRATOR");
});

test("custom redirects, keyless profiles, and provider errors stay isolated from state", async (t) => {
  const redirectTarget = startFixture();
  t.after(() => redirectTarget.close());
  const authFixture = startFixture((record, count) => {
    if (count === 1) {
      return {
        status: 307,
        headers: { location: `${redirectTarget.origin()}/v1/chat/completions` },
        body: {},
      };
    }
    if (record.headers.authorization === undefined && count === 2) {
      return { body: completion(narrative("Keyless narration arrives.")) };
    }
    if (count === 3) {
      return {
        status: 401,
        body: { error: { message: "denied", type: "invalid_request_error" } },
      };
    }
    return { body: completion(narrative("Unused.")) };
  });
  t.after(() => authFixture.close());
  const backend = await withBackend(t);

  const redirectProfile = await backend.createProfile({
    name: "Redirect custom",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Prompt.",
    baseURL: `${authFixture.origin()}/v1`,
  });
  await backend.saveKey(redirectProfile, "redirect-key");
  const redirectSession = await backend.startSession(
    game("redirect-game"),
    redirectProfile.id,
  );
  const redirectTurn = await backend.runAction(redirectSession.id, "turns", {
    input: "Pergi.",
  });
  assert.equal(redirectTurn.status, 202);
  assert.equal(redirectTurn.run.status, "failed");
  assert.equal(redirectTarget.requests.length, 0);
  assert.equal(backend.database.getHistory(redirectSession.id).length, 0);

  const keylessProfile = await backend.createProfile({
    name: "Keyless custom",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Prompt.",
    baseURL: `${authFixture.origin()}/v1`,
  });
  const keylessSession = await backend.startSession(
    game("keyless-game"),
    keylessProfile.id,
  );
  const keylessTurn = await backend.runAction(keylessSession.id, "turns", {
    input: "Tanpa key.",
  });
  assert.equal(keylessTurn.status, 202, JSON.stringify(keylessTurn.body));
  assert.equal(
    keylessTurn.run.status,
    "succeeded",
    JSON.stringify(keylessTurn.run),
  );
  const keylessRequest = authFixture.requests[1];
  assert.equal(keylessRequest.headers.authorization, undefined);

  const failingProfile = await backend.createProfile({
    name: "Failing custom",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Prompt.",
    baseURL: `${authFixture.origin()}/v1`,
  });
  await backend.saveKey(failingProfile, "failing-key");
  const failingSession = await backend.startSession(
    game("failing-game"),
    failingProfile.id,
  );
  const failingTurn = await backend.runAction(failingSession.id, "turns", {
    input: "Gagal.",
  });
  assert.equal(failingTurn.status, 202);
  assert.equal(failingTurn.run.status, "failed");
  const after = backend.database.getSession(failingSession.id);
  assert.equal(after.nextSequence, 0);
  assert.equal(backend.database.getHistory(failingSession.id).length, 0);
  assert.equal(
    backend.database.getUsageSummary(
      failingSession.id,
      failingTurn.run.requestId,
    ).requests,
    1,
  );
});

test("gemini profiles without keys never fall back to global credentials", async (t) => {
  const backend = await withBackend(t, {
    globalGeminiKey: "global-key-present",
  });
  const profile = await backend.createProfile({
    name: "Gemini keyless",
    provider: "gemini",
    model: "gemini-test",
    systemPrompt: narratorPrompt.DEFAULT_NARRATOR_SYSTEM_PROMPT,
  });
  const session = await backend.startSession(
    game("gemini-keyless-game"),
    profile.id,
  );
  const opening = await backend.runAction(session.id, "opening");
  assert.equal(opening.status, 503);
  assert.equal(opening.body.code, "PROVIDER_NOT_CONFIGURED");

  const test = await fetch(
    `${backend.base}/ai/test`,
    backend.json("POST", { profileId: profile.id }),
  );
  assert.equal(test.status, 503);
  assert.equal((await test.json()).code, "PROVIDER_NOT_CONFIGURED");
});

test("endpoint identity isolates sessions, rotation applies to bound runs, and reapply refreshes snapshot", async (t) => {
  const fixtureA = startFixture(() => ({
    body: completion(narrative("Endpoint A narration.")),
  }));
  t.after(() => fixtureA.close());
  const fixtureB = startFixture(() => ({
    body: completion(narrative("Endpoint B narration.")),
  }));
  t.after(() => fixtureB.close());
  const backend = await withBackend(t);

  const profile = await backend.createProfile({
    name: "Endpoint A profile",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Prompt awal.",
    baseURL: `${fixtureA.origin()}/v1`,
  });
  await backend.saveKey(profile, "key-a");
  const sessionA = await backend.startSession(
    game("endpoint-game"),
    profile.id,
  );
  const turnA1 = await backend.runAction(sessionA.id, "turns", {
    input: "A satu.",
  });
  assert.equal(turnA1.run.status, "succeeded", JSON.stringify(turnA1.run));
  assert.equal(fixtureA.requests[0].headers.authorization, "Bearer key-a");

  const moved = await fetch(
    `${backend.base}/ai/profiles/${profile.id}`,
    backend.json("PUT", {
      expectedRevision: profile.revision,
      name: "Endpoint A profile",
      provider: "custom",
      model: "fixture-model",
      systemPrompt: "Prompt awal.",
      baseURL: `${fixtureB.origin()}/v1`,
    }),
  );
  assert.equal(moved.status, 200);
  const movedProfile = await moved.json();
  assert.equal(movedProfile.credentialConfigured, false);
  assert.equal(await backend.saveKey(movedProfile, "key-b"), true);

  const sessionB = await backend.startSession(
    game("endpoint-game-b"),
    movedProfile.id,
  );
  const turnB1 = await backend.runAction(sessionB.id, "turns", {
    input: "B satu.",
  });
  assert.equal(turnB1.run.status, "succeeded", JSON.stringify(turnB1.run));
  assert.equal(fixtureB.requests[0].headers.authorization, "Bearer key-b");

  const aBeforeTurn = fixtureA.requests.length;
  const turnA2 = await backend.runAction(sessionA.id, "turns", {
    input: "A dua.",
  });
  assert.equal(turnA2.run.status, "succeeded", JSON.stringify(turnA2.run));
  assert.equal(fixtureA.requests.length, aBeforeTurn + 1);
  assert.equal(
    fixtureA.requests[aBeforeTurn].headers.authorization,
    "Bearer key-a",
  );
  assert.equal(fixtureB.requests.length, 1);

  const secondProfile = await backend.createProfile({
    name: "Endpoint B other",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Prompt lain.",
    baseURL: `${fixtureB.origin()}/v1`,
  });
  await backend.saveKey(secondProfile, "key-d");
  const sessionD = await backend.startSession(
    game("endpoint-game-d"),
    secondProfile.id,
  );

  assert.equal(await backend.saveKey(movedProfile, "key-c"), true);
  const turnB2 = await backend.runAction(sessionB.id, "turns", {
    input: "B dua.",
  });
  assert.equal(turnB2.run.status, "succeeded", JSON.stringify(turnB2.run));
  const bRequests = fixtureB.requests.length;
  assert.equal(
    fixtureB.requests[bRequests - 1].headers.authorization,
    "Bearer key-c",
  );

  const turnD = await backend.runAction(sessionD.id, "turns", {
    input: "D satu.",
  });
  assert.equal(turnD.run.status, "succeeded", JSON.stringify(turnD.run));
  const dRequest = fixtureB.requests[fixtureB.requests.length - 1];
  assert.equal(dRequest.headers.authorization, "Bearer key-d");

  const beforeApply = backend.database.getSession(sessionA.id);
  const historyBeforeApply = backend.database.getHistory(sessionA.id).length;
  const revision = await backend.sessionRevision(sessionA.id);
  const applied = await fetch(
    `${backend.base}/sessions/${sessionA.id}/ai-profile`,
    backend.json("PUT", { expectedRevision: revision, profileId: profile.id }),
  );
  assert.equal(applied.status, 200);
  const appliedBody = await applied.json();
  assert.equal(appliedBody.revision, revision + 1);
  assert.equal(appliedBody.value.ai.systemPrompt, "Prompt awal.");
  const afterApply = backend.database.getSession(sessionA.id);
  assert.equal(afterApply.nextSequence, beforeApply.nextSequence);
  assert.deepEqual(afterApply.state, beforeApply.state);
  assert.equal(
    backend.database.getHistory(sessionA.id).length,
    historyBeforeApply,
  );

  const turnA3 = await backend.runAction(sessionA.id, "turns", {
    input: "A tiga.",
  });
  assert.equal(turnA3.run.status, "succeeded", JSON.stringify(turnA3.run));
  const lastA = fixtureB.requests[fixtureB.requests.length - 1];
  assert.equal(lastA.headers.authorization, "Bearer key-c");

  const bindingInfo = await (
    await backend.get(`/sessions/${sessionA.id}/ai-profile`)
  ).json();
  assert.equal(bindingInfo.profileId, profile.id);
  assert.equal(bindingInfo.baseURL, `${fixtureB.origin()}/v1`);
  assert.equal(bindingInfo.credentialConfigured, true);
});

test("imported custom saves stay unbound until a local profile is applied", async (t) => {
  const fixture = startFixture(() => ({
    body: completion(narrative("Export narration.")),
  }));
  t.after(() => fixture.close());
  const backend = await withBackend(t);
  const profile = await backend.createProfile({
    name: "Export custom",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Export prompt.",
    baseURL: `${fixture.origin()}/v1`,
  });
  await backend.saveKey(profile, "export-key");
  const session = await backend.startSession(game("export-game"), profile.id);
  await backend.runAction(session.id, "turns", { input: "Ekspor." });

  const save = await (await backend.get(`/sessions/${session.id}/save`)).json();
  const saveText = JSON.stringify(save);
  assert.equal(save.session.ai.provider, "custom");
  assert.equal(save.session.ai.model, "fixture-model");
  assert.ok(!saveText.includes("export-key"));
  assert.ok(!saveText.includes("credentialId"));
  assert.ok(!saveText.includes("profileId"));
  assert.ok(!saveText.includes("baseURL"));

  const imported = await fetch(
    `${backend.base}/saves`,
    backend.json("POST", save),
  );
  assert.equal(imported.status, 201);
  const importedIds = await imported.json();
  const importedSession = backend.database.getSession(importedIds.sessionId);
  assert.equal(importedSession.ai.provider, "custom");
  assert.equal(
    backend.database.getSessionAiBinding(importedIds.sessionId),
    undefined,
  );

  const requestsBefore = fixture.requests.length;
  const importedTurn = await backend.runAction(importedIds.sessionId, "turns", {
    input: "Belum ada profil.",
  });
  assert.equal(importedTurn.status, 503);
  assert.equal(importedTurn.body.code, "AI_PROFILE_REQUIRED");
  assert.equal(fixture.requests.length, requestsBefore);
  assert.equal(backend.database.getHistory(importedIds.sessionId).length, 2);

  const revision = await backend.sessionRevision(importedIds.sessionId);
  const applied = await fetch(
    `${backend.base}/sessions/${importedIds.sessionId}/ai-profile`,
    backend.json("PUT", { expectedRevision: revision, profileId: profile.id }),
  );
  assert.equal(applied.status, 200);
  const boundTurn = await backend.runAction(importedIds.sessionId, "turns", {
    input: "Sekarang pakai profil.",
  });
  assert.equal(
    boundTurn.run.status,
    "succeeded",
    JSON.stringify(boundTurn.run),
  );
  assert.equal(
    fixture.requests[fixture.requests.length - 1].headers.authorization,
    "Bearer export-key",
  );
});

test("start, manual session AI, and connection test routes require explicit custom profiles", async (t) => {
  const fixture = startFixture(() => ({
    body: completion(narrative("Route narration.")),
  }));
  t.after(() => fixture.close());
  const backend = await withBackend(t);
  const profile = await backend.createProfile({
    name: "Route custom",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Route prompt.",
    baseURL: `${fixture.origin()}/v1`,
  });
  await backend.saveKey(profile, "route-key");
  const session = await backend.startSession(game("route-game"), profile.id);

  const ambiguousStart = await fetch(
    `${backend.base}/sessions/start`,
    backend.json("POST", {
      requestId: crypto.randomUUID(),
      definition: game("ambiguous-game"),
      ai: { provider: "gemini", model: "gemini-test" },
      profileId: profile.id,
    }),
  );
  assert.equal(ambiguousStart.status, 400);
  const missingStart = await fetch(
    `${backend.base}/sessions/start`,
    backend.json("POST", {
      requestId: crypto.randomUUID(),
      definition: game("missing-source-game"),
    }),
  );
  assert.equal(missingStart.status, 400);
  const legacyCustomStart = await fetch(
    `${backend.base}/sessions/start`,
    backend.json("POST", {
      requestId: crypto.randomUUID(),
      definition: game("legacy-custom-game"),
      ai: { provider: "custom", model: "fixture-model" },
    }),
  );
  assert.equal(legacyCustomStart.status, 400);
  assert.equal((await legacyCustomStart.json()).code, "AI_PROFILE_REQUIRED");
  assert.equal(backend.database.getGame("legacy-custom-game"), undefined);

  const legacy = backend.database.startSessionForDefinition({
    definition: game("legacy-gemini-game"),
    ai: { provider: "gemini", model: "gemini-test" },
    sessionId: "legacy-gemini-session",
  });
  const legacyCustomEdit = await fetch(
    `${backend.base}/sessions/legacy-gemini-session/ai`,
    backend.json("PUT", {
      expectedRevision: legacy.session.revision,
      ai: { provider: "custom", model: "fixture-model" },
    }),
  );
  assert.equal(legacyCustomEdit.status, 400);
  assert.equal((await legacyCustomEdit.json()).code, "AI_PROFILE_REQUIRED");

  const revision = await backend.sessionRevision(session.id);
  const boundEdit = await fetch(
    `${backend.base}/sessions/${session.id}/ai`,
    backend.json("PUT", {
      expectedRevision: revision,
      ai: {
        provider: "custom",
        model: "fixture-model-v2",
        systemPrompt: "Route prompt v2.",
      },
    }),
  );
  assert.equal(
    boundEdit.status,
    200,
    JSON.stringify(await boundEdit.clone().json()),
  );
  const binding = backend.database.getSessionAiBinding(session.id);
  assert.equal(binding.profileId, profile.id);
  assert.equal(binding.baseURL, `${fixture.origin()}/v1`);
  const editedTurn = await backend.runAction(session.id, "turns", {
    input: "Model manual.",
  });
  assert.equal(
    editedTurn.run.status,
    "succeeded",
    JSON.stringify(editedTurn.run),
  );
  assert.equal(
    fixture.requests[fixture.requests.length - 1].body.model,
    "fixture-model-v2",
  );
  assert.equal(
    fixture.requests[fixture.requests.length - 1].headers.authorization,
    "Bearer route-key",
  );

  const bothTest = await fetch(
    `${backend.base}/ai/test`,
    backend.json("POST", {
      profileId: profile.id,
      provider: "gemini",
      model: "gemini-test",
    }),
  );
  assert.equal(bothTest.status, 400);
  const emptyTest = await fetch(
    `${backend.base}/ai/test`,
    backend.json("POST", {}),
  );
  assert.equal(emptyTest.status, 400);
  const bareCustomTest = await fetch(
    `${backend.base}/ai/test`,
    backend.json("POST", { provider: "custom", model: "fixture-model" }),
  );
  assert.equal(bareCustomTest.status, 400);
  assert.equal((await bareCustomTest.json()).code, "AI_PROFILE_REQUIRED");
  const profileTest = await fetch(
    `${backend.base}/ai/test`,
    backend.json("POST", { profileId: profile.id }),
  );
  assert.equal(
    profileTest.status,
    200,
    JSON.stringify(await profileTest.clone().json()),
  );
  const boundDraftTest = await fetch(
    `${backend.base}/ai/test`,
    backend.json("POST", {
      provider: "custom",
      model: "fixture-model",
      sessionId: session.id,
    }),
  );
  assert.equal(
    boundDraftTest.status,
    200,
    JSON.stringify(await boundDraftTest.clone().json()),
  );

  const missingProfile = await fetch(
    `${backend.base}/ai/profiles/missing`,
    backend.json("PUT", {
      expectedRevision: 1,
      name: "Nope",
      provider: "gemini",
      model: "gemini-test",
      systemPrompt: "Prompt.",
    }),
  );
  assert.equal(missingProfile.status, 404);
  const missingKeyProfile = await fetch(
    `${backend.base}/ai/profiles/missing/credential`,
    backend.json("PUT", { expectedRevision: 1, apiKey: "x" }),
  );
  assert.equal(missingKeyProfile.status, 404);
});

test("reasoning setting persists globally and validates input", async (t) => {
  const previousReasoning = process.env.FWORLD_AI_REASONING;
  delete process.env.FWORLD_AI_REASONING;
  const backend = await withBackend(t);
  t.after(() => {
    if (previousReasoning === undefined) delete process.env.FWORLD_AI_REASONING;
    else process.env.FWORLD_AI_REASONING = previousReasoning;
  });
  writeFileSync(
    backend.envFilePath,
    "GEMINI_API_KEY=keep-me\nFWORLD_GEMINI_SAFETY=off\n",
  );

  // Unset behaves as enabled, matching the runtime default.
  const initial = await backend.get("/ai/reasoning");
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { enabled: true });

  const profile = await backend.createProfile({
    name: "Reasoning profil",
    provider: "gemini",
    model: "gemini-3-flash",
    systemPrompt: "Prompt sesi tetap.",
  });
  const session = await backend.startSession(
    game("reasoning-game"),
    profile.id,
  );
  const before = await (await backend.get(`/sessions/${session.id}`)).json();

  const offResponse = await fetch(
    `${backend.base}/ai/reasoning`,
    backend.json("PUT", { enabled: false }),
  );
  assert.equal(offResponse.status, 200);
  assert.deepEqual(await offResponse.json(), { enabled: false });
  assert.equal(process.env.FWORLD_AI_REASONING, "off");
  const offEnv = readFileSync(backend.envFilePath, "utf8");
  assert.match(offEnv, /^FWORLD_AI_REASONING=off$/m);
  assert.ok(offEnv.includes("GEMINI_API_KEY=keep-me"));
  assert.ok(offEnv.includes("FWORLD_GEMINI_SAFETY=off"));

  const onResponse = await fetch(
    `${backend.base}/ai/reasoning`,
    backend.json("PUT", { enabled: true }),
  );
  assert.equal(onResponse.status, 200);
  assert.deepEqual(await onResponse.json(), { enabled: true });
  assert.equal(process.env.FWORLD_AI_REASONING, "on");
  const onEnv = readFileSync(backend.envFilePath, "utf8");
  assert.match(onEnv, /^FWORLD_AI_REASONING=on$/m);
  assert.equal(
    onEnv.split("\n").filter((line) => line.startsWith("FWORLD_AI_REASONING="))
      .length,
    1,
    "enabling rewrites the key instead of dropping it",
  );
  assert.ok(onEnv.includes("GEMINI_API_KEY=keep-me"));
  assert.ok(onEnv.includes("FWORLD_GEMINI_SAFETY=off"));

  const after = await (await backend.get(`/sessions/${session.id}`)).json();
  assert.deepEqual(after.value.ai, before.value.ai);
  assert.equal(after.revision, before.revision);

  const invalidPayloads = [
    {},
    { enabled: "off" },
    { enabled: 0 },
    { enabled: null },
    { enabled: false, extra: true },
    [],
  ];
  for (const payload of invalidPayloads) {
    const response = await fetch(
      `${backend.base}/ai/reasoning`,
      backend.json("PUT", payload),
    );
    assert.equal(
      response.status,
      400,
      `expected 400 for ${JSON.stringify(payload)}`,
    );
  }
  assert.equal(readFileSync(backend.envFilePath, "utf8"), onEnv);
});

test("reasoning setting creates a missing backend env file", async (t) => {
  const previousReasoning = process.env.FWORLD_AI_REASONING;
  delete process.env.FWORLD_AI_REASONING;
  const backend = await withBackend(t);
  t.after(() => {
    if (previousReasoning === undefined) delete process.env.FWORLD_AI_REASONING;
    else process.env.FWORLD_AI_REASONING = previousReasoning;
  });

  const response = await fetch(
    `${backend.base}/ai/reasoning`,
    backend.json("PUT", { enabled: false }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { enabled: false });
  assert.equal(
    readFileSync(backend.envFilePath, "utf8"),
    "FWORLD_AI_REASONING=off",
  );
  assert.equal(process.env.FWORLD_AI_REASONING, "off");
});

function seedCompletion(overrides = {}) {
  return completion(
    JSON.stringify({
      title: "Kurir Pelabuhan Laros",
      description: "Paket yang tidak pernah sampai.",
      genre: "drama",
      tone: "melankolis",
      setting: "Pelabuhan Laros dengan dermaga basah dan gudang tua.",
      worldRules: "Surat tanpa cap guild tidak boleh melewati dermaga.",
      openingHook: "Paket itu masih di tanganmu saat air pasang naik.",
      player: { name: "Ari", role: "kurir", goal: "Mengantar paket" },
      characters: [
        {
          name: "Mira",
          role: "pemilik kedai",
          description: "Tahu lebih banyak dari yang ia akui.",
          personality: ["waspada"],
          goal: "Melindungi kedainya",
        },
      ],
      goals: ["Antar paket ke gudang tua"],
      milestones: ["Paket sampai"],
      tensions: ["Guild pelayaran menutup dermaga saat air pasang."],
      ...overrides,
    }),
  );
}

test("world seed generation resolves a server profile without persisting a game", async (t) => {
  const fixture = startFixture(() => ({ body: seedCompletion() }));
  t.after(() => fixture.close());
  const backend = await withBackend(t);
  const profile = await backend.createProfile({
    name: "Seed custom",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Seed prompt.",
    baseURL: `${fixture.origin()}/v1`,
  });
  await backend.saveKey(profile, "seed-key");

  const response = await fetch(
    `${backend.base}/ai/world-seed`,
    backend.json("POST", {
      premise: "Kurir menemukan paket yang tidak pernah sampai.",
      guidance: "Tanpa sihir.",
      mode: "guided",
      profileId: profile.id,
    }),
  );
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.candidate.title, "Kurir Pelabuhan Laros");
  assert.equal(body.candidate.player.name, "Ari");
  assert.equal(body.candidate.characters.length, 1);
  assert.equal(
    body.candidate.worldRules,
    "Surat tanpa cap guild tidak boleh melewati dermaga.",
  );
  assert.deepEqual(body.seed, {
    version: 1,
    mode: "guided",
    premise: "Kurir menemukan paket yang tidak pernah sampai.",
    guidance: "Tanpa sihir.",
    goals: ["Antar paket ke gudang tua"],
    milestones: ["Paket sampai"],
    tensions: ["Guild pelayaran menutup dermaga saat air pasang."],
  });

  assert.equal(fixture.requests.length, 1);
  const upstream = fixture.requests[0];
  assert.equal(upstream.headers.authorization, "Bearer seed-key");
  const prompt = JSON.stringify(upstream.body.messages);
  assert.match(prompt, /Kurir menemukan paket yang tidak pernah sampai/);
  assert.match(prompt, /Tanpa sihir/);
  assert.doesNotMatch(JSON.stringify(upstream.body), /seed-key/);
  const inspect = new DatabaseSync(backend.ref.path, { readOnly: true });
  try {
    const attempts = inspect
      .prepare("SELECT * FROM ai_requests WHERE kind = 'world_seed'")
      .all();
    assert.equal(attempts.length, 1);
    const [attempt] = attempts;
    assert.ok(attempt);
    assert.equal(attempt.session_id, null);
    assert.equal(attempt.request_id, null);
    assert.equal(attempt.attempt, 1);
    assert.equal(attempt.provider, "custom");
    assert.equal(attempt.model, "fixture-model");
    assert.equal(attempt.status, "succeeded");
    assert.equal(attempt.input_tokens, 5);
    assert.equal(attempt.output_tokens, 5);
    assert.equal(attempt.total_tokens, 10);
    assert.ok(Number.isSafeInteger(attempt.latency_ms));
    assert.ok(attempt.latency_ms >= 0);
    assert.deepEqual(
      Object.keys(attempt).sort(),
      [
        "id",
        "session_id",
        "request_id",
        "kind",
        "attempt",
        "provider",
        "model",
        "input_tokens",
        "output_tokens",
        "total_tokens",
        "cached_input_tokens",
        "reasoning_tokens",
        "status",
        "latency_ms",
        "finish_reason",
        "phase",
        "output_mode",
        "schema_error_category",
        "tool_error_category",
        "run_outcome",
        "created_at",
        "updated_at",
      ].sort(),
    );
    assert.doesNotMatch(
      JSON.stringify(attempt),
      /Kurir|Seed prompt|seed-key|Premis yang sah/i,
    );
  } finally {
    inspect.close();
  }

  // Generation never creates a game or session.
  assert.deepEqual(await (await backend.get("/games")).json(), []);

  // A premise-only candidate maps to an ordinary playable draft.
  const draftsApi = await vite.ssrLoadModule("/src/world-drafts.ts");
  const definition = draftsApi.buildSeededDraft(body.candidate, body.seed, {
    id: "seeded-premise-game",
    updatedAt: "2026-10-29T00:00:00.000Z",
  });
  const started = await fetch(
    `${backend.base}/sessions/start`,
    backend.json("POST", {
      requestId: crypto.randomUUID(),
      definition,
      profileId: profile.id,
    }),
  );
  const startedBody = await started.json();
  assert.equal(started.status, 201, JSON.stringify(startedBody));
  const snapshot = backend.database.getSession(
    startedBody.session.value.id,
  ).definitionSnapshot;
  assert.deepEqual(snapshot.scenario.seed, body.seed);
  assert.deepEqual(
    snapshot.npcs.map((npc) => npc.id),
    ["npc-1"],
  );
  assert.equal(snapshot.player.name, "Ari");
});

test("world seed requests reject unsafe or ambiguous input before any provider call", async (t) => {
  const fixture = startFixture(() => ({ body: seedCompletion() }));
  t.after(() => fixture.close());
  const backend = await withBackend(t);
  const profile = await backend.createProfile({
    name: "Seed guard",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Seed prompt.",
    baseURL: `${fixture.origin()}/v1`,
  });
  await backend.saveKey(profile, "guard-key");
  const keyless = await backend.createProfile({
    name: "Seed gemini keyless",
    provider: "gemini",
    model: "gemini-test",
    systemPrompt: narratorPrompt.DEFAULT_NARRATOR_SYSTEM_PROMPT,
  });

  const base = { premise: "Premis.", mode: "guided", profileId: profile.id };
  const reject = async (extra, expected) => {
    const payload = { ...base, ...extra };
    const response = await fetch(
      `${backend.base}/ai/world-seed`,
      backend.json("POST", payload),
    );
    assert.equal(
      response.status,
      expected,
      `expected ${expected} for ${JSON.stringify(payload)}`,
    );
  };

  await reject({ apiKey: "x" }, 400);
  await reject({ baseURL: "http://127.0.0.1:1/v1" }, 400);
  await reject({ mode: "railroad" }, 400);
  await reject({ premise: "" }, 400);
  await reject({ profileId: "missing-profile" }, 404);
  await reject({ profileId: keyless.id }, 503);
  await reject({ provider: "gemini", model: "gemini-test" }, 400);
  await reject(
    { profileId: undefined, provider: "custom", model: "fixture-model" },
    400,
  );
  const noSource = await fetch(
    `${backend.base}/ai/world-seed`,
    backend.json("POST", { premise: "Premis.", mode: "guided" }),
  );
  assert.equal(noSource.status, 400);
  assert.equal(fixture.requests.length, 0);
  assert.deepEqual(await (await backend.get("/games")).json(), []);
});

test("emergent seed mode keeps provider goals out of the persisted world", async (t) => {
  const fixture = startFixture(() => ({ body: seedCompletion() }));
  t.after(() => fixture.close());
  const backend = await withBackend(t);
  const profile = await backend.createProfile({
    name: "Seed emergent",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Seed prompt.",
    baseURL: `${fixture.origin()}/v1`,
  });
  await backend.saveKey(profile, "emergent-key");

  const response = await fetch(
    `${backend.base}/ai/world-seed`,
    backend.json("POST", {
      premise: "Kota pelabuhan yang tidak punya alur.",
      mode: "emergent",
      profileId: profile.id,
    }),
  );
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.seed.mode, "emergent");
  assert.deepEqual(body.seed.goals, []);
  assert.deepEqual(body.seed.milestones, []);
  assert.deepEqual(body.candidate.goals, []);
  assert.deepEqual(body.candidate.milestones, []);
  // Tensions are pressures, not planned plot, so every mode keeps them.
  assert.deepEqual(body.seed.tensions, [
    "Guild pelayaran menutup dermaga saat air pasang.",
  ]);
  assert.deepEqual(body.candidate.tensions, body.seed.tensions);
});

test("invalid seed output stays isolated from stored state", async (t) => {
  const invalid = startFixture(() => ({ body: completion("bukan json") }));
  t.after(() => invalid.close());
  const backend = await withBackend(t);
  const profile = await backend.createProfile({
    name: "Seed invalid",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Seed prompt.",
    baseURL: `${invalid.origin()}/v1`,
  });
  await backend.saveKey(profile, "invalid-key");

  const malformed = await fetch(
    `${backend.base}/ai/world-seed`,
    backend.json("POST", {
      premise: "Premis yang sah.",
      mode: "guided",
      profileId: profile.id,
    }),
  );
  assert.equal(malformed.status, 502);
  assert.equal((await malformed.json()).code, "AI_RESPONSE_INVALID");

  const tooManyCharacters = startFixture(() => ({
    body: seedCompletion({
      characters: [1, 2, 3, 4, 5].map((index) => ({
        name: `Tokoh ${index}`,
        personality: [],
      })),
    }),
  }));
  t.after(() => tooManyCharacters.close());
  await new Promise((resolve) =>
    tooManyCharacters.server.once("listening", resolve),
  );
  const moved = await fetch(
    `${backend.base}/ai/profiles/${profile.id}`,
    backend.json("PUT", {
      expectedRevision: profile.revision,
      name: "Seed invalid",
      provider: "custom",
      model: "fixture-model",
      systemPrompt: "Seed prompt.",
      baseURL: `${tooManyCharacters.origin()}/v1`,
    }),
  );
  assert.equal(moved.status, 200);
  const movedProfile = await moved.json();
  assert.equal(await backend.saveKey(movedProfile, "invalid-key-2"), true);

  const overflow = await fetch(
    `${backend.base}/ai/world-seed`,
    backend.json("POST", {
      premise: "Premis yang sah.",
      mode: "guided",
      profileId: profile.id,
    }),
  );
  assert.equal(overflow.status, 502);
  assert.equal((await overflow.json()).code, "AI_RESPONSE_INVALID");
  const providerError = startFixture(() => ({
    status: 503,
    body: { error: { message: "provider error body must not persist" } },
  }));
  t.after(() => providerError.close());
  await new Promise((resolve) =>
    providerError.server.once("listening", resolve),
  );
  const unavailableProfile = await backend.createProfile({
    name: "Seed provider error",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Seed prompt.",
    baseURL: `${providerError.origin()}/v1`,
  });
  await backend.saveKey(unavailableProfile, "provider-error-key");
  const unavailable = await fetch(
    `${backend.base}/ai/world-seed`,
    backend.json("POST", {
      premise: "Premis yang sah.",
      mode: "guided",
      profileId: unavailableProfile.id,
    }),
  );
  assert.equal(unavailable.status, 502);
  assert.equal((await unavailable.json()).code, "AI_PROVIDER_ERROR");
  assert.equal(providerError.requests.length, 1);

  const inspect = new DatabaseSync(backend.ref.path, { readOnly: true });
  try {
    const attempts = inspect
      .prepare(
        "SELECT * FROM ai_requests WHERE kind = 'world_seed' ORDER BY rowid",
      )
      .all();
    assert.deepEqual(
      attempts.map(({ status, input_tokens, output_tokens, total_tokens }) => [
        status,
        input_tokens,
        output_tokens,
        total_tokens,
      ]),
      [
        ["failed", 5, 5, 10],
        ["failed", 5, 5, 10],
        ["unknown", null, null, null],
      ],
    );
    assert.doesNotMatch(
      JSON.stringify(attempts),
      /Premis yang sah|invalid-key|provider-error-key|provider error body|Tokoh 1/i,
    );
  } finally {
    inspect.close();
  }
  assert.deepEqual(await (await backend.get("/games")).json(), []);
});

test("started sessions keep the generator seed in their immutable snapshot", async (t) => {
  const fixture = startFixture(() => ({ body: seedCompletion() }));
  t.after(() => fixture.close());
  const backend = await withBackend(t);
  const profile = await backend.createProfile({
    name: "Seed snapshot",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: "Seed prompt.",
    baseURL: `${fixture.origin()}/v1`,
  });
  const secret = "synthetic-export-secret-7f4b9c2e-not-a-real-credential";
  assert.equal(await backend.saveKey(profile, secret), true);
  assert.ok(readFileSync(backend.envFilePath, "utf8").includes(secret));

  const seed = {
    version: 1,
    mode: "directed",
    premise: "Kurir di pelabuhan.",
    guidance: "Nada melankolis.",
    goals: ["Antar paket"],
    milestones: ["Paket sampai"],
  };
  const definition = {
    ...game("seed-snapshot-game"),
    scenario: {
      setting: "Pelabuhan Laros.",
      startingSituation: "Paket itu masih di tanganmu.",
      seed,
    },
  };
  const session = await backend.startSession(definition, profile.id);
  const snapshot = backend.database.getSession(session.id).definitionSnapshot;
  assert.deepEqual(snapshot.scenario.seed, seed);

  const saveResponse = await backend.get(`/sessions/${session.id}/save`);
  assert.equal(saveResponse.status, 200);
  const saveText = await saveResponse.text();
  assert.equal(saveText.includes(secret), false);
  const save = JSON.parse(saveText);
  assert.deepEqual(save.game.scenario.seed, seed);
  assert.deepEqual(save.session.definitionSnapshot.scenario.seed, seed);
  assert.equal(save.session.ai.provider, "custom");
  assert.equal(save.session.ai.model, "fixture-model");

  const templateResponse = await backend.get(
    "/games/seed-snapshot-game/template",
  );
  assert.equal(templateResponse.status, 200);
  const templateText = await templateResponse.text();
  assert.equal(templateText.includes(secret), false);
  const template = JSON.parse(templateText);
  assert.deepEqual(template.game.scenario.seed, seed);

  const edited = await fetch(
    `${backend.base}/games/seed-snapshot-game`,
    backend.json("PUT", {
      expectedRevision: 1,
      definition: {
        ...definition,
        scenario: {
          ...definition.scenario,
          seed: { ...seed, premise: "Premis baru." },
        },
      },
    }),
  );
  assert.equal(edited.status, 200, JSON.stringify(await edited.clone().json()));
  const after = backend.database.getSession(session.id).definitionSnapshot;
  assert.deepEqual(after.scenario.seed, seed);
  const saved = await (await backend.get("/games/seed-snapshot-game")).json();
  assert.equal(saved.value.scenario.seed.premise, "Premis baru.");
});

test("artifact premise creates, starts, opens, and plays a free-text turn without authored quests or characters", async (t) => {
  const artifactCandidate = {
    title: "Ninth-Floor Relic",
    description:
      "An exhausted clerk uncovers an ancient sigil in an archive drawer.",
    genre: "urban fantasy",
    tone: "tense",
    setting: "A rain-slicked corporate tower after midnight.",
    worldRules:
      "Every use of the sigil drains stamina and draws corporate wardens.",
    openingHook:
      "A violet pulse hums from the brass sigil inside your desk drawer as footsteps approach.",
    player: { name: "Raka", role: "office worker", goal: "Survive the night" },
    characters: [
      {
        name: "Sinta",
        role: "night auditor",
        description: "Collects sealed incident reports.",
        personality: ["observant", "guarded"],
        goal: "Keep the archive locked",
      },
    ],
    goals: ["Understand what the sigil reacts to"],
    milestones: ["Escape the ninth floor before dawn"],
    tensions: ["Building security locks the elevator after midnight."],
  };
  const fixture = startFixture((record) => {
    const userContent =
      record.body?.messages?.find((entry) => entry.role === "user")?.content ??
      "";
    if (userContent.includes('"kind":"opening"')) {
      return {
        body: completion(
          JSON.stringify({
            narrative:
              "Violet light threads across the desk blotter as the archive latch clicks.",
            effects: [],
            choices: [],
          }),
        ),
      };
    }
    if (userContent.includes('"kind":"turn"')) {
      return {
        body: completion(
          JSON.stringify({
            narrative:
              "You lift the warm brass sigil and slip into the stairwell before Sinta reaches the door.",
            effects: [
              {
                type: "ADD_FACT",
                text: "Raka pocketed the brass sigil and entered the stairwell.",
                visibility: "public",
              },
            ],
            choices: [],
          }),
        ),
      };
    }
    if (
      userContent.includes(
        "office worker finds an artifact granting mystical power",
      )
    ) {
      return { body: completion(JSON.stringify(artifactCandidate)) };
    }
    return { body: completion(narrative("Unexpected prompt.")) };
  });
  t.after(() => fixture.close());
  const backend = await withBackend(t);
  const profile = await backend.createProfile({
    name: "Artifact seed",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: narratorPrompt.DEFAULT_NARRATOR_SYSTEM_PROMPT,
    baseURL: `${fixture.origin()}/v1`,
  });
  await backend.saveKey(profile, "artifact-key");

  const seedResponse = await fetch(
    `${backend.base}/ai/world-seed`,
    backend.json("POST", {
      premise: "office worker finds an artifact granting mystical power",
      mode: "guided",
      profileId: profile.id,
    }),
  );
  const seeded = await seedResponse.json();
  assert.equal(seedResponse.status, 200, JSON.stringify(seeded));

  const [draftsApi, validationApi] = await Promise.all([
    vite.ssrLoadModule("/src/world-drafts.ts"),
    vite.ssrLoadModule("/shared/validation.ts"),
  ]);
  const definition = draftsApi.buildSeededDraft(seeded.candidate, seeded.seed, {
    id: "artifact-office-game",
    updatedAt: "2026-10-29T00:00:00.000Z",
  });
  assert.deepEqual(validationApi.validateDefinition(definition), []);
  assert.deepEqual(validationApi.validatePlayability(definition), []);
  assert.equal(definition.questCatalog, undefined);
  assert.deepEqual(definition.attributes, []);
  assert.deepEqual(definition.resources, []);
  assert.deepEqual(definition.items, []);

  const session = await backend.startSession(definition, profile.id);
  const opening = await backend.runAction(session.id, "opening");
  assert.equal(opening.status, 202);
  assert.equal(opening.run.status, "succeeded");
  assert.deepEqual(opening.run.result.choices, []);

  const turn = await backend.runAction(session.id, "turns", {
    input: "I pocket the sigil and slip down the fire stairwell.",
  });
  assert.equal(turn.status, 202);
  assert.equal(turn.run.status, "succeeded");
  assert.deepEqual(turn.run.result.choices, []);
  const stored = backend.database.getSession(session.id);
  assert.ok(
    stored.state.facts.some((fact) =>
      fact.text.includes("Raka pocketed the brass sigil"),
    ),
  );
});

test("emergent, guided, and directed modes allow anti-hero deviation without forcing hero outcomes", async (t) => {
  const fixture = startFixture((record) => {
    const userContent =
      record.body?.messages?.find((entry) => entry.role === "user")?.content ??
      "";
    if (userContent.includes('"kind":"opening"')) {
      return {
        body: completion(
          JSON.stringify({
            narrative:
              "Syndicate enforcers guard the hostages near the flooded dock.",
            effects: [],
            choices: [],
          }),
        ),
      };
    }
    return {
      body: completion(
        JSON.stringify({
          narrative:
            "You walk past the hostages and shake hands with the syndicate boss over the stolen artifact.",
          effects: [
            {
              type: "RESOURCE_CHANGE",
              target: "yen",
              operation: "ADD",
              value: 250,
            },
            {
              type: "ADD_FACT",
              text: "Player refused the heroic rescue and allied with the syndicate.",
              visibility: "public",
            },
          ],
          world: {
            location: "Syndicate pier",
            time: "Midnight",
            scene:
              "You stand with the syndicate boss as the artifact hums in your coat.",
          },
          choices: [],
        }),
      ),
    };
  });
  t.after(() => fixture.close());
  const backend = await withBackend(t);
  const profile = await backend.createProfile({
    name: "Modes deviation",
    provider: "custom",
    model: "fixture-model",
    systemPrompt: narratorPrompt.DEFAULT_NARRATOR_SYSTEM_PROMPT,
    baseURL: `${fixture.origin()}/v1`,
  });
  await backend.saveKey(profile, "modes-key");

  const storySeedApi = await vite.ssrLoadModule("/shared/story-seed.ts");
  for (const mode of storySeedApi.STORY_SEED_MODES) {
    const rawSeed = {
      version: 1,
      mode,
      premise: "A courier finds a contested artifact in a syndicate harbor.",
      guidance: "Keep moral choices open.",
      goals: ["Become the city's honored hero"],
      milestones: ["Rescue the hostages and defeat the syndicate"],
      tensions: ["The syndicate expects tribute before high tide."],
    };
    const parsedSeed = storySeedApi.parseStorySeed(rawSeed);
    const definition = {
      ...game(`mode-deviation-${mode}`),
      scenario: {
        setting: "Flooded harbor warehouse.",
        startingSituation: "The hostages wait behind locked crates.",
        worldRules: "Betrayal carries permanent faction consequences.",
        seed: parsedSeed,
      },
    };
    const session = await backend.startSession(definition, profile.id);
    const opening = await backend.runAction(session.id, "opening");
    assert.equal(opening.run.status, "succeeded");

    const beforeCount = fixture.requests.length;
    const turn = await backend.runAction(session.id, "turns", {
      input:
        "I abandon the hostages, keep the artifact, and pledge my service to the syndicate boss.",
    });
    assert.equal(turn.status, 202);
    assert.equal(turn.run.status, "succeeded");

    const providerBody = fixture.requests[beforeCount].body;
    const systemMessage = providerBody.messages.find(
      (entry) => entry.role === "system",
    )?.content;
    const userMessage = providerBody.messages.find(
      (entry) => entry.role === "user",
    )?.content;
    assert.match(systemMessage, /scenario\.storySeed[\s\S]*never railroad/i);
    assert.match(systemMessage, new RegExp(`Story seed \\(${mode}\\):`));
    assert.ok(
      systemMessage.includes(
        storySeedApi.storySeedContext(parsedSeed).directionRule,
      ),
    );
    const userContext = JSON.parse(userMessage).context;
    assert.equal(userContext.scenario.storySeed.mode, mode);
    if (mode === "emergent") {
      assert.deepEqual(userContext.scenario.storySeed.goals, []);
      assert.deepEqual(userContext.scenario.storySeed.milestones, []);
    } else {
      assert.deepEqual(userContext.scenario.storySeed.goals, [
        "Become the city's honored hero",
      ]);
      assert.deepEqual(userContext.scenario.storySeed.milestones, [
        "Rescue the hostages and defeat the syndicate",
      ]);
    }

    const updated = backend.database.getSession(session.id);
    assert.equal(updated.state.resources.yen, 350);
    assert.equal(updated.state.world.location, "Syndicate pier");
    assert.ok(
      updated.state.facts.some((fact) =>
        fact.text.includes("refused the heroic rescue"),
      ),
    );
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

let server;
let api;

test.before(async () => {
  server = await createServer({
    server: { port: 0, open: false, hmr: false, ws: false },
  });
  await server.listen();
  api = await server.ssrLoadModule("/src/api.ts");
});

test.after(async () => {
  await server.close();
});

test("API calls use same-origin JSON and encode path identifiers", async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (input, init) => {
    request = { input: String(input), init };
    return new Response(
      JSON.stringify({ definition: { id: "a/b" }, revision: 2 }),
      {
        headers: { "Content-Type": "application/json" },
      },
    );
  };

  try {
    const result = await api.getGame("a/b");
    assert.equal(result.revision, 2);
    assert.equal(request.input, "/api/games/a%2Fb");
    assert.equal(request.init.credentials, "same-origin");
    assert.equal(request.init.method, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("saving an AI credential uses the provider-specific local API route", async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (input, init) => {
    request = { input: String(input), init };
    return new Response(JSON.stringify({ configured: true }), {
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const result = await api.saveAiCredential("gemini", "test-gemini-key-123");
    assert.deepEqual(result, { configured: true });
    assert.equal(request.input, "/api/ai/credentials/gemini");
    assert.equal(request.init.method, "PUT");
    assert.deepEqual(JSON.parse(request.init.body), {
      apiKey: "test-gemini-key-123",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("API errors retain conflict and retry metadata", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        code: "REVISION_CONFLICT",
        message: "Game changed.",
        retryable: true,
        requestId: "request-1",
      }),
      { status: 409, headers: { "Content-Type": "application/json" } },
    );

  try {
    await assert.rejects(
      api.updateGame("game-1", 1, { id: "game-1" }),
      (error) =>
        error instanceof api.ApiError &&
        error.status === 409 &&
        error.code === "REVISION_CONFLICT" &&
        error.retryable &&
        error.requestId === "request-1",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("API rejects non-JSON responses without exposing response bodies", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response("sensitive provider body", {
      status: 502,
      headers: { "Content-Type": "text/plain" },
    });

  try {
    await assert.rejects(
      api.getHealth(),
      (error) =>
        error instanceof api.ApiError &&
        error.message === "Backend request failed." &&
        error.code === "INVALID_RESPONSE",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("saved start persists only its identity and digest across reload and clears it on world deletion", async (t) => {
  const values = new Map();
  const oldValues = new Map();
  const storage = (map) => ({
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  });
  const held = new Set();
  const locks = {
    async request(name, _options, callback) {
      if (held.has(name)) return callback(null);
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };
  for (const [name, value] of Object.entries({
    localStorage: storage(values),
    sessionStorage: storage(oldValues),
    navigator: { locks },
    window: { confirm: () => false },
  })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
    t.after(() =>
      descriptor
        ? Object.defineProperty(globalThis, name, descriptor)
        : delete globalThis[name],
    );
  }
  const requests = [];
  let release;
  let entered;
  let blocking = false;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    requests.push(JSON.parse(init.body));
    if (!blocking) throw new TypeError("connection lost");
    entered();
    await new Promise((resolve) => {
      release = resolve;
    });
    return new Response(
      JSON.stringify({ value: { id: "created" }, revision: 1 }),
      {
        headers: { "Content-Type": "application/json" },
      },
    );
  });
  const source = {
    ai: {
      provider: "gemini",
      model: "fixture",
      systemPrompt: "private prompt",
    },
  };
  await assert.rejects(
    api.startSavedSession("world", 1, source, "private name"),
  );
  const stored = values.get("fworld:start:world");
  assert.ok(stored);
  assert.equal(stored.includes("private"), false);
  await assert.rejects(
    api.startSavedSession("world", 1, source, "private name"),
  );
  assert.deepEqual(requests[1], requests[0]);
  await assert.rejects(
    api.startSavedSession("world", 1, source, "different name"),
  );
  assert.equal(requests.length, 2);
  assert.equal(values.get("fworld:start:world"), stored);
  oldValues.set("fworld:start:world", "legacy private content");
  await api.deleteGame("world", 1);
  assert.equal(values.has("fworld:start:world"), false);
  assert.equal(oldValues.has("fworld:start:world"), false);
  blocking = true;
  let signal;
  const waiting = new Promise((resolve) => {
    signal = resolve;
  });
  entered = signal;
  const first = api.startSavedSession("world", 1, source, "private name");
  await waiting;
  await assert.rejects(
    api.startSavedSession("world", 1, source, "private name"),
    /tab lain/,
  );
  await assert.rejects(api.deleteGame("world", 1), /tab lain/);
  release();
  await first;
  blocking = false;
  await assert.rejects(
    api.startSavedSession("world", 1, source, "private name"),
  );
  assert.notEqual(requests.at(-1).requestId, requests.at(-2).requestId);
  navigator.locks = undefined;
  const beforeUnsupported = requests.length;
  await assert.rejects(
    api.startSavedSession("world", 1, source, "private name"),
    /Web Locks/,
  );
  assert.equal(requests.length, beforeUnsupported);
  let warning;
  window.alert = (message) => {
    warning = message;
  };
  localStorage.removeItem = () => {
    throw new Error("storage blocked");
  };
  oldValues.set("fworld:start:world", "legacy private content");
  await api.deleteGame("world", 1);
  assert.match(warning, /Operasi berhasil/);
  assert.equal(oldValues.has("fworld:start:world"), false);
});

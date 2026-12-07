import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer as createViteServer } from "vite";

const edgePath = [
  process.env.EDGE_PATH,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].find((path) => path && existsSync(path));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (server) =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
const close = (server) => new Promise((resolve) => server.close(resolve));

async function waitFor(check, description) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let id = 0;
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  };
  socket.onclose = () => {
    for (const entry of pending.values())
      entry.reject(new Error("CDP disconnected"));
    pending.clear();
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const next = ++id;
      pending.set(next, { resolve, reject });
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  return {
    socket,
    async evaluate(expression) {
      const result = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails)
        throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    },
  };
}

test(
  "saved start excludes a concurrent tab until the committed response is consumed",
  { timeout: 90000 },
  async (t) => {
    if (!edgePath) {
      t.skip(
        "Microsoft Edge not found; set EDGE_PATH to run the real-browser test.",
      );
      return;
    }
    const directory = mkdtempSync(join(tmpdir(), "fworld-browser-start-"));
    const profile = join(directory, "profile");
    let vite,
      backend,
      frontend,
      denyProxy,
      provider,
      database,
      browser,
      browserExit;
    const sockets = [];
    t.after(async () => {
      for (const socket of sockets) socket.close();
      if (
        browser?.pid &&
        browser.exitCode === null &&
        browser.signalCode === null
      ) {
        browser.kill();
      }
      const browserStopped =
        !browser?.pid ||
        (await Promise.race([browserExit, sleep(10000).then(() => false)]));
      if (frontend?.listening) await close(frontend);
      if (backend?.listening) await close(backend);
      if (denyProxy?.listening) await close(denyProxy);
      if (provider?.listening) await close(provider);
      database?.close();
      await vite?.close();
      if (browserStopped) {
        rmSync(directory, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 200,
        });
      } else {
        throw new Error(
          `Browser exit was not confirmed; retained ${directory}`,
        );
      }
    });

    vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: "custom",
    });
    const [{ GameDatabase }, { createHttpServer }] = await Promise.all([
      vite.ssrLoadModule("/server/db.ts"),
      vite.ssrLoadModule("/server/main.ts"),
    ]);
    database = new GameDatabase(join(directory, "data.sqlite"));
    const game = database.createGame({
      id: "multitab-world",
      title: "Lantern Cafe",
      scenario: {
        setting: "Kamakura",
        startingSituation: "Rain at the harbor.",
      },
      attributes: [
        { id: "wit", name: "Wit", min: 0, max: 10, defaultValue: 4 },
      ],
      resources: [{ id: "yen", name: "Yen", min: 0, initialValue: 100 }],
      relationships: [
        { id: "trust", name: "Trust", min: -10, max: 10, defaultValue: 0 },
      ],
      items: [],
      player: { name: "Ren", attributes: {}, resources: {} },
      npcs: [],
      startingInventory: [],
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    frontend = createServer((req, res) => {
      if (req.url.startsWith("/api/")) {
        const upstream = request(
          {
            hostname: "127.0.0.1",
            port: backend.address().port,
            path: req.url,
            method: req.method,
            headers: req.headers,
          },
          (response) => {
            res.writeHead(response.statusCode, response.headers);
            response.pipe(res);
          },
        );
        upstream.on("error", (error) => res.destroy(error));
        req.pipe(upstream);
      } else if (req.url === "/real-ui") {
        vite
          .transformIndexHtml("/real-ui", readFileSync("index.html", "utf8"))
          .then((html) => {
            res.writeHead(200, { "content-type": "text/html" });
            res.end(html);
          })
          .catch((error) => res.destroy(error));
      } else if (req.url === "/") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><title>isolated browser test</title>");
      } else {
        vite.middlewares(req, res);
      }
    });
    await listen(frontend);
    const origin = `http://127.0.0.1:${frontend.address().port}`;
    backend = createHttpServer(
      { current: database, path: join(directory, "data.sqlite") },
      {
        development: true,
        allowedHosts: [new URL(origin).host],
        allowedOrigins: [origin],
        backupDirectory: join(directory, "backups"),
        envFilePath: join(directory, ".env"),
      },
    );
    await listen(backend);
    denyProxy = createServer((_req, res) => {
      res.writeHead(403);
      res.end();
    });
    denyProxy.on("connect", (_req, socket) => socket.destroy());
    await listen(denyProxy);

    browser = spawn(
      edgePath,
      [
        "--headless=new",
        "--disable-gpu",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-mode",
        "--disable-background-networking",
        "--disable-sync",
        "--disable-component-update",
        "--disable-domain-reliability",
        "--disable-features=OptimizationHints,MediaRouter,DnsOverHttps",
        "--disable-quic",
        "--dns-prefetch-disable",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        `--proxy-server=http://127.0.0.1:${denyProxy.address().port}`,
        `--proxy-bypass-list=<-loopback>;127.0.0.1:${frontend.address().port}`,
        "about:blank",
      ],
      { stdio: "ignore" },
    );
    browserExit = new Promise((resolve) => {
      browser.once("exit", () => resolve(true));
    });
    let launchError;
    browser.on("error", (error) => {
      launchError = error;
    });
    const port = await waitFor(() => {
      if (launchError) throw launchError;
      if (browser.exitCode !== null)
        throw new Error(`Edge exited: ${browser.exitCode}`);
      try {
        return Number(
          readFileSync(join(profile, "DevToolsActivePort"), "utf8").split(
            /\r?\n/,
          )[0],
        );
      } catch {
        return 0;
      }
    }, "Edge DevTools");
    const makeTab = async () => {
      const response = await fetch(
        `http://127.0.0.1:${port}/json/new?${encodeURIComponent(origin + "/")}`,
        { method: "PUT" },
      );
      assert.equal(response.status, 200);
      const tab = await connect((await response.json()).webSocketDebuggerUrl);
      sockets.push(tab.socket);
      await waitFor(
        () =>
          tab.evaluate(
            `location.origin === ${JSON.stringify(origin)} && document.readyState === "complete"`,
          ),
        "tab navigation",
      );
      await tab.evaluate(
        "import('/src/api.ts').then(module => { window.fworldApi = module; })",
      );
      return tab;
    };
    const first = await makeTab();
    const second = await makeTab();
    const args = JSON.stringify([
      "multitab-world",
      game.revision,
      { ai: { provider: "gemini", model: "fixture" } },
      "Concurrent start",
    ]);
    await first.evaluate(`(() => {
    const realFetch = window.fetch;
    window.fetch = async (...args) => {
      const response = await realFetch(...args);
      if (String(args[0]).includes('/sessions') && args[1]?.method === 'POST') {
        window.responseStatus = response.status;
        await new Promise(resolve => { window.releaseResponse = resolve; });
      }
      return response;
    };
    window.firstResult = 'pending';
    window.fworldApi.startSavedSession(...${args}).then(
      result => { window.firstResult = { id: result.value.id }; },
      error => { window.firstResult = { error: error.message }; }
    );
  })()`);
    await waitFor(
      () => first.evaluate("window.responseStatus"),
      "committed first response",
    );
    assert.equal(await first.evaluate("window.responseStatus"), 201);
    assert.equal(database.listSessions("multitab-world").length, 1);
    const competing =
      await second.evaluate(`window.fworldApi.startSavedSession(...${args}).then(
    result => ({ id: result.value.id }), error => ({ error: error.message })
  )`);
    assert.match(competing.error ?? "", /tab lain/);
    assert.equal(database.listSessions("multitab-world").length, 1);
    await first.evaluate("window.releaseResponse()");
    const result = await waitFor(
      () =>
        first.evaluate(
          "window.firstResult !== 'pending' && window.firstResult",
        ),
      "first start completion",
    );
    assert.equal(result.id, database.listSessions("multitab-world")[0].id);
    assert.equal(
      await second.evaluate(
        "localStorage.getItem('fworld:start:multitab-world')",
      ),
      null,
    );
    await t.test(
      "real WorldDetail reports a concurrent start and opens the committed session",
      async () => {
        const { revision: _revision, ...definition } = game;
        database.createGame({
          ...definition,
          id: "real-ui-world",
          title: "Real UI World",
        });
        const makeRealTab = async () => {
          const response = await fetch(
            `http://127.0.0.1:${port}/json/new?${encodeURIComponent(origin + "/real-ui")}`,
            { method: "PUT" },
          );
          assert.equal(response.status, 200);
          const tab = await connect(
            (await response.json()).webSocketDebuggerUrl,
          );
          sockets.push(tab.socket);
          await waitFor(
            () =>
              tab.evaluate(
                `Boolean(document.querySelector('button[aria-label="Buka dunia Real UI World"]'))`,
              ),
            "real React library",
          );
          await tab.evaluate(
            `document.querySelector('button[aria-label="Buka dunia Real UI World"]').click()`,
          );
          await waitFor(
            () =>
              tab.evaluate(
                `Boolean(document.querySelector('input[placeholder="Nama sesi"]'))`,
              ),
            "WorldDetail start form",
          );
          return tab;
        };
        const uiFirst = await makeRealTab();
        const uiSecond = await makeRealTab();
        await uiFirst.evaluate(`(() => {
        const realFetch = window.fetch;
        window.fetch = async (...args) => {
          const response = await realFetch(...args);
          if (String(args[0]).includes('/api/games/real-ui-world/sessions') && args[1]?.method === 'POST') {
            window.committedStatus = response.status;
            await new Promise(resolve => { window.releaseCommittedResponse = resolve; });
          }
          if ((!args[1]?.method || args[1].method === 'GET') && /^\\/api\\/sessions\\/[^/?]+$/.test(String(args[0])) && response.ok) {
            window.loadedSessionUrl = String(args[0]);
          }
          return response;
        };
        document.querySelector('input[placeholder="Nama sesi"]').closest('form').querySelector('button[type="submit"]').click();
      })()`);
        await waitFor(
          () => uiFirst.evaluate("window.committedStatus"),
          "real UI committed response",
        );
        assert.equal(await uiFirst.evaluate("window.committedStatus"), 201);
        assert.equal(database.listSessions("real-ui-world").length, 1);
        await uiSecond.evaluate(
          `document.querySelector('input[placeholder="Nama sesi"]').closest('form').querySelector('button[type="submit"]').click()`,
        );
        await waitFor(
          () =>
            uiSecond.evaluate(
              `Array.from(document.querySelectorAll('p.error[role="alert"]')).some(el => el.textContent.includes('Operasi sesi dunia ini masih diproses di tab lain.'))`,
            ),
          "WorldDetail lock error",
        );
        assert.equal(
          await uiSecond.evaluate(
            `document.querySelector('input[placeholder="Nama sesi"]').closest('form').querySelector('button[type="submit"]').disabled`,
          ),
          false,
        );
        assert.equal(
          await uiSecond.evaluate(
            `Boolean(document.querySelector('.session-view'))`,
          ),
          false,
        );
        await uiFirst.evaluate("window.releaseCommittedResponse()");
        await waitFor(
          () =>
            uiFirst.evaluate(
              `Boolean(document.querySelector('.session-view'))`,
            ),
          "real session view",
        );
        const sessionId = database.listSessions("real-ui-world")[0].id;
        await waitFor(
          () => uiFirst.evaluate("window.loadedSessionUrl"),
          "session view retrieval",
        );
        assert.equal(
          await uiFirst.evaluate("window.loadedSessionUrl"),
          `/api/sessions/${encodeURIComponent(sessionId)}`,
        );
        assert.equal(database.listSessions("real-ui-world").length, 1);
      },
    );
    await t.test(
      "manual and generated drafts save and start through React",
      async () => {
        let providerRequests = 0;
        provider = createServer((req, res) => {
          providerRequests++;
          const chunks = [];
          req.on("data", (chunk) => chunks.push(chunk));
          req.on("end", () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            let parsedBody;
            try {
              parsedBody = JSON.parse(rawBody);
            } catch {
              parsedBody = {};
            }
            const userContent =
              parsedBody?.messages?.find((entry) => entry.role === "user")
                ?.content ?? rawBody;
            let payload;
            if (userContent.includes('"kind":"opening"')) {
              payload = {
                narrative:
                  "Cahaya ungu berdenyut dari laci mejamu di lantai sembilan.",
                effects: [],
                choices: [],
              };
            } else if (userContent.includes('"kind":"turn"')) {
              payload = {
                narrative:
                  "Kamu menyentuh artefak itu dan merasakan energi mistis mengalir.",
                effects: [],
                choices: [],
              };
            } else if (
              userContent.includes(
                "office worker finds an artifact granting mystical power",
              )
            ) {
              payload = {
                title: "Artefak di Lantai Sembilan",
                description:
                  "Seorang pegawai lembur menemukan relik bercahaya di laci arsip.",
                genre: "urban fantasy",
                tone: "tegang",
                setting:
                  "Gedung perkantoran lantai sembilan yang lengang setelah tengah malam.",
                worldRules:
                  "Setiap aktivasi artefak menguras tenaga dan memicu alarm gedung.",
                openingHook:
                  "Sebuah artefak berukir rune berdenyut dari dalam laci mejamu.",
                player: {
                  name: "Raka",
                  role: "pegawai kantor",
                  goal: "Bertahan sampai pagi",
                },
                characters: [
                  {
                    name: "Sinta",
                    role: "auditor malam",
                    description: "Mencatat setiap kejanggalan lantai sembilan.",
                    personality: ["teliti"],
                    goal: "Mengunci ruang arsip",
                  },
                ],
                goals: ["Cari tahu asal artefak"],
                milestones: ["Keluar dari gedung sebelum fajar"],
                tensions: ["Satpam malam mulai memeriksa koridor."],
              };
            } else {
              payload = {
                title: "Kurir Pelabuhan Laros",
                description: "Paket yang tidak pernah sampai.",
                genre: "drama",
                tone: "melankolis",
                setting: "Pelabuhan Laros dengan dermaga basah dan gudang tua.",
                worldRules:
                  "Surat tanpa cap guild tidak boleh melewati dermaga.",
                openingHook:
                  "Paket itu masih di tanganmu saat air pasang naik.",
                player: { name: "Ari", role: "kurir", goal: "Mengantar paket" },
                characters: [
                  {
                    name: "Mira",
                    role: "pemilik kedai",
                    description: "Menjaga rahasia.",
                    personality: ["waspada"],
                    goal: "Melindungi kedainya",
                  },
                ],
                goals: ["Antar paket ke gudang tua"],
                milestones: ["Paket sampai"],
                tensions: ["Guild pelayaran menutup dermaga saat air pasang."],
              };
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                id: "chatcmpl-test",
                object: "chat.completion",
                created: 0,
                model: "fixture-model",
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      content: JSON.stringify(payload),
                    },
                    finish_reason: "stop",
                  },
                ],
                usage: {
                  prompt_tokens: 5,
                  completion_tokens: 5,
                  total_tokens: 10,
                },
              }),
            );
          });
        });
        await listen(provider);
        const json = (method, body) => ({
          method,
          headers: { Origin: origin, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const profileResponse = await fetch(
          `${origin}/api/ai/profiles`,
          json("POST", {
            name: "Local seed fixture",
            provider: "custom",
            model: "fixture-model",
            systemPrompt: "Fixture prompt.",
            baseURL: `http://127.0.0.1:${provider.address().port}/v1`,
          }),
        );
        assert.equal(profileResponse.status, 201);
        const profile = await profileResponse.json();
        const credential = await fetch(
          `${origin}/api/ai/profiles/${profile.id}/credential`,
          json("PUT", {
            expectedRevision: profile.revision,
            apiKey: "fixture-key",
          }),
        );
        assert.equal(credential.status, 200);
        await first.evaluate(`localStorage.setItem('fworld-ai-defaults', JSON.stringify({
        provider: 'custom', models: { gemini: 'fixture', openrouter: 'fixture', custom: 'fixture-model' },
        defaultProfileId: ${JSON.stringify(profile.id)}
      }))`);
        const openLibrary = async () => {
          const response = await fetch(
            `http://127.0.0.1:${port}/json/new?${encodeURIComponent(origin + "/real-ui")}`,
            { method: "PUT" },
          );
          assert.equal(response.status, 200);
          const tab = await connect(
            (await response.json()).webSocketDebuggerUrl,
          );
          sockets.push(tab.socket);
          await waitFor(
            () =>
              tab.evaluate(
                `Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim() === 'Buat dunia')`,
              ),
            "library create button",
          );
          await tab.evaluate(
            `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Buat dunia').click()`,
          );
          await waitFor(
            () =>
              tab.evaluate(
                `Boolean(document.querySelector('section[aria-label="Buat dunia"]'))`,
              ),
            "create world",
          );
          return tab;
        };
        const click = (tab, text) =>
          tab.evaluate(
            `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled).click()`,
          );
        const fill = (tab, selector, value) =>
          tab.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
        const saveAndStart = async (tab, title) => {
          await waitFor(
            () =>
              tab.evaluate(
                `Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim() === 'Simpan dunia' && !b.disabled)`,
              ),
            "save draft button",
          );
          await click(tab, "Simpan dunia");
          const saved = await waitFor(
            () => database.listGames().find((entry) => entry.title === title),
            "saved draft",
          );
          await waitFor(
            () =>
              tab.evaluate(
                `Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim() === 'Mulai sesi baru' && !b.disabled)`,
              ),
            "saved draft start button",
          );
          await tab.evaluate(`(() => {
          const realFetch = window.fetch;
          window.startRequests = 0;
          window.fetch = async (...args) => {
            if (String(args[0]).includes('/api/games/${saved.id}/sessions') && args[1]?.method === 'POST') window.startRequests++;
            const response = await realFetch(...args);
            if (String(args[0]).includes('/api/games/${saved.id}/sessions') && args[1]?.method === 'POST') {
              window.startStatus = response.status;
              await new Promise(resolve => { window.releaseStart = resolve; });
            }
            if ((!args[1]?.method || args[1].method === 'GET') && /^\\/api\\/sessions\\/[^/?]+$/.test(String(args[0])) && response.ok) window.loadedSessionUrl = String(args[0]);
            return response;
          };
          const button = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Mulai sesi baru' && !b.disabled);
          button.click();
        })()`);
          await waitFor(
            () => tab.evaluate("window.startStatus"),
            "committed draft start",
          );
          assert.equal(await tab.evaluate("window.startStatus"), 201);
          assert.equal(
            await tab.evaluate(`(() => {
          const button = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Mulai sesi baru');
          const disabled = button.disabled;
          button.click();
          return disabled;
        })()`),
            true,
          );
          assert.equal(await tab.evaluate("window.startRequests"), 1);
          assert.equal(database.listSessions(saved.id).length, 1);
          await tab.evaluate("window.releaseStart()");
          await waitFor(
            () =>
              tab.evaluate(`Boolean(document.querySelector('.session-view'))`),
            "draft session view",
          );
          const sessionId = database.listSessions(saved.id)[0].id;
          await waitFor(
            () => tab.evaluate("window.loadedSessionUrl"),
            "draft session retrieval",
          );
          assert.equal(
            await tab.evaluate("window.loadedSessionUrl"),
            `/api/sessions/${encodeURIComponent(sessionId)}`,
          );
          assert.equal(await tab.evaluate("window.startRequests"), 1);
          assert.equal(database.listSessions(saved.id).length, 1);
        };
        const manual = await openLibrary();
        await manual.evaluate(
          `document.querySelector('button[aria-label="Pilih dunia kosong"]').click()`,
        );
        await click(manual, "Gunakan pilihan & buka editor");
        await waitFor(
          () =>
            manual.evaluate(
              `Boolean(document.querySelector('[data-field-key="title"]'))`,
            ),
          "blank draft editor",
        );
        await fill(manual, '[data-field-key="title"]', "Manual Draft World");
        await fill(
          manual,
          '[data-field-key="scenario.setting"]',
          "Kota pelabuhan",
        );
        await fill(
          manual,
          '[data-field-key="scenario.startingSituation"]',
          "Hujan turun di dermaga.",
        );
        await fill(manual, '[data-field-key="player.name"]', "Ren");
        await saveAndStart(manual, "Manual Draft World");
        const seeded = await openLibrary();
        await fill(
          seeded,
          ".seed-panel textarea",
          "Kurir menemukan paket yang tidak pernah sampai.",
        );
        await click(seeded, "Buat draft dari premis");
        await waitFor(
          () =>
            seeded.evaluate(
              `document.querySelector('.seed-preview')?.textContent.includes('Kurir Pelabuhan Laros')`,
            ),
          "generated seed preview",
        );
        assert.equal(providerRequests, 1);
        await click(seeded, "Buka editor dengan draft dari premis");
        await waitFor(
          () =>
            seeded.evaluate(
              `document.querySelector('[data-field-key="title"]')?.value === 'Kurir Pelabuhan Laros'`,
            ),
          "seed draft editor",
        );
        await saveAndStart(seeded, "Kurir Pelabuhan Laros");

        const artifact = await openLibrary();
        await fill(
          artifact,
          ".seed-panel textarea",
          "office worker finds an artifact granting mystical power",
        );
        await click(artifact, "Buat draft dari premis");
        await waitFor(
          () =>
            artifact.evaluate(
              `document.querySelector('.seed-preview')?.textContent.includes('Artefak di Lantai Sembilan')`,
            ),
          "artifact seed preview",
        );
        await click(artifact, "Buka editor dengan draft dari premis");
        await waitFor(
          () =>
            artifact.evaluate(
              `document.querySelector('[data-field-key="title"]')?.value === 'Artefak di Lantai Sembilan'`,
            ),
          "artifact draft editor",
        );
        await saveAndStart(artifact, "Artefak di Lantai Sembilan");
        await waitFor(
          () =>
            artifact.evaluate(
              `Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim() === 'Buka adegan pertama' && !b.disabled)`,
            ),
          "opening trigger ready",
        );
        await click(artifact, "Buka adegan pertama");
        await waitFor(
          () =>
            artifact.evaluate(
              `document.querySelector('.narration')?.textContent.includes('Cahaya ungu berdenyut')`,
            ),
          "opening narration rendered",
        );
        await waitFor(
          () =>
            artifact.evaluate(
              `Boolean(document.querySelector('#action-input') && !document.querySelector('#action-input').disabled)`,
            ),
          "free text composer enabled with zero suggested choices",
        );
        await fill(
          artifact,
          "#action-input",
          "Aku menyentuh artefak itu dengan hati-hati.",
        );
        await click(artifact, "Kirim");
        await waitFor(
          () =>
            artifact.evaluate(
              `Array.from(document.querySelectorAll('.narration')).some(el => el.textContent.includes('energi mistis mengalir'))`,
            ),
          "free text turn narration rendered",
        );
      },
    );
  },
);

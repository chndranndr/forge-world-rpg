import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "vite";
import {
  PHASE_ZERO_CASES,
  runPhaseZeroCase,
} from "../scripts/upgrade-phase-zero.mjs";

const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const hash = (path) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

test("startup and an offline workflow preserve copied representative assets", async () => {
  const directory = mkdtempSync(join(tmpdir(), "fworld-asset-preservation-"));
  let vite;
  let seed;
  let db;
  const originalFetch = globalThis.fetch;
  try {
    const choices = [
      { id: "ask-oren", label: "Ask Oren about the parcel" },
      { id: "inspect-tag", label: "Inspect the parcel tag" },
      { id: "follow-trail", label: "Follow the trail toward Reedbridge" },
    ];
    const turnNarrative = "Oren marks the route sketch with a blue thread.";
    const factText = "Oren marked the route sketch with blue thread.";
    const mockContent = {
      narrative: turnNarrative,
      effects: [
        {
          type: "RESOURCE_CHANGE",
          target: "coin",
          operation: "ADD",
          value: 7,
        },
        { type: "ADD_FACT", text: factText },
      ],
      choices,
      world: null,
      questProposal: null,
    };
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          id: "mock-response",
          object: "chat.completion",
          created: 1,
          model: "openai/gpt-4o-mini",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify(mockContent),
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    vite = await createServer({
      configFile: false,
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: "custom",
    });
    const [databaseApi, turnApi, templateApi, loreApi] = await Promise.all([
      vite.ssrLoadModule("/server/db.ts"),
      vite.ssrLoadModule("/server/turn.ts"),
      vite.ssrLoadModule("/shared/template.ts"),
      vite.ssrLoadModule("/shared/lore.ts"),
    ]);
    const fixture = json(
      new URL("./fixtures/upgrade-legacy.json", import.meta.url),
    );
    seed = new databaseApi.GameDatabase(join(directory, "seed.sqlite"));
    seed.startSessionForDefinition({
      definition: structuredClone(fixture.definition),
      ai: { provider: "openrouter", model: "openai/gpt-4o-mini" },
      sessionId: "asset-seed",
    });
    const saveSource = join(directory, "source-save.json");
    writeFileSync(saveSource, JSON.stringify(seed.exportSave("asset-seed")));
    seed.close();
    seed = undefined;
    const profileSource = join(directory, "source-profile.json");
    writeFileSync(
      profileSource,
      JSON.stringify({
        name: "Offline fixture",
        provider: "openrouter",
        model: "openai/gpt-4o-mini",
        systemPrompt: "Fixture profile.",
      }),
    );
    const assets = {
      save: join(directory, "save.json"),
      template: join(directory, "template.json"),
      lorebook: join(directory, "lorebook.json"),
      profile: join(directory, "profile.json"),
    };
    copyFileSync(saveSource, assets.save);
    copyFileSync(
      new URL("../examples/lorebook-evolving-game.json", import.meta.url),
      assets.template,
    );
    copyFileSync(
      new URL("../examples/lorebook-evolving-story.json", import.meta.url),
      assets.lorebook,
    );
    copyFileSync(profileSource, assets.profile);
    const before = Object.fromEntries(
      Object.entries(assets).map(([name, path]) => [name, hash(path)]),
    );

    db = new databaseApi.GameDatabase(join(directory, "runtime.sqlite"));
    assert.equal(
      templateApi.parseTemplate(json(assets.template)).draft.title,
      "Dari Gang ke Balai Kota",
    );
    assert.equal(
      loreApi.parseLorebookPack(json(assets.lorebook)).format,
      "fworld-lorebook",
    );
    const imported = db.importSave(json(assets.save));
    assert.ok(db.getSession(imported.sessionId));
    const profile = db.createAiProfile(json(assets.profile));
    assert.ok(db.listAiProfiles().some((entry) => entry.id === profile.id));
    const result = await runPhaseZeroCase({
      databaseApi,
      turnApi,
      fixture,
      caseDefinition: PHASE_ZERO_CASES.find(
        (entry) => entry.id === "short-premise",
      ),
      providerKey: "offline-fixture-key",
    });
    assert.equal(result.sessions[0].actions[0].status, "committed");
    db.close();
    db = new databaseApi.GameDatabase(join(directory, "runtime.sqlite"));
    assert.ok(db.getSession(imported.sessionId));
    assert.ok(db.listAiProfiles().some((entry) => entry.id === profile.id));
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(assets).map(([name, path]) => [name, hash(path)]),
      ),
      before,
    );
  } finally {
    globalThis.fetch = originalFetch;
    db?.close();
    seed?.close();
    await vite?.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
});

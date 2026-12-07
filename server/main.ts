import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { generateText } from "ai";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  createServer as createHttpServerNative,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { networkInterfaces } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  PLAYER_ID,
  type AiConfig,
  type GameDefinition,
  type GameSession,
  type LoreEntry,
  type LoreKind,
  type LorebookRef,
  type Message,
  type WorldLocation,
} from "../shared/types.js";
import { parseQuestCommand } from "../shared/quest-domain.js";
import { buildQuestJournal, buildStoryRecap } from "./quest-journal.js";
import { normalizeNarratorSystemPrompt } from "../shared/narrator-prompt.js";
import { MAX_LOREBOOK_BYTES } from "../shared/lore.js";
import { sceneParticipants } from "../shared/world.js";
import { exportTemplate } from "../shared/template.js";
import {
  parseWorldSeedRequest,
  WorldSeedShapeError,
  type WorldSeedRequest,
} from "../shared/story-seed.js";
import { awaitPendingMemoryJobs } from "./memory-maintenance.js";
import { awaitPendingDirectorRuns } from "./narrative-director.js";
import { generateWorldSeed, WORLD_SEED_TIMEOUT_MS } from "./world-seed.js";
import type { AiProfile } from "../shared/ai-profile.js";
import {
  ConflictError,
  CorruptDatabaseError,
  DatabaseError,
  GameDatabase,
  SCHEMA_VERSION,
  NotFoundError,
  ValidationError,
  type MigrationReceipt,
  type RunRecord,
  type StoredAiProfile,
  type StoredSession,
  type SessionMetadataPatch,
} from "./db.js";
import { getSessionRun, startSessionRun } from "./turn.js";
import { publicItemEffects } from "./item-projection.js";
import { createCustomModel } from "./custom-provider.js";
import {
  GeminiContextCache,
  type ContextCacheMode,
} from "./agent/gemini-cache.js";
import { contextPolicyFromEnv, type ContextPolicy } from "./agent/context.js";

const JSON_LIMIT = 2 * 1024 * 1024;
const LOREBOOK_IMPORT_ENVELOPE_BYTES =
  Buffer.byteLength(JSON.stringify({ lorebook: null, dryRun: false })) -
  Buffer.byteLength("null");
const LOREBOOK_IMPORT_LIMIT =
  MAX_LOREBOOK_BYTES + LOREBOOK_IMPORT_ENVELOPE_BYTES;
const TRANSFER_LIMIT = 32 * 1024 * 1024;
const CANONICAL_ORIGIN = "http://127.0.0.1:5173";

function developmentLanAddresses(): string[] {
  const addresses = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== "IPv4") continue;
      const [first, second] = entry.address.split(".").map(Number);
      if (
        first === 10 ||
        (first === 172 && second >= 16 && second <= 31) ||
        (first === 192 && second === 168)
      ) {
        addresses.add(entry.address);
      }
    }
  }
  return [...addresses];
}

const ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

interface DatabaseRef {
  current: GameDatabase;
  path: string;
}

interface HttpOptions {
  development?: boolean;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  staticRoot?: string;
  backupDirectory?: string;
  envFilePath?: string;
  contextCacheMode?: ContextCacheMode;
  contextPolicy?: ContextPolicy;
}

export interface StartServerOptions {
  development?: boolean;
  port?: number;
  databasePath?: string;
  dataDirectory?: string;
  backupDirectory?: string;
}

class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

function resolveContextCacheMode(
  explicit?: ContextCacheMode,
): ContextCacheMode {
  if (explicit) return explicit;
  const raw = process.env.FWORLD_GEMINI_CONTEXT_CACHE;
  if (raw === undefined || raw === "") return "off";
  if (raw === "off" || raw === "explicit") return raw;
  throw new HttpError(
    "FWORLD_GEMINI_CONTEXT_CACHE harus off atau explicit.",
    500,
    "CONTEXT_CACHE_MODE_INVALID",
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function objectBody(
  value: unknown,
  allowed: string[],
  required: string[] = [],
): Record<string, unknown> {
  if (!isObject(value))
    throw new ValidationError("Request body harus JSON object.");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key))
      throw new ValidationError(`Field request tidak dikenal: ${key}.`);
  }
  for (const key of required) {
    if (!(key in value)) throw new ValidationError(`Field ${key} wajib diisi.`);
  }
  return value;
}

function jsonResponse(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  const output = JSON.stringify(body);
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(output),
    "x-content-type-options": "nosniff",
  });
  response.end(output);
}

function publicRun(run: RunRecord) {
  const error = isObject(run.error) ? run.error : undefined;
  return {
    requestId: run.requestId,
    status:
      run.status === "committed"
        ? "succeeded"
        : run.status === "interrupted"
          ? "interrupted"
          : run.status,
    ...(run.result === undefined
      ? {}
      : { result: publicRunResult(run.result) }),
    ...(error
      ? {
          error: {
            code: typeof error.code === "string" ? error.code : "RUN_FAILED",
            message:
              typeof error.message === "string" ? error.message : "Run gagal.",
            retryable: error.code === "AI_PROVIDER_UNAVAILABLE",
          },
        }
      : {}),
  };
}

function publicSession(value: unknown): Record<string, unknown> {
  if (
    !isObject(value) ||
    !isObject(value.definitionSnapshot) ||
    !isObject(value.state)
  ) {
    throw new CorruptDatabaseError(
      "Session tidak valid untuk proyeksi pemain.",
    );
  }
  const definition = value.definitionSnapshot;
  const state = value.state;
  const ai = value.ai;
  if (
    !isObject(ai) ||
    (ai.provider !== "gemini" &&
      ai.provider !== "openrouter" &&
      ai.provider !== "custom") ||
    typeof ai.model !== "string"
  ) {
    throw new CorruptDatabaseError("Session AI config tidak valid.");
  }
  let aiSystemPrompt: string;
  try {
    aiSystemPrompt = normalizeNarratorSystemPrompt(ai.systemPrompt);
  } catch {
    throw new CorruptDatabaseError("Session AI config tidak valid.");
  }
  const world = isObject(state.world) ? state.world : undefined;
  if (
    !world ||
    !Array.isArray(definition.npcs) ||
    !Array.isArray(definition.items) ||
    !Array.isArray(state.inventory) ||
    !Array.isArray(state.facts)
  ) {
    throw new CorruptDatabaseError(
      "Session tidak valid untuk proyeksi pemain.",
    );
  }
  if (
    (value.name !== undefined && typeof value.name !== "string") ||
    (value.pinned !== undefined && typeof value.pinned !== "boolean")
  ) {
    throw new CorruptDatabaseError("Session metadata tidak valid.");
  }
  const npcs = definition.npcs.map((npc) => {
    if (!isObject(npc))
      throw new CorruptDatabaseError("NPC session tidak valid.");
    const {
      privateKnowledge: _privateKnowledge,
      initialRelationships: _initialRelationships,
      attributes: _attributes,
      ...visible
    } = npc;
    return visible;
  });
  const items = definition.items.map((item) => {
    if (!isObject(item))
      throw new CorruptDatabaseError("Item session tidak valid.");
    return { ...item, effects: publicItemEffects(item.effects) };
  });
  const facts = state.facts.flatMap((fact) => {
    if (!isObject(fact))
      throw new CorruptDatabaseError("Fact session tidak valid.");
    const knownBy = Array.isArray(fact.knownBy) ? fact.knownBy : [];
    if (fact.visibility !== "public" && !knownBy.includes(PLAYER_ID)) return [];
    const { knownBy: _knownBy, revealableTo: _revealableTo, ...visible } = fact;
    return [visible];
  });
  const relationshipParties = Array.isArray(definition.relationshipParties)
    ? definition.relationshipParties.map((party) => {
        if (!isObject(party)) {
          throw new CorruptDatabaseError(
            "Kelompok relasi session tidak valid.",
          );
        }
        const { secret: _secret, ...visible } = party;
        return visible;
      })
    : undefined;
  const safeDefinition = {
    id: definition.id,
    title: definition.title,
    ...(definition.description === undefined
      ? {}
      : { description: definition.description }),
    ...(definition.tone === undefined ? {} : { tone: definition.tone }),
    ...(definition.language === undefined
      ? {}
      : { language: definition.language }),
    ...(definition.ageRating === undefined
      ? {}
      : { ageRating: definition.ageRating }),
    ...(relationshipParties === undefined ? {} : { relationshipParties }),
    ...(definition.genre === undefined ? {} : { genre: definition.genre }),
    attributes: definition.attributes,
    resources: definition.resources,
    relationships: definition.relationships,
    items,
    player: definition.player,
    npcs,
    startingInventory: definition.startingInventory,
    ...(definition.lorebookRefs === undefined
      ? {}
      : { lorebookRefs: definition.lorebookRefs }),
    updatedAt: definition.updatedAt,
  };
  const safeWorld = {
    location: world.location,
    time: world.time,
    scene: world.scene,
    ...(world.locationId === undefined ? {} : { locationId: world.locationId }),
  };
  return {
    id: value.id,
    gameId: value.gameId,
    definitionSnapshot: safeDefinition,
    state: {
      attributes: state.attributes,
      resources: state.resources,
      inventory: state.inventory.map((entry: unknown) => {
        if (
          !isObject(entry) ||
          typeof entry.itemId !== "string" ||
          typeof entry.quantity !== "number"
        ) {
          throw new CorruptDatabaseError("Inventory session tidak valid.");
        }
        const owner = entry.owner;
        const place = entry.place;
        if (
          (owner !== undefined && typeof owner !== "string") ||
          (place !== undefined && typeof place !== "string")
        ) {
          throw new CorruptDatabaseError(
            "Metadata inventory session tidak valid.",
          );
        }
        return {
          itemId: entry.itemId,
          quantity: entry.quantity,
          ...(owner === undefined ? {} : { owner }),
          ...(place === undefined ? {} : { place }),
        };
      }),
      facts,
      world: safeWorld,
    },
    ai: {
      provider: ai.provider,
      model: ai.model,
      systemPrompt: aiSystemPrompt,
    },
    nextSequence: value.nextSequence,
    ...(value.name === undefined ? {} : { name: value.name }),
    ...(value.pinned === undefined ? {} : { pinned: value.pinned }),
    updatedAt: value.updatedAt,
    ...(value.lorebookRefs === undefined
      ? {}
      : { lorebookRefs: value.lorebookRefs }),
  };
}

function publicRunResult(value: unknown): Record<string, unknown> {
  if (!isObject(value))
    throw new CorruptDatabaseError("Run result tidak valid.");
  const result: Record<string, unknown> = {};
  if (value.session !== undefined) {
    if (
      !isObject(value.session) ||
      !isObject(value.session.value) ||
      !Number.isSafeInteger(value.session.revision)
    ) {
      throw new CorruptDatabaseError("Run session result tidak valid.");
    }
    result.session = {
      value: publicSession(value.session.value),
      revision: value.session.revision,
    };
  }
  if (value.messages !== undefined) {
    if (!Array.isArray(value.messages))
      throw new CorruptDatabaseError("Run messages tidak valid.");
    result.messages = publicMessages(value.messages);
  }
  if (value.choices !== undefined) {
    if (!Array.isArray(value.choices) || value.choices.length > 3)
      throw new CorruptDatabaseError("Run choices tidak valid.");
    result.choices = value.choices.map((choice) => {
      if (
        !isObject(choice) ||
        typeof choice.id !== "string" ||
        typeof choice.label !== "string" ||
        !choice.id.trim() ||
        !choice.label.trim()
      ) {
        throw new CorruptDatabaseError("Run choices tidak valid.");
      }
      return { id: choice.id, label: choice.label };
    });
  }
  if (value.boundRevision !== undefined) {
    if (!Number.isSafeInteger(value.boundRevision))
      throw new CorruptDatabaseError("Run boundRevision tidak valid.");
    result.boundRevision = value.boundRevision;
  }
  return result;
}

function errorBody(error: unknown, requestId?: string) {
  if (error instanceof HttpError) {
    return {
      status: error.status,
      body: {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        ...(requestId ? { requestId } : {}),
      },
    };
  }
  if (error instanceof ValidationError) {
    return {
      status: 400,
      body: {
        code: error.code,
        message: error.message,
        retryable: false,
        ...(requestId ? { requestId } : {}),
      },
    };
  }
  if (error instanceof NotFoundError) {
    return {
      status: 404,
      body: {
        code: error.code,
        message: error.message,
        retryable: false,
        ...(requestId ? { requestId } : {}),
      },
    };
  }
  if (error instanceof ConflictError) {
    return {
      status: 409,
      body: {
        code: error.code,
        message: error.message,
        retryable: false,
        ...(requestId ? { requestId } : {}),
      },
    };
  }
  if (error instanceof SyntaxError) {
    return {
      status: 400,
      body: {
        code: "INVALID_JSON",
        message: "Request body bukan JSON valid.",
        retryable: false,
        ...(requestId ? { requestId } : {}),
      },
    };
  }
  if (error instanceof DatabaseError) {
    return {
      status: error instanceof CorruptDatabaseError ? 500 : 400,
      body: {
        code: error.code,
        message:
          error instanceof CorruptDatabaseError
            ? "Database tidak dapat dibaca dengan aman."
            : error.message,
        retryable: false,
        ...(requestId ? { requestId } : {}),
      },
    };
  }
  return {
    status: 500,
    body: {
      code: "INTERNAL_ERROR",
      message: "Permintaan gagal diproses.",
      retryable: true,
      ...(requestId ? { requestId } : {}),
    },
  };
}

async function readJson(
  request: IncomingMessage,
  limit: number,
): Promise<unknown> {
  const length = Number(request.headers["content-length"]);
  if (Number.isFinite(length) && length > limit) {
    throw new HttpError(
      "Ukuran request melampaui batas.",
      413,
      "PAYLOAD_TOO_LARGE",
    );
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) {
      throw new HttpError(
        "Ukuran request melampaui batas.",
        413,
        "PAYLOAD_TOO_LARGE",
      );
    }
    chunks.push(bytes);
  }
  if (!size) throw new ValidationError("Request body wajib diisi.");
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function requiredRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new ValidationError("expectedRevision harus integer positif.");
  }
  return Number(value);
}

function requiredString(value: unknown, label: string, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new ValidationError(`${label} tidak valid.`);
  }
  return value;
}

function requiredId(value: string | undefined, label: string): string {
  if (!value || value.length > 256)
    throw new ValidationError(`${label} tidak valid.`);
  return value;
}

function providerKey(provider: AiConfig["provider"]): string | undefined {
  const settingsEnvironmentName =
    provider === "gemini"
      ? "FWORLD_GEMINI_API_KEY"
      : "FWORLD_OPENROUTER_API_KEY";
  const environmentName =
    provider === "gemini" ? "GEMINI_API_KEY" : "OPENROUTER_API_KEY";
  return (
    process.env[settingsEnvironmentName]?.trim() ||
    process.env[environmentName]?.trim() ||
    undefined
  );
}

function credentialEnvironmentName(credentialId: string): string {
  if (!ID_PATTERN.test(credentialId)) {
    throw new CorruptDatabaseError("Credential AI id tidak valid.");
  }
  return `FWORLD_AI_KEY_${credentialId.replace(/-/g, "").toUpperCase()}`;
}

function credentialKey(credentialId: string): string | undefined {
  return (
    process.env[credentialEnvironmentName(credentialId)]?.trim() || undefined
  );
}

function saveProviderEnvironment(
  envFilePath: string,
  assignments: Record<string, string>,
  label = "Credential",
): void {
  const names = Object.keys(assignments);
  if (names.length === 0) {
    throw new ValidationError("Tidak ada credential untuk disimpan.");
  }
  for (const name of names) {
    if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(name)) {
      throw new ValidationError("Nama environment credential tidak valid.");
    }
    const value = assignments[name];
    if (
      typeof value !== "string" ||
      value.length > 512 ||
      /[\r\n\u0000]/.test(value)
    ) {
      throw new ValidationError("Format API key tidak valid.");
    }
  }

  let contents = "";
  try {
    contents = readFileSync(envFilePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new HttpError(
        `${label} tidak dapat dibaca dari konfigurasi server.`,
        500,
        "CREDENTIAL_PERSISTENCE_FAILED",
      );
    }
  }

  const hasByteOrderMark = contents.startsWith("\uFEFF");
  if (hasByteOrderMark) contents = contents.slice(1);
  const newline = contents.includes("\r\n") ? "\r\n" : "\n";
  const hasTrailingNewline = /\r?\n$/.test(contents);
  const lines = contents ? contents.split(/\r?\n/) : [];
  if (hasTrailingNewline) lines.pop();
  const assignmentPattern = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
  const handled = new Set<string>();
  const updatedLines: string[] = [];
  for (const line of lines) {
    const match = line.match(assignmentPattern);
    const name = match?.[1];
    if (name === undefined || assignments[name] === undefined) {
      updatedLines.push(line);
      continue;
    }
    if (!handled.has(name)) {
      handled.add(name);
      if (assignments[name] !== "") {
        updatedLines.push(`${name}=${assignments[name]}`);
      }
    }
  }
  for (const name of names) {
    if (!handled.has(name) && assignments[name] !== "") {
      updatedLines.push(`${name}=${assignments[name]}`);
    }
  }
  let updated = updatedLines.join(newline);
  if (hasTrailingNewline && updated) updated += newline;
  if (hasByteOrderMark) updated = "\uFEFF" + updated;

  const temporaryPath = envFilePath + "." + randomUUID() + ".tmp";
  try {
    mkdirSync(dirname(envFilePath), { recursive: true });
    writeFileSync(temporaryPath, updated, { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, envFilePath);
  } catch {
    rmSync(temporaryPath, { force: true });
    throw new HttpError(
      `${label} tidak dapat disimpan di konfigurasi server.`,
      500,
      "CREDENTIAL_PERSISTENCE_FAILED",
    );
  }
  for (const name of names) {
    if (assignments[name] === "") delete process.env[name];
    else process.env[name] = assignments[name];
  }
}

function saveProviderKey(
  envFilePath: string,
  provider: "gemini" | "openrouter",
  apiKey: string,
): void {
  if (!/^[A-Za-z0-9._-]{1,512}$/.test(apiKey)) {
    throw new ValidationError("Format API key tidak valid.");
  }
  const environmentName =
    provider === "gemini"
      ? "FWORLD_GEMINI_API_KEY"
      : "FWORLD_OPENROUTER_API_KEY";
  saveProviderEnvironment(envFilePath, { [environmentName]: apiKey });
}

function providerModel(ai: AiConfig, key: string, baseURL?: string) {
  if (ai.provider === "custom") {
    if (!baseURL) {
      throw new ValidationError("Base URL provider custom tidak tersedia.");
    }
    return createCustomModel(ai.model, {
      baseURL,
      ...(key ? { apiKey: key } : {}),
    });
  }
  if (!key)
    throw new HttpError(
      "Credential provider belum dikonfigurasi di server.",
      503,
      "PROVIDER_NOT_CONFIGURED",
    );
  if (ai.provider === "gemini")
    return createGoogleGenerativeAI({ apiKey: key })(ai.model);
  if (ai.provider === "openrouter") {
    const openrouter = createOpenRouter({ apiKey: key });
    return ai.model.toLowerCase().startsWith("google/gemini-")
      ? openrouter.chat(ai.model, {
          provider: { order: ["google-ai-studio"], allow_fallbacks: false },
        })
      : openrouter.chat(ai.model);
  }
  throw new ValidationError("Provider tidak dikenal.");
}

function resolveSessionProviderConfig(
  db: GameDatabase,
  session: StoredSession,
): { apiKey?: string; baseURL?: string } {
  const binding = db.getSessionAiBinding(session.id);
  if (binding) {
    if (binding.provider !== session.ai.provider) {
      throw new CorruptDatabaseError(
        "Binding AI sesi tidak cocok dengan snapshot sesi.",
      );
    }
    const key = credentialKey(binding.credentialId);
    if (binding.provider === "custom") {
      if (!binding.baseURL) {
        throw new CorruptDatabaseError("Binding custom tanpa Base URL.");
      }
      return {
        ...(key === undefined ? {} : { apiKey: key }),
        baseURL: binding.baseURL,
      };
    }
    if (!key) {
      throw new HttpError(
        "API key profil AI belum dikonfigurasi di server.",
        503,
        "PROVIDER_NOT_CONFIGURED",
      );
    }
    return { apiKey: key };
  }
  if (session.ai.provider === "custom") {
    throw new HttpError(
      "Pilih profil AI untuk provider custom.",
      503,
      "AI_PROFILE_REQUIRED",
    );
  }
  const key = providerKey(session.ai.provider);
  if (!key) {
    throw new HttpError(
      "Credential provider belum dikonfigurasi di server.",
      503,
      "PROVIDER_NOT_CONFIGURED",
    );
  }
  return { apiKey: key };
}

function allowedRequest(
  request: IncomingMessage,
  hosts: Set<string>,
  origins: Set<string>,
): void {
  const host = request.headers.host?.toLowerCase();
  if (!host || (!hosts.has("*") && !hosts.has(host))) {
    throw new HttpError(
      "Host request tidak diizinkan.",
      403,
      "HOST_NOT_ALLOWED",
    );
  }
  const origin = request.headers.origin;
  if (origin && !origins.has(origin)) {
    throw new HttpError(
      "Origin request tidak diizinkan.",
      403,
      "ORIGIN_NOT_ALLOWED",
    );
  }
  if (request.headers["sec-fetch-site"] === "cross-site") {
    throw new HttpError(
      "Request lintas situs ditolak.",
      403,
      "CROSS_SITE_REQUEST",
    );
  }
}

function publicMessages(messages: unknown[]): Record<string, unknown>[] {
  return messages.flatMap((message) => {
    if (!isObject(message)) return [];
    const knownBy = Array.isArray(message.knownBy) ? message.knownBy : [];
    if (message.visibility === "private" && !knownBy.includes(PLAYER_ID))
      return [];
    const { knownBy: _knownBy, ...visible } = message;
    return [visible];
  });
}

function strictQuery(url: URL, allowed: string[]): Map<string, string> {
  const allowedSet = new Set(allowed);
  const values = new Map<string, string>();
  for (const [key, value] of url.searchParams) {
    if (!allowedSet.has(key))
      throw new ValidationError(`Parameter query tidak dikenal: ${key}.`);
    if (values.has(key))
      throw new ValidationError(`Parameter query ${key} tidak boleh berulang.`);
    values.set(key, value);
  }
  return values;
}

function queryInteger(
  values: Map<string, string>,
  key: string,
  minimum: number,
): number | undefined {
  const raw = values.get(key);
  if (raw === undefined) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(raw))
    throw new ValidationError(`Parameter ${key} harus integer.`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum)
    throw new ValidationError(`Parameter ${key} harus integer >= ${minimum}.`);
  return value;
}

function queryText(
  values: Map<string, string>,
  key: string,
  maxBytes: number,
): string | undefined {
  const value = values.get(key);
  if (value === undefined) return undefined;
  if (Buffer.byteLength(value, "utf8") > maxBytes)
    throw new ValidationError(`Parameter ${key} terlalu panjang.`);
  return value;
}

function requiredQueryText(
  value: unknown,
  label: string,
  maxBytes: number,
): string {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value, "utf8") > maxBytes
  ) {
    throw new ValidationError(`${label} tidak valid atau terlalu panjang.`);
  }
  return value;
}

function requiredPathVersion(value: unknown): number {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    throw new ValidationError("Versi lorebook harus integer positif.");
  }
  const version = Number(value);
  if (!Number.isSafeInteger(version))
    throw new ValidationError("Versi lorebook tidak valid.");
  return version;
}

const LORE_KINDS: readonly LoreKind[] = [
  "world",
  "region",
  "location",
  "place",
  "npc",
  "faction",
  "history",
  "monster",
  "item",
  "activity",
  "other",
];

function isLoreKind(value: string): value is LoreKind {
  return LORE_KINDS.some((kind) => kind === value);
}

function publicLoreEntry(
  entry: LoreEntry,
  includeBody = false,
): Record<string, unknown> {
  if (entry.visibility === "narrator")
    throw new CorruptDatabaseError(
      "Narrator-only lore tidak dapat dipublikasikan.",
    );
  return {
    id: entry.id,
    kind: entry.kind,
    name: entry.name,
    aliases: entry.aliases,
    ...(entry.parentId === undefined ? {} : { parentId: entry.parentId }),
    summary: entry.summary,
    ...(includeBody ? { body: entry.body } : {}),
    tags: entry.tags,
    visibility: entry.visibility,
    provenance: entry.provenance,
  };
}

/** NPCs present in the player's current scene (alive). */
function playerSceneCharacters(
  db: GameDatabase,
  session: StoredSession,
): string[] {
  const worldMap = db.getWorldMap(session);
  return worldMap
    ? sceneParticipants(
        worldMap,
        session.state.world.locationId,
        session.state.world.npcPresence,
        session.definitionSnapshot.npcs.map((npc) => npc.id),
        session.state.world.npcLifecycle,
      )
    : session.state.world.activeCharacters.filter(
        (npcId) => session.state.world.npcLifecycle?.[npcId] !== "dead",
      );
}

function playerWorld(db: GameDatabase, session: StoredSession) {
  const map = db.getWorldMap(session);
  const world = session.state.world;
  const locationId = world.locationId;
  const current = map?.locations.find((location) => location.id === locationId);
  const refs = session.lorebookRefs ?? [];
  const discoveredIds = world.discoveredLoreIds ?? [];
  const localEntries =
    refs.length > 0
      ? db.retrieveLore(refs, {
          ...(locationId === undefined ? {} : { locationId }),
          discoveredLoreIds: discoveredIds,
          limit: 20,
        })
      : [];
  const facts = session.state.facts
    .filter(
      (fact) =>
        fact.visibility === "public" || fact.knownBy.includes(PLAYER_ID),
    )
    .slice(0, 50)
    .map(({ id, text, createdAt, source }) => ({
      id,
      text,
      createdAt,
      source,
    }));
  const people = sceneParticipants(
    map,
    locationId,
    world.npcPresence,
    session.definitionSnapshot.npcs.map((npc) => npc.id),
    world.npcLifecycle,
  )
    .filter((id) => id !== PLAYER_ID)
    .flatMap((id) => {
      const npc = session.definitionSnapshot.npcs.find(
        (candidate) => candidate.id === id,
      );
      if (!npc) return [];
      const relationship = session.state.relationships.find(
        (entry) => entry.npcId === id,
      );
      return [
        {
          id: npc.id,
          name: npc.name,
          ...(npc.role === undefined ? {} : { role: npc.role }),
          ...(npc.description === undefined
            ? {}
            : { description: npc.description }),
          relationships: session.definitionSnapshot.relationships.map(
            (definition) => ({
              id: definition.id,
              name: definition.name,
              min: definition.min,
              max: definition.max,
              value:
                relationship?.values[definition.id] ?? definition.defaultValue,
            }),
          ),
        },
      ];
    });
  const locations = new Map<
    string,
    { id: string; name: string; summary?: string; parentId?: string }
  >();
  const addLocation = (location: WorldLocation | undefined) => {
    if (!location || locations.size >= 20) return;
    locations.set(location.id, {
      id: location.id,
      name: location.name,
      ...(location.summary === undefined ? {} : { summary: location.summary }),
      ...(location.parentId === undefined
        ? {}
        : { parentId: location.parentId }),
    });
  };
  addLocation(current);
  if (current && map) {
    for (const connection of map.connections) {
      const isFrom = connection.fromId === current.id;
      const isTo = connection.toId === current.id;
      if (!isFrom && !isTo) continue;
      if (
        connection.blockedByFlag &&
        world.flags?.[connection.blockedByFlag] === true
      ) {
        continue;
      }
      const neighborId = isFrom ? connection.toId : connection.fromId;
      const neighbor = map.locations.find(
        (location) => location.id === neighborId,
      );
      if (
        neighbor?.requiredFlag &&
        world.flags?.[neighbor.requiredFlag] !== true
      ) {
        continue;
      }
      addLocation(neighbor);
    }
  }
  const discoveries: LoreEntry[] = [];
  for (const loreId of discoveredIds.slice(0, 100)) {
    if (discoveries.length >= 20 || refs.length === 0) break;
    const entry = db.getLoreEntry(refs, loreId);
    if (
      entry &&
      (entry.visibility === "public" || entry.visibility === "discovery")
    ) {
      discoveries.push(entry);
      if (entry.kind === "location" || entry.kind === "place") {
        addLocation({
          id: entry.id,
          name: entry.name,
          aliases: entry.aliases,
          npcIds: [],
          ...(entry.parentId === undefined ? {} : { parentId: entry.parentId }),
          summary: entry.summary,
        });
      }
    }
  }
  const locationName = current?.name || world.location;
  return {
    revision: session.revision,
    location:
      locationName.trim() === ""
        ? null
        : {
            ...(locationId === undefined ? {} : { id: locationId }),
            name: locationName,
            ...(current?.summary === undefined
              ? {}
              : { summary: current.summary }),
          },
    locations: [...locations.values()],
    people,
    facts,
    activities: localEntries
      .filter((entry) => entry.kind === "activity")
      .map((entry) => publicLoreEntry(entry)),
    discoveries: discoveries.map((entry) => publicLoreEntry(entry)),
  };
}

function validateRequestId(value: unknown): string {
  return requiredString(value, "requestId");
}

function parseAi(value: unknown): AiConfig {
  const input = objectBody(
    value,
    ["provider", "model", "systemPrompt"],
    ["provider", "model"],
  );
  if (
    input.provider !== "gemini" &&
    input.provider !== "openrouter" &&
    input.provider !== "custom"
  ) {
    throw new ValidationError(
      "Provider harus gemini, openrouter, atau custom.",
    );
  }
  let systemPrompt: string;
  try {
    systemPrompt = normalizeNarratorSystemPrompt(input.systemPrompt);
  } catch (error) {
    throw new ValidationError(
      error instanceof Error
        ? error.message
        : "System prompt narrator tidak valid.",
    );
  }
  return {
    provider: input.provider,
    model: requiredString(input.model, "model", 200),
    systemPrompt,
  };
}

function stripVersion<T extends { revision: number }>(
  value: T,
): Omit<T, "revision"> {
  const { revision: _revision, ...result } = value;
  return result;
}

function versioned<T extends { revision: number }>(record: T) {
  return { value: stripVersion(record), revision: record.revision };
}

function publicAiProfile(
  profile: StoredAiProfile,
  credentialConfigured: boolean,
): AiProfile {
  const base = {
    id: profile.id,
    revision: profile.revision,
    name: profile.name,
    model: profile.model,
    systemPrompt: profile.systemPrompt,
    credentialConfigured,
  };
  return profile.provider === "custom"
    ? { ...base, provider: "custom", baseURL: profile.baseURL }
    : { ...base, provider: profile.provider };
}

function backupFiles(directory: string) {
  mkdirSync(directory, { recursive: true });
  return readdirSync(directory)
    .filter((name) => /^fworld-[0-9a-f-]{36}\.sqlite$/i.test(name))
    .map((name) => {
      const path = join(directory, name);
      const stats = statSync(path);
      return {
        id: name.slice("fworld-".length, -".sqlite".length),
        createdAt: stats.mtime.toISOString(),
        size: stats.size,
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function restoreDatabase(
  ref: DatabaseRef,
  backupDirectory: string,
  id: string,
): Promise<void> {
  if (!ID_PATTERN.test(id)) throw new ValidationError("ID backup tidak valid.");
  if (ref.current.hasRunningRuns()) {
    throw new ConflictError(
      "Backup tidak dapat dipulihkan selama run berjalan.",
    );
  }
  const backupPath = join(backupDirectory, `fworld-${id}.sqlite`);
  if (!statSync(backupPath, { throwIfNoEntry: false })?.isFile()) {
    throw new NotFoundError("Backup tidak ditemukan.");
  }
  const stagedPath = `${ref.path}.restore-${randomUUID()}`;
  const oldPath = `${ref.path}.previous-${randomUUID()}`;
  const staged = await GameDatabase.restoreFrom(backupPath, stagedPath);
  staged.close();
  await Promise.allSettled([
    awaitPendingDirectorRuns(),
    awaitPendingMemoryJobs(),
  ]);
  ref.current.close();
  rmSync(`${ref.path}-wal`, { force: true });
  rmSync(`${ref.path}-shm`, { force: true });
  try {
    renameSync(ref.path, oldPath);
    renameSync(stagedPath, ref.path);
    ref.current = new GameDatabase(ref.path);
    rmSync(oldPath, { force: true });
  } catch (error) {
    rmSync(ref.path, { force: true });
    if (statSync(oldPath, { throwIfNoEntry: false })?.isFile())
      renameSync(oldPath, ref.path);
    ref.current = new GameDatabase(ref.path);
    throw error;
  } finally {
    rmSync(stagedPath, { force: true });
    rmSync(`${stagedPath}-wal`, { force: true });
    rmSync(`${stagedPath}-shm`, { force: true });
  }
}

async function legacyReadback(db: GameDatabase, receipt: MigrationReceipt) {
  const games: GameDefinition[] = [];
  const sessions: GameSession[] = [];
  const messages: Message[] = [];
  for (const id of receipt.ids.games) {
    const game = db.getGame(id);
    if (!game) throw new CorruptDatabaseError(`Read-back game hilang: ${id}.`);
    games.push(stripVersion(game));
  }
  for (const id of receipt.ids.sessions) {
    const session = db.getSession(id);
    if (!session)
      throw new CorruptDatabaseError(`Read-back session hilang: ${id}.`);
    sessions.push(stripVersion(session));
    messages.push(...db.getHistory(id));
  }
  messages.sort(
    (a, b) => a.sessionId.localeCompare(b.sessionId) || a.sequence - b.sequence,
  );
  return {
    format: "fworld-legacy-migration",
    version: 1,
    games,
    sessions,
    messages,
  };
}

export function createHttpServer(
  databaseRef: DatabaseRef,
  options: HttpOptions = {},
): Server {
  const lanAddresses = options.development ? developmentLanAddresses() : [];
  const hosts = new Set(
    options.allowedHosts ?? [
      ...(options.development
        ? ["127.0.0.1:5173", "127.0.0.1:3001"]
        : ["127.0.0.1:5173"]),
      ...lanAddresses.map((address) => `${address}:5173`),
    ],
  );
  const origins = new Set(
    options.allowedOrigins ?? [
      CANONICAL_ORIGIN,
      ...lanAddresses.map((address) => `http://${address}:5173`),
    ],
  );
  const backupDirectory = resolve(options.backupDirectory ?? "./backups");
  const envFilePath = resolve(options.envFilePath ?? ".env");
  const staticRoot = options.staticRoot
    ? resolve(options.staticRoot)
    : undefined;
  const contextCache = new GeminiContextCache({
    mode: resolveContextCacheMode(options.contextCacheMode),
  });
  const contextPolicy =
    options.contextPolicy ??
    contextPolicyFromEnv(process.env.FWORLD_CONTEXT_POLICY);

  return createHttpServerNative((request, response) => {
    void (async () => {
      let requestId: string | undefined;
      try {
        allowedRequest(request, hosts, origins);
        const host = request.headers.host!;
        let url: URL;
        try {
          url = new URL(request.url ?? "/", `http://${host}`);
        } catch {
          throw new HttpError("URL request tidak valid.", 400, "INVALID_URL");
        }
        let pathname: string;
        try {
          pathname = decodeURIComponent(url.pathname);
        } catch {
          throw new HttpError("Path request tidak valid.", 400, "INVALID_PATH");
        }
        if (pathname.includes("\0") || pathname.includes("\\")) {
          throw new HttpError("Path request tidak valid.", 400, "INVALID_PATH");
        }
        const method = request.method ?? "GET";
        const db = databaseRef.current;
        if (pathname.startsWith("/api/")) {
          const write =
            method === "POST" || method === "PUT" || method === "DELETE";
          let body: unknown;
          if (write) {
            const contentType = request.headers["content-type"]
              ?.split(";")[0]
              .trim()
              .toLowerCase();
            if (contentType !== "application/json") {
              throw new HttpError(
                "Mutasi API harus memakai application/json.",
                415,
                "JSON_REQUIRED",
              );
            }
            const large =
              pathname === "/api/saves" ||
              pathname === "/api/migrations/legacy";
            const limit =
              pathname === "/api/lorebooks/import"
                ? LOREBOOK_IMPORT_LIMIT
                : large
                  ? TRANSFER_LIMIT
                  : JSON_LIMIT;
            body = await readJson(request, limit);
            if (isObject(body) && typeof body.requestId === "string")
              requestId = body.requestId;
          } else if (method !== "GET" && method !== "HEAD") {
            throw new HttpError(
              "Method API tidak didukung.",
              405,
              "METHOD_NOT_ALLOWED",
            );
          }

          if (pathname === "/api/health" && method === "GET") {
            jsonResponse(response, 200, {
              status: "ok",
              schemaVersion: SCHEMA_VERSION,
              nodeVersion: process.versions.node,
            });
            return;
          }
          if (pathname === "/api/lorebooks" && method === "GET") {
            const query = strictQuery(url, ["limit", "offset"]);
            const limit = queryInteger(query, "limit", 1);
            const offset = queryInteger(query, "offset", 0);
            jsonResponse(
              response,
              200,
              db.listLorebooks({
                ...(limit === undefined ? {} : { limit }),
                ...(offset === undefined ? {} : { offset }),
              }),
            );
            return;
          }
          if (pathname === "/api/lorebooks/import" && method === "POST") {
            const input = objectBody(
              body,
              ["lorebook", "dryRun"],
              ["lorebook"],
            );
            if (
              input.dryRun !== undefined &&
              typeof input.dryRun !== "boolean"
            ) {
              throw new ValidationError("dryRun harus boolean.");
            }
            jsonResponse(
              response,
              200,
              db.importLorebook(input.lorebook, {
                ...(input.dryRun === undefined ? {} : { dryRun: input.dryRun }),
              }),
            );
            return;
          }
          if (pathname === "/api/lorebooks/preview" && method === "POST") {
            const input = objectBody(
              body,
              ["definition", "locationId", "query"],
              ["definition"],
            );
            const locationId =
              input.locationId === undefined
                ? undefined
                : requiredString(input.locationId, "locationId", 256);
            const query =
              input.query === undefined
                ? undefined
                : requiredQueryText(input.query, "query", 512);
            const preview = db.previewLore(input.definition, {
              ...(locationId === undefined ? {} : { locationId }),
              ...(query === undefined ? {} : { query }),
            });
            jsonResponse(response, 200, {
              ...preview,
              entries: preview.entries.map((entry) => publicLoreEntry(entry)),
            });
            return;
          }
          const lorebookRoute = pathname.match(
            /^\/api\/lorebooks\/([^/]+)\/versions\/([^/]+)\/(entries|links|export)$/,
          );
          if (lorebookRoute) {
            const ref: LorebookRef = {
              packId: requiredString(lorebookRoute[1], "packId", 256),
              version: requiredPathVersion(lorebookRoute[2]),
            };
            const resource = lorebookRoute[3];
            if (resource === "entries" && method === "GET") {
              const query = strictQuery(url, [
                "query",
                "kind",
                "parentId",
                "limit",
                "offset",
              ]);
              const kindValue = query.get("kind");
              if (kindValue !== undefined && !isLoreKind(kindValue))
                throw new ValidationError("Lore kind tidak dikenal.");
              const parentId = query.get("parentId");
              const search = queryText(query, "query", 512);
              const limit = queryInteger(query, "limit", 1);
              const offset = queryInteger(query, "offset", 0);
              const page = db.listLoreEntries(ref, {
                ...(search === undefined ? {} : { query: search }),
                ...(kindValue === undefined ? {} : { kind: kindValue }),
                ...(parentId === undefined
                  ? {}
                  : { parentId: requiredString(parentId, "parentId", 256) }),
                ...(limit === undefined ? {} : { limit }),
                ...(offset === undefined ? {} : { offset }),
              });
              jsonResponse(response, 200, {
                ...page,
                entries: page.entries.map((entry) =>
                  publicLoreEntry(entry, true),
                ),
              });
              return;
            }
            if (resource === "links" && method === "GET") {
              const query = strictQuery(url, ["entryId", "limit", "offset"]);
              const entryId = requiredString(
                query.get("entryId"),
                "entryId",
                256,
              );
              const limit = queryInteger(query, "limit", 1);
              const offset = queryInteger(query, "offset", 0);
              jsonResponse(
                response,
                200,
                db.listLoreLinks(ref, entryId, {
                  ...(limit === undefined ? {} : { limit }),
                  ...(offset === undefined ? {} : { offset }),
                }),
              );
              return;
            }
            if (resource === "export" && method === "GET") {
              strictQuery(url, []);
              jsonResponse(response, 200, db.exportLorebook(ref));
              return;
            }
          }
          if (pathname === "/api/games" && method === "GET") {
            jsonResponse(response, 200, db.listGames().map(versioned));
            return;
          }
          if (pathname === "/api/games" && method === "POST") {
            const input = objectBody(body, ["definition"], ["definition"]);
            jsonResponse(
              response,
              201,
              versioned(db.createGame(input.definition)),
            );
            return;
          }
          if (pathname === "/api/sessions/start" && method === "POST") {
            const input = objectBody(body, [
              "requestId",
              "definition",
              "expectedGameRevision",
              "ai",
              "profileId",
              "name",
            ]);
            const hasAi = input.ai !== undefined;
            const hasProfile = input.profileId !== undefined;
            if (hasAi === hasProfile) {
              throw new ValidationError(
                "Session start harus memakai tepat salah satu ai atau profileId.",
              );
            }
            if (hasAi) {
              const ai = parseAi(input.ai);
              if (ai.provider === "custom") {
                throw new HttpError(
                  "Pilih profil AI untuk provider custom.",
                  400,
                  "AI_PROFILE_REQUIRED",
                );
              }
            }
            const started = db.startSessionForDefinition({
              requestId: requiredString(input.requestId, "requestId"),
              definition: input.definition,
              ...(input.expectedGameRevision === undefined
                ? {}
                : {
                    expectedGameRevision: requiredRevision(
                      input.expectedGameRevision,
                    ),
                  }),
              ...(hasProfile
                ? {
                    profileId: requiredString(input.profileId, "profileId"),
                  }
                : { ai: input.ai }),
              ...(input.name === undefined ? {} : { name: input.name }),
            });
            jsonResponse(response, 201, {
              ...started,
              session: {
                value: publicSession(started.session.value),
                revision: started.session.revision,
              },
            });
            return;
          }
          if (pathname === "/api/saves" && method === "POST") {
            jsonResponse(response, 201, db.importSave(body));
            return;
          }
          if (pathname === "/api/templates" && method === "POST") {
            const input = objectBody(
              body,
              ["gameId", "expectedGameRevision"],
              ["gameId", "expectedGameRevision"],
            );
            jsonResponse(
              response,
              201,
              db.saveTemplate(
                requiredString(input.gameId, "gameId"),
                requiredRevision(input.expectedGameRevision),
              ),
            );
            return;
          }
          if (pathname === "/api/templates" && method === "GET") {
            strictQuery(url, []);
            jsonResponse(response, 200, db.listTemplates());
            return;
          }
          const templateMatch = pathname.match(/^\/api\/templates\/([^/]+)$/);
          if (templateMatch && method === "GET") {
            strictQuery(url, []);
            const template = db.getTemplate(
              requiredId(templateMatch[1], "templateId"),
            );
            if (!template) throw new NotFoundError("Template tidak ditemukan.");
            jsonResponse(response, 200, template);
            return;
          }
          if (pathname === "/api/ai/profiles" && method === "GET") {
            strictQuery(url, []);
            jsonResponse(
              response,
              200,
              db
                .listAiProfiles()
                .map((profile) =>
                  publicAiProfile(
                    profile,
                    Boolean(credentialKey(profile.credentialId)),
                  ),
                ),
            );
            return;
          }
          if (pathname === "/api/ai/profiles" && method === "POST") {
            const input = objectBody(
              body,
              ["name", "provider", "model", "systemPrompt", "baseURL"],
              ["name", "provider", "model", "systemPrompt"],
            );
            const created = db.createAiProfile(input);
            jsonResponse(response, 201, publicAiProfile(created, false));
            return;
          }
          const profileMatch = pathname.match(
            /^\/api\/ai\/profiles\/([^/]+)(?:\/(credential))?$/,
          );
          if (profileMatch) {
            const profileId = requiredId(profileMatch[1], "profileId");
            if (profileMatch[2] === "credential" && method === "PUT") {
              const input = objectBody(
                body,
                ["expectedRevision", "apiKey"],
                ["expectedRevision", "apiKey"],
              );
              const expectedRevision = requiredRevision(input.expectedRevision);
              if (
                typeof input.apiKey !== "string" ||
                input.apiKey.length > 512
              ) {
                throw new ValidationError("API key tidak valid.");
              }
              const apiKey = input.apiKey.trim();
              if (apiKey && !/^[A-Za-z0-9._~+/-]+=*$/.test(apiKey)) {
                throw new ValidationError("Format API key tidak valid.");
              }
              const profile = db.getAiProfile(profileId);
              if (!profile)
                throw new NotFoundError("Profil AI tidak ditemukan.");
              if (profile.revision !== expectedRevision) {
                throw new ConflictError(
                  `Profil AI revision conflict: expected ${expectedRevision}, found ${profile.revision}.`,
                );
              }
              saveProviderEnvironment(envFilePath, {
                [credentialEnvironmentName(profile.credentialId)]: apiKey,
              });
              jsonResponse(response, 200, {
                credentialConfigured: Boolean(apiKey),
              });
              return;
            }
            if (!profileMatch[2] && method === "PUT") {
              const input = objectBody(
                body,
                [
                  "expectedRevision",
                  "name",
                  "provider",
                  "model",
                  "systemPrompt",
                  "baseURL",
                ],
                [
                  "expectedRevision",
                  "name",
                  "provider",
                  "model",
                  "systemPrompt",
                ],
              );
              const { expectedRevision: _expectedRevision, ...profileInput } =
                input;
              const updated = db.updateAiProfile(
                profileId,
                profileInput,
                requiredRevision(input.expectedRevision),
              );
              jsonResponse(
                response,
                200,
                publicAiProfile(
                  updated,
                  Boolean(credentialKey(updated.credentialId)),
                ),
              );
              return;
            }
          }
          const credentialMatch = pathname.match(
            /^\/api\/ai\/credentials\/(gemini|openrouter)$/,
          );
          if (credentialMatch && method === "PUT") {
            const input = objectBody(body, ["apiKey"], ["apiKey"]);
            const apiKey = requiredString(input.apiKey, "apiKey", 512).trim();
            const provider = credentialMatch[1] as "gemini" | "openrouter";
            saveProviderKey(envFilePath, provider, apiKey);
            jsonResponse(response, 200, { configured: true });
            return;
          }
          if (pathname === "/api/migrations/legacy" && method === "POST") {
            jsonResponse(response, 200, db.transferLegacyStores(body));
            return;
          }
          if (pathname === "/api/migrations/legacy" && method === "GET") {
            jsonResponse(response, 200, db.getLatestMigrationReceipt() ?? null);
            return;
          }
          if (pathname === "/api/ai/settings" && method === "GET") {
            jsonResponse(response, 200, {
              providers: {
                gemini: { configured: Boolean(providerKey("gemini")) },
                openrouter: { configured: Boolean(providerKey("openrouter")) },
              },
            });
            return;
          }
          if (pathname === "/api/ai/reasoning" && method === "GET") {
            jsonResponse(response, 200, {
              enabled: process.env.FWORLD_AI_REASONING !== "off",
            });
            return;
          }
          if (pathname === "/api/ai/reasoning" && method === "PUT") {
            const input = objectBody(body, ["enabled"], ["enabled"]);
            if (typeof input.enabled !== "boolean") {
              throw new ValidationError("Field enabled harus boolean.");
            }
            // The setting is server-wide, so it is stored next to the provider
            // credentials and applied to process.env for the next run. An
            // externally exported FWORLD_AI_REASONING still wins on startup
            // because node --env-file does not override existing variables.
            saveProviderEnvironment(
              envFilePath,
              { FWORLD_AI_REASONING: input.enabled ? "on" : "off" },
              "Pengaturan reasoning",
            );
            jsonResponse(response, 200, {
              enabled: process.env.FWORLD_AI_REASONING !== "off",
            });
            return;
          }
          if (pathname === "/api/ai/test" && method === "POST") {
            const input = objectBody(
              body,
              ["profileId", "provider", "model", "sessionId"],
              [],
            );
            const hasProfile = input.profileId !== undefined;
            const hasDraft =
              input.provider !== undefined || input.model !== undefined;
            if (hasProfile === hasDraft) {
              throw new ValidationError(
                "Uji koneksi memakai tepat salah satu profileId atau provider dan model.",
              );
            }
            let session: StoredSession | undefined;
            if (input.sessionId !== undefined) {
              session = db.getSession(
                requiredString(input.sessionId, "sessionId"),
              );
              if (!session) throw new NotFoundError("Session tidak ditemukan.");
            }
            let ai: AiConfig;
            let key: string | undefined;
            let baseURL: string | undefined;
            if (hasProfile) {
              const profile = db.getAiProfile(
                requiredString(input.profileId, "profileId"),
              );
              if (!profile)
                throw new NotFoundError("Profil AI tidak ditemukan.");
              ai = {
                provider: profile.provider,
                model: profile.model,
                systemPrompt: profile.systemPrompt,
              };
              key = credentialKey(profile.credentialId);
              if (profile.provider === "custom") baseURL = profile.baseURL;
              else if (!key) {
                throw new HttpError(
                  "API key profil AI belum dikonfigurasi di server.",
                  503,
                  "PROVIDER_NOT_CONFIGURED",
                );
              }
            } else {
              ai = parseAi({
                provider: input.provider,
                model: input.model,
              });
              const binding = session
                ? db.getSessionAiBinding(session.id)
                : undefined;
              if (binding && binding.provider === ai.provider) {
                key = credentialKey(binding.credentialId);
                if (binding.provider === "custom") baseURL = binding.baseURL;
                else if (!key) {
                  throw new HttpError(
                    "API key profil AI belum dikonfigurasi di server.",
                    503,
                    "PROVIDER_NOT_CONFIGURED",
                  );
                }
              } else if (ai.provider === "custom") {
                throw new HttpError(
                  "Pilih profil AI untuk provider custom.",
                  400,
                  "AI_PROFILE_REQUIRED",
                );
              } else {
                key = providerKey(ai.provider);
                if (!key)
                  throw new HttpError(
                    "Credential provider belum dikonfigurasi di server.",
                    503,
                    "PROVIDER_NOT_CONFIGURED",
                  );
              }
            }
            const startedAt = performance.now();
            const record = db.startAiRequest({
              kind: "connection_test",
              attempt: 1,
              provider: ai.provider,
              model: ai.model,
              phase: "initial",
              outputMode: "legacy",
            });
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 20_000);
            try {
              const result = await generateText({
                model: providerModel(ai, key ?? "", baseURL),
                prompt: "Jawab dengan tepat satu kata: siap.",
                maxRetries: 0,
                maxOutputTokens: 8,
                abortSignal: controller.signal,
              });
              const usage = {
                inputTokens: result.usage.inputTokens ?? null,
                outputTokens: result.usage.outputTokens ?? null,
                totalTokens: result.usage.totalTokens ?? null,
              };
              db.finishAiRequest(record.id, {
                status: "succeeded",
                usage,
                latencyMs: Math.round(performance.now() - startedAt),
                runOutcome: "accepted",
              });
              jsonResponse(response, 200, {
                message: `Berhasil. Jawaban model: ${result.text}`,
                usage,
              });
            } catch {
              db.finishAiRequest(record.id, {
                status: "unknown",
                latencyMs: Math.round(performance.now() - startedAt),
                runOutcome: "failed",
              });
              throw new HttpError(
                "Koneksi provider gagal. Periksa model, credential, dan koneksi server.",
                502,
                "AI_PROVIDER_ERROR",
                true,
              );
            } finally {
              clearTimeout(timeout);
            }
            return;
          }
          if (pathname === "/api/ai/world-seed" && method === "POST") {
            let seedRequest: WorldSeedRequest;
            try {
              seedRequest = parseWorldSeedRequest(body);
            } catch (error) {
              throw new ValidationError(
                error instanceof Error
                  ? error.message
                  : "Request draft tidak valid.",
              );
            }
            let ai: AiConfig;
            let key: string | undefined;
            let baseURL: string | undefined;
            if (seedRequest.profileId !== undefined) {
              // Only an existing server-side profile can name a custom
              // endpoint or a stored credential; the browser never sends
              // either value.
              const profile = db.getAiProfile(seedRequest.profileId);
              if (!profile) {
                throw new NotFoundError("Profil AI tidak ditemukan.");
              }
              // The generator instruction is server-owned: a profile
              // contributes provider, model and credential/endpoint only.
              ai = { provider: profile.provider, model: profile.model };
              key = credentialKey(profile.credentialId);
              if (profile.provider === "custom") baseURL = profile.baseURL;
              else if (!key) {
                throw new HttpError(
                  "API key profil AI belum dikonfigurasi di server.",
                  503,
                  "PROVIDER_NOT_CONFIGURED",
                );
              }
            } else if (seedRequest.provider === "custom") {
              throw new HttpError(
                "Pilih profil AI untuk provider custom.",
                400,
                "AI_PROFILE_REQUIRED",
              );
            } else {
              ai = {
                provider: seedRequest.provider,
                model: seedRequest.model,
              };
              key = providerKey(seedRequest.provider);
              if (!key) {
                throw new HttpError(
                  "Credential provider belum dikonfigurasi di server.",
                  503,
                  "PROVIDER_NOT_CONFIGURED",
                );
              }
            }
            const record = db.startAiRequest({
              kind: "world_seed",
              attempt: 1,
              provider: ai.provider,
              model: ai.model,
              phase: "initial",
              outputMode: "structured",
            });
            const startedAt = performance.now();
            const controller = new AbortController();
            const timeout = setTimeout(
              () => controller.abort(),
              WORLD_SEED_TIMEOUT_MS,
            );
            let usage:
              | {
                  inputTokens: number | null;
                  outputTokens: number | null;
                  totalTokens: number | null;
                }
              | undefined;
            let result: Awaited<ReturnType<typeof generateWorldSeed>>;
            try {
              result = await generateWorldSeed({
                model: providerModel(ai, key ?? "", baseURL),
                request: seedRequest,
                abortSignal: controller.signal,
                onUsage: (value) => {
                  usage = value;
                },
              });
            } catch (error) {
              db.finishAiRequest(record.id, {
                status:
                  error instanceof WorldSeedShapeError ? "failed" : "unknown",
                ...(usage === undefined ? {} : { usage }),
                latencyMs: Math.round(performance.now() - startedAt),
                ...(error instanceof WorldSeedShapeError
                  ? { schemaErrorCategory: "response_schema_invalid" as const }
                  : {}),
                runOutcome: "failed",
              });
              if (error instanceof HttpError) throw error;
              if (error instanceof WorldSeedShapeError) {
                throw new HttpError(
                  "Model tidak menghasilkan draft yang valid. Coba lagi.",
                  502,
                  "AI_RESPONSE_INVALID",
                  true,
                );
              }
              throw new HttpError(
                "Pembuatan draft dari premis gagal. Periksa model, credential, dan koneksi server.",
                502,
                "AI_PROVIDER_ERROR",
                true,
              );
            } finally {
              clearTimeout(timeout);
            }
            db.finishAiRequest(record.id, {
              status: "succeeded",
              ...(usage === undefined ? {} : { usage }),
              latencyMs: Math.round(performance.now() - startedAt),
              runOutcome: "accepted",
            });
            jsonResponse(response, 200, result);
            return;
          }
          if (pathname === "/api/backups" && method === "GET") {
            jsonResponse(response, 200, backupFiles(backupDirectory));
            return;
          }
          if (pathname === "/api/backups" && method === "POST") {
            objectBody(body, []);
            mkdirSync(backupDirectory, { recursive: true });
            const id = randomUUID();
            const path = join(backupDirectory, `fworld-${id}.sqlite`);
            await db.backupTo(path);
            const stats = statSync(path);
            jsonResponse(response, 201, {
              id,
              createdAt: stats.mtime.toISOString(),
              size: stats.size,
            });
            return;
          }

          const gameMatch = pathname.match(
            /^\/api\/games\/([^/]+)(?:\/(sessions|template|duplicate))?$/,
          );
          if (gameMatch) {
            const id = requiredId(gameMatch[1], "gameId");
            const sub = gameMatch[2];
            if (sub === "sessions" && method === "GET") {
              if (!db.getGame(id))
                throw new NotFoundError("Game tidak ditemukan.");
              jsonResponse(
                response,
                200,
                db.listSessions(id).map((session) => ({
                  value: publicSession(session),
                  revision: session.revision,
                  ...db.sessionSummary(session.id),
                })),
              );
              return;
            }
            if (sub === "sessions" && method === "POST") {
              const input = objectBody(
                body,
                [
                  "requestId",
                  "expectedGameRevision",
                  "name",
                  "profileId",
                  "ai",
                ],
                ["requestId", "expectedGameRevision"],
              );
              const hasAi = input.ai !== undefined;
              const hasProfile = input.profileId !== undefined;
              if (hasAi === hasProfile) {
                throw new ValidationError(
                  "Session start harus memakai tepat salah satu ai atau profileId.",
                );
              }
              let ai: AiConfig | undefined;
              if (hasAi) {
                ai = parseAi(input.ai);
                if (ai.provider === "custom") {
                  throw new HttpError(
                    "Pilih profil AI untuk provider custom.",
                    400,
                    "AI_PROFILE_REQUIRED",
                  );
                }
              }
              const session = db.startSavedSession({
                requestId: requiredString(input.requestId, "requestId"),
                gameId: id,
                expectedGameRevision: requiredRevision(
                  input.expectedGameRevision,
                ),
                ...(input.name === undefined ? {} : { name: input.name }),
                ...(hasProfile
                  ? { profileId: requiredString(input.profileId, "profileId") }
                  : { ai }),
              });
              jsonResponse(response, 201, {
                value: publicSession(session),
                revision: session.revision,
              });
              return;
            }
            if (sub === "duplicate" && method === "POST") {
              const input = objectBody(
                body,
                ["expectedRevision"],
                ["expectedRevision"],
              );
              jsonResponse(
                response,
                201,
                versioned(
                  db.duplicateGame(
                    id,
                    requiredRevision(input.expectedRevision),
                  ),
                ),
              );
              return;
            }
            if (sub === "template" && method === "GET") {
              const game = db.getGame(id);
              if (!game) throw new NotFoundError("Game tidak ditemukan.");
              jsonResponse(response, 200, exportTemplate(game));
              return;
            }
            if (!sub && method === "GET") {
              const game = db.getGame(id);
              if (!game) throw new NotFoundError("Game tidak ditemukan.");
              jsonResponse(response, 200, versioned(game));
              return;
            }
            if (!sub && method === "PUT") {
              const input = objectBody(
                body,
                ["expectedRevision", "definition"],
                ["expectedRevision", "definition"],
              );
              jsonResponse(
                response,
                200,
                versioned(
                  db.updateGame(
                    id,
                    input.definition,
                    requiredRevision(input.expectedRevision),
                  ),
                ),
              );
              return;
            }
            if (!sub && method === "DELETE") {
              const input = objectBody(
                body,
                ["expectedRevision"],
                ["expectedRevision"],
              );
              db.deleteGame(id, requiredRevision(input.expectedRevision));
              response.writeHead(204);
              response.end();
              return;
            }
          }

          const migrationMatch = pathname.match(
            /^\/api\/migrations\/legacy\/([a-f0-9]{64})\/readback$/,
          );
          if (migrationMatch && method === "GET") {
            const fingerprint = migrationMatch[1];
            const receipt = db.getMigrationReceipt(fingerprint);
            if (!receipt)
              throw new NotFoundError("Receipt migrasi tidak ditemukan.");
            jsonResponse(response, 200, await legacyReadback(db, receipt));
            return;
          }

          const backupRestoreMatch = pathname.match(
            /^\/api\/backups\/([^/]+)\/restore$/,
          );
          if (backupRestoreMatch && method === "POST") {
            objectBody(body, []);
            await restoreDatabase(
              databaseRef,
              backupDirectory,
              backupRestoreMatch[1],
            );
            response.writeHead(204);
            response.end();
            return;
          }

          const sessionMatch = pathname.match(
            /^\/api\/sessions\/([^/]+)(?:\/(.+))?$/,
          );
          if (sessionMatch) {
            const id = requiredId(sessionMatch[1], "sessionId");
            const action = sessionMatch[2];
            if (!action && method === "GET") {
              const session = db.getSession(id);
              if (!session) throw new NotFoundError("Session tidak ditemukan.");
              jsonResponse(response, 200, {
                value: publicSession(session),
                revision: session.revision,
                ...db.sessionSummary(id),
              });
              return;
            }
            if (!action && method === "DELETE") {
              const input = objectBody(
                body,
                ["expectedRevision"],
                ["expectedRevision"],
              );
              db.deleteSession(id, requiredRevision(input.expectedRevision));
              response.writeHead(204);
              response.end();
              return;
            }
            if (action === "metadata" && method === "PUT") {
              const input = objectBody(body, ["name", "pinned"]);
              const patch: SessionMetadataPatch = {};
              if (Object.hasOwn(input, "name")) patch.name = input.name;
              if (Object.hasOwn(input, "pinned")) patch.pinned = input.pinned;
              const updated = db.updateSessionMetadata(id, patch);
              jsonResponse(response, 200, {
                value: publicSession(updated),
                revision: updated.revision,
              });
              return;
            }
            if (action === "world" && method === "GET") {
              strictQuery(url, []);
              const session = db.getSession(id);
              if (!session) throw new NotFoundError("Session tidak ditemukan.");
              jsonResponse(response, 200, playerWorld(db, session));
              return;
            }
            if (action === "quests" && method === "GET") {
              strictQuery(url, []);
              const session = db.getSession(id);
              if (!session) throw new NotFoundError("Session tidak ditemukan.");
              const quests = buildQuestJournal({
                session,
                questState: db.getQuestSessionState(id),
                activeCharacters: playerSceneCharacters(db, session),
              });
              jsonResponse(response, 200, {
                revision: session.revision,
                quests,
              });
              return;
            }
            if (action === "recap" && method === "GET") {
              strictQuery(url, []);
              const session = db.getSession(id);
              if (!session) throw new NotFoundError("Session tidak ditemukan.");
              const questState = db.getQuestSessionState(id);
              const journal = buildQuestJournal({
                session,
                questState,
                activeCharacters: playerSceneCharacters(db, session),
              });
              jsonResponse(response, 200, {
                revision: session.revision,
                ...buildStoryRecap({
                  questState,
                  journal,
                  playerMemory: db.wakeMemory(id, { audienceId: "player" }),
                }),
              });
              return;
            }
            if (action === "quests/commands" && method === "POST") {
              const input = objectBody(
                body,
                ["requestId", "expectedRevision", "command"],
                ["requestId", "expectedRevision", "command"],
              );
              let command;
              try {
                command = parseQuestCommand(input.command);
              } catch (error) {
                throw new ValidationError(
                  error instanceof Error
                    ? error.message
                    : "Quest command tidak valid.",
                );
              }
              let providerConfig:
                { apiKey?: string; baseURL?: string } | undefined;
              const questSession = db.getSession(id);
              if (questSession) {
                try {
                  providerConfig = resolveSessionProviderConfig(
                    db,
                    questSession,
                  );
                } catch {}
              }
              jsonResponse(
                response,
                202,
                publicRun(
                  startSessionRun(db, {
                    sessionId: id,
                    requestId: validateRequestId(input.requestId),
                    expectedRevision: requiredRevision(input.expectedRevision),
                    work: { kind: "quest_command", command },
                    ...(providerConfig?.apiKey === undefined
                      ? {}
                      : { providerKey: providerConfig.apiKey }),
                    ...(providerConfig?.baseURL === undefined
                      ? {}
                      : { providerBaseURL: providerConfig.baseURL }),
                    enableDirector:
                      process.env.FWORLD_NARRATIVE_DIRECTOR !== "off",
                  }),
                ),
              );
              return;
            }
            if (action === "messages" && method === "GET") {
              const limitRaw = url.searchParams.get("limit");
              const limit = limitRaw === null ? undefined : Number(limitRaw);
              const beforeRaw = url.searchParams.get("beforeSequence");
              const before = beforeRaw === null ? undefined : Number(beforeRaw);
              const page =
                before === undefined
                  ? db.listMessagesBefore(id, Number.MAX_SAFE_INTEGER, limit)
                  : db.listMessagesBefore(id, before, limit);
              jsonResponse(response, 200, {
                messages: publicMessages(page.messages),
                nextBeforeSequence: page.hasMore
                  ? page.nextBeforeSequence
                  : null,
              });
              return;
            }
            if (action === "ai-profile" && method === "GET") {
              const session = db.getSession(id);
              if (!session) throw new NotFoundError("Session tidak ditemukan.");
              const binding = db.getSessionAiBinding(id);
              jsonResponse(
                response,
                200,
                binding
                  ? {
                      profileId: binding.profileId,
                      ...(binding.baseURL === undefined
                        ? {}
                        : { baseURL: binding.baseURL }),
                      credentialConfigured: Boolean(
                        credentialKey(binding.credentialId),
                      ),
                    }
                  : null,
              );
              return;
            }
            if (action === "ai-profile" && method === "PUT") {
              const input = objectBody(
                body,
                ["expectedRevision", "profileId"],
                ["expectedRevision", "profileId"],
              );
              const updated = db.applySessionAiProfile(
                id,
                requiredString(input.profileId, "profileId"),
                requiredRevision(input.expectedRevision),
              );
              jsonResponse(response, 200, {
                value: publicSession(updated),
                revision: updated.revision,
              });
              return;
            }
            if (action === "ai" && method === "PUT") {
              const input = objectBody(
                body,
                ["expectedRevision", "ai"],
                ["expectedRevision", "ai"],
              );
              const ai = parseAi(input.ai);
              if (ai.provider === "custom") {
                const binding = db.getSessionAiBinding(id);
                if (!binding || binding.provider !== "custom") {
                  throw new HttpError(
                    "Pilih profil AI untuk provider custom.",
                    400,
                    "AI_PROFILE_REQUIRED",
                  );
                }
              }
              const updated = db.updateSession(
                id,
                { ai },
                requiredRevision(input.expectedRevision),
              );
              jsonResponse(response, 200, {
                value: publicSession(updated),
                revision: updated.revision,
              });
              return;
            }
            if (action === "save" && method === "GET") {
              jsonResponse(response, 200, db.exportSave(id));
              return;
            }
            if (action === "usage" && method === "GET") {
              const requestId = url.searchParams.get("requestId") ?? undefined;
              jsonResponse(response, 200, db.getUsageSummary(id, requestId));
              return;
            }
            if (action === "telemetry" && method === "GET") {
              // Developer-only: enabled by FWORLD_DEV_TELEMETRY=on. Returns
              // sizes, counts, omission keys and usage only, never prompt
              // text, fact text, lore ids or credentials.
              if (process.env.FWORLD_DEV_TELEMETRY !== "on") {
                throw new NotFoundError("Telemetry developer tidak aktif.");
              }
              strictQuery(url, []);
              if (!db.getSession(id)) {
                throw new NotFoundError("Session tidak ditemukan.");
              }
              const requests = db
                .listContextTelemetryRequestIds(id, 20)
                .flatMap((requestId) => {
                  const telemetry = db.getContextTelemetry(id, requestId);
                  if (!telemetry) return [];
                  const usage = db.getUsageSummary(id, requestId);
                  return [
                    {
                      requestId,
                      contextChars: telemetry.contextChars,
                      approximateTokens: telemetry.approximateTokens,
                      tokenEstimateMethod: telemetry.tokenEstimateMethod,
                      sections: Object.fromEntries(
                        Object.entries(telemetry.sections).map(
                          ([name, { chars, count, omitted }]) => [
                            name,
                            { chars, count, omitted },
                          ],
                        ),
                      ),
                      omissions: telemetry.omissions,
                      selectedLoreCount: telemetry.selectedLoreIds.length,
                      toolCalls: telemetry.toolCalls,
                      repairs: telemetry.repairs,
                      usage: {
                        requests: usage.requests,
                        repairs: usage.repairs,
                        failed: usage.statuses.failed,
                        inputTokens: usage.inputTokens,
                        outputTokens: usage.outputTokens,
                        cachedInputTokens: usage.cachedInputTokens,
                        reasoningTokens: usage.reasoningTokens,
                        totalTokens: usage.totalTokens,
                        unknownUsageRequests: usage.unknownUsageRequests,
                        latencyMs: usage.latencyMs,
                        byKind: usage.byKind,
                      },
                    },
                  ];
                });
              jsonResponse(response, 200, { requests });
              return;
            }
            if (action === "director" && method === "GET") {
              strictQuery(url, []);
              const session = db.getSession(id);
              if (!session) throw new NotFoundError("Session tidak ditemukan.");
              const rawState = db.getNarrativeDirectorState(id);
              const publicDirectorState = {
                ...rawState,
                arcs: rawState.arcs.map(({ npcAgendas: _agendas, ...arc }) => ({
                  ...arc,
                  candidateBeats: arc.candidateBeats.filter(
                    (beat) =>
                      beat.visibility === "public" ||
                      beat.knownBy.includes("player"),
                  ),
                })),
              };
              jsonResponse(response, 200, {
                state: publicDirectorState,
                runs: db.listNarrativeDirectorRuns(id, 20),
              });
              return;
            }
            if (action === "memory" && method === "GET") {
              strictQuery(url, []);
              const session = db.getSession(id);
              if (!session) throw new NotFoundError("Session tidak ditemukan.");
              jsonResponse(response, 200, {
                wake: db.wakeMemory(id, { audienceId: "player" }),
                compressionRuns: db.listMemoryCompressionRuns(id, 20),
                metrics: db.getMemoryCompressionSummary(id),
              });
              return;
            }
            const runMatch = action?.match(/^runs\/([^/]+)$/);
            if (runMatch && method === "GET") {
              const run = getSessionRun(
                db,
                id,
                requiredId(runMatch[1], "requestId"),
              );
              if (!run) throw new NotFoundError("Run tidak ditemukan.");
              jsonResponse(response, 200, publicRun(run));
              return;
            }
            if (action === "opening" && method === "POST") {
              const input = objectBody(
                body,
                ["requestId", "expectedRevision"],
                ["requestId", "expectedRevision"],
              );
              const session = db.getSession(id);
              if (!session) throw new NotFoundError("Session tidak ditemukan.");
              const providerConfig = resolveSessionProviderConfig(db, session);
              jsonResponse(
                response,
                202,
                publicRun(
                  startSessionRun(db, {
                    sessionId: id,
                    requestId: validateRequestId(input.requestId),
                    expectedRevision: requiredRevision(input.expectedRevision),
                    work: { kind: "opening" },
                    ...(providerConfig.apiKey === undefined
                      ? {}
                      : { providerKey: providerConfig.apiKey }),
                    ...(providerConfig.baseURL === undefined
                      ? {}
                      : { providerBaseURL: providerConfig.baseURL }),
                    contextCache,
                    contextPolicy,
                  }),
                ),
              );
              return;
            }
            if (action === "turns" && method === "POST") {
              const input = objectBody(
                body,
                ["requestId", "expectedRevision", "input"],
                ["requestId", "expectedRevision", "input"],
              );
              const text = requiredString(input.input, "input", 8000);
              const session = db.getSession(id);
              if (!session) throw new NotFoundError("Session tidak ditemukan.");
              const providerConfig = resolveSessionProviderConfig(db, session);
              jsonResponse(
                response,
                202,
                publicRun(
                  startSessionRun(db, {
                    sessionId: id,
                    requestId: validateRequestId(input.requestId),
                    expectedRevision: requiredRevision(input.expectedRevision),
                    work: { kind: "turn", input: text },
                    ...(providerConfig.apiKey === undefined
                      ? {}
                      : { providerKey: providerConfig.apiKey }),
                    ...(providerConfig.baseURL === undefined
                      ? {}
                      : { providerBaseURL: providerConfig.baseURL }),
                    contextCache,
                    contextPolicy,
                    enableDirector:
                      process.env.FWORLD_NARRATIVE_DIRECTOR !== "off",
                  }),
                ),
              );
              return;
            }
            if (action === "choices" && method === "POST") {
              const input = objectBody(
                body,
                ["requestId", "expectedRevision"],
                ["requestId", "expectedRevision"],
              );
              const session = db.getSession(id);
              if (!session) throw new NotFoundError("Session tidak ditemukan.");
              const providerConfig = resolveSessionProviderConfig(db, session);
              jsonResponse(
                response,
                202,
                publicRun(
                  startSessionRun(db, {
                    sessionId: id,
                    requestId: validateRequestId(input.requestId),
                    expectedRevision: requiredRevision(input.expectedRevision),
                    work: { kind: "choices" },
                    ...(providerConfig.apiKey === undefined
                      ? {}
                      : { providerKey: providerConfig.apiKey }),
                    ...(providerConfig.baseURL === undefined
                      ? {}
                      : { providerBaseURL: providerConfig.baseURL }),
                    contextCache,
                    contextPolicy,
                  }),
                ),
              );
              return;
            }
            const itemMatch = action?.match(/^items\/([^/]+)\/use$/);
            if (itemMatch && method === "POST") {
              const input = objectBody(
                body,
                ["requestId", "expectedRevision"],
                ["requestId", "expectedRevision"],
              );
              jsonResponse(
                response,
                202,
                publicRun(
                  startSessionRun(db, {
                    sessionId: id,
                    requestId: validateRequestId(input.requestId),
                    expectedRevision: requiredRevision(input.expectedRevision),
                    work: {
                      kind: "item_use",
                      itemId: requiredId(itemMatch[1], "itemId"),
                    },
                  }),
                ),
              );
              return;
            }
          }

          throw new HttpError(
            "Endpoint tidak ditemukan.",
            404,
            "ROUTE_NOT_FOUND",
          );
        }

        if (method !== "GET" && method !== "HEAD") {
          throw new HttpError(
            "Method tidak didukung.",
            405,
            "METHOD_NOT_ALLOWED",
          );
        }
        if (options.development || !staticRoot) {
          throw new HttpError("File tidak ditemukan.", 404, "NOT_FOUND");
        }
        const requested = pathname === "/" ? "/index.html" : pathname;
        const root = resolve(staticRoot);
        const candidate = resolve(root, `.${requested}`);
        const rel = relative(root, candidate);
        if (
          rel === ".." ||
          rel.startsWith(`..${sep}`) ||
          resolve(candidate) === root
        ) {
          throw new HttpError("Path file tidak valid.", 404, "NOT_FOUND");
        }
        let filePath = candidate;
        if (!statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
          if (request.headers.accept?.includes("text/html"))
            filePath = join(root, "index.html");
          else throw new HttpError("File tidak ditemukan.", 404, "NOT_FOUND");
        }
        const realRoot = realpathSync(root);
        const realFile = realpathSync(filePath);
        if (
          realFile !== realRoot &&
          !realFile.startsWith(`${realRoot}${sep}`)
        ) {
          throw new HttpError("Path file tidak valid.", 404, "NOT_FOUND");
        }
        const content = readFileSync(realFile);
        response.writeHead(200, {
          "cache-control": filePath.endsWith("index.html")
            ? "no-cache"
            : "public, max-age=3600",
          "content-length": content.byteLength,
          "content-type": MIME[extname(filePath)] ?? "application/octet-stream",
          "x-content-type-options": "nosniff",
        });
        response.end(method === "HEAD" ? undefined : content);
      } catch (error) {
        if (response.headersSent) {
          response.destroy();
          return;
        }
        const mapped = errorBody(error, requestId);
        jsonResponse(response, mapped.status, mapped.body);
      }
    })();
  });
}

export function startServer(options: StartServerOptions = {}): Promise<Server> {
  const development = options.development ?? false;
  const dataDirectory = resolve(
    options.dataDirectory ?? process.env.FWORLD_DATA_DIR ?? "./data",
  );
  const backupDirectory = resolve(
    options.backupDirectory ?? process.env.FWORLD_BACKUP_DIR ?? "./backups",
  );
  mkdirSync(dataDirectory, { recursive: true });
  mkdirSync(backupDirectory, { recursive: true });
  const databasePath = resolve(
    options.databasePath ?? join(dataDirectory, "fworld.sqlite"),
  );
  const ref: DatabaseRef = {
    current: new GameDatabase(databasePath),
    path: databasePath,
  };
  const port = options.port ?? (development ? 3001 : 5173);
  const server = createHttpServer(ref, {
    development,
    backupDirectory,
    staticRoot: development ? undefined : resolve("dist/client"),
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.on("close", () => {
    void Promise.allSettled([
      awaitPendingDirectorRuns(),
      awaitPendingMemoryJobs(),
    ]).finally(() => ref.current.close());
  });
  return new Promise((resolvePromise, reject) => {
    server.once("error", (error) => {
      ref.current.close();
      reject(error);
    });
    server.listen(port, "127.0.0.1", () => {
      server.removeAllListeners("error");
      resolvePromise(server);
    });
  });
}

const invokedPath = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : "";
if (invokedPath === import.meta.url) {
  await startServer();
}

export type { DatabaseRef, HttpOptions };

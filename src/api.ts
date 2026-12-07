import type {
  AiConfig,
  ExportBundle,
  Fact,
  GameDefinition,
  GameSession,
  GameTemplateBundle,
  ItemDefinition,
  ItemEffect,
  LoreEntry,
  LoreKind,
  LoreLink,
  LorebookPack,
  LorebookRef,
  LorePackHeader,
  Message,
  NpcDefinition,
  RelationshipPartyDefinition,
  SessionState,
  WorldLocation,
  WorldState,
} from "../shared/types";
import type { Choice } from "../shared/engine";
import type { QuestStageStatus, QuestStatus } from "../shared/quest-domain";
import type { AiProfile, AiProfileInput } from "../shared/ai-profile";
import { createUuid } from "../shared/uuid";
import {
  parseStorySeed,
  parseWorldSeedCandidate,
  type WorldSeedRequest,
  type WorldSeedResponse,
} from "../shared/story-seed";

export interface Versioned<T> {
  value: T;
  revision: number;
}

export type GameRecord = Versioned<GameDefinition>;
export type PlayerNpc = Omit<
  NpcDefinition,
  "privateKnowledge" | "initialRelationships" | "attributes"
>;
export type PlayerItemEffect = Exclude<
  ItemEffect,
  | { type: "ADD_FACT" }
  | { type: "REMOVE_FACT" }
  | { type: "DISCOVER_LORE" }
  | { type: "REVEAL_FACT" }
  | { type: "SET_FLAG" }
  | { type: "NPC_PRESENCE" }
>;
export type PlayerItem = Omit<ItemDefinition, "effects"> & {
  effects: PlayerItemEffect[];
};
export type PlayerRelationshipParty = Omit<
  RelationshipPartyDefinition,
  "secret"
>;
export type PlayerGameDefinition = Omit<
  Pick<
    GameDefinition,
    | "id"
    | "title"
    | "description"
    | "genre"
    | "tone"
    | "language"
    | "ageRating"
    | "relationshipParties"
    | "attributes"
    | "resources"
    | "relationships"
    | "player"
    | "startingInventory"
    | "lorebookRefs"
    | "updatedAt"
  >,
  "relationshipParties"
> & {
  relationshipParties?: PlayerRelationshipParty[];
  items: PlayerItem[];
  npcs: PlayerNpc[];
};
export type PlayerFact = Omit<Fact, "knownBy" | "revealableTo">;
export type PlayerWorldState = Omit<
  WorldState,
  "flags" | "discoveredLoreIds" | "npcPresence" | "activeCharacters"
>;
export type PlayerSessionState = Omit<
  SessionState,
  "facts" | "world" | "relationships"
> & {
  facts: PlayerFact[];
  world: PlayerWorldState;
};
export type PlayerSession = Omit<
  GameSession,
  "definitionSnapshot" | "state" | "worldMap"
> & {
  definitionSnapshot: PlayerGameDefinition;
  state: PlayerSessionState;
};
export type SessionRecord = Versioned<PlayerSession>;
export type SessionSummaryRecord = SessionRecord & {
  turnCount: number;
  excerpt: string | null;
};
export interface SessionMetadataPatch {
  name?: string | null;
  pinned?: boolean;
}
export interface SavedTemplateRecord {
  id: string;
  title: string;
  createdAt: string;
}
export type PlayerMessage = Omit<Message, "knownBy">;
export type PlayerLoreEntry = Pick<
  LoreEntry,
  | "id"
  | "kind"
  | "name"
  | "aliases"
  | "parentId"
  | "summary"
  | "body"
  | "tags"
  | "visibility"
  | "provenance"
>;
export type SessionLoreEntry = Omit<PlayerLoreEntry, "body">;

export interface SessionWorldPerson extends Pick<
  PlayerNpc,
  "id" | "name" | "role" | "description"
> {
  relationships: Array<{
    id: string;
    name: string;
    min: number;
    max: number;
    value: number;
  }>;
}

export interface SessionWorldView {
  revision: number;
  location: { id?: string; name: string; summary?: string } | null;
  locations: Array<Pick<WorldLocation, "id" | "name" | "parentId" | "summary">>;
  people: SessionWorldPerson[];
  facts: Array<Pick<PlayerFact, "id" | "text" | "createdAt" | "source">>;
  activities: SessionLoreEntry[];
  discoveries: SessionLoreEntry[];
}

export interface SessionQuestObjective {
  description: string;
  complete: boolean;
}

export interface SessionQuestStage {
  title: string;
  status: QuestStageStatus;
  /** True when the quest can be completed without this stage. */
  optional?: boolean;
  objectives: SessionQuestObjective[];
}

export interface SessionQuestEffect {
  kind: "attribute" | "resource" | "relationship" | "item";
  name: string;
  npcName?: string;
  operation: "add" | "subtract" | "set" | "remove";
  amount: number;
}

export interface SessionQuest {
  id: string;
  title: string;
  description?: string;
  status: QuestStatus;
  stages: SessionQuestStage[];
  exclusiveGroupId?: string;
  switchableFrom?: string;
  completionMode?: "all" | "any";
  rewards?: SessionQuestEffect[];
  failureConsequences?: SessionQuestEffect[];
  abandonConsequences?: SessionQuestEffect[];
}

export interface SessionRecap {
  revision: number;
  summaries: Array<{
    fromSequence: number;
    toSequence: number;
    summary: string;
  }>;
  decisions: Array<{
    sequence: number;
    kind: "accepted" | "completed" | "failed" | "abandoned";
    questId: string;
    questTitle: string;
  }>;
  unresolved: Array<{ questId: string; questTitle: string; objective: string }>;
}

export interface DevTelemetrySection {
  chars: number;
  count: number;
  omitted: number;
}

export interface DevTelemetryEntry {
  requestId: string;
  contextChars: number;
  approximateTokens: number;
  tokenEstimateMethod: string;
  sections: Record<string, DevTelemetrySection>;
  omissions: string[];
  selectedLoreCount: number;
  toolCalls: number;
  repairs: number;
  usage: {
    requests: number;
    repairs: number;
    failed: number;
    inputTokens: number | null;
    outputTokens: number | null;
    cachedInputTokens: number | null;
    reasoningTokens: number | null;
    totalTokens: number | null;
    unknownUsageRequests: number;
    latencyMs: number | null;
    byKind: Record<string, { requests: number; totalTokens: number | null }>;
  };
}

export interface SessionQuestList {
  revision: number;
  quests: SessionQuest[];
}

export type QuestCommand =
  | { type: "accept" | "abandon"; questId: string }
  | { type: "switch_side"; fromQuestId: string; toQuestId: string };

export interface LorebookList {
  packs: LorePackHeader[];
  total: number;
}

export interface LorebookImportResult {
  pack: LorePackHeader;
  entries: number;
  links: number;
  digest: string;
  dryRun: boolean;
  existing: boolean;
}

export interface LoreEntryPage {
  entries: PlayerLoreEntry[];
  total: number;
}

export interface LoreLinkPage {
  links: LoreLink[];
  total: number;
}

export interface LorePreview {
  entries: SessionLoreEntry[];
  locationId?: string;
  activeNpcIds: string[];
  omitted: string[];
}

export type RunStatus = "running" | "succeeded" | "failed" | "interrupted";

export interface RunResult {
  session?: SessionRecord;
  messages?: PlayerMessage[];
  choices?: Choice[];
  boundRevision?: number;
}

export interface RunRecord {
  requestId: string;
  status: RunStatus;
  result?: RunResult;
  error?: { code: string; message: string; retryable: boolean };
}

export interface ApiErrorBody {
  code: string;
  message: string;
  retryable: boolean;
  requestId?: string;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly retryable: boolean,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...init,
    headers: {
      ...(init.body === undefined
        ? {}
        : { "Content-Type": "application/json" }),
      ...init.headers,
    },
    credentials: "same-origin",
  });

  if (response.status === 204) return undefined as T;

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new ApiError(
      response.ok
        ? "Backend returned an invalid response."
        : "Backend request failed.",
      response.status,
      "INVALID_RESPONSE",
      response.status >= 500,
    );
  }

  const body: unknown = await response.json();
  if (!response.ok) {
    const error = body as Partial<ApiErrorBody>;
    throw new ApiError(
      typeof error.message === "string"
        ? error.message
        : "Backend request failed.",
      response.status,
      typeof error.code === "string" ? error.code : "REQUEST_FAILED",
      error.retryable === true,
      typeof error.requestId === "string" ? error.requestId : undefined,
    );
  }
  return body as T;
}

function json(method: string, value?: unknown): RequestInit {
  return {
    method,
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  };
}
function querySuffix(values: object): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) query.set(key, String(value));
  }
  const params = query.toString();
  return params ? `?${params}` : "";
}

export interface PageOptions {
  limit?: number;
  offset?: number;
}

export function getHealth(): Promise<{
  status: "ok";
  schemaVersion: number;
  nodeVersion: string;
}> {
  return api("/health");
}

export function listGames(): Promise<GameRecord[]> {
  return api("/games");
}

export function getGame(id: string): Promise<GameRecord> {
  return api(`/games/${encodeURIComponent(id)}`);
}

export function createGame(definition: GameDefinition): Promise<GameRecord> {
  return api("/games", json("POST", { definition }));
}

export function updateGame(
  id: string,
  expectedRevision: number,
  definition: GameDefinition,
): Promise<GameRecord> {
  return api(
    `/games/${encodeURIComponent(id)}`,
    json("PUT", { expectedRevision, definition }),
  );
}

function withStartLock<T>(
  gameId: string,
  action: () => Promise<T>,
): Promise<T> {
  if (
    typeof navigator === "undefined" ||
    typeof navigator.locks?.request !== "function" ||
    typeof globalThis.crypto?.subtle === "undefined"
  ) {
    return Promise.reject(
      new Error(
        "Web Locks atau Web Crypto tidak tersedia. Buka aplikasi melalui http://127.0.0.1:5173 untuk memulai sesi tanpa risiko duplikasi.",
      ),
    );
  }
  return navigator.locks.request(
    `fworld:start:${gameId}`,
    { ifAvailable: true },
    (lock) => {
      if (!lock)
        throw new Error("Operasi sesi dunia ini masih diproses di tab lain.");
      return action();
    },
  );
}

function clearStartStorage(gameId: string): void {
  let failed = false;
  for (const storage of [() => localStorage, () => sessionStorage]) {
    try {
      storage().removeItem(`fworld:start:${gameId}`);
    } catch {
      failed = true;
    }
  }
  if (failed) {
    try {
      window.alert(
        "Operasi berhasil, tetapi penyimpanan browser tidak dapat dibersihkan. Hapus data situs secara manual.",
      );
    } catch {
      console.warn(
        "Operasi berhasil, tetapi penyimpanan browser tidak dapat dibersihkan.",
      );
    }
  }
}

export function deleteGame(
  id: string,
  expectedRevision: number,
): Promise<void> {
  const remove = async () => {
    await api<void>(
      `/games/${encodeURIComponent(id)}`,
      json("DELETE", { expectedRevision }),
    );
    clearStartStorage(id);
  };
  return typeof navigator !== "undefined" &&
    typeof navigator.locks?.request === "function" &&
    typeof globalThis.crypto?.subtle !== "undefined"
    ? withStartLock(id, remove)
    : remove();
}
export function duplicateGame(
  id: string,
  expectedRevision: number,
): Promise<GameRecord> {
  return api(
    `/games/${encodeURIComponent(id)}/duplicate`,
    json("POST", { expectedRevision }),
  );
}

export function listSessions(gameId: string): Promise<SessionSummaryRecord[]> {
  return api(`/games/${encodeURIComponent(gameId)}/sessions`);
}

export function startSession(
  definition: GameDefinition,
  requestId: string,
  expectedGameRevision: number | undefined,
  source:
    { ai: AiConfig; profileId?: never } | { profileId: string; ai?: never },
): Promise<{ game: GameRecord; session: SessionRecord }> {
  return api(
    "/sessions/start",
    json("POST", { requestId, definition, expectedGameRevision, ...source }),
  );
}

export async function startSavedSession(
  gameId: string,
  expectedGameRevision: number,
  source:
    { ai: AiConfig; profileId?: never } | { profileId: string; ai?: never },
  name?: string,
): Promise<SessionRecord> {
  const key = `fworld:start:${gameId}`;
  const payload = {
    expectedGameRevision,
    ...(name === undefined ? {} : { name }),
    ...source,
  };
  const serialized = JSON.stringify(payload);
  return withStartLock(gameId, async () => {
    const fingerprint = Array.from(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(serialized),
        ),
      ),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const previous = localStorage.getItem(key);
    let intent: { requestId: string; fingerprint: string };
    if (previous !== null) {
      intent = JSON.parse(previous);
      if (intent.fingerprint !== fingerprint) {
        if (
          window.confirm(
            "Pilihan berbeda dari permintaan yang belum dipastikan. Abaikan permintaan lama? Memulai lagi dapat membuat sesi baru.",
          )
        ) {
          localStorage.removeItem(key);
        }
        throw new Error(
          "Kembalikan pilihan permintaan sebelumnya untuk mencoba lagi, atau abaikan permintaan lama secara sadar.",
        );
      }
    } else {
      intent = { requestId: createUuid(), fingerprint };
      localStorage.setItem(key, JSON.stringify(intent));
    }
    try {
      const result = await api<SessionRecord>(
        `/games/${encodeURIComponent(gameId)}/sessions`,
        json("POST", { requestId: intent.requestId, ...payload }),
      );
      if (!result?.value?.id)
        throw new Error("Respons sesi tidak valid; coba lagi.");
      clearStartStorage(gameId);
      return result;
    } catch (error: unknown) {
      if (
        error instanceof ApiError &&
        (error.code === "START_RECEIPT_UNAVAILABLE" ||
          error.code === "START_REQUEST_CONFLICT") &&
        window.confirm(
          "Permintaan lama tidak dapat dipulihkan. Abaikan permintaan ini? Memulai lagi dapat membuat sesi baru.",
        )
      ) {
        localStorage.removeItem(key);
      } else if (
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.code !== "INVALID_RESPONSE" &&
        error.code !== "START_RECEIPT_UNAVAILABLE" &&
        error.code !== "START_REQUEST_CONFLICT"
      )
        localStorage.removeItem(key);
      throw error;
    }
  });
}

export function getSession(id: string): Promise<SessionSummaryRecord> {
  return api(`/sessions/${encodeURIComponent(id)}`);
}

export function updateSessionMetadata(
  id: string,
  patch: SessionMetadataPatch,
): Promise<SessionRecord> {
  return api(
    `/sessions/${encodeURIComponent(id)}/metadata`,
    json("PUT", patch),
  );
}

export function deleteSession(
  id: string,
  expectedRevision: number,
): Promise<void> {
  return api(
    `/sessions/${encodeURIComponent(id)}`,
    json("DELETE", { expectedRevision }),
  );
}

export function getSessionWorld(sessionId: string): Promise<SessionWorldView> {
  return api(`/sessions/${encodeURIComponent(sessionId)}/world`);
}

export function listLorebooks(
  options: PageOptions = {},
): Promise<LorebookList> {
  return api(`/lorebooks${querySuffix(options)}`);
}

export function importLorebook(
  lorebook: unknown,
  dryRun?: boolean,
): Promise<LorebookImportResult> {
  return api(
    "/lorebooks/import",
    json("POST", { lorebook, ...(dryRun === undefined ? {} : { dryRun }) }),
  );
}

export function listLoreEntries(
  ref: LorebookRef,
  options: PageOptions & {
    query?: string;
    kind?: LoreKind;
    parentId?: string;
  } = {},
): Promise<LoreEntryPage> {
  return api(
    `/lorebooks/${encodeURIComponent(ref.packId)}/versions/${ref.version}/entries${querySuffix(options)}`,
  );
}

export function listLoreLinks(
  ref: LorebookRef,
  entryId: string,
  options: PageOptions = {},
): Promise<LoreLinkPage> {
  return api(
    `/lorebooks/${encodeURIComponent(ref.packId)}/versions/${ref.version}/links${querySuffix({ entryId, ...options })}`,
  );
}

export function exportLorebook(ref: LorebookRef): Promise<LorebookPack> {
  return api(
    `/lorebooks/${encodeURIComponent(ref.packId)}/versions/${ref.version}/export`,
  );
}

export function previewLore(
  definition: GameDefinition,
  options: { locationId?: string; query?: string } = {},
): Promise<LorePreview> {
  return api("/lorebooks/preview", json("POST", { definition, ...options }));
}

export function listMessages(
  sessionId: string,
  options: { beforeSequence?: number; limit?: number } = {},
): Promise<{ messages: PlayerMessage[]; nextBeforeSequence: number | null }> {
  const query = new URLSearchParams();
  if (options.beforeSequence !== undefined)
    query.set("beforeSequence", String(options.beforeSequence));
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  const params = query.toString();
  const suffix = params ? `?${params}` : "";
  return api(`/sessions/${encodeURIComponent(sessionId)}/messages${suffix}`);
}

export function updateSessionAi(
  sessionId: string,
  expectedRevision: number,
  ai: AiConfig,
): Promise<SessionRecord> {
  return api(
    `/sessions/${encodeURIComponent(sessionId)}/ai`,
    json("PUT", { expectedRevision, ai }),
  );
}

export function beginOpening(
  sessionId: string,
  requestId: string,
  expectedRevision: number,
): Promise<RunRecord> {
  return api(
    `/sessions/${encodeURIComponent(sessionId)}/opening`,
    json("POST", { requestId, expectedRevision }),
  );
}

export function submitTurn(
  sessionId: string,
  requestId: string,
  expectedRevision: number,
  input: string,
): Promise<RunRecord> {
  return api(
    `/sessions/${encodeURIComponent(sessionId)}/turns`,
    json("POST", { requestId, expectedRevision, input }),
  );
}

export function requestChoices(
  sessionId: string,
  requestId: string,
  expectedRevision: number,
): Promise<RunRecord> {
  return api(
    `/sessions/${encodeURIComponent(sessionId)}/choices`,
    json("POST", { requestId, expectedRevision }),
  );
}

export function useItem(
  sessionId: string,
  itemId: string,
  requestId: string,
  expectedRevision: number,
): Promise<RunRecord> {
  return api(
    `/sessions/${encodeURIComponent(sessionId)}/items/${encodeURIComponent(itemId)}/use`,
    json("POST", { requestId, expectedRevision }),
  );
}

export function getSessionQuests(sessionId: string): Promise<SessionQuestList> {
  return api(`/sessions/${encodeURIComponent(sessionId)}/quests`);
}

export function getSessionRecap(sessionId: string): Promise<SessionRecap> {
  return api(`/sessions/${encodeURIComponent(sessionId)}/recap`);
}

/**
 * Developer-only context telemetry. Resolves to null when the server has not
 * enabled it (FWORLD_DEV_TELEMETRY=on), so the UI can hide the view.
 */
export async function getSessionDevTelemetry(
  sessionId: string,
): Promise<DevTelemetryEntry[] | null> {
  try {
    const body = await api<{ requests: DevTelemetryEntry[] }>(
      `/sessions/${encodeURIComponent(sessionId)}/telemetry`,
    );
    return body.requests;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export function commandSessionQuest(
  sessionId: string,
  requestId: string,
  expectedRevision: number,
  command: QuestCommand,
): Promise<RunRecord> {
  return api(
    `/sessions/${encodeURIComponent(sessionId)}/quests/commands`,
    json("POST", { requestId, expectedRevision, command }),
  );
}

export function getRun(
  sessionId: string,
  requestId: string,
): Promise<RunRecord> {
  return api(
    `/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(requestId)}`,
  );
}

export function getUsage(sessionId: string): Promise<unknown> {
  return api(`/sessions/${encodeURIComponent(sessionId)}/usage`);
}

export function exportSave(sessionId: string): Promise<ExportBundle> {
  return api(`/sessions/${encodeURIComponent(sessionId)}/save`);
}

export function importSave(
  bundle: unknown,
): Promise<{ gameId: string; sessionId: string }> {
  return api("/saves", json("POST", bundle));
}

export function exportGameTemplate(
  gameId: string,
): Promise<GameTemplateBundle> {
  return api(`/games/${encodeURIComponent(gameId)}/template`);
}
export function saveGameTemplate(
  gameId: string,
  expectedGameRevision: number,
): Promise<SavedTemplateRecord> {
  return api("/templates", json("POST", { gameId, expectedGameRevision }));
}

export function listSavedTemplates(): Promise<SavedTemplateRecord[]> {
  return api("/templates");
}

export function getSavedTemplate(id: string): Promise<GameTemplateBundle> {
  return api(`/templates/${encodeURIComponent(id)}`);
}

export interface AiSettings {
  providers: Record<"gemini" | "openrouter", { configured: boolean }>;
}

export function getAiSettings(): Promise<AiSettings> {
  return api("/ai/settings");
}

export interface AiReasoningState {
  enabled: boolean;
}

export function getAiReasoning(): Promise<AiReasoningState> {
  return api("/ai/reasoning");
}

export function saveAiReasoning(enabled: boolean): Promise<AiReasoningState> {
  return api("/ai/reasoning", json("PUT", { enabled }));
}

export function saveAiCredential(
  provider: "gemini" | "openrouter",
  apiKey: string,
): Promise<{ configured: boolean }> {
  return api(`/ai/credentials/${provider}`, json("PUT", { apiKey }));
}

export function listAiProfiles(): Promise<AiProfile[]> {
  return api("/ai/profiles");
}

export function createAiProfile(input: AiProfileInput): Promise<AiProfile> {
  return api("/ai/profiles", json("POST", input));
}

export function updateAiProfile(
  id: string,
  expectedRevision: number,
  input: AiProfileInput,
): Promise<AiProfile> {
  return api(
    `/ai/profiles/${encodeURIComponent(id)}`,
    json("PUT", { expectedRevision, ...input }),
  );
}

export function saveAiProfileCredential(
  id: string,
  expectedRevision: number,
  apiKey: string,
): Promise<{ credentialConfigured: boolean }> {
  return api(
    `/ai/profiles/${encodeURIComponent(id)}/credential`,
    json("PUT", { expectedRevision, apiKey }),
  );
}

export interface SessionAiProfileInfo {
  profileId: string;
  baseURL?: string;
  credentialConfigured: boolean;
}

export function getSessionAiProfile(
  sessionId: string,
): Promise<SessionAiProfileInfo | null> {
  return api(`/sessions/${encodeURIComponent(sessionId)}/ai-profile`);
}

export function applySessionAiProfile(
  sessionId: string,
  expectedRevision: number,
  profileId: string,
): Promise<SessionRecord> {
  return api(
    `/sessions/${encodeURIComponent(sessionId)}/ai-profile`,
    json("PUT", { expectedRevision, profileId }),
  );
}

export function generateWorldSeed(
  input: WorldSeedRequest,
): Promise<WorldSeedResponse> {
  return api("/ai/world-seed", json("POST", input)).then((body) => {
    const value = body as Partial<WorldSeedResponse> | null;
    return {
      candidate: parseWorldSeedCandidate(value?.candidate),
      seed: parseStorySeed(value?.seed),
    };
  });
}

export function testAiConnection(
  input:
    | { profileId: string; sessionId?: string }
    | { provider: AiConfig["provider"]; model: string; sessionId?: string },
): Promise<{ message: string; usage: unknown }> {
  return api("/ai/test", json("POST", input));
}

export interface LegacyMigration {
  format: "fworld-legacy-migration";
  version: 1;
  games: GameDefinition[];
  sessions: GameSession[];
  messages: Message[];
}

export interface MigrationReceipt {
  fingerprint: string;
  counts: { games: number; sessions: number; messages: number };
  ids: { games: string[]; sessions: string[]; messages: string[] };
}

export function migrateLegacy(
  payload: LegacyMigration,
): Promise<MigrationReceipt> {
  return api("/migrations/legacy", json("POST", payload));
}

export function readLegacyMigration(
  fingerprint: string,
): Promise<LegacyMigration> {
  return api(`/migrations/legacy/${encodeURIComponent(fingerprint)}/readback`);
}

export function getLegacyMigrationStatus(): Promise<MigrationReceipt | null> {
  return api("/migrations/legacy");
}

export interface BackupRecord {
  id: string;
  createdAt: string;
  size: number;
}

export function createBackup(): Promise<BackupRecord> {
  return api("/backups", json("POST", {}));
}

export function listBackups(): Promise<BackupRecord[]> {
  return api("/backups");
}

export function restoreBackup(id: string): Promise<void> {
  return api(`/backups/${encodeURIComponent(id)}/restore`, json("POST"));
}

import { createHash, randomUUID } from "node:crypto";
import type { generateText } from "ai";
import { useItem as applyItem } from "../shared/engine.js";
import {
  evaluateDirectorTrigger,
  type DirectorTriggerReason,
} from "../shared/narrative-director.js";
import type { QuestIntent } from "../shared/narrator-response.js";
import { resolveQuestGrounds } from "../shared/quest-grounds.js";
import {
  QuestDomainError,
  questCriticalFactIds,
  questCriticalFlagIds,
  type QuestCommand,
  type QuestReduction,
} from "../shared/quest-domain.js";
import type {
  GameDefinition,
  Message,
  SessionState,
  TurnEffect,
  WorldMap,
} from "../shared/types.js";
import { runNarrator } from "./agent.js";
import {
  NarratorContextError,
  narratorParticipants,
  type ContextPolicy,
  type QuestOption,
} from "./agent/context.js";
import { ContextCacheError } from "./agent/gemini-cache.js";
import type { GeminiContextCache } from "./agent/gemini-cache.js";
import { loadNarratorKnowledge } from "./agent/knowledge.js";
import {
  NarratorContentFilteredError,
  NarratorResponseError,
  NarratorTimeoutError,
  NarratorTokenBudgetError,
} from "./agent/runtime.js";
import {
  enqueueNarrativeDirectorTask,
  runNarrativeDirector,
} from "./narrative-director.js";
import { playerSceneCharacters, questOptionsFor } from "./quest-journal.js";
import { applyQuestEvent, applyWorldAction } from "./quest-turn.js";
import {
  assertProposalAllowed,
  assertProposalCommandAllowed,
  compileQuestProposal,
  MAX_QUEUED_PROPOSALS,
  queuedProposalCount,
} from "./quest-proposals.js";
import type { GameDatabase, RunKind, RunRecord, StoredSession } from "./db.js";

type NarratorKind = "turn" | "opening" | "choices";
type Work =
  | { kind: "turn"; input: string }
  | { kind: "opening" }
  | { kind: "choices" }
  | { kind: "item_use"; itemId: string }
  | { kind: "quest_command"; command: QuestCommand };

const activeRuns = new Map<string, Promise<void>>();

function flagSignalId(id: string, value: boolean): string {
  const plain = `flag:${id}:${value}`;
  if (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(plain)) return plain;
  const digest = createHash("sha256").update(id).digest("hex");
  return `flag-sha256:${digest}:${value}`;
}

/**
 * A quest command from the narrator's questIntent, or undefined when the intent
 * names a quest that was not offered this turn or quotes words the player did
 * not write.
 */
function narrativeQuestCommand(
  intent: QuestIntent | undefined,
  options: readonly QuestOption[],
  playerAction: string,
): QuestCommand | undefined {
  if (!intent) return undefined;
  // Only a quest that was offered this turn; the reducer checks its status.
  const option = options.find(({ id }) => id === intent.questId);
  if (!option) return undefined;
  const grounds = resolveQuestGrounds([intent.quote], {
    playerAction,
    narrative: "",
  });
  if (!grounds.ok) return undefined;
  return { type: intent.type, questId: option.id, utterance: intent.quote };
}

function appendFlagSignals(
  actionChanges: Array<{ id: string; value: boolean }>,
  events: Array<
    QuestReduction & {
      state: SessionState;
      applied: string[];
      flagChanges: Array<{ id: string; value: boolean }>;
    }
  >,
  input: {
    sessionId: string;
    game: GameDefinition;
    worldMap?: WorldMap;
    knownFactIds?: readonly string[];
  },
  budget: { count: number },
  start = 0,
): void {
  if (events.length === 0) return;
  const allowed = new Set(Object.keys(input.worldMap?.flags ?? {}));
  const signals = (changes: Array<{ id: string; value: boolean }>) =>
    changes
      .filter(({ id }) => allowed.has(id))
      .map(({ id, value }) => flagSignalId(id, value));
  const pending = [
    ...signals(actionChanges),
    ...events.slice(start).flatMap((entry) => signals(entry.flagChanges)),
  ];
  let reevaluate = events[events.length - 1].applied.length > 0;
  // ponytail: cap one run at 256 generated events; use a persistent queue if larger chains are needed.
  for (let index = 0; reevaluate || index < pending.length;) {
    if (budget.count >= 256) throw new Error("Quest cascade limit exceeded.");
    budget.count += 1;
    const prior = events[events.length - 1];
    const event = reevaluate
      ? { type: "state_committed" as const }
      : { type: "signal_committed" as const, signalId: pending[index++] };
    const next = applyQuestEvent({
      ...input,
      state: prior.state,
      snapshot: prior.session,
      advancesTurn: false,
      event,
    });
    events.push(next);
    pending.push(...signals(next.flagChanges));
    reevaluate = next.applied.length > 0;
  }
}

function actionFlagChanges(
  state: SessionState,
  effects: readonly TurnEffect[],
): Array<{ id: string; value: boolean }> {
  const flags = { ...state.world.flags };
  const changes: Array<{ id: string; value: boolean }> = [];
  for (const effect of effects) {
    if (effect.type !== "SET_FLAG") continue;
    if (
      typeof flags[effect.target] === "boolean" &&
      flags[effect.target] !== effect.value
    ) {
      changes.push({ id: effect.target, value: effect.value });
    }
    flags[effect.target] = effect.value;
  }
  return changes;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function hashInput(
  kind: RunKind,
  expectedRevision: number,
  work: Work,
): string {
  return createHash("sha256")
    .update(canonical({ kind, expectedRevision, work }))
    .digest("hex");
}

interface StoredRunFailure {
  code: string;
  message: string;
  detail?: string;
  textSample?: string;
  textSampleTruncated?: boolean;
  responseBody?: string;
  errorName?: string;
  causeCode?: string;
  statusCode?: number;
}

// Provider errors are the only way to diagnose parse failures, so their text
// is stored, but API keys must never end up in the database or a backup.
const CREDENTIAL_PATTERN =
  /(?:sk-(?:or-v1-|proj-)?[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g;

function scrubbed(value: string, limit: number, providerKey?: string): string {
  const withoutKey = providerKey
    ? value.split(providerKey).join("[redacted]")
    : value;
  return withoutKey.replace(CREDENTIAL_PATTERN, "[redacted]").slice(0, limit);
}

function errorForStorage(
  error: unknown,
  providerKey?: string,
): StoredRunFailure {
  if (error instanceof NarratorResponseError) {
    const redactedText = scrubbed(
      error.textSample,
      Number.MAX_SAFE_INTEGER,
      providerKey,
    );
    return {
      code: "AI_RESPONSE_INVALID",
      message: scrubbed(error.message, 1_000, providerKey),
      ...(error.detail
        ? { detail: scrubbed(error.detail, 1_000, providerKey) }
        : {}),
      ...(redactedText
        ? {
            textSample: redactedText.slice(0, 65_536),
            ...(redactedText.length > 65_536
              ? { textSampleTruncated: true }
              : {}),
          }
        : {}),
    };
  }
  if (error instanceof NarratorContentFilteredError) {
    return {
      code: "AI_CONTENT_BLOCKED",
      message: scrubbed(error.message, 1_000, providerKey),
    };
  }
  if (error instanceof NarratorTimeoutError) {
    return {
      code: "AI_TIMEOUT",
      message: error.message,
    };
  }
  if (error instanceof NarratorTokenBudgetError) {
    return {
      code: "AI_TOKEN_BUDGET_EXCEEDED",
      message: error.message,
    };
  }
  if (error instanceof NarratorContextError) {
    return {
      code: "CONTEXT_TOO_LARGE",
      message: scrubbed(error.message, 1_000, providerKey),
    };
  }
  if (error instanceof ContextCacheError) {
    return {
      code: "CONTEXT_CACHE_UNAVAILABLE",
      message: scrubbed(error.message, 1_000, providerKey),
    };
  }
  if (
    error instanceof Error &&
    (error.name === "EngineError" ||
      error.name === "WorldError" ||
      error.name === "QuestDomainError")
  ) {
    return {
      code: "INVALID_PROPOSAL",
      message: scrubbed(error.message, 500, providerKey),
    };
  }
  if (
    error instanceof Error &&
    /key belum dikonfigurasi/i.test(error.message)
  ) {
    return {
      code: "PROVIDER_NOT_CONFIGURED",
      message: scrubbed(error.message, 1_000, providerKey),
    };
  }
  if (error instanceof Error && /profil ai/i.test(error.message)) {
    return {
      code: "AI_PROFILE_REQUIRED",
      message: scrubbed(error.message, 1_000, providerKey),
    };
  }
  const message =
    error instanceof Error ? scrubbed(error.message, 300, providerKey) : "";
  const body =
    error instanceof Error &&
    "responseBody" in error &&
    typeof error.responseBody === "string"
      ? scrubbed(error.responseBody, 4_000, providerKey)
      : undefined;
  const details = {
    ...(message ? { detail: message } : {}),
    ...(body ? { responseBody: body } : {}),
    ...safeFailureDetails(error),
  };
  if (details.errorName === "AI_APICallError" && details.statusCode === 503) {
    return {
      code: "AI_PROVIDER_UNAVAILABLE",
      message:
        "Provider AI sedang kelebihan beban atau tidak tersedia sementara (HTTP 503). Tunggu sebentar lalu coba lagi; jika tetap gagal, ganti model atau profil AI.",
      ...details,
    };
  }
  if (
    /PROHIBITED_CONTENT|blocked (?:the )?request|content policy/i.test(
      `${message} ${body}`,
    )
  ) {
    return {
      code: "AI_CONTENT_BLOCKED",
      message:
        "Provider menolak permintaan karena kebijakan konten. Ganti model atau profil AI, atau kurangi detail adegan, lalu coba lagi.",
      ...details,
    };
  }
  return {
    code: "RUN_FAILED",
    message:
      "Run gagal. Periksa koneksi, konfigurasi provider, dan log server.",
    ...details,
  };
}

function safeFailureDetails(error: unknown): {
  errorName: string;
  causeCode?: string;
  statusCode?: number;
} {
  const details: {
    errorName: string;
    causeCode?: string;
    statusCode?: number;
  } = {
    errorName:
      error instanceof Error && /^[A-Za-z0-9_.-]{1,80}$/.test(error.name)
        ? error.name
        : error instanceof Error
          ? "Error"
          : typeof error,
  };
  if (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Za-z0-9_.-]{1,64}$/.test(error.code)
  ) {
    details.causeCode = error.code;
  }
  if (
    error instanceof Error &&
    "statusCode" in error &&
    typeof error.statusCode === "number" &&
    Number.isInteger(error.statusCode) &&
    error.statusCode >= 100 &&
    error.statusCode <= 599
  ) {
    details.statusCode = error.statusCode;
  }
  return details;
}

function publishRun(run: RunRecord): RunRecord {
  return run;
}

function withoutRevision<T extends { revision: number }>(
  record: T,
): Omit<T, "revision"> {
  const { revision: _revision, ...value } = record;
  return value;
}

export function startSessionRun(
  db: GameDatabase,
  input: {
    sessionId: string;
    requestId: string;
    expectedRevision: number;
    work: Work;
    providerKey?: string;
    providerBaseURL?: string;
    contextCache?: GeminiContextCache;
    contextPolicy?: ContextPolicy;
    narratorGenerateText?: typeof generateText;
    directorGenerateText?: typeof generateText;
    enableDirector?: boolean;
    skipDirector?: boolean;
  },
): RunRecord {
  const kind: RunKind =
    input.work.kind === "quest_command" ? "turn" : input.work.kind;
  const existing = db.getRun(input.sessionId, input.requestId);
  if (existing) {
    const started = db.startRun({
      sessionId: input.sessionId,
      requestId: input.requestId,
      inputHash: hashInput(kind, input.expectedRevision, input.work),
      expectedRevision: input.expectedRevision,
      kind,
    });
    if (started.status === "running") {
      const key = `${input.sessionId}:${input.requestId}`;
      const task = activeRuns.get(key);
      if (task) void task;
    }
    return publishRun(started);
  }

  const started = db.startRun({
    sessionId: input.sessionId,
    requestId: input.requestId,
    inputHash: hashInput(kind, input.expectedRevision, input.work),
    expectedRevision: input.expectedRevision,
    kind,
  });
  const key = `${input.sessionId}:${input.requestId}`;
  const task = runStarted(db, input, started);
  activeRuns.set(key, task);
  void task.finally(() => {
    if (activeRuns.get(key) === task) activeRuns.delete(key);
  });
  return publishRun(started);
}

async function runStarted(
  db: GameDatabase,
  input: {
    sessionId: string;
    requestId: string;
    expectedRevision: number;
    work: Work;
    providerKey?: string;
    providerBaseURL?: string;
    contextCache?: GeminiContextCache;
    contextPolicy?: ContextPolicy;
    narratorGenerateText?: typeof generateText;
    directorGenerateText?: typeof generateText;
    enableDirector?: boolean;
    skipDirector?: boolean;
  },
  started: RunRecord,
): Promise<void> {
  if (started.status !== "running") return;
  let failureSession: StoredSession | undefined;
  try {
    const session = db.getSession(input.sessionId);
    if (!session) throw new Error("Session tidak ditemukan.");
    failureSession = session;
    let nextState: SessionState = session.state;
    if (session.revision !== input.expectedRevision) {
      throw new Error("Revision session berubah sebelum run dimulai.");
    }
    if (input.work.kind === "opening" && session.nextSequence !== 0) {
      throw new Error("Scene awal sudah dibuat.");
    }

    if (input.work.kind === "item_use") {
      await commitItem(db, session, input.requestId, input.work.itemId);
      return;
    }
    if (input.work.kind === "quest_command") {
      commitQuestCommand(db, session, input.requestId, input.work.command, {
        providerKey: input.providerKey,
        providerBaseURL: input.providerBaseURL,
        directorGenerateText: input.directorGenerateText,
        enableDirector: input.enableDirector,
        skipDirector: input.skipDirector,
      });
      return;
    }

    const kind: NarratorKind = input.work.kind;
    const playerAction = input.work.kind === "turn" ? input.work.input : "";
    const knowledge = loadNarratorKnowledge({
      db,
      session,
      kind,
      playerAction,
    });
    const worldMap = knowledge.worldMap;
    const movement = knowledge.movement;
    const attempts = new Map<number, string>();
    const attemptIds = new Map<number, string>();
    const proposalState =
      kind === "turn" ? db.getQuestSessionState(session.id) : undefined;
    const questOptions = proposalState
      ? questOptionsFor({
          session,
          questState: proposalState,
          activeCharacters: playerSceneCharacters(session, worldMap),
        })
      : [];
    const outcome = await runNarrator(
      {
        session,
        history: knowledge.history,
        kind,
        playerAction,
        providerKey: input.providerKey ?? "",
        ...(input.providerBaseURL === undefined
          ? {}
          : { providerBaseURL: input.providerBaseURL }),
        ...(worldMap ? { worldMap } : {}),
        ...(movement ? { movement } : {}),
        lore: knowledge.lore,
        storySummaries: knowledge.storySummaries,
        episodicMemory: knowledge.episodicMemory,
        ...(knowledge.directorGuidance
          ? { directorGuidance: knowledge.directorGuidance }
          : {}),
        ...(proposalState
          ? {
              requiredFlagIds: questCriticalFlagIds(proposalState),
              requiredFactIds: questCriticalFactIds(proposalState),
              questOptions,
            }
          : {}),
        ...(input.contextPolicy ? { contextPolicy: input.contextPolicy } : {}),
        ...(proposalState &&
        queuedProposalCount(proposalState) < MAX_QUEUED_PROPOSALS
          ? {
              questProposals: {
                existingTitles: proposalState.definitions.map(
                  ({ title }) => title,
                ),
              },
            }
          : {}),
        effectContext: {
          ...(worldMap ? { worldMap } : {}),
          loreEntries: knowledge.lore,
          playerAction,
        },
        ...(input.contextCache
          ? {
              contextCache: {
                client: input.contextCache,
                databaseScope: db,
              },
            }
          : {}),
        estimateTokens: (chars, provider, model) =>
          db.estimateTokens(chars, provider, model),
        onContext: (telemetry) =>
          db.saveContextTelemetry(session.id, input.requestId, telemetry),
        searchMemory: knowledge.searchMemory,
        zoomMemory: knowledge.zoomMemory,
        onFallback: (event) => {
          console.warn("[fworld] structured output fallback", {
            sessionId: session.id,
            requestId: input.requestId,
            provider: event.provider,
            model: event.model,
            outputMode: event.outputMode,
            classification: event.classification,
          });
        },
        onAttemptStart: async (event) => {
          const record = db.startAiRequest({
            sessionId: session.id,
            requestId: input.requestId,
            kind,
            attempt: event.step,
            provider: event.provider,
            model: event.model,
          });
          attempts.set(event.step, record.id);
          attemptIds.set(event.step, record.id);
        },
        onAttemptMetadata: async (event) => {
          const id = attemptIds.get(event.step);
          if (!id) return;
          db.annotateAiRequest(id, {
            ...(event.phase === undefined ? {} : { phase: event.phase }),
            ...(event.outputMode === undefined
              ? {}
              : { outputMode: event.outputMode }),
            ...(event.schemaErrorCategory === undefined
              ? {}
              : { schemaErrorCategory: event.schemaErrorCategory }),
            ...(event.toolErrorCategory === undefined
              ? {}
              : { toolErrorCategory: event.toolErrorCategory }),
          });
        },
        onAttemptFinish: async (event) => {
          const id = attempts.get(event.step);
          if (!id) return;
          attempts.delete(event.step);
          db.finishAiRequest(id, {
            status: event.status === "succeeded" ? "succeeded" : "failed",
            usage: event.usage
              ? {
                  ...event.usage,
                  cachedInputTokens: event.cachedInputTokens,
                  reasoningTokens: event.reasoningTokens,
                }
              : undefined,
            latencyMs: event.latencyMs,
            finishReason: event.finishReason,
          });
        },
      },
      input.narratorGenerateText
        ? { generateText: input.narratorGenerateText }
        : {},
    );

    if (outcome.response.type !== "narrative") {
      throw new Error("Narrator tidak menyelesaikan respons cerita.");
    }
    if (kind === "choices") {
      if (outcome.response.effects.length || outcome.check) {
        throw new Error(
          "Pembuatan pilihan tidak boleh mengubah state atau check.",
        );
      }
      const result = {
        choices: outcome.response.choices,
        boundRevision: session.revision,
      };
      db.completeReadOnlyRun(input.sessionId, input.requestId, result);
      db.finishAiRunOutcome(input.sessionId, input.requestId, "accepted");
      return;
    }

    const now = new Date().toISOString();
    const turnId = randomUUID();
    const messages: Message[] = [];
    let playerMessageId: string | undefined;
    let turnActionEventId: string | undefined;
    let nextDefinitionSnapshot = session.definitionSnapshot;
    let turnLifecycleTransitions: NonNullable<
      typeof outcome.application
    >["lifecycleTransitions"] = [];
    if (kind === "turn") {
      if (input.work.kind !== "turn" || !movement) {
        throw new Error("Aksi turn atau movement candidate tidak tersedia.");
      }
      const applied = outcome.application;
      if (!applied) {
        throw new Error("Narrator did not validate turn effects.");
      }
      turnLifecycleTransitions = applied.lifecycleTransitions;
      nextState = applied.state;
      nextDefinitionSnapshot = applied.definition ?? session.definitionSnapshot;
      const existingNpcIds = new Set(
        session.definitionSnapshot.npcs.map(({ id }) => id),
      );
      const encounteredNpcIds = nextDefinitionSnapshot.npcs
        .filter(
          ({ id }) =>
            !existingNpcIds.has(id) &&
            nextState.world.activeCharacters.includes(id),
        )
        .map(({ id }) => id);
      let joinedPresenceNpcIds: string[] = [];
      if (nextState.world.locationId === knowledge.sceneLocationId) {
        const finalSession = {
          ...session,
          definitionSnapshot: nextDefinitionSnapshot,
          state: nextState,
        };
        const finalParticipants = narratorParticipants(finalSession, worldMap);
        joinedPresenceNpcIds = outcome.response.effects.flatMap((effect) =>
          effect.type === "NPC_PRESENCE" &&
          effect.present &&
          finalParticipants.includes(effect.npcId)
            ? [effect.npcId]
            : [],
        );
      }
      const recipients = [
        ...new Set([
          ...narratorParticipants(session, worldMap),
          ...(knowledge.principalNpcId ? [knowledge.principalNpcId] : []),
          ...encounteredNpcIds,
          ...joinedPresenceNpcIds,
        ]),
      ];
      const messageScope = {
        visibility: "private" as const,
        knownBy: recipients,
      };
      playerMessageId = randomUUID();
      messages.push({
        id: playerMessageId,
        sessionId: session.id,
        turnId,
        sequence: session.nextSequence,
        role: "PLAYER",
        content: input.work.input,
        ...messageScope,
        createdAt: now,
      });
      messages.push({
        id: randomUUID(),
        sessionId: session.id,
        turnId,
        sequence: session.nextSequence + 1,
        role: "NARRATOR",
        content: outcome.response.narrative,
        ...(outcome.check ? { check: outcome.check } : {}),
        ...messageScope,
        createdAt: now,
      });
      if (applied.applied.length) {
        messages.push({
          id: randomUUID(),
          sessionId: session.id,
          turnId,
          sequence: session.nextSequence + 2,
          role: "SYSTEM_EVENT",
          content: applied.applied.join(" | "),
          ...messageScope,
          createdAt: now,
        });
      }
    } else {
      const recipients = narratorParticipants(session, worldMap);
      messages.push({
        id: randomUUID(),
        sessionId: session.id,
        turnId,
        sequence: session.nextSequence,
        role: "NARRATOR",
        content: outcome.response.narrative,
        visibility: "private",
        knownBy: recipients,
        createdAt: now,
      });
    }

    const actionState = nextState;
    const knownFactIds =
      kind === "turn" ? db.getQuestKnownFactIds(session.id) : [];
    const questState =
      kind === "turn" ? db.getQuestSessionState(session.id) : undefined;
    let quest =
      questState && playerMessageId !== undefined
        ? applyWorldAction({
            sessionId: session.id,
            game: nextDefinitionSnapshot,
            state: nextState,
            knownFactIds,
            snapshot: questState,
            worldMap,
            action: { type: "player_action", messageId: playerMessageId },
          })
        : undefined;
    if (quest) turnActionEventId = quest.eventRecord.eventId;
    const questEvents = quest ? [quest] : [];
    if (quest && turnLifecycleTransitions.length > 0) {
      const parentEventId = quest.eventRecord.eventId;
      for (const transition of turnLifecycleTransitions) {
        const evaluationState = quest.state;
        quest = applyQuestEvent({
          sessionId: session.id,
          game: nextDefinitionSnapshot,
          state: evaluationState,
          knownFactIds,
          snapshot: quest.session,
          worldMap,
          advancesTurn: false,
          event: {
            type: "npc_lifecycle_changed",
            parentEventId,
            ...transition,
          },
        });
        questEvents.push(quest);
      }
    }
    if (quest && knowledge.principalNpcId) {
      const state = quest.state;
      quest = applyQuestEvent({
        sessionId: session.id,
        game: nextDefinitionSnapshot,
        state,
        knownFactIds,
        snapshot: quest.session,
        worldMap,
        advancesTurn: false,
        event: {
          type: "dialogue_committed",
          npcId: knowledge.principalNpcId,
        },
      });
      questEvents.push(quest);
    }
    const cascadeBudget = { count: 0 };
    appendFlagSignals(
      actionFlagChanges(session.state, outcome.response.effects),
      questEvents,
      {
        sessionId: session.id,
        game: nextDefinitionSnapshot,
        knownFactIds,
        worldMap,
      },
      cascadeBudget,
    );
    quest = questEvents.at(-1);
    const intentCommand =
      quest && !knowledge.principalNpcId
        ? narrativeQuestCommand(
            outcome.response.questIntent,
            questOptions,
            playerAction,
          )
        : undefined;
    if (quest && intentCommand) {
      // The reducer has the last word; a command it rejects is dropped and the
      // turn commits without it, like an ungrounded quest proposal.
      let applied: typeof quest | undefined;
      try {
        applied = applyQuestEvent({
          sessionId: session.id,
          game: nextDefinitionSnapshot,
          state: quest.state,
          knownFactIds,
          snapshot: quest.session,
          worldMap,
          advancesTurn: false,
          event: { type: "command", command: intentCommand },
        });
      } catch (error) {
        if (!(error instanceof QuestDomainError)) throw error;
      }
      if (applied) {
        const signalStart = questEvents.length;
        questEvents.push(applied);
        appendFlagSignals(
          [],
          questEvents,
          {
            sessionId: session.id,
            game: nextDefinitionSnapshot,
            knownFactIds,
            worldMap,
          },
          cascadeBudget,
          signalStart,
        );
        quest = questEvents.at(-1);
      }
    }
    if (outcome.response.questProposal) {
      if (!quest || turnActionEventId === undefined) {
        throw new Error("Quest proposal requires a turn quest state.");
      }
      const eventId = randomUUID();
      const state = quest.state;
      const definition = compileQuestProposal(outcome.response.questProposal, {
        game: nextDefinitionSnapshot,
        state,
        worldMap,
        ...(knowledge.principalNpcId === undefined
          ? {}
          : { proposerNpcId: knowledge.principalNpcId }),
        eventId,
        questIds: quest.session.definitions.map((entry) => entry.id),
        // The same texts committed above as this run's PLAYER and NARRATOR messages.
        evidence: {
          playerAction: input.work.kind === "turn" ? input.work.input : "",
          narrative: outcome.response.narrative,
        },
      });
      assertProposalAllowed(quest.session, definition);
      quest = applyQuestEvent({
        sessionId: session.id,
        game: nextDefinitionSnapshot,
        state,
        knownFactIds,
        snapshot: quest.session,
        worldMap,
        advancesTurn: false,
        event: {
          type: "proposal",
          definition,
          actionEventId: turnActionEventId,
          ...(knowledge.principalNpcId === undefined
            ? {}
            : { proposerNpcId: knowledge.principalNpcId }),
          eventId,
        },
      });
      const signalStart = questEvents.length;
      questEvents.push(quest);
      appendFlagSignals(
        [],
        questEvents,
        {
          sessionId: session.id,
          game: nextDefinitionSnapshot,
          knownFactIds,
          worldMap,
        },
        cascadeBudget,
        signalStart,
      );
      quest = questEvents.at(-1);
    }
    if (quest) {
      nextState = quest.state;
      const appliedQuestEffects = questEvents.flatMap(({ applied }) => applied);
      if (appliedQuestEffects.length) {
        messages.push({
          id: randomUUID(),
          sessionId: session.id,
          turnId,
          sequence: session.nextSequence + messages.length,
          role: "SYSTEM_EVENT",
          content: appliedQuestEffects.join(" | "),
          visibility: "private",
          knownBy: ["player"],
          createdAt: now,
        });
      }
    }

    const updatedSession = {
      ...withoutRevision(session),
      definitionSnapshot: nextDefinitionSnapshot,
      state: nextState,
      nextSequence: session.nextSequence + messages.length,
      updatedAt: now,
    };
    const commitResult = db.commitRun(input.sessionId, input.requestId, {
      state: nextState,
      ...(quest
        ? {
            quest: {
              snapshot: quest.session,
              actionState,
              actor: "player",
              visibility: "private",
              knownBy: ["player"],
              occurredAt: now,
              eventRecords: questEvents.map(({ eventRecord }) => eventRecord),
              outboxRecords: questEvents.flatMap(
                ({ outboxRecords }) => outboxRecords,
              ),
            },
          }
        : {}),
      messages,
      ...(nextDefinitionSnapshot === session.definitionSnapshot
        ? {}
        : { definitionSnapshot: nextDefinitionSnapshot }),
      result: {
        session: { value: updatedSession, revision: session.revision + 1 },
        messages,
        choices:
          kind === "turn" || kind === "opening" ? outcome.response.choices : [],
      },
    });
    db.finishAiRunOutcome(input.sessionId, input.requestId, "accepted");
    if (kind === "turn" && !input.skipDirector) {
      enqueueDirectorPostCommit({
        db,
        session,
        committedSession: commitResult.session,
        requestId: input.requestId,
        previousState: session.state,
        nextState,
        questEvents: questEvents.map(({ eventRecord }) => eventRecord),
        ...(questState ? { previousQuestState: questState } : {}),
        ...(quest?.session ? { nextQuestState: quest.session } : {}),
        ...(worldMap ? { worldMap } : {}),
        playerAction,
        providerKey: input.providerKey,
        providerBaseURL: input.providerBaseURL,
        directorGenerateText: input.directorGenerateText,
        enableDirector: input.enableDirector,
      });
    }
  } catch (error) {
    try {
      db.finishAiRunOutcome(input.sessionId, input.requestId, "failed");
    } catch {}
    const failure = errorForStorage(error, input.providerKey);
    if (
      failure.code === "RUN_FAILED" ||
      failure.code === "AI_PROVIDER_UNAVAILABLE" ||
      error instanceof NarratorResponseError
    ) {
      console.error("[fworld] run gagal", {
        sessionId: input.sessionId,
        requestId: input.requestId,
        kind: input.work.kind,
        ...(failureSession
          ? {
              provider: failureSession.ai.provider,
              model: failureSession.ai.model,
            }
          : {}),
        code: failure.code,
        ...(error instanceof NarratorResponseError && failure.detail
          ? { detail: failure.detail }
          : {}),
        ...safeFailureDetails(error),
      });
    }
    try {
      const current = db.getRun(input.sessionId, input.requestId);
      if (current?.status === "running") {
        db.failRun(input.sessionId, input.requestId, failure);
      }
    } catch (persistenceError) {
      console.error("[fworld] run failure persistence failed", {
        sessionId: input.sessionId,
        requestId: input.requestId,
        kind: input.work.kind,
        ...safeFailureDetails(persistenceError),
      });
    }
  }
}

async function commitItem(
  db: GameDatabase,
  session: StoredSession,
  requestId: string,
  itemId: string,
): Promise<void> {
  const item = session.definitionSnapshot.items.find(
    (entry) => entry.id === itemId,
  );
  if (!item) throw new Error(`Item "${itemId}" tidak dikenal.`);
  const worldMap = db.getWorldMap(session);
  const loreRefs =
    session.lorebookRefs ?? session.definitionSnapshot.lorebookRefs ?? [];
  const loreEntries = item.effects.flatMap((effect) => {
    if (effect.type !== "DISCOVER_LORE") return [];
    const entry = db.getLoreEntry(loreRefs, effect.loreId);
    return entry ? [entry] : [];
  });
  const result = applyItem(session.definitionSnapshot, session.state, itemId, {
    ...(worldMap ? { worldMap } : {}),
    loreEntries,
    playerAction: `use ${item.name}`,
  });
  const questState = db.getQuestSessionState(session.id);
  const knownFactIds = db.getQuestKnownFactIds(session.id);
  let quest = questState
    ? applyWorldAction({
        sessionId: session.id,
        game: session.definitionSnapshot,
        state: result.state,
        knownFactIds,
        snapshot: questState,
        worldMap,
        action: { type: "item_use", itemId },
      })
    : undefined;
  const questEvents = quest ? [quest] : [];
  appendFlagSignals(
    actionFlagChanges(session.state, item.effects),
    questEvents,
    {
      sessionId: session.id,
      game: session.definitionSnapshot,
      knownFactIds,
      worldMap,
    },
    { count: 0 },
  );
  quest = questEvents.at(-1);
  const nextState = quest?.state ?? result.state;
  const now = new Date().toISOString();
  const recipients = narratorParticipants(
    { ...session, state: nextState },
    worldMap,
  );
  const questApplied = questEvents.flatMap((entry) => entry.applied);
  const message: Message = {
    id: randomUUID(),
    sessionId: session.id,
    turnId: randomUUID(),
    sequence: session.nextSequence,
    role: "SYSTEM_EVENT",
    content: result.applied.length
      ? `${item.name} digunakan. ${result.applied.join(" | ")}`
      : `${item.name} digunakan tanpa efek.`,
    visibility: "private",
    knownBy: recipients,
    createdAt: now,
  };
  const messages: Message[] = [message];
  if (questApplied.length) {
    messages.push({
      id: randomUUID(),
      sessionId: session.id,
      turnId: message.turnId,
      sequence: session.nextSequence + 1,
      role: "SYSTEM_EVENT",
      content: questApplied.join(" | "),
      visibility: "private",
      knownBy: ["player"],
      createdAt: now,
    });
  }
  const updatedSession = {
    ...withoutRevision(session),
    state: nextState,
    nextSequence: session.nextSequence + messages.length,
    updatedAt: now,
  };
  db.commitRun(session.id, requestId, {
    state: nextState,
    worldItemId: itemId,
    ...(quest
      ? {
          quest: {
            snapshot: quest.session,
            actionState: result.state,
            actor: "player",
            visibility: "private",
            knownBy: ["player"],
            occurredAt: now,
            eventRecords: questEvents.map((entry) => entry.eventRecord),
            outboxRecords: questEvents.flatMap((entry) => entry.outboxRecords),
          },
        }
      : {}),
    messages,
    result: {
      session: { value: updatedSession, revision: session.revision + 1 },
      messages,
      choices: [],
    },
  });
}

function enqueueDirectorPostCommit(input: {
  db: GameDatabase;
  session: StoredSession;
  committedSession: StoredSession;
  requestId: string;
  previousState: SessionState;
  nextState: SessionState;
  questEvents: ReturnType<typeof applyWorldAction>["eventRecord"][];
  previousQuestState?: ReturnType<GameDatabase["getQuestSessionState"]>;
  nextQuestState?: ReturnType<GameDatabase["getQuestSessionState"]>;
  worldMap?: WorldMap;
  playerAction: string;
  providerKey?: string;
  providerBaseURL?: string;
  directorGenerateText?: typeof generateText;
  enableDirector?: boolean;
}): void {
  const { db, session, committedSession, requestId } = input;
  void enqueueNarrativeDirectorTask(session.id, async () => {
    try {
      const currentDirector = db.getNarrativeDirectorState(session.id);
      const turnCount =
        input.nextQuestState?.turnCount ?? committedSession.nextSequence;
      const trigger = evaluateDirectorTrigger({
        state: currentDirector,
        turnCount,
        previousState: input.previousState,
        nextState: input.nextState,
        questEvents: input.questEvents,
        ...(input.previousQuestState
          ? { previousQuestState: input.previousQuestState }
          : {}),
        ...(input.nextQuestState
          ? { nextQuestState: input.nextQuestState }
          : {}),
        playerAction: input.playerAction,
      });
      if (!trigger.shouldRun) {
        if (
          currentDirector.lastEvaluatedTurn !== turnCount ||
          currentDirector.stagnationTurns !== trigger.nextStagnationTurns
        ) {
          db.saveNarrativeDirectorState({
            ...currentDirector,
            lastEvaluatedTurn: turnCount,
            stagnationTurns: trigger.nextStagnationTurns,
          });
        }
        db.recordNarrativeDirectorRun({
          id: randomUUID(),
          sessionId: session.id,
          turnRequestId: requestId,
          triggerReason: trigger.reason,
          status: "skipped",
          latencyMs: 0,
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
          cachedInputTokens: null,
          reasoningTokens: null,
          acceptedCount: 0,
          rejectedCount: 0,
          rejectionReasons: [],
          inputChars: 0,
          outputChars: 0,
          createdAt: new Date().toISOString(),
        });
        return;
      }
      if (
        (input.enableDirector || input.directorGenerateText) &&
        (input.providerKey ||
          session.ai.provider === "custom" ||
          input.directorGenerateText)
      ) {
        await runNarrativeDirector({
          db,
          session: committedSession,
          turnRequestId: requestId,
          triggerReason: trigger.reason as DirectorTriggerReason,
          turnCount,
          questState:
            input.nextQuestState ?? db.getQuestSessionState(session.id),
          ...(input.worldMap ? { worldMap: input.worldMap } : {}),
          playerAction: input.playerAction,
          providerKey: input.providerKey ?? "",
          ...(input.providerBaseURL === undefined
            ? {}
            : { providerBaseURL: input.providerBaseURL }),
          ...(input.directorGenerateText
            ? { options: { generateText: input.directorGenerateText } }
            : {}),
        });
      } else {
        if (
          currentDirector.lastEvaluatedTurn !== turnCount ||
          currentDirector.stagnationTurns !== trigger.nextStagnationTurns
        ) {
          db.saveNarrativeDirectorState({
            ...currentDirector,
            lastEvaluatedTurn: turnCount,
            stagnationTurns: trigger.nextStagnationTurns,
          });
        }
        db.recordNarrativeDirectorRun({
          id: randomUUID(),
          sessionId: session.id,
          turnRequestId: requestId,
          triggerReason: trigger.reason,
          status: "skipped",
          latencyMs: 0,
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
          cachedInputTokens: null,
          reasoningTokens: null,
          acceptedCount: 0,
          rejectedCount: 0,
          rejectionReasons: ["Director disabled or credentials unavailable."],
          inputChars: 0,
          outputChars: 0,
          createdAt: new Date().toISOString(),
        });
      }
    } catch (directorError) {
      console.warn("[fworld] narrative director scheduling failed", {
        sessionId: session.id,
        requestId,
        ...safeFailureDetails(directorError),
      });
    }
  });
}

function commitQuestCommand(
  db: GameDatabase,
  session: StoredSession,
  requestId: string,
  command: QuestCommand,
  directorOptions: {
    providerKey?: string;
    providerBaseURL?: string;
    directorGenerateText?: typeof generateText;
    enableDirector?: boolean;
    skipDirector?: boolean;
  } = {},
): void {
  const questState = db.getQuestSessionState(session.id);
  const knownFactIds = db.getQuestKnownFactIds(session.id);
  const worldMap = db.getWorldMap(session);
  assertProposalCommandAllowed(questState, command);
  let quest = applyWorldAction({
    sessionId: session.id,
    game: session.definitionSnapshot,
    state: session.state,
    knownFactIds,
    snapshot: questState,
    worldMap,
    action: { type: "quest_command", command },
  });
  const questEvents = [quest];
  appendFlagSignals(
    [],
    questEvents,
    {
      sessionId: session.id,
      game: session.definitionSnapshot,
      knownFactIds,
      worldMap,
    },
    { count: 0 },
  );
  quest = questEvents[questEvents.length - 1];
  const now = new Date().toISOString();
  const message: Message = {
    id: randomUUID(),
    sessionId: session.id,
    turnId: randomUUID(),
    sequence: session.nextSequence,
    role: "SYSTEM_EVENT",
    content: [
      command.type === "accept"
        ? "Misi diterima."
        : command.type === "abandon"
          ? "Misi ditinggalkan."
          : "Pihak misi diubah.",
      ...questEvents.flatMap((entry) => entry.applied),
    ].join(" | "),
    visibility: "private",
    knownBy: ["player"],
    createdAt: now,
  };
  const updatedSession = {
    ...withoutRevision(session),
    state: quest.state,
    nextSequence: session.nextSequence + 1,
    updatedAt: now,
  };
  const commitResult = db.commitRun(session.id, requestId, {
    state: quest.state,
    messages: [message],
    quest: {
      snapshot: quest.session,
      actionState: session.state,
      actor: "player",
      visibility: "private",
      knownBy: ["player"],
      occurredAt: now,
      eventRecords: questEvents.map((entry) => entry.eventRecord),
      outboxRecords: questEvents.flatMap((entry) => entry.outboxRecords),
    },
    result: {
      session: { value: updatedSession, revision: session.revision + 1 },
      messages: [message],
      choices: [],
    },
  });
  if (
    !directorOptions.skipDirector &&
    (command.type === "abandon" || command.type === "switch_side")
  ) {
    enqueueDirectorPostCommit({
      db,
      session,
      committedSession: commitResult.session,
      requestId,
      previousState: session.state,
      nextState: quest.state,
      questEvents: questEvents.map((entry) => entry.eventRecord),
      previousQuestState: questState,
      nextQuestState: quest.session,
      ...(worldMap ? { worldMap } : {}),
      playerAction:
        command.type === "abandon"
          ? `Abandon quest ${command.questId}`
          : `Switch side from ${command.fromQuestId} to ${command.toQuestId}`,
      providerKey: directorOptions.providerKey,
      providerBaseURL: directorOptions.providerBaseURL,
      directorGenerateText: directorOptions.directorGenerateText,
      enableDirector: directorOptions.enableDirector,
    });
  }
}

export function getSessionRun(
  db: GameDatabase,
  sessionId: string,
  requestId: string,
): RunRecord | undefined {
  return db.getRun(sessionId, requestId);
}

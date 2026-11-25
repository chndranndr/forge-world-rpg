import { z } from "zod";
import type { QuestEventRecord, QuestSessionState } from "./quest-domain.js";
import type { GameDefinition, SessionState, WorldMap } from "./types.js";

export const NARRATIVE_DIRECTOR_VERSION = 1 as const;

export const MAX_ACTIVE_ARCS = 3;
export const MAX_TOTAL_ARCS = 12;
export const MAX_OPEN_THREADS_PER_ARC = 5;
export const MAX_TOTAL_THREADS_PER_ARC = 16;
export const MAX_BEATS_PER_ARC = 4;
export const MAX_NPC_AGENDAS_PER_ARC = 6;
export const MAX_DIRECTOR_QUEST_CANDIDATES = 4;
export const DIRECTOR_STAGNATION_THRESHOLD = 5;
export const DIRECTOR_MIN_COOLDOWN_TURNS = 2;

const PHASE_ORDER: Record<NarrativeArcPhase, number> = {
  setup: 0,
  rising: 1,
  climax: 2,
  fallout: 3,
  resolution: 4,
};

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type DirectorTriggerReason =
  "quest_transition" | "major_world_change" | "stagnation" | "player_deviation";

export type NarrativeArcStatus =
  "active" | "dormant" | "resolved" | "abandoned";
export type NarrativeArcPhase =
  "setup" | "rising" | "climax" | "fallout" | "resolution";
export type NarrativePacing = "slow" | "steady" | "urgent";

export interface NarrativeThread {
  id: string;
  summary: string;
  status: "open" | "resolved" | "superseded";
  relatedNpcIds: string[];
  relatedQuestIds: string[];
  openedAtTurn: number;
  resolvedAtTurn?: number;
}

export interface NarrativeBeat {
  id: string;
  summary: string;
  triggerHint: string;
  status: "proposed" | "injected" | "realized" | "discarded";
  requiredNpcIds: string[];
  requiredLocationIds: string[];
  dependencies: string[];
  visibility: "public" | "private";
  knownBy: string[];
}

export interface NarrativeNpcAgenda {
  npcId: string;
  motivation: string;
  currentPlan: string;
  pressure: string;
  visibility: "private";
  knownBy: [string];
}

export interface NarrativeArcProvenance {
  createdAtTurn: number;
  updatedAtTurn: number;
  triggerReason: DirectorTriggerReason;
  runId: string;
  revision: number;
}

export interface NarrativeArc {
  id: string;
  title: string;
  status: NarrativeArcStatus;
  phase: NarrativeArcPhase;
  conflict: string;
  stakes: string;
  pacing: NarrativePacing;
  unresolvedThreads: NarrativeThread[];
  candidateBeats: NarrativeBeat[];
  npcAgendas: NarrativeNpcAgenda[];
  provenance: NarrativeArcProvenance;
}

export interface DirectorQuestCandidate {
  id: string;
  title: string;
  summary: string;
  issuerNpcId?: string;
  relatedLocationIds: string[];
  triggerHint: string;
  status: "proposed" | "promoted" | "discarded";
  createdAtTurn?: number;
  updatedAtTurn?: number;
}

export interface NarrativeDirectorState {
  version: typeof NARRATIVE_DIRECTOR_VERSION;
  sessionId: string;
  lastEvaluatedTurn: number;
  lastDirectorTurn: number;
  lastDirectorRevision: number;
  stagnationTurns: number;
  trajectoryNote?: string;
  arcs: NarrativeArc[];
  questCandidates: DirectorQuestCandidate[];
  rejectedProposalsCount: number;
}

export interface DirectorRunTelemetry {
  id: string;
  sessionId: string;
  turnRequestId: string;
  triggerReason: DirectorTriggerReason | "routine_turn" | "cooldown";
  status: "succeeded" | "failed" | "skipped";
  latencyMs: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  cachedInputTokens?: number | null;
  reasoningTokens?: number | null;
  acceptedCount: number;
  rejectedCount: number;
  rejectionReasons: string[];
  inputChars?: number;
  outputChars?: number;
  createdAt: string;
}

export interface DirectorGuidanceArc {
  id: string;
  title: string;
  phase: NarrativeArcPhase;
  conflict: string;
  stakes: string;
  pacing: NarrativePacing;
  openThreads: Array<{ id: string; summary: string }>;
  candidateBeats: Array<{
    id: string;
    summary: string;
    triggerHint: string;
    visibility: "public" | "private";
  }>;
  npcAgenda?: {
    npcId: string;
    motivation: string;
    currentPlan: string;
    pressure: string;
  };
}

export interface DirectorGuidance {
  uncommittedGuidance: true;
  trajectoryNote?: string;
  arcs: DirectorGuidanceArc[];
  questCandidates: Array<{
    id: string;
    title: string;
    summary: string;
    triggerHint: string;
    issuerNpcId?: string;
  }>;
}

const IdSchema = z
  .string()
  .trim()
  .regex(SAFE_ID, "Identifier must be 1-128 safe ASCII characters");
const RequiredText = z.string().trim().min(1).max(600);
const ShortText = z.string().trim().min(1).max(200);

const ProposalThreadSchema = z.strictObject({
  id: IdSchema,
  summary: RequiredText,
  status: z.enum(["open", "resolved", "superseded"]),
  relatedNpcIds: z.array(IdSchema).max(6),
  relatedQuestIds: z.array(IdSchema).max(6),
});

const ProposalBeatSchema = z.strictObject({
  id: IdSchema,
  summary: RequiredText,
  triggerHint: RequiredText,
  status: z.enum(["proposed", "injected", "realized", "discarded"]),
  requiredNpcIds: z.array(IdSchema).max(4),
  requiredLocationIds: z.array(IdSchema).max(4),
  dependencies: z.array(IdSchema).max(4),
  visibility: z.enum(["public", "private"]),
  knownBy: z.array(IdSchema).max(6),
});

const ProposalAgendaSchema = z.strictObject({
  npcId: IdSchema,
  motivation: RequiredText,
  currentPlan: RequiredText,
  pressure: RequiredText,
});

const ProposalNewArcSchema = z.strictObject({
  id: IdSchema,
  title: ShortText,
  phase: z.enum(["setup", "rising", "climax", "fallout", "resolution"]),
  conflict: RequiredText,
  stakes: RequiredText,
  pacing: z.enum(["slow", "steady", "urgent"]),
  threads: z.array(ProposalThreadSchema).max(MAX_OPEN_THREADS_PER_ARC),
  beats: z.array(ProposalBeatSchema).max(MAX_BEATS_PER_ARC),
  npcAgendas: z.array(ProposalAgendaSchema).max(MAX_NPC_AGENDAS_PER_ARC),
});

const ProposalArcUpdateSchema = z.strictObject({
  arcId: IdSchema,
  status: z.enum(["active", "dormant", "resolved", "abandoned"]).nullable(),
  phase: z
    .enum(["setup", "rising", "climax", "fallout", "resolution"])
    .nullable(),
  conflict: RequiredText.nullable(),
  stakes: RequiredText.nullable(),
  pacing: z.enum(["slow", "steady", "urgent"]).nullable(),
  threadUpdates: z.array(ProposalThreadSchema).max(MAX_OPEN_THREADS_PER_ARC),
  beatUpdates: z.array(ProposalBeatSchema).max(MAX_BEATS_PER_ARC),
  agendaUpdates: z.array(ProposalAgendaSchema).max(MAX_NPC_AGENDAS_PER_ARC),
});

const ProposalQuestCandidateSchema = z.strictObject({
  id: IdSchema,
  title: ShortText,
  summary: RequiredText,
  issuerNpcId: IdSchema.nullable(),
  relatedLocationIds: z.array(IdSchema).max(4),
  triggerHint: RequiredText,
  status: z.enum(["proposed", "promoted", "discarded"]),
});

export const DirectorProposalSchema = z.strictObject({
  trajectoryNote: RequiredText.nullable(),
  arcUpdates: z.array(ProposalArcUpdateSchema).max(MAX_ACTIVE_ARCS + 2),
  newArcs: z.array(ProposalNewArcSchema).max(MAX_ACTIVE_ARCS),
  questCandidates: z
    .array(ProposalQuestCandidateSchema)
    .max(MAX_DIRECTOR_QUEST_CANDIDATES),
});

export type DirectorProposal = z.infer<typeof DirectorProposalSchema>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNoDangerousKeysDeep(value: unknown, depth = 0): void {
  if (depth > 32) throw new Error("Narrative director structure is too deep.");
  if (Array.isArray(value)) {
    for (const item of value) assertNoDangerousKeysDeep(item, depth + 1);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new Error(`Forbidden key "${key}" in narrative director state.`);
    }
    assertNoDangerousKeysDeep(value[key], depth + 1);
  }
}

export function createInitialDirectorState(
  sessionId: string,
): NarrativeDirectorState {
  if (!sessionId.trim()) {
    throw new Error("Narrative director sessionId is required.");
  }
  return {
    version: NARRATIVE_DIRECTOR_VERSION,
    sessionId,
    lastEvaluatedTurn: 0,
    lastDirectorTurn: 0,
    lastDirectorRevision: 0,
    stagnationTurns: 0,
    arcs: [],
    questCandidates: [],
    rejectedProposalsCount: 0,
  };
}

function nonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return value;
}

function safeId(value: unknown, label: string): string {
  if (typeof value !== "string" || !SAFE_ID.test(value)) {
    throw new Error(`${label} must be a valid identifier.`);
  }
  return value;
}

function safeText(value: unknown, label: string, maxLen = 600): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLen) {
    throw new Error(
      `${label} must be a non-empty string within ${maxLen} chars.`,
    );
  }
  return value.trim();
}

function safeIdArray(value: unknown, label: string, max = 32): string[] {
  if (!Array.isArray(value) || value.length > max) {
    throw new Error(`${label} must be an array of at most ${max} ids.`);
  }
  return value.map((item, idx) => safeId(item, `${label}[${idx}]`));
}

export function parseNarrativeDirectorState(
  raw: unknown,
  sessionId: string,
): NarrativeDirectorState {
  assertNoDangerousKeysDeep(raw);
  if (!isPlainObject(raw)) {
    throw new Error("Narrative director state must be an object.");
  }
  if (raw.version !== NARRATIVE_DIRECTOR_VERSION) {
    throw new Error(
      `Unsupported narrative director version: ${String(raw.version)}.`,
    );
  }
  if (raw.sessionId !== sessionId) {
    throw new Error("Narrative director state belongs to a different session.");
  }
  const lastEvaluatedTurn = nonNegativeInt(
    raw.lastEvaluatedTurn,
    "lastEvaluatedTurn",
  );
  const lastDirectorTurn = nonNegativeInt(
    raw.lastDirectorTurn,
    "lastDirectorTurn",
  );
  const lastDirectorRevision = nonNegativeInt(
    raw.lastDirectorRevision,
    "lastDirectorRevision",
  );
  const stagnationTurns = nonNegativeInt(
    raw.stagnationTurns,
    "stagnationTurns",
  );
  const rejectedProposalsCount = nonNegativeInt(
    raw.rejectedProposalsCount,
    "rejectedProposalsCount",
  );
  const trajectoryNote =
    raw.trajectoryNote === undefined
      ? undefined
      : safeText(raw.trajectoryNote, "trajectoryNote", 600);
  if (!Array.isArray(raw.arcs) || raw.arcs.length > MAX_TOTAL_ARCS) {
    throw new Error("Narrative director arcs exceed limit.");
  }
  const arcs: NarrativeArc[] = raw.arcs.map((entry, arcIndex) => {
    if (!isPlainObject(entry)) {
      throw new Error(`arcs[${arcIndex}] must be an object.`);
    }
    const status = entry.status;
    if (
      status !== "active" &&
      status !== "dormant" &&
      status !== "resolved" &&
      status !== "abandoned"
    ) {
      throw new Error(`arcs[${arcIndex}].status is invalid.`);
    }
    const phase = entry.phase;
    if (
      phase !== "setup" &&
      phase !== "rising" &&
      phase !== "climax" &&
      phase !== "fallout" &&
      phase !== "resolution"
    ) {
      throw new Error(`arcs[${arcIndex}].phase is invalid.`);
    }
    const pacing = entry.pacing;
    if (pacing !== "slow" && pacing !== "steady" && pacing !== "urgent") {
      throw new Error(`arcs[${arcIndex}].pacing is invalid.`);
    }
    if (!isPlainObject(entry.provenance)) {
      throw new Error(`arcs[${arcIndex}].provenance is invalid.`);
    }
    const triggerReason = entry.provenance.triggerReason;
    if (
      triggerReason !== "quest_transition" &&
      triggerReason !== "major_world_change" &&
      triggerReason !== "stagnation" &&
      triggerReason !== "player_deviation"
    ) {
      throw new Error(`arcs[${arcIndex}].provenance.triggerReason is invalid.`);
    }
    if (
      !Array.isArray(entry.unresolvedThreads) ||
      entry.unresolvedThreads.length > MAX_TOTAL_THREADS_PER_ARC
    ) {
      throw new Error(
        `arcs[${arcIndex}].unresolvedThreads exceeds limit or is not an array.`,
      );
    }
    const unresolvedThreads: NarrativeThread[] = entry.unresolvedThreads.map(
      (thread, tIdx) => {
        if (!isPlainObject(thread)) {
          throw new Error(`thread[${tIdx}] must be an object.`);
        }
        if (
          thread.status !== "open" &&
          thread.status !== "resolved" &&
          thread.status !== "superseded"
        ) {
          throw new Error(`thread[${tIdx}].status is invalid.`);
        }
        return {
          id: safeId(thread.id, `thread[${tIdx}].id`),
          summary: safeText(thread.summary, `thread[${tIdx}].summary`),
          status: thread.status,
          relatedNpcIds: safeIdArray(
            thread.relatedNpcIds,
            `thread[${tIdx}].relatedNpcIds`,
            12,
          ),
          relatedQuestIds: safeIdArray(
            thread.relatedQuestIds,
            `thread[${tIdx}].relatedQuestIds`,
            12,
          ),
          openedAtTurn: nonNegativeInt(
            thread.openedAtTurn,
            `thread[${tIdx}].openedAtTurn`,
          ),
          ...(thread.resolvedAtTurn === undefined
            ? {}
            : {
                resolvedAtTurn: nonNegativeInt(
                  thread.resolvedAtTurn,
                  `thread[${tIdx}].resolvedAtTurn`,
                ),
              }),
        };
      },
    );
    if (
      unresolvedThreads.filter((thread) => thread.status === "open").length >
      MAX_OPEN_THREADS_PER_ARC
    ) {
      throw new Error(
        `arcs[${arcIndex}].unresolvedThreads open count exceeds ${MAX_OPEN_THREADS_PER_ARC}.`,
      );
    }
    if (
      !Array.isArray(entry.candidateBeats) ||
      entry.candidateBeats.length > MAX_BEATS_PER_ARC
    ) {
      throw new Error(
        `arcs[${arcIndex}].candidateBeats exceeds limit or is not an array.`,
      );
    }
    const candidateBeats: NarrativeBeat[] = entry.candidateBeats.map(
      (beat, bIdx) => {
        if (!isPlainObject(beat)) {
          throw new Error(`beat[${bIdx}] must be an object.`);
        }
        if (
          beat.status !== "proposed" &&
          beat.status !== "injected" &&
          beat.status !== "realized" &&
          beat.status !== "discarded"
        ) {
          throw new Error(`beat[${bIdx}].status is invalid.`);
        }
        if (beat.visibility !== "public" && beat.visibility !== "private") {
          throw new Error(`beat[${bIdx}].visibility is invalid.`);
        }
        return {
          id: safeId(beat.id, `beat[${bIdx}].id`),
          summary: safeText(beat.summary, `beat[${bIdx}].summary`),
          triggerHint: safeText(beat.triggerHint, `beat[${bIdx}].triggerHint`),
          status: beat.status,
          requiredNpcIds: safeIdArray(
            beat.requiredNpcIds,
            `beat[${bIdx}].requiredNpcIds`,
            12,
          ),
          requiredLocationIds: safeIdArray(
            beat.requiredLocationIds,
            `beat[${bIdx}].requiredLocationIds`,
            12,
          ),
          dependencies: safeIdArray(
            beat.dependencies,
            `beat[${bIdx}].dependencies`,
            12,
          ),
          visibility: beat.visibility,
          knownBy: safeIdArray(beat.knownBy, `beat[${bIdx}].knownBy`, 12),
        };
      },
    );
    if (
      !Array.isArray(entry.npcAgendas) ||
      entry.npcAgendas.length > MAX_NPC_AGENDAS_PER_ARC
    ) {
      throw new Error(
        `arcs[${arcIndex}].npcAgendas exceeds limit or is not an array.`,
      );
    }
    const npcAgendas: NarrativeNpcAgenda[] = entry.npcAgendas.map(
      (agenda, aIdx) => {
        if (!isPlainObject(agenda)) {
          throw new Error(`agenda[${aIdx}] must be an object.`);
        }
        const npcId = safeId(agenda.npcId, `agenda[${aIdx}].npcId`);
        if (
          agenda.visibility !== "private" ||
          !Array.isArray(agenda.knownBy) ||
          agenda.knownBy.length !== 1 ||
          agenda.knownBy[0] !== npcId
        ) {
          throw new Error(
            `agenda[${aIdx}] must be private and known only by "${npcId}".`,
          );
        }
        return {
          npcId,
          motivation: safeText(agenda.motivation, `agenda[${aIdx}].motivation`),
          currentPlan: safeText(
            agenda.currentPlan,
            `agenda[${aIdx}].currentPlan`,
          ),
          pressure: safeText(agenda.pressure, `agenda[${aIdx}].pressure`),
          visibility: "private",
          knownBy: [npcId],
        };
      },
    );
    return {
      id: safeId(entry.id, `arcs[${arcIndex}].id`),
      title: safeText(entry.title, `arcs[${arcIndex}].title`, 200),
      status,
      phase,
      conflict: safeText(entry.conflict, `arcs[${arcIndex}].conflict`),
      stakes: safeText(entry.stakes, `arcs[${arcIndex}].stakes`),
      pacing,
      unresolvedThreads,
      candidateBeats,
      npcAgendas,
      provenance: {
        createdAtTurn: nonNegativeInt(
          entry.provenance.createdAtTurn,
          `arcs[${arcIndex}].provenance.createdAtTurn`,
        ),
        updatedAtTurn: nonNegativeInt(
          entry.provenance.updatedAtTurn,
          `arcs[${arcIndex}].provenance.updatedAtTurn`,
        ),
        triggerReason,
        runId: safeText(
          entry.provenance.runId,
          `arcs[${arcIndex}].provenance.runId`,
          256,
        ),
        revision: nonNegativeInt(
          entry.provenance.revision,
          `arcs[${arcIndex}].provenance.revision`,
        ),
      },
    };
  });
  if (
    !Array.isArray(raw.questCandidates) ||
    raw.questCandidates.length > MAX_DIRECTOR_QUEST_CANDIDATES * 4
  ) {
    throw new Error("Narrative director questCandidates is invalid.");
  }
  const questCandidates: DirectorQuestCandidate[] = raw.questCandidates.map(
    (cand, cIdx) => {
      if (!isPlainObject(cand)) {
        throw new Error(`questCandidates[${cIdx}] must be an object.`);
      }
      if (
        cand.status !== "proposed" &&
        cand.status !== "promoted" &&
        cand.status !== "discarded"
      ) {
        throw new Error(`questCandidates[${cIdx}].status is invalid.`);
      }
      return {
        id: safeId(cand.id, `questCandidates[${cIdx}].id`),
        title: safeText(cand.title, `questCandidates[${cIdx}].title`, 200),
        summary: safeText(cand.summary, `questCandidates[${cIdx}].summary`),
        ...(cand.issuerNpcId === undefined
          ? {}
          : {
              issuerNpcId: safeId(
                cand.issuerNpcId,
                `questCandidates[${cIdx}].issuerNpcId`,
              ),
            }),
        relatedLocationIds: safeIdArray(
          cand.relatedLocationIds,
          `questCandidates[${cIdx}].relatedLocationIds`,
          8,
        ),
        triggerHint: safeText(
          cand.triggerHint,
          `questCandidates[${cIdx}].triggerHint`,
        ),
        status: cand.status,
        ...(cand.createdAtTurn === undefined
          ? {}
          : {
              createdAtTurn: nonNegativeInt(
                cand.createdAtTurn,
                `questCandidates[${cIdx}].createdAtTurn`,
              ),
            }),
        ...(cand.updatedAtTurn === undefined
          ? {}
          : {
              updatedAtTurn: nonNegativeInt(
                cand.updatedAtTurn,
                `questCandidates[${cIdx}].updatedAtTurn`,
              ),
            }),
      };
    },
  );
  if (arcs.filter((arc) => arc.status === "active").length > MAX_ACTIVE_ARCS) {
    throw new Error(
      `Narrative director active arcs exceed ${MAX_ACTIVE_ARCS}.`,
    );
  }
  if (
    questCandidates.filter((cand) => cand.status === "proposed").length >
    MAX_DIRECTOR_QUEST_CANDIDATES
  ) {
    throw new Error(
      `Narrative director proposed questCandidates exceed ${MAX_DIRECTOR_QUEST_CANDIDATES}.`,
    );
  }
  return {
    version: NARRATIVE_DIRECTOR_VERSION,
    sessionId,
    lastEvaluatedTurn,
    lastDirectorTurn,
    lastDirectorRevision,
    stagnationTurns,
    ...(trajectoryNote === undefined ? {} : { trajectoryNote }),
    arcs,
    questCandidates,
    rejectedProposalsCount,
  };
}

export function validateNarrativeDirectorReferences(
  directorState: NarrativeDirectorState,
  game: GameDefinition,
  _sessionState: SessionState,
  questDefinitions: readonly { id: string }[] = [],
  worldMap?: WorldMap,
): string[] {
  const errors: string[] = [];
  const knownNpcIds = new Set(game.npcs.map((npc) => npc.id));
  const knownLocationIds = new Set(
    (worldMap ?? game.worldMap)?.locations.map((loc) => loc.id) ?? [],
  );
  const knownQuestIds = new Set([
    ...questDefinitions.map((quest) => quest.id),
    ...(game.questCatalog?.quests.map((quest) => quest.id) ?? []),
  ]);

  const checkNpc = (npcId: string, label: string) => {
    if (!knownNpcIds.has(npcId)) {
      errors.push(`${label}: unknown NPC "${npcId}".`);
    }
  };

  for (const arc of directorState.arcs) {
    for (const thread of arc.unresolvedThreads) {
      for (const npcId of thread.relatedNpcIds) {
        checkNpc(npcId, `arc(${arc.id}).thread(${thread.id})`);
      }
      for (const questId of thread.relatedQuestIds) {
        if (!knownQuestIds.has(questId)) {
          errors.push(
            `arc(${arc.id}).thread(${thread.id}): unknown quest "${questId}".`,
          );
        }
      }
    }
    for (const beat of arc.candidateBeats) {
      for (const npcId of beat.requiredNpcIds) {
        checkNpc(npcId, `arc(${arc.id}).beat(${beat.id})`);
      }
      for (const locId of beat.requiredLocationIds) {
        if (!knownLocationIds.has(locId)) {
          errors.push(
            `arc(${arc.id}).beat(${beat.id}): unknown location "${locId}".`,
          );
        }
      }
      for (const actorId of beat.knownBy) {
        if (actorId === "player") continue;
        checkNpc(actorId, `arc(${arc.id}).beat(${beat.id}).knownBy`);
      }
    }
    for (const agenda of arc.npcAgendas) {
      checkNpc(agenda.npcId, `arc(${arc.id}).agenda(${agenda.npcId})`);
    }
  }
  for (const cand of directorState.questCandidates) {
    if (cand.issuerNpcId !== undefined) {
      checkNpc(cand.issuerNpcId, `questCandidate(${cand.id}).issuerNpcId`);
    }
    for (const locId of cand.relatedLocationIds) {
      if (!knownLocationIds.has(locId)) {
        errors.push(`questCandidate(${cand.id}): unknown location "${locId}".`);
      }
    }
  }
  return errors;
}

const DEVIATION_ACTION_PATTERN =
  /\b(?:betray|double[- ]cross|switch\s+sides?|change\s+allegiance|abandon\s+(?:the\s+)?(?:mission|quest|gang|pact)|turn\s+myself\s+in|redeem|redemption|defect|go\s+rogue|stay\s+neutral|remain\s+neutral|neither\s+side|refuse\s+both|walk\s+away\s+from\s+both|forge\s+my\s+own\s+path|independent\s+path|stay\s+out\s+of\s+(?:their|the)\s+(?:feud|war|conflict)|khianat|berkhianat|berpindah\s+pihak|menyerahkan\s+diri|bertobat|tinggalkan\s+misi|tetap\s+netral|tolak\s+keduanya|jalan\s+sendiri|tidak\s+memihak)\b/iu;

function maxRelationshipSwing(
  previous: SessionState,
  next: SessionState,
): { maxAbsDelta: number; minSignedDelta: number; crossedZero: boolean } {
  let maxAbsDelta = 0;
  let minSignedDelta = 0;
  let crossedZero = false;
  const prevByNpc = new Map(
    previous.relationships.map((entry) => [entry.npcId, entry.values]),
  );
  for (const rel of next.relationships) {
    const prior = prevByNpc.get(rel.npcId) ?? {};
    for (const [metricId, nextVal] of Object.entries(rel.values)) {
      const prevVal = prior[metricId] ?? 0;
      const delta = nextVal - prevVal;
      maxAbsDelta = Math.max(maxAbsDelta, Math.abs(delta));
      minSignedDelta = Math.min(minSignedDelta, delta);
      if ((prevVal > 0 && nextVal < 0) || (prevVal < 0 && nextVal > 0)) {
        crossedZero = true;
      }
    }
  }
  return { maxAbsDelta, minSignedDelta, crossedZero };
}

function questStatusChanged(
  previous: QuestSessionState | undefined,
  next: QuestSessionState | undefined,
): {
  changed: boolean;
  critical: boolean;
  deviation: boolean;
} {
  if (!previous || !next)
    return { changed: false, critical: false, deviation: false };
  const prevMap = new Map(
    previous.progress.map((entry) => [entry.questId, entry.status]),
  );
  let changed = false;
  let critical = false;
  let deviation = false;
  for (const entry of next.progress) {
    const oldStatus = prevMap.get(entry.questId);
    if (oldStatus !== entry.status) {
      changed = true;
      if (
        entry.status === "completed" ||
        entry.status === "failed" ||
        entry.status === "abandoned" ||
        entry.status === "active"
      ) {
        critical = true;
      }
      if (entry.status === "abandoned") {
        deviation = true;
      }
    }
  }
  return { changed, critical, deviation };
}

export function evaluateDirectorTrigger(input: {
  state: NarrativeDirectorState;
  turnCount: number;
  previousState: SessionState;
  nextState: SessionState;
  questEvents: readonly QuestEventRecord[];
  previousQuestState?: QuestSessionState;
  nextQuestState?: QuestSessionState;
  playerAction: string;
}): {
  shouldRun: boolean;
  reason: DirectorTriggerReason | "routine_turn" | "cooldown";
  nextStagnationTurns: number;
} {
  const {
    state,
    turnCount,
    previousState,
    nextState,
    questEvents,
    previousQuestState,
    nextQuestState,
    playerAction,
  } = input;

  const questDelta = questStatusChanged(previousQuestState, nextQuestState);
  const hasProposalOrCommand = questEvents.some(
    (event) => event.type === "proposal" || event.type === "command",
  );
  const hasSwitchOrAbandon = questEvents.some(
    (event) =>
      event.type === "command" &&
      (event.command.type === "switch_side" ||
        event.command.type === "abandon"),
  );
  const hasLifecycleChange = questEvents.some(
    (event) => event.type === "npc_lifecycle_changed",
  );

  const relSwing = maxRelationshipSwing(previousState, nextState);
  const flagChanged = Object.keys({
    ...(previousState.world.flags ?? {}),
    ...(nextState.world.flags ?? {}),
  }).some(
    (flagId) =>
      previousState.world.flags?.[flagId] !== nextState.world.flags?.[flagId],
  );
  const locationChanged =
    previousState.world.locationId !== nextState.world.locationId ||
    previousState.world.location !== nextState.world.location;
  const newFactsCount = Math.max(
    0,
    nextState.facts.length - previousState.facts.length,
  );
  const actionIndicatesDeviation = DEVIATION_ACTION_PATTERN.test(playerAction);

  let candidateReason: DirectorTriggerReason | undefined;
  let criticalBypassCooldown = false;

  if (
    hasSwitchOrAbandon ||
    questDelta.deviation ||
    relSwing.crossedZero ||
    relSwing.minSignedDelta <= -15 ||
    actionIndicatesDeviation
  ) {
    candidateReason = "player_deviation";
    criticalBypassCooldown = true;
  } else if (questDelta.changed || hasProposalOrCommand) {
    candidateReason = "quest_transition";
    criticalBypassCooldown = questDelta.critical;
  } else if (
    hasLifecycleChange ||
    flagChanged ||
    relSwing.maxAbsDelta >= 15 ||
    newFactsCount >= 2 ||
    (locationChanged && newFactsCount >= 1)
  ) {
    candidateReason = "major_world_change";
    criticalBypassCooldown = hasLifecycleChange;
  }

  if (candidateReason === undefined) {
    const nextStagnation = state.stagnationTurns + 1;
    if (nextStagnation < DIRECTOR_STAGNATION_THRESHOLD) {
      return {
        shouldRun: false,
        reason: "routine_turn",
        nextStagnationTurns: nextStagnation,
      };
    }
    const withinCooldown =
      state.lastDirectorTurn > 0 &&
      turnCount - state.lastDirectorTurn < DIRECTOR_MIN_COOLDOWN_TURNS;
    if (withinCooldown) {
      return {
        shouldRun: false,
        reason: "cooldown",
        nextStagnationTurns: nextStagnation,
      };
    }
    return {
      shouldRun: true,
      reason: "stagnation",
      nextStagnationTurns: 0,
    };
  }

  const sameTurn =
    state.lastDirectorTurn > 0 && turnCount <= state.lastDirectorTurn;
  const withinCooldown =
    state.lastDirectorTurn > 0 &&
    turnCount - state.lastDirectorTurn < DIRECTOR_MIN_COOLDOWN_TURNS;
  if (
    (sameTurn && !hasSwitchOrAbandon) ||
    (withinCooldown && !criticalBypassCooldown)
  ) {
    return {
      shouldRun: false,
      reason: "cooldown",
      nextStagnationTurns: 0,
    };
  }

  return {
    shouldRun: true,
    reason: candidateReason,
    nextStagnationTurns: 0,
  };
}

export function validateAndApplyDirectorProposal(input: {
  current: NarrativeDirectorState;
  proposal: unknown;
  game: GameDefinition;
  sessionState: SessionState;
  worldMap?: WorldMap;
  questState: QuestSessionState;
  turnCount: number;
  triggerReason: DirectorTriggerReason;
  runId: string;
  revision: number;
}): {
  nextState: NarrativeDirectorState;
  acceptedCount: number;
  rejectedCount: number;
  rejectionReasons: string[];
} {
  const rejectionReasons: string[] = [];
  let acceptedCount = 0;
  let rejectedCount = 0;

  const reject = (reason: string) => {
    rejectedCount += 1;
    rejectionReasons.push(reason);
  };

  let parsed: DirectorProposal;
  try {
    assertNoDangerousKeysDeep(input.proposal);
    parsed = DirectorProposalSchema.parse(input.proposal);
  } catch (error) {
    reject(
      `Invalid director proposal schema: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {
      nextState: {
        ...input.current,
        lastEvaluatedTurn: Math.max(
          input.current.lastEvaluatedTurn,
          input.turnCount,
        ),
        rejectedProposalsCount:
          input.current.rejectedProposalsCount + rejectedCount,
      },
      acceptedCount: 0,
      rejectedCount,
      rejectionReasons,
    };
  }

  const knownNpcIds = new Set(input.game.npcs.map((npc) => npc.id));
  const deadNpcIds = new Set(
    Object.entries(input.sessionState.world.npcLifecycle ?? {})
      .filter(([, status]) => status === "dead")
      .map(([id]) => id),
  );
  const knownLocationIds = new Set(
    (input.worldMap ?? input.game.worldMap)?.locations.map((loc) => loc.id) ??
      [],
  );
  const knownQuestIds = new Set([
    ...input.questState.definitions.map((quest) => quest.id),
    ...(input.game.questCatalog?.quests.map((quest) => quest.id) ?? []),
  ]);

  const validateLivingNpc = (npcId: string, context: string): boolean => {
    if (!knownNpcIds.has(npcId)) {
      reject(`${context}: unknown NPC "${npcId}".`);
      return false;
    }
    if (deadNpcIds.has(npcId)) {
      reject(`${context}: NPC "${npcId}" is dead and cannot be used.`);
      return false;
    }
    return true;
  };

  const validateLocations = (
    locationIds: readonly string[],
    context: string,
  ): boolean => {
    for (const locId of locationIds) {
      if (!knownLocationIds.has(locId)) {
        reject(`${context}: unknown location "${locId}".`);
        return false;
      }
    }
    return true;
  };

  const validateQuests = (
    questIds: readonly string[],
    context: string,
  ): boolean => {
    for (const qId of questIds) {
      if (!knownQuestIds.has(qId)) {
        reject(`${context}: unknown quest "${qId}".`);
        return false;
      }
    }
    return true;
  };

  const PRIVACY_STOP_WORDS = new Set([
    "about",
    "after",
    "before",
    "could",
    "every",
    "harbor",
    "other",
    "should",
    "still",
    "their",
    "there",
    "these",
    "those",
    "under",
    "where",
    "which",
    "while",
    "would",
    "dengan",
    "untuk",
    "dalam",
    "tidak",
    "karena",
  ]);
  const extractDistinctiveTokens = (text: string): string[] =>
    [
      ...new Set(
        (
          text.match(/\b[A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b|\b[A-Z0-9]{6,}\b/gu) ??
          []
        ).map((tok) => tok.toLocaleLowerCase()),
      ),
    ].filter((tok) => tok.length >= 6);
  const extractContentTokens = (text: string): string[] => [
    ...new Set(
      (
        text
          .normalize("NFKC")
          .toLocaleLowerCase()
          .match(/[\p{L}\p{N}_-]+/gu) ?? []
      ).filter((tok) => tok.length >= 5 && !PRIVACY_STOP_WORDS.has(tok)),
    ),
  ];

  type PrivateSecretEntry = {
    label: string;
    idPattern?: RegExp;
    normalizedText: string;
    distinctiveTokens: string[];
    contentTokens: string[];
    minTokenOverlap: number;
    knownBy: Set<string>;
  };

  const privateSecrets: PrivateSecretEntry[] = input.sessionState.facts
    .filter((fact) => fact.visibility === "private")
    .map((fact) => {
      const contentTokens = extractContentTokens(fact.text);
      return {
        label: `private fact "${fact.id}"`,
        idPattern: new RegExp(
          `(^|[^A-Za-z0-9_:-])${fact.id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}([^A-Za-z0-9_:-]|$)`,
          "u",
        ),
        normalizedText: fact.text
          .replace(/\s+/gu, " ")
          .trim()
          .toLocaleLowerCase(),
        distinctiveTokens: extractDistinctiveTokens(fact.text),
        contentTokens,
        minTokenOverlap: Math.max(2, Math.ceil(contentTokens.length * 0.5)),
        knownBy: new Set(fact.knownBy),
      };
    });

  const addAgendaSecrets = (
    agenda: {
      npcId: string;
      motivation: string;
      currentPlan: string;
      pressure: string;
    },
    sourceLabel: string,
  ) => {
    for (const [field, value] of [
      ["motivation", agenda.motivation],
      ["currentPlan", agenda.currentPlan],
      ["pressure", agenda.pressure],
    ] as const) {
      const contentTokens = extractContentTokens(value);
      privateSecrets.push({
        label: `private agenda (${agenda.npcId}.${field}${sourceLabel})`,
        normalizedText: value.replace(/\s+/gu, " ").trim().toLocaleLowerCase(),
        distinctiveTokens: extractDistinctiveTokens(value),
        contentTokens,
        minTokenOverlap: Math.max(3, Math.ceil(contentTokens.length * 0.65)),
        knownBy: new Set([agenda.npcId]),
      });
    }
  };

  for (const arc of input.current.arcs) {
    for (const agenda of arc.npcAgendas) {
      addAgendaSecrets(agenda, "");
    }
  }
  for (const update of parsed.arcUpdates) {
    for (const agenda of update.agendaUpdates) {
      addAgendaSecrets(agenda, " proposal");
    }
  }
  for (const newArc of parsed.newArcs) {
    for (const agenda of newArc.npcAgendas) {
      addAgendaSecrets(agenda, " proposal");
    }
  }

  const checkFactPrivacy = (
    text: string,
    audience: "public" | readonly string[],
    context: string,
  ): boolean => {
    if (privateSecrets.length === 0) return true;
    const normalized = text.replace(/\s+/gu, " ").trim().toLocaleLowerCase();
    for (const secret of privateSecrets) {
      const mentionsId = secret.idPattern?.test(text) ?? false;
      const mentionsText =
        secret.normalizedText.length >= 6 &&
        normalized.includes(secret.normalizedText);
      const mentionsDistinctive = secret.distinctiveTokens.some((tok) =>
        normalized.includes(tok),
      );
      const mentionsTokenOverlap =
        secret.contentTokens.length >= secret.minTokenOverlap &&
        secret.contentTokens.filter((tok) => normalized.includes(tok)).length >=
          secret.minTokenOverlap;
      if (
        !mentionsId &&
        !mentionsText &&
        !mentionsDistinctive &&
        !mentionsTokenOverlap
      ) {
        continue;
      }
      if (audience === "public") {
        reject(`${context}: leaks ${secret.label} into public scope.`);
        return false;
      }
      if (
        audience.length === 0 ||
        audience.some((actorId) => !secret.knownBy.has(actorId))
      ) {
        reject(`${context}: leaks ${secret.label} to unauthorized audience.`);
        return false;
      }
    }
    return true;
  };

  const hasDependencyCycle = (beats: readonly NarrativeBeat[]): boolean => {
    const byId = new Map(beats.map((b) => [b.id, b]));
    const state = new Map<string, 1 | 2>();
    const visit = (id: string): boolean => {
      const cur = state.get(id);
      if (cur === 1) return true;
      if (cur === 2) return false;
      state.set(id, 1);
      const node = byId.get(id);
      if (node) {
        for (const dep of node.dependencies) {
          if (byId.has(dep) && visit(dep)) return true;
        }
      }
      state.set(id, 2);
      return false;
    };
    for (const beat of beats) {
      if (visit(beat.id)) return true;
    }
    return false;
  };

  const arcs: NarrativeArc[] = structuredClone(input.current.arcs);
  // Auto-prune stale agendas belonging to NPCs that died since the previous Director run
  for (const arc of arcs) {
    if (arc.status === "active" || arc.status === "dormant") {
      arc.npcAgendas = arc.npcAgendas.filter(
        (agenda) => !deadNpcIds.has(agenda.npcId),
      );
    }
  }
  const arcById = new Map(arcs.map((arc) => [arc.id, arc]));

  const validateThread = (
    raw: z.infer<typeof ProposalThreadSchema>,
    existing: NarrativeThread | undefined,
    context: string,
  ): NarrativeThread | undefined => {
    if (
      existing &&
      (existing.status === "resolved" || existing.status === "superseded")
    ) {
      if (raw.status === "open") {
        reject(
          `${context}: cannot reopen historical ${existing.status} thread "${raw.id}".`,
        );
        return undefined;
      }
      if (raw.status !== existing.status) {
        reject(
          `${context}: cannot change terminal ${existing.status} thread "${raw.id}" to "${raw.status}".`,
        );
        return undefined;
      }
      if (raw.summary !== existing.summary) {
        reject(
          `${context}: cannot rewrite summary of ${existing.status} thread "${raw.id}".`,
        );
        return undefined;
      }
    }
    const isTerminal = raw.status === "resolved" || raw.status === "superseded";
    const existingNpcSet = new Set(existing?.relatedNpcIds ?? []);
    if (
      !raw.relatedNpcIds.every((id) => {
        if (
          isTerminal &&
          existing &&
          existingNpcSet.has(id) &&
          knownNpcIds.has(id)
        ) {
          return true;
        }
        return validateLivingNpc(id, context);
      })
    ) {
      return undefined;
    }
    if (!validateQuests(raw.relatedQuestIds, context)) {
      return undefined;
    }
    if (!checkFactPrivacy(raw.summary, "public", context)) {
      return undefined;
    }
    return {
      id: raw.id,
      summary: raw.summary,
      status: raw.status,
      relatedNpcIds: [...new Set(raw.relatedNpcIds)],
      relatedQuestIds: [...new Set(raw.relatedQuestIds)],
      openedAtTurn: existing ? existing.openedAtTurn : input.turnCount,
      ...(isTerminal
        ? {
            resolvedAtTurn: existing?.resolvedAtTurn ?? input.turnCount,
          }
        : {}),
    };
  };

  const sameNormalizedList = (a: readonly string[], b: readonly string[]) => {
    if (a.length !== b.length) return false;
    return a.every((val, idx) => val === b[idx]);
  };

  const validateBeat = (
    raw: z.infer<typeof ProposalBeatSchema>,
    existing: NarrativeBeat | undefined,
    validDepIds: ReadonlySet<string>,
    context: string,
  ): NarrativeBeat | undefined => {
    const normalizedReqNpcs = [...new Set(raw.requiredNpcIds)];
    const normalizedReqLocs = [...new Set(raw.requiredLocationIds)];
    const normalizedDeps = [...new Set(raw.dependencies)];
    const normalizedKnownBy = [...new Set(raw.knownBy)].sort();
    if (
      existing &&
      (existing.status === "realized" || existing.status === "discarded")
    ) {
      const unchanged =
        raw.status === existing.status &&
        raw.summary === existing.summary &&
        raw.triggerHint === existing.triggerHint &&
        raw.visibility === existing.visibility &&
        sameNormalizedList(normalizedReqNpcs, existing.requiredNpcIds) &&
        sameNormalizedList(normalizedReqLocs, existing.requiredLocationIds) &&
        sameNormalizedList(normalizedDeps, existing.dependencies) &&
        sameNormalizedList(normalizedKnownBy, existing.knownBy);
      if (!unchanged) {
        reject(
          `${context}: cannot modify historical ${existing.status} beat "${raw.id}".`,
        );
        return undefined;
      }
      return existing;
    }
    const existingBeatReqNpcSet = new Set(existing?.requiredNpcIds ?? []);
    const existingBeatKnownBySet = new Set(existing?.knownBy ?? []);
    const allowExistingDeadOnDiscard = (
      id: string,
      existingSet: ReadonlySet<string>,
    ): boolean =>
      raw.status === "discarded" &&
      existing !== undefined &&
      existingSet.has(id) &&
      knownNpcIds.has(id);

    if (
      !normalizedReqNpcs.every(
        (id) =>
          allowExistingDeadOnDiscard(id, existingBeatReqNpcSet) ||
          validateLivingNpc(id, context),
      )
    ) {
      return undefined;
    }
    if (!validateLocations(normalizedReqLocs, context)) {
      return undefined;
    }
    if (
      !normalizedKnownBy.every(
        (actorId) =>
          actorId === "player" ||
          allowExistingDeadOnDiscard(actorId, existingBeatKnownBySet) ||
          validateLivingNpc(actorId, `${context}.knownBy`),
      )
    ) {
      return undefined;
    }
    if (raw.visibility === "private" && normalizedKnownBy.length === 0) {
      reject(`${context}: private beat must specify knownBy.`);
      return undefined;
    }
    for (const dep of normalizedDeps) {
      if (dep === raw.id) {
        reject(`${context}: beat cannot depend on itself ("${dep}").`);
        return undefined;
      }
      if (!validDepIds.has(dep)) {
        reject(`${context}: unknown beat dependency "${dep}".`);
        return undefined;
      }
    }
    const audience = raw.visibility === "public" ? "public" : normalizedKnownBy;
    if (
      !checkFactPrivacy(raw.summary, audience, context) ||
      !checkFactPrivacy(raw.triggerHint, audience, context)
    ) {
      return undefined;
    }
    return {
      id: raw.id,
      summary: raw.summary,
      triggerHint: raw.triggerHint,
      status: raw.status,
      requiredNpcIds: normalizedReqNpcs,
      requiredLocationIds: normalizedReqLocs,
      dependencies: normalizedDeps,
      visibility: raw.visibility,
      knownBy: normalizedKnownBy,
    };
  };

  const pruneBeatsWithBrokenDeps = (
    beats: NarrativeBeat[],
    protectedIds: ReadonlySet<string>,
    staticValidIds: ReadonlySet<string>,
    arcContext: string,
  ): NarrativeBeat[] => {
    let current = [...beats];
    let changed = true;
    while (changed) {
      changed = false;
      const availableIds = new Set([
        ...staticValidIds,
        ...current.map((b) => b.id),
      ]);
      const next: NarrativeBeat[] = [];
      for (const beat of current) {
        if (protectedIds.has(beat.id)) {
          next.push(beat);
          continue;
        }
        const missingDep = beat.dependencies.find(
          (dep) => !availableIds.has(dep),
        );
        if (missingDep !== undefined) {
          reject(
            `${arcContext}.beat(${beat.id}): dependency "${missingDep}" was rejected or missing.`,
          );
          changed = true;
          continue;
        }
        next.push(beat);
      }
      current = next;
    }
    return current;
  };

  const validateAgenda = (
    raw: z.infer<typeof ProposalAgendaSchema>,
    context: string,
  ): NarrativeNpcAgenda | undefined => {
    if (!validateLivingNpc(raw.npcId, context)) {
      return undefined;
    }
    const audience = [raw.npcId];
    if (
      !checkFactPrivacy(raw.motivation, audience, context) ||
      !checkFactPrivacy(raw.currentPlan, audience, context) ||
      !checkFactPrivacy(raw.pressure, audience, context)
    ) {
      return undefined;
    }
    return {
      npcId: raw.npcId,
      motivation: raw.motivation,
      currentPlan: raw.currentPlan,
      pressure: raw.pressure,
      visibility: "private",
      knownBy: [raw.npcId],
    };
  };

  // Apply arc updates first so transitions to resolved/abandoned/dormant free active slots
  for (const update of parsed.arcUpdates) {
    const existing = arcById.get(update.arcId);
    if (!existing) {
      reject(`arcUpdate: unknown arc "${update.arcId}".`);
      continue;
    }
    if (existing.status === "resolved" || existing.status === "abandoned") {
      reject(
        `arcUpdate(${update.arcId}): cannot modify historical ${existing.status} arc; create a new arc instead.`,
      );
      continue;
    }
    const nextStatus = update.status ?? existing.status;
    if (nextStatus === "active" && existing.status !== "active") {
      const currentActive = arcs.filter((a) => a.status === "active").length;
      if (currentActive >= MAX_ACTIVE_ARCS) {
        reject(
          `arcUpdate(${update.arcId}): active arc limit (${MAX_ACTIVE_ARCS}) reached.`,
        );
        continue;
      }
    }
    let arcChanged = false;
    if (update.status !== null && update.status !== existing.status) {
      existing.status = update.status;
      arcChanged = true;
    }
    if (update.phase !== null && update.phase !== existing.phase) {
      if (PHASE_ORDER[update.phase] < PHASE_ORDER[existing.phase]) {
        reject(
          `arcUpdate(${update.arcId}): cannot regress phase from "${existing.phase}" to "${update.phase}".`,
        );
      } else {
        existing.phase = update.phase;
        arcChanged = true;
      }
    }
    if (update.conflict !== null && update.conflict !== existing.conflict) {
      if (
        checkFactPrivacy(
          update.conflict,
          "public",
          `arcUpdate(${update.arcId}).conflict`,
        )
      ) {
        existing.conflict = update.conflict;
        arcChanged = true;
      }
    }
    if (update.stakes !== null && update.stakes !== existing.stakes) {
      if (
        checkFactPrivacy(
          update.stakes,
          "public",
          `arcUpdate(${update.arcId}).stakes`,
        )
      ) {
        existing.stakes = update.stakes;
        arcChanged = true;
      }
    }
    if (update.pacing !== null && update.pacing !== existing.pacing) {
      existing.pacing = update.pacing;
      arcChanged = true;
    }

    for (const rawThread of update.threadUpdates) {
      const prior = existing.unresolvedThreads.find(
        (t) => t.id === rawThread.id,
      );
      if (
        !prior &&
        rawThread.status === "open" &&
        existing.unresolvedThreads.filter((t) => t.status === "open").length >=
          MAX_OPEN_THREADS_PER_ARC
      ) {
        reject(`arc(${existing.id}): open thread limit reached.`);
        continue;
      }
      const nextThread = validateThread(
        rawThread,
        prior,
        `arc(${existing.id}).thread(${rawThread.id})`,
      );
      if (!nextThread) continue;
      if (prior) {
        const idx = existing.unresolvedThreads.indexOf(prior);
        existing.unresolvedThreads[idx] = nextThread;
      } else {
        if (existing.unresolvedThreads.length >= MAX_TOTAL_THREADS_PER_ARC) {
          const pruneIdx = existing.unresolvedThreads.findIndex(
            (t) => t.status !== "open",
          );
          if (pruneIdx < 0) {
            reject(`arc(${existing.id}): total thread limit reached.`);
            continue;
          }
          existing.unresolvedThreads.splice(pruneIdx, 1);
        }
        existing.unresolvedThreads.push(nextThread);
      }
      arcChanged = true;
    }

    const staticArcDepIds = new Set<string>([
      ...knownQuestIds,
      ...existing.unresolvedThreads.map((t) => t.id),
    ]);
    const validArcDepIds = new Set<string>([
      ...staticArcDepIds,
      ...existing.candidateBeats.map((b) => b.id),
      ...update.beatUpdates.map((b) => b.id),
    ]);
    const existingBeatIds = new Set(existing.candidateBeats.map((b) => b.id));
    const updatedBeatsSnapshot = [...existing.candidateBeats];
    const changedBeatIds = new Set<string>();
    for (const rawBeat of update.beatUpdates) {
      const prior = updatedBeatsSnapshot.find((b) => b.id === rawBeat.id);
      if (!prior && updatedBeatsSnapshot.length >= MAX_BEATS_PER_ARC) {
        reject(`arc(${existing.id}): candidate beat limit reached.`);
        continue;
      }
      const nextBeat = validateBeat(
        rawBeat,
        prior,
        validArcDepIds,
        `arc(${existing.id}).beat(${rawBeat.id})`,
      );
      if (!nextBeat) continue;
      const candidateList = prior
        ? updatedBeatsSnapshot.map((b) => (b.id === prior.id ? nextBeat : b))
        : [...updatedBeatsSnapshot, nextBeat];
      if (hasDependencyCycle(candidateList)) {
        reject(
          `arc(${existing.id}).beat(${rawBeat.id}): cyclic beat dependencies are forbidden.`,
        );
        continue;
      }
      if (prior) {
        if (nextBeat !== prior) {
          const idx = updatedBeatsSnapshot.indexOf(prior);
          updatedBeatsSnapshot[idx] = nextBeat;
          changedBeatIds.add(nextBeat.id);
        }
      } else {
        updatedBeatsSnapshot.push(nextBeat);
        changedBeatIds.add(nextBeat.id);
      }
    }
    const prunedBeats = pruneBeatsWithBrokenDeps(
      updatedBeatsSnapshot,
      existingBeatIds,
      staticArcDepIds,
      `arc(${existing.id})`,
    );
    if (prunedBeats.some((b) => changedBeatIds.has(b.id))) {
      existing.candidateBeats = prunedBeats;
      arcChanged = true;
    }

    for (const rawAgenda of update.agendaUpdates) {
      const prior = existing.npcAgendas.find(
        (a) => a.npcId === rawAgenda.npcId,
      );
      if (!prior && existing.npcAgendas.length >= MAX_NPC_AGENDAS_PER_ARC) {
        reject(`arc(${existing.id}): npc agenda limit reached.`);
        continue;
      }
      const nextAgenda = validateAgenda(
        rawAgenda,
        `arc(${existing.id}).agenda(${rawAgenda.npcId})`,
      );
      if (!nextAgenda) continue;
      if (prior) {
        const idx = existing.npcAgendas.indexOf(prior);
        existing.npcAgendas[idx] = nextAgenda;
      } else {
        existing.npcAgendas.push(nextAgenda);
      }
      arcChanged = true;
    }

    if (arcChanged) {
      existing.provenance = {
        ...existing.provenance,
        updatedAtTurn: input.turnCount,
        triggerReason: input.triggerReason,
        runId: input.runId,
        revision: input.revision,
      };
      acceptedCount += 1;
    }
  }

  for (const rawArc of parsed.newArcs) {
    if (arcById.has(rawArc.id)) {
      reject(`newArc(${rawArc.id}): duplicate arc id.`);
      continue;
    }
    if (arcs.filter((a) => a.status === "active").length >= MAX_ACTIVE_ARCS) {
      reject(
        `newArc(${rawArc.id}): active arc limit (${MAX_ACTIVE_ARCS}) reached.`,
      );
      continue;
    }
    if (arcs.length >= MAX_TOTAL_ARCS) {
      let oldestTerminalIdx = -1;
      let oldestUpdatedTurn = Infinity;
      for (let i = 0; i < arcs.length; i += 1) {
        const candidateArc = arcs[i];
        if (
          candidateArc.status === "resolved" ||
          candidateArc.status === "abandoned"
        ) {
          if (candidateArc.provenance.updatedAtTurn < oldestUpdatedTurn) {
            oldestUpdatedTurn = candidateArc.provenance.updatedAtTurn;
            oldestTerminalIdx = i;
          }
        }
      }
      if (oldestTerminalIdx >= 0) {
        const [removed] = arcs.splice(oldestTerminalIdx, 1);
        arcById.delete(removed.id);
      } else {
        reject(
          `newArc(${rawArc.id}): total arc limit (${MAX_TOTAL_ARCS}) reached with no terminal arc to prune.`,
        );
        continue;
      }
    }
    if (
      !checkFactPrivacy(rawArc.title, "public", `newArc(${rawArc.id}).title`) ||
      !checkFactPrivacy(
        rawArc.conflict,
        "public",
        `newArc(${rawArc.id}).conflict`,
      ) ||
      !checkFactPrivacy(rawArc.stakes, "public", `newArc(${rawArc.id}).stakes`)
    ) {
      continue;
    }
    const threads: NarrativeThread[] = [];
    for (const rawThread of rawArc.threads) {
      if (
        rawThread.status === "open" &&
        threads.filter((t) => t.status === "open").length >=
          MAX_OPEN_THREADS_PER_ARC
      ) {
        reject(`newArc(${rawArc.id}): open thread limit reached.`);
        continue;
      }
      const validated = validateThread(
        rawThread,
        undefined,
        `newArc(${rawArc.id}).thread(${rawThread.id})`,
      );
      if (validated) threads.push(validated);
    }
    const staticNewArcDepIds = new Set<string>([
      ...knownQuestIds,
      ...threads.map((t) => t.id),
    ]);
    const validNewArcDepIds = new Set<string>([
      ...staticNewArcDepIds,
      ...rawArc.beats.map((b) => b.id),
    ]);
    const rawValidatedBeats: NarrativeBeat[] = [];
    for (const rawBeat of rawArc.beats) {
      if (rawValidatedBeats.length >= MAX_BEATS_PER_ARC) {
        reject(`newArc(${rawArc.id}): beat limit reached.`);
        continue;
      }
      const validated = validateBeat(
        rawBeat,
        undefined,
        validNewArcDepIds,
        `newArc(${rawArc.id}).beat(${rawBeat.id})`,
      );
      if (!validated) continue;
      if (hasDependencyCycle([...rawValidatedBeats, validated])) {
        reject(
          `newArc(${rawArc.id}).beat(${rawBeat.id}): cyclic beat dependencies are forbidden.`,
        );
        continue;
      }
      rawValidatedBeats.push(validated);
    }
    const beats = pruneBeatsWithBrokenDeps(
      rawValidatedBeats,
      new Set<string>(),
      staticNewArcDepIds,
      `newArc(${rawArc.id})`,
    );
    const agendas: NarrativeNpcAgenda[] = [];
    for (const rawAgenda of rawArc.npcAgendas) {
      if (agendas.length >= MAX_NPC_AGENDAS_PER_ARC) {
        reject(`newArc(${rawArc.id}): agenda limit reached.`);
        continue;
      }
      const validated = validateAgenda(
        rawAgenda,
        `newArc(${rawArc.id}).agenda(${rawAgenda.npcId})`,
      );
      if (validated) agendas.push(validated);
    }
    const arc: NarrativeArc = {
      id: rawArc.id,
      title: rawArc.title,
      status: "active",
      phase: rawArc.phase,
      conflict: rawArc.conflict,
      stakes: rawArc.stakes,
      pacing: rawArc.pacing,
      unresolvedThreads: threads,
      candidateBeats: beats,
      npcAgendas: agendas,
      provenance: {
        createdAtTurn: input.turnCount,
        updatedAtTurn: input.turnCount,
        triggerReason: input.triggerReason,
        runId: input.runId,
        revision: input.revision,
      },
    };
    arcs.push(arc);
    arcById.set(arc.id, arc);
    acceptedCount += 1;
  }

  const questCandidates = structuredClone(input.current.questCandidates);
  for (const rawCandidate of parsed.questCandidates) {
    if (
      rawCandidate.issuerNpcId !== null &&
      !validateLivingNpc(
        rawCandidate.issuerNpcId,
        `questCandidate(${rawCandidate.id}).issuer`,
      )
    ) {
      continue;
    }
    if (
      !validateLocations(
        rawCandidate.relatedLocationIds,
        `questCandidate(${rawCandidate.id})`,
      )
    ) {
      continue;
    }
    const candidateAudience = rawCandidate.issuerNpcId
      ? [rawCandidate.issuerNpcId, "player"]
      : "public";
    if (
      !checkFactPrivacy(
        `${rawCandidate.title} ${rawCandidate.summary} ${rawCandidate.triggerHint}`,
        candidateAudience,
        `questCandidate(${rawCandidate.id})`,
      )
    ) {
      continue;
    }
    const existingIdx = questCandidates.findIndex(
      (entry) => entry.id === rawCandidate.id,
    );
    if (existingIdx < 0) {
      if (knownQuestIds.has(rawCandidate.id)) {
        reject(
          `questCandidate(${rawCandidate.id}): id conflicts with an existing quest.`,
        );
        continue;
      }
      const proposedCount = questCandidates.filter(
        (entry) => entry.status === "proposed",
      ).length;
      if (
        rawCandidate.status === "proposed" &&
        proposedCount >= MAX_DIRECTOR_QUEST_CANDIDATES
      ) {
        reject(
          `questCandidate(${rawCandidate.id}): active candidate limit reached.`,
        );
        continue;
      }
      questCandidates.push({
        id: rawCandidate.id,
        title: rawCandidate.title,
        summary: rawCandidate.summary,
        ...(rawCandidate.issuerNpcId === null
          ? {}
          : { issuerNpcId: rawCandidate.issuerNpcId }),
        relatedLocationIds: [...new Set(rawCandidate.relatedLocationIds)],
        triggerHint: rawCandidate.triggerHint,
        status: rawCandidate.status,
        createdAtTurn: input.turnCount,
        updatedAtTurn: input.turnCount,
      });
      acceptedCount += 1;
    } else {
      const existingCandidate = questCandidates[existingIdx];
      const normalizedRelLocs = [...new Set(rawCandidate.relatedLocationIds)];
      const nextIssuer =
        rawCandidate.issuerNpcId === null
          ? undefined
          : rawCandidate.issuerNpcId;
      if (
        existingCandidate.status === "promoted" ||
        existingCandidate.status === "discarded"
      ) {
        const unchanged =
          rawCandidate.status === existingCandidate.status &&
          rawCandidate.title === existingCandidate.title &&
          rawCandidate.summary === existingCandidate.summary &&
          rawCandidate.triggerHint === existingCandidate.triggerHint &&
          nextIssuer === existingCandidate.issuerNpcId &&
          sameNormalizedList(
            normalizedRelLocs,
            existingCandidate.relatedLocationIds,
          );
        if (!unchanged) {
          reject(
            `questCandidate(${rawCandidate.id}): cannot modify terminal ${existingCandidate.status} candidate.`,
          );
        }
        continue;
      }
      questCandidates[existingIdx] = {
        id: rawCandidate.id,
        title: rawCandidate.title,
        summary: rawCandidate.summary,
        ...(nextIssuer === undefined ? {} : { issuerNpcId: nextIssuer }),
        relatedLocationIds: normalizedRelLocs,
        triggerHint: rawCandidate.triggerHint,
        status: rawCandidate.status,
        createdAtTurn: existingCandidate.createdAtTurn ?? input.turnCount,
        updatedAtTurn: input.turnCount,
      };
      acceptedCount += 1;
    }
  }

  let trajectoryNote = input.current.trajectoryNote;
  if (parsed.trajectoryNote !== null) {
    if (checkFactPrivacy(parsed.trajectoryNote, "public", "trajectoryNote")) {
      trajectoryNote = parsed.trajectoryNote;
      acceptedCount += 1;
    }
  }

  return {
    nextState: {
      version: NARRATIVE_DIRECTOR_VERSION,
      sessionId: input.current.sessionId,
      lastEvaluatedTurn: Math.max(
        input.current.lastEvaluatedTurn,
        input.turnCount,
      ),
      lastDirectorTurn: input.turnCount,
      lastDirectorRevision: input.revision,
      stagnationTurns: 0,
      ...(trajectoryNote === undefined ? {} : { trajectoryNote }),
      arcs,
      questCandidates: questCandidates.slice(
        -MAX_DIRECTOR_QUEST_CANDIDATES * 3,
      ),
      rejectedProposalsCount:
        input.current.rejectedProposalsCount + rejectedCount,
    },
    acceptedCount,
    rejectedCount,
    rejectionReasons,
  };
}

export function selectDirectorGuidance(input: {
  directorState: NarrativeDirectorState;
  sessionState: SessionState;
  locationId?: string;
  participantNpcIds: readonly string[];
  principalNpcId?: string;
  activeQuestIds?: readonly string[];
  completedQuestIds?: readonly string[];
  playerAction: string;
}): DirectorGuidance | undefined {
  const {
    directorState,
    sessionState,
    locationId,
    participantNpcIds,
    principalNpcId,
    activeQuestIds = [],
    completedQuestIds = [],
    playerAction,
  } = input;
  const activeArcs = directorState.arcs.filter(
    (arc) => arc.status === "active",
  );
  const audience = principalNpcId ?? "player";
  const deadNpcIds = new Set(
    Object.entries(sessionState.world.npcLifecycle ?? {})
      .filter(([, status]) => status === "dead")
      .map(([id]) => id),
  );
  const participantSet = new Set(participantNpcIds);
  const activeQuestSet = new Set(activeQuestIds);
  const completedQuestSet = new Set(completedQuestIds);
  const STOP_WORDS = new Set([
    "the",
    "and",
    "for",
    "with",
    "that",
    "this",
    "from",
    "into",
    "about",
    "have",
    "has",
    "was",
    "were",
    "are",
    "not",
    "but",
    "you",
    "your",
    "yang",
    "dan",
    "dari",
    "untuk",
    "dengan",
    "pada",
    "atau",
    "ini",
    "itu",
    "tidak",
    "akan",
  ]);
  const actionTokens = [
    ...new Set(
      (
        playerAction
          .normalize("NFKC")
          .toLocaleLowerCase()
          .match(/[\p{L}\p{N}_-]+/gu) ?? []
      ).filter((t) => t.length >= 4 && !STOP_WORDS.has(t)),
    ),
  ];
  const matchesActionText = (text: string): boolean => {
    if (actionTokens.length === 0) return false;
    const lower = text.toLocaleLowerCase();
    return actionTokens.some((tok) => lower.includes(tok));
  };

  const PACING_PRIORITY: Record<NarrativePacing, number> = {
    urgent: 0,
    steady: 1,
    slow: 2,
  };
  const PACING_LIMITS: Record<
    NarrativePacing,
    { maxBeats: number; maxThreads: number }
  > = {
    urgent: { maxBeats: 3, maxThreads: MAX_OPEN_THREADS_PER_ARC },
    steady: { maxBeats: 2, maxThreads: 3 },
    slow: { maxBeats: 1, maxThreads: 2 },
  };

  const guidedArcs: DirectorGuidanceArc[] = [];
  for (const arc of activeArcs) {
    const pacingCap = PACING_LIMITS[arc.pacing];
    const realizedBeatIds = new Set(
      arc.candidateBeats
        .filter((b) => b.status === "realized")
        .map((b) => b.id),
    );
    const resolvedThreadIds = new Set(
      arc.unresolvedThreads
        .filter((t) => t.status === "resolved")
        .map((t) => t.id),
    );

    const candidateBeats = arc.candidateBeats
      .filter((beat) => {
        if (beat.status === "realized" || beat.status === "discarded") {
          return false;
        }
        if (beat.requiredNpcIds.some((id) => deadNpcIds.has(id))) {
          return false;
        }
        if (beat.visibility === "private" && !beat.knownBy.includes(audience)) {
          return false;
        }
        if (
          beat.dependencies.some(
            (dep) =>
              !realizedBeatIds.has(dep) &&
              !resolvedThreadIds.has(dep) &&
              !completedQuestSet.has(dep),
          )
        ) {
          return false;
        }
        const locationMatch =
          beat.requiredLocationIds.length === 0 ||
          (locationId !== undefined &&
            beat.requiredLocationIds.includes(locationId));
        const npcMatch =
          beat.requiredNpcIds.length === 0 ||
          beat.requiredNpcIds.every((id) => participantSet.has(id));
        return locationMatch && npcMatch;
      })
      .slice(0, pacingCap.maxBeats)
      .map((beat) => ({
        id: beat.id,
        summary: beat.summary,
        triggerHint: beat.triggerHint,
        visibility: beat.visibility,
      }));

    // Strict per-NPC privacy boundary: only the current principal NPC sees its own private agenda.
    // Player-narrator scope (principalNpcId === undefined) never sees any NPC private agenda.
    const ownAgenda = principalNpcId
      ? arc.npcAgendas.find(
          (agenda) =>
            agenda.npcId === principalNpcId &&
            !deadNpcIds.has(agenda.npcId) &&
            agenda.knownBy.length === 1 &&
            agenda.knownBy[0] === principalNpcId,
        )
      : undefined;

    const openThreads = arc.unresolvedThreads
      .filter((thread) => {
        if (thread.status !== "open") return false;
        if (!thread.relatedNpcIds.every((id) => !deadNpcIds.has(id))) {
          return false;
        }
        const npcRelevant =
          thread.relatedNpcIds.length > 0 &&
          thread.relatedNpcIds.some((id) => participantSet.has(id));
        const questRelevant =
          thread.relatedQuestIds.length > 0 &&
          thread.relatedQuestIds.some((qId) => activeQuestSet.has(qId));
        const actionRelevant =
          matchesActionText(thread.summary) || matchesActionText(arc.title);
        const sceneBoundGeneral =
          thread.relatedNpcIds.length === 0 &&
          thread.relatedQuestIds.length === 0 &&
          (candidateBeats.length > 0 || ownAgenda !== undefined);
        return (
          npcRelevant || questRelevant || actionRelevant || sceneBoundGeneral
        );
      })
      .slice(0, pacingCap.maxThreads)
      .map((thread) => ({ id: thread.id, summary: thread.summary }));

    if (
      openThreads.length > 0 ||
      candidateBeats.length > 0 ||
      ownAgenda !== undefined
    ) {
      guidedArcs.push({
        id: arc.id,
        title: arc.title,
        phase: arc.phase,
        conflict: arc.conflict,
        stakes: arc.stakes,
        pacing: arc.pacing,
        openThreads,
        candidateBeats,
        ...(ownAgenda
          ? {
              npcAgenda: {
                npcId: ownAgenda.npcId,
                motivation: ownAgenda.motivation,
                currentPlan: ownAgenda.currentPlan,
                pressure: ownAgenda.pressure,
              },
            }
          : {}),
      });
    }
  }
  guidedArcs.sort(
    (a, b) => PACING_PRIORITY[a.pacing] - PACING_PRIORITY[b.pacing],
  );

  const questCandidates = directorState.questCandidates
    .filter(
      (cand) =>
        cand.status === "proposed" &&
        (cand.issuerNpcId === undefined ||
          (!deadNpcIds.has(cand.issuerNpcId) &&
            participantSet.has(cand.issuerNpcId))) &&
        (cand.relatedLocationIds.length === 0 ||
          (locationId !== undefined &&
            cand.relatedLocationIds.includes(locationId))),
    )
    .slice(0, 2)
    .map((cand) => ({
      id: cand.id,
      title: cand.title,
      summary: cand.summary,
      triggerHint: cand.triggerHint,
      ...(cand.issuerNpcId ? { issuerNpcId: cand.issuerNpcId } : {}),
    }));

  if (guidedArcs.length === 0 && questCandidates.length === 0) {
    return undefined;
  }

  return {
    uncommittedGuidance: true,
    ...(directorState.trajectoryNote
      ? { trajectoryNote: directorState.trajectoryNote }
      : {}),
    arcs: guidedArcs.slice(0, MAX_ACTIVE_ARCS),
    questCandidates,
  };
}

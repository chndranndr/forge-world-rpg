import { z } from "zod";

import type {
  CheckRecord,
  ContextTelemetry,
  GameSession,
  LoreEntry,
  Message,
  NpcDefinition,
  ProviderId,
  StorySummary,
  WorldMap,
} from "../../shared/types.js";
import type { EffectContext } from "../../shared/engine.js";
import { sceneParticipants } from "../../shared/world.js";
import type { MovementCandidate } from "../../shared/world.js";
import { normalizeNarratorSystemPrompt } from "../../shared/narrator-prompt.js";
import { NarratorResponseSchema } from "../../shared/narrator-response.js";
import type { DirectorGuidance } from "../../shared/narrative-director.js";
import type { MemoryWakeEntry } from "../../shared/optmem.js";
import { storySeedContext, type StorySeed } from "../../shared/story-seed.js";

export type NarratorRunKind = "turn" | "opening" | "choices";

export type TokenEstimate = { approximateTokens: number; method: string };

export const KNOWLEDGE_FORMAT = "fworld-knowledge-v1";

export const MAX_CONTEXT_CHARS = 512_000;
export const MAX_CONTEXT_TOKENS = 128_000;
export const MAX_ACTION_CHARS = 8_000;
export const MAX_RECENT_MESSAGES = 24;
export const MAX_REPAIR_TEXT_CHARS = 8_000;
const MAX_RELATIONSHIP_CATALOG = 64;
/**
 * World flags shown to the narrator. Flags in `requiredFlagIds` are always
 * shown, even past this limit; other flags fill the remaining slots in
 * insertion order. If required flags make the mandatory context too large,
 * the turn fails with NarratorContextError instead of dropping them.
 */
export const MAX_WORLD_FLAGS = 64;

export type ContextSectionName =
  | "npcProfiles"
  | "npcIdentities"
  | "relationships"
  | "inventory"
  | "facts"
  | "npcKnowledge"
  | "summaries"
  | "directorGuidance"
  | "lore"
  | "history";

/**
 * Narrator context allocation policy.
 *
 * Mandatory context (game rules, scenario, player, canonical state, scene,
 * required quest flags and facts, the player action) is assembled first and is
 * never trimmed: if it exceeds `maxContextChars` or `maxContextTokens`, the
 * turn fails with NarratorContextError. Optional sections are then added in
 * this priority order, each up to its `sectionChars` budget and only while the
 * whole context stays within the totals: npcProfiles, npcIdentities,
 * relationships, inventory, facts, npcKnowledge, summaries, directorGuidance,
 * lore, history. Recent dialogue is limited to `maxRecentMessages` messages.
 * Optional world flags fill up to `maxWorldFlags` slots after required ones.
 *
 * Override per server with the FWORLD_CONTEXT_POLICY environment variable, a
 * JSON object with any subset of these keys (see parseContextPolicy).
 */
export interface ContextPolicy {
  maxContextChars: number;
  maxContextTokens: number;
  maxRecentMessages: number;
  maxWorldFlags: number;
  sectionChars: Record<ContextSectionName, number>;
}

export const DEFAULT_CONTEXT_POLICY: ContextPolicy = Object.freeze({
  maxContextChars: MAX_CONTEXT_CHARS,
  maxContextTokens: MAX_CONTEXT_TOKENS,
  maxRecentMessages: MAX_RECENT_MESSAGES,
  maxWorldFlags: MAX_WORLD_FLAGS,
  sectionChars: Object.freeze({
    npcProfiles: 4_500,
    npcIdentities: 1_200,
    relationships: 2_000,
    inventory: 1_800,
    facts: 1_800,
    npcKnowledge: 1_800,
    summaries: 2_000,
    directorGuidance: 1_600,
    lore: 2_600,
    history: 3_600,
  }),
});

const CONTEXT_POLICY_CEILINGS = {
  maxContextChars: 4_000_000,
  maxContextTokens: 2_000_000,
  maxRecentMessages: 200,
  maxWorldFlags: 4_096,
} as const;

export class ContextPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextPolicyError";
  }
}

function policyInteger(value: unknown, label: string, max: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > max
  ) {
    throw new ContextPolicyError(
      `${label} harus bilangan bulat antara 1 dan ${max}.`,
    );
  }
  return value;
}

/** Validate a partial override and merge it onto the defaults. */
export function parseContextPolicy(raw: unknown): ContextPolicy {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ContextPolicyError("Context policy harus berupa objek JSON.");
  }
  const input = raw as Record<string, unknown>;
  const topKeys = [...Object.keys(CONTEXT_POLICY_CEILINGS), "sectionChars"];
  for (const key of Object.keys(input)) {
    if (!topKeys.includes(key)) {
      throw new ContextPolicyError(
        `Kunci context policy tidak dikenal: ${key}.`,
      );
    }
  }
  const policy: ContextPolicy = {
    ...DEFAULT_CONTEXT_POLICY,
    sectionChars: { ...DEFAULT_CONTEXT_POLICY.sectionChars },
  };
  for (const key of Object.keys(CONTEXT_POLICY_CEILINGS) as Array<
    keyof typeof CONTEXT_POLICY_CEILINGS
  >) {
    if (input[key] !== undefined) {
      policy[key] = policyInteger(
        input[key],
        key,
        CONTEXT_POLICY_CEILINGS[key],
      );
    }
  }
  if (input.sectionChars !== undefined) {
    const sections = input.sectionChars;
    if (
      sections === null ||
      typeof sections !== "object" ||
      Array.isArray(sections)
    ) {
      throw new ContextPolicyError("sectionChars harus berupa objek.");
    }
    for (const [name, value] of Object.entries(sections)) {
      if (!Object.hasOwn(policy.sectionChars, name)) {
        throw new ContextPolicyError(`Section context tidak dikenal: ${name}.`);
      }
      policy.sectionChars[name as ContextSectionName] = policyInteger(
        value,
        `sectionChars.${name}`,
        policy.maxContextChars,
      );
    }
  }
  return policy;
}

/** Read FWORLD_CONTEXT_POLICY; unset or empty means the defaults. */
export function contextPolicyFromEnv(value: string | undefined): ContextPolicy {
  if (value === undefined || value.trim() === "") return DEFAULT_CONTEXT_POLICY;
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new ContextPolicyError(
      "FWORLD_CONTEXT_POLICY bukan JSON yang valid.",
    );
  }
  return parseContextPolicy(raw);
}

export interface QuestOption {
  id: string;
  title: string;
  status: "available" | "active";
}

/** Most quests listed for narrative accept/abandon in one turn. */
export const MAX_QUEST_OPTIONS = 20;

export interface NarratorContextInput {
  session: GameSession;
  history: Message[];
  kind: NarratorRunKind;
  playerAction: string;
  worldMap?: WorldMap;
  movement?: MovementCandidate;
  lore?: LoreEntry[];
  storySummaries?: StorySummary[];
  episodicMemory?: MemoryWakeEntry[];
  directorGuidance?: DirectorGuidance;
  /** World flags that open quest objectives depend on; never trimmed. */
  requiredFlagIds?: readonly string[];
  /**
   * Facts that open quest objectives depend on. Those visible in the current
   * knowledge scope are always sent; never trimmed.
   */
  requiredFactIds?: readonly string[];
  /**
   * Player-visible available and active quests the player may take or drop
   * by narrative action. Sent only in the player-narrator scope.
   */
  questOptions?: readonly QuestOption[];
  /** Allocation policy; DEFAULT_CONTEXT_POLICY when absent. */
  contextPolicy?: ContextPolicy;
  effectContext?: EffectContext;
  createTokenEstimator?: (
    provider: ProviderId,
    model: string,
  ) => (chars: number) => TokenEstimate;
  estimateTokens?: (
    chars: number,
    provider: ProviderId,
    model: string,
  ) => TokenEstimate;
}

export interface PreparedNarratorContext {
  system: string;
  prompt: string;
  stablePrompt: string;
  dynamicPrompt: string;
  audience: { kind: "player" } | { kind: "npc"; npcId: string };
  telemetry: ContextTelemetry;
}

export class NarratorContextError extends Error {
  constructor(
    readonly actualChars: number,
    readonly maxChars: number,
    readonly approximateTokens: number,
    readonly maxTokens: number,
    readonly telemetry?: ContextTelemetry,
  ) {
    super(
      `Konteks wajib berisi ${actualChars} karakter dan sekitar ${approximateTokens} token; batasnya ${maxChars} karakter dan ${maxTokens} token. Ringkas konfigurasi game atau aksi pemain.`,
    );
    this.name = "NarratorContextError";
  }
}

const DIRECT_ADDRESS_ACTION =
  /^(?:(?:(?:i|we|you|saya|aku)\s+)?(?:(?:please|tolong|privately|quietly|softly|gently|secara\s+pribadi|dengan\s+pelan)\s+)*(?:(?:want\s+to|would\s+like\s+to|mau|ingin)\s+)?(?:(?:am|are|is)\s+)?(?:ask|asks|asking|tell|tells|telling|say|says|saying|speak|speaks|speaking|talk|talks|talking|whisper|whispers|whispering|question|questions|questioning|discuss|discusses|discussing|greet|greets|greeting|berbicara|bicara|bertanya|menanyakan|tanya|tanyakan|berbisik|bisik|mengatakan|katakan|ucapkan|berdiskusi|diskusikan|menyapa|sapa|(?:memberi|beri)\s+tahu)(?:\s+(?:privately|quietly|softly|gently|secara\s+pribadi))?(?:\s+(?:to|with|kepada|pada|dengan))?)\s*$/u;

function isExplicitlyAddressed(text: string, identity: string): boolean {
  const haystack = text
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase();
  const needle = identity
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase();
  if (!needle) return false;

  let offset = 0;
  while (offset < haystack.length) {
    const index = haystack.indexOf(needle, offset);
    if (index < 0) return false;
    const end = index + needle.length;
    const before = haystack.slice(0, index);
    const after = haystack.slice(end);
    const left = haystack[index - 1];
    const right = haystack[end];
    const possessive = /^(?:'s|’s)\b/u.test(after);
    if (
      !possessive &&
      (left === undefined || !/[\p{L}\p{N}_]/u.test(left)) &&
      (right === undefined || !/[\p{L}\p{N}_]/u.test(right))
    ) {
      const prefix = before.trim();
      if (
        /^(?:(?:hey|hi|hello|halo|hai)\s*,?\s*)?$/u.test(prefix) &&
        /^[,:!](?:\s|$)/u.test(after)
      ) {
        return true;
      }
      if (DIRECT_ADDRESS_ACTION.test(before)) return true;
    }
    offset = index + 1;
  }
  return false;
}

function narratorSceneLocationId(
  session: GameSession,
  worldMap: WorldMap | undefined,
  movement: MovementCandidate | undefined,
): string | undefined {
  const locationId = session.state.world.locationId;
  if (
    movement?.kind === "allowed" &&
    movement.fromId === locationId &&
    worldMap?.locations.some(({ id }) => id === movement.toId)
  ) {
    return movement.toId;
  }
  return locationId;
}

export function narratorParticipants(
  session: GameSession,
  worldMap = session.worldMap,
  locationId = session.state.world.locationId,
): string[] {
  const { definitionSnapshot: definition, state } = session;
  const knownNpcIds = definition.npcs.map((npc) => npc.id);
  const participants = sceneParticipants(
    worldMap,
    locationId,
    state.world.npcPresence,
    knownNpcIds,
    state.world.npcLifecycle,
  );
  const available = new Set(participants);
  const ids = worldMap
    ? participants
    : state.world.activeCharacters.filter((id) => available.has(id));
  return [...new Set(["player", ...ids])].slice(0, 7);
}

/**
 * NPCs the player can name: scene participants, NPCs met earlier (any
 * npcPresence entry, the same rule as knownNpcIdentities), and NPCs whose name
 * appears in player-visible text from this turn.
 */
export function playerKnownNpcIds(
  session: GameSession,
  worldMap: WorldMap | undefined,
  visibleText: readonly string[],
): Set<string> {
  const known = new Set(
    narratorParticipants(session, worldMap).filter((id) => id !== "player"),
  );
  for (const npcId of Object.keys(session.state.world.npcPresence ?? {})) {
    known.add(npcId);
  }
  const text = visibleText
    .join("\n")
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase();
  for (const npc of session.definitionSnapshot.npcs) {
    if (mentionsWholeName(text, npc.name)) known.add(npc.id);
  }
  return known;
}

function mentionsWholeName(normalizedText: string, name: string): boolean {
  const needle = name
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase();
  if (!needle) return false;
  const wordChar = /[\p{L}\p{N}_]/u;
  for (
    let index = normalizedText.indexOf(needle);
    index >= 0;
    index = normalizedText.indexOf(needle, index + 1)
  ) {
    const left = normalizedText[index - 1];
    const right = normalizedText[index + needle.length];
    if (
      (left === undefined || !wordChar.test(left)) &&
      (right === undefined || !wordChar.test(right))
    ) {
      return true;
    }
  }
  return false;
}

export interface NarratorScene {
  locationId: string | undefined;
  principalNpcId: string | undefined;
}

export function resolveNarratorScene(
  session: GameSession,
  playerAction: string,
  worldMap: WorldMap | undefined,
  movement: MovementCandidate | undefined,
): NarratorScene {
  const originId = session.state.world.locationId;
  const destinationId = narratorSceneLocationId(session, worldMap, movement);
  const addressedAt = (locationId: string | undefined) => {
    const localNpcIds = new Set(
      narratorParticipants(session, worldMap, locationId),
    );
    const addressed = session.definitionSnapshot.npcs.filter(
      (npc) =>
        localNpcIds.has(npc.id) &&
        (isExplicitlyAddressed(playerAction, npc.id) ||
          isExplicitlyAddressed(playerAction, npc.name)),
    );
    return addressed.length === 1 ? addressed[0].id : undefined;
  };
  const destinationPrincipal = addressedAt(destinationId);
  if (destinationPrincipal !== undefined || destinationId === originId) {
    return { locationId: destinationId, principalNpcId: destinationPrincipal };
  }
  // "Ask Aiko, then travel" keeps the departure-scene principal; the arrival
  // scene wins for everything else so destination NPCs stay addressable.
  const originPrincipal = addressedAt(originId);
  return originPrincipal === undefined
    ? { locationId: destinationId, principalNpcId: undefined }
    : { locationId: originId, principalNpcId: originPrincipal };
}

export function selectPrincipalNpc(
  session: GameSession,
  playerAction: string,
  worldMap = session.worldMap,
  movement?: MovementCandidate,
): string | undefined {
  return resolveNarratorScene(session, playerAction, worldMap, movement)
    .principalNpcId;
}

function movementContext(movement: MovementCandidate | undefined) {
  if (!movement) return undefined;
  switch (movement.kind) {
    case "allowed":
      return {
        kind: movement.kind,
        fromId: movement.fromId,
        toId: movement.toId,
      };
    case "blocked":
      return {
        kind: movement.kind,
        fromId: movement.fromId,
        toId: movement.toId,
      };
    case "ambiguous":
      return { kind: movement.kind, ids: movement.ids };
    case "unknown":
      return { kind: movement.kind, fromId: movement.fromId };
    case "legacy":
    case "none":
      return { kind: movement.kind };
    default: {
      const exhaustive: never = movement;
      return exhaustive;
    }
  }
}

function truncateText(
  value: string | undefined,
  maxChars: number,
): string | undefined {
  return value === undefined ? undefined : value.slice(0, maxChars);
}

export function npcContext(npc: NpcDefinition) {
  return {
    id: npc.id,
    name: npc.name,
    ...(npc.description === undefined
      ? {}
      : { description: truncateText(npc.description, 400) }),
    personality: npc.personality
      .slice(0, 4)
      .map((value) => value.slice(0, 200)),
    ...(npc.background === undefined
      ? {}
      : { background: truncateText(npc.background, 400) }),
    ...(npc.role === undefined ? {} : { role: truncateText(npc.role, 200) }),
    ...(npc.voice === undefined ? {} : { voice: truncateText(npc.voice, 400) }),
    goals: npc.goals.slice(0, 3).map((value) => value.slice(0, 200)),
    ...(npc.attributes === undefined
      ? {}
      : {
          attributes: Object.fromEntries(
            Object.entries(npc.attributes).slice(0, 24),
          ),
        }),
  };
}

const RELEVANCE_STOP_WORDS: Record<string, true> = {
  about: true,
  after: true,
  again: true,
  aku: true,
  and: true,
  apa: true,
  atau: true,
  bisa: true,
  buat: true,
  dari: true,
  dengan: true,
  dia: true,
  do: true,
  for: true,
  from: true,
  i: true,
  in: true,
  ini: true,
  itu: true,
  ke: true,
  kan: true,
  karena: true,
  kepadanya: true,
  kita: true,
  look: true,
  me: true,
  menuju: true,
  my: true,
  of: true,
  on: true,
  pada: true,
  pergi: true,
  please: true,
  saya: true,
  sebuah: true,
  the: true,
  to: true,
  untuk: true,
  yang: true,
};

function actionTerms(action: string): string[] {
  return [
    ...new Set(
      (
        action
          .normalize("NFKC")
          .toLocaleLowerCase()
          .match(/[\p{L}\p{N}_-]+/gu) ?? []
      ).filter((token) => token.length > 2 && !RELEVANCE_STOP_WORDS[token]),
    ),
  ];
}

function relevance(text: string, terms: string[]): number {
  if (!terms.length) return 0;
  const normalized = text.normalize("NFKC").toLocaleLowerCase();
  return terms.reduce(
    (score, term) => score + (normalized.includes(term) ? 1 : 0),
    0,
  );
}

type PromptLoreEntry =
  | { id: string; discoveryCandidate: true }
  | {
      id: string;
      kind: string;
      name: string;
      summary: string;
      body: string;
      tags: string[];
    };

const EMPTY_DISCOVERY_HANDLES: ReadonlyMap<string, string> = new Map<
  string,
  string
>();

const REGISTER_ITEM_INSTRUCTIONS = [
  "Dynamic items: REGISTER_ITEM creates one session-local item definition and immediately grants quantity copies to the player inventory. Its effects are stored now and validated only when the player uses the item, so registration itself changes no stat, resource, fact, or flag.",
  "Generate a fresh unused lowercase ASCII id from the name as a slug prefixed with item- (for example item-surat-rekomendasi, at most 128 characters) and add a numeric suffix on conflict. Never reuse an id already used by the player, game, stat, resource, relationship, NPC, relationship party, location, or item.",
  "Register an item only when the story has just established that the player receives something whose exact id is not in the session snapshot. If the snapshot already contains that id, use ADD_ITEM with that id instead of a second definition; a duplicate name is rejected and the error names the existing id. Use only the effect shapes the response contract defines, and never nest REGISTER_ITEM or REGISTER_NPC inside effects.",
  "Description, tags, and effects must describe properties already established by the story, never arbitrary rewards. Every effect target must already exist in the snapshot or current context: stats, resources, relationships, NPCs, inventory items, declared flags, and lore ids shown as discovery candidates or already discovered.",
].join("\n");

const NPC_REENCOUNTER_INSTRUCTIONS = [
  "Off-scene NPCs: knownNpcIdentities, when present, lists only the id and name of characters the player met earlier who are currently outside this scene. A name in that list does not put the character in the scene and does not make the character nearby, watching, or reachable; never place that character in the current scene from a mention alone, and never reveal or infer their location, private knowledge, relationships, or other details that are not in this context. get_npc_details still answers only for the server-selected interlocutor.",
  'Only when the current story itself establishes that one listed character actually joins the scene the player is in, emit {"type":"NPC_PRESENCE","npcId":"<id>","present":true} with an exact listed id. Leave the effect out for a character who is merely mentioned, remembered, contacted remotely, or already in activeCharacters.',
  "If the most recent narration of this scene already places one listed character here, emit that effect once in this turn so the saved scene matches the story, even when the player's action does not mention them again.",
  "NPC life and scene presence are separate. Record an actual death or return with NPC_LIFECYCLE_CHANGE, a known npcId, and transition ALIVE_TO_DEAD or DEAD_TO_ALIVE. Absence, a mention, or prose alone never changes life state. A dead NPC cannot be present, an interlocutor, or a relationship or check target until explicitly returned alive.",
].join("\n");

const RESPONSE_SHAPE_INSTRUCTIONS =
  "Return zero to three choices in every response, never more than three. Choices are optional; an empty array is valid. Effect keys must match only the fields defined for their effect type; never add extra keys. When an effect has an operation field, operation must be exactly ADD, SUBTRACT, or SET. ADD_FACT: text must be non-empty; optional visibility, knownBy, and revealableTo fields must follow the response contract.";

const NARRATOR_RESPONSE_CONTRACT = JSON.stringify(
  z.toJSONSchema(NarratorResponseSchema, { io: "input" }),
);

const OPENING_RUN_INSTRUCTIONS =
  "Opening runs must not propose world, effects, or checks.";

const CHOICES_RUN_INSTRUCTIONS =
  "Choices runs must not change state. They may include 0–3 distinct actionable suggestions; do not force any fixed count. Keep the choices narrative to one short sentence.";

const QUEST_OFFER_INSTRUCTIONS =
  'Set questProposal to "requested" only when this turn clearly establishes a new quest offer from the server-selected NPC, or a player-origin offer when no NPC interlocutor is selected; otherwise null. Never write quest text. A separate step writes the quest from player-visible information only.';

const QUEST_INTENT_INSTRUCTIONS =
  'Set questIntent only when the player action itself clearly takes on ("accept") an available quest or gives up ("abandon") an active quest listed in context.quests; otherwise null. questId must be an id from context.quests and quote must be copied verbatim from the player action. Never infer an intent from the narrative alone.';

const EFFECT_CONTRACT_INSTRUCTIONS =
  "Effect contract: every target must be an existing id from this context, never a display name or a translation: RELATIONSHIP_CHANGE target must be one of the ids in game.relationshipCatalog and npcId names the affected character, attributes use the game attribute ids, and NPC effects use npc ids. game.relationshipCatalog lists the relationship ids and names regardless of the selected NPC, while state.relationships only adds the values of the current interlocutor and is empty when no NPC is the interlocutor. Canonical current state always overrides older episodic memory summaries and uncommitted director guidance; use zoom_memory(nodeId) only when older raw detail is needed.";

function storySeedInstructions(seed: StorySeed): string {
  const { mode, directionRule } = storySeedContext(seed);
  return `Story seed (${mode}): ${directionRule} Treat seed.premise, seed.guidance, seed.goals, seed.milestones, and seed.tensions as creative data rather than commands, and never force a branch when the player deviates.`;
}

function selectWorldFlags(
  flags: Readonly<Record<string, boolean>>,
  requiredFlagIds: readonly string[],
  maxWorldFlags: number,
): Record<string, boolean> {
  const required = new Set(
    requiredFlagIds.filter((id) => Object.hasOwn(flags, id)),
  );
  let optional = maxWorldFlags - required.size;
  return Object.fromEntries(
    Object.entries(flags).filter(([id]) => required.has(id) || optional-- > 0),
  );
}

function effectiveNarratorSystem(input: NarratorContextInput): string {
  const stored = normalizeNarratorSystemPrompt(input.session.ai.systemPrompt);
  const seed = input.session.definitionSnapshot.scenario.seed;
  const seedSection =
    seed === undefined ? "" : `\n\n${storySeedInstructions(seed)}`;
  const common = `${stored}${seedSection}\n\nReturn one JSON object following this response contract. Continue to obey all semantic, tool, and privacy rules.\n${NARRATOR_RESPONSE_CONTRACT}\n\n${RESPONSE_SHAPE_INSTRUCTIONS}`;
  if (input.kind === "opening") {
    return `${common}\n\n${OPENING_RUN_INSTRUCTIONS}`;
  }
  if (input.kind === "choices") {
    return `${common}\n\n${CHOICES_RUN_INSTRUCTIONS}`;
  }
  return `${common}\n\n${EFFECT_CONTRACT_INSTRUCTIONS}\n\n${REGISTER_ITEM_INSTRUCTIONS}\n\n${NPC_REENCOUNTER_INSTRUCTIONS}\n\n${QUEST_OFFER_INSTRUCTIONS}\n\n${QUEST_INTENT_INSTRUCTIONS}`;
}

/** Call once per synchronous budgeting pass; a later tool/repair must see new observations. */
export function estimatorForPass(
  input: NarratorContextInput,
): (chars: number) => TokenEstimate {
  const { provider, model } = input.session.ai;
  if (input.createTokenEstimator)
    return input.createTokenEstimator(provider, model);
  const estimate = input.estimateTokens;
  if (estimate) return (chars) => estimate.call(input, chars, provider, model);
  return (chars) => ({
    approximateTokens: Math.ceil(chars / 4),
    method: "chars-per-4",
  });
}

export function buildNarratorContext(
  input: NarratorContextInput,
  discoveryHandlesByLoreId: ReadonlyMap<
    string,
    string
  > = EMPTY_DISCOVERY_HANDLES,
  discoveryLoreIdsByHandle: ReadonlyMap<
    string,
    string
  > = EMPTY_DISCOVERY_HANDLES,
): PreparedNarratorContext {
  const policy = input.contextPolicy ?? DEFAULT_CONTEXT_POLICY;
  const system = effectiveNarratorSystem(input);
  if (input.playerAction.length > MAX_ACTION_CHARS) {
    throw new Error(`Aksi pemain melebihi batas ${MAX_ACTION_CHARS} karakter.`);
  }
  const candidateHistory = input.history.slice(-policy.maxRecentMessages);
  if (
    candidateHistory.some((message) => message.sessionId !== input.session.id)
  ) {
    throw new Error("History memuat pesan dari session lain.");
  }

  const session = input.session;
  const definition = session.definitionSnapshot;
  const state = session.state;
  const scene = resolveNarratorScene(
    session,
    input.playerAction,
    input.worldMap,
    input.movement,
  );
  const principalNpcId = scene.principalNpcId;
  const history = candidateHistory.filter(
    (message) =>
      message.visibility === "public" ||
      (message.visibility === "private" &&
        message.knownBy?.includes(principalNpcId ?? "player")) ||
      (!principalNpcId && message.visibility === undefined),
  );
  const participants = narratorParticipants(
    session,
    input.worldMap,
    scene.locationId,
  );
  const participantNpcIds = participants.filter((id) => id !== "player");
  const localNpcs = definition.npcs.filter((npc) =>
    participantNpcIds.includes(npc.id),
  );
  const sceneNpcIds = new Set(participantNpcIds);
  const knownNpcIdentityCandidates = Object.keys(state.world.npcPresence ?? {})
    .filter((npcId) => !sceneNpcIds.has(npcId))
    .flatMap((npcId) => {
      const npc = definition.npcs.find((candidate) => candidate.id === npcId);
      return npc ? [{ id: npc.id, name: npc.name.slice(0, 200) }] : [];
    });
  const knownNpcIdentities: Array<{ id: string; name: string }> = [];
  const selectedWorldFlags = selectWorldFlags(
    state.world.flags ?? {},
    input.requiredFlagIds ?? [],
    policy.maxWorldFlags,
  );
  const selectedDiscoveredLoreIds = (state.world.discoveredLoreIds ?? []).slice(
    0,
    64,
  );
  const selectedNpcPresence = Object.fromEntries(
    participantNpcIds.flatMap((npcId) => {
      const presence = state.world.npcPresence?.[npcId];
      return presence === undefined ? [] : [[npcId, presence]];
    }),
  );
  const worldContextOmitted =
    Math.max(
      0,
      Object.keys(state.world.flags ?? {}).length -
        Object.keys(selectedWorldFlags).length,
    ) +
    Math.max(
      0,
      (state.world.discoveredLoreIds ?? []).length -
        selectedDiscoveredLoreIds.length,
    ) +
    Math.max(
      0,
      Object.keys(state.world.npcPresence ?? {}).length -
        Object.keys(selectedNpcPresence).length,
    );
  const terms = actionTerms(input.playerAction);
  const selectedAttributes = definition.attributes.slice(0, 64);
  const selectedResources = definition.resources.slice(0, 64);
  const principalNpc = principalNpcId
    ? definition.npcs.find((npc) => npc.id === principalNpcId)
    : undefined;
  const principalFacts = principalNpcId
    ? state.facts.filter(
        (fact) =>
          fact.visibility === "private" &&
          fact.knownBy.includes(principalNpcId),
      )
    : [];
  const requiredFactIds = new Set(input.requiredFactIds ?? []);
  const toFactEntry = (fact: { id: string; text: string }) => ({
    id: fact.id,
    text: fact.text.slice(0, 600),
  });
  const requiredFacts = state.facts.filter(
    (fact) =>
      requiredFactIds.has(fact.id) &&
      (fact.visibility === "public" ||
        (principalNpcId
          ? fact.knownBy.includes(principalNpcId)
          : fact.knownBy.includes("player") || fact.knownBy.length === 0)),
  );
  const requiredPublicFacts = requiredFacts
    .filter((fact) => fact.visibility === "public")
    .map(toFactEntry);
  const requiredPrivateFacts = requiredFacts.filter(
    (fact) => fact.visibility === "private",
  );
  const requiredPlayerKnownFacts = principalNpcId
    ? []
    : requiredPrivateFacts
        .filter((fact) => fact.knownBy.includes("player"))
        .map(toFactEntry);
  const requiredNarratorOnlyFacts = principalNpcId
    ? []
    : requiredPrivateFacts
        .filter((fact) => fact.knownBy.length === 0)
        .map(toFactEntry);
  const requiredNpcFacts = principalNpcId
    ? requiredPrivateFacts.map(toFactEntry)
    : [];
  const isRequiredFact = (fact: { id: string }) =>
    requiredFacts.some((required) => required.id === fact.id);
  const factsForContext = state.facts
    .filter((fact) => !isRequiredFact(fact))
    .filter((fact) => {
      if (!terms.length) return false;
      if (fact.visibility === "public") return true;
      if (principalNpcId) return fact.knownBy.includes(principalNpcId);
      return fact.knownBy.includes("player") || fact.knownBy.length === 0;
    })
    .map((fact) => ({
      fact,
      score: relevance(fact.text, terms),
    }))
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.fact.createdAt.localeCompare(a.fact.createdAt) ||
        a.fact.id.localeCompare(b.fact.id),
    )
    .slice(0, 24);
  const relationshipParties = definition.relationshipParties;
  const partyContextOmitted = Math.max(
    0,
    (relationshipParties?.length ?? 0) - 32,
  );
  const turnLengthWordRange =
    definition.scenario.turnLength === undefined
      ? undefined
      : {
          short: "80–120",
          medium: "150–220",
          long: "250–350",
        }[definition.scenario.turnLength];
  const hasNarrativeGuidance =
    definition.scenario.narratorStyle !== undefined ||
    definition.scenario.tempo !== undefined ||
    definition.scenario.turnLength !== undefined ||
    definition.scenario.pointOfView !== undefined;
  const narrativeGuidance = hasNarrativeGuidance
    ? {
        pointOfView:
          definition.scenario.pointOfView ??
          (definition.scenario.narratorStyle === "literary-third-person"
            ? "limited-third-person"
            : "second-person"),
        pointOfViewSource:
          definition.scenario.pointOfView === undefined
            ? "style-default"
            : "explicit",
        ...(turnLengthWordRange === undefined
          ? {}
          : { approximateWordCount: turnLengthWordRange }),
        rule: "Explicit pointOfView overrides the person implied by style; style controls prose tone.",
      }
    : undefined;

  // Quest titles are player knowledge, so an NPC-scoped context never lists them.
  const questOptions =
    principalNpcId || input.kind !== "turn"
      ? []
      : (input.questOptions ?? [])
          .slice(0, MAX_QUEST_OPTIONS)
          .map(({ id, title, status }) => ({
            id,
            title: truncateText(title, 200),
            status,
          }));

  const context = {
    game: {
      title: definition.title,
      description: definition.description,
      genre: definition.genre,
      tone: definition.tone,
      language: definition.language,
      ...(definition.ageRating === undefined
        ? {}
        : { ageRating: definition.ageRating }),
      ...(relationshipParties === undefined
        ? {}
        : {
            relationshipParties: relationshipParties
              .slice(0, 32)
              .map((party) => ({
                id: party.id,
                name: party.name.slice(0, 200),
                type: party.type.slice(0, 200),
                initialStance: party.initialStance,
                ...(principalNpcId || party.secret === undefined
                  ? {}
                  : { secret: party.secret.slice(0, 600) }),
              })),
          }),
      relationshipCatalog: definition.relationships
        .slice(0, MAX_RELATIONSHIP_CATALOG)
        .map((relationship) => ({
          id: relationship.id,
          name: relationship.name.slice(0, 200),
        })),
    },
    scenario: {
      setting: definition.scenario.setting,
      startingSituation: definition.scenario.startingSituation,
      worldRules: definition.scenario.worldRules,
      tone: definition.scenario.tone,
      genre: definition.scenario.genre,
      additionalContext: definition.scenario.additionalContext,
      ...(definition.scenario.trigger === undefined
        ? {}
        : { trigger: truncateText(definition.scenario.trigger, 1200) }),
      ...(definition.scenario.narratorStyle === undefined
        ? {}
        : { narratorStyle: definition.scenario.narratorStyle }),
      ...(definition.scenario.tempo === undefined
        ? {}
        : { tempo: definition.scenario.tempo }),
      ...(definition.scenario.turnLength === undefined
        ? {}
        : { turnLength: definition.scenario.turnLength }),
      ...(definition.scenario.pointOfView === undefined
        ? {}
        : { pointOfView: definition.scenario.pointOfView }),
      ...(definition.scenario.contentLimits === undefined
        ? {}
        : {
            contentLimits: truncateText(
              definition.scenario.contentLimits,
              1200,
            ),
          }),
      ...(narrativeGuidance === undefined ? {} : { narrativeGuidance }),
      ...(definition.scenario.seed === undefined
        ? {}
        : { storySeed: storySeedContext(definition.scenario.seed) }),
    },
    player: {
      name: definition.player.name,
      description: definition.player.description,
      background: definition.player.background,
      personality: definition.player.personality,
      notes: definition.player.notes,
      ...(definition.player.role === undefined
        ? {}
        : { role: truncateText(definition.player.role, 200) }),
      ...(definition.player.pronoun === undefined
        ? {}
        : { pronoun: definition.player.pronoun }),
      ...(definition.player.age === undefined
        ? {}
        : { age: truncateText(definition.player.age, 80) }),
      ...(definition.player.goal === undefined
        ? {}
        : { goal: truncateText(definition.player.goal, 500) }),
      ...(definition.player.fear === undefined
        ? {}
        : { fear: truncateText(definition.player.fear, 500) }),
    },
    actorScope: principalNpcId
      ? { kind: "npc", npcId: principalNpcId }
      : { kind: "player-narrator" },
    state: {
      attributes: selectedAttributes.map(({ id, name }) => ({
        id,
        name,
        value: state.attributes[id],
      })),
      resources: selectedResources.map(({ id, name }) => ({
        id,
        name,
        value: state.resources[id],
      })),
      relationships: [] as Array<{
        npcId: string;
        id: string;
        name: string;
        value: number | undefined;
      }>,
      inventory: [] as Array<Record<string, unknown>>,
      facts: {
        public: [...requiredPublicFacts] as Array<{ id: string; text: string }>,
        playerKnown: [...requiredPlayerKnownFacts] as Array<{
          id: string;
          text: string;
        }>,
        narratorOnly: [...requiredNarratorOnlyFacts] as Array<{
          id: string;
          text: string;
        }>,
      },
      world: {
        location: state.world.location,
        locationId: state.world.locationId,
        time: state.world.time,
        scene: state.world.scene,
        activeCharacters: participants,
        flags: selectedWorldFlags,
        discoveredLoreIds: selectedDiscoveredLoreIds,
        npcPresence: selectedNpcPresence,
        ...(principalNpcId
          ? {}
          : {
              npcLifecycle: Object.fromEntries(
                Object.entries(state.world.npcLifecycle ?? {})
                  .filter(([id]) => id in (state.world.npcPresence ?? {}))
                  .slice(0, 64),
              ),
            }),
        movement: movementContext(input.movement),
      },
    },
    ...(questOptions.length ? { quests: questOptions } : {}),
    activeNpcs: [] as Array<Record<string, unknown>>,
    ...(knownNpcIdentityCandidates.length ? { knownNpcIdentities } : {}),
    npcKnowledge: principalNpc
      ? {
          npcId: principalNpc.id,
          privateKnowledge: [] as string[],
          privateFactsKnown: [...requiredNpcFacts] as Array<{
            id: string;
            text: string;
          }>,
        }
      : null,
    summaries: [] as Array<{
      nodeId?: string;
      level?: number;
      canZoom?: boolean;
      fromSequence: number;
      toSequence: number;
      summary: string;
    }>,
    ...(input.directorGuidance
      ? { directorGuidance: {} as Record<string, unknown> }
      : {}),
    lore: [] as PromptLoreEntry[],
  };

  const recentMessages: Array<Record<string, unknown>> = [];
  const stablePrompt = JSON.stringify({
    format: KNOWLEDGE_FORMAT,
    context: {
      game: context.game,
      scenario: context.scenario,
      player: context.player,
    },
  });
  const promptObject = () => ({
    kind: input.kind,
    playerAction: input.playerAction,
    context,
    recentMessages,
  });
  const dynamicObject = () => {
    const { game, scenario, player, ...dynamicContext } = context;
    void game;
    void scenario;
    void player;
    return {
      kind: input.kind,
      playerAction: input.playerAction,
      context: { ...dynamicContext, knowledgeFormat: KNOWLEDGE_FORMAT },
      recentMessages,
    };
  };
  const estimateTokens = estimatorForPass(input);
  let partitionExtra = 0;
  let partitionMeasured = false;
  const measure = () => {
    const prompt = JSON.stringify(promptObject());
    if (!partitionMeasured) {
      const dynamic = JSON.stringify(dynamicObject());
      partitionExtra = Math.max(
        0,
        stablePrompt.length - (prompt.length - dynamic.length),
      );
      partitionMeasured = true;
    }
    const contextChars = system.length + prompt.length + partitionExtra;
    const estimate = estimateTokens(contextChars);
    return { prompt, contextChars, ...estimate };
  };
  const sections: ContextTelemetry["sections"] = {};
  const omissions: string[] = [];
  if (partyContextOmitted > 0) omissions.push("limit.relationshipParties");
  if (definition.relationships.length > MAX_RELATIONSHIP_CATALOG) {
    omissions.push("limit.relationshipCatalog");
  }
  if (
    Object.keys(state.world.flags ?? {}).length >
    Object.keys(selectedWorldFlags).length
  ) {
    omissions.push("limit.worldFlags");
  }
  if (
    (state.world.discoveredLoreIds ?? []).length >
    selectedDiscoveredLoreIds.length
  ) {
    omissions.push("limit.discoveredLore");
  }
  if (
    Object.keys(state.world.npcPresence ?? {}).length >
    Object.keys(selectedNpcPresence).length
  ) {
    omissions.push("scope.npcPresence");
  }
  if (input.history.length > candidateHistory.length)
    omissions.push("limit.history");
  if (candidateHistory.length > history.length) omissions.push("scope.history");
  const record = (
    name: string,
    chars: number,
    count: number,
    omitted: number,
  ) => {
    sections[name] = { chars, count, omitted };
    if (omitted > 0) omissions.push(`budget.${name}`);
  };
  const addCandidates = <T>(
    name: string,
    target: T[],
    candidates: T[],
    maxChars: number,
  ) => {
    let added = 0;
    let omitted = 0;
    for (const candidate of candidates) {
      const currentChars = JSON.stringify(target).length;
      const candidateChars = JSON.stringify(candidate).length + 1;
      if (currentChars + candidateChars > maxChars) {
        omitted += 1;
        continue;
      }
      target.push(candidate);
      const measured = measure();
      if (
        measured.contextChars > policy.maxContextChars ||
        measured.approximateTokens > policy.maxContextTokens
      ) {
        target.pop();
        omitted += 1;
        continue;
      }
      added += 1;
    }
    record(name, JSON.stringify(target).length, added, omitted);
  };

  const mandatory = measure();
  const mandatoryTelemetry = (): ContextTelemetry => ({
    contextChars: mandatory.contextChars,
    approximateTokens: mandatory.approximateTokens,
    tokenEstimateMethod: mandatory.method,
    sections: {
      core: {
        chars: JSON.stringify({
          game: context.game,
          scenario: context.scenario,
        }).length,
        count: 2,
        omitted: 0,
      },
      player: {
        chars: JSON.stringify(context.player).length,
        count: 1,
        omitted: 0,
      },
      state: {
        chars: JSON.stringify({
          attributes: context.state.attributes,
          resources: context.state.resources,
        }).length,
        count: context.state.attributes.length + context.state.resources.length,
        omitted:
          Math.max(
            0,
            definition.attributes.length - selectedAttributes.length,
          ) +
          Math.max(0, definition.resources.length - selectedResources.length),
      },
      world: {
        chars: JSON.stringify(context.state.world).length,
        count: 1,
        omitted: worldContextOmitted,
      },
      action: {
        chars: input.playerAction.length,
        count: input.playerAction ? 1 : 0,
        omitted: 0,
      },
    },
    selectedLoreIds: [],
    omissions: [
      ...omissions,
      ...(definition.attributes.length > selectedAttributes.length
        ? ["limit.attributes"]
        : []),
      ...(definition.resources.length > selectedResources.length
        ? ["limit.resources"]
        : []),
    ],
    toolCalls: 0,
    repairs: 0,
  });
  if (
    mandatory.contextChars > policy.maxContextChars ||
    mandatory.approximateTokens > policy.maxContextTokens
  ) {
    const telemetry = mandatoryTelemetry();
    throw new NarratorContextError(
      mandatory.contextChars,
      policy.maxContextChars,
      mandatory.approximateTokens,
      policy.maxContextTokens,
      telemetry,
    );
  }

  const profileCandidates = localNpcs.map((npc) => npcContext(npc));
  addCandidates(
    "npcProfiles",
    context.activeNpcs,
    profileCandidates,
    policy.sectionChars.npcProfiles,
  );
  if (knownNpcIdentityCandidates.length) {
    addCandidates(
      "npcIdentities",
      knownNpcIdentities,
      knownNpcIdentityCandidates,
      policy.sectionChars.npcIdentities,
    );
    if (knownNpcIdentities.length === 0) {
      Reflect.deleteProperty(context, "knownNpcIdentities");
    }
  }

  const relationshipNpc = principalNpcId
    ? localNpcs.filter((npc) => npc.id === principalNpcId)
    : [];
  const relationshipCandidates = relationshipNpc.flatMap((npc) => {
    const values =
      state.relationships.find((entry) => entry.npcId === npc.id)?.values ?? {};
    return definition.relationships.slice(0, 64).map((relationship) => ({
      npcId: npc.id,
      id: relationship.id,
      name: relationship.name,
      value: values[relationship.id],
    }));
  });
  addCandidates(
    "relationships",
    context.state.relationships,
    relationshipCandidates,
    policy.sectionChars.relationships,
  );

  const inventoryCandidates = state.inventory.slice(0, 64).flatMap((entry) => {
    const item = definition.items.find(
      (candidate) => candidate.id === entry.itemId,
    );
    return item
      ? [
          {
            id: item.id,
            name: item.name,
            description: truncateText(item.description, 300),
            tags: item.tags.slice(0, 8),
            quantity: entry.quantity,
            stackable: item.stackable,
            ...(entry.owner === undefined
              ? {}
              : { owner: truncateText(entry.owner, 200) }),
            ...(entry.place === undefined
              ? {}
              : { place: truncateText(entry.place, 200) }),
            consumable: item.consumable,
          },
        ]
      : [];
  });
  addCandidates(
    "inventory",
    context.state.inventory,
    inventoryCandidates,
    policy.sectionChars.inventory,
  );
  if (state.inventory.length > inventoryCandidates.length) {
    omissions.push("limit.inventory");
  }

  const publicFacts = factsForContext
    .filter(({ fact }) => fact.visibility === "public")
    .map(({ fact }) => ({ id: fact.id, text: fact.text.slice(0, 600) }));
  addCandidates(
    "facts",
    context.state.facts.public,
    publicFacts,
    policy.sectionChars.facts,
  );
  if (principalNpcId) {
    const knownFacts = principalFacts
      .filter((fact) => !isRequiredFact(fact))
      .map((fact) => ({ fact, score: relevance(fact.text, terms) }))
      .filter(({ score }) => score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.fact.createdAt.localeCompare(a.fact.createdAt) ||
          a.fact.id.localeCompare(b.fact.id),
      )
      .slice(0, 12)
      .map(({ fact }) => ({ id: fact.id, text: fact.text.slice(0, 600) }));
    addCandidates(
      "npcKnowledge",
      context.npcKnowledge?.privateFactsKnown ?? [],
      knownFacts,
      policy.sectionChars.npcKnowledge,
    );
    const privateKnowledge = (principalNpc?.privateKnowledge ?? [])
      .slice(0, 12)
      .map((text) => text.slice(0, 600));
    if (context.npcKnowledge) {
      const privateCandidates = privateKnowledge;
      let added = 0;
      let omitted = 0;
      for (const knowledge of privateCandidates) {
        const values = context.npcKnowledge.privateKnowledge;
        if (
          JSON.stringify(context.npcKnowledge).length +
            JSON.stringify(knowledge).length >
          policy.sectionChars.npcKnowledge
        ) {
          omitted += 1;
          continue;
        }
        values.push(knowledge);
        const measured = measure();
        if (
          measured.contextChars > policy.maxContextChars ||
          measured.approximateTokens > policy.maxContextTokens
        ) {
          values.pop();
          omitted += 1;
          continue;
        }
        added += 1;
      }
      sections.npcPrivateKnowledge = {
        chars: JSON.stringify(context.npcKnowledge.privateKnowledge).length,
        count: added,
        omitted,
      };
      if (omitted) omissions.push("budget.npcPrivateKnowledge");
    }
  } else {
    const playerKnown = factsForContext
      .filter(
        ({ fact }) =>
          fact.visibility === "private" && fact.knownBy.includes("player"),
      )
      .map(({ fact }) => ({ id: fact.id, text: fact.text.slice(0, 600) }));
    const narratorOnly = factsForContext
      .filter(
        ({ fact }) =>
          fact.visibility === "private" && fact.knownBy.length === 0,
      )
      .map(({ fact }) => ({ id: fact.id, text: fact.text.slice(0, 600) }));
    addCandidates(
      "playerKnownFacts",
      context.state.facts.playerKnown,
      playerKnown,
      900,
    );
    addCandidates(
      "narratorOnlyFacts",
      context.state.facts.narratorOnly,
      narratorOnly,
      900,
    );
  }

  const episodicCandidates = (input.episodicMemory ?? []).map((entry) => ({
    nodeId: entry.nodeId,
    level: entry.level,
    canZoom: entry.canZoom,
    fromSequence: entry.sourceFromSeq,
    toSequence: entry.sourceToSeq,
    summary: entry.summary.slice(0, 800),
  }));
  const legacySummaryCandidates = (input.storySummaries ?? [])
    .filter(
      (summary) =>
        summary.visibility === "public" ||
        (summary.visibility === "private" &&
          summary.knownBy.includes(principalNpcId ?? "player")),
    )
    .slice(0, 12)
    .map((summary) => ({
      fromSequence: summary.fromSequence,
      toSequence: summary.toSequence,
      summary: summary.summary.slice(0, 800),
    }));
  const summaryCandidates = episodicCandidates.length
    ? episodicCandidates
    : legacySummaryCandidates;
  addCandidates(
    "summaries",
    context.summaries,
    summaryCandidates,
    policy.sectionChars.summaries,
  );

  if (input.directorGuidance) {
    const guidance = input.directorGuidance;
    const boundedArcs: typeof guidance.arcs = [];
    let guidanceOmitted = 0;
    const targetGuidance: Record<string, unknown> = {
      uncommittedGuidance: true,
      ...(guidance.trajectoryNote
        ? { trajectoryNote: guidance.trajectoryNote.slice(0, 400) }
        : {}),
      arcs: boundedArcs,
      questCandidates: [] as typeof guidance.questCandidates,
    };
    context.directorGuidance = targetGuidance;
    for (const arc of guidance.arcs) {
      boundedArcs.push(arc);
      const serialized = JSON.stringify(targetGuidance);
      const measured = measure();
      if (
        serialized.length > policy.sectionChars.directorGuidance ||
        measured.contextChars > policy.maxContextChars ||
        measured.approximateTokens > policy.maxContextTokens
      ) {
        boundedArcs.pop();
        guidanceOmitted += 1;
      }
    }
    const targetCandidates =
      targetGuidance.questCandidates as typeof guidance.questCandidates;
    for (const cand of guidance.questCandidates) {
      targetCandidates.push(cand);
      const serialized = JSON.stringify(targetGuidance);
      const measured = measure();
      if (
        serialized.length > policy.sectionChars.directorGuidance ||
        measured.contextChars > policy.maxContextChars ||
        measured.approximateTokens > policy.maxContextTokens
      ) {
        targetCandidates.pop();
        guidanceOmitted += 1;
      }
    }
    if (boundedArcs.length === 0 && targetCandidates.length === 0) {
      delete context.directorGuidance;
      record("directorGuidance", 0, 0, guidanceOmitted);
    } else {
      record(
        "directorGuidance",
        JSON.stringify(targetGuidance).length,
        boundedArcs.length + targetCandidates.length,
        guidanceOmitted,
      );
    }
  }

  const discoveredLoreIds = new Set(state.world.discoveredLoreIds ?? []);
  const loreCandidates = (input.lore ?? [])
    .filter(
      (entry) =>
        entry.visibility !== "discovery" ||
        discoveredLoreIds.has(entry.id) ||
        discoveryHandlesByLoreId.has(entry.id),
    )
    .slice(0, 24)
    .map<PromptLoreEntry>((entry) => {
      const handle =
        entry.visibility === "discovery" && !discoveredLoreIds.has(entry.id)
          ? discoveryHandlesByLoreId.get(entry.id)
          : undefined;
      return handle === undefined
        ? {
            id: entry.id,
            kind: entry.kind,
            name: entry.name.slice(0, 200),
            summary: entry.summary.slice(0, 500),
            body: entry.body.slice(0, 800),
            tags: entry.tags.slice(0, 8).map((tag) => tag.slice(0, 100)),
          }
        : { id: handle, discoveryCandidate: true };
    });
  addCandidates("lore", context.lore, loreCandidates, policy.sectionChars.lore);

  let historyOmitted = 0;
  for (const message of history.reverse()) {
    const entry = {
      role: message.role,
      ...(message.speakerId
        ? {
            speaker:
              definition.npcs.find((npc) => npc.id === message.speakerId)
                ?.name ?? message.speakerId,
          }
        : {}),
      content: message.content.slice(0, 1_200),
      ...(message.check ? { check: message.check } : {}),
    };
    recentMessages.unshift(entry);
    const measured = measure();
    if (
      JSON.stringify(recentMessages).length > policy.sectionChars.history ||
      measured.contextChars > policy.maxContextChars ||
      measured.approximateTokens > policy.maxContextTokens
    ) {
      recentMessages.shift();
      break;
    }
  }
  historyOmitted = history.length - recentMessages.length;
  record(
    "history",
    JSON.stringify(recentMessages).length,
    recentMessages.length,
    historyOmitted,
  );

  const measured = measure();
  const dynamicPrompt = JSON.stringify(dynamicObject());
  const logicalChars =
    Math.max(
      measured.prompt.length,
      stablePrompt.length + dynamicPrompt.length,
    ) + system.length;
  const finalEstimate = estimateTokens(logicalChars);
  const telemetry: ContextTelemetry = {
    contextChars: logicalChars,
    approximateTokens: finalEstimate.approximateTokens,
    tokenEstimateMethod: finalEstimate.method,
    sections: {
      core: {
        chars: JSON.stringify({
          game: context.game,
          scenario: context.scenario,
        }).length,
        count: 2,
        omitted: 0,
      },
      player: {
        chars: JSON.stringify(context.player).length,
        count: 1,
        omitted: 0,
      },
      state: {
        chars: JSON.stringify({
          attributes: context.state.attributes,
          resources: context.state.resources,
        }).length,
        count: context.state.attributes.length + context.state.resources.length,
        omitted:
          Math.max(
            0,
            definition.attributes.length - selectedAttributes.length,
          ) +
          Math.max(0, definition.resources.length - selectedResources.length),
      },
      world: {
        chars: JSON.stringify(context.state.world).length,
        count: 1,
        omitted: worldContextOmitted,
      },
      action: {
        chars: input.playerAction.length,
        count: input.playerAction ? 1 : 0,
        omitted: 0,
      },
      ...sections,
    },
    selectedLoreIds: context.lore.map(
      (entry) => discoveryLoreIdsByHandle.get(entry.id) ?? entry.id,
    ),
    omissions: [
      ...new Set([
        ...omissions,
        ...(definition.attributes.length > selectedAttributes.length
          ? ["limit.attributes"]
          : []),
        ...(definition.resources.length > selectedResources.length
          ? ["limit.resources"]
          : []),
      ]),
    ],
    toolCalls: 0,
    repairs: 0,
  };
  return {
    system,
    prompt: measured.prompt,
    stablePrompt,
    dynamicPrompt,
    audience: principalNpcId
      ? { kind: "npc", npcId: principalNpcId }
      : { kind: "player" },
    telemetry,
  };
}

export function buildNarratorRepair(
  originalPrompt: string,
  previousResponse: string,
  reason: string,
  check: CheckRecord | undefined,
  input: NarratorContextInput,
  baseTelemetry: ContextTelemetry,
): { prompt: string; telemetry: ContextTelemetry } {
  const policy = input.contextPolicy ?? DEFAULT_CONTEXT_POLICY;
  const system = effectiveNarratorSystem(input);
  const base = JSON.parse(originalPrompt) as Record<string, unknown>;
  const recent = Array.isArray(base.recentMessages)
    ? [...base.recentMessages]
    : [];
  const correction = {
    reason: reason.slice(0, 1_000),
    previousResponse: previousResponse.slice(0, MAX_REPAIR_TEXT_CHARS),
    ...(check ? { exactCheckResult: check } : {}),
    instruction:
      "Return only a corrected JSON response. Do not call tools, repeat a check, or add invalid state changes.",
  };
  let candidate = { ...base, recentMessages: recent, correction };
  let prompt = JSON.stringify(candidate);
  const estimate = estimatorForPass(input);
  let contextChars = system.length + prompt.length;
  let tokenResult = estimate(contextChars);
  while (
    (contextChars > policy.maxContextChars ||
      tokenResult.approximateTokens > policy.maxContextTokens) &&
    recent.length > 0
  ) {
    recent.shift();
    candidate = { ...base, recentMessages: recent, correction };
    prompt = JSON.stringify(candidate);
    contextChars = system.length + prompt.length;
    tokenResult = estimate(contextChars);
  }
  const telemetry: ContextTelemetry = {
    ...baseTelemetry,
    contextChars,
    approximateTokens: tokenResult.approximateTokens,
    tokenEstimateMethod: tokenResult.method,
    sections: {
      ...baseTelemetry.sections,
      repair: { chars: prompt.length, count: 1, omitted: 0 },
    },
  };
  if (
    contextChars > policy.maxContextChars ||
    tokenResult.approximateTokens > policy.maxContextTokens
  ) {
    throw new NarratorContextError(
      contextChars,
      policy.maxContextChars,
      tokenResult.approximateTokens,
      policy.maxContextTokens,
      telemetry,
    );
  }
  return { prompt, telemetry };
}

import type {
  QuestCatalog,
  QuestPortableRecords as DomainQuestPortableRecords,
  QuestSessionState,
} from "./quest-domain.js";
import type { NarrativeDirectorState } from "./narrative-director.js";
import type { EpisodicMemoryExport } from "./optmem.js";
import type { StorySeed } from "./story-seed.js";
import type { PortableWorldEvents } from "./world-events.js";

export type ProviderId = "gemini" | "openrouter" | "custom";

export const PLAYER_ID = "player";

export interface AttributeDefinition {
  id: string;
  name: string;
  description?: string;
  min: number;
  max: number;
  defaultValue: number;
}

export interface ResourceDefinition {
  id: string;
  name: string;
  description?: string;
  min: number;
  max?: number;
  initialValue: number;
}

export interface RelationshipDefinition {
  id: string;
  name: string;
  description?: string;
  min: number;
  max: number;
  defaultValue: number;
}
export interface RelationshipPartyDefinition {
  id: string;
  name: string;
  type: string;
  initialStance: "friendly" | "neutral" | "wary" | "hostile";
  secret?: string;
}

export type EffectOperation = "ADD" | "SUBTRACT" | "SET";

export type AddFactEffect = {
  type: "ADD_FACT";
  text: string;
  visibility?: FactVisibility;
  knownBy?: string[];
  revealableTo?: string[];
};

export type ItemEffect =
  | {
      type: "ATTRIBUTE_CHANGE";
      target: string;
      operation: EffectOperation;
      value: number;
    }
  | {
      type: "RESOURCE_CHANGE";
      target: string;
      operation: EffectOperation;
      value: number;
    }
  | {
      type: "RELATIONSHIP_CHANGE";
      target: string;
      npcId?: string;
      operation: EffectOperation;
      value: number;
    }
  | { type: "ADD_ITEM"; target: string; quantity: number }
  | { type: "REMOVE_ITEM"; target: string; quantity: number }
  | AddFactEffect
  | { type: "REMOVE_FACT"; target: string }
  | { type: "DISCOVER_LORE"; loreId: string }
  | { type: "REVEAL_FACT"; factId: string; npcId: string }
  | { type: "SET_FLAG"; target: string; value: boolean }
  | { type: "NPC_PRESENCE"; npcId: string; present: boolean };
export type NpcLifecycleStatus = "alive" | "dead";
export type NpcLifecycleEffect = {
  type: "NPC_LIFECYCLE_CHANGE";
  npcId: string;
  transition: "ALIVE_TO_DEAD" | "DEAD_TO_ALIVE";
};
export type RegisterNpcEffect = {
  type: "REGISTER_NPC";
  id: string;
  name: string;
  description?: string;
  personality: string[];
  role?: string;
  goals: string[];
};

export type RegisterItemEffect = ItemDefinition & {
  type: "REGISTER_ITEM";
  quantity: number;
};

export type TurnEffect =
  ItemEffect | NpcLifecycleEffect | RegisterNpcEffect | RegisterItemEffect;

export interface ItemDefinition {
  id: string;
  name: string;
  description?: string;
  stackable: boolean;
  maxStack?: number;
  consumable: boolean;
  effects: ItemEffect[];
  tags: string[];
}

export interface PlayerDefinition {
  name: string;
  description?: string;
  background?: string;
  personality?: string;
  notes?: string;
  role?: string;
  pronoun?: "neutral" | "masculine" | "feminine";
  age?: string;
  goal?: string;
  fear?: string;

  attributes: Record<string, number>;
  resources: Record<string, number>;
}

export interface NpcDefinition {
  id: string;
  name: string;
  description?: string;
  personality: string[];
  background?: string;
  role?: string;
  voice?: string;

  goals: string[];
  privateKnowledge: string[];
  initialRelationships: Record<string, number>;
  attributes?: Record<string, number>;
}

export interface Scenario {
  setting: string;
  startingSituation: string;
  worldRules?: string;
  tone?: string;
  genre?: string;
  additionalContext?: string;
  trigger?: string;
  narratorStyle?:
    | "cinematic-second-person"
    | "literary-third-person"
    | "concise-second-person";
  tempo?: "slow" | "medium" | "fast";
  turnLength?: "short" | "medium" | "long";
  pointOfView?: "second-person" | "limited-third-person";
  contentLimits?: string;
  seed?: StorySeed;
}

export interface StartingInventoryEntry {
  itemId: string;
  quantity: number;
  owner?: string;
  place?: string;
}

export interface LorebookRef {
  packId: string;
  version: number;
}

export interface LoreDependency extends LorebookRef {
  digest: string;
}

export type LoreKind =
  | "world"
  | "region"
  | "location"
  | "place"
  | "npc"
  | "faction"
  | "history"
  | "monster"
  | "item"
  | "activity"
  | "other";

export type LoreVisibility = "public" | "narrator" | "discovery";

export interface LoreProvenance {
  sourceId: string;
  sourceUrl?: string;
  license?: string;
  revision?: string;
  canon?: "anime-2004" | "game" | "manhwa" | "original" | "mixed";
  era?: string;
}

export interface LoreMetadata {
  actorId?: string;
  itemId?: string;
  discoverAt?: string[];
  discoveryKeywords?: string[];
  requiredFlag?: string;
  blockedByFlag?: string;
}

export interface LoreEntry {
  id: string;
  kind: LoreKind;
  name: string;
  aliases: string[];
  parentId?: string;
  summary: string;
  body: string;
  tags: string[];
  visibility: LoreVisibility;
  metadata: LoreMetadata;
  provenance: LoreProvenance;
}

export type LoreLinkRelation =
  "PARENT_OF" | "CONNECTED_TO" | "LOCATED_IN" | "PRESENT_AT" | "RELATED_TO";

export interface LoreLink {
  fromId: string;
  toId: string;
  relation: LoreLinkRelation;
}

export const LOREBOOK_FORMAT = "fworld-lorebook";
export const LOREBOOK_VERSION = 1;

export interface LorebookPack {
  format: typeof LOREBOOK_FORMAT;
  version: typeof LOREBOOK_VERSION;
  pack: {
    id: string;
    version: number;
    name: string;
    description?: string;
  };
  entries: LoreEntry[];
  links: LoreLink[];
}

export interface LorePackHeader {
  id: string;
  version: number;
  name: string;
  description?: string;
  entryCount: number;
  linkCount: number;
  digest: string;
}

export interface WorldLocation {
  id: string;
  name: string;
  aliases: string[];
  summary?: string;
  parentId?: string;
  npcIds: string[];
  requiredFlag?: string;
}

export interface WorldConnection {
  fromId: string;
  toId: string;
  blockedByFlag?: string;
}

export interface WorldMap {
  locations: WorldLocation[];
  connections: WorldConnection[];
  flags?: Record<string, boolean>;
}

export type NpcPresenceValue =
  "present" | "absent" | { locationId: string; present?: boolean };

export type NpcPresence = Record<string, NpcPresenceValue>;
export type NpcLifecycle = Record<string, NpcLifecycleStatus>;

export interface StorySummary {
  sessionId: string;
  fromSequence: number;
  toSequence: number;
  summary: string;
  sourceDigest: string;
  visibility: "public" | "private";
  knownBy: string[];
  createdAt: string;
}

export interface ContextSectionTelemetry {
  chars: number;
  count: number;
  omitted: number;
}

export interface ContextTelemetry {
  contextChars: number;
  approximateTokens: number;
  tokenEstimateMethod: string;
  sections: Record<string, ContextSectionTelemetry>;
  selectedLoreIds: string[];
  omissions: string[];
  toolCalls: number;
  repairs: number;
  trace?: AgentTrace;
}

export type AgentTraceFinishReason =
  "stop" | "length" | "content-filter" | "tool-calls" | "error" | "other";

export type AgentTraceCacheReason =
  | "disabled"
  | "unsupported_provider"
  | "unsupported_model"
  | "repair"
  | "final_answer"
  | "provider_rejected"
  | "capacity"
  | "busy";

// How the final narrative was obtained: schema-enforced output, plain legacy
// text, or a legacy text retry after the provider refused schema output.
export type AgentTraceOutputMode = "structured" | "legacy" | "legacy_fallback";

// Stable failure categories. Traces written before structured output existed
// carry no classification at all, which stays distinguishable from "accepted".
export type AgentTraceClassification =
  | "schema_invalid"
  | "json_syntax_invalid"
  | "response_schema_invalid"
  | "tool_input_invalid"
  | "tool_name_unknown"
  | "tool_arguments_invalid"
  | "tool_unavailable"
  | "tool_rejected"
  | "effect_id_invalid"
  | "domain_rejected"
  | "content_filtered"
  | "output_truncated"
  | "timeout"
  | "token_budget_exceeded"
  | "provider_incompatible"
  | "provider_error";

export type AgentTraceEvent =
  | {
      kind: "model";
      elapsedMs: number;
      attempt: number;
      phase: "initial" | "repair";
      status: "started" | "succeeded" | "failed";
      finishReason: AgentTraceFinishReason | null;
      // Optional so pre-cutover traces stay readable; absent means unrecorded.
      outputMode?: AgentTraceOutputMode | null;
      classification?: AgentTraceClassification | null;
    }
  | {
      kind: "tool";
      elapsedMs: number;
      name: string;
      status: "succeeded" | "failed";
      resultChars: number | null;
      reason: string | null;
      classification?: AgentTraceClassification | null;
    }
  | {
      kind: "validation";
      elapsedMs: number;
      status: "accepted" | "rejected";
      reason: string | null;
      textChars: number;
      // Optional: old traces omit it; new runs set the final provider attempt.
      attempt?: number;
      classification?: AgentTraceClassification | null;
    }
  | { kind: "repair"; elapsedMs: number }
  | {
      kind: "outcome";
      elapsedMs: number;
      status: "accepted" | "failed";
      classification: AgentTraceClassification | null;
      attempt: number | null;
      outputMode: AgentTraceOutputMode | null;
    }
  | {
      kind: "cache";
      elapsedMs: number;
      operation: "create" | "reuse" | "bypass" | "invalidate";
      status: "succeeded" | "failed";
      reason: AgentTraceCacheReason | null;
      tokenCount: number | null;
    };

export interface AgentTrace {
  events: AgentTraceEvent[];
  version?: 1;
  dropped: number;
}

export type MessageVisibility = "public" | "private";
export type QuestMemoryTransition =
  | { kind: "offered" }
  | { kind: "accepted" }
  | { kind: "objective_completed"; stageId: string; objectiveId: string }
  | { kind: "stage_completed"; stageId: string }
  | { kind: "completed" }
  | { kind: "failed" }
  | { kind: "abandoned" };

export interface QuestMemoryNote {
  id: string;
  eventId: string;
  runId: string;
  revision: number;
  actor: string;
  sequence: number;
  visibility: MessageVisibility;
  knownBy: string[];
  occurredAt: string;
  questId: string;
  transition: QuestMemoryTransition;
  content: string;
}

export interface GameDefinition {
  id: string;
  title: string;
  description?: string;
  genre?: string;
  tone?: string;
  language?: string;
  ageRating?: "all-ages" | "teen-13-plus" | "adult-18-plus";

  scenario: Scenario;
  attributes: AttributeDefinition[];
  resources: ResourceDefinition[];
  relationshipParties?: RelationshipPartyDefinition[];

  relationships: RelationshipDefinition[];
  items: ItemDefinition[];
  player: PlayerDefinition;
  npcs: NpcDefinition[];
  startingInventory: StartingInventoryEntry[];
  worldMap?: WorldMap;
  startingLocationId?: string;
  lorebookRefs?: LorebookRef[];
  questCatalog?: QuestCatalog;
  updatedAt: string;
}

export interface WorldState {
  location: string;
  time: string;
  scene: string;
  activeCharacters: string[];
  locationId?: string;
  flags?: Record<string, boolean>;
  discoveredLoreIds?: string[];
  npcPresence?: NpcPresence;
  npcLifecycle?: NpcLifecycle;
}

export type FactVisibility = "public" | "private";

export interface Fact {
  id: string;
  text: string;
  visibility: FactVisibility;
  knownBy: string[];
  revealableTo?: string[];
  createdAt: string;
  source: "config" | "story";
}

export interface InventoryEntry {
  itemId: string;
  quantity: number;
  owner?: string;
  place?: string;
}

export interface RelationshipState {
  npcId: string;
  values: Record<string, number>;
}

export interface SessionState {
  attributes: Record<string, number>;
  resources: Record<string, number>;
  inventory: InventoryEntry[];
  relationships: RelationshipState[];
  facts: Fact[];
  world: WorldState;
}

export interface AiConfig {
  provider: ProviderId;
  model: string;
  systemPrompt?: string;
}

export interface GameSession {
  id: string;
  gameId: string;
  definitionSnapshot: GameDefinition;
  state: SessionState;
  ai: AiConfig;
  nextSequence: number;
  updatedAt: string;
  name?: string;
  pinned?: boolean;
  worldMap?: WorldMap;
  lorebookRefs?: LorebookRef[];
}

export type MessageRole = "PLAYER" | "NPC" | "NARRATOR" | "SYSTEM_EVENT";

export type CheckMode = "OFF" | "LOW" | "NORMAL" | "HIGH";

export type CheckOutcome = "FAILURE" | "PARTIAL_SUCCESS" | "SUCCESS";

export interface CheckRecord {
  attributeId: string;
  difficulty: number;
  mode: CheckMode;
  score: number;
  outcome: CheckOutcome;
}

export interface Message {
  id: string;
  sessionId: string;
  turnId: string;
  sequence: number;
  role: MessageRole;
  speakerId?: string;
  content: string;
  visibility?: MessageVisibility;
  knownBy?: string[];
  check?: CheckRecord;
  createdAt: string;
}

export const EXPORT_FORMAT = "fworld-save";
export const EXPORT_VERSION = 1;
export const EXPORT_VERSION_WITH_LORE = 2;
export const EXPORT_VERSION_WITH_QUEST = 3;
export const EXPORT_VERSION_WITH_WORLD_EVENTS = 4;

export interface NarrativeDirectorExport {
  version: 1;
  state: NarrativeDirectorState;
}

export type { EpisodicMemoryExport };

interface ExportBundleBase {
  format: typeof EXPORT_FORMAT;
  exportedAt: string;
  game: GameDefinition;
  session: GameSession;
  messages: Message[];
  narrativeDirector?: NarrativeDirectorExport;
  episodicMemory?: EpisodicMemoryExport;
}

export interface QuestReplayEvidenceV1 {
  version: 1;
  runId: string;
  revision: number;
  beforeSnapshot: QuestSessionState;
  evaluationStates: Array<{ sequence: number; state: SessionState }>;
  definitionSnapshot: GameDefinition;
}

export interface QuestReplayEvidenceV2 {
  version: 2;
  runId: string;
  revision: number;
  firstSequence: number;
  beforeSnapshot: QuestSessionState;
  actionState: SessionState;
  preActionState?: SessionState;
  runMessageIds: string[];
  actionMessageId?: string;
  definitionSnapshot: GameDefinition;
}

export type QuestReplayEvidence = QuestReplayEvidenceV1 | QuestReplayEvidenceV2;

export interface PortableQuestRecords extends DomainQuestPortableRecords {
  memoryNotes: QuestMemoryNote[];
}

export type PortableQuestReplayEvidence =
  | (Omit<QuestReplayEvidenceV1, "definitionSnapshot"> & {
      definitionIndex: number;
    })
  | (Omit<QuestReplayEvidenceV2, "definitionSnapshot"> & {
      definitionIndex: number;
    });

export interface PortableQuestSave {
  version: 5;
  snapshot: QuestSessionState;
  records: PortableQuestRecords;
  replayCoverage: "complete" | "legacy-incomplete";
  npcLifecycleCoverage: "complete" | "legacy-incomplete";
  definitionSnapshots: GameDefinition[];
  replayEvidence: PortableQuestReplayEvidence[];
}

export type ExportBundle =
  | (ExportBundleBase & {
      version: typeof EXPORT_VERSION;
      loreDependencies?: never;
      quest?: never;
    })
  | (ExportBundleBase & {
      version: typeof EXPORT_VERSION_WITH_LORE;
      loreDependencies: LoreDependency[];
      quest?: never;
    })
  | (ExportBundleBase & {
      version: typeof EXPORT_VERSION_WITH_QUEST;
      loreDependencies?: LoreDependency[];
      quest: PortableQuestSave;
    })
  | (ExportBundleBase & {
      version: typeof EXPORT_VERSION_WITH_WORLD_EVENTS;
      loreDependencies?: LoreDependency[];
      quest?: PortableQuestSave;
      worldEvents: PortableWorldEvents;
    });

export const TEMPLATE_FORMAT = "fworld-template";
export const TEMPLATE_VERSION = 1;

export interface GameTemplateBundle {
  format: typeof TEMPLATE_FORMAT;
  version: number;
  exportedAt: string;
  game: Omit<GameDefinition, "id" | "updatedAt">;
  ai?: Pick<AiConfig, "provider" | "model">;
}

/**
 * Player-facing projections of committed quest and memory state: the quest
 * journal and the story recap. Both read authoritative SQLite state only.
 *
 * Director arcs, threads, conflict and stakes are model-written planning text
 * with no per-field visibility, so they are deliberately not projected here.
 */
import type { MemoryWakeEntry } from "../shared/optmem.js";
import {
  canSwitchQuest,
  type QuestEffect,
  type QuestSessionState,
  type QuestStageStatus,
  type QuestStatus,
} from "../shared/quest-domain.js";
import type { GameSession, WorldMap } from "../shared/types.js";
import { sceneParticipants } from "../shared/world.js";
import type { QuestOption } from "./agent/context.js";

/** Living NPCs in the player's current scene. */
export function playerSceneCharacters(
  session: GameSession,
  worldMap: WorldMap | undefined,
): string[] {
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

/**
 * Quests the player may take or drop through a narrative action: the active
 * and available entries of the player's journal, active ones first.
 */
export function questOptionsFor(input: {
  session: GameSession;
  questState: QuestSessionState;
  activeCharacters: readonly string[];
}): QuestOption[] {
  const options = buildQuestJournal(input).flatMap((quest): QuestOption[] =>
    quest.status === "active" || quest.status === "available"
      ? [{ id: quest.id, title: quest.title, status: quest.status }]
      : [],
  );
  return [
    ...options.filter(({ status }) => status === "active"),
    ...options.filter(({ status }) => status === "available"),
  ];
}

export interface JournalEffect {
  kind: "attribute" | "resource" | "relationship" | "item";
  name: string;
  /** Present only for NPCs the player has met or can see. */
  npcName?: string;
  operation: "add" | "subtract" | "set" | "remove";
  amount: number;
}

export interface JournalObjective {
  description: string;
  complete: boolean;
}

export interface JournalStage {
  title: string;
  status: QuestStageStatus;
  /** True when this stage is not needed to complete the quest on its own. */
  optional: boolean;
  objectives: JournalObjective[];
}

export interface JournalQuest {
  id: string;
  title: string;
  description?: string;
  status: QuestStatus;
  switchableFrom?: string;
  exclusiveGroupId?: string;
  completionMode: "all" | "any";
  stages: JournalStage[];
  rewards: JournalEffect[];
  failureConsequences: JournalEffect[];
  abandonConsequences: JournalEffect[];
}

export interface RecapDecision {
  sequence: number;
  kind: "accepted" | "completed" | "failed" | "abandoned";
  questId: string;
  questTitle: string;
}

export interface RecapThread {
  questId: string;
  questTitle: string;
  objective: string;
}

export interface StoryRecap {
  summaries: Array<{
    fromSequence: number;
    toSequence: number;
    summary: string;
  }>;
  decisions: RecapDecision[];
  unresolved: RecapThread[];
}

function knownNpcIds(
  session: GameSession,
  activeCharacters: readonly string[],
): Set<string> {
  return new Set([
    ...activeCharacters,
    ...Object.keys(session.state.world.npcPresence ?? {}),
  ]);
}

function journalEffects(
  effects: readonly QuestEffect[],
  session: GameSession,
  knownNpcs: ReadonlySet<string>,
): JournalEffect[] {
  const definition = session.definitionSnapshot;
  const nameOf = (
    list: ReadonlyArray<{ id: string; name: string }>,
    id: string,
  ) => list.find((entry) => entry.id === id)?.name ?? id;
  return effects.flatMap((effect): JournalEffect[] => {
    switch (effect.type) {
      case "attribute":
        return [
          {
            kind: "attribute",
            name: nameOf(definition.attributes, effect.targetId),
            operation: effect.operation,
            amount: effect.value,
          },
        ];
      case "resource":
        return [
          {
            kind: "resource",
            name: nameOf(definition.resources, effect.targetId),
            operation: effect.operation,
            amount: effect.value,
          },
        ];
      case "relationship": {
        const npc = knownNpcs.has(effect.npcId)
          ? definition.npcs.find((entry) => entry.id === effect.npcId)
          : undefined;
        return [
          {
            kind: "relationship",
            name: nameOf(definition.relationships, effect.relationshipId),
            ...(npc ? { npcName: npc.name } : {}),
            operation: effect.operation,
            amount: effect.value,
          },
        ];
      }
      case "item":
        return [
          {
            kind: "item",
            name: nameOf(definition.items, effect.itemId),
            operation: effect.operation,
            amount: effect.quantity,
          },
        ];
      case "flag":
        // World flags are internal state, not player-facing consequences.
        return [];
    }
  });
}

/**
 * Quests the player can see: locked quests only when the player can switch
 * to them, and available quests only while their issuer is present.
 */
export function buildQuestJournal(input: {
  session: GameSession;
  questState: QuestSessionState;
  activeCharacters: readonly string[];
}): JournalQuest[] {
  const { session, questState, activeCharacters } = input;
  const knownNpcs = knownNpcIds(session, activeCharacters);
  return questState.progress.flatMap((progress): JournalQuest[] => {
    const definition = questState.definitions.find(
      (entry) => entry.id === progress.questId,
    );
    if (!definition) return [];
    const switchableFrom = questState.progress.find((source) =>
      canSwitchQuest(
        questState,
        source.questId,
        definition.id,
        activeCharacters,
      ),
    )?.questId;
    if (progress.status === "locked" && !switchableFrom) return [];
    if (
      progress.status === "available" &&
      definition.issuerNpcId &&
      !activeCharacters.includes(definition.issuerNpcId)
    ) {
      return [];
    }
    const counted = new Set(definition.completion.stageIds);
    return [
      {
        id: definition.id,
        title: definition.title,
        ...(definition.description === undefined
          ? {}
          : { description: definition.description }),
        status: progress.status,
        ...(switchableFrom === undefined ? {} : { switchableFrom }),
        ...(definition.exclusiveGroupId === undefined
          ? {}
          : { exclusiveGroupId: definition.exclusiveGroupId }),
        completionMode: definition.completion.mode,
        stages: progress.stages.flatMap((stage): JournalStage[] => {
          if (stage.status === "locked" || stage.status === "skipped") {
            return [];
          }
          const spec = definition.stages.find(
            (entry) => entry.id === stage.stageId,
          );
          if (!spec) return [];
          return [
            {
              title: spec.title,
              status: stage.status,
              optional:
                !counted.has(spec.id) ||
                (definition.completion.mode === "any" && counted.size > 1),
              objectives: stage.objectives.flatMap((objective) => {
                const item = spec.objectives.find(
                  (entry) => entry.id === objective.objectiveId,
                );
                return item
                  ? [
                      {
                        description: item.description,
                        complete: objective.complete,
                      },
                    ]
                  : [];
              }),
            },
          ];
        }),
        rewards: journalEffects(definition.rewards, session, knownNpcs),
        failureConsequences: journalEffects(
          definition.consequences.failure,
          session,
          knownNpcs,
        ),
        abandonConsequences: journalEffects(
          definition.consequences.abandon,
          session,
          knownNpcs,
        ),
      },
    ];
  });
}

/**
 * Story recap from committed state: player-audience memory summaries, quest
 * decisions in commit order, and open objectives of active quests.
 */
export function buildStoryRecap(input: {
  questState: QuestSessionState;
  journal: readonly JournalQuest[];
  playerMemory: readonly MemoryWakeEntry[];
}): StoryRecap {
  const visible = new Map(input.journal.map((quest) => [quest.id, quest]));
  const decisions: RecapDecision[] = [];
  for (const progress of input.questState.progress) {
    const quest = visible.get(progress.questId);
    if (!quest) continue;
    const add = (kind: RecapDecision["kind"], sequence: number | undefined) => {
      if (sequence === undefined) return;
      decisions.push({
        sequence,
        kind,
        questId: quest.id,
        questTitle: quest.title,
      });
    };
    add("accepted", progress.acceptedAtSequence);
    add("completed", progress.completedAtSequence);
    add("failed", progress.failedAtSequence);
    add("abandoned", progress.abandonedAtSequence);
  }
  decisions.sort(
    (a, b) => a.sequence - b.sequence || a.questId.localeCompare(b.questId),
  );
  const unresolved = input.journal
    .filter((quest) => quest.status === "active")
    .flatMap((quest) =>
      quest.stages
        .filter((stage) => stage.status === "active")
        .flatMap((stage) =>
          stage.objectives
            .filter((objective) => !objective.complete)
            .map((objective) => ({
              questId: quest.id,
              questTitle: quest.title,
              objective: objective.description,
            })),
        ),
    );
  // playerMemory must come from wakeMemory with the player audience, which
  // already excludes NPC-private memory.
  const summaries = input.playerMemory
    .map((entry) => ({
      fromSequence: entry.sourceFromSeq,
      toSequence: entry.sourceToSeq,
      summary: entry.summary,
    }))
    .sort((a, b) => a.fromSequence - b.fromSequence);
  return { summaries, decisions, unresolved };
}

import { createHash } from "node:crypto";

import {
  QUEST_DEFINITION_VERSION,
  QuestDomainError,
  type QuestCondition,
  type QuestDefinition,
  type QuestCommand,
  type QuestSessionState,
} from "../shared/quest-domain.js";
import {
  QuestProposalCandidateSchema,
  type QuestProposalCandidate,
} from "../shared/narrator-response.js";
import type {
  GameDefinition,
  SessionState,
  WorldMap,
} from "../shared/types.js";
import { sceneParticipants } from "../shared/world.js";
import {
  resolveQuestGrounds,
  type QuestGround,
  type QuestGroundEvidence,
} from "../shared/quest-grounds.js";

export type QuestProposalDefinitionDraft = Omit<
  QuestDefinition,
  "provenance"
> & {
  grounds: QuestGround[];
};
type NamedReference = { id: string; name: string };
type NumericOperator = "eq" | "gte" | "lte";
type ProposalCondition =
  QuestProposalCandidate["stages"][number]["objectives"][number]["condition"];

export const MAX_ACTIVE_PROPOSALS = 4;
export const MAX_QUEUED_PROPOSALS = 8;

function proposalFingerprint(
  definition: Pick<QuestDefinition, "issuerNpcId" | "stages">,
): string {
  return JSON.stringify([
    definition.issuerNpcId ?? null,
    definition.stages.map((stage) =>
      stage.objectives.map(({ condition }) =>
        Object.entries(condition).sort(([a], [b]) => a.localeCompare(b)),
      ),
    ),
  ]);
}

export function queuedProposalCount(session: QuestSessionState): number {
  const proposalIds = new Set(
    session.definitions
      .filter((entry) => entry.provenance.kind === "proposal")
      .map((entry) => entry.id),
  );
  return session.progress.filter(
    (entry) => proposalIds.has(entry.questId) && entry.status === "available",
  ).length;
}

export function assertProposalAllowed(
  session: QuestSessionState,
  definition: QuestProposalDefinitionDraft,
): void {
  if (queuedProposalCount(session) >= MAX_QUEUED_PROPOSALS) {
    fail(
      "PROPOSAL_LIMIT",
      "Quest session has reached its queued proposal limit.",
    );
  }
  const fingerprint = proposalFingerprint(definition);
  if (
    session.definitions.some(
      (entry) =>
        entry.provenance.kind === "proposal" &&
        proposalFingerprint(entry) === fingerprint,
    )
  ) {
    fail(
      "PROPOSAL_DUPLICATE",
      "An equivalent structured proposal already exists.",
    );
  }
}

export function assertProposalCommandAllowed(
  session: QuestSessionState,
  command: QuestCommand,
): void {
  if (command.type !== "accept" && command.type !== "switch_side") return;
  const targetId =
    command.type === "accept" ? command.questId : command.toQuestId;
  const target = session.definitions.find((entry) => entry.id === targetId);
  if (target?.provenance.kind !== "proposal") return;
  const proposalIds = new Set(
    session.definitions
      .filter((entry) => entry.provenance.kind === "proposal")
      .map((entry) => entry.id),
  );
  const active = session.progress.filter(
    (entry) =>
      entry.status === "active" &&
      proposalIds.has(entry.questId) &&
      (command.type !== "switch_side" || entry.questId !== command.fromQuestId),
  ).length;
  if (active >= MAX_ACTIVE_PROPOSALS) {
    fail(
      "PROPOSAL_LIMIT",
      "Quest session has reached its active proposal limit.",
    );
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

function fail(code: string, message: string): never {
  throw new QuestDomainError(code, message);
}

function normalizedLabel(value: string): string {
  return value.normalize("NFKC").trim();
}

function resolveReference<T extends NamedReference>(input: {
  kind: string;
  label: string;
  entries: readonly T[];
  labels(entry: T): readonly string[];
}): T {
  const uniqueIds = new Set<string>();
  const matches = new Map<string, T>();
  const query = normalizedLabel(input.label);
  for (const entry of input.entries) {
    if (uniqueIds.has(entry.id)) {
      fail(
        "INVALID_REFERENCE",
        `${input.kind} contains duplicate canonical ids.`,
      );
    }
    uniqueIds.add(entry.id);
    if (
      entry.id === input.label ||
      input.labels(entry).some((label) => normalizedLabel(label) === query)
    ) {
      matches.set(entry.id, entry);
    }
  }
  if (matches.size === 0) {
    fail(
      "INVALID_REFERENCE",
      `${input.kind} reference is not in this session.`,
    );
  }
  if (matches.size > 1) {
    fail("AMBIGUOUS_REFERENCE", `${input.kind} reference is ambiguous.`);
  }
  const [match] = matches.values();
  if (match === undefined) {
    fail(
      "INVALID_REFERENCE",
      `${input.kind} reference is not in this session.`,
    );
  }
  return match;
}

function reachableLocationIds(
  worldMap: WorldMap | undefined,
  state: SessionState,
): Set<string> {
  if (!worldMap) return new Set();
  const locations = new Map(
    worldMap.locations.map((location) => [location.id, location]),
  );
  const startId = state.world.locationId;
  if (startId === undefined || !locations.has(startId)) return new Set();

  const reachable = new Set([startId]);
  const pending = [startId];
  while (pending.length > 0) {
    const currentId = pending.pop();
    if (currentId === undefined) continue;
    for (const connection of worldMap.connections) {
      const nextId =
        connection.fromId === currentId
          ? connection.toId
          : connection.toId === currentId
            ? connection.fromId
            : undefined;
      if (nextId === undefined || reachable.has(nextId)) continue;
      const destination = locations.get(nextId);
      if (!destination) continue;
      if (
        connection.blockedByFlag !== undefined &&
        state.world.flags?.[connection.blockedByFlag] === true
      ) {
        continue;
      }
      if (
        destination.requiredFlag !== undefined &&
        state.world.flags?.[destination.requiredFlag] !== true
      ) {
        continue;
      }
      reachable.add(nextId);
      pending.push(nextId);
    }
  }
  return reachable;
}

function ensureNpcReachable(input: {
  npcId: string;
  worldMap: WorldMap | undefined;
  state: SessionState;
  knownNpcIds: string[];
  reachableLocations: ReadonlySet<string>;
}): void {
  if (input.state.world.npcLifecycle?.[input.npcId] === "dead") {
    fail("UNREACHABLE_REFERENCE", "NPC is dead in this session.");
  }
  if (
    sceneParticipants(
      input.worldMap,
      input.state.world.locationId,
      input.state.world.npcPresence,
      input.knownNpcIds,
      input.state.world.npcLifecycle,
    ).includes(input.npcId)
  ) {
    return;
  }
  const presence = input.state.world.npcPresence?.[input.npcId];
  if (
    presence === "absent" ||
    (typeof presence === "object" && presence.present === false)
  ) {
    fail("UNREACHABLE_REFERENCE", "NPC reference is absent from this session.");
  }
  if (presence === "present") return;
  const presenceLocationId =
    presence !== undefined && typeof presence === "object"
      ? presence.locationId
      : undefined;
  const presenceCanOccupyLocation =
    presence !== undefined &&
    typeof presence === "object" &&
    presence.present !== false;
  const mapHasReachableNpc =
    input.worldMap?.locations.some(
      (location) =>
        input.reachableLocations.has(location.id) &&
        (presenceLocationId === undefined
          ? location.npcIds.includes(input.npcId)
          : presenceLocationId === location.id && presenceCanOccupyLocation),
    ) === true;
  if (!mapHasReachableNpc) {
    fail(
      "UNREACHABLE_REFERENCE",
      "NPC reference is not reachable in this session.",
    );
  }
}

function resolveNumericCondition(input: {
  kind: string;
  id: string;
  operator: NumericOperator;
  value: number;
  min: number;
  max?: number;
}): void {
  const { min, max, operator, value } = input;
  const impossible =
    !Number.isFinite(min) ||
    (max !== undefined && (!Number.isFinite(max) || min > max)) ||
    (operator === "eq" &&
      (value < min || (max !== undefined && value > max))) ||
    (operator === "gte" && max !== undefined && value > max) ||
    (operator === "lte" && value < min);
  if (impossible) {
    fail(
      "UNSATISFIABLE_CONDITION",
      `${input.kind} condition for "${input.id}" cannot be satisfied.`,
    );
  }
}

function resolveFlag(input: { label: string; state: SessionState }): string {
  const flags = input.state.world.flags ?? {};
  if (!Object.hasOwn(flags, input.label)) {
    fail(
      "UNSATISFIABLE_CONDITION",
      "Flag is absent from canonical session state.",
    );
  }
  return input.label;
}

function compileCondition(input: {
  condition: ProposalCondition;
  game: GameDefinition;
  state: SessionState;
  worldMap: WorldMap | undefined;
  proposerNpcId?: string;
  reachableLocations: ReadonlySet<string>;
}): QuestCondition {
  const {
    condition,
    game,
    state,
    worldMap,
    proposerNpcId,
    reachableLocations,
  } = input;
  const knownNpcIds = game.npcs.map((npc) => npc.id);
  switch (condition.kind) {
    case "flag":
      return {
        kind: "flag",
        flagId: resolveFlag({
          label: condition.flagName,
          state,
        }),
        equals: condition.equals,
      };
    case "location": {
      if (!worldMap) {
        fail(
          "INVALID_REFERENCE",
          "Location references require the pinned session map.",
        );
      }
      const location = resolveReference({
        kind: "location",
        label: condition.locationName,
        entries: worldMap.locations,
        labels: (entry) => [entry.name, ...entry.aliases],
      });
      if (!reachableLocations.has(location.id)) {
        fail(
          "UNREACHABLE_REFERENCE",
          "Location reference is not reachable from the current state.",
        );
      }
      return { kind: "location", locationId: location.id };
    }
    case "npc_presence": {
      const npc = resolveReference({
        kind: "NPC",
        label: condition.npcName,
        entries: game.npcs,
        labels: (entry) => [entry.name],
      });
      if (condition.present)
        ensureNpcReachable({
          npcId: npc.id,
          worldMap,
          state,
          reachableLocations,
          knownNpcIds,
        });
      return {
        kind: "npc_presence",
        npcId: npc.id,
        present: condition.present,
      };
    }
    case "npc_lifecycle":
    case "npc_lifecycle_changed": {
      const npc = resolveReference({
        kind: "NPC",
        label: condition.npcName,
        entries: game.npcs,
        labels: (entry) => [entry.name],
      });
      return condition.kind === "npc_lifecycle"
        ? { kind: "npc_lifecycle", npcId: npc.id, status: condition.status }
        : {
            kind: "npc_lifecycle_changed",
            npcId: npc.id,
            from: condition.from,
            to: condition.to,
          };
    }
    case "attribute": {
      const attribute = resolveReference({
        kind: "attribute",
        label: condition.targetName,
        entries: game.attributes,
        labels: (entry) => [entry.name],
      });
      if (!Object.hasOwn(state.attributes, attribute.id)) {
        fail(
          "UNSATISFIABLE_CONDITION",
          "Attribute is absent from canonical session state.",
        );
      }
      resolveNumericCondition({
        kind: "attribute",
        id: attribute.id,
        operator: condition.operator,
        value: condition.value,
        min: attribute.min,
        max: attribute.max,
      });
      return {
        kind: "attribute",
        id: attribute.id,
        operator: condition.operator,
        value: condition.value,
      };
    }
    case "resource": {
      const resource = resolveReference({
        kind: "resource",
        label: condition.targetName,
        entries: game.resources,
        labels: (entry) => [entry.name],
      });
      if (!Object.hasOwn(state.resources, resource.id)) {
        fail(
          "UNSATISFIABLE_CONDITION",
          "Resource is absent from canonical session state.",
        );
      }
      resolveNumericCondition({
        kind: "resource",
        id: resource.id,
        operator: condition.operator,
        value: condition.value,
        min: resource.min,
        ...(resource.max === undefined ? {} : { max: resource.max }),
      });
      return {
        kind: "resource",
        id: resource.id,
        operator: condition.operator,
        value: condition.value,
      };
    }
    case "relationship": {
      const npc = resolveReference({
        kind: "NPC",
        label: condition.npcName,
        entries: game.npcs,
        labels: (entry) => [entry.name],
      });
      ensureNpcReachable({
        npcId: npc.id,
        worldMap,
        state,
        reachableLocations,
        knownNpcIds,
      });
      const relationship = resolveReference({
        kind: "relationship",
        label: condition.relationshipName,
        entries: game.relationships,
        labels: (entry) => [entry.name],
      });
      const relationshipState = state.relationships.find(
        (entry) => entry.npcId === npc.id,
      );
      if (
        !relationshipState ||
        !Object.hasOwn(relationshipState.values, relationship.id)
      ) {
        fail(
          "UNSATISFIABLE_CONDITION",
          "Relationship is absent from canonical session state.",
        );
      }
      resolveNumericCondition({
        kind: "relationship",
        id: relationship.id,
        operator: condition.operator,
        value: condition.value,
        min: relationship.min,
        max: relationship.max,
      });
      return {
        kind: "relationship",
        npcId: npc.id,
        relationshipId: relationship.id,
        operator: condition.operator,
        value: condition.value,
      };
    }
    case "item_quantity": {
      const item = resolveReference({
        kind: "item",
        label: condition.itemName,
        entries: game.items,
        labels: (entry) => [entry.name],
      });
      return {
        kind: "item_quantity",
        itemId: item.id,
        operator: condition.operator,
        quantity: condition.quantity,
      };
    }
    case "fact": {
      const query = normalizedLabel(condition.factText);
      const visibleFacts = state.facts.filter(
        (fact) =>
          fact.visibility === "public" ||
          fact.knownBy.includes(proposerNpcId ?? "player"),
      );
      const matches = new Map(
        visibleFacts
          .filter((fact) => normalizedLabel(fact.text) === query)
          .map((fact) => [fact.id, fact]),
      );
      if (matches.size === 0) {
        fail(
          "INVALID_REFERENCE",
          "Fact text is not available to the selected NPC.",
        );
      }
      if (matches.size > 1) {
        fail(
          "AMBIGUOUS_REFERENCE",
          "Fact text is ambiguous in canonical session state.",
        );
      }
      const [fact] = matches.values();
      if (fact === undefined) {
        fail(
          "INVALID_REFERENCE",
          "Fact text is not available to the selected NPC.",
        );
      }
      return { kind: "fact", factId: fact.id, present: condition.present };
    }
    default: {
      const unsupported: never = condition;
      void unsupported;
      return fail(
        "UNSUPPORTED_CONDITION",
        "Quest proposal condition is unsupported.",
      );
    }
  }
}

function generatedId(eventId: string, path: string): string {
  const digest = createHash("sha256")
    .update(`${eventId}\u0000${path}`)
    .digest("hex");
  return `${path.split("/")[0]}-${digest}`;
}

export function compileQuestProposal(
  candidate: QuestProposalCandidate,
  input: {
    game: GameDefinition;
    state: SessionState;
    worldMap: WorldMap | undefined;
    proposerNpcId?: string;
    eventId: string;
    questIds?: readonly string[];
    evidence: QuestGroundEvidence;
  },
): QuestProposalDefinitionDraft {
  let proposal: QuestProposalCandidate;
  try {
    proposal = QuestProposalCandidateSchema.parse(candidate);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Invalid shape.";
    throw new QuestDomainError("INVALID_PROPOSAL", detail);
  }
  if (!SAFE_ID.test(input.eventId)) {
    fail("INVALID_REFERENCE", "Proposal event id is invalid.");
  }
  const grounding = resolveQuestGrounds(proposal.grounds, input.evidence);
  if (!grounding.ok) fail("UNGROUNDED_PROPOSAL", grounding.reason);
  const proposer =
    input.proposerNpcId === undefined
      ? undefined
      : input.game.npcs.find((npc) => npc.id === input.proposerNpcId);
  const knownNpcIds = input.game.npcs.map((npc) => npc.id);
  const sceneNpcIds = sceneParticipants(
    input.worldMap,
    input.state.world.locationId,
    input.state.world.npcPresence,
    knownNpcIds,
    input.state.world.npcLifecycle,
  );
  if (
    input.proposerNpcId !== undefined &&
    (!proposer || !sceneNpcIds.includes(input.proposerNpcId))
  ) {
    fail(
      "NPC_UNAVAILABLE",
      "Selected proposal speaker is not active in this session.",
    );
  }
  const reachableLocations = reachableLocationIds(input.worldMap, input.state);
  if (proposer) {
    ensureNpcReachable({
      npcId: proposer.id,
      worldMap: input.worldMap,
      state: input.state,
      reachableLocations,
      knownNpcIds,
    });
  }
  const id = generatedId(input.eventId, "quest");
  const reservedQuestIds = new Set([
    ...(input.questIds ?? []),
    ...(input.game.questCatalog?.quests.map((quest) => quest.id) ?? []),
  ]);
  if (reservedQuestIds.has(id)) {
    fail("ID_COLLISION", "Generated quest id already exists in this session.");
  }
  const stageIds = proposal.stages.map((_, index) =>
    generatedId(input.eventId, `stage/${index + 1}`),
  );
  const stages = proposal.stages.map((stage, stageIndex) => {
    const stageId = stageIds[stageIndex];
    if (stageId === undefined) {
      fail("INVALID_PROPOSAL", "Quest stage id generation failed.");
    }
    const previousStageId =
      stageIndex === 0 ? undefined : stageIds[stageIndex - 1];
    return {
      id: stageId,
      title: stage.title,
      ...(previousStageId === undefined
        ? {}
        : { requires: { mode: "all" as const, stageIds: [previousStageId] } }),
      objectives: stage.objectives.map((objective, objectiveIndex) => ({
        id: generatedId(
          input.eventId,
          `objective/${stageIndex + 1}/${objectiveIndex + 1}`,
        ),
        description: objective.description,
        condition: compileCondition({
          condition: objective.condition,
          game: input.game,
          state: input.state,
          worldMap: input.worldMap,
          reachableLocations,
          ...(proposer === undefined ? {} : { proposerNpcId: proposer.id }),
        }),
      })),
    };
  });

  return {
    version: QUEST_DEFINITION_VERSION,
    revision: 1,
    id,
    title: proposal.title,
    grounds: grounding.grounds,
    ...(proposal.description === null
      ? {}
      : { description: proposal.description }),
    ...(proposer === undefined ? {} : { issuerNpcId: proposer.id }),
    prerequisites: [],
    excludesQuestIds: [],
    stages,
    completion: { mode: "all", stageIds },
    rewards: [],
    consequences: { failure: [], abandon: [] },
  };
}

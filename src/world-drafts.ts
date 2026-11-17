import { parseTemplate, type TemplateDraft } from "./template";
import type { GameDefinition, NpcDefinition } from "./types";
import {
  validateDefinition,
  validatePlayability,
} from "../shared/validation.js";
import type { StorySeed, WorldSeedCandidate } from "../shared/story-seed";

type DraftIdentity = Pick<GameDefinition, "id" | "updatedAt">;

function withNewDraftDefaults(draft: TemplateDraft): TemplateDraft {
  return {
    ...draft,
    ageRating: draft.ageRating ?? "teen-13-plus",
    scenario: {
      ...draft.scenario,
      narratorStyle: draft.scenario.narratorStyle ?? "cinematic-second-person",
      tempo: draft.scenario.tempo ?? "medium",
      turnLength: draft.scenario.turnLength ?? "medium",
      pointOfView: draft.scenario.pointOfView ?? "second-person",
    },
    player: { ...draft.player, pronoun: draft.player.pronoun ?? "neutral" },
  };
}

export function buildBlankDraft({
  id,
  updatedAt,
}: DraftIdentity): GameDefinition {
  return {
    id,
    updatedAt,
    title: "",
    description: "",
    ageRating: "teen-13-plus",
    scenario: {
      setting: "",
      startingSituation: "",
      narratorStyle: "cinematic-second-person",
      tempo: "medium",
      turnLength: "medium",
      pointOfView: "second-person",
    },
    attributes: [],
    resources: [],
    relationshipParties: [],
    relationships: [],
    items: [],
    player: { name: "", pronoun: "neutral", attributes: {}, resources: {} },
    npcs: [],
    startingInventory: [],
  };
}

export function buildBuiltinDraft(
  bundle: unknown,
  { id, updatedAt }: DraftIdentity,
): GameDefinition {
  const { draft } = parseTemplate(bundle);
  return { ...withNewDraftDefaults(draft), id, updatedAt };
}

export function buildSavedTemplateDraft(
  bundle: unknown,
  createIdentity: () => DraftIdentity,
): GameDefinition {
  const { draft } = parseTemplate(bundle);
  return { ...draft, ...createIdentity() };
}

function seededNpc(
  character: WorldSeedCandidate["characters"][number],
  index: number,
): NpcDefinition {
  return {
    id: `npc-${index + 1}`,
    name: character.name,
    ...(character.role === undefined ? {} : { role: character.role }),
    ...(character.description === undefined
      ? {}
      : { description: character.description }),
    personality: [...character.personality],
    goals: character.goal === undefined ? [] : [character.goal],
    privateKnowledge: [],
    initialRelationships: {},
  };
}

// Fills only existing definition fields, so a generated draft is an ordinary
// unsaved draft: the editor, save, start and template paths need no new case.
export function buildSeededDraft(
  candidate: WorldSeedCandidate,
  seed: StorySeed,
  identity: DraftIdentity,
): GameDefinition {
  const base = buildBlankDraft(identity);
  return {
    ...base,
    title: candidate.title,
    description: candidate.description ?? "",
    ...(candidate.genre === undefined ? {} : { genre: candidate.genre }),
    ...(candidate.tone === undefined ? {} : { tone: candidate.tone }),
    scenario: {
      ...base.scenario,
      setting: candidate.setting,
      startingSituation: candidate.openingHook,
      worldRules: candidate.worldRules,
      ...(candidate.genre === undefined ? {} : { genre: candidate.genre }),
      ...(candidate.tone === undefined ? {} : { tone: candidate.tone }),
      seed,
    },
    player: {
      ...base.player,
      name: candidate.player.name,
      ...(candidate.player.role === undefined
        ? {}
        : { role: candidate.player.role }),
      ...(candidate.player.goal === undefined
        ? {}
        : { goal: candidate.player.goal }),
    },
    npcs: candidate.characters.map(seededNpc),
  };
}

// A generated candidate may only be offered as a preview once it forms a draft
// the existing save and start paths accept: validateDefinition checks every
// generated id and reference, validatePlayability checks the fields Start
// requires. Preview identity is fixed, so no game id is consumed.
export function seededDraftProblems(
  candidate: WorldSeedCandidate,
  seed: StorySeed,
): string[] {
  const draft = buildSeededDraft(candidate, seed, {
    id: "seed-preview",
    updatedAt: new Date(0).toISOString(),
  });
  return [...validateDefinition(draft), ...validatePlayability(draft)];
}

import {
  EXPORT_FORMAT,
  EXPORT_VERSION,
  EXPORT_VERSION_WITH_LORE,
  EXPORT_VERSION_WITH_QUEST,
  EXPORT_VERSION_WITH_WORLD_EVENTS,
  PLAYER_ID,
  type CheckRecord,
  type EpisodicMemoryExport,
  type ExportBundle,
  type GameDefinition,
  type GameSession,
  type ItemEffect,
  type LoreDependency,
  type Message,
  type NarrativeDirectorExport,
  type PortableQuestSave,
  type PortableQuestReplayEvidence,
  type QuestMemoryNote,
  type QuestMemoryTransition,
  type QuestReplayEvidence,
  type QuestReplayEvidenceV1,
  type QuestReplayEvidenceV2,
  type SessionState,
} from "./types.js";
import {
  NARRATIVE_DIRECTOR_VERSION,
  parseNarrativeDirectorState,
  validateNarrativeDirectorReferences,
} from "./narrative-director.js";
import {
  buildMemoryScopeKey,
  computeMemoryDigest,
  OPTMEM_SCHEMA_VERSION,
  type EpisodicMemoryNote,
  type MemoryNoteSupersession,
} from "./optmem.js";
import {
  createQuestReferenceIndex,
  createQuestRuntimeContext,
  createQuestSessionState,
  parseQuestCatalog,
  parseQuestPortableRecords,
  parseQuestSessionState,
  reduceQuestSession,
  type QuestEventRecord,
  type QuestVerifiedEvent,
  type QuestReferenceIndex,
  type QuestSessionState,
} from "./quest-domain.js";
import {
  hasUnanchoredFactWitness,
  replayQuestRun,
} from "./quest-run-replay.js";
import { buildInitialState } from "./engine.js";
import { sceneParticipants, validateWorldMap } from "./world.js";
import { normalizeNarratorSystemPrompt } from "./narrator-prompt.js";
import { parseStorySeed } from "./story-seed.js";
import {
  parsePortableWorldEvents,
  type PortableWorldEvents,
  type CommittedWorldEvent,
} from "./world-events.js";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function validateOptionalTextFields(
  value: unknown,
  fields: readonly string[],
  label: string,
): string[] {
  if (!isObject(value)) return [];
  return fields.flatMap((field) =>
    value[field] !== undefined && typeof value[field] !== "string"
      ? [`${label}.${field} harus string.`]
      : [],
  );
}

const DANGEROUS_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export function hasDangerousKeysDeep(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasDangerousKeysDeep);
  if (!isObject(value)) return false;
  return Object.keys(value).some(
    (key) => DANGEROUS_KEYS.has(key) || hasDangerousKeysDeep(value[key]),
  );
}
const EFFECT_TYPES: Record<string, true> = {
  ATTRIBUTE_CHANGE: true,
  RESOURCE_CHANGE: true,
  RELATIONSHIP_CHANGE: true,
  ADD_ITEM: true,
  REMOVE_ITEM: true,
  ADD_FACT: true,
  REMOVE_FACT: true,
  DISCOVER_LORE: true,
  REVEAL_FACT: true,
  SET_FLAG: true,
  NPC_PRESENCE: true,
};

const EFFECT_OPERATIONS: Record<string, true> = {
  ADD: true,
  SUBTRACT: true,
  SET: true,
};

const AGE_RATINGS: Record<string, true> = {
  "all-ages": true,
  "teen-13-plus": true,
  "adult-18-plus": true,
};
const RELATIONSHIP_STANCES: Record<string, true> = {
  friendly: true,
  neutral: true,
  wary: true,
  hostile: true,
};
const NARRATOR_STYLES: Record<string, true> = {
  "cinematic-second-person": true,
  "literary-third-person": true,
  "concise-second-person": true,
};
const SCENARIO_TEMPOS: Record<string, true> = {
  slow: true,
  medium: true,
  fast: true,
};
const TURN_LENGTHS: Record<string, true> = {
  short: true,
  medium: true,
  long: true,
};
const POINTS_OF_VIEW: Record<string, true> = {
  "second-person": true,
  "limited-third-person": true,
};
const PLAYER_PRONOUNS: Record<string, true> = {
  neutral: true,
  masculine: true,
  feminine: true,
};

function hasAllowedValue(
  value: unknown,
  allowed: Record<string, true>,
): boolean {
  return typeof value === "string" && Object.hasOwn(allowed, value);
}
const MAX_LOREBOOK_REFS = 8;
const SAFE_REFERENCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_LORE_ID =
  /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function validateLorebookRefs(raw: unknown, label: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return [`${label} must be an array.`];
  const errors: string[] = [];
  if (raw.length > MAX_LOREBOOK_REFS) {
    errors.push(`${label} exceeds ${MAX_LOREBOOK_REFS} references.`);
  }
  const seen = new Set<string>();
  raw.forEach((value, index) => {
    if (!isObject(value)) {
      errors.push(`${label}[${index}] must be an object.`);
      return;
    }
    if (
      typeof value.packId !== "string" ||
      !SAFE_REFERENCE_ID.test(value.packId) ||
      DANGEROUS_KEYS.has(value.packId.toLowerCase())
    ) {
      errors.push(`${label}[${index}].packId is unsafe or invalid.`);
    }
    if (
      typeof value.version !== "number" ||
      !Number.isSafeInteger(value.version) ||
      value.version < 1
    ) {
      errors.push(
        `${label}[${index}].version must be a positive safe integer.`,
      );
    }
    if (typeof value.packId === "string" && typeof value.version === "number") {
      const key = `${value.packId}\\u0000${value.version}`;
      if (seen.has(key))
        errors.push(`${label} contains a duplicate reference.`);
      seen.add(key);
    }
    if (
      Object.keys(value).some((key) => key !== "packId" && key !== "version")
    ) {
      errors.push(`${label}[${index}] contains unsupported fields.`);
    }
  });
  return errors;
}
function isSafeReferenceId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    SAFE_REFERENCE_ID.test(value) &&
    !DANGEROUS_KEYS.has(value.toLowerCase())
  );
}

function sameLorebookRefs(left: unknown, right: unknown): boolean {
  const normalize = (value: unknown): string[] | undefined => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((entry) => !isObject(entry))) {
      return undefined;
    }
    return value
      .map((entry) => `${String(entry.packId)}\\u0000${String(entry.version)}`)
      .sort();
  };
  const leftKeys = normalize(left);
  const rightKeys = normalize(right);
  return (
    leftKeys !== undefined &&
    rightKeys !== undefined &&
    JSON.stringify(leftKeys) === JSON.stringify(rightKeys)
  );
}

export function validateDefinition(game: GameDefinition): string[] {
  const errors: string[] = [];
  if (hasDangerousKeysDeep(game)) {
    errors.push("Game mengandung key berbahaya.");
  }
  if (typeof game.id !== "string" || !game.id.trim()) {
    errors.push("Game harus memiliki id string tidak kosong.");
  }
  if (typeof game.title !== "string") {
    errors.push("Game harus memiliki title string.");
  }
  if (
    game.ageRating !== undefined &&
    !hasAllowedValue(game.ageRating, AGE_RATINGS)
  ) {
    errors.push("ageRating tidak dikenal.");
  }
  if (
    game.relationshipParties !== undefined &&
    !Array.isArray(game.relationshipParties)
  ) {
    errors.push("relationshipParties harus array.");
  }
  if (isObject(game.scenario)) {
    if (typeof game.scenario.setting !== "string")
      errors.push("scenario.setting harus string.");
    if (typeof game.scenario.startingSituation !== "string")
      errors.push("scenario.startingSituation harus string.");
    errors.push(
      ...validateOptionalTextFields(
        game.scenario,
        ["trigger", "contentLimits"],
        "scenario",
      ),
    );
    for (const [field, value, allowed] of [
      ["narratorStyle", game.scenario.narratorStyle, NARRATOR_STYLES],
      ["tempo", game.scenario.tempo, SCENARIO_TEMPOS],
      ["turnLength", game.scenario.turnLength, TURN_LENGTHS],
      ["pointOfView", game.scenario.pointOfView, POINTS_OF_VIEW],
    ] as const) {
      if (value !== undefined && !hasAllowedValue(value, allowed)) {
        errors.push(`scenario.${field} tidak dikenal.`);
      }
    }
    if (game.scenario.seed !== undefined) {
      try {
        parseStorySeed(game.scenario.seed);
      } catch (error) {
        errors.push(
          error instanceof Error ? error.message : "scenario.seed tidak valid.",
        );
      }
    }
  } else {
    errors.push("Game harus memiliki scenario object.");
  }
  if (!isObject(game.player)) {
    errors.push("Game harus memiliki player object.");
  } else {
    errors.push(
      ...validateOptionalTextFields(
        game.player,
        ["role", "age", "goal", "fear"],
        "player",
      ),
    );
    if (
      game.player.pronoun !== undefined &&
      !hasAllowedValue(game.player.pronoun, PLAYER_PRONOUNS)
    ) {
      errors.push("player.pronoun tidak dikenal.");
    }
  }
  for (const section of [
    "attributes",
    "resources",
    "relationships",
    "items",
    "npcs",
    "startingInventory",
  ] as const) {
    if (!Array.isArray(game[section])) {
      errors.push(`Bagian ${section} hilang atau bukan array.`);
    }
  }
  if (errors.length > 0) return errors;

  if (typeof game.player.name !== "string")
    errors.push("player.name harus string.");
  if (!isObject(game.player.attributes))
    errors.push("player.attributes harus object.");
  if (!isObject(game.player.resources))
    errors.push("player.resources harus object.");
  if (errors.length > 0) return errors;

  const unique = (ids: string[], label: string) => {
    const seen = new Set<string>();
    ids.forEach((id, index) => {
      if (typeof id !== "string" || !id.trim())
        errors.push(`${label}[${index}].id kosong.`);
      else if (seen.has(id))
        errors.push(`${label}[${index}].id duplikat: ${id}.`);
      seen.add(id);
    });
    return seen;
  };
  if (game.relationshipParties !== undefined) {
    const partyIds = new Set<string>();
    const partyNames = new Set<string>();
    game.relationshipParties.forEach((party, index) => {
      if (!isObject(party)) {
        errors.push(`relationshipParties[${index}] harus object.`);
        return;
      }
      if (typeof party.id !== "string" || !party.id.trim()) {
        errors.push(`relationshipParties[${index}].id kosong.`);
      } else if (partyIds.has(party.id)) {
        errors.push(`relationshipParties[${index}].id duplikat: ${party.id}.`);
      } else {
        partyIds.add(party.id);
      }
      if (typeof party.name !== "string" || !party.name.trim()) {
        errors.push(
          `relationshipParties[${index}].name harus string tidak kosong.`,
        );
      } else {
        const normalizedName = party.name
          .normalize("NFKC")
          .trim()
          .replace(/\s+/gu, " ")
          .toLowerCase();
        if (partyNames.has(normalizedName)) {
          errors.push(`relationshipParties[${index}].name duplikat.`);
        } else {
          partyNames.add(normalizedName);
        }
      }
      if (typeof party.type !== "string" || !party.type.trim()) {
        errors.push(
          `relationshipParties[${index}].type harus string tidak kosong.`,
        );
      }
      if (!hasAllowedValue(party.initialStance, RELATIONSHIP_STANCES)) {
        errors.push(
          `relationshipParties[${index}].initialStance tidak dikenal.`,
        );
      }
      errors.push(
        ...validateOptionalTextFields(
          party,
          ["secret"],
          `relationshipParties[${index}]`,
        ),
      );
    });
  }
  const attributeIds = unique(
    game.attributes.map((a) => a.id),
    "attributes",
  );
  const resourceIds = unique(
    game.resources.map((r) => r.id),
    "resources",
  );
  const relationshipIds = unique(
    game.relationships.map((r) => r.id),
    "relationships",
  );
  const itemIds = unique(
    game.items.map((i) => i.id),
    "items",
  );
  const npcIds = unique(
    game.npcs.map((n) => n.id),
    "npcs",
  );
  errors.push(...validateLorebookRefs(game.lorebookRefs, "lorebookRefs"));
  const hasLoreRefs =
    Array.isArray(game.lorebookRefs) && game.lorebookRefs.length > 0;
  if (game.worldMap !== undefined) {
    errors.push(...validateWorldMap(game.worldMap, [...npcIds]));
  }
  if (game.startingLocationId !== undefined) {
    if (!isSafeReferenceId(game.startingLocationId)) {
      errors.push("startingLocationId is unsafe or invalid.");
    } else if (game.worldMap === undefined && !hasLoreRefs) {
      errors.push(
        "startingLocationId requires a worldMap or bound lorebookRefs.",
      );
    } else if (
      isObject(game.worldMap) &&
      Array.isArray(game.worldMap.locations) &&
      !game.worldMap.locations.some(
        (location) =>
          isObject(location) && location.id === game.startingLocationId,
      ) &&
      !hasLoreRefs
    ) {
      errors.push("startingLocationId is not present in worldMap.");
    }
  } else if (
    isObject(game.worldMap) &&
    Array.isArray(game.worldMap.locations) &&
    game.worldMap.locations.length > 0 &&
    !hasLoreRefs
  ) {
    errors.push("A standalone worldMap requires startingLocationId.");
  }

  for (const attribute of game.attributes) {
    if (typeof attribute.name !== "string")
      errors.push(`attributes "${attribute.id}": name harus string.`);
    if (!Number.isFinite(attribute.min) || !Number.isFinite(attribute.max)) {
      errors.push(`attributes "${attribute.id}": min/max harus angka finite.`);
      continue;
    }
    if (!Number.isFinite(attribute.defaultValue)) {
      errors.push(
        `attributes "${attribute.id}": defaultValue harus angka finite.`,
      );
      continue;
    }
    if (attribute.min > attribute.max)
      errors.push(`attributes "${attribute.id}": min melebihi max.`);
    if (
      attribute.defaultValue < attribute.min ||
      attribute.defaultValue > attribute.max
    ) {
      errors.push(
        `attributes "${attribute.id}": defaultValue di luar rentang.`,
      );
    }
  }
  for (const resource of game.resources) {
    if (typeof resource.name !== "string")
      errors.push(`resources "${resource.id}": name harus string.`);
    if (
      !Number.isFinite(resource.min) ||
      !Number.isFinite(resource.initialValue)
    ) {
      errors.push(
        `resources "${resource.id}": min/initialValue harus angka finite.`,
      );
      continue;
    }
    if (resource.max !== undefined && !Number.isFinite(resource.max)) {
      errors.push(`resources "${resource.id}": max harus angka finite.`);
      continue;
    }
    if (resource.max !== undefined && resource.min > resource.max) {
      errors.push(`resources "${resource.id}": min melebihi max.`);
    }
    if (
      resource.initialValue < resource.min ||
      (resource.max !== undefined && resource.initialValue > resource.max)
    ) {
      errors.push(`resources "${resource.id}": initialValue di luar rentang.`);
    }
  }
  for (const definition of game.relationships) {
    if (typeof definition.name !== "string")
      errors.push(`relationships "${definition.id}": name harus string.`);
    if (
      !Number.isFinite(definition.min) ||
      !Number.isFinite(definition.max) ||
      !Number.isFinite(definition.defaultValue)
    ) {
      errors.push(
        `relationships "${definition.id}": min/max/defaultValue harus angka finite.`,
      );
      continue;
    }
    if (definition.min > definition.max) {
      errors.push(`relationships "${definition.id}": min melebihi max.`);
    }
    if (
      definition.defaultValue < definition.min ||
      definition.defaultValue > definition.max
    ) {
      errors.push(
        `relationships "${definition.id}": defaultValue di luar rentang.`,
      );
    }
  }
  for (const item of game.items) {
    if (typeof item.name !== "string") {
      errors.push(`items "${item.id}": name harus string.`);
    }
    if (typeof item.stackable !== "boolean") {
      errors.push(`items "${item.id}": stackable harus boolean.`);
    }
    if (typeof item.consumable !== "boolean") {
      errors.push(`items "${item.id}": consumable harus boolean.`);
    }
    if (!Array.isArray(item.effects)) {
      errors.push(`items "${item.id}": effects harus array.`);
    }
    if (!Array.isArray(item.tags)) {
      errors.push(`items "${item.id}": tags harus array.`);
    }
    if (
      item.maxStack !== undefined &&
      (!Number.isInteger(item.maxStack) || item.maxStack < 1)
    ) {
      errors.push(`items "${item.id}": maxStack harus integer >= 1.`);
    }
    if (!Array.isArray(item.effects)) continue;
    item.effects.forEach((effect, effectIndex) => {
      const spot = `items "${item.id}" effects[${effectIndex}]`;
      if (
        !isObject(effect) ||
        typeof effect.type !== "string" ||
        !Object.hasOwn(EFFECT_TYPES, effect.type)
      ) {
        errors.push(`${spot}: type effect tidak dikenal.`);
        return;
      }
      const type = effect.type;
      const allowedEffectFields = EFFECT_FIELDS_BY_TYPE[type];
      if (
        Object.keys(effect).some(
          (field) => !allowedEffectFields.includes(field),
        )
      ) {
        errors.push(`${spot}: effect contains unsupported fields.`);
      }
      if (
        type === "ATTRIBUTE_CHANGE" ||
        type === "RESOURCE_CHANGE" ||
        type === "RELATIONSHIP_CHANGE"
      ) {
        if (
          typeof effect.operation !== "string" ||
          !Object.hasOwn(EFFECT_OPERATIONS, effect.operation)
        ) {
          errors.push(`${spot}: operation harus ADD, SUBTRACT, atau SET.`);
        }
        if (
          typeof effect.value !== "number" ||
          !Number.isFinite(effect.value)
        ) {
          errors.push(`${spot}: value harus angka finite.`);
        }
      }
      if (type === "RELATIONSHIP_CHANGE" && !npcIds.has(String(effect.npcId))) {
        errors.push(
          `${spot}: RELATIONSHIP_CHANGE membutuhkan npcId NPC yang dikenal.`,
        );
      }
      if (
        type === "ATTRIBUTE_CHANGE" ||
        type === "RESOURCE_CHANGE" ||
        type === "RELATIONSHIP_CHANGE" ||
        type === "ADD_ITEM" ||
        type === "REMOVE_ITEM"
      ) {
        const pool =
          type === "ATTRIBUTE_CHANGE"
            ? attributeIds
            : type === "RESOURCE_CHANGE"
              ? resourceIds
              : type === "RELATIONSHIP_CHANGE"
                ? relationshipIds
                : itemIds;
        if (typeof effect.target !== "string" || !pool.has(effect.target)) {
          errors.push(
            `${spot}: effect merujuk target tidak dikenal "${String(effect.target)}".`,
          );
        }
      }
      if (type === "ADD_ITEM" || type === "REMOVE_ITEM") {
        if (!Number.isInteger(effect.quantity) || Number(effect.quantity) < 1) {
          errors.push(`${spot}: quantity harus integer >= 1.`);
        }
      }
      if (type === "ADD_FACT") {
        if (typeof effect.text !== "string" || !effect.text.trim()) {
          errors.push(`${spot}: teks fakta tidak boleh kosong.`);
        }
        if (
          effect.visibility !== undefined &&
          effect.visibility !== "public" &&
          effect.visibility !== "private"
        ) {
          errors.push(`${spot}: visibility harus public atau private.`);
        }
        for (const field of ["knownBy", "revealableTo"] as const) {
          const recipients = effect[field];
          if (
            recipients !== undefined &&
            (!Array.isArray(recipients) ||
              recipients.some(
                (id) =>
                  typeof id !== "string" ||
                  (id !== PLAYER_ID && !npcIds.has(id)),
              ))
          ) {
            errors.push(`${spot}: ${field} merujuk penerima tidak dikenal.`);
          }
        }
      }
      if (
        type === "REMOVE_FACT" &&
        (typeof effect.target !== "string" || !effect.target.trim())
      ) {
        errors.push(`${spot}: target fakta tidak boleh kosong.`);
      }
      if (type === "DISCOVER_LORE") {
        if (
          typeof effect.loreId !== "string" ||
          !SAFE_LORE_ID.test(effect.loreId)
        ) {
          errors.push(`${spot}: loreId harus berupa ID namespaced yang aman.`);
        }
        if (!hasLoreRefs)
          errors.push(`${spot}: DISCOVER_LORE membutuhkan lorebookRefs.`);
      }
      if (type === "REVEAL_FACT") {
        if (typeof effect.factId !== "string" || !effect.factId.trim()) {
          errors.push(`${spot}: factId tidak boleh kosong.`);
        }
        if (
          typeof effect.npcId !== "string" ||
          (effect.npcId !== PLAYER_ID && !npcIds.has(effect.npcId))
        ) {
          errors.push(
            `${spot}: REVEAL_FACT membutuhkan penerima yang dikenal.`,
          );
        }
      }
      if (type === "SET_FLAG") {
        if (typeof effect.target !== "string" || !effect.target.trim()) {
          errors.push(`${spot}: target flag tidak boleh kosong.`);
        } else if (
          !isObject(game.worldMap?.flags) ||
          !Object.hasOwn(game.worldMap.flags, effect.target)
        ) {
          errors.push(`${spot}: flag "${effect.target}" tidak dideklarasikan.`);
        }
        if (typeof effect.value !== "boolean") {
          errors.push(`${spot}: SET_FLAG value harus boolean.`);
        }
      }
      if (
        type === "NPC_PRESENCE" &&
        (typeof effect.npcId !== "string" || !npcIds.has(effect.npcId))
      ) {
        errors.push(`${spot}: NPC_PRESENCE membutuhkan NPC yang dikenal.`);
      }
      if (type === "NPC_PRESENCE" && typeof effect.present !== "boolean") {
        errors.push(`${spot}: NPC_PRESENCE present harus boolean.`);
      }
    });
  }
  const attributeBounds = new Map(game.attributes.map((a) => [a.id, a]));
  const resourceBounds = new Map(game.resources.map((r) => [r.id, r]));
  const relationshipBounds = new Map(game.relationships.map((r) => [r.id, r]));
  const itemById = new Map(game.items.map((i) => [i.id, i]));
  for (const [key, value] of Object.entries(game.player.attributes)) {
    const definition = attributeBounds.get(key);
    if (!definition) {
      errors.push(
        `player.attributes merujuk attribute tidak dikenal "${key}".`,
      );
      continue;
    }
    if (
      !Number.isFinite(value) ||
      value < definition.min ||
      value > definition.max
    ) {
      errors.push(
        `player.attributes "${key}" harus angka finite dalam rentang ${definition.min} sampai ${definition.max}.`,
      );
    }
  }
  for (const [key, value] of Object.entries(game.player.resources)) {
    const definition = resourceBounds.get(key);
    if (!definition) {
      errors.push(`player.resources merujuk resource tidak dikenal "${key}".`);
      continue;
    }
    if (
      !Number.isFinite(value) ||
      value < definition.min ||
      (definition.max !== undefined && value > definition.max)
    ) {
      errors.push(
        `player.resources "${key}" harus angka finite dalam rentang yang ditentukan.`,
      );
    }
  }
  for (const npc of game.npcs) {
    errors.push(
      ...validateOptionalTextFields(npc, ["voice"], `npcs "${npc.id}"`),
    );
    if (typeof npc.name !== "string")
      errors.push(`npcs "${npc.id}": name harus string.`);
    for (const field of ["personality", "goals", "privateKnowledge"] as const) {
      if (!Array.isArray(npc[field])) {
        errors.push(`npcs "${npc.id}": ${field} harus array.`);
      }
    }
    if (!isObject(npc.initialRelationships)) {
      errors.push(`npcs "${npc.id}": initialRelationships harus object.`);
      continue;
    }
    for (const [key, value] of Object.entries(npc.initialRelationships)) {
      const definition = relationshipBounds.get(key);
      if (!definition) {
        errors.push(`npcs "${npc.id}": relationship tidak dikenal "${key}".`);
        continue;
      }
      if (
        !Number.isFinite(value) ||
        value < definition.min ||
        value > definition.max
      ) {
        errors.push(
          `npcs "${npc.id}": nilai relationship "${key}" di luar rentang.`,
        );
      }
    }
    if (npc.attributes !== undefined) {
      if (!isObject(npc.attributes)) {
        errors.push(`npcs "${npc.id}": attributes harus object.`);
      } else {
        for (const [key, value] of Object.entries(npc.attributes)) {
          const definition = attributeBounds.get(key);
          if (!definition) {
            errors.push(`npcs "${npc.id}": attribute tidak dikenal "${key}".`);
            continue;
          }
          if (
            !Number.isFinite(value) ||
            value < definition.min ||
            value > definition.max
          ) {
            errors.push(
              `npcs "${npc.id}": nilai attribute "${key}" di luar rentang.`,
            );
          }
        }
      }
    }
  }
  game.startingInventory.forEach((entry, index) => {
    const item = itemById.get(entry.itemId);
    if (!item) {
      errors.push(
        `startingInventory[${index}]: item tidak dikenal "${entry.itemId}".`,
      );
    }
    if (!Number.isInteger(entry.quantity) || entry.quantity < 1) {
      errors.push(`startingInventory[${index}]: quantity harus integer >= 1.`);
    } else if (item && !item.stackable && entry.quantity !== 1) {
      errors.push(
        `startingInventory[${index}]: item tidak bisa ditumpuk; quantity harus 1.`,
      );
    }
    errors.push(
      ...validateOptionalTextFields(
        entry,
        ["owner", "place"],
        `startingInventory[${index}]`,
      ),
    );
  });
  if (game.questCatalog !== undefined) {
    try {
      parseQuestCatalog(game.questCatalog, createQuestReferenceIndex(game));
    } catch (error) {
      errors.push(
        error instanceof Error ? error.message : "questCatalog tidak valid.",
      );
    }
  }
  return errors;
}

export function validatePlayability(game: GameDefinition): string[] {
  const errors: string[] = [];
  if (typeof game.title !== "string" || !game.title.trim())
    errors.push("title tidak boleh kosong untuk mulai bermain.");
  if (isObject(game.scenario)) {
    if (
      typeof game.scenario.setting !== "string" ||
      !game.scenario.setting.trim()
    )
      errors.push("scenario.setting tidak boleh kosong untuk mulai bermain.");
    if (
      typeof game.scenario.startingSituation !== "string" ||
      !game.scenario.startingSituation.trim()
    )
      errors.push(
        "scenario.startingSituation tidak boleh kosong untuk mulai bermain.",
      );
  }
  if (isObject(game.player)) {
    if (typeof game.player.name !== "string" || !game.player.name.trim())
      errors.push("player.name tidak boleh kosong untuk mulai bermain.");
  }
  return errors;
}
export class ImportError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Import ditolak: ${problems.join(" ")}`);
  }
}

const MESSAGE_ROLES: Record<string, true> = {
  PLAYER: true,
  NPC: true,
  NARRATOR: true,
  SYSTEM_EVENT: true,
};

const CHECK_MODES: Record<string, true> = {
  OFF: true,
  LOW: true,
  NORMAL: true,
  HIGH: true,
};

const CHECK_OUTCOMES: Record<string, true> = {
  FAILURE: true,
  PARTIAL_SUCCESS: true,
  SUCCESS: true,
};

const GAME_FIELDS = [
  "id",
  "title",
  "description",
  "genre",
  "tone",
  "language",
  "ageRating",
  "scenario",
  "attributes",
  "resources",
  "relationshipParties",
  "relationships",
  "items",
  "player",
  "npcs",
  "startingInventory",
  "worldMap",
  "startingLocationId",
  "lorebookRefs",
  "updatedAt",
  "questCatalog",
] as const;

const SCENARIO_FIELDS = [
  "setting",
  "startingSituation",
  "worldRules",
  "tone",
  "genre",
  "additionalContext",
  "trigger",
  "narratorStyle",
  "tempo",
  "turnLength",
  "pointOfView",
  "contentLimits",
  "seed",
] as const;

const ATTRIBUTE_FIELDS = [
  "id",
  "name",
  "description",
  "min",
  "max",
  "defaultValue",
] as const;

const RESOURCE_FIELDS = [
  "id",
  "name",
  "description",
  "min",
  "max",
  "initialValue",
] as const;

const RELATIONSHIP_FIELDS = [
  "id",
  "name",
  "description",
  "min",
  "max",
  "defaultValue",
] as const;

const ITEM_FIELDS = [
  "id",
  "name",
  "description",
  "stackable",
  "maxStack",
  "consumable",
  "tags",
] as const;

const PLAYER_FIELDS = [
  "name",
  "description",
  "background",
  "personality",
  "notes",
  "role",
  "pronoun",
  "age",
  "goal",
  "fear",
] as const;

const NPC_FIELDS = [
  "id",
  "name",
  "description",
  "background",
  "voice",
  "role",
  "personality",
  "goals",
  "privateKnowledge",
] as const;

const INVENTORY_ENTRY_FIELDS = [
  "itemId",
  "quantity",
  "owner",
  "place",
] as const;

const EFFECT_FIELDS_BY_TYPE: Record<string, readonly string[]> = {
  ATTRIBUTE_CHANGE: ["type", "target", "operation", "value"],
  RESOURCE_CHANGE: ["type", "target", "operation", "value"],
  RELATIONSHIP_CHANGE: ["type", "target", "npcId", "operation", "value"],
  ADD_ITEM: ["type", "target", "quantity"],
  REMOVE_ITEM: ["type", "target", "quantity"],
  ADD_FACT: ["type", "text", "visibility", "knownBy", "revealableTo"],
  REMOVE_FACT: ["type", "target"],
  DISCOVER_LORE: ["type", "loreId"],
  REVEAL_FACT: ["type", "factId", "npcId"],
  SET_FLAG: ["type", "target", "value"],
  NPC_PRESENCE: ["type", "npcId", "present"],
};

function pickFields(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    if (key in source) result[key] = source[key];
  }
  return result;
}
function pickWorldMap(raw: unknown): unknown {
  if (!isObject(raw)) return raw;
  const map = pickFields(raw, ["locations", "connections", "flags"]);
  if (Array.isArray(raw.locations)) {
    map.locations = raw.locations.map((location) =>
      isObject(location)
        ? pickFields(location, [
            "id",
            "name",
            "aliases",
            "summary",
            "parentId",
            "npcIds",
            "requiredFlag",
          ])
        : location,
    );
  }
  if (Array.isArray(raw.connections)) {
    map.connections = raw.connections.map((connection) =>
      isObject(connection)
        ? pickFields(connection, ["fromId", "toId", "blockedByFlag"])
        : connection,
    );
  }
  if (isObject(raw.flags)) map.flags = raw.flags;
  return map;
}

function pickLorebookRefs(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((ref) =>
    isObject(ref) ? pickFields(ref, ["packId", "version"]) : ref,
  );
}

function pickNumberRecord(raw: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  if (!isObject(raw)) return result;
  for (const [key, value] of Object.entries(raw)) {
    if (!DANGEROUS_KEYS.has(key)) result[key] = value as number;
  }
  return result;
}

function pickEffects(raw: unknown): ItemEffect[] {
  if (!Array.isArray(raw)) return [];
  const effects: ItemEffect[] = [];
  for (const entry of raw) {
    if (!isObject(entry)) {
      effects.push(null as unknown as ItemEffect);
      continue;
    }
    const fields =
      typeof entry.type === "string"
        ? EFFECT_FIELDS_BY_TYPE[entry.type]
        : undefined;
    if (fields) {
      effects.push(pickFields(entry, fields) as unknown as ItemEffect);
    } else {
      effects.push({ type: entry.type } as unknown as ItemEffect);
    }
  }
  return effects;
}

export function pickGameDefinition(raw: unknown): GameDefinition {
  if (!isObject(raw)) throw new Error("Game bukan object.");
  const game = pickFields(raw, GAME_FIELDS);
  if ("worldMap" in raw) game.worldMap = pickWorldMap(raw.worldMap);
  if ("lorebookRefs" in raw) {
    game.lorebookRefs = pickLorebookRefs(raw.lorebookRefs);
  }
  if (Array.isArray(raw.relationshipParties)) {
    game.relationshipParties = raw.relationshipParties.map((party) =>
      isObject(party)
        ? pickFields(party, ["id", "name", "type", "initialStance", "secret"])
        : party,
    );
  }
  if (isObject(raw.scenario)) {
    const scenario = pickFields(raw.scenario, SCENARIO_FIELDS);
    if (raw.scenario.seed !== undefined) {
      scenario.seed = parseStorySeed(raw.scenario.seed);
    } else {
      delete scenario.seed;
    }
    game.scenario = scenario;
  }
  if (Array.isArray(raw.attributes)) {
    game.attributes = raw.attributes
      .filter(isObject)
      .map((entry) => pickFields(entry, ATTRIBUTE_FIELDS));
  }
  if (Array.isArray(raw.resources)) {
    game.resources = raw.resources
      .filter(isObject)
      .map((entry) => pickFields(entry, RESOURCE_FIELDS));
  }
  if (Array.isArray(raw.relationships)) {
    game.relationships = raw.relationships
      .filter(isObject)
      .map((entry) => pickFields(entry, RELATIONSHIP_FIELDS));
  }
  if (Array.isArray(raw.items)) {
    game.items = raw.items.filter(isObject).map((entry) => {
      const item = pickFields(entry, ITEM_FIELDS);
      item.effects = pickEffects(entry.effects);
      if (Array.isArray(entry.tags)) {
        item.tags = entry.tags.filter(
          (tag): tag is string => typeof tag === "string",
        );
      }
      return item;
    });
  }
  if (isObject(raw.player)) {
    const player = pickFields(raw.player, PLAYER_FIELDS);
    player.attributes = pickNumberRecord(raw.player.attributes);
    player.resources = pickNumberRecord(raw.player.resources);
    game.player = player;
  }
  if (Array.isArray(raw.npcs)) {
    game.npcs = raw.npcs.filter(isObject).map((entry) => {
      const npc = pickFields(entry, NPC_FIELDS);
      npc.initialRelationships = pickNumberRecord(entry.initialRelationships);
      if (entry.attributes !== undefined) {
        npc.attributes = pickNumberRecord(entry.attributes);
      }
      for (const field of ["personality", "goals", "privateKnowledge"]) {
        if (Array.isArray(entry[field])) {
          npc[field] = entry[field].filter(
            (value): value is string => typeof value === "string",
          );
        }
      }
      return npc;
    });
  }
  if (Array.isArray(raw.startingInventory)) {
    game.startingInventory = raw.startingInventory
      .filter(isObject)
      .map((entry) => pickFields(entry, INVENTORY_ENTRY_FIELDS));
  }
  if (raw.questCatalog !== undefined) {
    game.questCatalog = parseQuestCatalog(
      raw.questCatalog,
      createQuestReferenceIndex(game as unknown as GameDefinition),
    );
  }
  return structuredClone(game) as unknown as GameDefinition;
}

function pickSessionState(raw: unknown): SessionState {
  const state = raw as SessionState; // collectSessionProblems memvalidasi shape.
  const world: SessionState["world"] = {
    location: state.world.location,
    time: state.world.time,
    scene: state.world.scene,
    activeCharacters: [...state.world.activeCharacters],
  };
  if (state.world.locationId !== undefined) {
    world.locationId = state.world.locationId;
  }
  if (state.world.flags !== undefined) {
    world.flags = structuredClone(state.world.flags);
  }
  if (state.world.discoveredLoreIds !== undefined) {
    world.discoveredLoreIds = [...state.world.discoveredLoreIds];
  }
  if (state.world.npcPresence !== undefined) {
    world.npcPresence = structuredClone(state.world.npcPresence);
  }
  if (state.world.npcLifecycle !== undefined) {
    world.npcLifecycle = structuredClone(state.world.npcLifecycle);
  }
  return {
    attributes: pickNumberRecord(state.attributes),
    resources: pickNumberRecord(state.resources),
    inventory: state.inventory.map((entry) => ({
      itemId: entry.itemId,
      quantity: entry.quantity,
      ...(entry.owner === undefined ? {} : { owner: entry.owner }),
      ...(entry.place === undefined ? {} : { place: entry.place }),
    })),
    relationships: state.relationships.map((rel) => ({
      npcId: rel.npcId,
      values: pickNumberRecord(rel.values),
    })),
    facts: state.facts.map((fact) => {
      const next = {
        id: fact.id,
        text: fact.text,
        visibility: fact.visibility,
        knownBy: [...fact.knownBy],
        createdAt: fact.createdAt,
        source: fact.source,
      };
      if (fact.revealableTo !== undefined) {
        return { ...next, revealableTo: [...fact.revealableTo] };
      }
      return next;
    }),
    world,
  };
}

function pickCheck(raw: unknown): CheckRecord | undefined {
  if (!isObject(raw)) return undefined;
  const check = raw as unknown as CheckRecord;
  return {
    attributeId: check.attributeId,
    difficulty: check.difficulty,
    mode: check.mode,
    score: check.score,
    outcome: check.outcome,
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    const keys = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${keys.join(",")}}`;
  }
  return JSON.stringify(value);
}
export function initialStateAnchorsQuestReplay(
  evidence: QuestReplayEvidence,
): boolean {
  return (
    evidence.version === 2 &&
    evidence.revision === 2 &&
    evidence.preActionState !== undefined &&
    canonicalJson(evidence.preActionState) ===
      canonicalJson(buildInitialState(evidence.definitionSnapshot))
  );
}

export function openingAnchorsQuestReplay(
  evidence: QuestReplayEvidence | undefined,
  events: readonly CommittedWorldEvent[],
): boolean {
  const opening = events[0];
  return (
    evidence?.version === 2 &&
    evidence.revision === 3 &&
    evidence.preActionState !== undefined &&
    opening?.sequence === 1 &&
    opening.revision === 2 &&
    opening.payload.type === "opening" &&
    opening.evidence.questEventIds.length === 0 &&
    canonicalJson(evidence.preActionState) ===
      canonicalJson(buildInitialState(evidence.definitionSnapshot))
  );
}

function historicalDefinitionMatches(
  historical: GameDefinition,
  current: GameDefinition,
): boolean {
  const {
    npcs: historicalNpcs,
    items: historicalItems,
    ...historicalCommon
  } = historical;
  const { npcs: currentNpcs, items: currentItems, ...currentCommon } = current;
  return (
    canonicalJson(historicalCommon) === canonicalJson(currentCommon) &&
    historicalNpcs.length <= currentNpcs.length &&
    historicalNpcs.every(
      (npc, index) => canonicalJson(npc) === canonicalJson(currentNpcs[index]),
    ) &&
    historicalItems.length <= currentItems.length &&
    historicalItems.every(
      (item, index) =>
        canonicalJson(item) === canonicalJson(currentItems[index]),
    )
  );
}

function definitionsAreAppendOnly(
  earlier: GameDefinition,
  later: GameDefinition,
): boolean {
  return (
    earlier.npcs.length <= later.npcs.length &&
    earlier.npcs.every(
      (npc, index) => canonicalJson(npc) === canonicalJson(later.npcs[index]),
    ) &&
    earlier.items.length <= later.items.length &&
    earlier.items.every(
      (item, index) =>
        canonicalJson(item) === canonicalJson(later.items[index]),
    )
  );
}

function collectSessionProblems(
  game: GameDefinition,
  session: GameSession,
  messages: Message[],
): string[] {
  const problems: string[] = [];
  if (
    session.name !== undefined &&
    (typeof session.name !== "string" ||
      !session.name.trim() ||
      session.name !== session.name.trim() ||
      session.name.length > 256)
  ) {
    problems.push(
      "Session name harus string trimmed sepanjang 1–256 karakter.",
    );
  }
  if (session.pinned !== undefined && typeof session.pinned !== "boolean") {
    problems.push("Session pinned harus boolean.");
  }
  if (
    canonicalJson(pickGameDefinition(session.definitionSnapshot)) !==
    canonicalJson(game)
  ) {
    problems.push("Snapshot session tidak cocok dengan game.");
  }
  const attributeById = new Map(game.attributes.map((a) => [a.id, a]));
  const resourceById = new Map(game.resources.map((r) => [r.id, r]));
  const relationshipById = new Map(game.relationships.map((r) => [r.id, r]));
  const itemById = new Map(game.items.map((i) => [i.id, i]));
  const knownIds = new Set([PLAYER_ID, ...game.npcs.map((npc) => npc.id)]);
  problems.push(
    ...validateLorebookRefs(session.lorebookRefs, "session.lorebookRefs"),
  );
  if (!sameLorebookRefs(session.lorebookRefs, game.lorebookRefs)) {
    problems.push(
      "Session lorebookRefs do not match its immutable definition snapshot.",
    );
  }
  if (game.worldMap !== undefined && session.worldMap === undefined) {
    problems.push("Session is missing its pinned worldMap projection.");
  }
  if (session.worldMap !== undefined) {
    problems.push(
      ...validateWorldMap(
        session.worldMap,
        game.npcs.map((npc) => npc.id),
      ),
    );
  }
  const worldMap = session.worldMap ?? game.worldMap;

  const state = session.state;
  if (!isObject(state.attributes)) {
    problems.push("state.attributes harus object.");
  } else {
    for (const [key, value] of Object.entries(
      state.attributes as Record<string, unknown>,
    )) {
      const def = attributeById.get(key);
      if (!def) {
        problems.push(`state.attributes "${key}" tidak dikenal.`);
      } else if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < def.min ||
        value > def.max
      ) {
        problems.push(`state.attributes "${key}" di luar rentang definisi.`);
      }
    }
  }
  if (!isObject(state.resources)) {
    problems.push("state.resources harus object.");
  } else {
    for (const [key, value] of Object.entries(
      state.resources as Record<string, unknown>,
    )) {
      const def = resourceById.get(key);
      if (!def) {
        problems.push(`state.resources "${key}" tidak dikenal.`);
      } else if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < def.min ||
        (def.max !== undefined && value > def.max)
      ) {
        problems.push(`state.resources "${key}" di luar rentang definisi.`);
      }
    }
  }
  if (!Array.isArray(state.inventory)) {
    problems.push("state.inventory harus array.");
  } else {
    state.inventory.forEach((entry, index) => {
      if (!isObject(entry) || typeof entry.itemId !== "string") {
        problems.push(
          `state.inventory[${index}] harus memiliki itemId string.`,
        );
        return;
      }
      const item = itemById.get(entry.itemId);
      if (!item) {
        problems.push(`state.inventory[${index}] item tidak dikenal.`);
      } else if (
        typeof entry.quantity !== "number" ||
        !Number.isInteger(entry.quantity) ||
        entry.quantity < 1
      ) {
        problems.push(`state.inventory[${index}] quantity harus integer >= 1.`);
      } else if (!item.stackable && entry.quantity !== 1) {
        problems.push(
          `state.inventory[${index}] item tidak bisa ditumpuk; quantity harus 1.`,
        );
      }
      problems.push(
        ...validateOptionalTextFields(
          entry,
          ["owner", "place"],
          `state.inventory[${index}]`,
        ),
      );
    });
  }
  if (!Array.isArray(state.relationships)) {
    problems.push("state.relationships harus array.");
  } else {
    state.relationships.forEach((rel, index) => {
      if (!knownIds.has(rel.npcId)) {
        problems.push(`state.relationships[${index}] npcId tidak dikenal.`);
        return;
      }
      if (!isObject(rel.values)) {
        problems.push(`state.relationships[${index}] values harus object.`);
        return;
      }
      for (const [key, value] of Object.entries(
        rel.values as Record<string, unknown>,
      )) {
        const def = relationshipById.get(key);
        if (!def) {
          problems.push(
            `state.relationships[${index}] relasi "${key}" tidak dikenal.`,
          );
        } else if (
          typeof value !== "number" ||
          value < def.min ||
          value > def.max
        ) {
          problems.push(
            `state.relationships[${index}] nilai "${key}" di luar rentang.`,
          );
        }
      }
    });
  }
  if (!Array.isArray(state.facts)) {
    problems.push("state.facts harus array.");
  } else {
    state.facts.forEach((fact, index) => {
      if (!isObject(fact)) {
        problems.push(`state.facts[${index}] harus object.`);
        return;
      }
      if (!isString(fact.id) || typeof fact.text !== "string") {
        problems.push(`state.facts[${index}] butuh id dan text string.`);
      }
      if (fact.visibility !== "public" && fact.visibility !== "private") {
        problems.push(
          `state.facts[${index}] visibility harus public atau private.`,
        );
      }
      for (const field of ["knownBy", "revealableTo"] as const) {
        const recipients = fact[field];
        if (field === "revealableTo" && recipients === undefined) continue;
        if (!Array.isArray(recipients)) {
          problems.push(`state.facts[${index}] ${field} harus array.`);
        } else if (
          recipients.some((id) => typeof id !== "string" || !knownIds.has(id))
        ) {
          problems.push(
            `state.facts[${index}] ${field} merujuk id tidak dikenal.`,
          );
        }
      }
      if (fact.source !== "config" && fact.source !== "story") {
        problems.push(`state.facts[${index}] source harus config atau story.`);
      }
    });
  }
  if (!isObject(state.world)) {
    problems.push("state.world harus object.");
  } else {
    for (const field of ["location", "time", "scene"] as const) {
      if (typeof state.world[field] !== "string") {
        problems.push(`state.world.${field} harus string.`);
      }
    }
    if (!Array.isArray(state.world.activeCharacters)) {
      problems.push("state.world.activeCharacters harus array.");
    } else {
      if (state.world.activeCharacters.some((id) => !knownIds.has(id))) {
        problems.push("state.world.activeCharacters merujuk id tidak dikenal.");
      }
      if (
        state.world.activeCharacters.some(
          (id) => state.world.npcLifecycle?.[id] === "dead",
        )
      ) {
        problems.push(
          "state.world.activeCharacters must not include dead NPCs.",
        );
      }
      if (
        new Set(state.world.activeCharacters).size !==
        state.world.activeCharacters.length
      ) {
        problems.push(
          "state.world.activeCharacters must not contain duplicates.",
        );
      }
      if (worldMap) {
        const locationId = state.world.locationId;
        if (
          typeof locationId !== "string" ||
          !worldMap.locations.some((location) => location.id === locationId)
        ) {
          problems.push(
            "state.world.locationId must identify a pinned map location.",
          );
        } else {
          const location = worldMap.locations.find(
            (entry) => entry.id === locationId,
          );
          if (
            typeof state.world.location === "string" &&
            location &&
            state.world.location !== location.name
          ) {
            problems.push(
              "state.world.location must match the pinned location name.",
            );
          }
          const presence = isObject(state.world.npcPresence)
            ? (state.world
                .npcPresence as GameSession["state"]["world"]["npcPresence"])
            : undefined;
          const lifecycle = isObject(state.world.npcLifecycle)
            ? (state.world
                .npcLifecycle as GameSession["state"]["world"]["npcLifecycle"])
            : undefined;
          const expectedParticipants = sceneParticipants(
            worldMap,
            locationId,
            presence,
            game.npcs.map((npc) => npc.id),
            lifecycle,
          );
          if (
            state.world.activeCharacters.length > 7 ||
            new Set(state.world.activeCharacters).size !==
              state.world.activeCharacters.length ||
            expectedParticipants.some(
              (id) => !state.world.activeCharacters.includes(id),
            ) ||
            state.world.activeCharacters.some(
              (id) => !expectedParticipants.includes(id),
            )
          ) {
            problems.push(
              "state.world.activeCharacters must match the player and current location presence (maximum six NPCs).",
            );
          }
        }
      } else if (state.world.locationId !== undefined) {
        problems.push("state.world.locationId requires a pinned worldMap.");
      }
    }
    if (state.world.flags !== undefined) {
      if (!isObject(state.world.flags)) {
        problems.push("state.world.flags must be an object.");
      } else {
        const declaredFlags = new Set(Object.keys(worldMap?.flags ?? {}));
        for (const [id, value] of Object.entries(state.world.flags)) {
          if (!declaredFlags.has(id)) {
            problems.push(
              `state.world.flags contains undeclared flag "${id}".`,
            );
          }
          if (typeof value !== "boolean") {
            problems.push(`state.world.flags[${id}] must be boolean.`);
          }
        }
      }
    }
    if (state.world.discoveredLoreIds !== undefined) {
      if (!Array.isArray(state.world.discoveredLoreIds)) {
        problems.push("state.world.discoveredLoreIds must be an array.");
      } else {
        const discovered = new Set<string>();
        for (const id of state.world.discoveredLoreIds) {
          if (typeof id !== "string" || !SAFE_LORE_ID.test(id)) {
            problems.push(
              "state.world.discoveredLoreIds contains an invalid lore ID.",
            );
          } else if (discovered.has(id)) {
            problems.push(`state.world.discoveredLoreIds duplicates "${id}".`);
          }
          if (typeof id === "string") discovered.add(id);
        }
      }
    }
    if (state.world.npcLifecycle !== undefined) {
      if (!isObject(state.world.npcLifecycle)) {
        problems.push("state.world.npcLifecycle must be an object.");
      } else {
        for (const [npcId, lifecycle] of Object.entries(
          state.world.npcLifecycle,
        )) {
          if (!knownIds.has(npcId) || npcId === PLAYER_ID) {
            problems.push(
              `state.world.npcLifecycle references unknown NPC "${npcId}".`,
            );
          }
          if (lifecycle !== "alive" && lifecycle !== "dead") {
            problems.push(
              `state.world.npcLifecycle[${npcId}] must be alive or dead.`,
            );
          }
        }
      }
    }
    if (state.world.npcPresence !== undefined) {
      if (!isObject(state.world.npcPresence)) {
        problems.push("state.world.npcPresence must be an object.");
      } else {
        for (const [npcId, presence] of Object.entries(
          state.world.npcPresence,
        )) {
          if (!knownIds.has(npcId) || npcId === PLAYER_ID) {
            problems.push(
              `state.world.npcPresence references unknown NPC "${npcId}".`,
            );
          }
          if (
            state.world.npcLifecycle?.[npcId] === "dead" &&
            (presence === "present" ||
              (isObject(presence) && presence.present !== false))
          ) {
            problems.push(
              `state.world.npcPresence[${npcId}] cannot mark a dead NPC present.`,
            );
          }
          if (presence === "present" || presence === "absent") continue;
          if (!isObject(presence)) {
            problems.push(
              `state.world.npcPresence[${npcId}] must be present, absent, or a scoped presence.`,
            );
            continue;
          }
          if (
            Object.keys(presence).some(
              (key) => key !== "locationId" && key !== "present",
            ) ||
            typeof presence.locationId !== "string" ||
            (presence.present !== undefined &&
              typeof presence.present !== "boolean")
          ) {
            problems.push(
              `state.world.npcPresence[${npcId}] scoped presence is malformed.`,
            );
            continue;
          }
          if (
            !worldMap?.locations.some(
              (location) => location.id === presence.locationId,
            )
          ) {
            problems.push(
              `state.world.npcPresence[${npcId}] locationId must identify a pinned map location.`,
            );
          }
        }
      }
    }
  }

  const sequences = new Set<number>();
  messages.forEach((message, index) => {
    if (message.sessionId !== session.id) {
      problems.push(`Message ${message.id} bukan milik session yang diekspor.`);
    }
    if (typeof message.sequence === "number") {
      if (!Number.isInteger(message.sequence) || message.sequence < 0) {
        problems.push(`messages[${index}] sequence harus integer >= 0.`);
      } else if (sequences.has(message.sequence)) {
        problems.push(`messages[${index}] sequence duplikat.`);
      } else {
        sequences.add(message.sequence);
      }
    }
    if (
      message.visibility !== undefined &&
      message.visibility !== "public" &&
      message.visibility !== "private"
    ) {
      problems.push(`messages[${index}] visibility must be public or private.`);
    }
    if (message.knownBy !== undefined) {
      if (!Array.isArray(message.knownBy)) {
        problems.push(`messages[${index}] knownBy must be an array.`);
      } else if (
        message.knownBy.some(
          (id) => typeof id !== "string" || !knownIds.has(id),
        )
      ) {
        problems.push(
          `messages[${index}] knownBy references an unknown actor.`,
        );
      }
    }
    if (message.check !== undefined) {
      const check = message.check as CheckRecord;
      if (!isObject(check)) {
        problems.push(`messages[${index}] check harus object.`);
      } else {
        if (!attributeById.has(check.attributeId)) {
          problems.push(`messages[${index}] check.attributeId tidak dikenal.`);
        }
        if (!Number.isInteger(check.difficulty) || check.difficulty < 0) {
          problems.push(
            `messages[${index}] check.difficulty harus integer >= 0.`,
          );
        }
        if (typeof check.mode !== "string" || !(check.mode in CHECK_MODES)) {
          problems.push(`messages[${index}] check.mode tidak dikenal.`);
        }
        if (typeof check.score !== "number" || !Number.isFinite(check.score)) {
          problems.push(`messages[${index}] check.score harus angka finite.`);
        }
        if (
          typeof check.outcome !== "string" ||
          !(check.outcome in CHECK_OUTCOMES)
        ) {
          problems.push(`messages[${index}] check.outcome tidak dikenal.`);
        }
      }
    }
  });
  const expectedNext = messages.reduce(
    (max, message) =>
      typeof message.sequence === "number" && message.sequence >= max
        ? message.sequence + 1
        : max,
    0,
  );
  if (session.nextSequence !== expectedNext) {
    problems.push("nextSequence tidak sesuai urutan messages.");
  }
  return problems;
}

function invalidQuestSave(message: string): never {
  throw new ImportError([`Quest save: ${message}`]);
}

function parseQuestEvaluationState(
  raw: unknown,
  definition: GameDefinition,
  session: GameSession,
): SessionState {
  const fields = [
    "attributes",
    "resources",
    "inventory",
    "relationships",
    "facts",
    "world",
  ] as const;
  if (
    !isObject(raw) ||
    Object.keys(raw).some((key) => !fields.some((field) => field === key)) ||
    fields.some((key) => !(key in raw))
  ) {
    invalidQuestSave(
      "replay evaluationState has unsupported or missing fields.",
    );
  }
  const validated = validateSessionSnapshot({
    game: definition,
    session: {
      ...session,
      definitionSnapshot: definition,
      state: raw,
      nextSequence: 0,
      worldMap: definition.worldMap,
      lorebookRefs: definition.lorebookRefs,
    },
    messages: [],
  });
  return validated.session.state;
}
function memoryTransitionText(
  questId: string,
  transition: QuestMemoryTransition,
): string {
  switch (transition.kind) {
    case "offered":
      return `Quest ${questId} was offered.`;
    case "accepted":
      return `Quest ${questId} was accepted.`;
    case "objective_completed":
      return `Quest ${questId}: objective ${transition.objectiveId} in stage ${transition.stageId} was completed.`;
    case "stage_completed":
      return `Quest ${questId}: stage ${transition.stageId} was completed.`;
    case "completed":
      return `Quest ${questId} was completed.`;
    case "failed":
      return `Quest ${questId} failed.`;
    case "abandoned":
      return `Quest ${questId} was abandoned.`;
  }
}

function memoryNoteId(
  eventId: string,
  questId: string,
  transition: QuestMemoryTransition,
): string {
  return JSON.stringify([
    eventId,
    questId,
    transition.kind,
    "stageId" in transition ? transition.stageId : null,
    "objectiveId" in transition ? transition.objectiveId : null,
  ]);
}

export function deriveQuestMemoryNotes(input: {
  before: QuestSessionState;
  after: QuestSessionState;
  event: QuestEventRecord;
  runId: string;
  revision: number;
  actor: string;
  visibility: "public" | "private";
  knownBy: string[];
  occurredAt: string;
}): QuestMemoryNote[] {
  const transitions: Array<{
    questId: string;
    transition: QuestMemoryTransition;
  }> = [];
  const event = input.event;
  if (
    event.type === "proposal" &&
    !input.before.definitions.some(
      (definition) => definition.id === event.definition.id,
    ) &&
    input.after.definitions.some(
      (definition) => definition.id === event.definition.id,
    )
  ) {
    transitions.push({
      questId: event.definition.id,
      transition: { kind: "offered" },
    });
  }
  for (const progress of input.after.progress) {
    const previous = input.before.progress.find(
      (entry) => entry.questId === progress.questId,
    );
    if (
      progress.acceptedEventId === input.event.eventId &&
      previous?.acceptedEventId !== input.event.eventId
    ) {
      transitions.push({
        questId: progress.questId,
        transition: { kind: "accepted" },
      });
    }
    for (const stage of progress.stages) {
      const previousStage = previous?.stages.find(
        (entry) => entry.stageId === stage.stageId,
      );
      for (const objective of stage.objectives) {
        const previousObjective = previousStage?.objectives.find(
          (entry) => entry.objectiveId === objective.objectiveId,
        );
        if (
          objective.completedAtSequence === input.event.sequence &&
          previousObjective?.completedAtSequence !== input.event.sequence
        ) {
          transitions.push({
            questId: progress.questId,
            transition: {
              kind: "objective_completed",
              stageId: stage.stageId,
              objectiveId: objective.objectiveId,
            },
          });
        }
      }
      if (
        stage.completedAtSequence === input.event.sequence &&
        previousStage?.completedAtSequence !== input.event.sequence
      ) {
        transitions.push({
          questId: progress.questId,
          transition: { kind: "stage_completed", stageId: stage.stageId },
        });
      }
    }
    for (const transition of [
      ["completed", progress.completedEventId, previous?.completedEventId],
      ["failed", progress.failedEventId, previous?.failedEventId],
      ["abandoned", progress.abandonedEventId, previous?.abandonedEventId],
    ] as const) {
      const [kind, eventId, previousEventId] = transition;
      if (eventId === input.event.eventId && previousEventId !== eventId) {
        transitions.push({
          questId: progress.questId,
          transition: { kind },
        });
      }
    }
  }
  const knownBy = [...input.knownBy].sort();
  return transitions
    .map(({ questId, transition }): QuestMemoryNote => ({
      id: memoryNoteId(input.event.eventId, questId, transition),
      eventId: input.event.eventId,
      runId: input.runId,
      revision: input.revision,
      actor: input.actor,
      sequence: input.event.sequence,
      visibility: input.visibility,
      knownBy,
      occurredAt: input.occurredAt,
      questId,
      transition,
      content: memoryTransitionText(questId, transition),
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

function parseQuestMemoryTransition(raw: unknown): QuestMemoryTransition {
  if (!isObject(raw) || typeof raw.kind !== "string") {
    throw new TypeError("Quest memory transition is invalid.");
  }
  const keys = Object.keys(raw);
  switch (raw.kind) {
    case "offered":
    case "accepted":
    case "completed":
    case "failed":
    case "abandoned":
      if (keys.some((key) => key !== "kind")) {
        throw new TypeError("Quest memory transition has unsupported fields.");
      }
      return { kind: raw.kind };
    case "stage_completed":
      if (
        keys.some((key) => key !== "kind" && key !== "stageId") ||
        typeof raw.stageId !== "string" ||
        !raw.stageId.trim()
      ) {
        throw new TypeError("Quest memory stage transition is invalid.");
      }
      return { kind: "stage_completed", stageId: raw.stageId };
    case "objective_completed":
      if (
        keys.some(
          (key) => key !== "kind" && key !== "stageId" && key !== "objectiveId",
        ) ||
        typeof raw.stageId !== "string" ||
        !raw.stageId.trim() ||
        typeof raw.objectiveId !== "string" ||
        !raw.objectiveId.trim()
      ) {
        throw new TypeError("Quest memory objective transition is invalid.");
      }
      return {
        kind: "objective_completed",
        stageId: raw.stageId,
        objectiveId: raw.objectiveId,
      };
    default:
      throw new TypeError("Quest memory transition kind is invalid.");
  }
}

export function parseQuestMemoryNote(
  raw: unknown,
  references: QuestReferenceIndex,
): QuestMemoryNote {
  const fields = [
    "id",
    "eventId",
    "runId",
    "revision",
    "actor",
    "sequence",
    "visibility",
    "knownBy",
    "occurredAt",
    "questId",
    "transition",
    "content",
  ];
  if (
    !isObject(raw) ||
    Object.keys(raw).some((key) => !fields.includes(key)) ||
    fields.some((key) => !(key in raw))
  ) {
    throw new TypeError("Quest memory note has unsupported or missing fields.");
  }
  const identifier = (
    value: unknown,
    label: string,
    maxLength = 256,
  ): string => {
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value !== value.trim() ||
      value.length > maxLength ||
      value.includes("\0")
    ) {
      throw new TypeError(`${label} is invalid.`);
    }
    return value;
  };
  const eventId = identifier(raw.eventId, "Quest memory eventId");
  const runId = identifier(raw.runId, "Quest memory runId");
  const actor = identifier(raw.actor, "Quest memory actor");
  const questId = identifier(raw.questId, "Quest memory questId");
  if (!references.questIds.includes(questId)) {
    throw new TypeError("Quest memory note references a non-canonical quest.");
  }
  if (
    typeof raw.revision !== "number" ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision < 0 ||
    typeof raw.sequence !== "number" ||
    !Number.isSafeInteger(raw.sequence) ||
    raw.sequence < 1
  ) {
    throw new TypeError("Quest memory revision or sequence is invalid.");
  }
  if (raw.visibility !== "public" && raw.visibility !== "private") {
    throw new TypeError("Quest memory visibility is invalid.");
  }
  if (!Array.isArray(raw.knownBy) || raw.knownBy.length > 10_000) {
    throw new TypeError("Quest memory knownBy is invalid.");
  }
  const knownBy = raw.knownBy.map((entry) =>
    identifier(entry, "Quest memory knownBy entry"),
  );
  if (new Set(knownBy).size !== knownBy.length) {
    throw new TypeError("Quest memory knownBy contains duplicates.");
  }
  knownBy.sort();
  if (
    typeof raw.occurredAt !== "string" ||
    raw.occurredAt.length > 40 ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      raw.occurredAt,
    ) ||
    !Number.isFinite(Date.parse(raw.occurredAt))
  ) {
    throw new TypeError("Quest memory occurredAt is invalid.");
  }
  const transition = parseQuestMemoryTransition(raw.transition);
  const id = memoryNoteId(eventId, questId, transition);
  const content = memoryTransitionText(questId, transition);
  if (raw.id !== id || raw.content !== content) {
    throw new TypeError("Quest memory note is not a canonical transition.");
  }
  return {
    id,
    eventId,
    runId,
    revision: raw.revision,
    actor,
    sequence: raw.sequence,
    visibility: raw.visibility,
    knownBy,
    occurredAt: raw.occurredAt,
    questId,
    transition,
    content,
  };
}

export function parseQuestMemoryNotes(
  raw: unknown,
  references: QuestReferenceIndex,
): QuestMemoryNote[] {
  if (!Array.isArray(raw) || raw.length > 100_000) {
    throw new TypeError("Quest memory notes must be an array.");
  }
  const ids = new Set<string>();
  const notes = raw.map((entry) => {
    const note = parseQuestMemoryNote(entry, references);
    if (ids.has(note.id)) {
      throw new TypeError("Quest memory note IDs must be unique.");
    }
    ids.add(note.id);
    return note;
  });
  return notes.sort(
    (left, right) =>
      left.sequence - right.sequence || left.id.localeCompare(right.id),
  );
}

function validateQuestProgressReferences(
  snapshot: PortableQuestSave["snapshot"],
  records: PortableQuestSave["records"],
): void {
  const eventsById = new Map(
    records.events.map((entry) => [
      entry.eventRecord.eventId,
      entry.eventRecord,
    ]),
  );
  const eventsBySequence = new Map(
    records.events.map((entry) => [
      entry.eventRecord.sequence,
      entry.eventRecord,
    ]),
  );
  const requireEvent = (
    eventId: string | undefined,
    sequence: number | undefined,
    label: string,
    accepts?: (event: QuestEventRecord) => boolean,
  ): QuestEventRecord | undefined => {
    if (eventId === undefined && sequence === undefined) return undefined;
    if (sequence === undefined)
      invalidQuestSave(`${label} has an event ID without a sequence.`);
    const event = eventsBySequence.get(sequence);
    if (
      !event ||
      (eventId !== undefined && event.eventId !== eventId) ||
      (accepts !== undefined && !accepts(event))
    ) {
      invalidQuestSave(`${label} does not reference a matching quest event.`);
    }
    return event;
  };

  const definitions = new Map(
    snapshot.definitions.map((entry) => [entry.id, entry]),
  );
  for (const definition of snapshot.definitions) {
    if (definition.provenance.kind !== "proposal") continue;
    const event = eventsById.get(definition.provenance.sourceEventId);
    if (
      !event ||
      event.type !== "proposal" ||
      event.sequence !== definition.provenance.sequence ||
      canonicalJson(event.definition) !== canonicalJson(definition)
    ) {
      invalidQuestSave(
        `proposal "${definition.id}" does not match its source event.`,
      );
    }
  }

  for (const progress of snapshot.progress) {
    const accepted = requireEvent(
      progress.acceptedEventId,
      progress.acceptedAtSequence,
      `quest "${progress.questId}" acceptance`,
      (event) =>
        event.type === "command" &&
        ((event.command.type === "accept" &&
          event.command.questId === progress.questId) ||
          (event.command.type === "switch_side" &&
            event.command.toQuestId === progress.questId)),
    );
    if (
      accepted &&
      progress.acceptedAtTurn !== undefined &&
      accepted.turnCount !== progress.acceptedAtTurn
    ) {
      invalidQuestSave(
        `quest "${progress.questId}" acceptance turn is inconsistent.`,
      );
    }

    const completed = requireEvent(
      progress.completedEventId,
      progress.completedAtSequence,
      `quest "${progress.questId}" completion`,
    );
    const failed = requireEvent(
      progress.failedEventId,
      progress.failedAtSequence,
      `quest "${progress.questId}" failure`,
    );
    const abandoned = requireEvent(
      progress.abandonedEventId,
      progress.abandonedAtSequence,
      `quest "${progress.questId}" abandonment`,
      (event) =>
        event.type === "command" &&
        ((event.command.type === "abandon" &&
          event.command.questId === progress.questId) ||
          (event.command.type === "switch_side" &&
            event.command.fromQuestId === progress.questId)),
    );
    if (
      (progress.status === "completed" && !completed) ||
      (progress.status === "failed" && !failed) ||
      (progress.status === "abandoned" && !abandoned)
    ) {
      invalidQuestSave(
        `quest "${progress.questId}" terminal status has no event.`,
      );
    }
    for (const stage of progress.stages) {
      requireEvent(
        undefined,
        stage.completedAtSequence,
        `stage "${stage.stageId}" completion`,
      );
      for (const objective of stage.objectives) {
        requireEvent(
          undefined,
          objective.completedAtSequence,
          `objective "${objective.objectiveId}" completion`,
        );
      }
    }

    const definition = definitions.get(progress.questId);
    if (!definition)
      invalidQuestSave(
        `progress references missing quest "${progress.questId}".`,
      );
    const terminal =
      progress.status === "completed"
        ? { kind: "reward" as const, sequence: progress.completedAtSequence }
        : progress.status === "failed"
          ? { kind: "failure" as const, sequence: progress.failedAtSequence }
          : progress.status === "abandoned"
            ? {
                kind: "abandon" as const,
                sequence: progress.abandonedAtSequence,
              }
            : undefined;
    if (terminal) {
      const effects =
        terminal.kind === "reward"
          ? definition.rewards
          : terminal.kind === "failure"
            ? definition.consequences.failure
            : definition.consequences.abandon;
      const actual = records.outboxRecords.filter(
        (entry) =>
          entry.questId === progress.questId && entry.kind === terminal.kind,
      );
      if (effects.length === 0 && actual.length > 0) {
        invalidQuestSave(
          `quest "${progress.questId}" has an unexpected outbox effect.`,
        );
      }
      if (effects.length > 0) {
        const event = eventsBySequence.get(terminal.sequence ?? -1);
        if (
          actual.length !== 1 ||
          !event ||
          actual[0].eventId !== event.eventId ||
          actual[0].sequence !== terminal.sequence ||
          canonicalJson(actual[0].effects) !== canonicalJson(effects)
        ) {
          invalidQuestSave(
            `quest "${progress.questId}" is missing its canonical outbox effect.`,
          );
        }
      }
    }
  }

  for (const entry of records.outboxRecords) {
    const definition = definitions.get(entry.questId);
    const progress = snapshot.progress.find(
      (candidate) => candidate.questId === entry.questId,
    );
    const terminalSequence =
      entry.kind === "reward"
        ? progress?.completedAtSequence
        : entry.kind === "failure"
          ? progress?.failedAtSequence
          : progress?.abandonedAtSequence;
    const terminalEventId =
      entry.kind === "reward"
        ? progress?.completedEventId
        : entry.kind === "failure"
          ? progress?.failedEventId
          : progress?.abandonedEventId;
    if (
      !definition ||
      !progress ||
      terminalSequence !== entry.sequence ||
      (terminalEventId !== undefined && terminalEventId !== entry.eventId) ||
      entry.id !==
        `${snapshot.sessionId}:${definition.id}:${definition.revision}:${entry.kind}:${entry.eventId}`
    ) {
      invalidQuestSave("outbox entry does not match canonical quest progress.");
    }
  }
}
function validateQuestEventLinks(
  events: PortableQuestSave["records"]["events"],
  messages: readonly Message[],
  sessionId: string,
  evidenceByRun: ReadonlyMap<string, QuestReplayEvidence>,
): void {
  const eventByRunAndId = new Map(
    events.map((entry) => [
      `${entry.runId}\u0000${entry.eventRecord.eventId}`,
      entry,
    ]),
  );
  const messageById = new Map(messages.map((message) => [message.id, message]));
  const v2ByRun = new Map(
    [...evidenceByRun].filter(
      (entry): entry is [string, QuestReplayEvidenceV2] =>
        entry[1].version === 2,
    ),
  );
  for (const [runId, evidence] of v2ByRun) {
    const runMessageIds = new Set(evidence.runMessageIds);
    if (runMessageIds.size !== evidence.runMessageIds.length) {
      invalidQuestSave(`run "${runId}" has duplicate message membership.`);
    }
    for (const messageId of runMessageIds) {
      if (messageById.get(messageId)?.sessionId !== sessionId) {
        invalidQuestSave(
          `run "${runId}" references a missing or foreign message.`,
        );
      }
    }
    if (
      evidence.actionMessageId !== undefined &&
      !runMessageIds.has(evidence.actionMessageId)
    ) {
      invalidQuestSave(
        `run "${runId}" action message is absent from run membership.`,
      );
    }
    const actionMessageIds = events.flatMap((entry) =>
      entry.runId === runId &&
      entry.eventRecord.type === "state_committed" &&
      entry.eventRecord.playerMessageId !== undefined
        ? [entry.eventRecord.playerMessageId]
        : [],
    );
    if (
      new Set(actionMessageIds).size > 1 ||
      (actionMessageIds.length > 0 &&
        evidence.actionMessageId !== actionMessageIds[0]) ||
      (actionMessageIds.length === 0 && evidence.actionMessageId !== undefined)
    ) {
      invalidQuestSave(`run "${runId}" has inconsistent action message links.`);
    }
  }
  const privatePlayerOnly = (
    entry: PortableQuestSave["records"]["events"][number],
  ) =>
    entry.visibility === "private" &&
    canonicalJson(entry.knownBy) === canonicalJson([PLAYER_ID]);
  const requirePlayerMessage = (
    messageId: string | undefined,
    label: string,
  ) => {
    const message =
      messageId === undefined ? undefined : messageById.get(messageId);
    if (
      !message ||
      message.sessionId !== sessionId ||
      message.role !== "PLAYER" ||
      message.visibility !== "private"
    ) {
      invalidQuestSave(`${label} does not reference a private PLAYER message.`);
    }
  };
  const lifecycleIndexes = new Set<string>();
  for (const entry of events) {
    const event = entry.eventRecord;
    const replayEvidence = evidenceByRun.get(entry.runId);
    const runMessageIds =
      replayEvidence?.version === 2
        ? new Set(replayEvidence.runMessageIds)
        : undefined;
    if (event.type === "state_committed") {
      if (event.playerMessageId !== undefined) {
        requirePlayerMessage(
          event.playerMessageId,
          `state event "${event.eventId}"`,
        );
        if (runMessageIds && !runMessageIds.has(event.playerMessageId)) {
          invalidQuestSave(
            `state event "${event.eventId}" message is outside its run.`,
          );
        }
      }
      if (
        (event.npcLifecycleCoverage === "complete" ||
          event.playerMessageId !== undefined) &&
        !privatePlayerOnly(entry)
      ) {
        invalidQuestSave(
          `state event "${event.eventId}" is not private to the player.`,
        );
      }
      continue;
    }
    if (event.type === "npc_lifecycle_changed") {
      const parent = eventByRunAndId.get(
        `${entry.runId}\u0000${event.parentEventId}`,
      );
      const parentRecord = parent?.eventRecord;
      if (
        !parent ||
        parentRecord?.type !== "state_committed" ||
        parentRecord.sequence >= event.sequence ||
        parentRecord.turnCount !== event.turnCount ||
        parentRecord.npcLifecycleCoverage !== "complete" ||
        parentRecord.playerMessageId === undefined
      ) {
        invalidQuestSave(
          `lifecycle event "${event.eventId}" has no preceding covered state event.`,
        );
      }
      requirePlayerMessage(
        parentRecord.playerMessageId,
        `lifecycle event "${event.eventId}" parent`,
      );
      if (runMessageIds && !runMessageIds.has(parentRecord.playerMessageId)) {
        invalidQuestSave(
          `lifecycle event "${event.eventId}" parent message is outside its run.`,
        );
      }
      const key = `${entry.runId}\u0000${event.parentEventId}\u0000${event.effectIndex}`;
      if (lifecycleIndexes.has(key))
        invalidQuestSave("lifecycle effect indexes are duplicated.");
      lifecycleIndexes.add(key);
      if (!privatePlayerOnly(entry) || !privatePlayerOnly(parent)) {
        invalidQuestSave(
          `lifecycle event "${event.eventId}" is not private to the player.`,
        );
      }
      continue;
    }
    if (
      event.type === "proposal" &&
      (replayEvidence?.version === 2 ||
        (event.definition.provenance.kind === "proposal" &&
          event.definition.provenance.actionEventId !== undefined))
    ) {
      const provenance = event.definition.provenance;
      if (
        provenance.kind !== "proposal" ||
        provenance.actionEventId === undefined
      ) {
        invalidQuestSave(
          `proposal "${event.eventId}" has no same-run action provenance.`,
        );
      }
      const parent = eventByRunAndId.get(
        `${entry.runId}\u0000${provenance.actionEventId}`,
      );
      const parentRecord = parent?.eventRecord;
      if (
        !parent ||
        parentRecord?.type !== "state_committed" ||
        parentRecord.sequence >= event.sequence ||
        parentRecord.turnCount !== event.turnCount ||
        parentRecord.playerMessageId === undefined
      ) {
        invalidQuestSave(
          `proposal "${event.eventId}" has no preceding same-run action event.`,
        );
      }
      requirePlayerMessage(
        parentRecord.playerMessageId,
        `proposal "${event.eventId}" action`,
      );
      if (
        runMessageIds &&
        (!runMessageIds.has(parentRecord.playerMessageId) ||
          replayEvidence?.version !== 2 ||
          replayEvidence.actionMessageId !== parentRecord.playerMessageId)
      ) {
        invalidQuestSave(
          `proposal "${event.eventId}" action message is outside its run.`,
        );
      }
      if (!privatePlayerOnly(entry) || !privatePlayerOnly(parent)) {
        invalidQuestSave(
          `proposal "${event.eventId}" is not private to the player.`,
        );
      }
    }
  }
}

function validateQuestReplayEvidence(
  evidence: QuestReplayEvidence,
  events: PortableQuestSave["records"]["events"],
  records: PortableQuestSave["records"],
  session: GameSession,
  references: QuestReferenceIndex,
  requireMemoryNotes: boolean,
  knownFactIds: readonly string[],
): {
  snapshot: PortableQuestSave["snapshot"];
  memoryNotes: QuestMemoryNote[];
  state?: SessionState;
} {
  if (evidence.version === 2) {
    const eventGroup = events
      .filter((entry) => entry.runId === evidence.runId)
      .sort(
        (left, right) => left.eventRecord.sequence - right.eventRecord.sequence,
      );
    const sequences = eventGroup.map((entry) => entry.eventRecord.sequence);
    if (
      eventGroup.length === 0 ||
      eventGroup.some((entry) => entry.revision !== evidence.revision) ||
      evidence.firstSequence !== sequences[0]
    ) {
      invalidQuestSave(
        `replay evidence for run "${evidence.runId}" is not bound to its events.`,
      );
    }
    const beforeSnapshot = parseQuestSessionState(
      evidence.beforeSnapshot,
      references,
    );
    if (
      beforeSnapshot.sessionId !== session.id ||
      beforeSnapshot.lastSequence !== sequences[0] - 1
    ) {
      invalidQuestSave(
        `replay evidence for run "${evidence.runId}" has an invalid before snapshot.`,
      );
    }
    const referenceKeys = [
      "npcIds",
      "itemIds",
      "attributeIds",
      "resourceIds",
      "relationshipIds",
      "locationIds",
      "factIds",
      "flagIds",
      "questIds",
    ] as const;
    const sourceReferences = createQuestReferenceIndex(
      evidence.definitionSnapshot,
      evidence.actionState,
      beforeSnapshot.definitions.map((definition) => definition.id),
    );
    for (const key of referenceKeys) {
      if (sourceReferences[key].some((id) => !references[key].includes(id))) {
        invalidQuestSave(
          `replay evidence for run "${evidence.runId}" references a non-canonical target.`,
        );
      }
    }
    const eventIds = new Set(
      eventGroup.map(({ eventRecord }) => eventRecord.eventId),
    );
    const replayed = replayQuestRun({
      sessionId: session.id,
      game: evidence.definitionSnapshot,
      worldMap: evidence.definitionSnapshot.worldMap,
      beforeSnapshot,
      actionState: evidence.actionState,
      knownFactIds,
      events: eventGroup,
      outboxRecords: records.outboxRecords.filter((entry) =>
        eventIds.has(entry.eventId),
      ),
    });
    const memoryNotesByEvent = new Map<string, QuestMemoryNote[]>();
    for (const note of records.memoryNotes) {
      if (note.runId !== evidence.runId) continue;
      const current = memoryNotesByEvent.get(note.eventId) ?? [];
      current.push(note);
      memoryNotesByEvent.set(note.eventId, current);
    }
    const replayedMemoryNotes = replayed.steps.flatMap(
      ({ stored, before, after }) =>
        deriveQuestMemoryNotes({
          before,
          after,
          event: stored.eventRecord,
          runId: stored.runId,
          revision: stored.revision,
          actor: stored.actor,
          visibility: stored.visibility,
          knownBy: stored.knownBy,
          occurredAt: stored.occurredAt,
        }),
    );
    for (const { stored, before, after } of replayed.steps) {
      const expected = deriveQuestMemoryNotes({
        before,
        after,
        event: stored.eventRecord,
        runId: stored.runId,
        revision: stored.revision,
        actor: stored.actor,
        visibility: stored.visibility,
        knownBy: stored.knownBy,
        occurredAt: stored.occurredAt,
      }).sort((left, right) => left.id.localeCompare(right.id));
      const actual = [
        ...(memoryNotesByEvent.get(stored.eventRecord.eventId) ?? []),
      ].sort((left, right) => left.id.localeCompare(right.id));
      if (
        requireMemoryNotes &&
        canonicalJson(expected) !== canonicalJson(actual)
      ) {
        invalidQuestSave(
          `quest memory notes for event ${stored.eventRecord.eventId} do not reproduce.`,
        );
      }
    }
    return {
      snapshot: replayed.snapshot,
      state: replayed.state,
      memoryNotes: replayedMemoryNotes,
    };
  }
  const eventGroup = events.filter((entry) => entry.runId === evidence.runId);
  const sequences = eventGroup.map((entry) => entry.eventRecord.sequence);
  if (
    eventGroup.length === 0 ||
    eventGroup.some((entry) => entry.revision !== evidence.revision) ||
    canonicalJson(sequences) !==
      canonicalJson(evidence.evaluationStates.map((entry) => entry.sequence))
  ) {
    invalidQuestSave(
      `replay evidence for run "${evidence.runId}" is not bound to its events.`,
    );
  }
  if (
    sequences.some(
      (sequence, index) =>
        !Number.isSafeInteger(sequence) ||
        sequence < 1 ||
        (index > 0 && sequence !== sequences[index - 1] + 1),
    )
  ) {
    invalidQuestSave(
      `replay evidence for run "${evidence.runId}" has invalid sequences.`,
    );
  }
  const beforeSnapshot = parseQuestSessionState(
    evidence.beforeSnapshot,
    references,
  );
  if (
    beforeSnapshot.sessionId !== session.id ||
    beforeSnapshot.lastSequence !== sequences[0] - 1
  ) {
    invalidQuestSave(
      `replay evidence for run "${evidence.runId}" has an invalid before snapshot.`,
    );
  }

  const referenceKeys = [
    "npcIds",
    "itemIds",
    "attributeIds",
    "resourceIds",
    "relationshipIds",
    "locationIds",
    "factIds",
    "flagIds",
    "questIds",
  ] as const;
  for (const evaluation of evidence.evaluationStates) {
    const sourceReferences = createQuestReferenceIndex(
      evidence.definitionSnapshot,
      evaluation.state,
      beforeSnapshot.definitions.map((definition) => definition.id),
    );
    for (const key of referenceKeys) {
      if (sourceReferences[key].some((id) => !references[key].includes(id))) {
        invalidQuestSave(
          `replay evidence for run "${evidence.runId}" references a non-canonical target.`,
        );
      }
    }
  }

  let replayState = beforeSnapshot;
  const evaluationBySequence = new Map(
    evidence.evaluationStates.map((entry) => [entry.sequence, entry.state]),
  );
  const outboxByEvent = new Map<
    string,
    PortableQuestSave["records"]["outboxRecords"]
  >();
  for (const entry of records.outboxRecords) {
    const current = outboxByEvent.get(entry.eventId) ?? [];
    current.push(entry);
    outboxByEvent.set(entry.eventId, current);
  }
  const memoryNotesByEvent = new Map<string, QuestMemoryNote[]>();
  for (const note of records.memoryNotes) {
    const current = memoryNotesByEvent.get(note.eventId) ?? [];
    current.push(note);
    memoryNotesByEvent.set(note.eventId, current);
  }
  const replayedMemoryNotes: QuestMemoryNote[] = [];
  for (const stored of eventGroup) {
    const event = stored.eventRecord;
    const evaluationState = evaluationBySequence.get(event.sequence);
    if (!evaluationState) {
      invalidQuestSave(`quest event ${event.eventId} has no evaluation state.`);
    }
    const context = createQuestRuntimeContext({
      sessionId: session.id,
      sequence: event.sequence,
      turnCount: event.turnCount,
      game: evidence.definitionSnapshot,
      state: evaluationState,
      questIds: replayState.definitions.map((definition) => definition.id),
    });
    let replayEvent: QuestVerifiedEvent = event;
    if (event.type === "proposal") {
      const { provenance, ...definition } = event.definition;
      if (
        provenance.kind !== "proposal" ||
        provenance.sourceEventId !== event.eventId ||
        provenance.sequence !== event.sequence
      ) {
        invalidQuestSave(
          `quest proposal event ${event.eventId} has invalid stamped provenance.`,
        );
      }
      replayEvent = {
        type: "proposal",
        source: "validated-proposal",
        eventId: event.eventId,
        sequence: event.sequence,
        turnCount: event.turnCount,
        definition,
        ...(provenance.actionEventId === undefined
          ? {}
          : { actionEventId: provenance.actionEventId }),
        ...(provenance.proposerNpcId === undefined
          ? {}
          : { proposerNpcId: provenance.proposerNpcId }),
      };
    }
    const reduction = reduceQuestSession(replayState, replayEvent, context);
    if (canonicalJson(reduction.eventRecord) !== canonicalJson(event)) {
      invalidQuestSave(`quest event ${event.eventId} does not reproduce.`);
    }
    const expectedOutbox = [...reduction.outboxRecords].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    const actualOutbox = [...(outboxByEvent.get(event.eventId) ?? [])].sort(
      (a, b) => a.id.localeCompare(b.id),
    );
    if (canonicalJson(expectedOutbox) !== canonicalJson(actualOutbox)) {
      invalidQuestSave(
        `quest event ${event.eventId} has inconsistent outbox effects.`,
      );
    }
    const expectedMemoryNotes = deriveQuestMemoryNotes({
      before: replayState,
      after: reduction.session,
      event,
      runId: stored.runId,
      revision: stored.revision,
      actor: stored.actor,
      visibility: stored.visibility,
      knownBy: stored.knownBy,
      occurredAt: stored.occurredAt,
    });
    const actualMemoryNotes = [
      ...(memoryNotesByEvent.get(event.eventId) ?? []),
    ].sort((left, right) => left.id.localeCompare(right.id));
    if (
      requireMemoryNotes &&
      canonicalJson(expectedMemoryNotes) !== canonicalJson(actualMemoryNotes)
    ) {
      invalidQuestSave(
        `quest memory notes for event ${event.eventId} do not reproduce.`,
      );
    }
    replayedMemoryNotes.push(...expectedMemoryNotes);
    replayState = reduction.session;
  }
  return { snapshot: replayState, memoryNotes: replayedMemoryNotes };
}

function parsePortableQuestSave(
  raw: unknown,
  game: GameDefinition,
  session: GameSession,
  messages: readonly Message[],
  deriveMissingMemoryNotes = false,
  rawWorldEvents?: unknown,
): PortableQuestSave {
  try {
    if (!isObject(raw)) invalidQuestSave("quest section must be an object.");
    const version = raw.version;
    if (
      version !== 1 &&
      version !== 2 &&
      version !== 3 &&
      version !== 4 &&
      version !== 5
    ) {
      invalidQuestSave("quest section version or replay coverage is invalid.");
    }
    const rawReplayEvidence = raw.replayEvidence;
    const rawDefinitionSnapshots = raw.definitionSnapshots;
    const allowed = [
      "version",
      "snapshot",
      "records",
      "replayCoverage",
      "replayEvidence",
      ...(version >= 3 ? ["definitionSnapshots"] : []),
      ...(version >= 4 ? ["npcLifecycleCoverage"] : []),
    ];
    if (
      Object.keys(raw).some((key) => !allowed.includes(key)) ||
      !Array.isArray(rawReplayEvidence) ||
      (raw.replayCoverage !== "complete" &&
        raw.replayCoverage !== "legacy-incomplete") ||
      (version >= 3 && !Array.isArray(rawDefinitionSnapshots)) ||
      (version >= 4 &&
        raw.npcLifecycleCoverage !== "complete" &&
        raw.npcLifecycleCoverage !== "legacy-incomplete")
    ) {
      invalidQuestSave("quest section version or replay coverage is invalid.");
    }

    const effectiveDefinition = pickGameDefinition({
      ...game,
      ...(session.worldMap === undefined ? {} : { worldMap: session.worldMap }),
    });
    if (validateDefinition(effectiveDefinition).length > 0) {
      invalidQuestSave("effective session definition is not canonical.");
    }
    const sourceDefinitions: GameDefinition[] =
      version >= 3 && Array.isArray(rawDefinitionSnapshots)
        ? rawDefinitionSnapshots.map((entry) => {
            const definition = pickGameDefinition(entry);
            if (
              validateDefinition(definition).length > 0 ||
              !historicalDefinitionMatches(definition, effectiveDefinition)
            ) {
              invalidQuestSave(
                "replay evidence definition is not a historical canonical snapshot.",
              );
            }
            return definition;
          })
        : [];
    if (
      new Set(sourceDefinitions.map(canonicalJson)).size !==
      sourceDefinitions.length
    ) {
      invalidQuestSave("definition snapshot dictionary contains duplicates.");
    }
    const usedDefinitionIndexes = new Set<number>();
    type PendingReplayEvidence =
      | (Omit<QuestReplayEvidenceV1, "beforeSnapshot"> & {
          beforeSnapshot: unknown;
        })
      | (Omit<QuestReplayEvidenceV2, "beforeSnapshot"> & {
          beforeSnapshot: unknown;
        });
    const pendingEvidence: PendingReplayEvidence[] = rawReplayEvidence.map(
      (entry) => {
        if (!isObject(entry)) {
          invalidQuestSave("replay evidence must be an object.");
        }
        const isVersion1 = entry.version === 1;
        const isVersion2 = version === 5 && entry.version === 2;
        const dictionary = version >= 3;
        const fields = [
          "version",
          "runId",
          "revision",
          "beforeSnapshot",
          ...(isVersion1
            ? ["evaluationStates"]
            : [
                "firstSequence",
                "actionState",
                "preActionState",
                "runMessageIds",
                "actionMessageId",
              ]),
          ...(dictionary ? ["definitionIndex"] : ["definitionSnapshot"]),
        ];
        if (
          Object.keys(entry).some((key) => !fields.includes(key)) ||
          (!isVersion1 && !isVersion2) ||
          typeof entry.runId !== "string" ||
          !entry.runId.trim() ||
          entry.runId !== entry.runId.trim() ||
          entry.runId.length > 256 ||
          entry.runId.includes("\0") ||
          typeof entry.revision !== "number" ||
          !Number.isSafeInteger(entry.revision) ||
          entry.revision < 0
        ) {
          invalidQuestSave("replay evidence shape is invalid.");
        }
        let definition: GameDefinition;
        if (dictionary) {
          if (
            typeof entry.definitionIndex !== "number" ||
            !Number.isSafeInteger(entry.definitionIndex) ||
            entry.definitionIndex < 0 ||
            entry.definitionIndex >= sourceDefinitions.length
          ) {
            invalidQuestSave(
              "replay evidence definition reference is invalid.",
            );
          }
          const snapshot = sourceDefinitions[entry.definitionIndex];
          if (!snapshot) {
            invalidQuestSave(
              "replay evidence definition reference is missing.",
            );
          }
          definition = snapshot;
          usedDefinitionIndexes.add(entry.definitionIndex);
        } else {
          definition = pickGameDefinition(entry.definitionSnapshot);
        }
        if (
          validateDefinition(definition).length > 0 ||
          !historicalDefinitionMatches(definition, effectiveDefinition)
        ) {
          invalidQuestSave(
            "replay evidence definition is not a historical canonical snapshot.",
          );
        }
        if (isVersion1) {
          if (
            !Array.isArray(entry.evaluationStates) ||
            entry.evaluationStates.length === 0
          ) {
            invalidQuestSave("replay evidence shape is invalid.");
          }
          let previousSequence = 0;
          const evaluationStates = entry.evaluationStates.map((evaluation) => {
            if (
              !isObject(evaluation) ||
              Object.keys(evaluation).some(
                (key) => key !== "sequence" && key !== "state",
              ) ||
              typeof evaluation.sequence !== "number" ||
              !Number.isSafeInteger(evaluation.sequence) ||
              evaluation.sequence <= previousSequence ||
              !("state" in evaluation)
            ) {
              invalidQuestSave(
                "replay evaluation states must be ordered, unique, and sequenced.",
              );
            }
            previousSequence = evaluation.sequence;
            return {
              sequence: evaluation.sequence,
              state: parseQuestEvaluationState(
                evaluation.state,
                definition,
                session,
              ),
            };
          });
          return {
            version: 1,
            runId: entry.runId,
            revision: entry.revision,
            beforeSnapshot: entry.beforeSnapshot,
            evaluationStates,
            definitionSnapshot: definition,
          };
        }
        if (
          typeof entry.firstSequence !== "number" ||
          !Number.isSafeInteger(entry.firstSequence) ||
          entry.firstSequence < 1 ||
          !Array.isArray(entry.runMessageIds) ||
          entry.runMessageIds.length === 0 ||
          entry.runMessageIds.some(
            (id) =>
              typeof id !== "string" ||
              id.length === 0 ||
              id.length > 256 ||
              id.trim() !== id ||
              id.includes("\0"),
          )
        ) {
          invalidQuestSave("version 2 replay evidence shape is invalid.");
        }
        const actionMessageId =
          entry.actionMessageId === undefined
            ? undefined
            : entry.actionMessageId;
        if (
          actionMessageId !== undefined &&
          (typeof actionMessageId !== "string" ||
            actionMessageId.length === 0 ||
            actionMessageId.length > 256 ||
            actionMessageId.trim() !== actionMessageId ||
            actionMessageId.includes("\0") ||
            !entry.runMessageIds.includes(actionMessageId))
        ) {
          invalidQuestSave("version 2 replay action message is invalid.");
        }
        return {
          version: 2,
          runId: entry.runId,
          revision: entry.revision,
          firstSequence: entry.firstSequence,
          beforeSnapshot: entry.beforeSnapshot,
          actionState: parseQuestEvaluationState(
            entry.actionState,
            definition,
            session,
          ),
          ...(entry.preActionState === undefined
            ? {}
            : {
                preActionState: parseQuestEvaluationState(
                  entry.preActionState,
                  definition,
                  session,
                ),
              }),
          runMessageIds: [...entry.runMessageIds] as string[],
          ...(actionMessageId === undefined ? {} : { actionMessageId }),
          definitionSnapshot: definition,
        };
      },
    );
    if (
      version >= 3 &&
      usedDefinitionIndexes.size !== sourceDefinitions.length
    ) {
      invalidQuestSave(
        "definition snapshot dictionary contains unused entries.",
      );
    }

    const rawSnapshot = isObject(raw.snapshot) ? raw.snapshot : {};
    const rawDefinitions = Array.isArray(rawSnapshot.definitions)
      ? rawSnapshot.definitions
      : [];
    const questIds = rawDefinitions.flatMap((entry) =>
      isObject(entry) && typeof entry.id === "string" ? [entry.id] : [],
    );
    const referenceIndexes = [
      session.state,
      ...pendingEvidence.flatMap((entry) =>
        entry.version === 1
          ? entry.evaluationStates.map((evaluation) => evaluation.state)
          : [
              entry.actionState,
              ...(entry.preActionState ? [entry.preActionState] : []),
            ],
      ),
    ].map((state) =>
      createQuestReferenceIndex(effectiveDefinition, state, questIds),
    );
    const merged = (field: keyof QuestReferenceIndex) => [
      ...new Set(referenceIndexes.flatMap((index) => index[field])),
    ];
    const references: QuestReferenceIndex = {
      npcIds: merged("npcIds"),
      itemIds: merged("itemIds"),
      attributeIds: merged("attributeIds"),
      resourceIds: merged("resourceIds"),
      relationshipIds: merged("relationshipIds"),
      locationIds: merged("locationIds"),
      factIds: merged("factIds"),
      flagIds: merged("flagIds"),
      questIds: merged("questIds"),
    };
    const snapshot = parseQuestSessionState(raw.snapshot, references);
    if (snapshot.sessionId !== session.id) {
      invalidQuestSave("snapshot belongs to another session.");
    }
    const catalog = parseQuestCatalog(
      effectiveDefinition.questCatalog ?? {
        version: 1,
        revision: 1,
        quests: [],
      },
      references,
    );
    if (snapshot.catalogRevision !== catalog.revision) {
      invalidQuestSave("catalog revision does not match the canonical game.");
    }
    const definitions = new Map(
      snapshot.definitions.map((definition) => [definition.id, definition]),
    );
    for (const authored of catalog.quests) {
      if (
        canonicalJson(definitions.get(authored.id)) !== canonicalJson(authored)
      ) {
        invalidQuestSave(
          `authored quest "${authored.id}" differs from the canonical catalog.`,
        );
      }
    }
    for (const definition of snapshot.definitions) {
      if (
        definition.provenance.kind === "authored" &&
        !catalog.quests.some((entry) => entry.id === definition.id)
      ) {
        invalidQuestSave(
          `authored quest "${definition.id}" is not in the canonical catalog.`,
        );
      }
    }
    if (!isObject(raw.records)) {
      invalidQuestSave("quest records must be an object.");
    }
    const recordFields = ["version", "events", "outboxRecords", "memoryNotes"];
    if (
      (version === 1 && "memoryNotes" in raw.records) ||
      (version >= 2 && !("memoryNotes" in raw.records))
    ) {
      invalidQuestSave(
        "quest memory notes do not match the quest section version.",
      );
    }
    if (Object.keys(raw.records).some((key) => !recordFields.includes(key))) {
      invalidQuestSave("quest records contain unsupported fields.");
    }
    const parsedRecords = parseQuestPortableRecords(
      {
        version: raw.records.version,
        events: raw.records.events,
        outboxRecords: raw.records.outboxRecords,
      },
      references,
    );
    const records: PortableQuestSave["records"] = {
      ...parsedRecords,
      memoryNotes:
        version >= 2
          ? parseQuestMemoryNotes(raw.records.memoryNotes, references)
          : [],
    };
    let priorTurnCount = 0;
    const eventsById = new Map(
      records.events.map((stored) => [stored.eventRecord.eventId, stored]),
    );
    for (const note of records.memoryNotes) {
      const stored = eventsById.get(note.eventId);
      if (
        !stored ||
        note.runId !== stored.runId ||
        note.revision !== stored.revision ||
        note.actor !== stored.actor ||
        note.sequence !== stored.eventRecord.sequence ||
        note.visibility !== stored.visibility ||
        canonicalJson(note.knownBy) !== canonicalJson(stored.knownBy) ||
        note.occurredAt !== stored.occurredAt
      ) {
        invalidQuestSave(
          `memory note ${note.id} is not bound to its quest event metadata.`,
        );
      }
    }
    for (const [index, stored] of records.events.entries()) {
      const event = stored.eventRecord;
      if (
        event.sequence !== index + 1 ||
        event.turnCount < priorTurnCount ||
        event.turnCount > priorTurnCount + 1
      ) {
        invalidQuestSave("event sequences or turn counts are not contiguous.");
      }
      priorTurnCount = event.turnCount;
    }
    if (
      snapshot.lastSequence !== records.events.length ||
      snapshot.turnCount !== priorTurnCount
    ) {
      invalidQuestSave("snapshot sequence does not match the event ledger.");
    }
    const knownActors = new Set([
      PLAYER_ID,
      "narrator",
      ...effectiveDefinition.npcs.map((npc) => npc.id),
    ]);
    const groups = new Map<
      string,
      {
        revision: number;
        actor: string;
        visibility: string;
        knownBy: string[];
        occurredAt: string;
        sequences: number[];
      }
    >();
    let previousRunRevision = -1;
    for (const stored of records.events) {
      if (stored.knownBy.some((id) => !knownActors.has(id))) {
        invalidQuestSave(
          `event ${stored.eventRecord.eventId} visibility references an unknown actor.`,
        );
      }
      const group = groups.get(stored.runId);
      if (!group) {
        if (stored.revision <= previousRunRevision) {
          invalidQuestSave("quest run revisions are not strictly increasing.");
        }
        previousRunRevision = stored.revision;
        groups.set(stored.runId, {
          revision: stored.revision,
          actor: stored.actor,
          visibility: stored.visibility,
          knownBy: stored.knownBy,
          occurredAt: stored.occurredAt,
          sequences: [stored.eventRecord.sequence],
        });
      } else {
        if (
          group.revision !== stored.revision ||
          group.actor !== stored.actor ||
          group.visibility !== stored.visibility ||
          canonicalJson(group.knownBy) !== canonicalJson(stored.knownBy) ||
          group.occurredAt !== stored.occurredAt
        ) {
          invalidQuestSave(
            `run "${stored.runId}" has inconsistent event metadata.`,
          );
        }
        group.sequences.push(stored.eventRecord.sequence);
      }
    }
    for (const [runId, group] of groups) {
      if (
        group.sequences.some(
          (sequence, index) =>
            index > 0 && sequence !== group.sequences[index - 1] + 1,
        )
      ) {
        invalidQuestSave(`run "${runId}" has non-contiguous event sequences.`);
      }
    }

    const normalizedEvidence = pendingEvidence.map((entry) => {
      const beforeSnapshot = parseQuestSessionState(
        entry.beforeSnapshot,
        references,
      );
      const group = groups.get(entry.runId);
      const sequences =
        entry.version === 1
          ? entry.evaluationStates.map((evaluation) => evaluation.sequence)
          : (group?.sequences ?? []);
      const firstSequence =
        entry.version === 1
          ? entry.evaluationStates[0]?.sequence
          : entry.firstSequence;
      if (
        !group ||
        group.revision !== entry.revision ||
        (entry.version === 1
          ? canonicalJson(group.sequences) !== canonicalJson(sequences)
          : entry.firstSequence !== group.sequences[0]) ||
        firstSequence === undefined ||
        beforeSnapshot.sessionId !== session.id ||
        beforeSnapshot.lastSequence !== firstSequence - 1 ||
        beforeSnapshot.catalogRevision !== snapshot.catalogRevision ||
        beforeSnapshot.turnCount !==
          (firstSequence === 1
            ? 0
            : records.events[firstSequence - 2]?.eventRecord.turnCount)
      ) {
        invalidQuestSave(
          `replay evidence for run "${entry.runId}" has an invalid checkpoint.`,
        );
      }
      return { ...entry, beforeSnapshot };
    });
    const definitionSnapshots: GameDefinition[] = [];
    const definitionIndexes = new Map<string, number>();
    const replayEvidence: PortableQuestReplayEvidence[] =
      normalizedEvidence.map((entry) => {
        const { definitionSnapshot, ...portableEntry } = entry;
        const key = canonicalJson(definitionSnapshot);
        let definitionIndex = definitionIndexes.get(key);
        if (definitionIndex === undefined) {
          definitionIndex = definitionSnapshots.length;
          definitionIndexes.set(key, definitionIndex);
          definitionSnapshots.push(definitionSnapshot);
        }
        return { ...portableEntry, definitionIndex };
      });
    const evidenceByRun = new Map<string, QuestReplayEvidence>();
    for (const evidence of normalizedEvidence) {
      if (evidenceByRun.has(evidence.runId)) {
        invalidQuestSave(
          `duplicate replay evidence for run "${evidence.runId}".`,
        );
      }
      if (!groups.has(evidence.runId)) {
        invalidQuestSave(
          `replay evidence references unknown run "${evidence.runId}".`,
        );
      }
      evidenceByRun.set(evidence.runId, evidence);
    }
    validateQuestEventLinks(
      records.events,
      messages,
      session.id,
      evidenceByRun,
    );
    for (const note of records.memoryNotes) {
      if (!evidenceByRun.has(note.runId)) {
        invalidQuestSave(
          `memory note ${note.id} has no replay evidence for run "${note.runId}".`,
        );
      }
    }
    validateQuestProgressReferences(snapshot, records);
    const stateEvents = records.events.filter(
      (entry) => entry.eventRecord.type === "state_committed",
    );
    const completeMarkedRuns = new Set(
      stateEvents.flatMap((entry) =>
        entry.eventRecord.type === "state_committed" &&
        entry.eventRecord.npcLifecycleCoverage === "complete"
          ? [entry.runId]
          : [],
      ),
    );
    const completeMarkedRunsHaveEvidence = [...completeMarkedRuns].every(
      (runId) => evidenceByRun.get(runId)?.version === 2,
    );
    const npcLifecycleCoverage: PortableQuestSave["npcLifecycleCoverage"] =
      stateEvents.length > 0 &&
      [...groups.keys()].every(
        (runId) => evidenceByRun.get(runId)?.version === 2,
      ) &&
      stateEvents.every(
        (entry) =>
          entry.eventRecord.type === "state_committed" &&
          entry.eventRecord.npcLifecycleCoverage === "complete",
      ) &&
      completeMarkedRunsHaveEvidence
        ? "complete"
        : "legacy-incomplete";
    if (version === 5 && raw.npcLifecycleCoverage !== npcLifecycleCoverage) {
      invalidQuestSave(
        "lifecycle coverage marker does not match event markers and replay evidence.",
      );
    }
    const replayedByLastSequence = new Map<
      number,
      PortableQuestSave["snapshot"]
    >();
    const replayedStateByLastSequence = new Map<number, SessionState>();
    const firstSequence = (entry: QuestReplayEvidence): number =>
      entry.version === 1
        ? entry.evaluationStates[0].sequence
        : entry.firstSequence;
    const sortedEvidence = [...normalizedEvidence].sort(
      (left, right) => firstSequence(left) - firstSequence(right),
    );
    let previousDefinition: GameDefinition | undefined;
    const replayedMemoryNotes: QuestMemoryNote[] = [];
    const knownFactIds = new Set<string>();
    let previousReplayState: SessionState | undefined;
    let previousRevision: number | undefined;
    for (const evidence of sortedEvidence) {
      if (
        previousDefinition &&
        !definitionsAreAppendOnly(
          previousDefinition,
          evidence.definitionSnapshot,
        )
      ) {
        invalidQuestSave(
          `replay evidence for run "${evidence.runId}" rewrites dynamic definition history.`,
        );
      }
      previousDefinition = evidence.definitionSnapshot;
      if (evidence.version === 2) {
        if (
          evidence.preActionState &&
          previousReplayState &&
          previousRevision !== undefined &&
          evidence.revision === previousRevision + 1 &&
          canonicalJson(evidence.preActionState) !==
            canonicalJson(previousReplayState)
        ) {
          invalidQuestSave(
            `replay evidence for run "${evidence.runId}" breaks the preceding game state.`,
          );
        }
        for (const fact of evidence.preActionState?.facts ?? [])
          knownFactIds.add(fact.id);
        for (const fact of evidence.actionState.facts)
          knownFactIds.add(fact.id);
      } else {
        for (const evaluation of evidence.evaluationStates) {
          for (const fact of evaluation.state.facts) knownFactIds.add(fact.id);
        }
      }
      const after = validateQuestReplayEvidence(
        evidence,
        records.events,
        records,
        session,
        references,
        version >= 2 && !deriveMissingMemoryNotes,
        [...knownFactIds],
      );
      replayedMemoryNotes.push(...after.memoryNotes);
      previousReplayState = after.state;
      previousRevision = evidence.revision;
      for (const fact of after.state?.facts ?? []) knownFactIds.add(fact.id);
      const lastSequence =
        evidence.version === 1
          ? evidence.evaluationStates.at(-1)?.sequence
          : after.snapshot.lastSequence;
      if (lastSequence !== undefined) {
        replayedByLastSequence.set(lastSequence, after.snapshot);
        if (evidence.version === 2 && after.state !== undefined) {
          replayedStateByLastSequence.set(lastSequence, after.state);
        }
      }
      const previous = replayedByLastSequence.get(firstSequence(evidence) - 1);
      if (
        previous &&
        canonicalJson(previous) !== canonicalJson(evidence.beforeSnapshot)
      ) {
        invalidQuestSave(
          `replay evidence for run "${evidence.runId}" breaks the preceding transition.`,
        );
      }
    }
    const replayedSnapshot = replayedByLastSequence.get(snapshot.lastSequence);
    if (
      replayedSnapshot &&
      canonicalJson(replayedSnapshot) !== canonicalJson(snapshot)
    ) {
      invalidQuestSave("final quest snapshot contradicts its replay evidence.");
    }
    const replayedState = replayedStateByLastSequence.get(
      snapshot.lastSequence,
    );
    const worldEvents =
      rawWorldEvents === undefined
        ? undefined
        : parsePortableWorldEvents(
            rawWorldEvents,
            session.id,
            messages,
            records.events,
            effectiveDefinition.items.map(({ id }) => id),
          );
    const continuous = sortedEvidence.every((entry, index) =>
      index === 0
        ? initialStateAnchorsQuestReplay(entry) ||
          openingAnchorsQuestReplay(entry, worldEvents?.events ?? [])
        : entry.version === 2 &&
          entry.preActionState !== undefined &&
          entry.revision === sortedEvidence[index - 1].revision + 1,
    );
    const complete =
      version === 5 &&
      records.events.length > 0 &&
      !hasUnanchoredFactWitness(sortedEvidence) &&
      evidenceByRun.size === groups.size &&
      sortedEvidence.every((entry) => entry.version === 2) &&
      continuous &&
      replayedSnapshot !== undefined &&
      replayedState !== undefined &&
      canonicalJson(replayedState) === canonicalJson(session.state);
    const explicitlyIncompleteEmptyLedger =
      records.events.length === 0 &&
      replayEvidence.length === 0 &&
      raw.replayCoverage === "legacy-incomplete";
    const legacyWithoutWitness =
      raw.replayCoverage === "complete" &&
      sortedEvidence.length > 0 &&
      sortedEvidence.every(
        (entry) => entry.version !== 2 || entry.preActionState === undefined,
      );
    if (
      version === 5 &&
      raw.replayCoverage !== (complete ? "complete" : "legacy-incomplete") &&
      !explicitlyIncompleteEmptyLedger &&
      !legacyWithoutWitness
    ) {
      invalidQuestSave(
        "replay coverage marker does not match available evidence.",
      );
    }
    const quest: PortableQuestSave = {
      version: 5,
      snapshot,
      records,
      replayCoverage: complete ? "complete" : "legacy-incomplete",
      npcLifecycleCoverage,
      definitionSnapshots,
      replayEvidence,
    };
    if (version === 1 || deriveMissingMemoryNotes) {
      records.memoryNotes = parseQuestMemoryNotes(
        replayedMemoryNotes,
        references,
      );
    }
    if (records.events.length === 0) {
      const initial = createQuestSessionState({
        sessionId: session.id,
        catalog: effectiveDefinition.questCatalog ?? {
          version: 1,
          revision: 1,
          quests: [],
        },
        context: createQuestRuntimeContext({
          sessionId: session.id,
          sequence: 0,
          turnCount: 0,
          game: effectiveDefinition,
          state: session.state,
        }),
      });
      if (canonicalJson(initial) !== canonicalJson(snapshot)) {
        invalidQuestSave("empty ledger has non-initial quest progress.");
      }
    } else if (complete) {
      const first = sortedEvidence[0];
      if (!first || first.version !== 2 || first.firstSequence !== 1) {
        invalidQuestSave("complete replay does not start from the first run.");
      }
      const initial = createQuestSessionState({
        sessionId: session.id,
        catalog: effectiveDefinition.questCatalog ?? {
          version: 1,
          revision: 1,
          quests: [],
        },
        context: createQuestRuntimeContext({
          sessionId: session.id,
          sequence: 0,
          turnCount: 0,
          game: first.definitionSnapshot,
          state: first.actionState,
        }),
      });
      if (canonicalJson(first.beforeSnapshot) !== canonicalJson(initial)) {
        invalidQuestSave(
          "complete replay does not start from the canonical initial quest state.",
        );
      }
      const replayedSnapshot = replayedByLastSequence.get(
        snapshot.lastSequence,
      );
      if (canonicalJson(replayedSnapshot ?? null) !== canonicalJson(snapshot)) {
        invalidQuestSave(
          "complete replay does not reconstruct the final quest snapshot.",
        );
      }
      const replayedState = replayedStateByLastSequence.get(
        snapshot.lastSequence,
      );
      if (
        replayedState === undefined ||
        canonicalJson(replayedState) !== canonicalJson(session.state)
      ) {
        invalidQuestSave(
          "complete replay does not reconstruct the final session state.",
        );
      }
    }
    return quest;
  } catch (error) {
    if (error instanceof ImportError) throw error;
    invalidQuestSave(
      error instanceof Error ? error.message : "quest data is invalid.",
    );
  }
}

function collectBundleProblems(raw: unknown): string[] {
  const problems: string[] = [];
  if (!isObject(raw)) return ["File bukan JSON object."];
  if (hasDangerousKeysDeep(raw)) {
    return ["File mengandung key berbahaya."];
  }
  if (raw.format !== EXPORT_FORMAT)
    problems.push("Field format tidak dikenal.");
  if (
    raw.version !== EXPORT_VERSION &&
    raw.version !== EXPORT_VERSION_WITH_LORE &&
    raw.version !== EXPORT_VERSION_WITH_QUEST &&
    raw.version !== EXPORT_VERSION_WITH_WORLD_EVENTS
  ) {
    problems.push(
      `Versi format tidak didukung (ditemukan ${String(raw.version)}).`,
    );
  }
  const { game, session } = raw;
  const version = raw.version;
  const gameRefs =
    isObject(game) && Array.isArray(game.lorebookRefs) ? game.lorebookRefs : [];
  const sessionDefinition =
    isObject(session) && isObject(session.definitionSnapshot)
      ? session.definitionSnapshot
      : undefined;
  const hasQuestCatalog =
    (isObject(game) && game.questCatalog !== undefined) ||
    sessionDefinition?.questCatalog !== undefined;
  const hasLegacyQuestState =
    ["quests", "questState", "questRecords", "questEvents", "questOutbox"].some(
      (key) => key in raw,
    ) ||
    (isObject(session) &&
      ["questState", "questRecords", "questEvents", "questOutbox"].some(
        (key) => key in session,
      ));
  if (version === EXPORT_VERSION && "loreDependencies" in raw) {
    problems.push("v1 bundles must not contain loreDependencies.");
  }
  if (hasLegacyQuestState) {
    problems.push("Quest state must be stored in the versioned quest section.");
  }
  if (version === EXPORT_VERSION_WITH_QUEST && !("quest" in raw)) {
    problems.push("v3 bundles require a quest section.");
  }
  if (
    version !== EXPORT_VERSION_WITH_QUEST &&
    version !== EXPORT_VERSION_WITH_WORLD_EVENTS &&
    "quest" in raw
  ) {
    problems.push("Only v3 and v4 bundles may contain a quest section.");
  }
  if (hasQuestCatalog && !("quest" in raw)) {
    problems.push("Quest-enabled saves require a quest section.");
  }
  if ((version === EXPORT_VERSION_WITH_WORLD_EVENTS) !== "worldEvents" in raw) {
    problems.push("World events require save format v4.");
  }
  const validateLoreDependencies =
    version === EXPORT_VERSION_WITH_LORE ||
    ((version === EXPORT_VERSION_WITH_QUEST ||
      version === EXPORT_VERSION_WITH_WORLD_EVENTS) &&
      ("loreDependencies" in raw || gameRefs.length > 0));
  if (validateLoreDependencies) {
    if (!Array.isArray(raw.loreDependencies)) {
      problems.push(
        `v${String(version)} bundles require an explicit loreDependencies array.`,
      );
    } else {
      if (raw.loreDependencies.length > MAX_LOREBOOK_REFS) {
        problems.push("loreDependencies exceeds the reference limit.");
      }
      const dependencyKeys = new Set<string>();
      for (const [index, dependency] of raw.loreDependencies.entries()) {
        if (!isObject(dependency)) {
          problems.push(`loreDependencies[${index}] must be an object.`);
          continue;
        }
        if (
          Object.keys(dependency).some(
            (key) => !["packId", "version", "digest"].includes(key),
          )
        ) {
          problems.push(
            `loreDependencies[${index}] contains unsupported fields.`,
          );
        }
        const { packId, version: packVersion, digest } = dependency;
        if (
          typeof packId !== "string" ||
          !SAFE_REFERENCE_ID.test(packId) ||
          typeof packVersion !== "number" ||
          !Number.isSafeInteger(packVersion) ||
          packVersion < 1 ||
          typeof digest !== "string" ||
          !/^[a-f0-9]{64}$/.test(digest)
        ) {
          problems.push(`loreDependencies[${index}] is invalid.`);
          continue;
        }
        const key = `${packId}\\u0000${packVersion}`;
        if (dependencyKeys.has(key)) {
          problems.push(
            `loreDependencies duplicates ${packId}@${packVersion}.`,
          );
        }
        dependencyKeys.add(key);
      }
      const refs = new Set(
        gameRefs.flatMap((ref) =>
          isObject(ref) &&
          typeof ref.packId === "string" &&
          typeof ref.version === "number"
            ? [`${ref.packId}\\u0000${ref.version}`]
            : [],
        ),
      );
      if (
        refs.size !== dependencyKeys.size ||
        [...refs].some((key) => !dependencyKeys.has(key))
      ) {
        problems.push(
          `v${String(version)} loreDependencies must exactly match game.lorebookRefs.`,
        );
      }
      if (
        refs.size === 0 &&
        (version === EXPORT_VERSION_WITH_LORE || "loreDependencies" in raw)
      ) {
        problems.push(
          version === EXPORT_VERSION_WITH_LORE
            ? "No-lore bundles must use save format v1."
            : "No-lore quest bundles must omit loreDependencies.",
        );
      }
    }
  }
  if (
    version === EXPORT_VERSION &&
    (gameRefs.length > 0 ||
      (isObject(session) &&
        ((Array.isArray(session.lorebookRefs) &&
          session.lorebookRefs.length > 0) ||
          (isObject(session.definitionSnapshot) &&
            Array.isArray(session.definitionSnapshot.lorebookRefs) &&
            session.definitionSnapshot.lorebookRefs.length > 0))))
  ) {
    problems.push("v1 bundles cannot contain lore-bound session dependencies.");
  }
  const sessionProblems = collectSessionDataProblems(raw);
  problems.push(...sessionProblems);
  if (
    isObject(session) &&
    isString(session.id) &&
    "narrativeDirector" in raw &&
    raw.narrativeDirector !== undefined
  ) {
    try {
      parseNarrativeDirectorExport(raw.narrativeDirector, session.id);
    } catch (error) {
      if (error instanceof ImportError) {
        problems.push(...error.problems);
      } else {
        problems.push("Bagian narrativeDirector save tidak valid.");
      }
    }
  }
  if (
    isObject(session) &&
    isString(session.id) &&
    "episodicMemory" in raw &&
    raw.episodicMemory !== undefined
  ) {
    try {
      parseEpisodicMemoryExport(raw.episodicMemory, session.id);
    } catch (error) {
      if (error instanceof ImportError) {
        problems.push(...error.problems);
      } else {
        problems.push("Bagian episodicMemory save tidak valid.");
      }
    }
  }
  return problems;
}

function collectSessionDataProblems(raw: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const { game, session, messages } = raw;
  if (!isObject(game)) problems.push("Bagian game hilang atau bukan object.");
  if (!isObject(session)) {
    problems.push("Bagian session hilang atau bukan object.");
    return problems;
  }
  for (const [label, value] of [
    ["game", game],
    ["session.definitionSnapshot", session.definitionSnapshot],
  ] as const) {
    if (!isObject(value) || !isObject(value.scenario)) continue;
    if (value.scenario.seed === undefined) continue;
    try {
      parseStorySeed(value.scenario.seed);
    } catch (error) {
      problems.push(
        `${label}.scenario.seed: ${error instanceof Error ? error.message : "tidak valid."}`,
      );
    }
  }
  if (!Array.isArray(messages))
    problems.push("Bagian messages hilang atau bukan array.");
  if (!isString(session.id) || !isString(session.gameId)) {
    problems.push("Session harus memiliki id dan gameId string.");
  }
  if (!isObject(session.definitionSnapshot)) {
    problems.push("Session harus memiliki definitionSnapshot object.");
  }
  if (!isObject(session.state))
    problems.push("Session harus memiliki state object.");
  if (
    !isObject(session.ai) ||
    (session.ai.provider !== "gemini" &&
      session.ai.provider !== "openrouter" &&
      session.ai.provider !== "custom")
  ) {
    problems.push(
      "Session harus memiliki ai.provider gemini, openrouter, atau custom.",
    );
  }
  if (isObject(session.ai)) {
    try {
      normalizeNarratorSystemPrompt(session.ai.systemPrompt);
    } catch (error) {
      problems.push(
        error instanceof Error
          ? error.message
          : "System prompt narrator tidak valid.",
      );
    }
  }
  if (typeof session.nextSequence !== "number") {
    problems.push("Session harus memiliki nextSequence angka.");
  }
  if (Array.isArray(messages)) {
    messages.forEach((message, index) => {
      if (!isObject(message)) {
        problems.push(`messages[${index}] bukan object.`);
        return;
      }
      if (
        !isString(message.id) ||
        !isString(message.sessionId) ||
        !isString(message.turnId)
      ) {
        problems.push(`messages[${index}] butuh id, sessionId, turnId string.`);
      }
      if (typeof message.sequence !== "number") {
        problems.push(`messages[${index}] butuh sequence angka.`);
      }
      if (
        typeof message.role !== "string" ||
        !(message.role in MESSAGE_ROLES)
      ) {
        problems.push(`messages[${index}] role tidak dikenal.`);
      }
      if (typeof message.content !== "string") {
        problems.push(`messages[${index}] butuh content string.`);
      }
      if (typeof message.createdAt !== "string") {
        problems.push(`messages[${index}] butuh createdAt string.`);
      }
    });
  }
  return problems;
}
// §32: entitas lama tidak boleh dihapus atau diubah batas numeriknya selama
// game masih punya sesi; teks dan entitas baru bebas diubah.
export function validateDefinitionUpdate(
  oldGame: GameDefinition,
  newGame: GameDefinition,
): string[] {
  const errors: string[] = [];
  const blockedChange = (section: string, id: string, field: string): void => {
    errors.push(
      `${section} "${id}": ${field} tidak boleh diubah karena masih ada sesi berjalan.`,
    );
  };

  const checkList = <T extends { id: string }>(
    section: string,
    oldList: readonly T[],
    newList: readonly T[],
    checkBounds: (oldEntity: T, newEntity: T) => void,
  ): void => {
    for (const oldEntity of oldList) {
      const newEntity = newList.find((entry) => entry.id === oldEntity.id);
      if (!newEntity) {
        errors.push(
          `${section} "${oldEntity.id}" tidak boleh dihapus karena masih ada sesi berjalan.`,
        );
        continue;
      }
      checkBounds(oldEntity, newEntity);
    }
  };

  checkList("Atribut", oldGame.attributes, newGame.attributes, (old, next) => {
    if (old.min !== next.min) blockedChange("Atribut", old.id, "min");
    if (old.max !== next.max) blockedChange("Atribut", old.id, "max");
    if (old.defaultValue !== next.defaultValue) {
      blockedChange("Atribut", old.id, "defaultValue");
    }
  });
  checkList(
    "Sumber daya",
    oldGame.resources,
    newGame.resources,
    (old, next) => {
      if (old.min !== next.min) blockedChange("Sumber daya", old.id, "min");
      if (old.max !== next.max) blockedChange("Sumber daya", old.id, "max");
      if (old.initialValue !== next.initialValue) {
        blockedChange("Sumber daya", old.id, "initialValue");
      }
    },
  );
  checkList(
    "Relasi",
    oldGame.relationships,
    newGame.relationships,
    (old, next) => {
      if (old.min !== next.min) blockedChange("Relasi", old.id, "min");
      if (old.max !== next.max) blockedChange("Relasi", old.id, "max");
      if (old.defaultValue !== next.defaultValue) {
        blockedChange("Relasi", old.id, "defaultValue");
      }
    },
  );
  checkList("Item", oldGame.items, newGame.items, (old, next) => {
    if (old.maxStack !== next.maxStack) {
      blockedChange("Item", old.id, "maxStack");
    }
  });
  checkList("NPC", oldGame.npcs, newGame.npcs, () => {});
  if (
    JSON.stringify(oldGame.questCatalog ?? null) !==
    JSON.stringify(newGame.questCatalog ?? null)
  ) {
    errors.push(
      "Quest catalog tidak boleh diubah karena masih ada sesi berjalan.",
    );
  }

  return errors;
}

function parseNarrativeDirectorExport(
  raw: unknown,
  sessionId: string,
): NarrativeDirectorExport {
  if (!isObject(raw) || raw.version !== NARRATIVE_DIRECTOR_VERSION) {
    throw new ImportError(["Bagian narrativeDirector save tidak valid."]);
  }
  try {
    return {
      version: NARRATIVE_DIRECTOR_VERSION,
      state: parseNarrativeDirectorState(raw.state, sessionId),
    };
  } catch (error) {
    throw new ImportError([
      `narrativeDirector tidak valid: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
}

function parseEpisodicMemoryExport(
  raw: unknown,
  sessionId: string,
): EpisodicMemoryExport {
  if (
    !isObject(raw) ||
    raw.version !== OPTMEM_SCHEMA_VERSION ||
    !Array.isArray(raw.notes) ||
    !Array.isArray(raw.supersessions)
  ) {
    throw new ImportError(["Bagian episodicMemory save tidak valid."]);
  }
  const seenNoteIds = new Set<string>();
  const seenScopeSeq = new Set<string>();
  const notes: EpisodicMemoryNote[] = raw.notes.map((entry, idx) => {
    if (!isObject(entry)) {
      throw new ImportError([`episodicMemory.notes[${idx}] harus object.`]);
    }
    if (
      !isString(entry.id) ||
      entry.sessionId !== sessionId ||
      (entry.visibility !== "public" && entry.visibility !== "private") ||
      !Array.isArray(entry.knownBy) ||
      typeof entry.noteSeq !== "number" ||
      !Number.isSafeInteger(entry.noteSeq) ||
      entry.noteSeq < 1 ||
      !isString(entry.sourceKind) ||
      typeof entry.sourceFromSeq !== "number" ||
      !Number.isSafeInteger(entry.sourceFromSeq) ||
      entry.sourceFromSeq < 0 ||
      typeof entry.sourceToSeq !== "number" ||
      !Number.isSafeInteger(entry.sourceToSeq) ||
      entry.sourceToSeq < entry.sourceFromSeq ||
      !Array.isArray(entry.sourceMessageIds) ||
      typeof entry.salience !== "number" ||
      !isString(entry.category) ||
      !Array.isArray(entry.entityIds) ||
      !isString(entry.content) ||
      !isString(entry.contentDigest) ||
      entry.schemaVersion !== OPTMEM_SCHEMA_VERSION ||
      !isString(entry.createdAt)
    ) {
      throw new ImportError([`episodicMemory.notes[${idx}] tidak valid.`]);
    }
    const scope = buildMemoryScopeKey(
      entry.visibility,
      entry.knownBy.filter((v): v is string => typeof v === "string"),
    );
    if (entry.scopeKey !== scope.scopeKey) {
      throw new ImportError([
        `episodicMemory.notes[${idx}] memiliki scopeKey yang tidak cocok.`,
      ]);
    }
    const expectedDigest = computeMemoryDigest({
      scopeKey: scope.scopeKey,
      category: entry.category,
      content: entry.content,
    });
    if (entry.contentDigest !== expectedDigest) {
      throw new ImportError([
        `episodicMemory.notes[${idx}] memiliki contentDigest yang tidak cocok.`,
      ]);
    }
    if (seenNoteIds.has(entry.id)) {
      throw new ImportError([
        `episodicMemory.notes[${idx}] memiliki id duplikat.`,
      ]);
    }
    seenNoteIds.add(entry.id);
    const scopeSeqKey = `${scope.scopeKey}\u0000${entry.noteSeq}`;
    if (seenScopeSeq.has(scopeSeqKey)) {
      throw new ImportError([
        `episodicMemory.notes[${idx}] memiliki noteSeq duplikat dalam scope.`,
      ]);
    }
    seenScopeSeq.add(scopeSeqKey);
    return {
      id: entry.id,
      sessionId,
      scopeKey: scope.scopeKey,
      visibility: scope.visibility,
      knownBy: scope.knownBy,
      noteSeq: entry.noteSeq,
      sourceKind: entry.sourceKind as EpisodicMemoryNote["sourceKind"],
      ...(isString(entry.sourceEventId)
        ? { sourceEventId: entry.sourceEventId }
        : {}),
      sourceFromSeq: entry.sourceFromSeq,
      sourceToSeq: entry.sourceToSeq,
      sourceMessageIds: entry.sourceMessageIds.filter(
        (v): v is string => typeof v === "string",
      ),
      salience: entry.salience,
      category: entry.category as EpisodicMemoryNote["category"],
      entityIds: entry.entityIds.filter(
        (v): v is string => typeof v === "string",
      ),
      content: entry.content,
      contentDigest: entry.contentDigest,
      schemaVersion: OPTMEM_SCHEMA_VERSION,
      createdAt: entry.createdAt,
    };
  });
  const supersessions: MemoryNoteSupersession[] = raw.supersessions.map(
    (entry, idx) => {
      if (
        !isObject(entry) ||
        entry.sessionId !== sessionId ||
        !isString(entry.noteId) ||
        !isString(entry.supersededByNoteId) ||
        !isString(entry.reason) ||
        !isString(entry.createdAt)
      ) {
        throw new ImportError([
          `episodicMemory.supersessions[${idx}] tidak valid.`,
        ]);
      }
      return {
        sessionId,
        noteId: entry.noteId,
        supersededByNoteId: entry.supersededByNoteId,
        reason: entry.reason,
        createdAt: entry.createdAt,
      };
    },
  );
  return {
    version: OPTMEM_SCHEMA_VERSION,
    notes,
    supersessions,
  };
}

export function createExportBundle(
  session: GameSession,
  messages: Message[],
  exportedAt: string,
  loreDependencies?: LoreDependency[],
  questData?: unknown,
  options: {
    deriveMissingQuestMemoryNotes?: boolean;
    worldEvents?: PortableWorldEvents;
    narrativeDirector?: NarrativeDirectorExport;
    episodicMemory?: EpisodicMemoryExport;
  } = {},
): ExportBundle {
  const game = pickGameDefinition(session.definitionSnapshot);
  const refs = game.lorebookRefs ?? [];
  const portableQuestData = questData;
  if (game.questCatalog !== undefined && portableQuestData === undefined) {
    throw new ImportError(["Quest data is required to export this session."]);
  }
  const base: Pick<
    ExportBundle,
    | "format"
    | "exportedAt"
    | "game"
    | "session"
    | "messages"
    | "narrativeDirector"
    | "episodicMemory"
  > = {
    format: EXPORT_FORMAT,
    exportedAt,
    game,
    session: {
      id: session.id,
      gameId: session.gameId,
      definitionSnapshot: pickGameDefinition(session.definitionSnapshot),
      state: pickSessionState(session.state),
      ai: {
        provider: session.ai.provider,
        model: session.ai.model,
        systemPrompt: normalizeNarratorSystemPrompt(session.ai.systemPrompt),
      },
      nextSequence: session.nextSequence,
      updatedAt: session.updatedAt,
      ...(session.name === undefined ? {} : { name: session.name }),
      ...(session.pinned === undefined ? {} : { pinned: session.pinned }),
      ...(session.worldMap === undefined
        ? {}
        : { worldMap: structuredClone(session.worldMap) }),
      ...(session.lorebookRefs === undefined
        ? {}
        : { lorebookRefs: structuredClone(session.lorebookRefs) }),
    },
    messages: messages.map((message) => {
      const next: Message = {
        id: message.id,
        sessionId: message.sessionId,
        turnId: message.turnId,
        sequence: message.sequence,
        role: message.role,
        content: message.content,
        createdAt: message.createdAt,
      };
      if (message.speakerId !== undefined) next.speakerId = message.speakerId;
      if (message.visibility !== undefined)
        next.visibility = message.visibility;
      if (message.knownBy !== undefined) next.knownBy = [...message.knownBy];
      if (message.check !== undefined) next.check = pickCheck(message.check);
      return next;
    }),
    ...(options.narrativeDirector === undefined
      ? {}
      : {
          narrativeDirector: parseNarrativeDirectorExport(
            options.narrativeDirector,
            session.id,
          ),
        }),
    ...(options.episodicMemory === undefined
      ? {}
      : {
          episodicMemory: parseEpisodicMemoryExport(
            options.episodicMemory,
            session.id,
          ),
        }),
  };
  const dependencies = structuredClone(loreDependencies ?? []);
  if (options.worldEvents !== undefined) {
    const normalized = normalizeValidatedSessionData(base);
    const quest =
      portableQuestData === undefined
        ? undefined
        : parsePortableQuestSave(
            portableQuestData,
            normalized.game,
            normalized.session,
            normalized.messages,
            options.deriveMissingQuestMemoryNotes ?? false,
            options.worldEvents,
          );
    const worldEvents = parsePortableWorldEvents(
      options.worldEvents,
      normalized.session.id,
      normalized.messages,
      quest?.records.events ?? [],
      normalized.session.definitionSnapshot.items.map((item) => item.id),
    );
    const bundle: ExportBundle = {
      ...base,
      ...normalized,
      version: EXPORT_VERSION_WITH_WORLD_EVENTS,
      worldEvents,
      ...(quest === undefined ? {} : { quest }),
      ...(refs.length === 0 ? {} : { loreDependencies: dependencies }),
    };
    const problems = collectBundleProblems(bundle);
    if (problems.length > 0) throw new ImportError(problems);
    return bundle;
  }
  if (portableQuestData !== undefined) {
    const normalized = normalizeValidatedSessionData(base);
    const quest = parsePortableQuestSave(
      portableQuestData,
      normalized.game,
      normalized.session,
      normalized.messages,
      options.deriveMissingQuestMemoryNotes ?? false,
    );
    const bundle: ExportBundle = {
      ...base,
      ...normalized,
      version: EXPORT_VERSION_WITH_QUEST,
      quest,
      ...(refs.length === 0 ? {} : { loreDependencies: dependencies }),
    };
    const problems = collectBundleProblems(bundle);
    if (problems.length > 0) throw new ImportError(problems);
    return bundle;
  }
  if (refs.length > 0) {
    const bundle: ExportBundle = {
      ...base,
      version: EXPORT_VERSION_WITH_LORE,
      loreDependencies: dependencies,
    };
    const problems = collectBundleProblems(bundle);
    if (problems.length > 0) throw new ImportError(problems);
    return bundle;
  }
  if (loreDependencies?.length) {
    throw new ImportError(["No-lore exports must use save format v1."]);
  }
  return { ...base, version: EXPORT_VERSION };
}

export function validateExportBundle(raw: unknown): {
  game: GameDefinition;
  session: GameSession;
  messages: Message[];
  loreDependencies?: LoreDependency[];
  quest?: PortableQuestSave;
  worldEvents?: PortableWorldEvents;
  narrativeDirector?: NarrativeDirectorExport;
  episodicMemory?: EpisodicMemoryExport;
} {
  const problems = collectBundleProblems(raw);
  if (problems.length > 0) throw new ImportError(problems);
  const bundle = raw as ExportBundle;
  const normalized = normalizeValidatedSessionData(bundle);
  const narrativeDirector =
    bundle.narrativeDirector === undefined
      ? undefined
      : parseNarrativeDirectorExport(
          bundle.narrativeDirector,
          normalized.session.id,
        );
  const episodicMemory =
    bundle.episodicMemory === undefined
      ? undefined
      : parseEpisodicMemoryExport(bundle.episodicMemory, normalized.session.id);
  const quest =
    (bundle.version === EXPORT_VERSION_WITH_QUEST ||
      bundle.version === EXPORT_VERSION_WITH_WORLD_EVENTS) &&
    bundle.quest !== undefined
      ? parsePortableQuestSave(
          bundle.quest,
          normalized.game,
          normalized.session,
          normalized.messages,
          false,
          bundle.version === EXPORT_VERSION_WITH_WORLD_EVENTS
            ? bundle.worldEvents
            : undefined,
        )
      : undefined;
  const worldEvents =
    bundle.version === EXPORT_VERSION_WITH_WORLD_EVENTS
      ? parsePortableWorldEvents(
          bundle.worldEvents,
          normalized.session.id,
          normalized.messages,
          quest?.records.events ?? [],
          normalized.session.definitionSnapshot.items.map((item) => item.id),
        )
      : undefined;
  if (narrativeDirector) {
    const refErrors = validateNarrativeDirectorReferences(
      narrativeDirector.state,
      normalized.session.definitionSnapshot,
      normalized.session.state,
      quest?.snapshot.definitions ?? [],
      normalized.session.worldMap,
    );
    if (refErrors.length > 0) {
      throw new ImportError(refErrors);
    }
  }
  return {
    ...normalized,
    ...(quest === undefined ? {} : { quest }),
    ...(worldEvents === undefined ? {} : { worldEvents }),
    ...(narrativeDirector === undefined ? {} : { narrativeDirector }),
    ...(episodicMemory === undefined ? {} : { episodicMemory }),
    ...(bundle.loreDependencies === undefined
      ? {}
      : { loreDependencies: structuredClone(bundle.loreDependencies) }),
  };
}

type SessionValidationData = Pick<
  ExportBundle,
  "game" | "session" | "messages"
>;

function normalizeValidatedSessionData(
  data: SessionValidationData,
): SessionValidationData {
  const game = pickGameDefinition(data.game);
  const definitionErrors = validateDefinition(game);
  if (definitionErrors.length > 0) throw new ImportError(definitionErrors);

  const sessionProblems = collectSessionProblems(
    game,
    data.session,
    data.messages,
  );
  if (sessionProblems.length > 0) throw new ImportError(sessionProblems);

  const messages = data.messages.map((message) => {
    const next: Message = {
      id: message.id,
      sessionId: message.sessionId,
      turnId: message.turnId,
      sequence: message.sequence,
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
    };
    if (typeof message.speakerId === "string") {
      next.speakerId = message.speakerId;
    }
    if (message.visibility !== undefined) next.visibility = message.visibility;
    if (message.knownBy !== undefined) next.knownBy = [...message.knownBy];
    const check = pickCheck(message.check);
    if (check) next.check = check;
    return next;
  });

  return {
    game,
    session: {
      id: data.session.id,
      gameId: data.session.gameId,
      definitionSnapshot: pickGameDefinition(data.session.definitionSnapshot),
      state: pickSessionState(data.session.state),
      ai: {
        provider: data.session.ai.provider,
        model: data.session.ai.model,
        systemPrompt: normalizeNarratorSystemPrompt(
          data.session.ai.systemPrompt,
        ),
      },
      nextSequence: data.session.nextSequence,
      updatedAt: data.session.updatedAt,
      ...(data.session.name === undefined ? {} : { name: data.session.name }),
      ...(data.session.pinned === undefined
        ? {}
        : { pinned: data.session.pinned }),
      ...(data.session.worldMap === undefined
        ? {}
        : { worldMap: structuredClone(data.session.worldMap) }),
      ...(data.session.lorebookRefs === undefined
        ? {}
        : { lorebookRefs: structuredClone(data.session.lorebookRefs) }),
    },
    messages,
  };
}

export function validateSessionSnapshot(raw: unknown): SessionValidationData {
  if (!isObject(raw)) throw new ImportError(["File bukan JSON object."]);
  if (hasDangerousKeysDeep(raw)) {
    throw new ImportError(["File mengandung key berbahaya."]);
  }
  const problems = collectSessionDataProblems(raw);
  if (problems.length > 0) throw new ImportError(problems);
  return normalizeValidatedSessionData(raw as SessionValidationData);
}

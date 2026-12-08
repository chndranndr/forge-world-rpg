import type { ProviderId } from "./types.js";

export const STORY_SEED_VERSION = 1;

export type StorySeedMode = "emergent" | "guided" | "directed";

export const STORY_SEED_MODES: readonly StorySeedMode[] = [
  "emergent",
  "guided",
  "directed",
];

export const MAX_SEED_PREMISE_CHARS = 1_200;
export const MAX_SEED_GUIDANCE_CHARS = 600;
export const MAX_SEED_GOALS = 5;
export const MAX_SEED_MILESTONES = 5;
export const MAX_SEED_CHARACTERS = 4;
export const MAX_SEED_GOAL_CHARS = 240;
export const MAX_SEED_TITLE_CHARS = 200;
export const MAX_SEED_DESCRIPTION_CHARS = 1_200;
export const MAX_SEED_SETTING_CHARS = 3_000;
export const MAX_SEED_OPENING_CHARS = 1_500;
export const MAX_SEED_NAME_CHARS = 120;
export const MAX_SEED_MODEL_CHARS = 200;
export const MAX_SEED_ROLE_CHARS = 200;
export const MAX_SEED_CHARACTER_TEXT_CHARS = 800;
export const MAX_SEED_WORLD_RULES_CHARS = 1_200;
export const MAX_SEED_TENSIONS = 4;
export const MAX_SEED_TENSION_CHARS = 240;

// Persisted on GameDefinition.scenario so every session's immutable definition
// snapshot keeps the premise, guidance and mode of the world it started from.
export interface StorySeed {
  version: typeof STORY_SEED_VERSION;
  mode: StorySeedMode;
  premise: string;
  guidance?: string;
  goals: string[];
  milestones: string[];
  // Optional so seeds stored before tensions existed keep parsing unchanged.
  tensions?: string[];
}

export const MAX_SEED_ATTRIBUTES = 4;
export const MAX_SEED_RESOURCES = 3;
export const MAX_SEED_ITEMS = 4;
export const MAX_SEED_STAT_VALUE = 1_000;
export const MAX_SEED_ITEM_QUANTITY = 99;

// Proposed stats and starting items. They become ordinary attribute,
// resource, item and starting-inventory definitions with generated ids.
export interface StorySeedAttribute {
  name: string;
  description?: string;
  min: number;
  max: number;
  value: number;
}

export interface StorySeedResource {
  name: string;
  description?: string;
  max?: number;
  initialValue: number;
}

export interface StorySeedItem {
  name: string;
  description?: string;
  quantity: number;
  consumable: boolean;
}

export interface StorySeedCharacter {
  name: string;
  role?: string;
  description?: string;
  personality: string[];
  goal?: string;
}

export interface WorldSeedCandidate {
  title: string;
  description?: string;
  genre?: string;
  tone?: string;
  setting: string;
  // Hard constraints of the world (what is possible, what it costs, what is
  // enforced). Mapped onto Scenario.worldRules, which the narrator already
  // receives as part of the scenario context.
  worldRules: string;
  openingHook: string;
  player: { name: string; role?: string; goal?: string };
  characters: StorySeedCharacter[];
  goals: string[];
  milestones: string[];
  // Live pressures that can escalate, never a scripted quest line.
  tensions: string[];
  attributes: StorySeedAttribute[];
  resources: StorySeedResource[];
  items: StorySeedItem[];
}

export type WorldSeedRequest = {
  premise: string;
  guidance?: string;
  mode: StorySeedMode;
} & (
  | { profileId: string; provider?: never; model?: never }
  | { profileId?: never; provider: ProviderId; model: string }
);

export interface WorldSeedResponse {
  candidate: WorldSeedCandidate;
  seed: StorySeed;
}

export class WorldSeedShapeError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!isObject(value)) {
    throw new WorldSeedShapeError(`${label} harus object.`);
  }
  return value;
}

function onlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new WorldSeedShapeError(`${label} memuat field tidak dikenal.`);
    }
  }
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new WorldSeedShapeError(`${label} wajib diisi.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new WorldSeedShapeError(`${label} melebihi ${max} karakter.`);
  }
  return trimmed;
}

function optionalText(
  value: unknown,
  label: string,
  max: number,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new WorldSeedShapeError(`${label} harus string.`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > max) {
    throw new WorldSeedShapeError(`${label} melebihi ${max} karakter.`);
  }
  return trimmed;
}

function textList(
  value: unknown,
  label: string,
  maxItems: number,
  maxChars = MAX_SEED_GOAL_CHARS,
): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new WorldSeedShapeError(`${label} harus array.`);
  }
  if (value.length > maxItems) {
    throw new WorldSeedShapeError(`${label} maksimal ${maxItems} entri.`);
  }
  return value.map((entry, index) =>
    text(entry, `${label}[${index}]`, maxChars),
  );
}

function integer(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new WorldSeedShapeError(
      `${label} harus bilangan bulat ${min} sampai ${max}.`,
    );
  }
  return value;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

// Names become editor labels, so two entries of one kind may not share a name.
function boundedList<T extends { name: string }>(
  value: unknown,
  label: string,
  maxItems: number,
  parseEntry: (entry: Record<string, unknown>, label: string) => T,
): T[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new WorldSeedShapeError(`${label} harus array.`);
  }
  if (value.length > maxItems) {
    throw new WorldSeedShapeError(`${label} maksimal ${maxItems} entri.`);
  }
  const names = new Set<string>();
  return value.map((raw, index) => {
    const entryLabel = `${label}[${index}]`;
    const entry = parseEntry(record(raw, entryLabel), entryLabel);
    const key = entry.name.toLocaleLowerCase();
    if (names.has(key)) {
      throw new WorldSeedShapeError(`${entryLabel} memakai nama ganda.`);
    }
    names.add(key);
    return entry;
  });
}

function parseSeedAttribute(
  value: Record<string, unknown>,
  label: string,
): StorySeedAttribute {
  onlyKeys(value, ["name", "description", "min", "max", "value"], label);
  const description = optionalText(
    value.description,
    `${label}.description`,
    MAX_SEED_CHARACTER_TEXT_CHARS,
  );
  const min = integer(
    value.min,
    `${label}.min`,
    -MAX_SEED_STAT_VALUE,
    MAX_SEED_STAT_VALUE,
  );
  const max = integer(
    value.max,
    `${label}.max`,
    -MAX_SEED_STAT_VALUE,
    MAX_SEED_STAT_VALUE,
  );
  if (min >= max) {
    throw new WorldSeedShapeError(`${label}.min harus lebih kecil dari max.`);
  }
  return {
    name: text(value.name, `${label}.name`, MAX_SEED_NAME_CHARS),
    ...(description === undefined ? {} : { description }),
    min,
    max,
    value: clamp(
      integer(
        value.value,
        `${label}.value`,
        -MAX_SEED_STAT_VALUE,
        MAX_SEED_STAT_VALUE,
      ),
      min,
      max,
    ),
  };
}

function parseSeedResource(
  value: Record<string, unknown>,
  label: string,
): StorySeedResource {
  onlyKeys(value, ["name", "description", "max", "initialValue"], label);
  const description = optionalText(
    value.description,
    `${label}.description`,
    MAX_SEED_CHARACTER_TEXT_CHARS,
  );
  const max =
    value.max === undefined || value.max === null
      ? undefined
      : integer(value.max, `${label}.max`, 1, MAX_SEED_STAT_VALUE);
  const initialValue = integer(
    value.initialValue,
    `${label}.initialValue`,
    0,
    MAX_SEED_STAT_VALUE,
  );
  return {
    name: text(value.name, `${label}.name`, MAX_SEED_NAME_CHARS),
    ...(description === undefined ? {} : { description }),
    ...(max === undefined ? {} : { max }),
    initialValue:
      max === undefined ? initialValue : Math.min(initialValue, max),
  };
}

function parseSeedItem(
  value: Record<string, unknown>,
  label: string,
): StorySeedItem {
  onlyKeys(value, ["name", "description", "quantity", "consumable"], label);
  const description = optionalText(
    value.description,
    `${label}.description`,
    MAX_SEED_CHARACTER_TEXT_CHARS,
  );
  if (typeof value.consumable !== "boolean") {
    throw new WorldSeedShapeError(`${label}.consumable harus boolean.`);
  }
  return {
    name: text(value.name, `${label}.name`, MAX_SEED_NAME_CHARS),
    ...(description === undefined ? {} : { description }),
    quantity: integer(
      value.quantity,
      `${label}.quantity`,
      1,
      MAX_SEED_ITEM_QUANTITY,
    ),
    consumable: value.consumable,
  };
}

export function isStorySeedMode(value: unknown): value is StorySeedMode {
  return (
    typeof value === "string" &&
    (STORY_SEED_MODES as readonly string[]).includes(value)
  );
}

export function parseStorySeed(raw: unknown): StorySeed {
  const value = record(raw, "scenario.seed");
  onlyKeys(
    value,
    [
      "version",
      "mode",
      "premise",
      "guidance",
      "goals",
      "milestones",
      "tensions",
    ],
    "scenario.seed",
  );
  if (value.version !== STORY_SEED_VERSION) {
    throw new WorldSeedShapeError("Versi scenario.seed tidak didukung.");
  }
  if (!isStorySeedMode(value.mode)) {
    throw new WorldSeedShapeError("scenario.seed.mode tidak dikenal.");
  }
  const guidance = optionalText(
    value.guidance,
    "scenario.seed.guidance",
    MAX_SEED_GUIDANCE_CHARS,
  );
  const tensions = textList(
    value.tensions,
    "scenario.seed.tensions",
    MAX_SEED_TENSIONS,
    MAX_SEED_TENSION_CHARS,
  );
  const goals = textList(value.goals, "scenario.seed.goals", MAX_SEED_GOALS);
  const milestones = textList(
    value.milestones,
    "scenario.seed.milestones",
    MAX_SEED_MILESTONES,
  );
  return {
    version: STORY_SEED_VERSION,
    mode: value.mode,
    premise: text(
      value.premise,
      "scenario.seed.premise",
      MAX_SEED_PREMISE_CHARS,
    ),
    ...(guidance === undefined ? {} : { guidance }),
    goals: value.mode === "emergent" ? [] : goals,
    milestones: value.mode === "emergent" ? [] : milestones,
    ...(tensions.length === 0 ? {} : { tensions }),
  };
}

function parseCharacter(raw: unknown, index: number): StorySeedCharacter {
  const label = `candidate.characters[${index}]`;
  const value = record(raw, label);
  onlyKeys(
    value,
    ["name", "role", "description", "personality", "goal"],
    label,
  );
  const role = optionalText(value.role, `${label}.role`, MAX_SEED_ROLE_CHARS);
  const description = optionalText(
    value.description,
    `${label}.description`,
    MAX_SEED_CHARACTER_TEXT_CHARS,
  );
  const goal = optionalText(value.goal, `${label}.goal`, MAX_SEED_GOAL_CHARS);
  return {
    name: text(value.name, `${label}.name`, MAX_SEED_NAME_CHARS),
    ...(role === undefined ? {} : { role }),
    ...(description === undefined ? {} : { description }),
    personality: textList(
      value.personality,
      `${label}.personality`,
      5,
      MAX_SEED_NAME_CHARS,
    ),
    ...(goal === undefined ? {} : { goal }),
  };
}

export function parseWorldSeedCandidate(raw: unknown): WorldSeedCandidate {
  const value = record(raw, "Kandidat draft");
  onlyKeys(
    value,
    [
      "title",
      "description",
      "genre",
      "tone",
      "setting",
      "worldRules",
      "openingHook",
      "player",
      "characters",
      "goals",
      "milestones",
      "tensions",
      "attributes",
      "resources",
      "items",
    ],
    "Kandidat draft",
  );
  const player = record(value.player, "candidate.player");
  onlyKeys(player, ["name", "role", "goal"], "candidate.player");
  if (!Array.isArray(value.characters)) {
    throw new WorldSeedShapeError("candidate.characters harus array.");
  }
  if (value.characters.length > MAX_SEED_CHARACTERS) {
    throw new WorldSeedShapeError(
      `candidate.characters maksimal ${MAX_SEED_CHARACTERS} tokoh.`,
    );
  }
  if (value.characters.length === 0) {
    throw new WorldSeedShapeError(
      "candidate.characters butuh minimal satu tokoh.",
    );
  }
  const description = optionalText(
    value.description,
    "candidate.description",
    MAX_SEED_DESCRIPTION_CHARS,
  );
  const genre = optionalText(value.genre, "candidate.genre", 80);
  const tone = optionalText(value.tone, "candidate.tone", 80);
  const playerRole = optionalText(
    player.role,
    "candidate.player.role",
    MAX_SEED_ROLE_CHARS,
  );
  const playerGoal = optionalText(
    player.goal,
    "candidate.player.goal",
    MAX_SEED_GOAL_CHARS,
  );
  const worldRules = text(
    value.worldRules,
    "candidate.worldRules",
    MAX_SEED_WORLD_RULES_CHARS,
  );
  const tensions = textList(
    value.tensions,
    "candidate.tensions",
    MAX_SEED_TENSIONS,
    MAX_SEED_TENSION_CHARS,
  );
  if (tensions.length === 0) {
    throw new WorldSeedShapeError(
      "candidate.tensions butuh minimal satu ketegangan.",
    );
  }
  return {
    title: text(value.title, "candidate.title", MAX_SEED_TITLE_CHARS),
    ...(description === undefined ? {} : { description }),
    ...(genre === undefined ? {} : { genre }),
    ...(tone === undefined ? {} : { tone }),
    setting: text(value.setting, "candidate.setting", MAX_SEED_SETTING_CHARS),
    worldRules,
    openingHook: text(
      value.openingHook,
      "candidate.openingHook",
      MAX_SEED_OPENING_CHARS,
    ),
    player: {
      name: text(player.name, "candidate.player.name", MAX_SEED_NAME_CHARS),
      ...(playerRole === undefined ? {} : { role: playerRole }),
      ...(playerGoal === undefined ? {} : { goal: playerGoal }),
    },
    characters: value.characters.map(parseCharacter),
    goals: textList(value.goals, "candidate.goals", MAX_SEED_GOALS),
    milestones: textList(
      value.milestones,
      "candidate.milestones",
      MAX_SEED_MILESTONES,
    ),
    tensions,
    attributes: boundedList(
      value.attributes,
      "candidate.attributes",
      MAX_SEED_ATTRIBUTES,
      parseSeedAttribute,
    ),
    resources: boundedList(
      value.resources,
      "candidate.resources",
      MAX_SEED_RESOURCES,
      parseSeedResource,
    ),
    items: boundedList(
      value.items,
      "candidate.items",
      MAX_SEED_ITEMS,
      parseSeedItem,
    ),
  };
}

export function parseWorldSeedRequest(raw: unknown): WorldSeedRequest {
  const value = record(raw, "Request");
  onlyKeys(
    value,
    ["premise", "guidance", "mode", "profileId", "provider", "model"],
    "Request",
  );
  if (!isStorySeedMode(value.mode)) {
    throw new WorldSeedShapeError(
      "Field mode harus emergent, guided, atau directed.",
    );
  }
  const premise = text(value.premise, "Premise", MAX_SEED_PREMISE_CHARS);
  const guidance = optionalText(
    value.guidance,
    "Guidance",
    MAX_SEED_GUIDANCE_CHARS,
  );
  const base = {
    premise,
    mode: value.mode,
    ...(guidance === undefined ? {} : { guidance }),
  };
  const hasProfile = value.profileId !== undefined;
  const hasProvider = value.provider !== undefined || value.model !== undefined;
  if (hasProfile === hasProvider) {
    throw new WorldSeedShapeError(
      "Pembuatan draft memakai tepat salah satu profileId atau provider dan model.",
    );
  }
  if (hasProfile) {
    return {
      ...base,
      profileId: text(value.profileId, "profileId", 256),
    };
  }
  if (
    value.provider !== "gemini" &&
    value.provider !== "openrouter" &&
    value.provider !== "custom"
  ) {
    throw new WorldSeedShapeError("Provider tidak dikenal.");
  }
  return {
    ...base,
    provider: value.provider,
    model: text(value.model, "model", MAX_SEED_MODEL_CHARS),
  };
}

// Mode is a contract, not a prompt hint: Emergent worlds persist no planned
// goals or milestones, so the narrator has nothing scripted to steer toward.
// Tensions survive every mode; they are pressures the player may provoke, not
// a plot the player must join.
export function applySeedModeRules(
  candidate: WorldSeedCandidate,
  mode: StorySeedMode,
): WorldSeedCandidate {
  if (mode === "emergent") {
    return { ...candidate, goals: [], milestones: [] };
  }
  const limit = mode === "guided" ? 4 : MAX_SEED_GOALS;
  return {
    ...candidate,
    goals: candidate.goals.slice(0, limit),
    milestones: candidate.milestones.slice(0, limit),
  };
}

export function seedFromCandidate(
  candidate: WorldSeedCandidate,
  request: Pick<WorldSeedRequest, "premise" | "mode" | "guidance">,
): StorySeed {
  return {
    version: STORY_SEED_VERSION,
    mode: request.mode,
    premise: request.premise,
    ...(request.guidance === undefined ? {} : { guidance: request.guidance }),
    goals: [...candidate.goals],
    milestones: [...candidate.milestones],
    tensions: [...candidate.tensions],
  };
}

const MODE_RULES: Record<StorySeedMode, string> = {
  emergent:
    "Emergent mode: no planned goals or milestones exist. Follow the player's initiative and let consequences, not a script, create the story. Tensions are pressures: escalate one only when the player's actions or passing time provoke it, and drop any that stop mattering.",
  guided:
    "Guided mode: goals and milestones are optional signposts. Reference them when they fit the scene, but never force the player to pursue them; the player may ignore or abandon them. When that happens, follow the new direction and let the old goal lapse or fail forward instead of blocking the scene. Tensions are pressures, not quests: escalate one only when the player provokes it.",
  directed:
    "Directed mode: milestones describe the intended arc. Steer toward them through consequences, opportunities and NPC pressure, but never narrate the player's decisions, force an action, or refuse an alternative path. When the player deviates, follow the deviation and re-aim the arc through consequences rather than snapping the player back onto the milestone. Tensions stay pressures, not quests: escalate one only when the player provokes it.",
};

export function storySeedContext(seed: StorySeed): {
  version: number;
  mode: StorySeedMode;
  premise: string;
  guidance?: string;
  goals: string[];
  milestones: string[];
  tensions?: string[];
  directionRule: string;
} {
  return {
    version: seed.version,
    mode: seed.mode,
    premise: seed.premise,
    ...(seed.guidance === undefined ? {} : { guidance: seed.guidance }),
    goals: [...seed.goals],
    milestones: [...seed.milestones],
    ...(seed.tensions === undefined ? {} : { tensions: [...seed.tensions] }),
    directionRule: MODE_RULES[seed.mode],
  };
}

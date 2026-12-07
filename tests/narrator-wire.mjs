function fillNulls(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  for (const field of fields) {
    if (!Object.hasOwn(value, field)) value[field] = null;
  }
  return value;
}

export function narratorWireText(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return text;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return text;
  if (
    Object.hasOwn(value, "questProposal") &&
    !Object.hasOwn(value, "narrative")
  ) {
    if (
      value.questProposal &&
      typeof value.questProposal === "object" &&
      !Array.isArray(value.questProposal)
    ) {
      fillNulls(value.questProposal, ["description"]);
    }
    return JSON.stringify(value);
  }
  if (!Object.hasOwn(value, "effects")) value.effects = [];
  if (!Object.hasOwn(value, "world")) value.world = null;
  if (!Object.hasOwn(value, "choices")) value.choices = [];
  if (!Object.hasOwn(value, "questProposal")) value.questProposal = null;
  if (!Object.hasOwn(value, "questIntent")) value.questIntent = null;
  if (Array.isArray(value.effects)) {
    value.effects = value.effects.map((effect) => {
      if (!effect || typeof effect !== "object" || Array.isArray(effect)) {
        return effect;
      }
      if (effect.type === "REGISTER_NPC") {
        return fillNulls(effect, ["description", "role"]);
      }
      if (effect.type === "REGISTER_ITEM") {
        fillNulls(effect, ["description", "maxStack"]);
        if (Array.isArray(effect.effects)) {
          effect.effects = effect.effects.map((nested) => {
            if (
              !nested ||
              typeof nested !== "object" ||
              Array.isArray(nested)
            ) {
              return nested;
            }
            if (nested.type === "ADD_FACT") {
              return fillNulls(nested, [
                "visibility",
                "knownBy",
                "revealableTo",
              ]);
            }
            return nested.type === "RELATIONSHIP_CHANGE"
              ? fillNulls(nested, ["npcId"])
              : nested;
          });
        }
        return effect;
      }
      if (effect.type === "ADD_FACT") {
        return fillNulls(effect, ["visibility", "knownBy", "revealableTo"]);
      }
      return effect.type === "RELATIONSHIP_CHANGE"
        ? fillNulls(effect, ["npcId"])
        : effect;
    });
  }
  if (
    value.world &&
    typeof value.world === "object" &&
    !Array.isArray(value.world)
  ) {
    fillNulls(value.world, ["location", "locationId", "time", "scene"]);
  }
  return JSON.stringify(value);
}

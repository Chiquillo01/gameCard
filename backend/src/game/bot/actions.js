// Small helpers about the bot's actions, shared by search.js and plan.js.

// An action without its picks — what "the same move" means when one keeps failing.
function signature(action) {
  const { targets, ...rest } = action;
  return JSON.stringify(rest);
}

// An action's targets renamed with `ids` (old id -> new id): what was picked in a copy of the match,
// turned back into the real cards it stands for.
function toReal(action, ids) {
  const map = (id) => (id && ids[id]) || id;
  const real = { ...action };
  if (real.targets) real.targets = real.targets.map(map);
  if (real.targetInstanceId) real.targetInstanceId = map(real.targetInstanceId);
  return real;
}

module.exports = { signature, toReal };

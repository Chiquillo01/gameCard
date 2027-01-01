// What the Mazo-C window shows for each Compilación: its recipe one requirement at a time, which of
// the player's own cards can be used for each, and whether it can be compiled right now (with a
// suggested set of materials the board then shows already picked).
const { getCard } = require('./cardIndex');
const { findInstanceLocation, corrodedSlots } = require('./zones');
const { materialCard, materialMatches, materialLocationSatisfies, assignMaterials } = require('./summon');
const { violatesUnique, getEffectiveStats } = require('./effectEngine');

const ZONE_LABELS = { field: 'Campo', hand: 'Mano', graveyard: 'Cementerio', banished: 'Exilio' };

// "2 × monstruo Insecto", "1 × \"Valkiria\"", "5 × monstruo con «Gigante» en el nombre"...
function requirementLabel(req) {
  const count = req.orMore ? `${req.count || 1} o más` : req.count || 1;
  const parts = [];
  if (req.anyOf) return `${count} × ${req.anyOf.map((alt) => requirementLabel({ ...alt, count: 1 }).replace(/^1 × /, '')).join(' o ')}`;
  if (req.name) parts.push(`"${req.name}"`);
  else {
    parts.push(req.category && /compil/i.test(req.category) ? 'Compilación' : 'monstruo');
    if (req.breed) parts.push(req.breed);
    if (req.breedIn) parts.push(req.breedIn.join(' / '));
    if (req.family) parts.push(req.family);
    if (req.attribute) parts.push(`de ${req.attribute}`);
    if (req.attributeIn) parts.push(`de ${req.attributeIn.join(' y/o ')}`);
    if (req.level != null) parts.push(`de Nivel ${req.level}`);
    if (req.minLevel != null) parts.push(`de Nivel ${req.minLevel} o más`);
    if (req.maxLevel != null) parts.push(`de Nivel ${req.maxLevel} o menos`);
    if (req.nameContains) parts.push(`con «${req.nameContains}» en el nombre`);
    if (req.minMaterials != null) parts.push(`con ${req.minMaterials} o más materiales`);
    if (req.excludeAttribute) parts.push(`que no sea de ${req.excludeAttribute}`);
  }
  return `${count} × ${parts.join(' ')}`;
}

const zonesOf = (req, defaultZones = ['field']) => (req.zone ? [].concat(req.zone) : defaultZones);

// Every card the player owns that could serve as a material, with where it is.
function ownCards(state, controllerIndex) {
  const pl = state.players[controllerIndex];
  return [
    ...pl.field.monsters.filter(Boolean).map((m) => m.instanceId),
    ...pl.field.support.filter(Boolean).map((s) => s.instanceId),
    ...(pl.field.territory ? [pl.field.territory.instanceId] : []),
    ...pl.hand,
    ...pl.graveyard,
    ...pl.banished,
  ];
}

function describeMaterial(state, id) {
  const loc = findInstanceLocation(state, id);
  const card = materialCard(state, id);
  const zone = loc.zone.startsWith('field') ? 'field' : loc.zone;
  const described = { instanceId: id, name: card.name, zone, zoneLabel: ZONE_LABELS[zone] || zone };
  if (loc.zone === 'field:monster') {
    const m = state.players[loc.ownerIndex].field.monsters[loc.slot];
    Object.assign(described, getEffectiveStats(m), { slot: loc.slot });
  }
  return described;
}

// Cheapest first, so the suggestion spends what matters least: Cementerio, then weak monsters on
// the field, then cards from hand.
function materialCost(state, id) {
  const loc = findInstanceLocation(state, id);
  if (loc.zone === 'graveyard' || loc.zone === 'banished') return 0;
  if (loc.zone === 'field:monster') {
    const m = state.players[loc.ownerIndex].field.monsters[loc.slot];
    if (m.isToken) return 0.5;
    const { atk, def } = getEffectiveStats(m);
    return 1 + atk + def;
  }
  return 20;
}

// A way to compile `instanceId` that uses every card of `must` (each card once), or null: `must`
// goes first into the requirements it fits, and the cheapest of the rest of `owned` covers the others.
function completion(state, controllerIndex, reqs, owned, must, defaultZones) {
  const fits = (id, req) => materialLocationSatisfies(findInstanceLocation(state, id), controllerIndex, req, defaultZones) && materialMatches(state, id, req);
  const place = (i, left) => {
    if (i === must.length) {
      const pending = left.filter((r) => r.count > 0);
      if (!pending.length) return [...must];
      const rest = assignMaterials(state, controllerIndex, pending, owned.filter((id) => !must.includes(id)), { defaultZones, cost: (id) => materialCost(state, id) });
      return rest && [...must, ...rest];
    }
    for (let r = 0; r < left.length; r++) {
      if (left[r].count > 0 && fits(must[i], left[r])) {
        const found = place(i + 1, left.map((req, j) => (j === r ? { ...req, count: req.count - 1 } : req)));
        if (found) return found;
      }
    }
    return null;
  };
  return place(0, reqs.map((req) => ({ ...req, count: req.count || 1 })));
}

// The same, leaving room for the compiled monster: with every zone taken, one of the materials has
// to come from the Campo.
function completionWithRoom(state, controllerIndex, reqs, owned, must, defaultZones) {
  const pl = state.players[controllerIndex];
  const blocked = corrodedSlots(pl, 'monsters');
  const open = pl.field.monsters.filter((m, i) => !blocked.includes(i));
  const freeing = open.filter(Boolean).map((m) => m.instanceId);
  if (open.includes(null) || must.some((id) => freeing.includes(id))) return completion(state, controllerIndex, reqs, owned, must, defaultZones);
  for (const id of freeing.filter((f) => owned.includes(f))) {
    const found = completion(state, controllerIndex, reqs, owned, [...must, id], defaultZones);
    if (found) return found;
  }
  return null;
}

const recipeOf = (instanceId) => {
  const { activationCost } = getCard(instanceId.split(':')[1]);
  return (activationCost && activationCost.args && activationCost.args.materials) || [];
};

// The player choosing the materials of a compilation one at a time. From what they picked so far:
// { materials } once there is nothing left to decide, { options, number, total } while there is
// (only cards that still lead to a complete recipe), or null when it can't be compiled any more.
function materialChoice(state, controllerIndex, instanceId, picks, defaultZones = ['field']) {
  const reqs = recipeOf(instanceId);
  const total = reqs.reduce((n, req) => n + (req.count || 1), 0);
  const owned = ownCards(state, controllerIndex).filter((id) => id !== instanceId);
  const works = (ids) => !!completionWithRoom(state, controllerIndex, reqs, owned, ids, defaultZones);
  const chosen = [];
  picks.forEach((id) => {
    if (chosen.length < total && owned.includes(id) && !chosen.includes(id) && works([...chosen, id])) chosen.push(id);
  });
  if (total && chosen.length === total) return { materials: chosen };
  const options = owned.filter((id) => !chosen.includes(id) && works([...chosen, id]));
  if (!options.length) return null;
  if (options.length === total - chosen.length) return { materials: [...chosen, ...options] };
  return { options: options.sort((a, b) => materialCost(state, a) - materialCost(state, b)), number: chosen.length + 1, total };
}

// `defaultZones`: where a material whose recipe names no zone may come from (the Campo; Grover, el
// Goblin's effect also takes them from the Mano).
function compileInfo(state, controllerIndex, instanceId, { defaultZones = ['field'] } = {}) {
  const card = getCard(instanceId.split(':')[1]);
  const reqs = recipeOf(instanceId);
  const owned = ownCards(state, controllerIndex).filter((id) => id !== instanceId);
  // The cheapest way to share the cards out among the requirements, each card used once.
  const assigned = (reqs.length && completionWithRoom(state, controllerIndex, reqs, owned, [], defaultZones))
    || assignMaterials(state, controllerIndex, reqs, owned, { defaultZones, cost: (id) => materialCost(state, id) });
  const used = new Set(assigned || []);
  const complete = !!assigned;
  const requirements = reqs.map((req) => {
    const count = req.count || 1;
    const zones = zonesOf(req, defaultZones);
    const candidates = owned.filter((id) => {
      const loc = findInstanceLocation(state, id);
      return materialLocationSatisfies(loc, controllerIndex, req, defaultZones) && materialMatches(state, id, req);
    });
    return {
      label: requirementLabel(req),
      zones: zones.map((z) => ZONE_LABELS[z] || z),
      count,
      have: candidates.length,
      candidates: candidates.map((id) => describeMaterial(state, id)),
    };
  });

  // Room for it once the field materials leave their zones.
  const pl = state.players[controllerIndex];
  const blocked = corrodedSlots(pl, 'monsters');
  const room = pl.field.monsters.some((m, i) => !blocked.includes(i) && (m === null || used.has(m.instanceId)));
  let blockedBy = null;
  if (!reqs.length) blockedBy = 'Esta carta no tiene receta de Compilación.';
  else if (!complete) blockedBy = 'Te faltan materiales.';
  else if (!room) blockedBy = 'No tienes zona libre de monstruo.';
  else if (violatesUnique(state, controllerIndex, card)) blockedBy = 'Solo puedes tener una en el Campo.';
  else if (!require('./summon').summonRequirementsMet(state, controllerIndex, instanceId, card)) blockedBy = 'Ahora no se puede invocar.';

  return { requirements, ready: !blockedBy, blockedBy, suggested: blockedBy ? [] : [...used] };
}

module.exports = { compileInfo, materialChoice, requirementLabel };

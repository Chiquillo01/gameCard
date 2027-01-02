const { getCard } = require('./cardIndex');
const { player, placeMonster, moveToZone, removeFromZone, releaseMaterials, corrodedSlots, findInstanceLocation, log } = require('./zones');
const { payCost, pendingCostChoice } = require('./effects/costs');
const { fireTrigger, fireMaterialTriggers, recomputeContinuous, resolveActions, violatesUnique } = require('./effectEngine');
const { checkConditions, markDuelLimitUsed } = require('./effects/conditions');
const { snapshot, restore } = require('./stateSnapshot');
const { getEffect } = require('./cardIndex');
const { clearStatus, BURN } = require('./statuses');
const { matchesCardFilter } = require('./filters');
const { cardIdFromInstance } = require('./deckUtils');
const { rules } = require('./rules');
const { cannotBeSummoned, canBeNormalSummoned } = require('./summonRules');

function normalSummon(state, controllerIndex, instanceId, { position = 'attack', faceDown = false, slot = null } = {}) {
  const pl = player(state, controllerIndex);
  if (pl.normalSummonUsed) return { ok: false, reason: 'normal-summon-used' };
  if (!pl.hand.includes(instanceId)) return { ok: false, reason: 'not-in-hand' };
  if (position !== 'attack' && position !== 'defense') return { ok: false, reason: 'invalid-position' };
  // A face-down monster is always "set" in defense — face-up attack, face-up defense, and
  // face-down defense are the only three legal states; a face-down attack position isn't one.
  if (faceDown && position !== 'defense') return { ok: false, reason: 'invalid-position' };

  const cardId = cardIdFromInstance(instanceId);
  const card = getCard(cardId);
  if (card.category !== 'monster') return { ok: false, reason: 'not-a-monster' };
  if (cannotBeSummoned(card)) return { ok: false, reason: 'cannot-be-summoned' };
  if (!canBeNormalSummoned(card)) return { ok: false, reason: 'special-summon-only' };
  if (!summonRequirementsMet(state, controllerIndex, instanceId, card)) return { ok: false, reason: 'summon-requirement' };
  if (violatesUnique(state, controllerIndex, card)) return { ok: false, reason: 'unique-card' };

  const cost = card.summonCost;
  const ctx = { state, controllerIndex, sourceInstanceId: instanceId };
  if (cost && cost.fn) {
    const paid = payCost(ctx, cost, []);
    if (!paid) return { ok: false, reason: 'cannot-pay-summon-cost' };
  }

  // Rulebook: the player chooses where on the board the monster lands, not the engine.
  const placed = placeMonster(state, instanceId, controllerIndex, { position, faceDown, slot });
  if (!placed) return { ok: false, reason: 'no-field-space' };

  pl.normalSummonUsed = true;
  log(state, `${pl.userId} invoca a ${card.name}.`);
  announceSummon(state, controllerIndex, instanceId, card, faceDown, { kind: 'normal' });
  recomputeContinuous(state);
  return { ok: true };
}

// Rulebook, "Método de invocación": a monster whose invocation method describes a special-summon
// condition/cost (own effectCodes carry a `summon_rule` effect) — doesn't touch normalSummonUsed,
// since a special summon is an ADDITIONAL way to bring it out, not a replacement for the turn's
// Normal Summon.
// Where a special summon rule can take its card from: the Mano, unless the rule names other zones
// with its own canBeSummonedFrom condition (Aboleth, Perro Esqueleto).
function specialSummonZones(rule) {
  const zoneRule = (rule.conditions || []).find((c) => c.fn === 'canBeSummonedFrom');
  return zoneRule ? zoneRule.args.zones : ['hand'];
}

// Rule of the game: a monster is special summoned by its own method once per turn, and copies share
// that one time because they share the name. Summons by another card's effect don't count.
const ownSummonKey = (state, controllerIndex, card) => `${state.turnNumber}:ownSummon:${controllerIndex}:${card.name}`;

function ownSummonSpent(state, controllerIndex, card) {
  return ((state.turnLimits && state.turnLimits[ownSummonKey(state, controllerIndex, card)]) || 0) >= rules().ownSpecialSummonsPerTurn;
}

function markOwnSummon(state, controllerIndex, card) {
  const key = ownSummonKey(state, controllerIndex, card);
  state.turnLimits = state.turnLimits || {};
  state.turnLimits[key] = (state.turnLimits[key] || 0) + 1;
}

function specialSummon(state, controllerIndex, instanceId, targets = [], slot = null) {
  const pl = player(state, controllerIndex);
  const loc = findInstanceLocation(state, instanceId);
  if (!loc || loc.ownerIndex !== controllerIndex) return { ok: false, reason: 'not-in-hand' };

  const cardId = cardIdFromInstance(instanceId);
  const card = getCard(cardId);
  if (card.category !== 'monster') return { ok: false, reason: 'not-a-monster' };
  if (cannotBeSummoned(card)) return { ok: false, reason: 'cannot-be-summoned' };
  if (violatesUnique(state, controllerIndex, card)) return { ok: false, reason: 'unique-card' };

  // A rule with its own `trigger` (Avispa Mutante) fires automatically instead — see
  // fireHandTrigger below — not something the player invokes with this action.
  // One another card grants (Koi Mágico: free, no conditions) wins over its own method.
  const granted = grantedSummonRule(state, controllerIndex, instanceId, card);
  const rule = granted
    || (card.effectCodes || []).map(getEffect).find((e) => e && e.type === 'summon_rule' && !e.trigger && (e.actions || []).some((a) => a.fn === 'specialSummon'));
  if (!rule) return { ok: false, reason: 'no-special-summon-method' };

  if (!specialSummonZones(rule).includes(loc.zone)) return { ok: false, reason: 'not-in-hand' };

  if (!granted && ownSummonSpent(state, controllerIndex, card)) return { ok: false, reason: 'own-summon-used' };

  // `slot` rides along on ctx for the rule's own `specialSummon` action (actions.js) to place it
  // where the player picked, rather than the engine's own first-empty fallback.
  const ctx = { state, controllerIndex, sourceInstanceId: instanceId, effect: rule, slot };
  if (!checkConditions(ctx, rule.conditions)) return { ok: false, reason: 'special-summon-condition-not-met' };

  // Checked but not marked yet — a still-pending cost choice or a failed payment shouldn't burn
  // the turn's shot at this, only an actual summon should.
  const turnLimitKey = rule.oncePerTurn && `${state.turnNumber}:${rule._id}:${instanceId}`;
  if (turnLimitKey && state.turnLimits && state.turnLimits[turnLimitKey]) return { ok: false, reason: 'once-per-turn' };

  // Every check before paying: a free zone for it (the rule's own cost can't free one — it pays with
  // hand/Cementerio cards or sacrifices, which do, so only refuse when nothing could).
  const blocked = corrodedSlots(pl, 'monsters');
  const freeNow = pl.field.monsters.some((m, i) => m === null && !blocked.includes(i));
  const sacrifices = rule.cost && ['sacrificeFiltered', 'tributeMonster', 'sacrificeControlled', 'destroyOwnMonster', 'exileFiltered'].includes(rule.cost.fn);
  if (!freeNow && !sacrifices) return { ok: false, reason: 'no-field-space' };

  const snap = snapshot(state);
  if (rule.cost) {
    // Rulebook: a cost never picks for the player (see costs.js pendingCostChoice) — with more
    // legal payers than it needs and nothing chosen yet, ask instead of silently taking one.
    const costChoice = pendingCostChoice(ctx, rule.cost, targets);
    if (costChoice) return { ok: false, reason: 'choose-target', options: [...costChoice], prompt: costChoice.prompt };
    const paid = payCost(ctx, rule.cost, targets);
    if (!paid) {
      restore(state, snap);
      return { ok: false, reason: 'cannot-pay-special-summon-cost' };
    }
  }

  // The rule's own actions place it (the `specialSummon` action puts the source on the field,
  // attack position) — reusing the same dispatch every other effect resolves through.
  resolveActions(ctx, rule, []);
  if (!findInstanceLocation(state, instanceId) || findInstanceLocation(state, instanceId).zone !== 'field:monster') {
    restore(state, snap);
    return { ok: false, reason: 'no-field-space' };
  }
  if (turnLimitKey) {
    state.turnLimits = state.turnLimits || {};
    state.turnLimits[turnLimitKey] = true;
  }
  if (!granted) markOwnSummon(state, controllerIndex, card);
  // "Una vez por duelo" (Perro Esqueleto) is used up once it has actually happened.
  markDuelLimitUsed(state, controllerIndex, rule.conditions);

  log(state, `${pl.userId} invoca especial a ${card.name}.`);
  announceSummon(state, controllerIndex, instanceId, card, false);
  recomputeContinuous(state);
  return { ok: true };
}

// Tells the board a monster was summoned: its own 'onSummon' effects fire, then the controller's
// other cards get 'allySummoned' (a face-down Set isn't a summon). A summon made by a card's effect
// (`by`: { byEffect, bySourceInstanceId, bySourceCardId }) also fires the summoned card's own
// "cuando es invocado por el efecto de un Licano" effects. `kind` is 'normal' for a Normal Summon,
// 'special' for every other way (the default).
function announceSummon(state, controllerIndex, instanceId, card, faceDown = false, by = {}) {
  const { positionFixed, ...rest } = by;
  const event = { family: card.family, instanceId, controllerIndex, cardId: cardIdFromInstance(instanceId), faceDown, kind: 'special', ...rest };
  // "Solo puede ser invocada una vez por turno" (the Armaduras Sunna): what each player summoned.
  if (!state.summonedThisTurn || state.summonedThisTurn.turn !== state.turnNumber) state.summonedThisTurn = { turn: state.turnNumber, list: [] };
  state.summonedThisTurn.list.push({ controllerIndex, cardId: event.cardId });
  // A special summon: its player picks attack or defense, unless the card fixed it.
  if (event.kind === 'special' && !faceDown && !positionFixed) require('./placement').askPosition(state, controllerIndex, instanceId);
  // The board's continuous effects reach the newcomer before it can react to its own summon: with
  // Espectro on the field its "Al ser invocado" effect is already negated.
  recomputeContinuous(state);
  if (!faceDown) fireTrigger(state, 'onSummon', event);
  fireTrigger(state, 'allySummoned', event);
  fireTrigger(state, 'opponentSummoned', event);
  if (by.byEffect && !faceDown) {
    fireTrigger(state, 'summonedByEffect', event);
    fireTrigger(state, 'summonedByCardEffect', event);
  }
}

// A card's own summon_rule can trigger off something OTHER than the player choosing to special
// summon it — Avispa Mutante: "Si es añadida a tu Mano desde el Mazo o Cementerio, invocarlo
// inmediatamente de forma especial." Called wherever a card can land in hand that way (a search,
// or a card-effect draw — never the turn's own draw, which is what `exceptPhase: 'draw'` on the
// rule is for).
function fireHandTrigger(state, eventName, instanceId, controllerIndex) {
  const card = getCard(cardIdFromInstance(instanceId));
  if (card.category !== 'monster') return;
  const rule = (card.effectCodes || []).find((id) => {
    const e = getEffect(id);
    return e && e.type === 'summon_rule' && e.trigger && e.trigger.fn === eventName;
  });
  if (!rule) return;
  const effect = getEffect(rule);
  if (effect.trigger.args && effect.trigger.args.exceptPhase === state.phase) return;
  if (ownSummonSpent(state, controllerIndex, card)) return;
  if (effect.oncePerTurn) {
    state.turnLimits = state.turnLimits || {};
    const key = `${state.turnNumber}:${effect._id}:${instanceId}`;
    if (state.turnLimits[key]) return;
    state.turnLimits[key] = true;
  }
  const ctx = { state, controllerIndex, sourceInstanceId: instanceId, effect };
  if (!checkConditions(ctx, effect.conditions)) return;
  if (effect.cost) {
    const paid = payCost(ctx, effect.cost, []);
    if (!paid) return;
  }
  // Rulebook: the player picks where on the board a card lands, even when the summon itself is
  // automatic — with more than one legal monster zone, defer it until they answer through
  // RESOLVE_TRIGGER_CHOICE (effectEngine.resolveTriggerChoice → finishHandTrigger).
  const slots = freeMonsterSlots(state, controllerIndex);
  // Counted from here, not once it lands: a second copy added at the same time isn't asked about.
  if (slots.length) markOwnSummon(state, controllerIndex, card);
  if (slots.length > 1 && (effect.actions || []).some((a) => a.fn === 'specialSummon')) {
    state.pendingTriggerChoices = state.pendingTriggerChoices || [];
    state.pendingTriggerChoices.push({ kind: 'slot', zone: 'monster', controllerIndex, effectId: effect._id, sourceInstanceId: instanceId, slots });
    log(state, `${card.name} espera que elijas dónde invocarla.`);
    return;
  }
  finishHandTrigger(state, controllerIndex, instanceId, effect, null);
}

// Monster zones a card could land in right now: empty and not blocked by corrosion.
function freeMonsterSlots(state, controllerIndex) {
  const pl = player(state, controllerIndex);
  const blocked = corrodedSlots(pl, 'monsters');
  return pl.field.monsters.reduce((acc, m, i) => (m === null && !blocked.includes(i) ? [...acc, i] : acc), []);
}

// Runs a hand trigger's summon (see fireHandTrigger) into `slot`, or the first free zone when null.
function finishHandTrigger(state, controllerIndex, instanceId, effect, slot) {
  const card = getCard(cardIdFromInstance(instanceId));
  const ctx = { state, controllerIndex, sourceInstanceId: instanceId, effect, slot };
  resolveActions(ctx, effect, []);
  if (!findInstanceLocation(state, instanceId) || findInstanceLocation(state, instanceId).zone !== 'field:monster') return;
  log(state, `${player(state, controllerIndex).userId} invoca especial a ${card.name}.`);
  announceSummon(state, controllerIndex, instanceId, card, false);
  recomputeContinuous(state);
}

// True when `loc` is a zone the controller actually owns and that satisfies `req.zone` (a
// string or array of "hand" | "field" | "graveyard"; materials with no `zone` default to
// "field" only — Compilación is meant to be harder to pull off than just discarding cards from
// hand — unless the card's own recipe names a different zone, e.g. Héroe Fénix's "en Campo" or
// Gigante Elemental's "de tu Campo o Cementerio").
function materialLocationSatisfies(loc, controllerIndex, req, defaultZones = ['field']) {
  if (!loc || loc.ownerIndex !== controllerIndex) return false;
  const allowed = req.zone ? (Array.isArray(req.zone) ? req.zone : [req.zone]) : defaultZones;
  return allowed.some((z) => {
    if (z === 'hand') return loc.zone === 'hand';
    if (z === 'graveyard') return loc.zone === 'graveyard';
    if (z === 'banished') return loc.zone === 'banished';
    // On the field, only what sits in a monster zone (a monster equipped as an Equipo doesn't count).
    if (z === 'field') return loc.zone === 'field:monster';
    return false;
  });
}

// Rulebook: a Compilación's materials are monsters — a recipe like "2 \"Avispa\"" doesn't take an
// Apoyo such as Nido de Avispas.
function materialMatches(state, id, req) {
  // "X o Y": any one of the alternatives (each a filter of its own).
  if (req.anyOf) {
    const { anyOf, ...rest } = req;
    return anyOf.some((alt) => materialMatches(state, id, { ...rest, ...alt }));
  }
  const card = materialCard(state, id);
  if (!card || !(card.isToken || ['monster', 'fusion'].includes(card.category))) return false;
  // On the field it counts as what it is right now: a monster an effect turned into another
  // another Familia (Pegaso: "convierte al objetivo en Celestial"), or that took another name.
  const loc = findInstanceLocation(state, id);
  if (loc && loc.zone === 'field:monster') return require('./filters').matchesFilter(state.players[loc.ownerIndex].field.monsters[loc.slot], req);
  return matchesCardFilter(card, req, loc && loc.zone);
}

// What a material is for a recipe's filter: its card — or, for a token (Catapulta's "2 Tokens
// Balista"), which has no card, its own definition.
function materialCard(state, id) {
  if (!String(id).startsWith('token:')) return getCard(cardIdFromInstance(id));
  const loc = findInstanceLocation(state, id);
  const m = loc && loc.zone === 'field:monster' ? state.players[loc.ownerIndex].field.monsters[loc.slot] : null;
  return m ? { ...m.tokenDef, category: 'monster', isToken: true } : null;
}

// Which of `ids` cover each requirement of a recipe, each card used once: a search over every way
// to share them out, so a card that fits two requirements (a Valkiria is a Celestial and a
// "Valkiria") goes where it's needed and not just to the first one listed. Every card must be the
// player's own and sit in a zone the requirement allows — otherwise a crafted request could
// "borrow" the opponent's card. Tries each slot's cards in the given order (`cost`, cheapest first,
// when given). Returns the ids used, or null if no sharing works.
function assignMaterials(state, controllerIndex, reqs, ids, { defaultZones = ['field'], cost = null } = {}) {
  const fits = (id, req) => materialLocationSatisfies(findInstanceLocation(state, id), controllerIndex, req, defaultZones) && materialMatches(state, id, req);
  const ordered = cost ? [...ids].sort((a, b) => cost(a) - cost(b)) : ids;
  // One slot per card a requirement needs; the pickiest slots first keeps the search short.
  const slots = reqs
    .flatMap((req) => Array.from({ length: req.count || 1 }, () => ordered.filter((id) => fits(id, req))))
    .sort((a, b) => a.length - b.length);
  const used = new Set();
  const fill = (i) => {
    if (i === slots.length) return true;
    for (const id of slots[i]) {
      if (used.has(id)) continue;
      used.add(id);
      if (fill(i + 1)) return true;
      used.delete(id);
    }
    return false;
  };
  return reqs.length && fill(0) ? [...used] : null;
}

// "2 o más Licano" (Damarco): the cards given beyond the recipe's minimum that also fit one of its
// `orMore` requirements — they're stacked too.
function extraMaterials(state, controllerIndex, reqs, ids, assigned, defaultZones = ['field']) {
  const open = reqs.filter((req) => req.orMore);
  return ids.filter((id) => !assigned.includes(id)
    && open.some((req) => materialLocationSatisfies(findInstanceLocation(state, id), controllerIndex, req, defaultZones) && materialMatches(state, id, req)));
}

// Fusion/compilado summon. `materialInstanceIds` must satisfy every requirement in
// card.activationCost.args.materials (see backend game docs / compilate_costs.json).
function compileSummon(state, controllerIndex, compiladoInstanceId, materialInstanceIds, slot = null, { defaultZones = ['field'] } = {}) {
  const pl = player(state, controllerIndex);
  const zonesWithCompilado = [...pl.hand, ...pl.extra];
  if (!zonesWithCompilado.includes(compiladoInstanceId)) return { ok: false, reason: 'not-available' };

  const cardId = cardIdFromInstance(compiladoInstanceId);
  const card = getCard(cardId);
  if (violatesUnique(state, controllerIndex, card)) return { ok: false, reason: 'unique-card' };
  if (!summonRequirementsMet(state, controllerIndex, compiladoInstanceId, card)) return { ok: false, reason: 'summon-requirement' };
  const materials = (card.activationCost && card.activationCost.args && card.activationCost.args.materials) || [];

  const given = [...new Set(materialInstanceIds)];
  const assigned = assignMaterials(state, controllerIndex, materials, given, { defaultZones });
  if (!assigned) return { ok: false, reason: 'missing-material' };
  const usedIds = new Set([...assigned, ...extraMaterials(state, controllerIndex, materials, given, assigned, defaultZones)]);

  // Check there will be a free zone before touching anything: materials on the field free theirs.
  // Rulebook: the player chooses where the compiled monster lands, same as any other summon.
  const blocked = corrodedSlots(pl, 'monsters');
  const isFreeOnceMaterialsLeave = (i) => !blocked.includes(i) && (pl.field.monsters[i] === null || usedIds.has(pl.field.monsters[i].instanceId));
  if (slot !== null) {
    if (slot < 0 || slot >= pl.field.monsters.length || !isFreeOnceMaterialsLeave(slot)) return { ok: false, reason: 'no-field-space' };
  } else if (!pl.field.monsters.some((m, i) => isFreeOnceMaterialsLeave(i))) {
    return { ok: false, reason: 'no-field-space' };
  }

  // Rulebook: the materials are stacked under the compiled monster (not sent to the graveyard) and
  // follow it wherever it goes; they can be summoned back by decompiling it.
  const used = [...usedIds];
  // Counters a material had on the field (Engranajes) — some pass them on to the compiled monster.
  const materialCounters = {};
  used.forEach((id) => {
    const loc = findInstanceLocation(state, id);
    if (loc.zone === 'field:monster') materialCounters[id] = { ...(pl.field.monsters[loc.slot].counters || {}) };
    if (loc.zone === 'field:monster') {
      // A compiled monster used as material sends the materials under it to the graveyard.
      releaseMaterials(state, pl.field.monsters[loc.slot], controllerIndex, 'graveyard');
      clearStatus(state, id, BURN);
    }
    removeFromZone(state, id, loc);
  });
  placeMonster(state, compiladoInstanceId, controllerIndex, { position: 'attack', slot });
  const entry = pl.field.monsters.find((m) => m && m.instanceId === compiladoInstanceId);
  // A token used as material just stops existing — only real cards stay under the compiled monster.
  entry.materials = used.filter((id) => !String(id).startsWith('token:'));

  log(state, `${pl.userId} compila a ${card.name}.`);
  fireMaterialTriggers(state, controllerIndex, used, compiladoInstanceId, materialCounters);
  announceSummon(state, controllerIndex, compiladoInstanceId, card);
  recomputeContinuous(state);
  return { ok: true };
}

// A card can lift the same-turn restriction for itself with a "rule" effect whose action is
// allowDecompileSameTurn (Pez dorado).
function allowsSameTurnDecompile(card) {
  return (card.effectCodes || []).some((id) => {
    const effect = getEffect(id);
    return effect && (effect.actions || []).some((a) => a.fn === 'allowDecompileSameTurn');
  });
}

// Rulebook: a compiled monster can be decompiled at the end of its controller's Battle Phase, but
// not the turn it was compiled. It goes back to the Mazo-C and its materials are summoned back.
// `force` is for card effects (Descompilación), which ignore the phase and same-turn limits.
function decompile(state, controllerIndex, instanceId, { force = false } = {}) {
  const pl = player(state, controllerIndex);
  const entry = pl.field.monsters.find((m) => m && m.instanceId === instanceId);
  if (!entry) return { ok: false, reason: 'not-found' };
  if (!entry.materials || !entry.materials.length) return { ok: false, reason: 'not-compiled' };
  const card = getCard(entry.cardId);
  if (!force) {
    if (state.phase !== 'battle') return { ok: false, reason: 'not-battle-phase' };
    if (entry.summonedTurn === state.turnNumber && !allowsSameTurnDecompile(card)) return { ok: false, reason: 'compiled-this-turn' };
  }

  // The compiled monster's own zone is freed, so the materials need (count - 1) more free zones.
  const blocked = corrodedSlots(pl, 'monsters');
  const free = pl.field.monsters.filter((m, i) => !blocked.includes(i) && (m === null || m.instanceId === instanceId)).length;
  if (free < entry.materials.length) return { ok: false, reason: 'no-field-space' };

  // Only monsters come back to the field (an Apoyo that ended up under it goes to the Cementerio).
  const isMonster = (id) => ['monster', 'fusion'].includes(getCard(cardIdFromInstance(id)).category);
  const materials = entry.materials.filter(isMonster);
  const others = entry.materials.filter((id) => !isMonster(id));
  entry.materials = []; // keep them out of the release-to-Mazo path in moveToZone
  moveToZone(state, instanceId, 'extra', controllerIndex);
  log(state, `${pl.userId} descompila a ${card.name}.`);
  others.forEach((id) => moveToZone(state, id, 'graveyard', controllerIndex));
  // Each material back on the field where the player says, one at a time (placement.js).
  const { requestPlacement } = require('./placement');
  materials.forEach((id) => requestPlacement(state, {
    purpose: 'decompile',
    controllerIndex,
    instanceId: id,
    sourceInstanceId: id,
    prompt: `Elige dónde vuelve ${getCard(cardIdFromInstance(id)).name}`,
  }));
  recomputeContinuous(state);
  return { ok: true };
}

// "Tienes que controlar un Demonio para invocar esta carta" (Beholder): a rule effect whose
// summonRequires step lists the conditions any summon of the card needs.
function summonRequirementsMet(state, controllerIndex, instanceId, card) {
  const steps = ((card && card.effectCodes) || []).map(getEffect)
    .filter((e) => e && e.type === 'rule')
    .flatMap((e) => (e.actions || []).filter((a) => a.fn === 'summonRequires'));
  return steps.every((a) => checkConditions({ state, controllerIndex, sourceInstanceId: instanceId }, (a.args && a.args.conditions) || []));
}

// A special summon from the hand another face-up card of the player grants ("mientras esta carta
// esté boca arriba, los monstruos Pez en tu Mano se pueden invocar especial": Koi Mágico) — as a
// plain rule with no cost, or null.
function grantedSummonRule(state, controllerIndex, instanceId, card) {
  if (!player(state, controllerIndex).hand.includes(instanceId)) return null;
  const { effectCodesOf } = require('./cardIndex');
  const grants = player(state, controllerIndex).field.monsters
    .filter((m) => m && !m.faceDown && !m.isToken && !require('./negation').isNegated(state, m))
    .some((m) => effectCodesOf(m).map(getEffect).some((e) => e && (e.actions || []).some((a) => a.fn === 'grantHandSpecialSummon' && matchesCardFilter(card, (a.args && a.args.filter) || {}))));
  return grants ? { _id: 'GRANTED_SPECIAL_SUMMON', type: 'summon_rule', oncePerTurn: false, conditions: [], actions: [{ fn: 'specialSummon', args: { card: 'self', zone: 'field' } }] } : null;
}

module.exports = { ownSummonSpent, specialSummonZones, grantedSummonRule, summonRequirementsMet, assignMaterials, materialMatches, materialCard, materialLocationSatisfies, normalSummon, specialSummon, compileSummon, decompile, fireHandTrigger, finishHandTrigger, announceSummon };

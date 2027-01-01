const { getEffect, getCard, effectCodesOf } = require('./cardIndex');
const { checkConditions, markLimitUsed, markCardEffectUsed, markDuelLimitUsed } = require('./effects/conditions');
const { matchesCardFilter, matchesFilter } = require('./filters');
const { payCost, pendingCostChoice, costPicks } = require('./effects/costs');
const { runAction } = require('./effects/actions');
const { checkWin } = require('./outcome');
const { player, log, findInstanceLocation, getFieldMonster } = require('./zones');
const { cardIdFromInstance } = require('./deckUtils');
const { hasStatus, poisonDebuff, FREEZE } = require('./statuses');
const { speedOf, linkBlockReason, addLink, responseWindowOpen } = require('./chain');
const { isNegated } = require('./negation');
const { assignPicks, pendingEffectChoice, pendingOptionalChoice, declined, isToken, hasNoLegalTarget, activeSteps } = require('./targets');
const { snapshot, restore } = require('./stateSnapshot');
const { addTempMod, resetTempMods } = require('./statMods');

function makeCtx(state, controllerIndex, effect, sourceInstanceId) {
  return { state, controllerIndex, sourceInstanceId, effect };
}

// Rulebook: "Si está en el cementerio / Si está en el exilio" (monsters) and the second,
// graveyard-only effect some Apoyo Normal cards have both require the card to actually be
// sitting in that zone right now — this is the shared convention effect authoring used for
// that (`from` on the trigger's args, or the shorthand "onGraveyard"). Kraken/Rakshasa ("descarta
// esta carta") are used from the hand the same way.
// A one-shot Apoyo's (Normal / Veloz / Contraataque) own "En activación" effect — what
// ACTIVATE_SUPPORT / turning it face-up runs, never a separate ACTIVATE_EFFECT. Continuos and
// Territorios keep theirs: "una vez por turno" abilities used from the field (Forja, Guarida del
// Oscuro). Graveyard/exile effects of a card are separate, and allowed.
const ONE_SHOT_SUPPORTS = ['normal', 'instant', 'counter'];
function isOwnActivation(card, effect) {
  if (card && card.category === 'support' && effect && effect.trigger && effect.trigger.fn === 'onPlay') return true;
  if (!card || card.category !== 'support' || !ONE_SHOT_SUPPORTS.includes(card.subtype)) return false;
  if (!effect || !effect.trigger || effect.trigger.fn !== 'onActivation') return false;
  const from = effect.trigger.args && effect.trigger.args.from;
  return from !== 'graveyard' && from !== 'banished';
}

function requiredZoneFor(effect) {
  if (!effect.trigger) return null;
  const from = effect.trigger.args && effect.trigger.args.from;
  if (from) return ['graveyard', 'banished', 'hand', 'field'].includes(from) ? from : null;
  if (effect.trigger.fn === 'onGraveyard') return 'graveyard';
  return null;
}

// True when `loc` (from findInstanceLocation) is actually in the zone `requiredZone` names.
function locationIsInZone(loc, requiredZone) {
  if (!loc) return false;
  if (requiredZone === 'field') return loc.zone === 'field:monster' || loc.zone === 'field:support' || loc.zone === 'field:territory';
  return loc.zone === requiredZone;
}

function fieldEntryAt(state, loc) {
  if (!loc) return null;
  const pl = state.players[loc.ownerIndex];
  if (loc.zone === 'field:monster') return pl.field.monsters[loc.slot];
  if (loc.zone === 'field:support') return pl.field.support[loc.slot];
  if (loc.zone === 'field:territory') return pl.field.territory;
  return null;
}

// Which effects a card instance has where it is: a field entry may carry copied ones (Doppelganger).
function effectIdsAt(state, instanceId) {
  const entry = fieldEntryAt(state, findInstanceLocation(state, instanceId));
  return entry ? effectCodesOf(entry) : (getCard(cardIdFromInstance(instanceId)).effectCodes || []);
}

// "Solo puede haber uno": a card whose own data limits it (limitUnique) can't be brought out while
// its controller already has a face-up one of that name on the field (Ángel de Platino).
function violatesUnique(state, controllerIndex, card) {
  const names = (card.effectCodes || []).map(getEffect).filter(Boolean)
    .flatMap((e) => (e.actions || []).filter((a) => a.fn === 'limitUnique').map((a) => (a.args && (a.args.filter?.name || a.args.name)) || card.name));
  if (!names.length) return false;
  const pl = player(state, controllerIndex);
  return [...pl.field.monsters, ...pl.field.support, pl.field.territory].some((e) => e && !e.faceDown && !e.isToken && names.includes(getCard(e.cardId).name));
}

// A pending choice as { options, prompt }: pendingEffectChoice already returns that shape;
// pendingCostChoice returns the options array with its prompt attached.
const asChoice = (c) => (Array.isArray(c) ? { options: [...c], prompt: c.prompt } : c);
const chooseTarget = (choice) => ({ ok: false, reason: 'choose-target', ...asChoice(choice) });

// "Una vez por turno" is each copy's own, unless the effect says every copy shares it
// (`sharedByCopies`: Hormiga Obrera, whose copies would otherwise summon each other in a row).
function turnLimitKey(state, effect, controllerIndex, instanceId) {
  const shared = (effect.conditions || []).some((c) => c.fn === 'sharedByCopies');
  return `${state.turnNumber}:${effect._id}:${shared ? `player${controllerIndex}` : instanceId}`;
}

// Player-initiated activation (quick / ignition / activated). Returns {ok, reason?}.
function activateEffect(state, controllerIndex, effectId, sourceInstanceId, targets = []) {
  const effect = getEffect(effectId);
  if (!effect) return { ok: false, reason: 'unknown-effect' };
  const loc = findInstanceLocation(state, sourceInstanceId);
  if (!loc || loc.ownerIndex !== controllerIndex) return { ok: false, reason: 'not-your-card' };
  // Rulebook, Congelado: a frozen card can't activate its effects (even from the graveyard).
  if (hasStatus(state, sourceInstanceId, FREEZE)) return { ok: false, reason: 'frozen' };
  // Only an effect this card actually has (its own, or one it copied) — never an arbitrary id.
  if (!effectIdsAt(state, sourceInstanceId).includes(effectId)) return { ok: false, reason: 'unknown-effect' };
  // An Apoyo in hand is played with ACTIVATE_SUPPORT, which pays its activation cost and takes it
  // out of the hand — its "en activación" effect is not a separate effect to use on its own.
  if (loc.zone === 'hand' && getCard(cardIdFromInstance(sourceInstanceId)).category === 'support') return { ok: false, reason: 'play-support-instead' };

  // A Veloz/Contraataque set face-down is activated by turning it over, paying its activation cost
  // and going to the Cementerio afterwards — exactly like activating it from the hand.
  const entry = fieldEntryAt(state, loc);
  if (entry && loc.zone === 'field:support' && entry.faceDown) {
    // Turning it over runs its "en activación" effects: an effect for another zone (Anillo de Boda's
    // "exilia esta carta en el Cementerio") can't be used from here.
    if (!require('./support').onPlayEffects(getCard(cardIdFromInstance(sourceInstanceId))).some((e) => e._id === effectId)) {
      const zone = requiredZoneFor(effect);
      return { ok: false, reason: zone && zone !== 'field' ? `not-in-${zone === 'banished' ? 'exile' : zone}` : 'face-down' };
    }
    return require('./support').activateSetSupport(state, controllerIndex, sourceInstanceId, { targets });
  }
  if (entry && entry.faceDown) return { ok: false, reason: 'face-down' };
  if (entry && loc.zone === 'field:monster' && isNegated(state, entry)) return { ok: false, reason: 'negated' };
  if (entry && entry.isMonsterEquip) return { ok: false, reason: 'unknown-effect' };
  // Its "en activación" effect already went on the Pila with the card itself: a face-up Apoyo on
  // the field (Tifón Místico waiting to resolve, a Continuo) can't run it again for free.
  if (isOwnActivation(getCard(cardIdFromInstance(sourceInstanceId)), effect)) return { ok: false, reason: 'already-activated' };

  // Effects that don't say which zone they need (most monster ignition/quick abilities) default to
  // "must be face-up on the field" — the ordinary case for that kind of ability.
  const requiredZone = requiredZoneFor(effect) || 'field';
  if (!locationIsInZone(loc, requiredZone)) {
    return { ok: false, reason: `not-in-${requiredZone === 'banished' ? 'exile' : requiredZone}` };
  }

  const ctx = makeCtx(state, controllerIndex, effect, sourceInstanceId);
  const card = getCard(cardIdFromInstance(sourceInstanceId));
  // Rulebook, Velocidades/Apilar: legal speed- and timing-wise before it can go on the Pila.
  const speed = speedOf(card, effect);
  const blocked = linkBlockReason(state, controllerIndex, speed);
  if (blocked) return { ok: false, reason: blocked };
  if (!responseWindowOpen(state, controllerIndex, effect)) return { ok: false, reason: 'no-response-window' };

  // "Una vez por turno" limits THIS card's own use of its effect — two copies of the same card
  // each get their own turn, so the key includes the source instance, not just the effect id.
  if (effect.oncePerTurn) {
    state.turnLimits = state.turnLimits || {};
    const key = turnLimitKey(state, effect, controllerIndex, sourceInstanceId);
    if (state.turnLimits[key]) return { ok: false, reason: 'once-per-turn' };
  }

  if (!checkConditions(ctx, effect.conditions)) return { ok: false, reason: 'conditions-not-met' };
  if (hasNoLegalTarget(ctx, effect)) return { ok: false, reason: 'no-legal-target' };

  // Rulebook: the player picks — first what pays the cost, then what the effect acts on.
  const costChoice = effect.cost && pendingCostChoice(ctx, effect.cost, targets);
  if (costChoice) return chooseTarget(costChoice);
  const costTaken = costPicks(ctx, effect.cost, targets);
  const effectChoice = pendingEffectChoice(ctx, effect, targets, costTaken);
  if (effectChoice) return chooseTarget(effectChoice);

  const snap = snapshot(state);
  if (effect.cost && !payCost(ctx, effect.cost, targets)) {
    restore(state, snap);
    return { ok: false, reason: 'cannot-pay-cost' };
  }

  // The ACTIVATION is what "una vez por turno" limits, not whether it goes on to resolve — a
  // negated effect still used up the turn's activation, same as a real TCG.
  if (effect.oncePerTurn) state.turnLimits[turnLimitKey(state, effect, controllerIndex, sourceInstanceId)] = true;
  const cond = (effect.conditions || []).find((c) => c.fn === 'limitPerTurn');
  if (cond) markLimitUsed(state, cond.args.name, sourceInstanceId);
  markDuelLimitUsed(state, controllerIndex, effect.conditions);

  addLink(state, { controllerIndex, sourceInstanceId, cardName: card.name, effects: [effect], targets: targets.filter((t) => !costTaken.includes(t)), speed, costPaid: ctx.paidCards || [] });
  checkWin(state);
  return { ok: true };
}

// Runs an effect's steps. Each step that involves a choice (targets.js) gets only its own picks —
// or, when there was nothing to choose between, the few candidates there are; a step whose pick
// is gone by now (destroyed in response, say) simply does nothing. Steps without a choice get the
// rest of `targets` as before (an Equipo's continuous effect gets the monster it's equipped to).
function resolveActions(ctx, effect, targets = []) {
  const list = Array.isArray(targets) ? targets : [];
  const exclude = ctx.costPaid || [];
  const assigned = assignPicks(ctx, effect, list, exclude);
  const byIndex = new Map(assigned.map((a) => [a.index, a]));
  // What the last step that picked something acted on — for a step whose data says
  // `target: 'previous'` ("el monstruo envenenado por este efecto pierde -2 Atk").
  let previousTargets = [];
  activeSteps(effect, list).forEach(({ step, index }) => {
    const a = byIndex.get(index);
    let stepTargets;
    if (step.args && step.args.target === 'previous') {
      if (!previousTargets.length) return;
      runAction(ctx, step, previousTargets);
      return;
    }
    if (a && a.pool) {
      // Pools are re-read right before each step runs: an earlier step may have moved cards.
      const { stepPool, stepCount } = require('./targets');
      const pool = (stepPool(ctx, step) || []).filter((t) => !exclude.includes(t));
      const count = stepCount(ctx, step);
      stepTargets = a.picks.filter((t) => pool.includes(t));
      // "Hasta N" takes exactly what the player picked — possibly nothing.
      if (!a.picks.length && pool.length <= count && !a.upTo) stepTargets = pool;
      // An excavation happens even when none of what it finds is taken (Bulette).
      if (!stepTargets.length && step.fn === 'excavate') { runAction(ctx, step, []); return; }
      if (!stepTargets.length) {
        if (step.fn === 'destroy' || step.fn === 'destroyUpToHeroCount') ctx.destroyedCount = 0;
        // "Pierde 2 Atk y tú ganas 2 VP" (Lamprea del Bosque Oscuro): with no monster, no VP either.
        // Cadejo: with no first card back in the Mano, no second one either.
        // Corneta Goblin: with nobody summoned, no card drawn.
        if (step.fn === 'grantBuff' || step.fn === 'returnCardToHand' || step.fn === 'summonFromHand') ctx.previousSucceeded = false;
        return;
      }
      previousTargets = stepTargets;
    } else {
      stepTargets = list.filter((t) => !exclude.includes(t) && !isToken(t));
    }
    runAction(ctx, step, stepTargets);
  });
}

// --- Triggered effects ---------------------------------------------------------------------------
// Events about one specific card: only that card's own effects fire for them.
const SELF_EVENTS = ['flipped', 'onSummon', 'sentToGraveyard', 'beforeDamageCalculation', 'battleDamageDealt', 'dealsDamageToOpponent', 'destroysMonsterInBattle', 'summonedByEffect', 'summonedByCardEffect'];
// The effect data names the end of the Battle Phase two ways.
const TIMING_ALIASES = { battlePhaseEnd: 'endOfBattlePhase' };
const sameWord = (a, b) => String(a || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase() === String(b || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Whether this trigger's own args accept this particular event.
function triggerAccepts(state, m, effect, eventName, eventArgs) {
  const args = (effect.trigger && effect.trigger.args) || {};
  const eventCard = eventArgs.cardId ? getCard(eventArgs.cardId) : null;
  // "Cuando un Pez es destruido" / "cuando se invoca un Insecto": by breed or family.
  if (args.monsterFamily && eventCard && !(sameWord(eventCard.breed, args.monsterFamily) || sameWord(eventCard.family, args.monsterFamily))) return false;
  if (args.monsterFamily && !eventCard && eventArgs.breed && !sameWord(eventArgs.breed, args.monsterFamily)) return false;
  if (eventName === 'phase' && args.timing && (TIMING_ALIASES[args.timing] || args.timing) !== eventArgs.timing) return false;
  // A face-down Set isn't a summon anyone can point at (Llamada Normal).
  if (eventName === 'opponentSummoned' && args.faceUp && eventArgs.faceDown) return false;
  if (eventName === 'allySummoned' && eventArgs.cardId && !matchesCardFilter(getCard(eventArgs.cardId), args.filter || {})) return false;
  // Jardín Silencioso: "cuando una Planta que controles sea volteada boca arriba".
  if (eventName === 'allyFlipped' && (eventArgs.controllerIndex !== m.controllerIndex || !matchesCardFilter(eventCard, args.filter || {}))) return false;
  // Reactor Solar: "cuando actives un Soporte que no sea \"Equipo Sunna\"".
  if (eventName === 'supportActivated' && (eventArgs.controllerIndex !== m.controllerIndex || eventArgs.instanceId === m.instanceId || !matchesCardFilter(eventCard, args.filter || {}))) return false;
  if (eventName === 'monsterSacrificed' && !matchesCardFilter(eventCard, args.filter || {})) return false;
  // "Cuando [el monstruo equipado] destruye un monstruo en batalla" (Daga del Gremio).
  if (eventName === 'allyDestroysMonsterInBattle' && args.equipped && (!m.equippedTo || m.equippedTo !== eventArgs.destroyerInstanceId)) return false;
  // "Cuando tu oponente añada una carta a su Mano fuera de la Fase de Robo" (Señora del Gremio).
  if (eventName === 'cardsAddedToHand') {
    if (args.by === 'opponent' && eventArgs.controllerIndex === m.controllerIndex) return false;
    if (args.exceptPhase && state.phase === args.exceptPhase) return false;
  }
  if (eventName === 'allyDestroysMonsterInBattle' && args.filter && !(eventArgs.destroyer && matchesFilter(eventArgs.destroyer, args.filter))) return false;
  // "Cuando es invocado por el efecto de un Licano".
  const bySource = eventArgs.bySourceCardId ? getCard(eventArgs.bySourceCardId) : null;
  // "En invocación normal" / "En invocación especial".
  if (eventName === 'onSummon' && args.kind && args.kind !== (eventArgs.kind || 'special')) return false;
  if (eventName === 'onSummon' && args.by === 'effect') {
    if (!eventArgs.byEffect) return false;
    if (args.filter && !(bySource && matchesCardFilter(bySource, args.filter))) return false;
  }
  if ((eventName === 'summonedByEffect' || eventName === 'summonedByCardEffect') && args.breed && !(bySource && matchesCardFilter(bySource, { breed: args.breed }))) return false;
  // "Cuando es enviada DEL CAMPO al Cementerio" (Aboleth) / "...por batalla" (Duende Reptante).
  if (eventName === 'sentToGraveyard') {
    if (args.from && eventArgs.from && args.from !== eventArgs.from) return false;
    if (args.reason && !([].concat(args.reason)).includes(eventArgs.reason)) return false;
    // "Si es sacrificado" (the Gigantes' elementals): a monster paid from the field, not destroyed.
    if (args.sacrificed && !eventArgs.sacrificed) return false;
    // "Si es sacrificado para activar el efecto de un monstruo \"Orco\"".
    if (args.bySource && !(eventArgs.bySourceCardId && matchesCardFilter(getCard(eventArgs.bySourceCardId), args.bySource))) return false;
  }
  if (eventName === 'effectActivated') {
    if (args.excludeSelf && eventArgs.instanceId === m.instanceId) return false;
    if (args.filter && !(eventCard && matchesCardFilter(eventCard, args.filter))) return false;
  }
  if (eventName === 'onMonsterDestroyed') {
    if (args.target === 'self' && m.instanceId !== eventArgs.instanceId) return false;
    // "Cuando un Ladrón que controles sea destruido" (Guarida del Gremio): who controlled it and what
    // it counted as on the field (Jefe de Matones turns the monsters it takes into Ladrones).
    if (args.controlled && eventArgs.controlledBy !== m.controllerIndex) return false;
    if (args.filter && !(eventArgs.victim ? matchesFilter(eventArgs.victim, args.filter) : matchesCardFilter(eventCard, args.filter))) return false;
    // `reason` / `bySource` (the card that destroyed it), or any of the `anyOf` alternatives
    // (Noche Eterna: "destruido en batalla o por efecto de una carta Inmortal").
    const fits = (alt) => (!alt.reason || [].concat(alt.reason).includes(eventArgs.reason))
      && (!alt.bySource || (eventArgs.bySourceCardId && matchesCardFilter(getCard(eventArgs.bySourceCardId), alt.bySource)));
    if (!fits(args)) return false;
    if (args.anyOf && !args.anyOf.some(fits)) return false;
  }
  // "Antes de la fase de daño: sube a la Mano esta carta y al defensor" (Serpiente de Muelle): with
  // no defender (a direct attack) there's nothing to do.
  if (eventName === 'beforeDamageCalculation' && args.requiresDefender && !eventArgs.defenderInstanceId) return false;
  // "Si esta carta ataca" and "si batalla con un monstruo de Nivel 5 o menor" (Perro de la Muerte).
  if (eventName === 'beforeDamageCalculation' && args.role === 'attacker' && eventArgs.attackerInstanceId !== m.instanceId) return false;
  if (eventName === 'beforeDamageCalculation' && args.defenderFilter && !matchesFilter(getFieldMonster(state, eventArgs.defenderInstanceId), args.defenderFilter)) return false;
  if (eventName === 'direct_damage_dealt') {
    if (eventArgs.controllerIndex !== m.controllerIndex) return false;
    if (args.source === 'self' && m.instanceId !== eventArgs.instanceId) return false;
    if (args.filter && !(eventCard && matchesCardFilter(eventCard, args.filter))) return false;
  }
  // "Si un/os monstruo Hada dejan el Campo" / "si se añade un monstruo Hada del Deck a la Mano".
  if ((eventName === 'monstersLeftField' || eventName === 'addedFromDeckToHand') && args.filter && !(eventArgs.cardIds || []).some((id) => matchesCardFilter(getCard(id), args.filter))) return false;
  // "Si un/os monstruo Hada que controles dejan el Campo": only the effect's controller's ones.
  if (eventName === 'monstersLeftField' && args.ownOnly && !(eventArgs.left || []).some((l) => l.ownerIndex === m.controllerIndex && (!args.filter || matchesCardFilter(getCard(l.cardId), args.filter)))) return false;
  // Sunna, Princesa del Sol: "si un monstruo \"Armadura Sunna\" deja el Campo por un efecto de carta de
  // tu oponente" — one of its controller's, moved by the rival's effect (not a battle, not a cost).
  if (eventName === 'monstersLeftField' && args.byOpponentEffect && !(eventArgs.left || []).some((l) => l.ownerIndex === m.controllerIndex && l.byPlayer != null && l.byPlayer !== m.controllerIndex && (!args.filter || matchesCardFilter(getCard(l.cardId), args.filter)))) return false;
  if (eventName === 'involvedInBattle') {
    // Hidra: "cada vez que esta carta batalla con un monstruo con más Atk que ella".
    if (args.selfInvolved || args.againstStronger) {
      const ids = [eventArgs.attackerInstanceId, eventArgs.defenderInstanceId];
      if (!ids.includes(m.instanceId)) return false;
      if (args.againstStronger) {
        const self = getFieldMonster(state, m.instanceId);
        const other = getFieldMonster(state, ids.find((id) => id !== m.instanceId));
        if (!self || !other || getEffectiveStats(other).atk <= getEffectiveStats(self).atk) return false;
      }
    }
    if (args.equippedDefends && eventArgs.defenderInstanceId !== m.equippedTo) return false;
    const involved = [eventArgs.attackerInstanceId, eventArgs.defenderInstanceId].filter((id) => id && !(args.excludeSelf && id === m.instanceId));
    if (!involved.some((id) => { const e = getFieldMonster(state, id); return e && matchesFilter(e, args.filter || {}); })) return false;
  }
  return true;
}

// A card's effect was activated (an Apoyo played, an effect used, a triggered effect run): "cada vez
// que se active el efecto de un Avispa" (Avispa Reina). An effect that only reacts to this event
// doesn't count as an activation itself — two of them would set each other off forever.
function announceEffectActivated(state, instanceId, controllerIndex, effects = []) {
  if (!instanceId || String(instanceId).startsWith('token:')) return;
  if (effects.length && effects.every((e) => e && e.trigger && e.trigger.fn === 'effectActivated')) return;
  fireTrigger(state, 'effectActivated', { instanceId, cardId: cardIdFromInstance(instanceId), controllerIndex });
}

// A card just reached its owner's Cementerio: its "cuando es enviada al Cementerio" effects get to
// fire. `from`: 'field' | 'hand' | 'deck'; `reason`: 'battle' | 'effect' | 'cost' | 'discard' | 'mill'.
function announceSentToGraveyard(state, instanceId, ownerIndex, { from, reason, sacrificed = false } = {}) {
  if (!instanceId || String(instanceId).startsWith('token:')) return;
  fireTrigger(state, 'sentToGraveyard', { instanceId, cardId: cardIdFromInstance(instanceId), ownerIndex, from, reason, sacrificed });
}

// Anillo de Boda: when a player who has its Cementerio effect this turn loses a monster to the rival
// (destroyed or exiled), that rival has to destroy/exile one of their own, picked by themselves.
function answerLoss(state, event, ownerIndex, byPlayer) {
  if (byPlayer === undefined || byPlayer === null || byPlayer === ownerIndex) return;
  const active = (state.mirrors || []).some((m) => m.event === event && m.ownerIndex === ownerIndex && m.expiresTurn === state.turnNumber);
  if (!active) return;
  const own = player(state, byPlayer).field.monsters.filter((m) => m && !m.isToken);
  if (!own.length) return;
  const { describeCandidate } = require('./targets');
  state.pendingTriggerChoices = state.pendingTriggerChoices || [];
  state.pendingTriggerChoices.push({
    kind: 'ownMonster',
    action: event === 'banishedByOpponent' ? 'banish' : 'destroy',
    controllerIndex: byPlayer,
    options: own.map((m) => describeCandidate(state, m.instanceId)),
    prompt: event === 'banishedByOpponent' ? 'Anillo de Boda: elige un monstruo tuyo para exiliarlo' : 'Anillo de Boda: elige un monstruo tuyo para destruirlo',
  });
}

const fromGraveyard = (effect) => !!(effect && (effect.type === 'triggered' || effect.type === 'trigger') && effect.trigger && effect.trigger.args && effect.trigger.args.from === 'graveyard');

// Fires every triggered/trigger effect on the board that matches, in field order (turn player's
// first). Sources are the face-up monsters and face-up Apoyo/Territorio cards on the field — plus the
// card an event is about when it has just left the field ("cuando es enviada al Cementerio",
// "si es destruida"). A negated card's triggers don't fire.
function fireTrigger(state, eventName, eventArgs = {}) {
  // "Cada vez que se sacrifica un \"Orco\"" (Orco Gigante): a sacrifice is also news for every card on the
  // field, not only for the sacrificed card itself.
  if (eventName === 'sentToGraveyard' && eventArgs.sacrificed && eventArgs.cardId) fireTrigger(state, 'monsterSacrificed', { cardId: eventArgs.cardId, ownerIndex: eventArgs.ownerIndex });
  // Every monster destroyed this turn (in battle, by an effect or as a cost), for "por cada X
  // destruido este turno" (Orco Gigante). Tokens aren't cards and don't count.
  if (eventName === 'onMonsterDestroyed' && eventArgs.cardId) {
    if (!state.destroyedThisTurn || state.destroyedThisTurn.turn !== state.turnNumber) state.destroyedThisTurn = { turn: state.turnNumber, cardIds: [] };
    state.destroyedThisTurn.cardIds.push(eventArgs.cardId);
    answerLoss(state, 'destroyedByOpponent', eventArgs.ownerIndex, eventArgs.byPlayer);
  }
  // Read before the flip effects run: what was turned over may not be on the field afterwards.
  const flippedAt = eventName === 'flipped' ? findInstanceLocation(state, eventArgs.instanceId) : null;
  const order = [state.turnPlayer, state.turnPlayer === 0 ? 1 : 0];
  order.forEach((controllerIndex) => {
    const pl = player(state, controllerIndex);
    const sources = [...pl.field.monsters, ...pl.field.support, pl.field.territory].filter((e) => e && !e.isMonsterEquip);
    if ((eventName === 'sentToGraveyard' || eventName === 'onMonsterDestroyed') && eventArgs.ownerIndex === controllerIndex && eventArgs.cardId && !sources.some((s) => s.instanceId === eventArgs.instanceId)) {
      sources.push({ instanceId: eventArgs.instanceId, cardId: eventArgs.cardId, offField: true });
    }
    // Cards whose trigger works from the Cementerio (`trigger.args.from: 'graveyard'` — Catedral de
    // los Goblins: "Al final de tu turno, si esta carta está en el Cementerio...").
    pl.graveyard.forEach((id) => {
      if (sources.some((s) => s.instanceId === id)) return;
      const cardId = cardIdFromInstance(id);
      if ((getCard(cardId).effectCodes || []).some((code) => fromGraveyard(getEffect(code)))) sources.push({ instanceId: id, cardId, offField: true, inGraveyard: true });
    });
    sources.forEach((m) => {
      if (m.faceDown || m.isToken || isNegated(state, m) || hasStatus(state, m.instanceId, FREEZE)) return;
      if (SELF_EVENTS.includes(eventName) && eventArgs.instanceId && m.instanceId !== eventArgs.instanceId) return;
      if (eventName === 'allySummoned' && (eventArgs.faceDown || eventArgs.controllerIndex !== controllerIndex || m.instanceId === eventArgs.instanceId)) return;
      if (eventName === 'opponentSummoned' && eventArgs.controllerIndex === controllerIndex) return;
      if (eventName === 'allyDestroysMonsterInBattle' && eventArgs.controllerIndex !== controllerIndex) return;
      // Hada del Bosque Oscuro: "si se añade un monstruo Hada del Deck a la Mano" (its controller's).
      if (eventName === 'addedFromDeckToHand' && eventArgs.controllerIndex !== controllerIndex) return;
      const card = getCard(m.cardId);
      const codes = m.offField ? (card.effectCodes || []) : effectCodesOf(m);
      codes.forEach((effectId) => {
        const effect = getEffect(effectId);
        if (!effect || (effect.type !== 'triggered' && effect.type !== 'trigger')) return;
        if (!effect.trigger || effect.trigger.fn !== eventName) return;
        if (fromGraveyard(effect) !== !!m.inGraveyard) return;
        if (!triggerAccepts(state, { ...m, controllerIndex }, effect, eventName, eventArgs)) return;
        const ctx = { ...makeCtx(state, controllerIndex, effect, m.instanceId), event: eventArgs };
        if (!checkConditions(ctx, effect.conditions)) return;
        if (effect.oncePerTurn) {
          state.turnLimits = state.turnLimits || {};
          const key = turnLimitKey(state, effect, controllerIndex, m.instanceId);
          if (state.turnLimits[key]) return;
          state.turnLimits[key] = true;
        }
        if ((effect.conditions || []).some((cnd) => cnd.fn === 'oncePerCardOnField')) markCardEffectUsed(ctx);
        runTriggered(state, ctx, effect, card, []);
      });
    });
  });
  if (flippedAt && !String(eventArgs.instanceId).startsWith('token:')) fireTrigger(state, 'allyFlipped', { instanceId: eventArgs.instanceId, cardId: cardIdFromInstance(eventArgs.instanceId), controllerIndex: flippedAt.ownerIndex });
  recomputeContinuous(state);
  checkWin(state);
}

const duelLimitOf = (effect) => (effect.conditions || []).filter((c) => c.fn === 'onceDuelLimit');

// An automatic effect still leaves every real choice to its player (which card its cost takes,
// which alternative, what it searches or targets): with one to make it waits in
// state.pendingTriggerChoices — nothing else can happen until RESOLVE_TRIGGER_CHOICE answers it.
function runTriggered(state, ctx, effect, card, targets) {
  // "Una vez por Match" (Héroe Fénix, Strigoi Desenterrado): with nothing it could act on it isn't
  // used up, and one that waited while another copy used it doesn't happen.
  const duelLimit = duelLimitOf(effect);
  if (duelLimit.length && (!checkConditions(ctx, duelLimit) || hasNoLegalTarget(ctx, effect))) return false;
  // Nor is an optional one with nothing it could act on (the Licántropos' swap, with none left in
  // the Mazo): its cost would be paid for nothing.
  if (effect.optional && hasNoLegalTarget(ctx, effect)) return false;
  // A single-step "una vez por turno" with nothing it could act on (Último Vuelo, no Hada to bring
  // back) doesn't happen, so the turn's use is still there.
  if (effect.oncePerTurn && effect.actions.length === 1 && hasNoLegalTarget(ctx, effect)) {
    if (state.turnLimits) delete state.turnLimits[turnLimitKey(state, effect, ctx.controllerIndex, ctx.sourceInstanceId)];
    return false;
  }
  // An optional effect whose VP cost can't be paid isn't offered (Strigoi Desenterrado).
  if (effect.optional && effect.cost && effect.cost.fn === 'payVP' && player(state, ctx.controllerIndex).vp <= effect.cost.args.amount) return false;
  if (declined(targets)) {
    log(state, `${player(state, ctx.controllerIndex).userId} decide no usar el efecto de ${card.name}.`);
    // Not using it isn't using it up: "una vez por turno" stays available.
    if (effect.oncePerTurn && state.turnLimits) delete state.turnLimits[turnLimitKey(state, effect, ctx.controllerIndex, ctx.sourceInstanceId)];
    return false;
  }
  const costChoice = effect.cost && pendingCostChoice(ctx, effect.cost, targets);
  const costTaken = costPicks(ctx, effect.cost, targets);
  // "Puedes ...": whether to use it at all comes first.
  const choice = pendingOptionalChoice(ctx, effect, targets) || costChoice || pendingEffectChoice(ctx, effect, targets, costTaken);
  if (choice) {
    state.pendingTriggerChoices = state.pendingTriggerChoices || [];
    state.pendingTriggerChoices.push({ kind: 'effect', controllerIndex: ctx.controllerIndex, effectId: effect._id, sourceInstanceId: ctx.sourceInstanceId, event: ctx.event || null, ...asChoice(choice) });
    log(state, `${card.name} espera que elijas para su efecto.`);
    return false;
  }
  if (effect.cost && !payCost(ctx, effect.cost, targets)) {
    log(state, `No se puede pagar el coste de ${card.name}.`);
    return false;
  }
  markDuelLimitUsed(state, ctx.controllerIndex, duelLimit);
  if (stackTriggered(state, ctx, effect, card, targets.filter((t) => !costTaken.includes(t)))) return true;
  log(state, `Se activa el efecto de ${card.name}.`);
  announceEffectActivated(state, ctx.sourceInstanceId, ctx.controllerIndex, [effect]);
  resolveActions({ ...ctx, costPaid: ctx.paidCards || [] }, effect, targets.filter((t) => !costTaken.includes(t)));
  return true;
}

// Rulebook, Apilar: an effect that activates on its own (Matón "cuando destruye un monstruo en
// batalla") is still an activation the rival may answer (Djinni "cuando tu oponente activa el efecto
// de una carta"). When they hold something that could, it goes onto the Pila and they get the
// window; when nothing could, it resolves at once as before. Never while the turn is moving from one
// phase to the next: that can't stop half-way.
function stackTriggered(state, ctx, effect, card, targets) {
  if (state.changingPhase || state.status !== 'active') return false;
  const opp = ctx.controllerIndex === 0 ? 1 : 0;
  const link = { controllerIndex: ctx.controllerIndex, sourceInstanceId: ctx.sourceInstanceId, cardName: card.name, effects: [effect], targets, speed: speedOf(card, effect), costPaid: ctx.paidCards || [], triggered: true, event: ctx.event || null };
  const savedPriority = state.priorityPlayer;
  const savedPass = state.chainLastActionWasPass;
  state.chain.push(link);
  state.priorityPlayer = opp;
  let answerable = false;
  try {
    answerable = require('./engine').canAnswerNow(state, opp);
  } finally {
    state.chain.pop();
    state.priorityPlayer = savedPriority;
    state.chainLastActionWasPass = savedPass;
  }
  if (!answerable) return false;
  addLink(state, link);
  // Added while the Pila is resolving (Matón's battle): resolution stops there for the window.
  if (state.resolvingChain) state.chain[state.chain.length - 1].awaitingResponse = true;
  return true;
}

// Answers the oldest pending choice:
//   kind 'slot'    — where a card lands (Avispa Mutante summoning itself; Íncubo moving), with `slot`;
//   kind 'discard' — which cards the player discards (hand limit, Esqueleto de relámpago);
//   kind 'effect'  — the picks an automatic effect was waiting for (answered round by round: the
//                    client resends every pick so far, and gets the next options until done).
function resolveTriggerChoice(state, controllerIndex, targets, slot = null) {
  const pending = state.pendingTriggerChoices && state.pendingTriggerChoices[0];
  if (!pending) return { ok: false, reason: 'no-pending-choice' };
  if (pending.controllerIndex !== controllerIndex) return { ok: false, reason: 'not-your-choice' };
  const picks = [...new Set((targets || []).filter((t) => t != null))];

  if (pending.kind === 'slot') {
    // A card's placement is checked against the zones free NOW — the board may have changed since
    // the choice was asked (another card landed while it waited).
    const legal = require('./placement').isPlacement(pending) ? require('./placement').freeMonsterSlots(state, pending.controllerIndex, pending.freeing || []) : pending.slots;
    if (!legal.includes(slot)) return { ok: false, reason: 'no-field-space' };
    state.pendingTriggerChoices.shift();
    if (pending.purpose === 'relocate') require('./effects/actions').relocateSelfFromChoice(state, pending, slot);
    else if (pending.purpose === 'equip') require('./effects/extraActions').equipFromChoice(state, pending, slot);
    else if (require('./placement').isPlacement(pending)) require('./placement').finishPlacement(state, pending, slot);
    else require('./summon').finishHandTrigger(state, pending.controllerIndex, pending.sourceInstanceId, getEffect(pending.effectId), slot);
    recomputeContinuous(state);
    checkWin(state);
    require('./placement').settlePlacements(state);
    require('./combat').resumeBattle(state);
    return { ok: true };
  }

  if (pending.kind === 'ownMonster') {
    const chosen = picks.find((id) => pending.options.some((o) => o.instanceId === id) && player(state, controllerIndex).field.monsters.some((m) => m && m.instanceId === id));
    if (!chosen) {
      // The monsters offered may have left meanwhile: with none left there is nothing to do.
      const still = pending.options.filter((o) => player(state, controllerIndex).field.monsters.some((m) => m && m.instanceId === o.instanceId));
      if (still.length) return { ok: false, reason: 'choose-target', options: still, prompt: pending.prompt };
      state.pendingTriggerChoices.shift();
      return { ok: true };
    }
    state.pendingTriggerChoices.shift();
    const ctx = makeCtx(state, controllerIndex, null, null);
    if (pending.action === 'banish') require('./effects/actions').registry.exileTarget(ctx, {}, [chosen]);
    else require('./effects/fieldActions').destroy(ctx, { target: 'selected' }, [chosen]);
    recomputeContinuous(state);
    checkWin(state);
    require('./placement').settlePlacements(state);
    require('./combat').resumeBattle(state);
    return { ok: true };
  }

  // The Reinos' upkeep at the very end of the turn (turns.askTerritoryUpkeep).
  if (pending.kind === 'upkeep') {
    const pick = picks.find((t) => pending.options.some((o) => o.instanceId === t));
    if (!pick) return chooseTarget({ options: pending.options, prompt: pending.prompt });
    state.pendingTriggerChoices.shift();
    require('./turns').resolveTerritoryUpkeep(state, pending, pick);
    recomputeContinuous(state);
    checkWin(state);
    return { ok: true };
  }

  // The materials of a Compilación an effect brings out (extraActions.compileFromExtra).
  if (pending.kind === 'materials') {
    // Whatever else was waiting goes after this compilation: its zone is asked for right away.
    const later = state.pendingTriggerChoices.splice(0).slice(1);
    const choice = require('./effects/extraActions').askMaterials(state, pending, picks);
    if (choice) {
      state.pendingTriggerChoices.push(pending, ...later);
      return chooseTarget(choice);
    }
    state.pendingTriggerChoices.push(...later);
    recomputeContinuous(state);
    checkWin(state);
    require('./placement').settlePlacements(state);
    require('./combat').resumeBattle(state);
    return { ok: true };
  }

  // Attack or defense for a monster just special summoned (placement.askPosition).
  if (pending.kind === 'position') {
    const pick = picks.find((t) => t === 'position:attack' || t === 'position:defense');
    if (!pick) return chooseTarget({ options: pending.options, prompt: pending.prompt });
    state.pendingTriggerChoices.shift();
    require('./placement').setChosenPosition(state, pending, pick);
    recomputeContinuous(state);
    require('./placement').settlePlacements(state);
    require('./combat').resumeBattle(state);
    return { ok: true };
  }

  // Beholder: the rival picks which penalty, then (kind 'ownPick') which of their cards.
  if (pending.kind === 'penalty') {
    const index = picks.map((t) => (typeof t === 'string' && t.startsWith('choice:') ? Number(t.split(':')[1]) : NaN)).find((i) => pending.penalties[i]);
    if (index === undefined) return chooseTarget({ options: pending.options, prompt: pending.prompt });
    state.pendingTriggerChoices.shift();
    require('./effects/actions').applyPenalty(state, controllerIndex, pending.penalties[index]);
    recomputeContinuous(state);
    checkWin(state);
    require('./placement').settlePlacements(state);
    require('./combat').resumeBattle(state);
    return { ok: true };
  }

  if (pending.kind === 'ownPick') {
    const { PENALTY_POOLS, payPenalty } = require('./effects/actions');
    const pool = PENALTY_POOLS[pending.action](player(state, controllerIndex));
    const still = pending.options.filter((o) => pool.includes(o.instanceId));
    const chosen = picks.filter((id) => still.some((o) => o.instanceId === id));
    const need = Math.min(pending.count, still.length);
    if (chosen.length < need) return chooseTarget({ options: still.filter((o) => !chosen.includes(o.instanceId)), prompt: pending.prompt });
    state.pendingTriggerChoices.shift();
    payPenalty(state, controllerIndex, pending.action, chosen.slice(0, need));
    recomputeContinuous(state);
    checkWin(state);
    require('./placement').settlePlacements(state);
    require('./combat').resumeBattle(state);
    return { ok: true };
  }

  if (pending.kind === 'discard') {
    const pl = player(state, controllerIndex);
    const chosen = picks.filter((id) => pl.hand.includes(id));
    const need = Math.min(pending.count, pl.hand.length);
    if (chosen.length < need) return { ok: false, reason: 'choose-target', options: describeHand(state, controllerIndex, chosen), prompt: pending.prompt };
    state.pendingTriggerChoices.shift();
    chosen.slice(0, need).forEach((id) => require('./zones').moveToZone(state, id, 'graveyard'));
    log(state, `${pl.userId} descarta ${need} carta(s).`);
    chosen.slice(0, need).forEach((id) => announceSentToGraveyard(state, id, controllerIndex, { from: 'hand', reason: 'discard' }));
    recomputeContinuous(state);
    require('./placement').settlePlacements(state);
    require('./combat').resumeBattle(state);
    return { ok: true };
  }

  const effect = getEffect(pending.effectId);
  const card = getCard(cardIdFromInstance(pending.sourceInstanceId));
  // A monster negated while its effect waited for the picks (Espectro arrived) doesn't use it.
  const waiting = getFieldMonster(state, pending.sourceInstanceId);
  if (waiting && isNegated(state, waiting)) {
    state.pendingTriggerChoices.shift();
    log(state, `El efecto de ${card.name} está negado.`);
    require('./placement').settlePlacements(state);
    require('./combat').resumeBattle(state);
    return { ok: true };
  }
  const ctx = { ...makeCtx(state, pending.controllerIndex, effect, pending.sourceInstanceId), event: pending.event };
  // "Una vez por Match", used by another copy while this one waited.
  if (!checkConditions(ctx, duelLimitOf(effect))) {
    state.pendingTriggerChoices.shift();
    log(state, `El efecto de ${card.name} ya se usó en esta partida.`);
    require('./placement').settlePlacements(state);
    require('./combat').resumeBattle(state);
    return { ok: true };
  }
  const costChoice = !declined(picks) && effect.cost && pendingCostChoice(ctx, effect.cost, picks);
  const costTaken = costPicks(ctx, effect.cost, picks);
  const choice = !declined(picks) && (pendingOptionalChoice(ctx, effect, picks) || costChoice || pendingEffectChoice(ctx, effect, picks, costTaken));
  if (choice) return chooseTarget(choice);
  state.pendingTriggerChoices.shift();
  runTriggered(state, ctx, effect, card, picks);
  recomputeContinuous(state);
  checkWin(state);
  // A battle a flip effect's pick had paused goes on to its damage step.
  require('./placement').settlePlacements(state);
  require('./combat').resumeBattle(state);
  return { ok: true };
}

function describeHand(state, playerIndex, exclude = []) {
  return player(state, playerIndex).hand.filter((id) => !exclude.includes(id)).map((id) => {
    const card = getCard(cardIdFromInstance(id));
    return { instanceId: id, cardId: card._id.toString(), name: card.name, image: card.image };
  });
}

// Continuous effects aren't stored as applied deltas — every mutation we recompute them fresh
// from current field state, which avoids "forgot to remove the buff" bugs entirely. That includes
// every flag a continuous effect can set, reset here first.
// Monsters that left the field since the last check (zones.moveToZone queues them), announced
// together — "si un/os monstruo Hada dejan el Campo" fires once for a batch.
function flushLeftField(state) {
  let guard = 0;
  while (state.leftField && state.leftField.length && !state.flushingLeftField && guard++ < 5) {
    const left = state.leftField;
    state.leftField = [];
    state.flushingLeftField = true;
    try {
      fireTrigger(state, 'monstersLeftField', { cardIds: left.map((l) => l.cardId), left });
    } finally {
      state.flushingLeftField = false;
    }
  }
}

function recomputeContinuous(state) {
  flushLeftField(state);
  releaseCorrosion(state);
  state.players.forEach((pl) => {
    pl.cantLose = false;
    pl.attacksOnlyOnStrongest = false;
    pl.cantWin = false;
    pl.activationTax = 0;
    pl.onlyOwnTurn = false;
    pl.costReductions = [];
    pl.handOnOpponentTurn = [];
    pl.field.monsters.filter(Boolean).forEach((m) => {
      resetTempMods(m);
      addTempMod(m, poisonDebuff(state, m.instanceId), 'Veneno', 'status');
      m.cannotBeDestroyedByBattle = false;
      m.cannotBeDestroyedByEffects = false;
      m.cannotBeExiledByEffects = false;
      m.immuneToOpponentEffects = false;
      m.negatedByContinuous = false;
      m.canAttackDirectly = false;
      m.extraAttacksContinuous = 0;
      m.untargetable = false;
      m.gainsAllTypes = false;
      m.equipLimit = 0;
      m.immuneAttributes = null;
      m.untargetableBy = null;
      m.doublesPositiveMods = false;
      m.doublesNegativeMods = false;
      m.effectsLost = false;
      m.continuousAbilities = [];
      m.forcedAttack = false;
      m.statOverride = null;
      m.cannotAttack = false;
      m.noBattleDamage = false;
    });
    [...pl.field.support, pl.field.territory].filter(Boolean).forEach((s) => {
      s.negatedByContinuous = false;
      s.cannotBeDestroyedByEffects = false;
      s.cannotBeExiledByEffects = false;
      // Mimeto left the field: the Soporte it kept face-down can be turned over again.
      if (s.flipLockedBy && !getFieldMonster(state, s.flipLockedBy)) delete s.flipLockedBy;
    });
  });
  applyTimedBuffs(state);
  // Two passes: first the effects that take others' effects away (Fuegos Fatuos, Seraphine, Sello
  // Temporal...), then the rest — skipping every card that has lost its effects, so a negated
  // Dríada stops buffing itself. Espectro only stops activations: it doesn't count here.
  const NEGATING = ['disableEffects', 'negateEffect', 'negateEffects'];
  const negates = (effect) => (effect.actions || []).some((a) => NEGATING.includes(a.fn));
  const lostEffects = (entry) => entry.effectsLost || (state.negations || []).some((n) => n.targetInstanceId === entry.instanceId && (n.expiresTurn === null || n.expiresTurn >= state.turnNumber));
  [true, false].forEach((negatingPass) => state.players.forEach((pl, controllerIndex) => {
    [...pl.field.monsters, ...pl.field.support, pl.field.territory].filter(Boolean).forEach((entry) => {
      if (entry.faceDown || entry.isToken || hasStatus(state, entry.instanceId, FREEZE)) return;
      if (lostEffects(entry)) return;
      effectCodesOf(entry).forEach((effectId) => {
        const effect = getEffect(effectId);
        if (!effect || effect.type !== 'continuous') return;
        // A monster equipped as an Equipo (Carnívora's prey, a Familiar Mágico) keeps only what it
        // gives the monster it's equipped to.
        if (entry.isMonsterEquip && !(effect.trigger && effect.trigger.fn === 'whileEquipped')) return;
        if (negates(effect) !== negatingPass) return;
        // An Equipo card's effect only runs for the monster it's equipped to; with none (or that
        // monster gone) it does nothing until the field-leave cleanup sends the card to the graveyard.
        const isEquip = effect.trigger && effect.trigger.fn === 'whileEquipped';
        if (isEquip && !getFieldMonster(state, entry.equippedTo)) return;
        const ctx = makeCtx(state, controllerIndex, effect, entry.instanceId);
        if (!checkConditions(ctx, effect.conditions)) return;
        resolveActions(ctx, effect, isEquip ? [entry.equippedTo] : []);
      });
    });
  }));
  // Mantícora: every gain (its side's Bestias) or loss (the rival's monsters) the monster carries
  // counts twice.
  state.players.forEach((pl) => pl.field.monsters.filter(Boolean).forEach((m) => {
    if (!m.doublesPositiveMods && !m.doublesNegativeMods) return;
    const mods = [...(m.statMods || []), ...(m.permanentMods || [])];
    const sum = (k, keep) => mods.reduce((s, mod) => s + (keep(mod[k] || 0) ? mod[k] : 0), 0);
    const double = (keep) => addTempMod(m, { atk: sum('atk', keep), def: sum('def', keep) }, 'Mantícora (doble)');
    if (m.doublesPositiveMods) double((v) => v > 0);
    if (m.doublesNegativeMods) double((v) => v < 0);
  }));
  // "El Atk de esta carta se convierte en X hasta el final del turno" wins over every other change.
  state.players.forEach((pl) => pl.field.monsters.filter(Boolean).forEach((m) => {
    if (!m.atkOverride) return;
    m.tempBuff.atk = m.atkOverride.value - m.baseAtk;
    m.statMods.push({ source: m.atkOverride.source || 'Efecto', atk: 0, def: 0, kind: 'set', value: m.atkOverride.value });
  }));
  // "Pasan a tener 0 de Atk y Vida" (Solar): set by a continuous effect, after everything else.
  state.players.forEach((pl) => pl.field.monsters.filter(Boolean).forEach((m) => {
    const o = m.statOverride;
    if (!o) return;
    if (o.atk != null) m.tempBuff.atk = o.atk - m.baseAtk;
    if (o.def != null) m.tempBuff.def = o.def - m.baseDef;
    m.statMods.push({ source: o.source || 'Efecto', atk: 0, def: 0, kind: 'set', value: o.atk ?? o.def });
  }));
  const { canStillAttack } = require('./combat');
  state.players.forEach((pl) => pl.field.monsters.filter(Boolean).forEach((m) => { m.hasAttacked = !canStillAttack(state, m); }));
}

// "Hasta el final del turno" buffs, kept on the state and dropped when that turn is over.
function applyTimedBuffs(state) {
  (state.timedBuffs || []).forEach(({ ids, buff, source }) => {
    state.players.flatMap((p) => p.field.monsters).filter((m) => m && ids.includes(m.instanceId)).forEach((m) => {
      addTempMod(m, buff, source || 'Efecto', 'turn');
    });
  });
}

// Everything that lasts "until the end of the turn" goes away as a turn ends (called before the
// turn number moves on).
function expireTimedBuffs(state) {
  state.timedBuffs = (state.timedBuffs || []).filter((b) => b.expiresTurn > state.turnNumber);
  state.players.forEach((pl) => pl.field.monsters.filter(Boolean).forEach((m) => {
    if (m.atkOverride && m.atkOverride.expiresTurn <= state.turnNumber) delete m.atkOverride;
    if (m.nameOverride && m.nameOverride.expiresTurn <= state.turnNumber) delete m.nameOverride;
    if (m.abilities) m.abilities = m.abilities.filter((a) => a.expiresTurn === null || a.expiresTurn > state.turnNumber);
  }));
}

// Rulebook, Corrosión: zones stop being corroded once the monster that corroded them leaves the
// field or is no longer face-up.
function releaseCorrosion(state) {
  state.players.forEach((pl) => {
    if (!pl.corrosion || !pl.corrosion.length) return;
    pl.corrosion = pl.corrosion.filter((c) => {
      const src = state.players.flatMap((p) => p.field.monsters).find((m) => m && m.instanceId === c.sourceInstanceId);
      return src && !src.faceDown;
    });
  });
}

// "Si se usa como material para una Compilación Insecto/Agua/Hada": the trigger's args narrow which
// compiled monsters count (by family, breed or attribute; the old key `compiledType`/`compiledFamily`
// means family).
function compiledMatches(compiledCard, args = {}) {
  const family = args.family || args.compiledType || args.compiledFamily;
  if (family && !sameWord(compiledCard.family, family)) return false;
  if (args.breed && !sameWord(compiledCard.breed, args.breed)) return false;
  if (args.attribute && !sameWord(compiledCard.attribute, args.attribute)) return false;
  return true;
}

const MATERIAL_TRIGGERS = ['usedAsMaterial', 'usedAsCompileMaterial', 'usedAsFusionMaterial'];

// "Ser usado como material de un monstruo compilado": each material card's own trigger effect
// fires when it is used for a compilation. The status/effects it applies come from a compiled
// monster, so they get the compiled-monster duration. `materialCounters` are the counters each
// material had on the field (Aporreador/Balista pass their Engranajes on).
function fireMaterialTriggers(state, controllerIndex, materialIds, compiledInstanceId, materialCounters = {}) {
  materialIds.forEach((id) => {
    if (id.startsWith('token:')) return;
    const card = getCard(cardIdFromInstance(id));
    (card.effectCodes || []).forEach((effectId) => {
      const effect = getEffect(effectId);
      if (!effect || (effect.type !== 'triggered' && effect.type !== 'trigger')) return;
      if (!effect.trigger || !MATERIAL_TRIGGERS.includes(effect.trigger.fn)) return;
      if (!compiledMatches(getCard(cardIdFromInstance(compiledInstanceId)), effect.trigger.args)) return;
      const ctx = { ...makeCtx(state, controllerIndex, effect, id), fromCompiled: true, event: { compiledInstanceId }, materialCounters: materialCounters[id] || {} };
      if (!checkConditions(ctx, effect.conditions)) return;
      runTriggered(state, ctx, effect, card, []);
    });
  });
  recomputeContinuous(state);
  checkWin(state);
}

function getEffectiveStats(monsterEntry) {
  const buff = monsterEntry.tempBuff || { atk: 0, def: 0 };
  return {
    atk: Math.max(0, monsterEntry.baseAtk + buff.atk),
    def: Math.max(0, monsterEntry.baseDef + buff.def),
  };
}

module.exports = { answerLoss, announceEffectActivated, announceSentToGraveyard, isOwnActivation, activateEffect, resolveActions, fireTrigger, resolveTriggerChoice, expireTimedBuffs, fireMaterialTriggers, recomputeContinuous, getEffectiveStats, requiredZoneFor, locationIsInZone, violatesUnique, runTriggered, describeHand, effectIdsAt, fieldEntryAt };

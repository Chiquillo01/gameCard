// Actions that pick and remove/move cards on the board. When the effect's text has the player
// select ("selecciona", "un monstruo enemigo"), the step has a pool (targets.js) and gets exactly
// the player's picks; otherwise they resolve the effect's own rule ("destroy all monsters", "a
// random monster" -> random, ...). Registered over the older, simpler versions in actions.js.
const { getCard } = require('../cardIndex');
const { player, opponentIndex, moveToZone, placeMonster, removeFromZone, findEmptySlot, corrodedSlots, log } = require('../zones');
const { matchesFilter, matchesCardFilter } = require('../filters');
const { cardIdFromInstance } = require('../deckUtils');
const { logStatChange, ctxSource, addPermanentMod } = require('../statMods');

// A protected card ignores destroy/exile effects that come from the opponent's cards, and nothing
// can affect a card that is immune to the effect's source (targets.js canAffect).
function isProtectedFrom(entry, ownerIndex, ctx) {
  if (!require('../targets').canAffect(ctx, entry)) return true;
  return !!entry.immuneToOpponentEffects && ownerIndex !== ctx.controllerIndex;
}

// What a monster counted as on the field, kept for events about it once it has left.
function entrySnapshot({ instanceId, cardId, isToken, tokenDef, position, breedOverride, familyOverride, nameOverride, gainsAllTypes }) {
  return { instanceId, cardId, isToken, tokenDef, position, breedOverride, familyOverride, nameOverride, gainsAllTypes };
}

// Cards an effect just added to `controllerIndex`'s hand (a search, a dig, an effect's draw, a stolen
// card — not one merely returned to it): Señora del Gremio can take one.
function announceAddedToHand(state, controllerIndex, instanceIds) {
  const added = instanceIds.filter((id) => player(state, controllerIndex).hand.includes(id));
  if (added.length) require('../effectEngine').fireTrigger(state, 'cardsAddedToHand', { controllerIndex, instanceIds: added });
}

function fieldEntries(ctx, side, zone) {
  const rows = [];
  const push = (idx, list, kind) => list.filter(Boolean).forEach((entry) => rows.push({ entry, ownerIndex: idx, kind }));
  [0, 1].forEach((idx) => {
    if (side === 'self' && idx !== ctx.controllerIndex) return;
    if (side === 'opponent' && idx !== opponentIndex(ctx.controllerIndex)) return;
    const pl = player(ctx.state, idx);
    if (zone === 'monster' || zone === 'any') push(idx, pl.field.monsters, 'monster');
    if (zone === 'support' || zone === 'any') push(idx, [...pl.field.support, pl.field.territory], 'support');
  });
  return rows;
}

function rowMatches(row, args) {
  const { entry } = row;
  if ((args.faceUp || (args.filter && args.filter.faceUp)) && entry.faceDown) return false;
  if ((args.faceDown || (args.filter && args.filter.faceDown)) && !entry.faceDown) return false;
  if (args.filter && args.filter.atkDiffersFromOriginal && !(row.kind === 'monster' && matchesFilter(entry, { atkDiffersFromOriginal: true }))) return false;
  if (args.filter && Object.values(args.filter).some((v) => v !== undefined && v !== null && v !== '' && v !== true && v !== false)) {
    if (entry.isToken && row.kind !== 'monster') return false;
    if (row.kind === 'monster' ? !matchesFilter(entry, args.filter) : !matchesCardFilter(getCard(entry.cardId), args.filter)) return false;
  }
  if (args.maxDef != null && row.kind === 'monster' && (entry.baseDef + ((entry.tempBuff || {}).def || 0)) > args.maxDef) return false;
  return true;
}

function pickRows(rows, args) {
  const power = (r) => (r.entry.baseAtk || 0) + ((r.entry.tempBuff || {}).atk || 0);
  const sorted = [...rows];
  if (args.pick === 'random') sorted.sort(() => Math.random() - 0.5);
  else if (args.pick === 'weakest') sorted.sort((a, b) => power(a) - power(b));
  else if (args.pick === 'strongest') sorted.sort((a, b) => power(b) - power(a));
  return sorted.slice(0, args.count || 1);
}

// A card destroyed by an effect: to its owner's Cementerio, then "cuando es enviada al Cementerio"
// and "cuando es destruido por efecto de una carta" (Gárgola, Pez Leviatán) fire.
function sendToGraveyard(ctx, row) {
  const { entry, ownerIndex } = row;
  const card = entry.isToken ? null : getCard(entry.cardId);
  const wasMonster = row.kind !== 'support' && !!player(ctx.state, ownerIndex).field.monsters.includes(entry);
  // Its Atk as it left, and the card whose effect destroyed it (Noche Eterna).
  const atk = wasMonster && !entry.isToken ? require('../effectEngine').getEffectiveStats(entry).atk : 0;
  const bySourceCardId = ctx.sourceInstanceId && !String(ctx.sourceInstanceId).startsWith('token:') ? cardIdFromInstance(ctx.sourceInstanceId) : null;
  if (entry.isToken) {
    const pl = player(ctx.state, ownerIndex);
    const i = pl.field.monsters.indexOf(entry);
    if (i !== -1) pl.field.monsters[i] = null;
  } else {
    moveToZone(ctx.state, entry.instanceId, 'graveyard');
  }
  log(ctx.state, `${card ? card.name : 'Una ficha'} es destruida.`);
  if (!entry.isToken) {
    const { fireTrigger } = require('../effectEngine');
    fireTrigger(ctx.state, 'sentToGraveyard', { instanceId: entry.instanceId, cardId: entry.cardId, ownerIndex, from: 'field', reason: 'effect' });
    if (wasMonster) fireTrigger(ctx.state, 'onMonsterDestroyed', { instanceId: entry.instanceId, cardId: entry.cardId, ownerIndex, reason: 'effect', byPlayer: ctx.controllerIndex, atk, bySourceCardId, controlledBy: ownerIndex, victim: entrySnapshot(entry) });
  }
}

// destroy: the player's picks when the step is a "selecciona" one (the only ones there are when
// there was nothing to choose between), else `count` cards matching side/zone/filter per `pick`.
// Remembers how many were destroyed in ctx.destroyedCount for a following "y si lo haces" step.
function destroy(ctx, args, targets) {
  ctx.destroyedCount = 0;
  ctx.destroyedAtk = 0;
  let rows;
  // "Destrúyela": this very card (Orco Berserker).
  if (args.target === 'self') targets = [ctx.sourceInstanceId];
  // "Destruye al monstruo atacado" (Perro de la Muerte): the one in the battle that set it off.
  if (args.target === 'defender') targets = [ctx.event && ctx.event.defenderInstanceId].filter(Boolean);
  if (args.target === 'defender' && !targets.length) return;
  if (Array.isArray(targets) && require('../targets').stepPool(ctx, { fn: 'destroy', args })) {
    rows = fieldEntries(ctx, 'any', 'any').filter((r) => targets.includes(r.entry.instanceId));
  } else if (targets && targets.length && targets.every((t) => typeof t === 'string')) {
    rows = fieldEntries(ctx, 'any', 'any').filter((r) => targets.includes(r.entry.instanceId));
  } else {
    const own = ctx.effect && ctx.effect.targetSelector === 'ownFieldMonster';
    const side = args.side || (own ? 'self' : args.target === 'opponentMonster' || args.target === 'opponentField' ? 'opponent' : 'any');
    const wantsSupport = args.target === 'support' || (args.filter && /^(apoyo|support|soporte)$/i.test(args.filter.category || ''));
    const zone = args.zone && args.zone !== 'field' ? args.zone : wantsSupport ? 'support' : 'monster';
    const all = args.target === 'allMonsters';
    const wantSelf = args.excludeSelf !== false && !all;
    const filter = wantsSupport && args.filter ? { ...args.filter, category: undefined } : args.filter;
    rows = fieldEntries(ctx, side, zone).filter((r) => rowMatches(r, { ...args, filter }) && !(wantSelf && r.entry.instanceId === ctx.sourceInstanceId));
    if (args.lessAtkThanSelf) {
      const self = player(ctx.state, ctx.controllerIndex).field.monsters.find((m) => m && m.instanceId === ctx.sourceInstanceId);
      const { getEffectiveStats } = require('../effectEngine');
      const mine = self ? getEffectiveStats(self).atk : 0;
      rows = rows.filter((r) => r.kind === 'monster' && r.entry.instanceId !== ctx.sourceInstanceId && getEffectiveStats(r.entry).atk < mine);
    }
    // With nothing chosen and no side given, go for the rival's cards first.
    // ("Todos los monstruos" means both sides.)
    // ("Todos los monstruos" means both sides, and so does "la carta con mayor Atk del Campo".)
    if (!all && !args.wholeField && side === 'any' && rows.some((r) => r.ownerIndex !== ctx.controllerIndex)) rows = rows.filter((r) => r.ownerIndex !== ctx.controllerIndex);
    rows = pickRows(rows, { pick: own ? 'weakest' : 'strongest', ...args, count: all ? 999 : args.count });
  }
  rows.forEach((row) => {
    if (isProtectedFrom(row.entry, row.ownerIndex, ctx)) {
      log(ctx.state, 'Un monstruo protegido ignora el efecto.');
      return;
    }
    if (row.entry.cannotBeDestroyedByEffects || require('../combat').hasAbility(row.entry, 'effectDestructionImmune')) {
      log(ctx.state, `${row.entry.isToken ? row.entry.tokenDef.name : getCard(row.entry.cardId).name} no puede ser destruido por efectos de cartas.`);
      return;
    }
    const slot = row.kind === 'monster' ? player(ctx.state, row.ownerIndex).field.monsters.indexOf(row.entry) : -1;
    if (row.kind === 'monster') ctx.destroyedAtk += require('../effectEngine').getEffectiveStats(row.entry).atk;
    sendToGraveyard(ctx, row);
    ctx.destroyedCount += 1;
    // Sombra: "invoca una Ficha Sombra por cada monstruo destruido, en la zona donde fue destruido".
    if (args.replaceWithToken && slot !== -1 && player(ctx.state, row.ownerIndex).field.monsters[slot] === null) {
      player(ctx.state, row.ownerIndex).field.monsters[slot] = require('../placement').tokenEntry(ctx.state, args.replaceWithToken);
      log(ctx.state, `Aparece una ficha ${args.replaceWithToken.name} en su lugar.`);
      require('../placement').askPosition(ctx.state, row.ownerIndex, player(ctx.state, row.ownerIndex).field.monsters[slot].instanceId);
    }
  });
}

// "Y si lo haces, esta carta gana +X Atk y Vida": a permanent gain, optionally only when the
// previous step destroyed something.
function growSelf(ctx, args) {
  if (args.ifPreviousSucceeded && !(ctx.destroyedCount > 0)) return;
  const entry = player(ctx.state, ctx.controllerIndex).field.monsters.find((m) => m && m.instanceId === ctx.sourceInstanceId);
  if (!entry) return;
  // "Gana N por cada monstruo destruido por este efecto" (Tarasca).
  const times = args.perDestroyed ? ctx.destroyedCount || 0 : 1;
  if (!times) return;
  const delta = { atk: (args.atk || 0) * times, def: (args.def || 0) * times };
  addPermanentMod(entry, delta, ctxSource(ctx));
  logStatChange(ctx, entry.instanceId, delta);
}

// Takes control of an opponent's monster (the picked one, else the strongest), optionally changing
// its breed and destroying the rest of that player's monsters.
function takeControl(ctx, args, targets) {
  const oppIdx = opponentIndex(ctx.controllerIndex);
  const opp = player(ctx.state, oppIdx);
  const candidates = opp.field.monsters.filter(Boolean);
  const chosen = (targets && targets.length && candidates.find((m) => targets.includes(m.instanceId)))
    || pickRows(candidates.map((entry) => ({ entry })), { pick: 'strongest', count: 1 }).map((r) => r.entry)[0];
  if (!chosen) return;
  const { requestPlacement, freeMonsterSlots } = require('../placement');
  if (!freeMonsterSlots(ctx.state, ctx.controllerIndex).length) {
    log(ctx.state, 'No hay espacio para tomar el control del monstruo.');
    return;
  }
  // The player picks the zone it goes to (placement.js moves it, turns it into a Ladrón and
  // destroys the rest of that side once it's there).
  requestPlacement(ctx.state, {
    purpose: 'takeControl',
    controllerIndex: ctx.controllerIndex,
    instanceId: chosen.instanceId,
    sourceInstanceId: chosen.instanceId,
    changeBreed: args.changeBreed || null,
    destroyOthers: !!args.destroyOthers,
    // "Toma su control hasta el final del turno" (Sorina): turns.returnControl gives it back.
    untilEndOfTurn: args.duration === 'endOfTurn',
    // "...y equipa esta carta a ese monstruo" (Armadura Animada).
    equipSource: args.equipSelf ? ctx.sourceInstanceId : null,
    prompt: `Elige dónde colocas ${chosen.isToken ? chosen.tokenDef.name : getCard(chosen.cardId).name}`,
  });
}

// --- Search actions: "añade a tu Mano X del Mazo/Cementerio/Exilio" --------------------------
// Every search-style action step funnels through here, so the candidates offered to the player
// (searchCandidates, below) and the cards an activation actually moves can never drift apart.

// Normalizes the handful of search-action shapes the effect data uses into one { filter, zones, count }.
function normalizeSearchArgs(fn, args = {}) {
  if (fn === 'searchDeck') return { filter: args.filter || { attribute: args.attribute, breed: args.breed, family: args.family }, zones: ['deck'], count: args.count || 1 };
  if (fn === 'searchFromDeck') return { filter: args, zones: ['deck'], count: 1 };
  if (fn === 'addCardToHandFromGraveyard') return { filter: args.filter || args, zones: ['graveyard'], count: args.count || 1 };
  if (fn === 'recoverCardsToHand') {
    const zones = (Array.isArray(args.scope) ? args.scope : [args.scope || 'graveyard']).map((z) => (z === 'banished' ? 'banished' : 'graveyard'));
    return { filter: args.filter || { breed: args.breed, family: args.family }, zones, count: args.count || 1 };
  }
  // addCardToHandFromDeck (the default/most general one)
  const zones = (Array.isArray(args.scope) ? args.scope : [args.scope || 'deck']).map((z) => (z === 'banished' ? 'banished' : z === 'graveyard' ? 'graveyard' : 'deck'));
  return { filter: args.filter || { breed: args.breed, family: args.family, name: args.name, attribute: args.attribute, nameContains: args.nameContains }, zones, count: args.count || 1 };
}

// Every card instance a search step could legally pick right now — what the player gets to choose
// from, and also what a plain automatic resolution (no choice offered) falls back to.
// `excludeAttributesOf` (Licántropo Zombie: "con diferente atributo a los monstruos Licántropo que
// tengas en Cementerio") drops candidates sharing an attribute with those cards.
// `notNamedLikeEvent`: "con distinto nombre" to the card the effect reacts to (Guarida del Gremio).
function searchCandidates(state, controllerIndex, fn, args, ctx = null) {
  const pl = player(state, controllerIndex);
  const { filter, zones } = normalizeSearchArgs(fn, args);
  let taken = [];
  if (args.excludeAttributesOf) {
    const ex = args.excludeAttributesOf;
    taken = (pl[ex.zone || 'graveyard'] || []).map((id) => getCard(cardIdFromInstance(id))).filter((c) => matchesCardFilter(c, ex.filter || {})).map((c) => c.attribute);
  }
  // Refuerzos: "un monstruo que comparta atributo con un monstruo que tengas en Campo".
  const fieldAttributes = filter.matchAttributeWithFieldMonster
    ? pl.field.monsters.filter((m) => m && !m.faceDown).map((m) => (m.isToken ? m.tokenDef.attribute : getCard(m.cardId).attribute))
    : null;
  // Armadura Sunna, Líquida: "con nombre distinto a las que tienes en Cementerio".
  const graveNames = args.notNamedLikeGraveyard ? pl.graveyard.map((id) => getCard(cardIdFromInstance(id)).name) : [];
  if (args.notNamedLikeEvent && ctx && ctx.event && ctx.event.cardId) graveNames.push(getCard(ctx.event.cardId).name);
  // Pecera de Cristal: "una copia" of a card its player has in the Cementerio.
  const copiesOf = args.namedLikeGraveyard ? pl.graveyard.map((id) => getCard(cardIdFromInstance(id)).name) : null;
  const ids = [];
  zones.forEach((zone) => pl[zone].forEach((id) => {
    if (copiesOf && !copiesOf.includes(getCard(cardIdFromInstance(id)).name)) return;
    if (graveNames.includes(getCard(cardIdFromInstance(id)).name)) return;
    const card = getCard(cardIdFromInstance(id));
    // A Compilación never goes to the hand (it lives in the Mazo-C), so a search can't offer one.
    if (card.category === 'fusion') return;
    if (!matchesCardFilter(card, filter, zone) || taken.includes(card.attribute)) return;
    if (fieldAttributes && !(['monster', 'fusion'].includes(card.category) && fieldAttributes.includes(card.attribute))) return;
    ids.push(id);
  }));
  return ids;
}

// Moves the player's chosen `targets` to hand; with none given (called outside the usual pick
// flow) falls back to the first legal matches.
// How many cards a search step takes. Bibliotecaria: "y si es invocada por el efecto de
// \"Bibliotecario\" puedes añadir dos en su lugar" (`countIfSummonedBy`).
function searchCount(ctx, fn, args) {
  const by = args.countIfSummonedBy;
  const source = ctx && ctx.event && ctx.event.bySourceCardId;
  if (by && source && matchesCardFilter(getCard(source), by.filter || {})) return by.count;
  return normalizeSearchArgs(fn, args).count;
}

function runSearch(ctx, fn, args, targets) {
  const pl = player(ctx.state, ctx.controllerIndex);
  const { filter, zones } = normalizeSearchArgs(fn, args);
  const count = searchCount(ctx, fn, args);
  const candidates = searchCandidates(ctx.state, ctx.controllerIndex, fn, args, ctx);
  const names = new Set();
  const nameOf = (id) => getCard(cardIdFromInstance(id)).name;
  const picked = (targets && targets.length ? targets.filter((id) => candidates.includes(id)) : candidates)
    // "Con distinto nombre" (Reina Arpía).
    .filter((id) => !args.distinctNames || (!names.has(nameOf(id)) && names.add(nameOf(id))))
    .slice(0, count);
  const moved = [];
  const movedFrom = {};
  picked.forEach((id) => {
    const zone = zones.find((z) => pl[z].includes(id));
    if (!zone || !matchesCardFilter(getCard(cardIdFromInstance(id)), filter, zone)) return;
    pl[zone] = pl[zone].filter((x) => x !== id);
    pl.hand.push(id);
    moved.push(id);
    movedFrom[id] = zone;
  });
  log(ctx.state, `${pl.userId} añade ${moved.length} carta(s) a la mano.`);
  // "..., y si lo haces, X" (Reina Arpía): a following conditionalOn step runs only if something came.
  ctx.previousSucceeded = moved.length > 0;
  // Rulebook, Avispa Mutante: "Si es añadida a tu Mano desde el Mazo o Cementerio, invocarlo
  // inmediatamente de forma especial." — every search lands cards from one of those two zones.
  const { fireHandTrigger } = require('../summon');
  moved.forEach((id) => fireHandTrigger(ctx.state, 'addedToHand', id, ctx.controllerIndex));
  // Viaje de Unión: "si tu oponente añade cartas de su Mazo a su Mano, roba".
  if (moved.length && zones.includes('deck')) require('../draw').runMirrors(ctx.state, 'search', ctx.controllerIndex, moved.length);
  const fromDeck = moved.filter((id) => movedFrom[id] === 'deck');
  if (fromDeck.length) require('../effectEngine').fireTrigger(ctx.state, 'addedFromDeckToHand', { controllerIndex: ctx.controllerIndex, cardIds: fromDeck.map(cardIdFromInstance) });
  announceAddedToHand(ctx.state, ctx.controllerIndex, moved);
}

const addCardToHandFromDeck = (ctx, args, targets) => runSearch(ctx, 'addCardToHandFromDeck', args, targets);
const recoverCardsToHand = (ctx, args, targets) => runSearch(ctx, 'recoverCardsToHand', args, targets);
const searchDeck = (ctx, args, targets) => runSearch(ctx, 'searchDeck', args, targets);
const searchFromDeck = (ctx, args, targets) => runSearch(ctx, 'searchFromDeck', args, targets);
const addCardToHandFromGraveyard = (ctx, args, targets) => runSearch(ctx, 'addCardToHandFromGraveyard', args, targets);

const SEARCH_FNS = ['addCardToHandFromDeck', 'recoverCardsToHand', 'searchDeck', 'searchFromDeck', 'addCardToHandFromGraveyard'];

// --- Summoning by a card's effect ("invoca del Mazo/Cementerio/Mano un X") ----------------------
// Every one of these brings out exactly the cards the player picked (targets.js pools them), then
// announces the summon like any other — so its "en invocación" effects fire — and marks it as a
// summon *by an effect*, which "cuando es invocado por el efecto de un Licano" cards react to.
function summonByEffect(ctx, instanceId, { position = 'attack', positionFixed = false, faceDown = false, ownerIndex = ctx.controllerIndex } = {}) {
  const { requestPlacement, freeMonsterSlots } = require('../placement');
  const card = getCard(cardIdFromInstance(instanceId));
  if (!require('../summon').summonRequirementsMet(ctx.state, ownerIndex, instanceId, card)) {
    log(ctx.state, `No se cumple lo que ${card.name} necesita para ser invocada.`);
    return false;
  }
  if (!require('../cardIndex').maySummon(card, ctx.sourceInstanceId)) {
    log(ctx.state, `${getCard(cardIdFromInstance(instanceId)).name} no puede ser invocada por este efecto.`);
    return false;
  }
  if (!freeMonsterSlots(ctx.state, ownerIndex).length) {
    log(ctx.state, 'No hay espacio en el Campo para invocar.');
    return false;
  }
  // The player picks the zone (placement.js places it and announces the summon, so its "en
  // invocación" effects and "cuando es invocado por un efecto" reactions still fire).
  const by = ctx.sourceInstanceId && !String(ctx.sourceInstanceId).startsWith('token:') ? ctx.sourceInstanceId : null;
  requestPlacement(ctx.state, {
    purpose: 'effectSummon',
    controllerIndex: ownerIndex,
    instanceId,
    sourceInstanceId: instanceId,
    position,
    positionFixed,
    faceDown,
    bySourceInstanceId: by,
    prompt: `Elige dónde invocas ${getCard(cardIdFromInstance(instanceId)).name}`,
  });
  return true;
}

// The generic "summon the picked card(s) from wherever the step's pool looks" action behind
// summonFromDeck / specialSummonFromDeck / summonFromHand / specialSummonFromGY / summonFromZones /
// summon. `targets` are the picks resolveActions handed this step (already inside its pool).
function summonPicked(ctx, args, targets) {
  // "Sacrifica esta carta para invocar un X" (Planetar): it goes to the Cementerio first, freeing its
  // zone (only when there's a card to bring out).
  if (args.sacrificeSelf && (targets || []).length) {
    const self = player(ctx.state, ctx.controllerIndex).field.monsters.find((m) => m && m.instanceId === ctx.sourceInstanceId);
    if (!self) return;
    moveToZone(ctx.state, self.instanceId, 'graveyard');
    require('../zones').markSacrificed(ctx.state, self.cardId);
    log(ctx.state, `${getCard(self.cardId).name} es sacrificada.`);
    require('../effectEngine').announceSentToGraveyard(ctx.state, self.instanceId, ctx.controllerIndex, { from: 'field', reason: 'cost', sacrificed: true });
  }
  // "Invoca especial esta carta del Cementerio" (Héroe Fénix).
  const picks = args.target === 'self' ? [ctx.sourceInstanceId].filter((id) => player(ctx.state, ctx.controllerIndex).graveyard.includes(id)) : targets || [];
  // "En posición de Defensa/Ataque" when the card says so; otherwise the player picks.
  // "Boca abajo en Defensa" (Jardín Silencioso): set, so nothing it does when summoned happens.
  ctx.lastSummoned = picks.filter((id) => summonByEffect(ctx, id, { position: args.faceDown ? 'defense' : args.position || 'attack', positionFixed: !!(args.position || args.faceDown), faceDown: !!args.faceDown }));
  ctx.previousSucceeded = ctx.lastSummoned.length > 0;
}

// "Envía al Cementerio un [filter] de tu Mazo" (Héroe de Marfil) — the one the player picks.
function sendFromDeckToGY(ctx, args, targets) {
  (targets || []).forEach((id) => {
    const from = player(ctx.state, ctx.controllerIndex).extra.includes(id) ? 'extra' : 'deck';
    moveToZone(ctx.state, id, 'graveyard');
    log(ctx.state, `${getCard(cardIdFromInstance(id)).name} es enviada del ${from === 'extra' ? 'Mazo-C' : 'Mazo'} al Cementerio.`);
    require('../effectEngine').announceSentToGraveyard(ctx.state, id, ctx.controllerIndex, { from, reason: 'effect' });
  });
  ctx.movedCards = [...(ctx.movedCards || []), ...(targets || [])];
}

// "No puede ser destruido en batalla": flags are recomputed every board change (see
// effectEngine.recomputeContinuous), so they vanish with the effect.
function preventBattleDestruction(ctx, args) {
  const side = args.side === 'opponent' ? (ctx.controllerIndex === 0 ? 1 : 0) : ctx.controllerIndex;
  const mine = player(ctx.state, side).field.monsters.filter(Boolean);
  // "Otros monstruos \"Arpía\" que controles" (Reina Arpía): a filter, and not the card itself.
  const targets = args.target === 'self'
    ? mine.filter((m) => m.instanceId === ctx.sourceInstanceId)
    : mine.filter((m) => (!args.attribute || matchesFilter(m, { attribute: args.attribute }))
      && (!args.filter || matchesFilter(m, args.filter))
      && !(args.excludeSelf && m.instanceId === ctx.sourceInstanceId));
  targets.forEach((m) => { m.cannotBeDestroyedByBattle = true; });
}

// "Otros monstruos [filter] en tu Campo no pueden ser destruidos por efectos de cartas" (Clionne).
function protectFromEffectDestruction(ctx, args) {
  player(ctx.state, args.side === 'opponent' ? (ctx.controllerIndex === 0 ? 1 : 0) : ctx.controllerIndex).field.monsters
    .filter((m) => m && (args.target === 'self' ? m.instanceId === ctx.sourceInstanceId : !(args.excludeSelf && m.instanceId === ctx.sourceInstanceId) && matchesFilter(m, args.filter || {})))
    .forEach((m) => { m.cannotBeDestroyedByEffects = true; });
}

// "Tu oponente solo puede elegir para ataques al monstruo con más Vida que controles" (Poder de las
// Plantas): combat.attackBlockReason reads the flag, which holds the stat compared ('atk'/'def').
function attacksOnlyOnStrongest(ctx, args = {}) {
  player(ctx.state, ctx.controllerIndex).attacksOnlyOnStrongest = args.stat || 'atk';
}

// "Excava N cartas de la parte superior de tu Mazo: si encuentras un [filter], añádelo a tu Mano"
// (Grook). The excavated cards are shown in the log; the others stay where they were.
function excavateCandidates(state, controllerIndex, args) {
  const top = player(state, controllerIndex).deck.slice(0, args.cards || 3);
  return top.filter((id) => getCard(cardIdFromInstance(id)).category !== 'fusion' && matchesCardFilter(getCard(cardIdFromInstance(id)), args.filter || {}));
}

function excavate(ctx, args, targets) {
  const pl = player(ctx.state, ctx.controllerIndex);
  const top = pl.deck.slice(0, args.cards || 3);
  if (!top.length) return;
  log(ctx.state, `${pl.userId} excava ${top.map((id) => getCard(cardIdFromInstance(id)).name).join(', ')}.`);
  const found = excavateCandidates(ctx.state, ctx.controllerIndex, args);
  const chosen = (targets || []).filter((id) => found.includes(id)).slice(0, args.count || 1);
  // "Puedes invocar..." (Bulette, `upTo`): with none picked, none is taken.
  const picked = chosen.length || args.upTo ? chosen : found.slice(0, args.count || 1);
  // "Envía al Cementerio las demás cartas" (Zona de Impacto): whatever was dug up and not taken.
  // "Baraja el resto en el Mazo" (Bulette).
  const sendRest = () => {
    if (args.restTo === 'shuffle') { pl.deck = require('../deckUtils').shuffle(pl.deck); log(ctx.state, `${pl.userId} baraja su Mazo.`); }
    if (args.restTo !== 'graveyard') return;
    const rest = top.filter((id) => !picked.includes(id) && pl.deck.includes(id));
    rest.forEach((id) => {
      moveToZone(ctx.state, id, 'graveyard');
      require('../effectEngine').announceSentToGraveyard(ctx.state, id, ctx.controllerIndex, { from: 'deck', reason: 'effect' });
    });
    if (rest.length) log(ctx.state, `${rest.map((id) => getCard(cardIdFromInstance(id)).name).join(', ')} van al Cementerio.`);
  };
  if (!picked.length) {
    log(ctx.state, args.then === 'summon' ? (found.length ? 'No invoca ningún monstruo.' : 'No encuentra ningún monstruo que invocar.') : 'No encuentra ninguna carta que añadir a la Mano.');
    sendRest();
    return;
  }
  // Bulette: "si encontraste un monstruo de Tierra, invócalo especial".
  if (args.then === 'summon') {
    ctx.lastSummoned = picked.filter((id) => summonByEffect(ctx, id, { position: args.position || 'attack', positionFixed: !!args.position }));
    sendRest();
    return;
  }
  picked.forEach((id) => {
    pl.deck = pl.deck.filter((x) => x !== id);
    pl.hand.push(id);
    log(ctx.state, `${pl.userId} añade ${getCard(cardIdFromInstance(id)).name} a la mano.`);
  });
  sendRest();
  announceAddedToHand(ctx.state, ctx.controllerIndex, picked);
}

// "No puede ser destruida ni exiliada por efectos de cartas" (La Tortuga Pagos): `target: 'self'`,
// or every face-up card on the field matching `filter` ("ninguna carta de Reino..."). Continuous —
// recomputeContinuous clears the flags first.
function protectFromRemoval(ctx, args) {
  const entries = ctx.state.players.flatMap((p) => [...p.field.monsters, ...p.field.support, p.field.territory]).filter((e) => e && !e.isToken);
  const picked = args.target === 'self' ? entries.filter((e) => e.instanceId === ctx.sourceInstanceId) : entries.filter((e) => !e.faceDown && matchesCardFilter(getCard(e.cardId), args.filter || {}));
  picked.forEach((e) => {
    if (args.destroy !== false) e.cannotBeDestroyedByEffects = true;
    if (args.exile !== false) e.cannotBeExiledByEffects = true;
  });
}

function protectFromOpponentEffects(ctx) {
  const entry = player(ctx.state, ctx.controllerIndex).field.monsters.find((m) => m && m.instanceId === ctx.sourceInstanceId);
  if (entry) entry.immuneToOpponentEffects = true;
}

// Timed buff: a "hasta el final del turno" effect is stored on the state and re-applied by
// effectEngine.recomputeContinuous until that turn ends.
function grantTimedBuff(ctx, ids, buff, expiresTurn) {
  ctx.state.timedBuffs = ctx.state.timedBuffs || [];
  ctx.state.timedBuffs.push({ ids, buff, expiresTurn, source: ctxSource(ctx) });
  ids.forEach((id) => logStatChange(ctx, id, buff, ' hasta el final del turno'));
}

module.exports = {
  destroy,
  destroyTarget: destroy,
  destroyCards: destroy,
  growSelf,
  takeControl,
  addCardToHandFromDeck,
  recoverCardsToHand,
  searchDeck,
  searchFromDeck,
  addCardToHandFromGraveyard,
  preventBattleDestruction,
  protectFromEffectDestruction,
  attacksOnlyOnStrongest,
  excavate,
  protectFromRemoval,
  cannotBeDestroyedOrExiled: protectFromOpponentEffects,
  cannotBeDestroyedByOpponentEffects: protectFromOpponentEffects,
  grantTimedBuff,
  summonFromDeck: summonPicked,
  specialSummonFromDeck: summonPicked,
  summonFromHand: summonPicked,
  specialSummonFromGY: summonPicked,
  summonFromZones: summonPicked,
  summon: summonPicked,
  sendFromDeckToGY,
  // Not actions — shared with targets.js / effectEngine.js.
  sendToGraveyard,
  entrySnapshot,
  announceAddedToHand,
  summonByEffect,
  searchCandidates,
  normalizeSearchArgs,
  searchCount,
  SEARCH_FNS,
};
Object.defineProperty(module.exports, 'excavateCandidates', { value: excavateCandidates, enumerable: false });

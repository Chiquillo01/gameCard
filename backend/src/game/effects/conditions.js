const { getCard, getEffect, effectCodesOf } = require('../cardIndex');
const { player, opponentIndex, getFieldMonster, findInstanceLocation } = require('../zones');
const { cardIdFromInstance } = require('../deckUtils');
const { matchesFilter, matchesCardFilter } = require('../filters');

function wasOnField(ctx) {
  return true; // by the time a "sent to graveyard" trigger fires we can no longer check the
  // pre-move field state precisely without a snapshot; treated as satisfied, matching the
  // common case (the card really was just on the field when the trigger fired).
}

function faceUp(ctx) {
  const m = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  return !!m && !m.faceDown;
}

function opponentHasMorePixels(ctx) {
  const opp = player(ctx.state, opponentIndex(ctx.controllerIndex));
  const me = player(ctx.state, ctx.controllerIndex);
  return opp.pixelcoins > me.pixelcoins;
}

function noCardsControlled(ctx) {
  const pl = player(ctx.state, ctx.controllerIndex);
  return pl.field.monsters.every((m) => !m) && pl.field.support.every((s) => !s);
}

// A shared budget across a few alternative effects on THIS card ("puedes activar 1 de estos 2
// efectos... una vez por turno") — `args.name` always names the effect's own card, so the key
// still needs the source instance or two copies of that card would wrongly share one budget.
function limitPerTurn(ctx, args) {
  ctx.state.turnLimits = ctx.state.turnLimits || {};
  const key = `${ctx.turnNumberAtCheck || ctx.state.turnNumber}:${args.name}:${ctx.sourceInstanceId}`;
  const used = ctx.state.turnLimits[key] || 0;
  return used < (args.max || 1);
}

function canBeSummonedFrom(ctx, args) {
  const loc = findInstanceLocation(ctx.state, ctx.sourceInstanceId);
  return !!loc && args.zones.includes(loc.zone);
}

function firstTimeSummon(ctx, args) {
  ctx.state.summonHistory = ctx.state.summonHistory || {};
  const key = `${args.breed}`;
  const already = ctx.state.summonHistory[key];
  ctx.state.summonHistory[key] = true;
  return !already;
}

// Where a card's own once-per-copy bookkeeping lives: on its field entry, so it starts fresh every
// time the card is put onto the field again.
function findFieldEntry(state, instanceId) {
  return state.players
    .flatMap((p) => [...p.field.monsters, ...p.field.support, p.field.territory])
    .find((e) => e && e.instanceId === instanceId);
}

// "La primera vez que...": the effect works once for as long as this copy stays on the field.
function oncePerCardOnField(ctx) {
  const entry = findFieldEntry(ctx.state, ctx.sourceInstanceId);
  return !!entry && !(entry.usedEffects && entry.usedEffects[ctx.effect._id]);
}

function markCardEffectUsed(ctx) {
  const entry = findFieldEntry(ctx.state, ctx.sourceInstanceId);
  if (!entry) return;
  entry.usedEffects = { ...(entry.usedEffects || {}), [ctx.effect._id]: true };
}

// "Si controlas a X": a face-up monster or Apoyo of yours with that name.
// "Si controlas [count] monstruo(s) [filter]" (breed/family/attribute/name) — count defaults to 1.
function controlsMonster(ctx, args) {
  const pl = player(ctx.state, ctx.controllerIndex);
  const filter = args.filter || { breed: args.breed, family: args.family, attribute: args.attribute, name: args.name };
  const count = args.count || 1;
  return pl.field.monsters.filter((m) => m && !m.faceDown && !(args.excludeSelf && m.instanceId === ctx.sourceInstanceId) && matchesFilter(m, filter)).length >= count;
}

// "Si controlas [count] monstruo(s) [filter]" EXCLUDING the card whose own effect this is
// (Avispa gigante's continuous buff: "si controlas OTRO Insecto").
function controlsAnotherOfFamily(ctx, args) {
  const pl = player(ctx.state, ctx.controllerIndex);
  const filter = { family: args.family };
  return pl.field.monsters.some((m) => m && m.instanceId !== ctx.sourceInstanceId && !m.faceDown && matchesFilter(m, filter));
}

// `side: 'any'`: on either side ("si \"Hada del Bosque Oscuro\" está en el Campo").
function controlsCard(ctx, args) {
  const players = args.side === 'any' ? ctx.state.players : [player(ctx.state, ctx.controllerIndex)];
  const fits = (card) => (args.name ? matchesCardFilter(card, { name: args.name }) : matchesCardFilter(card, { nameContains: args.nameContains }));
  return players.some((pl) => [...pl.field.monsters, ...pl.field.support, pl.field.territory].some((e) => e && !e.faceDown && !e.isToken && fits(getCard(e.cardId))));
}

// "Si tienes N monstruos X en Campo o Cementerio" (Hidra): the player's own cards in those zones.
function countInZones(ctx, args) {
  const pl = player(ctx.state, ctx.controllerIndex);
  const ids = (args.zones || ['field', 'graveyard']).flatMap((z) => (z === 'field' ? pl.field.monsters.filter((m) => m && !m.isToken && !m.faceDown).map((m) => m.instanceId) : pl[z] || []));
  return ids.filter((id) => matchesCardFilter(getCard(cardIdFromInstance(id)), args.filter || {})).length >= (args.min || 1);
}

// Face-up cards on the field (monsters, Apoyos and Territorios) whose card matches `filter` —
// `side`: 'any' (default, both sides), 'self' or 'opponent'. "Por cada Reino en el Campo" (La
// Tortuga Pagos: `{ subtype: 'field' }`).
function countCardsOnField(state, controllerIndex, { filter = {}, side = 'any' } = {}) {
  const sides = side === 'self' ? [controllerIndex] : side === 'opponent' ? [opponentIndex(controllerIndex)] : [0, 1];
  return sides.flatMap((i) => { const f = player(state, i).field; return [...f.monsters, ...f.support, f.territory]; })
    .filter((e) => e && !e.faceDown && !e.isToken && matchesCardFilter(getCard(e.cardId), filter)).length;
}

// "Si hay N [filter] en el Campo/tablero" (La Tortuga Pagos: "si hay 2 Reinos en el tablero").
function countOnField(ctx, args) {
  return countCardsOnField(ctx.state, ctx.controllerIndex, args) >= (args.min || 1);
}

// Extensor de Vida: "si tu oponente tiene más VP que tú".
function opponentHasMoreVP(ctx) {
  return player(ctx.state, opponentIndex(ctx.controllerIndex)).vp > player(ctx.state, ctx.controllerIndex).vp;
}

// What an effect "includes", in the words Kraken/Rakshasa use ("si se activa un efecto que incluya
// cualquiera de los siguientes"), derived from the action steps it would run.
function actionTags(step) {
  const a = step.args || {};
  const zones = [].concat(a.scope || [], a.zones || [], (a.filter && a.filter.zone) || []);
  const has = (z) => zones.includes(z);
  const tags = [];
  switch (step.fn) {
    case 'addCardToHandFromDeck':
      if (!zones.length || has('deck')) tags.push('addFromDeckToHand');
      if (has('graveyard')) tags.push('addFromGraveyardToHand');
      break;
    case 'searchDeck':
    case 'searchFromDeck':
      tags.push('addFromDeckToHand');
      break;
    case 'recoverCardsToHand':
    case 'addCardToHandFromGraveyard':
      if (!zones.length || has('graveyard')) tags.push('addFromGraveyardToHand');
      break;
    case 'summonFromDeck':
    case 'specialSummonFromDeck':
      tags.push('summonFromDeck');
      break;
    case 'specialSummonFromGY':
      tags.push('specialSummonFromGraveyard');
      break;
    case 'summonFromHand':
      tags.push('summonFromHand');
      break;
    case 'compileFromExtra':
      tags.push('summonFromExtra');
      break;
    case 'summon':
    case 'summonFromZones':
      if (!zones.length || has('graveyard')) tags.push('specialSummonFromGraveyard');
      if (has('deck')) tags.push('summonFromDeck');
      if (has('hand')) tags.push('summonFromHand');
      if (has('extra')) tags.push('summonFromExtra');
      break;
    case 'millDeck':
    case 'sendFromDeckToGY':
      tags.push('sendFromDeckToGraveyard');
      break;
    case 'returnToDeck':
      if ([].concat((step.args && step.args.from) || []).includes('graveyard')) tags.push('returnFromGraveyardToDeck');
      break;
    case 'returnFromGraveyardToDeck':
      tags.push('returnFromGraveyardToDeck');
      break;
    case 'banishFromGraveyard':
      tags.push('banishFromGraveyard');
      break;
    case 'banishFromDeck':
      tags.push('banishFromDeck');
      break;
    default:
  }
  return tags;
}

// "Si se activa un efecto que incluya X" — X among the actions of the link on top of the Pila
// (the one this card would respond to).
function effectIncludes(ctx, args) {
  const top = ctx.state.chain && ctx.state.chain[ctx.state.chain.length - 1];
  if (!top || top.kind === 'attack') return false;
  const wanted = args.effects || [];
  const tags = (top.effects || []).flatMap((e) => (e.actions || []).flatMap(actionTags));
  // A cost that mills the deck counts too ("envía una carta del Mazo al Cementerio").
  (top.effects || []).forEach((e) => { if (e.cost && e.cost.fn === 'millSpecific') tags.push('sendFromDeckToGraveyard'); });
  return wanted.some((w) => tags.includes(w));
}

// "Esta carta puede ser usada en el turno de tu oponente [si ...]": always fine on your own turn;
// on the rival's, every condition in `requires` must hold too (Sello Temporal: "si no controlas
// cartas").
// Sello Temporal: "Si no controlas cartas, puede ser usada en el turno de tu oponente desde tu
// Mano" — the requirement is only for playing it from the Mano; set face-down it's a normal Veloz.
function canActivateOnOpponentTurn(ctx, args) {
  if (ctx.state.turnPlayer === ctx.controllerIndex) return true;
  if (!player(ctx.state, ctx.controllerIndex).hand.includes(ctx.sourceInstanceId)) return true;
  return checkConditions(ctx, args.requires || []);
}

const opponentOf = (ctx) => player(ctx.state, opponentIndex(ctx.controllerIndex));

function opponentControlsMonster(ctx) {
  return opponentOf(ctx).field.monsters.some(Boolean);
}

function opponentHasMoreMonsters(ctx) {
  const mine = player(ctx.state, ctx.controllerIndex).field.monsters.filter(Boolean).length;
  return opponentOf(ctx).field.monsters.filter(Boolean).length > mine;
}

function opponentHasMoreCardsInHand(ctx) {
  return opponentOf(ctx).hand.length > player(ctx.state, ctx.controllerIndex).hand.length;
}

function ownVPBelowOrEqual(ctx, args) {
  return player(ctx.state, ctx.controllerIndex).vp <= (args.amount || 0);
}

// "Una vez por duelo" — per player and per named use (marked by markDuelLimitUsed once it happens).
function onceDuelLimit(ctx, args) {
  const used = ((ctx.state.duelLimits || {})[`${ctx.controllerIndex}:${args.name}`]) || 0;
  return used < (args.max || 1);
}

function markDuelLimitUsed(state, controllerIndex, conditions = []) {
  conditions.filter((c) => c.fn === 'onceDuelLimit').forEach((c) => {
    state.duelLimits = state.duelLimits || {};
    const key = `${controllerIndex}:${c.args.name}`;
    state.duelLimits[key] = (state.duelLimits[key] || 0) + 1;
  });
}

// "Si esta carta tiene al menos N [counter]".
function hasCounter(ctx, args) {
  const entry = findFieldEntry(ctx.state, ctx.sourceInstanceId);
  return !!entry && ((entry.counters || {})[args.counter] || 0) >= (args.min || 1);
}

// "Controlando a X en Campo o Cementerio" (Vampiro, Vampiresa: "Murciélago"): one of the player's
// own cards named X face-up on their field, or in their Cementerio (args.zones picks which).
function hasCardIn(ctx, args) {
  const pl = player(ctx.state, ctx.controllerIndex);
  const zones = args.zones || ['field', 'graveyard'];
  const named = (cardId) => matchesCardFilter(getCard(cardId), { name: args.name });
  if (zones.includes('field') && [...pl.field.monsters, ...pl.field.support, pl.field.territory].some((e) => e && !e.faceDown && !e.isToken && named(e.cardId))) return true;
  return ['graveyard', 'banished', 'hand'].some((z) => zones.includes(z) && pl[z].some((id) => named(cardIdFromInstance(id))));
}

// "Si no controlas monstruos" (Avispa de Batalla).
function controlsNoMonsters(ctx) {
  return player(ctx.state, ctx.controllerIndex).field.monsters.every((m) => !m);
}

// "Si tienes N cartas en tu Cementerio" (Doppelganger: 8). `monsters`/`filter` count only those cards,
// and `player: 'both'` asks it of both players (Deva: "los dos jugadores tienen como mínimo 3
// monstruos en Cementerio").
function graveyardCount(ctx, args) {
  const who = args.player === 'both' ? [0, 1] : [args.player === 'opponent' ? opponentIndex(ctx.controllerIndex) : ctx.controllerIndex];
  return who.every((i) => player(ctx.state, i).graveyard
    .map((id) => getCard(cardIdFromInstance(id)))
    .filter((card) => (!args.monsters || ['monster', 'fusion'].includes(card.category)) && (!args.filter || matchesCardFilter(card, args.filter))).length >= (args.min || 1));
}

// "Excepto el turno que fue enviada al Cementerio".
function notSameTurnSentToGraveyard(ctx) {
  return ((ctx.state.graveyardTurn || {})[ctx.sourceInstanceId]) !== ctx.state.turnNumber;
}

// An Equipo card equipped to a monster of a given breed (args.breed; any monster if none given).
function isEquippedToRace(ctx, args) {
  const entry = findFieldEntry(ctx.state, ctx.sourceInstanceId);
  const target = entry && entry.equippedTo && getFieldMonster(ctx.state, entry.equippedTo);
  if (!target) return false;
  return !args.breed || matchesFilter(target, { breed: args.breed });
}

// "En tu siguiente Fase de Espera": it's the controller's own turn, and the card has been on the
// field since before this turn (Safira's "en la siguiente fase de espera tributa esta carta").
// Camino de la Reina makes its controller's "Safira" Fase de Espera effects work in the rival's too.
function ownTurn(ctx) {
  if (ctx.state.turnPlayer === ctx.controllerIndex) return true;
  const trigger = ctx.effect && ctx.effect.trigger;
  return !!trigger && trigger.fn === 'phase' && !!trigger.args && trigger.args.timing === 'standbyPhase' && standbyEveryTurn(ctx);
}

// Whether one of the player's face-up cards that isn't negated carries that rule for the card whose
// effect this is (the rule's `filter`).
function standbyEveryTurn(ctx) {
  const { isNegated } = require('../negation');
  const { field } = player(ctx.state, ctx.controllerIndex);
  const source = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  return [...field.monsters, ...field.support, field.territory]
    .filter((e) => e && !e.faceDown && !e.isMonsterEquip && !isNegated(ctx.state, e))
    .some((e) => effectCodesOf(e).map(getEffect).some((x) => x && (x.actions || []).some((a) => a.fn === 'ownStandbyEveryTurn' && matchesFilter(source, (a.args && a.args.filter) || {}))));
}

// "En la fase de batalla" (Basilisco): during that phase of its controller's turn.
function inOwnPhase(ctx, args) {
  return ctx.state.turnPlayer === ctx.controllerIndex && ctx.state.phase === args.phase;
}

function onFieldSinceLastTurn(ctx) {
  const m = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  return !!m && m.summonedTurn < ctx.state.turnNumber;
}

// "Si este turno un \"Orco\" es sacrificado" (Rabia de Sangre Verde, Furia de la Horda): any card
// sacrificed this turn, by either player, that fits the filter.
function sacrificedThisTurn(ctx, args) {
  const log = ctx.state.sacrificedThisTurn;
  if (!log || log.turn !== ctx.state.turnNumber) return false;
  return log.cardIds.filter((id) => matchesCardFilter(getCard(id), args.filter || {})).length >= (args.count || 1);
}

// "No se pueden usar los 2 efectos en el mismo turno" (Cáliz de Sangre): this very card wasn't
// activated this turn (support.resolveActivation keeps the list).
function notActivatedThisTurn(ctx) {
  const log = ctx.state.activationsThisTurn;
  return !log || log.turn !== ctx.state.turnNumber || !log.list.some((a) => a.instanceId === ctx.sourceInstanceId);
}

// "Si (no) tienes cartas en tu Mazo-C" (the Ladrones' cards): `not` asks for the opposite.
function extraDeckEmpty(ctx, args = {}) {
  const empty = !player(ctx.state, ctx.controllerIndex).extra.length;
  return args.not ? !empty : empty;
}

// "Si controlas 3 Insectos de distinta Raza" (Hormiguero Primigenio): how many different breeds the
// player's face-up monsters matching `filter` have.
function controlsDistinctBreeds(ctx, args) {
  const breeds = player(ctx.state, ctx.controllerIndex).field.monsters
    .filter((m) => m && !m.faceDown && matchesFilter(m, args.filter || {}))
    .map((m) => m.breedOverride || (m.isToken ? m.tokenDef.breed : getCard(m.cardId).breed));
  return new Set(breeds.filter(Boolean)).size >= (args.count || 1);
}

// "Si esta carta atacó" (Orco Berserker).
function attackedThisTurn(ctx) {
  const m = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  return !!m && (m.attacksThisTurn || 0) > 0;
}

// Marks a "una vez por turno" effect as shared by every copy of the card its player has (Hormiga
// Obrera): effectEngine.turnLimitKey reads it, nothing to check here.
function sharedByCopies() {
  return true;
}

const registry = {
  extraDeckEmpty,
  controlsDistinctBreeds,
  attackedThisTurn,
  sharedByCopies,
  notActivatedThisTurn,
  sacrificedThisTurn,
  notSummonedThisTurn,
  usedThisTurn,
  countInZones,
  countOnField,
  opponentHasMoreVP,
  ownTurn,
  inOwnPhase,
  onFieldSinceLastTurn,
  wasOnField,
  faceUp,
  opponentHasMorePixels,
  noCardsControlled,
  limitPerTurn,
  canBeSummonedFrom,
  firstTimeSummon,
  oncePerCardOnField,
  controlsCard,
  controlsMonster,
  controlsAnotherOfFamily,
  effectIncludes,
  canActivateOnOpponentTurn,
  opponentControlsMonster,
  opponentHasMoreMonsters,
  opponentHasMoreCardsInHand,
  ownVPBelowOrEqual,
  onceDuelLimit,
  hasCounter,
  notSameTurnSentToGraveyard,
  graveyardCount,
  controlsNoMonsters,
  hasCardIn,
  isEquippedToRace,
};

// A condition the engine doesn't know is never met: an effect whose requirement can't be checked
// stays unusable rather than firing when it shouldn't.
// "Por cada \"Libro de hechizos\" usado en este turno" (Bibliotecaria): how many Apoyo cards matching
// `filter` this player activated this turn (support.resolveActivation keeps the list).
function activatedThisTurn(state, controllerIndex, filter = {}) {
  const log = state.activationsThisTurn;
  if (!log || log.turn !== state.turnNumber) return 0;
  return log.list.filter((a) => a.controllerIndex === controllerIndex && matchesCardFilter(getCard(a.cardId), filter)).length;
}

// "Solo puede ser invocada una vez por turno": no card with this name summoned by this player yet.
function notSummonedThisTurn(ctx, args) {
  const log = ctx.state.summonedThisTurn;
  if (!log || log.turn !== ctx.state.turnNumber) return true;
  const name = args.name || getCard(cardIdFromInstance(ctx.sourceInstanceId)).name;
  return !log.list.some((s) => s.controllerIndex === ctx.controllerIndex && getCard(s.cardId).name === name);
}

function usedThisTurn(ctx, args) {
  return activatedThisTurn(ctx.state, ctx.controllerIndex, args.filter) >= (args.min || 1);
}

function checkConditions(ctx, conditions = []) {
  return conditions.every((c) => {
    const impl = registry[c.fn];
    if (!impl) return false;
    return impl(ctx, c.args || {});
  });
}

function markLimitUsed(state, name, sourceInstanceId) {
  state.turnLimits = state.turnLimits || {};
  const key = `${state.turnNumber}:${name}:${sourceInstanceId}`;
  state.turnLimits[key] = (state.turnLimits[key] || 0) + 1;
}

module.exports = {
  countCardsOnField, activatedThisTurn, checkConditions, markLimitUsed, markCardEffectUsed, markDuelLimitUsed, actionTags, registry };

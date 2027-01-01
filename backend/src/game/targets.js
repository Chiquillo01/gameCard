// Rulebook: the player picks — whichever card an effect searches, summons from the Mazo, destroys,
// negates or buffs when its text says "selecciona"/"un monstruo enemigo"/"una carta en el Campo", and
// which of its alternatives a "puedes activar uno de estos efectos" card applies. Only a real choice
// is asked about: with 0 or exactly enough candidates the effect just takes them.
//
// Every choosable action step has a *pool* (stepPool) — the instances it could legally act on right
// now. The same pool drives both sides: pendingEffectChoice offers it before the effect is used, and
// resolveActions (effectEngine) hands each step only the picks that belong to it, in the order the
// player made them. Picks travel in one flat `targets` list next to the cost's own picks and to
// `choice:<n>` tokens for "one of these" effects; each consumer takes only what's in its own pool.
const { getCard, getEffect } = require('./cardIndex');
const { player, opponentIndex } = require('./zones');
const { matchesFilter, matchesCardFilter } = require('./filters');
const { cardIdFromInstance } = require('./deckUtils');

// Loaded on first use (the two files need each other) and kept: this runs for every step of every
// effect the bot tries, and a `require` in the middle of a function is slow when repeated that often.
let fieldActionsModule = null;
const fieldActions = () => {
  if (!fieldActionsModule) fieldActionsModule = require('./effects/fieldActions');
  return fieldActionsModule;
};

const cardOf = (id) => getCard(cardIdFromInstance(id));

// Target words in the effect data that mean "the player selects".
const SELECT_WORDS = new Set(['selected', 'anyCard', 'fieldCard', 'support', 'Monstruo', 'Compilado', 'fieldMonsterInAttackPosition', 'any', 'enemyMonster']);

function fieldRows(state, side, controllerIndex) {
  const rows = [];
  [0, 1].forEach((idx) => {
    if (side === 'self' && idx !== controllerIndex) return;
    if (side === 'opponent' && idx !== opponentIndex(controllerIndex)) return;
    const pl = player(state, idx);
    pl.field.monsters.forEach((entry) => { if (entry) rows.push({ entry, ownerIndex: idx, kind: 'monster' }); });
    [...pl.field.support, pl.field.territory].forEach((entry) => { if (entry) rows.push({ entry, ownerIndex: idx, kind: 'support' }); });
  });
  return rows;
}

// Whether an effect coming from `ctx` may act on this field entry at all: Motor de Engranaje ("no
// puede ser objetivo de ... efectos de cartas"), Gigante Elemental ("inmune a los efectos de los
// monstruos cuyos atributos se hayan utilizado para su invocación").
function canAffect(ctx, entry) {
  if (!entry) return false;
  if (entry.untargetable && entry.instanceId !== ctx.sourceInstanceId) return false;
  if (entry.immuneAttributes && entry.immuneAttributes.length && ctx.sourceInstanceId && !String(ctx.sourceInstanceId).startsWith('token:')) {
    const source = getCard(cardIdFromInstance(ctx.sourceInstanceId));
    if (['monster', 'fusion'].includes(source.category) && entry.immuneAttributes.includes(source.attribute)) return false;
  }
  return true;
}

// "No puede ser Destruido/Exiliado por efectos (del oponente)".
function protectedFromRemoval(ctx, row) {
  return !!row.entry.immuneToOpponentEffects && row.ownerIndex !== ctx.controllerIndex;
}

// Safira's "no puede ser seleccionada por efectos de monstruos (o de cartas), excepto Dragón".
function untargetableFor(ctx, entry) {
  const rule = entry.untargetableBy;
  if (!rule || !ctx.sourceInstanceId || String(ctx.sourceInstanceId).startsWith('token:')) return false;
  if (entry.instanceId === ctx.sourceInstanceId) return false;
  const source = getCard(cardIdFromInstance(ctx.sourceInstanceId));
  const fromMonster = ['monster', 'fusion'].includes(source.category);
  if (rule.by === 'monster' && !fromMonster) return false;
  return !(rule.unless && fromMonster && matchesCardFilter(source, rule.unless));
}

// Where a "selected" step looks for its card: the side and zone its args (or the effect's own
// targetSelector) name, defaulting to any card on the field.
function selectRows(ctx, args) {
  const effect = ctx.effect || {};
  const own = effect.targetSelector === 'ownFieldMonster';
  const side = args.side || (own ? 'self' : args.target === 'enemyMonster' || args.target === 'opponentMonster' || args.target === 'opponentField' ? 'opponent' : 'any');
  let rows = fieldRows(ctx.state, side, ctx.controllerIndex).filter((r) => canAffect(ctx, r.entry));
  const wantsSupport = args.target === 'support' || (args.filter && /^(apoyo|support|soporte)$/i.test(args.filter.category || ''));
  const wantsMonster = ['Monstruo', 'Compilado', 'enemyMonster', 'fieldMonsterInAttackPosition'].includes(args.target) || args.zone === 'monster';
  if (wantsSupport) rows = rows.filter((r) => r.kind === 'support');
  if (wantsMonster) rows = rows.filter((r) => r.kind === 'monster');
  if (args.target === 'Compilado') rows = rows.filter((r) => (r.entry.materials || []).length > 0);
  if (args.target === 'fieldMonsterInAttackPosition') rows = rows.filter((r) => r.entry.position === 'attack' && !r.entry.faceDown);
  if (args.excludeSelf !== false) rows = rows.filter((r) => r.entry.instanceId !== ctx.sourceInstanceId);
  rows = rows.filter((r) => !untargetableFor(ctx, r.entry));
  const filter = args.filter ? { ...args.filter, category: undefined } : null;
  const hasFilter = filter && Object.values(filter).some((v) => v !== undefined && v !== null && v !== '');
  // A rival's face-down card shows nothing: a pick that depends on what it is (a breed, an
  // attribute, its Atk...) can't choose it. Whether it's face-down/face-up or its position is
  // plain to see (Oscuro: "destruye una carta boca abajo").
  const VISIBLE_KEYS = ['faceDown', 'faceUp', 'position'];
  const asksWhatItIs = hasFilter && Object.entries(filter).some(([k, v]) => !VISIBLE_KEYS.includes(k) && v !== undefined && v !== null && v !== '');
  if (asksWhatItIs) rows = rows.filter((r) => !(r.entry.faceDown && r.ownerIndex !== ctx.controllerIndex));
  // "Boca abajo" / "boca arriba" is the card's state on the field, not something its data says.
  if (filter && filter.faceDown) rows = rows.filter((r) => r.entry.faceDown);
  if (filter && filter.faceUp) rows = rows.filter((r) => !r.entry.faceDown);
  if (hasFilter) {
    rows = rows.filter((r) => (r.kind === 'monster' ? matchesFilter(r.entry, filter) : !r.entry.isToken && matchesCardFilter(getCard(r.entry.cardId), filter)));
  }
  return rows;
}

const ids = (rows) => rows.map((r) => r.entry.instanceId);
const isSelect = (args) => SELECT_WORDS.has(args.target);
const faceUpMonsters = (rows) => rows.filter((r) => r.kind === 'monster' && !r.entry.faceDown);

// Deck/Cementerio/Mano cards a "summon a monster from X" step could bring out.
function summonZonePool(ctx, zones, args) {
  const pl = player(ctx.state, ctx.controllerIndex);
  const filter = { ...(args.filter || {}), zone: undefined, exclude: undefined, level: args.filter?.level ?? args.level };
  if (args.levelOrLower) filter.maxLevel = args.levelOrLower;
  // "De hasta 3 Niveles más que el sacrificado" (Metamorfosis). Before the cost is chosen, the best
  // one its player could sacrifice sets the limit. A token has no Nivel.
  if (args.levelsOverCost != null) {
    const paid = [...(ctx.costPaid || []), ...(ctx.paidCards || [])];
    const sacrificed = paid.length ? paid : pl.field.monsters.filter((m) => m && matchesFilter(m, args.costFilter || {})).map((m) => m.instanceId);
    const levels = sacrificed.map((id) => (String(id).startsWith('token:') ? 0 : cardOf(id).level || 0));
    filter.maxLevel = levels.length ? Math.max(...levels) + args.levelsOverCost : 0;
  }
  const exclude = args.exclude || (args.filter && args.filter.exclude);
  // 'self' leaves out every copy of the card (by name); 'thisCard', only the very card whose effect
  // it is (Nuberu del Bosque Oscuro may bring back another Nuberu).
  const excludedName = exclude === 'self' ? cardOf(ctx.sourceInstanceId).name : ['thisCard', 'eventCard'].includes(exclude) ? null : exclude;
  // "Invoca un monstruo" brings out monsters, not Compilaciones — only a card that says so does
  // ("invoca una Compilación de tu Cementerio").
  const wantsCompile = /^(compilado|compilaci[oó]n|fusion)$/i.test(String((args.filter && args.filter.category) || ''));
  // "De cualquier Cementerio" (Deva): the rival's too.
  const rivalGY = args.scope === 'anyGY' && zones.includes('graveyard') ? player(ctx.state, opponentIndex(ctx.controllerIndex)).graveyard : [];
  // "De distinto Atributo al monstruo sacrificado" (Cambio de Elemento): the attributes of the
  // cost that was paid for this effect.
  const costAttributes = args.excludeCostAttribute
    ? [...(ctx.costPaid || []), ...(ctx.paidCards || [])].map((id) => cardOf(id).attribute).filter(Boolean)
    : [];
  // "Con diferente atributo de los monstruos que controlas" (Hermandad de Licántropos).
  const fieldAttributes = args.filter && args.filter.differentAttributeFromFieldMonsters
    ? pl.field.monsters.filter((m) => m && !m.faceDown).map((m) => (m.isToken ? m.tokenDef.attribute : getCard(m.cardId).attribute)).filter(Boolean)
    : [];
  const zoneOf = (id) => zones.find((z) => (pl[z] || []).includes(id)) || 'graveyard';
  return [...zones.flatMap((z) => pl[z] || []), ...rivalGY].filter((id) => {
    const card = cardOf(id);
    if (!['monster', 'fusion'].includes(card.category)) return false;
    if (card.category === 'fusion' && !wantsCompile) return false;
    if (exclude === 'thisCard' && id === ctx.sourceInstanceId) return false;
    // "Excepto el destruido" (Último Vuelo).
    if (exclude === 'eventCard' && ctx.event && id === ctx.event.instanceId) return false;
    if (excludedName && card.name === excludedName) return false;
    if (fieldAttributes.some((a) => matchesCardFilter(card, { attribute: a }))) return false;
    if (costAttributes.some((a) => matchesCardFilter(card, { attribute: a }))) return false;
    if (!require('./cardIndex').maySummon(card, ctx.sourceInstanceId)) return false;
    if (!require('./summon').summonRequirementsMet(ctx.state, ctx.controllerIndex, id, card)) return false;
    return matchesCardFilter(card, filter, zoneOf(id));
  });
}

// Zones travel in `targets` as `zone:<player>:<monsters|support>:<slot>` (Ankheg: "una zona del
// Campo"): every one that can still be used, on both sides, empty or not.
function zoneTokens(state) {
  const { corrodedSlots } = require('./zones');
  return state.players.flatMap((pl, p) => ['monsters', 'support'].flatMap((zone) => pl.field[zone]
    .map((_, slot) => slot)
    .filter((slot) => !corrodedSlots(pl, zone).includes(slot))
    .map((slot) => `zone:${p}:${zone}:${slot}`)));
}
const isZoneToken = (t) => typeof t === 'string' && t.startsWith('zone:');
function parseZoneToken(token) {
  const [, owner, zone, slot] = token.split(':');
  return { ownerIndex: Number(owner), zone, slot: Number(slot) };
}

// The pool of one action step, or null when that step doesn't involve a choice.
function stepPool(ctx, step) {
  const args = step.args || {};
  // Acts on what the step before it picked (effectEngine.resolveActions): nothing to ask for.
  if (args.target === 'previous') return null;
  const { searchCandidates, SEARCH_FNS } = fieldActions();
  if (SEARCH_FNS.includes(step.fn)) return searchCandidates(ctx.state, ctx.controllerIndex, step.fn, args, ctx);
  switch (step.fn) {
    // Hechizo de volteo: "selecciona un monstruo en el Campo: pásalo a defensa boca abajo".
    case 'changePosition':
      return isSelect(args) ? ids(faceUpMonsters(selectRows(ctx, args))) : null;
    // Raíces Durmientes: one of your own, face-up or face-down.
    case 'flipOver':
      return ids(selectRows(ctx, { ...args, side: 'self', zone: 'monster', target: 'selected', excludeSelf: false }).filter((r) => !r.entry.isToken));
    // Saqueadora de Bóvedas: "mira el Mazo-C de tu oponente y exilia 1 carta de él".
    case 'exileFromRivalExtra':
      return [...player(ctx.state, opponentIndex(ctx.controllerIndex)).extra];
    // Capitán Bandido: "selecciona un monstruo en el Campo de tu oponente: toma el control".
    case 'takeControl':
      return ids(selectRows(ctx, { ...args, side: 'opponent', zone: 'monster', target: 'selected' }));
    // Gato del Destino: "selecciona 3 Licántropo del Cementerio: barájalos al Mazo".
    case 'returnToDeck': {
      const zones = [].concat(args.from || []);
      if (!zones.length || !zones.every((z) => z === 'graveyard' || z === 'banished')) return null;
      const pl = player(ctx.state, ctx.controllerIndex);
      return zones.flatMap((z) => pl[z]).filter((id) => id !== ctx.sourceInstanceId && matchesCardFilter(cardOf(id), args.filter || {}));
    }
    case 'returnFromGraveyardToDeck':
      return require('./effects/actions').graveyardMonstersToReturn(ctx.state, ctx.controllerIndex, ctx.sourceInstanceId);
    case 'sendFromDeckToGY': {
      const pl = player(ctx.state, ctx.controllerIndex);
      return (args.zones || ['deck']).flatMap((z) => pl[z] || []).filter((id) => matchesCardFilter(cardOf(id), args.filter || { breed: args.breed, family: args.family }));
    }
    case 'summonFromDeck':
    case 'specialSummonFromDeck':
      return summonZonePool(ctx, ['deck'], args);
    case 'summonFromHand':
      return summonZonePool(ctx, ['hand'], args);
    case 'specialSummonFromGY': {
      // "Invoca especial esta carta del Cementerio" (Héroe Fénix): nothing to pick.
      if (args.player === 'opponent' || args.target === 'self') return null;
      const pool = summonZonePool(ctx, ['graveyard'], args);
      if (!args.copiesOfFirst) return pool;
      const first = (ctx.pickedSoFar || []).find((t) => pool.includes(t));
      return first ? pool.filter((id) => id === first || cardOf(id).name === cardOf(first).name) : pool;
    }
    case 'summonFromZones':
      return summonZonePool(ctx, args.zones || ['graveyard'], args);
    case 'summon':
      return summonZonePool(ctx, (args.filter && args.filter.zone) || ['graveyard'], args);
    case 'destroy':
    case 'destroyTarget':
    case 'destroyCards':
      return isSelect(args) ? ids(selectRows(ctx, args).filter((r) => !protectedFromRemoval(ctx, r))) : null;
    case 'exileTarget':
      // Equipo Sunna - Astas de Combate: "exilia 2 cartas del Cementerio del oponente".
      if (args.from === 'graveyard') {
        const sides = args.side === 'opponent' ? [opponentIndex(ctx.controllerIndex)] : args.side === 'self' ? [ctx.controllerIndex] : [ctx.controllerIndex, opponentIndex(ctx.controllerIndex)];
        return sides.flatMap((i) => player(ctx.state, i).graveyard).filter((id) => id !== ctx.sourceInstanceId && matchesCardFilter(cardOf(id), args.filter || {}));
      }
      return ['self', 'allMonsters', 'summoned'].includes(args.target) ? null : ids(selectRows(ctx, { ...args, target: args.target || 'selected' }).filter((r) => !protectedFromRemoval(ctx, r)));
    case 'excavate': {
      // Nothing found is a fine result (it was a dig), so an empty dig is no pick, not "no target".
      const found = fieldActions().excavateCandidates(ctx.state, ctx.controllerIndex, args);
      return found.length ? found : null;
    }
    // Sátiro Vengador: "un monstruo de Hada en tu Cementerio".
    case 'gainVPFromGraveyard':
      return player(ctx.state, ctx.controllerIndex).graveyard.filter((id) => matchesCardFilter(cardOf(id), args.filter || {}));
    // Des - Compilación: "selecciona una Compilación en el Campo".
    case 'decompileMonster':
      return ids(selectRows(ctx, { ...args, target: 'Compilado' }).filter((r) => !r.entry.faceDown));
    case 'compileFromExtra':
      return require('./effects/extraActions').compilableFromExtra(ctx, args);
    case 'applyStatus':
    case 'grantBuff':
    case 'grantAbility':
    case 'damageMonster':
    case 'setAtk':
      return isSelect(args) ? ids(faceUpMonsters(selectRows(ctx, args))) : null;
    // Familiar Mágico: "puede ser equipada a un Mago en el Campo" (one of its controller's, unless
    // `side` says otherwise: Esqueleto Parásito goes on a rival's).
    case 'equipSelfTo':
      return ids(faceUpMonsters(selectRows(ctx, { ...args, side: args.side || 'self', zone: 'monster', target: 'selected' })).filter((r) => !r.entry.isToken));
    // Libro de hechizos - Dragar: the rival's top cards.
    case 'excavateOpponentToGY':
      return require('./effects/extraActions').opponentTopCards(ctx.state, ctx.controllerIndex, args);
    case 'returnCardToHand':
    case 'bounceToHand':
      return isSelect(args) ? ids(selectRows(ctx, args).filter((r) => !r.entry.isToken)) : null;
    case 'poisonZone':
      return zoneTokens(ctx.state);
    case 'corrodeZone':
      return isSelect(args) ? ids(selectRows(ctx, { ...args, side: 'opponent', zone: 'monster' })) : null;
    case 'addCounter':
      return isSelect(args) ? ids(selectRows(ctx, { ...args, side: 'self', excludeSelf: false }).filter((r) => !r.entry.isToken)) : null;
    case 'negateEffect':
    case 'negateEffects':
      return isSelect(args) ? ids(selectRows(ctx, args).filter((r) => !r.entry.isToken && !r.entry.faceDown)) : null;
    case 'changeBeed':
      return ids(faceUpMonsters(selectRows(ctx, { ...args, target: 'selected', excludeSelf: false })).filter((r) => !r.entry.isToken));
    case 'target':
      return ids(faceUpMonsters(selectRows(ctx, { ...args, excludeSelf: false })));
    case 'equipMonster':
    case 'equipMonsterToSelf': {
      const side = args.filter && args.filter.controller === 'opponent' ? 'opponent' : 'any';
      return ids(selectRows(ctx, { ...args, side, target: 'fieldMonsterInAttackPosition', filter: args.filter && args.filter.maxLevel ? { maxLevel: args.filter.maxLevel } : undefined }).filter((r) => !r.entry.isToken));
    }
    // Mimeto: "selecciona 1 Soporte boca arriba de tu oponente" — not a Territorio (it can't be set
    // face-down) nor a monster equipped as an Equipo.
    case 'setCardFaceDown':
      return ids(selectRows(ctx, args).filter((r) => r.kind === 'support' && !r.entry.isMonsterEquip && !protectedFromRemoval(ctx, r) && getCard(r.entry.cardId).subtype !== 'field'));
    // Señora del Gremio: with several cards added at once, which one; a single one isn't shown
    // beforehand (it's in the rival's hand).
    case 'takeAddedCard': {
      const added = require('./effects/extraActions').addedCards(ctx);
      return added.length > 1 ? added : null;
    }
    case 'setFaceDownDefense':
      return isSelect(args) ? ids(selectRows(ctx, { ...args, zone: 'monster' })) : null;
    case 'destroyAndCopyEffect':
    case 'destroyAndGainVP':
      return ids(selectRows(ctx, { ...args, target: 'selected' }).filter((r) => !protectedFromRemoval(ctx, r)));
    case 'destroyUpToHeroCount':
      return ids(selectRows(ctx, { ...args, side: 'opponent', target: 'selected' }).filter((r) => !protectedFromRemoval(ctx, r)));
    default:
      return null;
  }
}

// Distinct names among the Héroe monsters on the whole field (Héroe de la Esperanza).
function heroCount(ctx, countBy = {}) {
  const heroes = fieldRows(ctx.state, 'any', ctx.controllerIndex)
    .filter((r) => r.kind === 'monster' && !r.entry.isToken && !r.entry.faceDown && matchesFilter(r.entry, countBy.filter || { breed: countBy.breed }))
    .map((r) => getCard(r.entry.cardId).name);
  return countBy.uniqueNames === false ? heroes.length : new Set(heroes).size;
}

// How many picks a step takes.
function stepCount(ctx, step) {
  const args = step.args || {};
  if (step.fn === 'destroyUpToHeroCount') return heroCount(ctx, args.countBy);
  // "Destruye cartas en el Campo igual al número de Reinos" (La Tortuga Pagos).
  if (args.countOnField) return require('./effects/conditions').countCardsOnField(ctx.state, ctx.controllerIndex, args.countOnField);
  const { SEARCH_FNS, searchCount } = fieldActions();
  if (SEARCH_FNS.includes(step.fn)) return searchCount(ctx, step.fn, args);
  // "Por cada una" (Equipo Sunna - Plan Maestro): as many as the player picked for step N.
  if (args.countPerPicksOfStep != null) {
    const other = ((ctx.effect && ctx.effect.actions) || [])[args.countPerPicksOfStep];
    const pool = other ? stepPool(ctx, other) || [] : [];
    return (ctx.pickedSoFar || []).filter((t) => pool.includes(t)).length;
  }
  return args.count || 1;
}

// "Puedes activar uno de estos efectos": `choice:<n>` in the picks says which one (`choice:skip`:
// none — only offered for an optional effect).
function chosenIndex(targets) {
  const token = (targets || []).find((t) => typeof t === 'string' && t.startsWith('choice:'));
  if (!token) return null;
  return token === 'choice:skip' ? 'skip' : Number(token.split(':')[1]);
}

// Tokens that travel in `targets` but aren't cards: which alternative, "use it / don't", "that's
// all" for an up-to pick.
const isToken = (t) => typeof t === 'string' && /^(choice|optional|done):/.test(t);

// "Hasta N": the player picks how many, from none up to N (Héroe de la Esperanza).
const isUpTo = (step) => !!((step.args && step.args.upTo) || step.fn === 'destroyUpToHeroCount');

// Whether the player has declined an optional effect ("No usarlo" / "No usar el efecto").
function declined(targets) {
  return (targets || []).some((t) => t === 'optional:no' || t === 'choice:skip');
}

// "Puedes ..." on an automatic effect: ask first whether to use it at all. An optional "uno de
// estos efectos" instead gets a "No usar el efecto" entry among its alternatives.
function pendingOptionalChoice(ctx, effect, targets) {
  if (!effect.optional || effect.choice || declined(targets) || (targets || []).includes('optional:yes')) return null;
  const card = getCard(cardIdFromInstance(ctx.sourceInstanceId));
  return {
    prompt: `¿Usar el efecto de ${card.name}?`,
    options: [
      { instanceId: 'optional:yes', name: 'Usar el efecto', image: card.image },
      { instanceId: 'optional:no', name: 'No usarlo', image: null },
    ],
  };
}

// The steps that will actually run: all of them, or the one alternative chosen.
function activeSteps(effect, targets) {
  const steps = effect.actions || [];
  if (!effect.choice) return steps.map((step, index) => ({ step, index }));
  const idx = chosenIndex(targets);
  return idx === null || idx === 'skip' || !steps[idx] ? [] : [{ step: steps[idx], index: idx }];
}

// Splits `targets` among the steps that have a pool: each takes, in order, up to its count of picks
// that belong to it and weren't taken by an earlier step (or by the cost — `exclude`).
function assignPicks(ctx, effect, targets, exclude = []) {
  const taken = new Set(exclude);
  ctx.pickedSoFar = targets || [];
  return activeSteps(effect, targets).map(({ step, index }) => {
    const pool = stepPool(ctx, step);
    if (!pool) return { step, index, pool: null, picks: null };
    const count = stepCount(ctx, step);
    let picks = (targets || []).filter((t) => !taken.has(t) && pool.includes(t));
    // "Con distinto nombre" (Reina Arpía): each pick rules out the other copies of that card.
    const nameOf = (t) => cardOf(t).name;
    if (step.args && step.args.distinctNames) picks = picks.filter((t, i) => picks.findIndex((p) => nameOf(p) === nameOf(t)) === i);
    picks = picks.slice(0, count);
    picks.forEach((t) => taken.add(t));
    const names = step.args && step.args.distinctNames ? picks.map(nameOf) : [];
    return { step, index, pool: pool.filter((t) => !exclude.includes(t) && (picks.includes(t) || !names.length || !names.includes(nameOf(t)))), picks, count, upTo: isUpTo(step), done: (targets || []).includes(`done:${index}`) };
  });
}

// Labels for "one of these" alternatives: the card's own bullet points right after the sentence
// that offers the choice ("puedes activar uno de estos efectos: • ... • ..."), otherwise a plain
// "Opción N".
function choiceLabels(ctx, effect) {
  const text = String(getCard(cardIdFromInstance(ctx.sourceInstanceId)).effect || '');
  const intro = text.search(/\b(uno|1) de (estos|los)\b/i);
  const rest = intro === -1 ? text : text.slice(intro);
  const bullets = rest.split('•').slice(1).map((b) => b.split('\n')[0].trim()).filter(Boolean);
  return (effect.actions || []).map((_, i) => bullets[i] || `Opción ${i + 1}`);
}

const SHOWS_RIVAL_CARDS = new Set(['exileFromRivalExtra', 'excavateOpponentToGY']);

const STEP_PROMPTS = {
  flipOver: 'Elige el monstruo que volteas',
  exileFromRivalExtra: 'Mazo-C de tu oponente: elige la carta que exilias',
  destroy: 'Elige la carta que se destruye',
  destroyTarget: 'Elige la carta que se destruye',
  destroyCards: 'Elige la carta que se destruye',
  destroyAndCopyEffect: 'Elige la carta que se destruye',
  compileFromExtra: 'Elige la Compilación que compilas',
  decompileMonster: 'Elige la Compilación que se descompila',
  gainVPFromGraveyard: 'Elige el monstruo de tu Cementerio',
  excavate: 'Elige la carta excavada que añades a tu Mano',
  excavateOpponentToGY: 'Elige la carta excavada que envías al Cementerio',
  equipSelfTo: 'Elige el monstruo al que se equipa',
  setCardFaceDown: 'Elige el Soporte que pones boca abajo',
  takeAddedCard: 'Elige la carta que añades a tu Mano',
  setAtk: 'Elige el monstruo cuyo Atk cambia',
  destroyAndGainVP: 'Elige la carta que se destruye',
  setFaceDownDefense: 'Elige el monstruo que pasa a defensa boca abajo',
  destroyUpToHeroCount: 'Elige las cartas que se destruyen',
  exileTarget: 'Elige la carta que se exilia',
  negateEffect: 'Elige la carta cuyos efectos se niegan',
  negateEffects: 'Elige la carta cuyos efectos se niegan',
  target: 'Elige el objetivo',
  applyStatus: 'Elige el monstruo afectado',
  grantBuff: 'Elige el monstruo afectado',
  damageMonster: 'Elige el monstruo afectado',
  changeBeed: 'Elige el monstruo que cambia de tipo',
  equipMonster: 'Elige el monstruo que se equipa',
  equipMonsterToSelf: 'Elige el monstruo que se equipa',
  returnCardToHand: 'Elige la carta que vuelve a la mano',
  returnFromGraveyardToDeck: 'Elige los monstruos que vuelven al Mazo',
  returnToDeck: 'Elige las cartas que vuelven al Mazo',
  changePosition: 'Elige el monstruo que pasa a defensa boca abajo',
  takeControl: 'Elige el monstruo del que tomas el control',
  bounceToHand: 'Elige la carta que vuelve a la mano',
  addCounter: 'Elige la carta que recibe los contadores',
  corrodeZone: 'Elige la zona que se corroe',
  poisonZone: 'Elige la zona que se intoxica',
  sendFromDeckToGY: 'Elige la carta de tu Mazo que envías al Cementerio',
  summonFromDeck: 'Elige el monstruo que invocas',
  specialSummonFromDeck: 'Elige el monstruo que invocas',
  summonFromHand: 'Elige el monstruo que invocas',
  specialSummonFromGY: 'Elige el monstruo que invocas',
  summonFromZones: 'Elige el monstruo que invocas',
  summon: 'Elige el monstruo que invocas',
};

function describeCandidate(state, id, viewerIndex = null) {
  if (isZoneToken(id)) {
    const { ownerIndex, zone, slot } = parseZoneToken(id);
    return { instanceId: id, name: `Zona de ${zone === 'support' ? 'Soporte' : 'Monstruo'} ${slot + 1} ${ownerIndex === viewerIndex ? 'tuya' : 'del rival'}`, image: null };
  }
  const { getFieldMonster } = require('./zones');
  const m = getFieldMonster(state, id);
  if (m && m.isToken) return { instanceId: id, name: m.tokenDef.name, image: null };
  const card = cardOf(id);
  return { instanceId: id, cardId: card._id.toString(), name: card.name, image: card.image };
}

// What the player still has to decide before this effect can be used (an alternative to apply, or
// a pick for one of its steps), as { options, prompt } — or null when nothing's left to ask.
// `exclude`: cards already spoken for (the cost's picks).
function pendingEffectChoice(ctx, effect, targets = [], exclude = []) {
  if (effect.choice && chosenIndex(targets) === null) {
    const image = getCard(cardIdFromInstance(ctx.sourceInstanceId)).image;
    const options = choiceLabels(ctx, effect).map((name, i) => ({ instanceId: `choice:${i}`, name, image }));
    if (effect.optional) options.push({ instanceId: 'choice:skip', name: 'No usar el efecto', image: null });
    return { prompt: 'Elige qué efecto aplicar', options };
  }
  for (const { step, index, pool, picks, count, upTo, done } of assignPicks(ctx, effect, targets, exclude)) {
    if (!pool) continue;
    if (picks.length >= count) continue;
    const remaining = pool.filter((t) => !(targets || []).includes(t));
    if (upTo) {
      // "Hasta N": always the player's call — one pick at a time, until they say that's all.
      if (done || remaining.length === 0) continue;
      return {
        prompt: `${(step.args && step.args.prompt) || STEP_PROMPTS[step.fn] || 'Elige un objetivo'} (hasta ${count}; llevas ${picks.length})`,
        options: [...remaining.map((id) => describeCandidate(ctx.state, id, ctx.controllerIndex)), { instanceId: `done:${index}`, name: picks.length ? 'Terminar' : 'No elegir ninguna', image: null }],
      };
    }
    // Rulebook: the player always makes the pick, even with a single candidate (only an empty pool
    // has nothing to ask).
    if (remaining.length === 0) continue;
    return {
      prompt: (step.args && step.args.prompt) || STEP_PROMPTS[step.fn] || 'Elige un objetivo',
      // "Mira el Mazo-C de tu oponente": the cards it lets its player see, hidden otherwise.
      options: remaining.map((id) => ({ ...describeCandidate(ctx.state, id, ctx.controllerIndex), ...(SHOWS_RIVAL_CARDS.has(step.fn) ? { revealed: true } : {}) })),
    };
  }
  return null;
}

// Refuses activating something that has nothing to act on ("Solo si hay un objetivo válido"):
// a step that always needs a target, or the effect's first step — what the card is about ("Agrega
// a tu mano un monstruo...", "Destruye una carta...") — with nothing it could pick. Later steps
// aren't judged up front: an earlier step may be what gives them something to pick. An "hasta N"
// step can pick none, so it never blocks.
function hasNoLegalTarget(ctx, effect) {
  const steps = assignPicks(ctx, effect, [], []);
  const empty = ({ pool, upTo }) => pool && pool.length === 0 && !upTo;
  // `required` on a step: the card can't be activated without enough for it (Sacrificio memorable
  // needs a monster on each side; Refuerzos, 2 monsters in the Cementerio to shuffle back).
  if (steps.some((s) => s.pool && s.step.args && s.step.args.required && s.pool.length < (s.count || 1))) return true;
  if (steps.some((s) => empty(s) && TARGET_REQUIRED.has(s.step.fn))) return true;
  return steps.length > 0 && steps[0].index === 0 && empty(steps[0]);
}
const TARGET_REQUIRED = new Set(['equipSelfTo', 'negateEffect', 'negateEffects', 'target', 'changeBeed', 'equipMonster', 'equipMonsterToSelf', 'destroyAndCopyEffect', 'destroyAndGainVP']);

module.exports = { parseZoneToken, choiceLabels, stepPool, stepCount, assignPicks, activeSteps, chosenIndex, pendingEffectChoice, pendingOptionalChoice, declined, isToken, isUpTo, hasNoLegalTarget, canAffect, selectRows, fieldRows, describeCandidate, getEffect };

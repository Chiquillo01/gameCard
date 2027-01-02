// Action steps the effect data used without the engine knowing them. Registered into the action
// registry by actions.js. Each takes (ctx, args, targets) like every other step; `targets` are the
// picks targets.js assigned to it.
const { getCard } = require('../cardIndex');
const { player, opponentIndex, log, getFieldMonster, findInstanceLocation, removeFromZone, findEmptySlot, corrodedSlots } = require('../zones');
const { cardIdFromInstance } = require('../deckUtils');
const { addTempMod, ctxSource } = require('../statMods');

const isContinuous = (ctx) => !!(ctx.effect && ctx.effect.type === 'continuous');
const allMonsters = (state) => state.players.flatMap((p) => p.field.monsters).filter(Boolean);
const lazy = () => require('./actions');

function fieldRowOf(state, instanceId) {
  const loc = findInstanceLocation(state, instanceId);
  if (!loc || !loc.zone.startsWith('field:')) return null;
  const pl = state.players[loc.ownerIndex];
  const entry = loc.zone === 'field:monster' ? pl.field.monsters[loc.slot] : loc.zone === 'field:support' ? pl.field.support[loc.slot] : pl.field.territory;
  return { entry, ownerIndex: loc.ownerIndex, kind: loc.zone === 'field:monster' ? 'monster' : 'support' };
}

// "Selecciona un [Monstruo/Compilado]: <efecto>" (Sello Temporal, Descompilación): runs the nested
// step on the picked card, with the outer step's duration when the nested one doesn't say.
function target(ctx, args, targets) {
  const nested = args.effect;
  if (!nested || !nested.fn || !(targets && targets.length)) return;
  lazy().runAction(ctx, { fn: nested.fn, args: { duration: args.duration, ...(nested.args || {}) } }, targets);
}

// Fairy leave bonus: "roba N y genera M píxeles", at most `limitPerTurn` times a turn.
function fairyLeaveBonus(ctx, args) {
  const state = ctx.state;
  state.turnLimits = state.turnLimits || {};
  const key = `${state.turnNumber}:fairyLeaveBonus:${ctx.controllerIndex}`;
  if ((state.turnLimits[key] || 0) >= (args.limitPerTurn || Infinity)) return;
  state.turnLimits[key] = (state.turnLimits[key] || 0) + 1;
  if (args.draw) require('../draw').drawCards(state, ctx.controllerIndex, args.draw, { fromEffect: true });
  if (args.pixels) player(state, ctx.controllerIndex).pixelcoins += args.pixels;
}

// Viaje de Unión: "hasta el final del turno, si tu oponente añade cartas de su Mazo a su Mano, roba".
function afterOpponentSearch(ctx) {
  ctx.state.mirrors = ctx.state.mirrors || [];
  ctx.state.mirrors.push({ ownerIndex: ctx.controllerIndex, event: 'search', expiresTurn: ctx.state.turnNumber });
}

// Licántropo Mago: "hasta el final del turno esta carta gana el nombre y nivel del Licano enviado" —
// the card the cost milled (ctx.costPaid) or an earlier step moved (ctx.movedCards).
function copyNameAndLevel(ctx) {
  const source = [...(ctx.movedCards || []), ...(ctx.costPaid || []), ...(ctx.paidCards || [])].find((id) => id !== ctx.sourceInstanceId);
  const self = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (!source || !self) return;
  const card = getCard(cardIdFromInstance(source));
  self.nameOverride = { name: card.name, level: card.level, expiresTurn: ctx.state.turnNumber };
  log(ctx.state, `${getCard(self.cardId).name} pasa a llamarse ${card.name} (nivel ${card.level}) hasta el final del turno.`);
}

// --- Monsters equipped as an Equipo (Carnívora Come Hombres / Bestia-Moss) -------------------
// The picked monster leaves its zone and sits in the equipping card's controller's support zone as
// an Equipo attached to it; when the Carnívora leaves, it goes to its owner's Cementerio with the
// rest of its Equipo cards (zones.releaseEquipment).
function equipTo(ctx, holderId, targets) {
  const holder = getFieldMonster(ctx.state, holderId);
  if (!holder) return;
  const pl = player(ctx.state, ctx.controllerIndex);
  const limit = holder.equipLimit || 1;
  (targets || []).forEach((id) => {
    const equipped = lazy().equipsOn(ctx.state, holderId).filter((s) => s.isMonsterEquip).length;
    if (equipped >= limit) {
      log(ctx.state, `${getCard(holder.cardId).name} no puede tener más monstruos equipados.`);
      return;
    }
    const row = fieldRowOf(ctx.state, id);
    if (!row || row.kind !== 'monster' || row.entry.isToken || id === holderId) return;
    const blocked = corrodedSlots(pl, 'support');
    const free = pl.field.support.map((s, i) => (s === null && !blocked.includes(i) ? i : -1)).filter((i) => i >= 0);
    if (!free.length) {
      log(ctx.state, 'No hay espacio en la zona de Apoyo para equiparlo.');
      return;
    }
    if (free.length === 1) {
      equipIntoSlot(ctx.state, ctx.controllerIndex, id, holderId, free[0]);
      return;
    }
    // Rulebook: the player picks where a card lands — the monster stays where it is until they do
    // (effectEngine.resolveTriggerChoice → equipFromChoice).
    ctx.state.pendingTriggerChoices = ctx.state.pendingTriggerChoices || [];
    ctx.state.pendingTriggerChoices.push({
      kind: 'slot',
      purpose: 'equip',
      zone: 'support',
      controllerIndex: ctx.controllerIndex,
      sourceInstanceId: id,
      holderId,
      slots: free,
      prompt: `Elige en qué zona de Apoyo colocas ${getCard(cardIdFromInstance(id)).name}`,
    });
  });
}

// Puts monster `id` in `slot` of the controller's support zone as an Equipo of `holderId`.
function equipIntoSlot(state, controllerIndex, id, holderId, slot) {
  const pl = player(state, controllerIndex);
  const holder = getFieldMonster(state, holderId);
  const loc = findInstanceLocation(state, id);
  if (!holder || !loc || loc.zone !== 'field:monster' || pl.field.support[slot] !== null) return false;
  // A Compilación that becomes an Equipo (Esqueleto Parásito) leaves its materials behind.
  require('../zones').releaseMaterials(state, state.players[loc.ownerIndex].field.monsters[loc.slot], loc.ownerIndex, 'graveyard');
  removeFromZone(state, id, loc);
  pl.field.support[slot] = { instanceId: id, cardId: cardIdFromInstance(id), faceDown: false, equippedTo: holderId, isMonsterEquip: true };
  log(state, `${getCard(cardIdFromInstance(id)).name} queda equipado a ${holder.isToken ? holder.tokenDef.name : getCard(holder.cardId).name}.`);
  return true;
}

function equipFromChoice(state, pending, slot) {
  return equipIntoSlot(state, pending.controllerIndex, pending.sourceInstanceId, pending.holderId, slot);
}

function equipMonster(ctx, args, targets) {
  equipTo(ctx, ctx.sourceInstanceId, targets);
}

function equipMonsterToSelf(ctx, args, targets) {
  equipTo(ctx, ctx.sourceInstanceId, targets);
}

// "Por cada carta equipada, gana +X Atk" — continuous, so it follows the equips as they come and go.
function buffPerEquip(ctx, args) {
  const self = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (!self) return;
  const count = lazy().equipsOn(ctx.state, ctx.sourceInstanceId).length;
  addTempMod(self, { atk: (args.atk || 0) * count, def: (args.def || 0) * count }, `${count} equipo(s)`);
}

// How many monsters it can have equipped at once (1 for Carnívora Come Hombres, 2 for Bestia-Moss).
function limitEquipCount(ctx, args) {
  const self = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (self) self.equipLimit = Math.max(self.equipLimit || 0, args.max || 1);
}

function raiseEquipLimit(ctx, args) {
  limitEquipCount(ctx, args);
}

// --- Engranaje counters ----------------------------------------------------------------------
function countersOnField(state, counter) {
  return state.players.flatMap((p) => [...p.field.monsters, ...p.field.support, p.field.territory]).filter(Boolean)
    .reduce((sum, e) => sum + ((e.counters || {})[counter] || 0), 0);
}

function countersFor(ctx, args) {
  if (args.scope === 'field') return countersOnField(ctx.state, args.counter);
  const self = lazy().fieldEntry(ctx.state, ctx.sourceInstanceId);
  return self ? ((self.counters || {})[args.counter] || 0) : 0;
}

// "Gana +X Atk/Vida por cada Engranaje" (continuous).
function statFromCounterCount(ctx, args) {
  const self = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (!self) return;
  const count = countersFor(ctx, args);
  const amount = count * (args.multiplier || 1);
  const stats = args.stats || ['atk'];
  addTempMod(self, { atk: stats.includes('atk') ? amount : 0, def: stats.includes('def') ? amount : 0 }, `${count} contador(es)`);
}

// "Su Atk/Vida es igual a X por cada Engranaje" (continuous) — overrides the printed value.
function setStatsByCounters(ctx, args) {
  const self = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (!self) return;
  const count = countersFor(ctx, args);
  const value = count * (args.multiplier || 1);
  const stats = args.stats || [];
  addTempMod(self, { atk: stats.includes('atk') ? value - self.baseAtk : 0, def: stats.includes('def') ? value - self.baseDef : 0 }, `${count} contador(es)`);
}

// "Si es usado como material, sus Engranajes pasan al monstruo compilado".
function transferCounters(ctx, args) {
  const compiled = ctx.event && getFieldMonster(ctx.state, ctx.event.compiledInstanceId);
  const from = (ctx.materialCounters || {})[args.counter] || 0;
  if (!compiled || !from) return;
  compiled.counters = compiled.counters || {};
  compiled.counters[args.counter] = (compiled.counters[args.counter] || 0) + from;
}

// Banshee: "tira un dado e inflige X por el resultado".
function damageOpponentByDiceRoll(ctx, args) {
  const roll = 1 + Math.floor(Math.random() * 6);
  log(ctx.state, `El dado sale ${roll}.`);
  lazy().registry.damageOpponent(ctx, { amount: roll * (args.multiplier || 1) });
}

// Íncubo: "Los monstruos que estén en la misma columna que esta carta pierden -2 Atk/Vida".
function debuffColumn(ctx, args) {
  lazy().columnMonsters(ctx.state, ctx.sourceInstanceId).forEach((m) => addTempMod(m, { atk: args.atk, def: args.def }, ctxSource(ctx)));
}

// Héroe de la Esperanza: destroys the picked rival cards, up to the number of Héroe monsters with
// different names on the field (targets.js sizes the pick); ctx.destroyedCount feeds the next step.
function destroyUpToHeroCount(ctx, args, targets) {
  require('./fieldActions').destroy(ctx, { ...args, target: 'selected', side: 'opponent' }, targets || []);
}

// "Genera N píxel por cada carta destruida" / "roba 1 carta por cada carta destruida".
function generatePixelsPerCardDestroyed(ctx, args) {
  const n = (ctx.destroyedCount || 0) * (args.amount || 1);
  if (n) player(ctx.state, ctx.controllerIndex).pixelcoins += n;
}

function drawCardsPerDestroyed(ctx, args) {
  const n = (ctx.destroyedCount || 0) * (args.amount || 1);
  if (n) require('../draw').drawCards(ctx.state, ctx.controllerIndex, n, { fromEffect: true });
}

// Motor de Engranaje: "no puede ser objetivo de ataques ni efectos de cartas" (continuous flag,
// read by targets.canAffect and combat.js).
function cannotBeTargeted(ctx) {
  const self = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (self) self.untargetable = true;
}

// Héroe Berserker: "Todos los monstruos oponentes pierden Atk igual al combinado de los materiales
// usados para la invocación de este monstruo".
function debuffAllByMaterialsAtk(ctx) {
  const self = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (!self) return;
  const total = (self.materials || []).reduce((sum, id) => sum + (getCard(cardIdFromInstance(id)).atk || 0), 0);
  if (!total) return;
  player(ctx.state, opponentIndex(ctx.controllerIndex)).field.monsters.filter(Boolean).forEach((m) => addTempMod(m, { atk: -total }, ctxSource(ctx)));
}

// Gigante Elemental: "Inmune a los efectos de los monstruos cuyos atributos se hayan utilizado para
// la invocación de este monstruo" (targets.canAffect reads `immuneAttributes`).
function immuneToEffectsFromMaterialsAttributes(ctx) {
  const self = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (!self) return;
  self.immuneAttributes = [...new Set((self.materials || []).map((id) => getCard(cardIdFromInstance(id)).attribute))];
}

// Héroe Corrupto: "Los monstruos de tu oponente pierden el mismo Atk/Vida que esta carta" — the
// change the previous step (its own per-Héroe loss) just applied to it.
function mirrorStatToOpponent(ctx) {
  const change = ctx.lastScaledBuff;
  if (!change) return;
  player(ctx.state, opponentIndex(ctx.controllerIndex)).field.monsters.filter(Boolean).forEach((m) => addTempMod(m, change, ctxSource(ctx)));
}

// Lich: "Tu oponente pierde 5 VP cada vez que activa un efecto" — continuous; chain.addLink charges it.
function imposeActivationCost(ctx, args) {
  const who = args.target === 'self' ? ctx.controllerIndex : opponentIndex(ctx.controllerIndex);
  const pl = player(ctx.state, who);
  pl.activationTax = (pl.activationTax || 0) + ((args.cost && args.cost.vp) || 0);
}

// Static rules read straight from the card data elsewhere (cardIndex.extraAttributesOf,
// summon.allowsSameTurnDecompile): nothing to do when "run".
function gainAttribute() {}
function gainFamily() {}
function gainName() {}
function ownStandbyEveryTurn() {}
function onlySummonedBy() {}
function summonRequires() {}

// Safira: "no puede ser seleccionada por efectos de monstruos, excepto Dragón" (by: 'monster') or
// "por efectos de cartas, excepto Monstruos Dragón" (by: 'any'). targets.selectRows reads the flag.
function untargetableBy(ctx, args) {
  const rule = { by: args.by || 'any', unless: args.unless || null };
  // With a filter it covers the controller's matching monsters (Orco Jefe: "los Orco que controles").
  if (args.filter) {
    const { matchesFilter } = require('../filters');
    player(ctx.state, ctx.controllerIndex).field.monsters.filter((m) => m && matchesFilter(m, args.filter)).forEach((m) => { m.untargetableBy = rule; });
    return;
  }
  const m = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (m) m.untargetableBy = rule;
}

// "Todos los monstruos que no sean Orco en el Campo cambian a Posición de Ataque".
function forceAttackPosition(ctx, args) {
  const { matchesFilter } = require('../filters');
  ctx.state.players.flatMap((p) => p.field.monsters).filter((m) => m && !m.faceDown && matchesFilter(m, args.filter || {})).forEach((m) => {
    m.position = 'attack';
    m.forcedAttack = true;
  });
}

// El Duende Elegido: "niega ese efecto, destruye la carta y, durante el resto del turno, no se pueden
// activar efectos con el mismo nombre que la carta negada".
function negateDestroyAndBan(ctx) {
  const actions = lazy();
  const negated = actions.registry.negateActivation(ctx);
  if (!negated) return;
  const name = getCard(cardIdFromInstance(negated.sourceInstanceId)).name;
  const { moveToZone } = require('../zones');
  moveToZone(ctx.state, negated.sourceInstanceId, 'graveyard');
  ctx.state.bannedNames = (ctx.state.bannedNames || []).filter((b) => b.turn === ctx.state.turnNumber);
  ctx.state.bannedNames.push({ name, turn: ctx.state.turnNumber });
  log(ctx.state, `Durante el resto del turno no se pueden activar efectos de "${name}".`);
}

// "Duplica los cambios positivos de los monstruos Bestia en tu Campo" (Mantícora): marks them;
// recomputeContinuous doubles their gains once every other change is in.
function doublePositiveMods(ctx, args) {
  const { matchesFilter } = require('../filters');
  player(ctx.state, ctx.controllerIndex).field.monsters
    .filter((m) => m && matchesFilter(m, args.filter || {}))
    .forEach((m) => { m.doublesPositiveMods = true; });
}

// "La disminución de Atk y Vida de los monstruos de tu oponente se duplica" (Mantícora): the same,
// for what the monsters of that side lose.
function doubleNegativeMods(ctx, args) {
  const { matchesFilter } = require('../filters');
  const side = args.side === 'opponent' ? opponentIndex(ctx.controllerIndex) : ctx.controllerIndex;
  player(ctx.state, side).field.monsters
    .filter((m) => m && matchesFilter(m, args.filter || {}))
    .forEach((m) => { m.doublesNegativeMods = true; });
}

// "Pon al monstruo en defensa boca abajo (y este no puede cambiar su posición de batalla)" — the
// picked monsters, or all of the rival's with `target: 'allEnemyMonsters'` (Safira, la Reina Dragón).
function setFaceDownDefense(ctx, args, targets) {
  const { canAffect } = require('../targets');
  const list = args.target === 'allEnemyMonsters'
    ? player(ctx.state, opponentIndex(ctx.controllerIndex)).field.monsters.filter(Boolean)
    : (targets || []).map((id) => getFieldMonster(ctx.state, id)).filter(Boolean);
  list.filter((m) => canAffect(ctx, m)).forEach((m) => {
    m.position = 'defense';
    m.faceDown = true;
    if (args.lockPosition) m.positionLocked = true;
  });
  if (list.length) log(ctx.state, `${list.length === 1 ? 'Un monstruo pasa' : `${list.length} monstruos pasan`} a defensa boca abajo${args.lockPosition ? ' y no pueden cambiar su posición' : ''}.`);
}

// Raíces Durmientes: "si está boca abajo, voltéala boca arriba. Si está boca arriba, ponla boca abajo
// en Defensa". Turned face-up by an effect it still counts as volteada, and stays in Defensa.
function flipOver(ctx, args, targets) {
  (targets || []).forEach((id) => {
    const m = getFieldMonster(ctx.state, id);
    if (!m || m.isToken) return;
    if (m.faceDown) {
      m.faceDown = false;
      log(ctx.state, `${getCard(m.cardId).name} es volteado boca arriba (por ${ctxSource(ctx)}).`);
      require('../effectEngine').fireTrigger(ctx.state, 'flipped', { instanceId: id });
      return;
    }
    lazy().registry.changePosition(ctx, { position: 'defenseDown' }, [id]);
  });
}

// Saqueadora de Bóvedas: the card picked from the rival's Mazo-C goes to their Exilio.
function exileFromRivalExtra(ctx, args, targets) {
  const rival = player(ctx.state, opponentIndex(ctx.controllerIndex));
  (targets || []).filter((id) => rival.extra.includes(id)).forEach((id) => {
    require('../zones').moveToZone(ctx.state, id, 'banished');
    log(ctx.state, `${getCard(cardIdFromInstance(id)).name} es exiliada del Mazo-C de ${rival.userId}.`);
  });
}

// "Al final del turno: X" from a card that won't be on the field by then (Todo o Nada): kept on the
// state as plain data and run by turns.runEndOfTurnSteps.
function atEndOfTurn(ctx, args) {
  ctx.state.endOfTurnSteps = ctx.state.endOfTurnSteps || [];
  ctx.state.endOfTurnSteps.push({ controllerIndex: ctx.controllerIndex, sourceInstanceId: ctx.sourceInstanceId, turn: ctx.state.turnNumber, step: args.step });
}

// Nada Fuera de lo Normal: "niega el efecto y destruye ese monstruo" (if it's still on the field).
function negateAndDestroy(ctx) {
  const negated = lazy().registry.negateActivation(ctx);
  if (negated && getFieldMonster(ctx.state, negated.sourceInstanceId)) require('./fieldActions').destroy(ctx, { target: 'selected' }, [negated.sourceInstanceId]);
}

// "Si lo haces, esta carta gana su Atk y Vida" (Grifo, Hipogrifo): the printed stats of what the
// previous step summoned, for good.
function gainStatsOfSummoned(ctx) {
  const { addPermanentMod } = require('../statMods');
  const self = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (!self) return;
  (ctx.lastSummoned || []).forEach((id) => {
    const card = getCard(cardIdFromInstance(id));
    addPermanentMod(self, { atk: card.atk || 0, def: card.def || 0 }, card.name);
    log(ctx.state, `${getCard(self.cardId).name} gana el Atk y la Vida de ${card.name}.`);
  });
}
function allowDecompileSameTurn() {}

// Drácula: "Destruye 1 carta en el Campo y gana VP igual a su Atk".
function destroyAndGainVP(ctx, args, targets) {
  const id = (targets || [])[0];
  if (!id) return;
  const m = getFieldMonster(ctx.state, id);
  const atk = m ? Math.max(0, m.baseAtk + ((m.tempBuff || {}).atk || 0)) : 0;
  require('./fieldActions').destroy(ctx, { target: 'selected' }, [id]);
  if (ctx.destroyedCount && atk) lazy().registry.gainVP(ctx, { amount: atk, recover: !!args.recover });
}

// Paseo Temporal: "Añade otro turno después de este pero no puedes atacar este turno".
function addExtraTurn(ctx, args) {
  const who = args.player === 'opponent' ? opponentIndex(ctx.controllerIndex) : ctx.controllerIndex;
  ctx.state.extraTurns = ctx.state.extraTurns || {};
  ctx.state.extraTurns[who] = (ctx.state.extraTurns[who] || 0) + (args.count || 1);
  log(ctx.state, `${player(ctx.state, who).userId} jugará otro turno después de este.`);
}

function disableAttacks(ctx, args) {
  const who = args.player === 'opponent' ? opponentIndex(ctx.controllerIndex) : ctx.controllerIndex;
  ctx.state.attackBans = ctx.state.attackBans || {};
  ctx.state.attackBans[who] = ctx.state.turnNumber;
}

// "Compila un monstruo [filter] desde tu Mazo-C" (Avispa de Respaldo): the Compilaciones in the
// player's Mazo-C that match and could be compiled right now.
function compilableFromExtra(ctx, args) {
  const { matchesCardFilter } = require('../filters');
  const { compileInfo } = require('../compileInfo');
  const pl = player(ctx.state, ctx.controllerIndex);
  return pl.extra.filter((id) => matchesCardFilter(getCard(cardIdFromInstance(id)), args.filter || {}, 'extra') && compileInfo(ctx.state, ctx.controllerIndex, id, { defaultZones: args.zones }).ready);
}

// Compiles the picked one (the only one, if there's no choice): its player picks the materials, when
// there is more than one way to meet its recipe, and then its zone.
function compileFromExtra(ctx, args, targets) {
  const candidates = compilableFromExtra(ctx, args);
  const chosen = (targets || []).find((id) => candidates.includes(id)) || (candidates.length === 1 ? candidates[0] : null);
  if (!chosen) {
    log(ctx.state, 'No hay ninguna Compilación que se pueda compilar.');
    return;
  }
  const pending = { kind: 'materials', controllerIndex: ctx.controllerIndex, instanceId: chosen, sourceInstanceId: chosen, defaultZones: args.zones };
  const choice = askMaterials(ctx.state, pending, []);
  if (choice) {
    ctx.state.pendingTriggerChoices = ctx.state.pendingTriggerChoices || [];
    ctx.state.pendingTriggerChoices.push({ ...pending, ...choice });
  }
}

// One step of picking the materials: the next pick to ask for ({ options, prompt }), or null once
// they are settled — the compiled monster's zone is asked for then.
function askMaterials(state, pending, picks) {
  const { controllerIndex, instanceId: chosen, defaultZones } = pending;
  const name = getCard(cardIdFromInstance(chosen)).name;
  const step = require('../compileInfo').materialChoice(state, controllerIndex, chosen, picks, defaultZones);
  if (step && step.options) {
    const { describeCandidate } = require('../targets');
    return { options: step.options.map((id) => describeCandidate(state, id)), prompt: `Elige el material ${step.number} de ${step.total} para compilar ${name}` };
  }
  if (!step) {
    log(state, `Ya no hay materiales para compilar ${name}.`);
    return null;
  }
  const { materials } = step;
  const freeing = materials.filter((id) => player(state, controllerIndex).field.monsters.some((m) => m && m.instanceId === id));
  require('../placement').requestPlacement(state, {
    purpose: 'effectCompile',
    controllerIndex,
    instanceId: chosen,
    sourceInstanceId: chosen,
    materials,
    freeing,
    defaultZones,
    prompt: `Elige dónde compilas ${name}`,
  });
  return null;
}

// --- Nacimiento de la Magia ----------------------------------------------------------------------

// Familiar Mágico: "esta carta puede ser equipada a un Humano en el Campo" — the card leaves its
// monster zone and sits in its controller's support zone as an Equipo of the picked monster.
function equipSelfTo(ctx, args, targets) {
  const holderId = (targets || [])[0];
  const holder = getFieldMonster(ctx.state, holderId);
  const self = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (!holder || !self || holderId === ctx.sourceInstanceId) return;
  const pl = player(ctx.state, ctx.controllerIndex);
  const blocked = corrodedSlots(pl, 'support');
  const free = pl.field.support.map((s, i) => (s === null && !blocked.includes(i) ? i : -1)).filter((i) => i >= 0);
  if (!free.length) {
    log(ctx.state, 'No hay espacio en la zona de Apoyo para equiparlo.');
    return;
  }
  if (free.length === 1) {
    equipIntoSlot(ctx.state, ctx.controllerIndex, ctx.sourceInstanceId, holderId, free[0]);
    return;
  }
  ctx.state.pendingTriggerChoices = ctx.state.pendingTriggerChoices || [];
  ctx.state.pendingTriggerChoices.push({
    kind: 'slot',
    purpose: 'equip',
    zone: 'support',
    controllerIndex: ctx.controllerIndex,
    sourceInstanceId: ctx.sourceInstanceId,
    holderId,
    slots: free,
    prompt: `Elige en qué zona de Apoyo colocas ${getCard(self.cardId).name}`,
  });
}

// What an equipped Familiar gives its Humano (continuous, `whileEquipped`): `flags` set on the
// monster it's equipped to ("no puede ser destruido en Batalla" / "no puede ser Exiliado" / "no
// puede ser seleccionado con efectos de cartas"). recomputeContinuous clears them first.
const EQUIP_FLAGS = ['cannotBeDestroyedByBattle', 'cannotBeExiledByEffects', 'untargetable'];
function grantEquippedFlags(ctx, args, targets) {
  (targets || []).map((id) => getFieldMonster(ctx.state, id)).filter(Boolean).forEach((m) => {
    EQUIP_FLAGS.filter((f) => args.flags && args.flags[f]).forEach((f) => { m[f] = true; });
  });
}

// Libro de hechizos - Dragar: "excava las 3 primeras cartas del Mazo de tu oponente y envía una de
// las cartas excavadas al Cementerio" — the one the player picked (targets.js pools the top cards).
function opponentTopCards(state, controllerIndex, args) {
  return player(state, opponentIndex(controllerIndex)).deck.slice(0, args.cards || 3);
}

function excavateOpponentToGY(ctx, args, targets) {
  const oppIdx = opponentIndex(ctx.controllerIndex);
  const top = opponentTopCards(ctx.state, ctx.controllerIndex, args);
  if (!top.length) return;
  log(ctx.state, `Se excavan ${top.map((id) => getCard(cardIdFromInstance(id)).name).join(', ')} del Mazo de ${player(ctx.state, oppIdx).userId}.`);
  const picked = (targets || []).filter((id) => top.includes(id)).slice(0, args.count || 1);
  const { moveToZone } = require('../zones');
  picked.forEach((id) => {
    moveToZone(ctx.state, id, 'graveyard');
    log(ctx.state, `${getCard(cardIdFromInstance(id)).name} va al Cementerio.`);
    require('../effectEngine').announceSentToGraveyard(ctx.state, id, oppIdx, { from: 'deck', reason: 'effect' });
  });
}

// Biblioteca Ancestral: "selecciona todos los \"Libro de hechizos\" que estén en Cementerio:
// devuelve esos objetivos al Mazo" — every matching card in its controller's Cementerio, shuffled in.
function returnAllToDeck(ctx, args) {
  const pl = player(ctx.state, ctx.controllerIndex);
  const { matchesCardFilter } = require('../filters');
  const { moveToZone } = require('../zones');
  const from = args.from || 'graveyard';
  const list = (pl[from] || []).filter((id) => matchesCardFilter(getCard(cardIdFromInstance(id)), args.filter || {}));
  list.forEach((id) => moveToZone(ctx.state, id, 'deck', undefined, { deckPosition: 'shuffle' }));
  if (list.length) log(ctx.state, `${pl.userId} devuelve al Mazo ${list.map((id) => getCard(cardIdFromInstance(id)).name).join(', ')}.`);
  // "...y roba 1 carta por cada carta regresada".
  if (list.length && args.drawPerCard) require('../draw').drawCards(ctx.state, ctx.controllerIndex, list.length * args.drawPerCard, { fromEffect: true });
}

// Anciana de los libros: "tu oponente solo puede jugar cartas en el turno que sea el jugador
// activo" (continuous: chain.linkBlockReason reads the flag).
function restrictOpponentToOwnTurn(ctx) {
  player(ctx.state, opponentIndex(ctx.controllerIndex)).onlyOwnTurn = true;
}

// Biblioteca Ancestral: "las cartas \"Libro de hechizos\" ven reducido su costo de activación en 1
// y pueden ser activados en el turno de tu oponente desde la Mano" (continuous; costs.payPixels and
// support.handActivationAllowed read these).
function empowerCards(ctx, args) {
  const pl = player(ctx.state, ctx.controllerIndex);
  if (args.costReduction) pl.costReductions = [...(pl.costReductions || []), { filter: args.filter || {}, amount: args.costReduction }];
  if (args.fromHandOnOpponentTurn) pl.handOnOpponentTurn = [...(pl.handOnOpponentTurn || []), args.filter || {}];
}

// Bibliotecaria: "roba 1 carta por cada \"Libro de hechizos\" usado en este turno".
function drawPerActivatedThisTurn(ctx, args) {
  const n = require('./conditions').activatedThisTurn(ctx.state, ctx.controllerIndex, args.filter) * (args.amount || 1);
  if (n) require('../draw').drawCards(ctx.state, ctx.controllerIndex, n, { fromEffect: true });
}

// --- DAI: the Gremio de Ladrones ------------------------------------------------------------------

// Botín Robado: "tu oponente pierde hasta 2 Píxel y tú generas la misma cantidad".
function stealPixels(ctx, args) {
  const rival = player(ctx.state, opponentIndex(ctx.controllerIndex));
  const me = player(ctx.state, ctx.controllerIndex);
  const amount = Math.min(args.amount || 1, rival.pixelcoins);
  rival.pixelcoins -= amount;
  me.pixelcoins += amount;
  log(ctx.state, `${me.userId} roba ${amount} pixel(es) a ${rival.userId}.`);
}

// A card of the rival's hand into the controller's. It stays its owner's card: once used it goes to
// the rival's Cementerio (zones.moveToZone).
function takeFromRivalHand(ctx, id) {
  require('../zones').moveToZone(ctx.state, id, 'hand', ctx.controllerIndex);
  require('./fieldActions').announceAddedToHand(ctx.state, ctx.controllerIndex, [id]);
}

// Cortabolsas: "añade a tu Mano 1 carta al azar de la Mano de tu oponente".
function takeRandomCardFromHand(ctx) {
  const rival = player(ctx.state, opponentIndex(ctx.controllerIndex));
  if (!rival.hand.length) return;
  const id = rival.hand[Math.floor(Math.random() * rival.hand.length)];
  log(ctx.state, `${player(ctx.state, ctx.controllerIndex).userId} se queda una carta al azar de la Mano de ${rival.userId}.`);
  takeFromRivalHand(ctx, id);
}

// Señora del Gremio: "añade esa carta a tu Mano en su lugar" — one of the cards the rival just added,
// while it's still in their hand (targets.js pools them).
function addedCards(ctx) {
  const rival = player(ctx.state, opponentIndex(ctx.controllerIndex));
  return ((ctx.event && ctx.event.instanceIds) || []).filter((id) => rival.hand.includes(id));
}

function takeAddedCard(ctx, args, targets) {
  const added = addedCards(ctx);
  const id = added.length === 1 ? added[0] : (targets || []).find((t) => added.includes(t));
  if (!id) return;
  log(ctx.state, `${player(ctx.state, ctx.controllerIndex).userId} se queda la carta que ${player(ctx.state, opponentIndex(ctx.controllerIndex)).userId} había añadido a su Mano.`);
  takeFromRivalHand(ctx, id);
}

module.exports = {
  gainName,
  ownStandbyEveryTurn,
  stealPixels,
  takeRandomCardFromHand,
  takeAddedCard,
  equipSelfTo,
  grantEquippedFlags,
  excavateOpponentToGY,
  returnAllToDeck,
  restrictOpponentToOwnTurn,
  empowerCards,
  drawPerActivatedThisTurn,
  compileFromExtra,
  askMaterials,
  target,
  fairyLeaveBonus,
  afterOpponentSearch,
  gainFamily,
  onlySummonedBy,
  summonRequires,
  untargetableBy,
  forceAttackPosition,
  negateDestroyAndBan,
  doublePositiveMods,
  doubleNegativeMods,
  setFaceDownDefense,
  gainStatsOfSummoned,
  copyNameAndLevel,
  equipMonster,
  equipMonsterToSelf,
  buffPerEquip,
  limitEquipCount,
  raiseEquipLimit,
  statFromCounterCount,
  setStatsByCounters,
  transferCounters,
  damageOpponentByDiceRoll,
  debuffColumn,
  destroyUpToHeroCount,
  generatePixelsPerCardDestroyed,
  drawCardsPerDestroyed,
  cannotBeTargeted,
  debuffAllByMaterialsAtk,
  immuneToEffectsFromMaterialsAttributes,
  mirrorStatToOpponent,
  imposeActivationCost,
  gainAttribute,
  allowDecompileSameTurn,
  destroyAndGainVP,
  addExtraTurn,
  disableAttacks,
  flipOver,
  exileFromRivalExtra,
  atEndOfTurn,
  negateAndDestroy,
};

// Not a card action (every enumerable export here is registered as one): resolveTriggerChoice
// calls it once the player has picked the support zone for a monster being equipped.
Object.defineProperty(module.exports, 'equipFromChoice', { value: equipFromChoice, enumerable: false });
Object.defineProperty(module.exports, 'addedCards', { value: addedCards, enumerable: false });
Object.defineProperty(module.exports, 'compilableFromExtra', { value: compilableFromExtra, enumerable: false });
Object.defineProperty(module.exports, 'opponentTopCards', { value: opponentTopCards, enumerable: false });

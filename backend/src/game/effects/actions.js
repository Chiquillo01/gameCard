const { getCard } = require('../cardIndex');
const { player, opponentIndex, moveToZone, log, findInstanceLocation, removeFromZone, findEmptySlot, corrodedSlots, releaseEquipment, getFieldMonster, ownerOfInstance } = require('../zones');
const { addStatus, setStatusDebuff, FREEZE, BURN, POISON } = require('../statuses');
const { matchesFilter, matchesCardFilter } = require('../filters');
const { cardIdFromInstance } = require('../deckUtils');
const { checkWin, declareWin } = require('../outcome');
const { negateCard, END_OF_TURN } = require('../negation');
const { addTempMod, addPermanentMod, ctxSource, sourceName, logStatChange } = require('../statMods');

// ctx = { state, controllerIndex, sourceInstanceId, effect, event?, costPaid? }
// `targets` = the picks resolveActions handed this step (targets.js decides which are its own).

function resolvePlayerIndex(ctx, who) {
  if (who === 'opponent') return opponentIndex(ctx.controllerIndex);
  return ctx.controllerIndex; // 'self' or unspecified
}

const isContinuous = (ctx) => !!(ctx.effect && ctx.effect.type === 'continuous');

function drawCards(ctx, args) {
  require('../draw').drawCards(ctx.state, resolvePlayerIndex(ctx, args.player), args.amount || 1, { fromEffect: true });
}

function damageOpponent(ctx, args) {
  const idx = opponentIndex(ctx.controllerIndex);
  const pl = player(ctx.state, idx);
  // "Destrúyelo e inflige su Atk como daño" (Bala de Plata): the Atk of what the step before destroyed.
  const amount = args.amountFrom === 'destroyedAtk' ? ctx.destroyedAtk || 0 : args.amount || 0;
  pl.vp = Math.max(0, pl.vp - amount);
  log(ctx.state, `${pl.userId} recibe ${amount} de daño (VP: ${pl.vp}).`);
  checkWin(ctx.state);
}

// "Su dueño pierde N VP" (Espora Venenosa): the owner of each picked monster, whoever that is.
function ownerLosesVP(ctx, args, targets) {
  (targets || []).forEach((id) => {
    const loc = findInstanceLocation(ctx.state, id);
    const owner = require('../zones').ownerOfInstance(id) ?? (loc && loc.ownerIndex);
    if (owner === null || owner === undefined) return;
    const pl = player(ctx.state, owner);
    pl.vp = Math.max(0, pl.vp - (args.amount || 0));
    log(ctx.state, `${pl.userId} pierde ${args.amount} VP (VP: ${pl.vp}).`);
  });
  checkWin(ctx.state);
}

function burnOpponent(ctx, args) {
  damageOpponent(ctx, args);
}

function damageSelf(ctx, args) {
  const pl = player(ctx.state, ctx.controllerIndex);
  pl.vp = Math.max(0, pl.vp - (args.amount || 0));
  log(ctx.state, `${pl.userId} pierde ${args.amount} VP (VP: ${pl.vp}).`);
  checkWin(ctx.state);
}

function gainVP(ctx, args) {
  const idx = resolvePlayerIndex(ctx, args.player);
  const pl = player(ctx.state, idx);
  // "Gana VP igual a su Atk": the Atk of what the step before exiled — or of the monster whose
  // destruction set the effect off (Noche Eterna). "Gana N VP por cada X que controles" (Cáliz de
  // Sangre): N times the controller's face-up monsters that match.
  let amount = args.amountFrom === 'previousTargetsAtk' ? ctx.lastTargetsAtk || 0
    : args.amountFrom === 'eventAtk' ? (ctx.event && ctx.event.atk) || 0
      : args.amount || 0;
  if (args.perControlled) amount *= player(ctx.state, ctx.controllerIndex).field.monsters.filter((m) => m && !m.faceDown && matchesFilter(m, args.perControlled)).length;
  // "Recupera" (Sátiro Vengador) heals up to the player's maximum VP — the VP the duel starts with;
  // "gana" (Herida Sangrante, Drácula, Noche Eterna) has no ceiling.
  if (args.recover) {
    const max = ctx.state.startingVp ?? require('../rules').rules().startingVp;
    amount = Math.max(0, Math.min(amount, max - pl.vp));
    pl.vp += amount;
    log(ctx.state, `${pl.userId} recupera ${amount} VP (VP: ${pl.vp}).`);
  } else {
    pl.vp += amount;
    log(ctx.state, `${pl.userId} gana ${amount} VP (VP: ${pl.vp}).`);
  }
  // Anillo de Boda: "si tu oponente gana VP, tú también lo harás".
  if (amount > 0) require('../draw').runMirrors(ctx.state, 'gainVP', idx, amount);
  checkWin(ctx.state);
}

// `perCostLevel`: N per level of the monster the cost took, rounded down (El poder de las plantas:
// half its level; a Token has none, so it gives 0);
// `perMovedCard`: N per card an earlier step moved (Guardián del Bosque Oscuro).
function generatePixels(ctx, args) {
  const pl = player(ctx.state, ctx.controllerIndex);
  let amount = args.amount || 0;
  if (args.perCostLevel) amount *= [...(ctx.costPaid || []), ...(ctx.paidCards || [])].reduce((s, id) => s + (String(id).startsWith('token:') ? 0 : getCard(cardIdFromInstance(id)).level || 0), 0);
  amount = Math.floor(amount);
  if (args.perMovedCard) amount *= (ctx.movedCards || []).length;
  pl.pixelcoins += amount;
  log(ctx.state, `${pl.userId} genera ${amount} pixel(es).`);
}

// Otyugh: "Aplica -N de Vida a todos los monstruos en el Campo" — for good; one left at 0 Vida is
// destroyed.
function weakenAllMonsters(ctx, args) {
  const all = args.side === 'opponent'
    ? player(ctx.state, opponentIndex(ctx.controllerIndex)).field.monsters.filter(Boolean)
    : allFieldMonsters(ctx.state);
  all.forEach((m) => addPermanentMod(m, { atk: 0, def: -(args.amount || 0) }, ctxSource(ctx)));
  log(ctx.state, `${args.side === 'opponent' ? 'Los monstruos del oponente' : 'Todos los monstruos'} pierden ${args.amount} de Vida (por ${ctxSource(ctx)}).`);
  destroyAtVida(ctx, all, args.destroyAt);
}

// "Si queda con N Vida (o menos) es destruido" (Otyugh, Cocatriz), once everything that changes it
// (Mantícora doubles it) is counted. The real Vida, which goes below 0 (the board shows 0): "si queda
// con -1 Vida" is not the same as 0.
function destroyAtVida(ctx, monsters, destroyAt) {
  require('../effectEngine').recomputeContinuous(ctx.state);
  if (destroyAt == null) return;
  const vida = (m) => m.baseDef + ((m.tempBuff || {}).def || 0);
  const dead = monsters.filter((m) => getFieldMonster(ctx.state, m.instanceId) && vida(m) <= destroyAt).map((m) => m.instanceId);
  if (dead.length) require('./fieldActions').destroy(ctx, { target: 'selected' }, dead);
}

// Koi Mágico: the matching monsters (both sides with `scope: 'field'`) can't be picked by card
// effects while it lasts (targets.canAffect reads the flag).
function makeUntargetable(ctx, args) {
  const pool = args.scope === 'field' ? allFieldMonsters(ctx.state) : allOwnedMonsters(ctx.state, ctx.controllerIndex);
  pool.filter((m) => monsterMatches(m, args.filter || {})).forEach((m) => { m.untargetable = true; });
}
function grantHandSpecialSummon() {} // read by summon.grantedSummonRule

// Hidra: "no recibes daño de batallas que involucren a esta carta" (combat.js reads it).
function noBattleDamage(ctx) {
  const m = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (m) m.noBattleDamage = true;
}

// Raiz Asfixiante: "no puede declarar ataques" (the equipped monster, while it lasts).
function preventAttacks(ctx, args, targets) {
  (targets || []).map((id) => getFieldMonster(ctx.state, id)).filter(Boolean).forEach((m) => { m.cannotAttack = true; });
}

// "Genera N píxel por cada monstruo (que controlas / en el Campo / con un estado)": `scope: 'field'`
// counts both sides, `status` only the monsters that have it (Can del Infierno: QUEMADURA).
function generatePixelsPerCreature(ctx, args) {
  const pl = player(ctx.state, ctx.controllerIndex);
  const { hasStatus } = require('../statuses');
  const pool = args.scope === 'field' ? allFieldMonsters(ctx.state) : pl.field.monsters.filter(Boolean);
  const count = pool.filter((m) => !args.status || hasStatus(ctx.state, m.instanceId, args.status)).length;
  const amount = (args.amount || 0) * count;
  pl.pixelcoins += amount;
  log(ctx.state, `${pl.userId} genera ${amount} pixel(es).`);
}

// Sátiro Vengador: "Recupera VP iguales al Atk de un monstruo de Hada en tu Cementerio" — the
// picked one (targets.js pools them).
function gainVPFromGraveyard(ctx, args, targets) {
  const pl = player(ctx.state, ctx.controllerIndex);
  const id = (targets || []).find((t) => pl.graveyard.includes(t));
  if (!id) return;
  gainVP(ctx, { amount: getCard(cardIdFromInstance(id)).atk || 0, recover: !!args.recover });
}

function banishSelf(ctx) {
  moveToZone(ctx.state, ctx.sourceInstanceId, 'banished');
  log(ctx.state, `${getCard(cardIdFromInstance(ctx.sourceInstanceId)).name} se exilia.`);
}

// "Descarta N cartas de tu Mano" / "tu oponente descarta una carta de su Mano a su elección"
// (Esqueleto de relámpago): whoever discards chooses which (Rulebook — never random unless the
// card says so). With no real choice to make it happens at once; otherwise it waits for them.
function discart(ctx, args) {
  const idx = resolvePlayerIndex(ctx, args.player);
  requestDiscard(ctx.state, idx, args.count || 1, args.player === 'opponent' ? 'Tu oponente te obliga a descartar: elige qué carta' : 'Elige qué carta descartas');
}

// Queues a discard the player picks (or does it right away when there's nothing to choose).
function requestDiscard(state, playerIndex, count, prompt) {
  const pl = player(state, playerIndex);
  if (!pl.hand.length) return;
  if (pl.hand.length <= count) {
    const discarded = [...pl.hand];
    discarded.forEach((id) => moveToZone(state, id, 'graveyard'));
    log(state, `${pl.userId} descarta ${discarded.length} carta(s).`);
    discarded.forEach((id) => require('../effectEngine').announceSentToGraveyard(state, id, playerIndex, { from: 'hand', reason: 'discard' }));
    return;
  }
  state.pendingTriggerChoices = state.pendingTriggerChoices || [];
  state.pendingTriggerChoices.push({ kind: 'discard', controllerIndex: playerIndex, count, prompt });
}

function discardRandomCard(ctx, args) {
  const idx = resolvePlayerIndex(ctx, args.player || 'opponent');
  const pl = player(ctx.state, idx);
  if (!pl.hand.length) return;
  const i = Math.floor(Math.random() * pl.hand.length);
  const id = pl.hand[i];
  moveToZone(ctx.state, id, 'graveyard');
  log(ctx.state, `${pl.userId} descarta una carta al azar.`);
  require('../effectEngine').announceSentToGraveyard(ctx.state, id, idx, { from: 'hand', reason: 'discard' });
}

// "Exilia esa carta" — the picked cards (targets.js pools them), never a protected one.
// "Exilia ...". With `duration: 'endOfTurn'` ("hasta la Fase Final" / "hasta el final del turno")
// a monster comes back to its owner's field in this turn's Fase Final (turns.js returnExiled).
// `ctx.lastTargetsAtk` keeps the Atk the exiled monsters had, for a following "gana VP igual a su
// Atk" (Traición de Vida).
function exileTarget(ctx, args, targets) {
  const { canAffect } = require('../targets');
  const { getEffectiveStats } = require('../effectEngine');
  const nextTurn = args.duration === 'endOfNextTurn';
  // "Hasta tu próxima Fase de Espera" (Araña de Fase): back when its owner's Standby comes.
  const untilStandby = args.duration === 'untilOwnerStandby';
  const temporary = nextTurn || untilStandby || END_OF_TURN.includes(args.duration);
  ctx.lastTargetsAtk = 0;
  let exiled = 0;
  const picked = args.target === 'self' ? [ctx.sourceInstanceId]
    : args.target === 'allMonsters' ? allFieldMonsters(ctx.state).map((m) => m.instanceId)
      // "Exilia ese monstruo" (Llamada Normal): the one whose summon set the effect off.
      : args.target === 'summoned' ? [ctx.event && ctx.event.instanceId].filter((id) => getFieldMonster(ctx.state, id))
        : targets || [];
  picked.forEach((instanceId) => {
    const loc = findInstanceLocation(ctx.state, instanceId);
    if (!loc) return;
    const entry = loc.zone.startsWith('field:') ? [...ctx.state.players[loc.ownerIndex].field.monsters, ...ctx.state.players[loc.ownerIndex].field.support, ctx.state.players[loc.ownerIndex].field.territory].find((e) => e && e.instanceId === instanceId) : null;
    if (entry && (!canAffect(ctx, entry) || (entry.immuneToOpponentEffects && loc.ownerIndex !== ctx.controllerIndex))) return;
    if (entry && entry.cannotBeExiledByEffects) {
      log(ctx.state, `${sourceName(ctx.state, instanceId)} no puede ser exiliada por efectos de cartas.`);
      return;
    }
    const isMonster = loc.zone === 'field:monster';
    if (isMonster) ctx.lastTargetsAtk += getEffectiveStats(entry).atk;
    moveToZone(ctx.state, instanceId, 'banished');
    exiled += 1;
    if (isMonster) {
      const owner = ownerOfInstance(instanceId) ?? loc.ownerIndex;
      require('../effectEngine').answerLoss(ctx.state, 'banishedByOpponent', owner, ctx.controllerIndex);
    }
    if (untilStandby && isMonster && !String(instanceId).startsWith('token:')) {
      ctx.state.returnAtStandby = ctx.state.returnAtStandby || [];
      ctx.state.returnAtStandby.push({ instanceId, ownerIndex: ownerOfInstance(instanceId) ?? loc.ownerIndex, position: entry.position });
    } else if (temporary && isMonster && !String(instanceId).startsWith('token:')) {
      ctx.state.returnAtEndPhase = ctx.state.returnAtEndPhase || [];
      ctx.state.returnAtEndPhase.push({ instanceId, ownerIndex: ownerOfInstance(instanceId) ?? loc.ownerIndex, position: entry.position, returnTurn: ctx.state.turnNumber + (nextTurn ? 1 : 0) });
    }
    const until = untilStandby ? ' hasta la próxima Fase de Espera de su dueño' : nextTurn ? ' hasta el final del siguiente turno' : ' hasta la Fase Final';
    log(ctx.state, `${sourceName(ctx.state, instanceId)} es exiliada${temporary && isMonster ? until : ''} (por ${ctxSource(ctx)}).`);
  });
  // "Exilia esta carta..., y si lo haces, X" (Diana, diosa del Inframundo).
  ctx.previousSucceeded = exiled > 0;
}

function changePosition(ctx, args, targets) {
  (targets || []).forEach((instanceId) => {
    const m = ctx.state.players.flatMap((p) => p.field.monsters).find((x) => x && x.instanceId === instanceId);
    if (!m) return;
    if (args.position === 'defenseDown') {
      log(ctx.state, `${sourceName(ctx.state, instanceId)} pasa a defensa boca abajo (por ${ctxSource(ctx)}).`);
      m.position = 'defense';
      m.faceDown = true;
      releaseEquipment(ctx.state, instanceId); // "volteado boca abajo" also releases its Equipo cards
    } else if (args.position === 'toggle') {
      // "Cambia la posición de batalla" (Goblin Ardiente): attack <-> defense, staying face-up.
      if (m.positionLocked) return;
      m.position = m.position === 'attack' ? 'defense' : 'attack';
      log(ctx.state, `${sourceName(ctx.state, instanceId)} pasa a ${m.position === 'attack' ? 'ataque' : 'defensa'} (por ${ctxSource(ctx)}).`);
    } else if (args.position === 'defense') m.position = 'defense';
    else if (args.position === 'attack') { m.position = 'attack'; m.faceDown = false; }
  });
}

// Who a status effect lands on: the targets the player picked, else the effect's own rule
// ("attacker" = the monster that attacked).
function resolveStatusTargets(ctx, args, targets) {
  if (Array.isArray(targets) && targets.length) return targets;
  if (args.target === 'attacker') return ctx.event && ctx.event.attackerInstanceId ? [ctx.event.attackerInstanceId] : [];
  return [];
}

function sourceIsCompiled(ctx) {
  if (ctx.fromCompiled) return true;
  if (!ctx.sourceInstanceId || ctx.sourceInstanceId.startsWith('token:')) return false;
  try { return getCard(cardIdFromInstance(ctx.sourceInstanceId)).category === 'fusion'; } catch (e) { return false; }
}

// Rulebook "Estados": Congelado / Quemadura / Envenenado(Veneno). Lasts until the end of the
// turn, or 2 turns when it comes from a compiled monster (see statuses.js).
function applyStatus(ctx, args, targets) {
  if (args.status === 'random') {
    const all = [FREEZE, BURN, POISON];
    applyStatus(ctx, { ...args, status: all[Math.floor(Math.random() * all.length)] }, targets);
    return;
  }
  if (![FREEZE, BURN, POISON].includes(args.status)) {
    log(ctx.state, `[motor] estado "${args.status}" desconocido — se ignora.`);
    return;
  }
  resolveStatusTargets(ctx, args, targets).forEach((instanceId) => {
    const m = getFieldMonster(ctx.state, instanceId);
    if (!m) return;
    addStatus(ctx.state, instanceId, args.status, {
      sourceInstanceId: ctx.sourceInstanceId,
      fromCompiled: sourceIsCompiled(ctx),
      debuff: args.debuff || null,
    });
    const target = m.faceDown ? 'Un monstruo boca abajo' : sourceName(ctx.state, instanceId);
    log(ctx.state, `${target} queda en estado ${args.status} (por ${ctxSource(ctx)}).`);
  });
  if (args.burnOpponent) damageOpponent(ctx, { amount: args.burnOpponent });
}

// Rulebook, Corrosión: marks an opponent's zone so nothing can be placed in it while the monster
// that corroded it stays face-up on the field (released in effectEngine.releaseCorrosion).
function corrodeZone(ctx, args, targets) {
  const oppIdx = opponentIndex(ctx.controllerIndex);
  const pl = player(ctx.state, oppIdx);
  pl.corrosion = pl.corrosion || [];
  const zone = args.zone === 'support' ? 'support' : 'monsters';
  let slot = -1;
  if (zone === 'monsters' && Array.isArray(targets) && targets.length) {
    slot = pl.field.monsters.findIndex((m) => m && targets.includes(m.instanceId));
  }
  if (slot === -1) slot = pl.field[zone].findIndex((_, i) => !corrodedSlots(pl, zone).includes(i));
  if (slot === -1) return;
  pl.corrosion.push({ zone, slot, sourceInstanceId: ctx.sourceInstanceId });
  log(ctx.state, 'Una zona del rival queda corroída.');
}

// Intoxicación (Ankheg): the zone its player picked, on either side (targets.zoneTokens), can't be
// used while Ankheg stays face-up on the field, same as a corroded one.
function poisonZone(ctx, args, targets) {
  (targets || []).forEach((token) => {
    const { ownerIndex, zone, slot } = require('../targets').parseZoneToken(token);
    const pl = player(ctx.state, ownerIndex);
    pl.corrosion = pl.corrosion || [];
    pl.corrosion.push({ zone, slot, sourceInstanceId: ctx.sourceInstanceId });
    log(ctx.state, `La zona de ${zone === 'support' ? 'Soporte' : 'Monstruo'} ${slot + 1} de ${pl.userId} queda intoxicada (por ${ctxSource(ctx)}).`);
  });
}

// "Descompílala" — the picked Compilación, by its owner, whatever the phase or turn. With
// `negateMaterials` (Des - Compilación: "y si lo haces, niega los efectos de los materiales
// invocados") the materials that come back have their effects negated.
function decompileMonster(ctx, args, targets) {
  const { decompile } = require('../summon');
  (Array.isArray(targets) ? targets : []).forEach((id) => {
    const loc = findInstanceLocation(ctx.state, id);
    const entry = loc && getFieldMonster(ctx.state, id);
    if (!entry) return;
    const materials = [...(entry.materials || [])];
    if (!decompile(ctx.state, loc.ownerIndex, id, { force: true }).ok) return;
    if (!args.negateMaterials) return;
    materials.forEach((m) => negateCard(ctx.state, m, { sourceInstanceId: ctx.sourceInstanceId }));
    if (materials.length) log(ctx.state, `Se niegan los efectos de ${materials.map((m) => sourceName(ctx.state, m)).join(', ')}.`);
  });
}

// Negates the picked cards' effects for as long as the card doing it says (negation.js):
// "hasta el final del turno", while a continuous/Equipo source stays, or permanently. Relicario
// de Engranaje also destroys the card when you control "Enano Constructor" (`destroyIfControls`).
function negateEffect(ctx, args, targets) {
  const { canAffect } = require('../targets');
  (targets || []).forEach((instanceId) => {
    const entry = fieldEntry(ctx.state, instanceId);
    if (!entry || !canAffect(ctx, entry)) return;
    if (isContinuous(ctx)) { entry.negatedByContinuous = true; entry.effectsLost = true; }
    else negateCard(ctx.state, instanceId, { sourceInstanceId: ctx.sourceInstanceId, duration: args.duration });
    if (!isContinuous(ctx)) log(ctx.state, `Se niegan los efectos de ${entry.isToken ? 'una ficha' : getCard(entry.cardId).name}${END_OF_TURN.includes(args.duration) ? ' hasta el final del turno' : ''}.`);
    if (args.destroyIfControls && controlsNamed(ctx, args.destroyIfControls)) {
      const loc = findInstanceLocation(ctx.state, instanceId);
      require('./fieldActions').sendToGraveyard(ctx, { entry, ownerIndex: loc.ownerIndex, kind: loc.zone === 'field:monster' ? 'monster' : 'support' });
    }
  });
}

function fieldEntry(state, instanceId) {
  return state.players.flatMap((p) => [...p.field.monsters, ...p.field.support, p.field.territory]).find((e) => e && e.instanceId === instanceId) || null;
}

function controlsNamed(ctx, name) {
  const pl = player(ctx.state, ctx.controllerIndex);
  return [...pl.field.monsters, ...pl.field.support, pl.field.territory].some((e) => e && !e.faceDown && !e.isToken && getCard(e.cardId).name === name);
}

// Loto de Obsidiana: "Los efectos de esta carta no pueden ser negados por efectos de cartas" — a
// `rule` effect with cannotBeNegated on the card.
function cannotBeNegatedCard(instanceId) {
  if (!instanceId || String(instanceId).startsWith('token:')) return false;
  const { getEffect } = require('../cardIndex');
  return (getCard(cardIdFromInstance(instanceId)).effectCodes || []).some((id) => {
    const effect = getEffect(id);
    return effect && (effect.actions || []).some((a) => a.fn === 'cannotBeNegated');
  });
}

// Rulebook, "Apilar": negates the Pila link directly below this one — the effect it's responding
// to — so it never resolves at all (Kraken/Rakshasa's "descarta esta carta y niega dicho efecto",
// Djinni's counter). `state.chain` still holds it at this point: this action's own link was
// already popped by chain.resolveChain before its actions ran.
function negateActivation(ctx) {
  const chain = ctx.state.chain;
  const below = chain[chain.length - 1];
  if (!below || below.kind === 'attack') return null;
  if (cannotBeNegatedCard(below.sourceInstanceId)) {
    log(ctx.state, `${below.cardName} no puede ser negada.`);
    return null;
  }
  chain.pop();
  log(ctx.state, `Se niega la activación de ${below.cardName}.`);
  // A negated Apoyo Normal/Veloz/Contraataque still leaves the field, as if it had resolved.
  if (below.afterResolve === 'graveyard') moveToZone(ctx.state, below.sourceInstanceId, 'graveyard');
  return below;
}

// Trampa de Madera: "Niega el ataque" — the attack waiting at the bottom of the Pila never happens.
function negateAttack(ctx) {
  const attack = [...ctx.state.chain].reverse().find((l) => l.kind === 'attack');
  // "Niega el ataque, y si lo haces, X" (Emboscada en el Callejón).
  ctx.previousSucceeded = !!attack;
  if (!attack) return;
  attack.negated = true;
  log(ctx.state, 'Se niega un ataque.');
}

// "...y termina la Fase de Batalla": ends once the Pila that asked for it has resolved.
function endBattlePhase(ctx) {
  if (ctx.state.phase === 'battle') ctx.state.endBattlePhaseRequested = true;
}

// Djinni: negates the responded-to link AND sends its card to the graveyard.
function negateAndSendToGraveyard(ctx, args) {
  const negated = negateActivation(ctx);
  if (negated && args && args.sendCard) moveToZone(ctx.state, negated.sourceInstanceId, 'graveyard');
}

function grantBuff(ctx, args, targets) {
  let buff = args.buff || { atk: args.atk, def: args.def };
  if (args.amountFrom === 'attackerAtk') {
    const attacker = ctx.event && getFieldMonster(ctx.state, ctx.event.attackerInstanceId);
    if (!attacker) return;
    buff = { atk: require('../effectEngine').getEffectiveStats(attacker).atk, def: 0 };
  }
  // "whileStatus": the penalty lives on the status itself, so it ends when the status does.
  if (args.duration === 'whileStatus' && args.status) {
    resolveStatusTargets(ctx, args, targets).forEach((id) => setStatusDebuff(ctx.state, id, args.status, buff));
    return;
  }
  // Orco Gladiador: "si el monstruo sacrificado es un Orco" — read from the cost that was paid.
  if (args.condition && args.condition.costCardBreed) {
    const paid = (ctx.costPaid || ctx.paidCards || []).filter((id) => !String(id).startsWith('token:')).map((id) => getCard(cardIdFromInstance(id)));
    if (!paid.some((c) => matchesFilter({ cardId: c._id.toString() }, { breed: args.condition.costCardBreed }))) return;
  }
  if (!buffPhaseActive(ctx.state, args.phase)) return;
  const filter = args.filter || { attribute: args.attribute || args.atribute, breed: args.breed, family: args.family, name: args.name };
  let matched = buffTargets(ctx, args, targets).filter((m) => monsterMatches(m, filter));
  if (args.excludeSelf) matched = matched.filter((m) => m.instanceId !== ctx.sourceInstanceId);
  if (args.perCounter) {
    const source = ctx.state.players.flatMap((p) => [...p.field.support, ...p.field.monsters]).find((e) => e && e.instanceId === ctx.sourceInstanceId);
    const n = (source && source.counters && source.counters[args.perCounter]) || 0;
    buff = { atk: (buff.atk || 0) * n, def: (buff.def || 0) * n };
    if (!n) return;
  }
  if (args.duration === 'endOfTurn' || args.duration === 'thisTurn') {
    // Recorded on the state so the buff survives the board recomputes until the turn ends.
    require('./fieldActions').grantTimedBuff(ctx, matched.map((m) => m.instanceId), buff, ctx.state.turnNumber);
  } else if (!isContinuous(ctx) && !(ctx.effect && ctx.effect.trigger && ctx.effect.trigger.fn === 'whileEquipped')) {
    // A one-off "gana +X" (Acechador Invisible, Orco Gladiador) stays with the card while it's on
    // the field, instead of vanishing at the next board recompute.
    // "Gana +1 Atk, máximo 6" (Acechador Invisible): its own Atk stops growing there (`maxAtk`);
    // what Equipos and other cards lend it doesn't count towards the limit.
    matched.forEach((m) => {
      const gain = args.maxAtk == null ? buff : { ...buff, atk: Math.max(0, Math.min(buff.atk || 0, args.maxAtk - m.baseAtk)) };
      addPermanentMod(m, gain, ctxSource(ctx));
      logStatChange(ctx, m.instanceId, gain);
    });
    if (args.destroyAt != null) destroyAtVida(ctx, matched, args.destroyAt);
    return;
  }
  matched.forEach((m) => addTempMod(m, buff, ctxSource(ctx)));
}

// "en la fase de batalla" buffs only count during that phase.
function buffPhaseActive(state, phase) {
  if (!phase) return true;
  return phase === 'batalla' || phase === 'battle' ? state.phase === 'battle' : true;
}

// A token has no card data, so it can only satisfy an empty filter.
function monsterMatches(entry, filter) {
  return matchesFilter(entry, filter);
}

function allFieldMonsters(state) {
  return state.players.flatMap((p) => p.field.monsters).filter(Boolean);
}

// The monsters in the same column as `instanceId`, not counting it (Íncubo/Súcubo). The rival's side
// is turned 180° on the board, so the zone facing yours is the mirrored one: your zone 1 (from the
// left) faces their zone 1 as you see it, which is their last zone.
function columnMonsters(state, instanceId) {
  for (let p = 0; p < state.players.length; p++) {
    const slot = state.players[p].field.monsters.findIndex((m) => m && m.instanceId === instanceId);
    if (slot === -1) continue;
    return state.players.map((pl, i) => pl.field.monsters[i === p ? slot : pl.field.monsters.length - 1 - slot]).filter((m) => m && m.instanceId !== instanceId);
  }
  return [];
}

// Which field monsters a buff lands on, before the card filter narrows it:
//   picked targets > "self" (the card with the effect) > the rival's monsters > its column >
//   every monster on the field (scope "field": "en el Campo") > only the controller's monsters.
function buffTargets(ctx, args, targets) {
  const all = allFieldMonsters(ctx.state);
  if (targets && targets.length) return all.filter((m) => targets.includes(m.instanceId));
  if (args.target === 'equipped') {
    const equip = ctx.state.players.flatMap((p) => p.field.support).find((s) => s && s.instanceId === ctx.sourceInstanceId);
    return all.filter((m) => equip && m.instanceId === equip.equippedTo);
  }
  if (args.target === 'self') return all.filter((m) => m.instanceId === ctx.sourceInstanceId);
  // "El monstruo Compilación gana..." (Avispa de Respaldo used as a material).
  if (args.target === 'compiled') return all.filter((m) => ctx.event && m.instanceId === ctx.event.compiledInstanceId);
  const enemies = player(ctx.state, opponentIndex(ctx.controllerIndex)).field.monsters.filter(Boolean);
  if (args.target === 'allEnemyMonsters' || args.target === 'opponentMonsters' || args.scope === 'opponentField') return enemies;
  if (args.scope === 'column') return columnMonsters(ctx.state, ctx.sourceInstanceId);
  if (args.scope === 'field') return all;
  return allOwnedMonsters(ctx.state, ctx.controllerIndex);
}

function allOwnedMonsters(state, controllerIndex) {
  return state.players[controllerIndex].field.monsters.filter(Boolean);
}

// `side: 'opponent'`: the token goes to the rival's field, and they pick its zone (Caballo de Paja:
// "dale a tu oponente esta carta como un monstruo").
function summonTokenEntry(ctx, tokenDef, side) {
  const { requestPlacement, freeMonsterSlots } = require('../placement');
  const ownerIndex = side === 'opponent' ? opponentIndex(ctx.controllerIndex) : ctx.controllerIndex;
  if (!freeMonsterSlots(ctx.state, ownerIndex).length) {
    log(ctx.state, `No hay espacio para la ficha ${tokenDef.name}.`);
    return;
  }
  requestPlacement(ctx.state, {
    purpose: 'token',
    controllerIndex: ownerIndex,
    tokenDef,
    sourceInstanceId: ctx.sourceInstanceId,
    prompt: `Elige dónde colocas la ficha ${tokenDef.name}`,
  });
}

function summonTokens(ctx, args) {
  const count = args.count || 1;
  for (let i = 0; i < count; i++) summonTokenEntry(ctx, args.token, args.side);
}

function summonToken(ctx, args) {
  summonTokenEntry(ctx, args.token, args.side);
}

// addCardToHandFromDeck / searchDeck / searchFromDeck / recoverCardsToHand / addCardToHandFromGraveyard
// and every "invoca del Mazo/Cementerio/Mano" step live in fieldActions.js (registered over these
// below) — they need the same pick-driven logic.

// A monster's own summon_rule putting it on the field (specialSummon in its rule's actions).
function specialSummon(ctx) {
  require('../zones').placeMonster(ctx.state, ctx.sourceInstanceId, ctx.controllerIndex, { position: 'attack', slot: ctx.slot ?? null });
}

// Anillo de Boda: "para el resto del turno, si tu oponente roba/gana VP, tú también".
function mirrorEvent(ctx, args) {
  ctx.state.mirrors = ctx.state.mirrors || [];
  ctx.state.mirrors.push({ ownerIndex: ctx.controllerIndex, event: args.event, expiresTurn: ctx.state.turnNumber });
  log(ctx.state, `${player(ctx.state, ctx.controllerIndex).userId} copiará lo que haga su oponente este turno.`);
}

function addCounter(ctx, args, targets) {
  const instanceId = (targets && targets[0]) || ctx.sourceInstanceId;
  const m = ctx.state.players.flatMap((p) => [...p.field.support, ...p.field.monsters, p.field.territory]).find((x) => x && x.instanceId === instanceId);
  if (!m) return;
  m.counters = m.counters || {};
  m.counters[args.counter] = (m.counters[args.counter] || 0) + (args.amount || 1);
}

function millDeck(ctx, args) {
  const idx = resolvePlayerIndex(ctx, args.target);
  const pl = player(ctx.state, idx);
  const amount = args.amount || 1;
  for (let i = 0; i < amount && pl.deck.length; i++) {
    const id = pl.deck[0];
    moveToZone(ctx.state, id, 'graveyard', idx);
    require('../effectEngine').announceSentToGraveyard(ctx.state, id, idx, { from: 'deck', reason: 'mill' });
  }
}

// "Gana un ataque extra": for this turn when it's an activated effect (Bálor, Orco Gladiador), for
// as long as it stays when it's continuous (Hidra). Damarco's
// "gana ataques igual a la cantidad de materiales" (`perMaterial`) counts its materials.
function grantExtraAttack(ctx, args) {
  const m = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (!m) return;
  const { hasStatus } = require('../statuses');
  const enemies = player(ctx.state, opponentIndex(ctx.controllerIndex)).field.monsters.filter(Boolean);
  // Hidra: "ataques extra hasta la cantidad de tokens en el Campo".
  const amount = args.perMaterial ? (m.materials || []).length
    : args.perEnemyWithStatus ? enemies.filter((e) => hasStatus(ctx.state, e.instanceId, args.perEnemyWithStatus)).length
      : args.perTokenOnField ? allFieldMonsters(ctx.state).filter((x) => x.isToken).length
        : (args.amount || 1);
  if (!amount) return;
  if (isContinuous(ctx)) {
    m.extraAttacksContinuous = (m.extraAttacksContinuous || 0) + amount;
    return;
  }
  const current = m.extraAttacksTurn && m.extraAttacksTurn.turn === ctx.state.turnNumber ? m.extraAttacksTurn.count : 0;
  m.extraAttacksTurn = { turn: ctx.state.turnNumber, count: current + amount };
  log(ctx.state, `${getCard(m.cardId).name} gana ${amount} ataque(s) extra este turno.`);
}

function winMatch(ctx) {
  declareWin(ctx.state, ctx.controllerIndex, `${player(ctx.state, ctx.controllerIndex).userId} gana la partida por efecto de carta.`);
}

function cannotBeNegated() {
  // read statically by negateActivation (cannotBeNegatedCard); no state change
}

// --- generic filtered-buff family: buffAllies / buffAtkPerMonster / buffPerCount /
// modifyStatPerCreature / modifyStatsPerMonsterOnField all boil down to "add atk/def to some
// filtered set of your monsters", optionally scaled by how many matches there are on the field.
//   scope "field"         : count the matches on the whole field (else only the controller's);
//   scope "opponentField" : count and buff the rival's monsters;
//   scope "equippedToSelf": count the cards equipped to this one (Carnívora Bestia-Moss);
//   scope "destroyedThisTurn": count the matching monsters destroyed this turn (Orco Gigante);
//   target "self"         : the buff lands on the card that has the effect;
//   excludeSelf           : that card doesn't count itself ("excepto el mismo");
//   applyTo "field"       : the buff lands on the matching monsters of both sides.
// The buff it applied is kept on ctx.lastScaledBuff for a following mirrorStatToOpponent step.
function applyScaledBuff(ctx, args, targets) {
  const filter = args.filter || { name: args.name, nameContains: args.nameContains, breed: args.breed, family: args.family, attribute: args.attribute };
  const hasFilter = Object.values(filter).some((v) => v !== undefined && v !== null && v !== '');
  const controllerMonsters = allOwnedMonsters(ctx.state, ctx.controllerIndex);
  const enemyMonsters = player(ctx.state, opponentIndex(ctx.controllerIndex)).field.monsters.filter(Boolean);
  const perUnit = { atk: args.atk || 0, def: args.def || 0 };
  let scaleBy;
  if (args.scope === 'equippedToSelf') {
    scaleBy = equipsOn(ctx.state, ctx.sourceInstanceId).length;
  } else if (args.scope === 'destroyedThisTurn' || args.scope === 'sacrificedThisTurn') {
    const log = ctx.state[args.scope];
    scaleBy = log && log.turn === ctx.state.turnNumber ? log.cardIds.filter((id) => matchesCardFilter(getCard(id), filter)).length : 0;
  } else if (args.scope === 'fieldCards') {
    // "Por cada Reino en el Campo" (La Tortuga Pagos): any face-up card, `countFilter` says which.
    scaleBy = require('./conditions').countCardsOnField(ctx.state, ctx.controllerIndex, { filter: args.countFilter || {}, side: args.countSide || 'any' });
  } else if (args.scope === 'ownGraveyard') {
    scaleBy = player(ctx.state, ctx.controllerIndex).graveyard.filter((id) => matchesCardFilter(getCard(cardIdFromInstance(id)), filter)).length;
  } else {
    const pool = args.scope === 'field' ? allFieldMonsters(ctx.state) : args.scope === 'opponentField' ? enemyMonsters : controllerMonsters;
    const counted = pool.filter((m) => monsterMatches(m, filter) && !(args.excludeSelf && m.instanceId === ctx.sourceInstanceId));
    scaleBy = args.scope === 'field' || args.scope === 'opponentField' ? counted.length : counted.length || (args.excludeSelf ? 0 : 1);
  }
  // Explicit targets (an equipped monster, a picked one) always win over the filter-based default.
  let targetSet = targets && targets.length ? allFieldMonsters(ctx.state).filter((m) => targets.includes(m.instanceId)) : hasFilter ? controllerMonsters.filter((m) => monsterMatches(m, filter)) : controllerMonsters;
  // `applyTo: 'field'`: the matching monsters on both sides get it ("los monstruos Dragón en el Campo").
  if (!(targets && targets.length) && args.applyTo === 'field') targetSet = allFieldMonsters(ctx.state).filter((m) => monsterMatches(m, filter));
  if (!(targets && targets.length) && args.applyTo !== 'field') {
    if (args.target === 'self' || args.scope === 'equippedToSelf') targetSet = controllerMonsters.filter((m) => m.instanceId === ctx.sourceInstanceId);
    else if (args.scope === 'opponentField') targetSet = enemyMonsters;
  }
  ctx.lastScaledBuff = { atk: perUnit.atk * scaleBy, def: perUnit.def * scaleBy };
  targetSet.forEach((m) => addTempMod(m, ctx.lastScaledBuff, ctxSource(ctx)));
}

// Cards equipped to a field entry (Equipo supports, and monsters equipped as an Equipo).
function equipsOn(state, instanceId) {
  return state.players.flatMap((p) => p.field.support).filter((s) => s && s.equippedTo === instanceId);
}

// "Pierde sus efectos" / "niega los efectos de ..." — the picked monsters, or the ones the filter
// names (Seraphine: "todos los monstruos de Oscuridad en el Campo"). Continuous sources (Fuegos
// Fatuos, while equipped) only last as long as they do; the rest are permanent.
function disableEffects(ctx, args, targets) {
  const { canAffect } = require('../targets');
  const filter = args.filter || {};
  const hasFilter = Object.values(filter).some((v) => v !== undefined && v !== null && v !== '');
  // `scope: 'field'` (Espectro): every monster on the field — it picks none, so a monster that
  // "can't be selected" (Koi Mágico) is negated too.
  const all = args.scope === 'field' && !(targets && targets.length);
  const list = targets && targets.length
    ? allFieldMonsters(ctx.state).filter((m) => targets.includes(m.instanceId))
    : all
      ? allFieldMonsters(ctx.state).filter((m) => !hasFilter || monsterMatches(m, filter))
      : hasFilter
        ? allFieldMonsters(ctx.state).filter((m) => monsterMatches(m, filter))
        : [];
  list.filter((m) => all || canAffect(ctx, m)).forEach((m) => {
    if (isContinuous(ctx)) { m.negatedByContinuous = true; m.effectsLost = true; }
    else negateCard(ctx.state, m.instanceId, { sourceInstanceId: ctx.sourceInstanceId, duration: args.duration });
  });
}

// Continuous negation of a whole group, for as long as its source stays: Espectro ("los monstruos
// en el Campo"), Héroe del Caos ("los monstruos boca arriba en el Campo del oponente"), Caballo de
// Paja ("tus Apoyos").
function negateActivationOfEffects(ctx, args, targets) {
  const opp = player(ctx.state, opponentIndex(ctx.controllerIndex));
  const mine = player(ctx.state, ctx.controllerIndex);
  let list;
  if (args.target === 'equipped') list = (targets || []).map((id) => getFieldMonster(ctx.state, id)).filter(Boolean);
  else if (args.target === 'opponentFaceUpMonsters') list = opp.field.monsters.filter((m) => m && !m.faceDown);
  else if (args.target === 'controller' && args.cardType === 'support') list = mine.field.support.filter(Boolean);
  else list = allFieldMonsters(ctx.state);
  list.forEach((m) => { m.negatedByContinuous = true; });
}

// "Puede atacar directamente" — the equipped monster when there is one, else the card itself.
function enableDirectAttack(ctx, args, targets) {
  const id = (targets && targets[0]) || ctx.sourceInstanceId;
  const m = getFieldMonster(ctx.state, id);
  if (m) m.canAttackDirectly = true;
}

function limitUnique() {
  // read statically at summon/activation time (effectEngine.violatesUnique); no state change
}

function preventBattleDestruction(ctx, args) {
  allOwnedMonsters(ctx.state, ctx.controllerIndex)
    .filter((m) => matchesFilter(m, { attribute: args.attribute }))
    .forEach((m) => { m.cannotBeDestroyedByBattle = true; });
}

// Ángel de Platino: flags recomputed with the board (outcome.js reads them), so they end the moment
// the card leaves.
function setWinLoseLock(ctx, args) {
  if (args.owner && args.owner.cantLose) ctx.state.players[ctx.controllerIndex].cantLose = true;
  if (args.opponent && args.opponent.cantWin) ctx.state.players[opponentIndex(ctx.controllerIndex)].cantWin = true;
}

// "Baraja al Mazo N monstruos del Cementerio" (Refuerzos) — records how many for a following
// "y si lo haces" step.
// Refuerzos: "Baraja al Mazo 2 monstruos del Cementerio" — the ones the player picked (targets.js
// offers them), or, with nothing to choose between, the ones there are.
function graveyardMonstersToReturn(state, controllerIndex, sourceInstanceId) {
  return player(state, controllerIndex).graveyard.filter((id) => ['monster', 'fusion'].includes(getCard(cardIdFromInstance(id)).category) && id !== sourceInstanceId);
}

function returnFromGraveyardToDeck(ctx, args, targets) {
  const pl = player(ctx.state, ctx.controllerIndex);
  const amount = args.count || 1;
  const monsters = graveyardMonstersToReturn(ctx.state, ctx.controllerIndex, ctx.sourceInstanceId);
  const picked = (targets || []).filter((id) => monsters.includes(id));
  const moved = (picked.length ? picked : monsters).slice(-amount);
  moved.forEach((id) => moveToZone(ctx.state, id, 'deck', undefined, { deckPosition: args.shuffled ? 'shuffle' : 'top' }));
  if (moved.length) log(ctx.state, `${pl.userId} devuelve al Mazo ${moved.map((id) => sourceName(ctx.state, id)).join(' y ')}${args.shuffled ? ' y lo baraja' : ''}.`);
  ctx.previousSucceeded = moved.length === amount;
}

// "Regresa esta carta / la carta al Mazo".
function returnToDeck(ctx, args, targets) {
  // "Selecciona N ... del Cementerio: barájalos al Mazo" (Gato del Destino): the picked cards, never
  // the card itself.
  // Noche Eterna: "desde el Cementerio o Exilio" (`from` a list of zones).
  const zones = [].concat(args.from || []);
  if (zones.length && zones.every((z) => z === 'graveyard' || z === 'banished')) {
    const pl = player(ctx.state, ctx.controllerIndex);
    const picked = (targets || []).filter((id) => zones.some((z) => pl[z].includes(id)));
    picked.forEach((id) => moveToZone(ctx.state, id, 'deck', undefined, { deckPosition: 'shuffle' }));
    if (picked.length) log(ctx.state, `${pl.userId} baraja en el Mazo ${picked.map((id) => sourceName(ctx.state, id)).join(', ')}.`);
    ctx.previousSucceeded = picked.length === (args.count || 1);
    return;
  }
  const list = args.target === 'self' || !(targets && targets.length) ? [ctx.sourceInstanceId] : targets;
  list.forEach((id) => moveToZone(ctx.state, id, 'deck', undefined, { deckPosition: 'shuffle' }));
}

// Back to its owner's hand (a token just leaves the field).
function returnCardToHand(ctx, args, targets) {
  if (args.conditionalOn && ctx.previousSucceeded === false) return;
  let done = 0;
  (targets || []).forEach((id) => {
    const loc = findInstanceLocation(ctx.state, id);
    if (!loc) return;
    if (String(id).startsWith('token:')) removeFromZone(ctx.state, id, loc);
    else moveToZone(ctx.state, id, 'hand');
    done++;
  });
  ctx.previousSucceeded = done > 0;
}

// Serpiente de Muelle: "Devuelve a la Mano de su dueño esta carta y el monstruo con el que batalla"
// — `args.targets` names them ("self", "opponentBattlingMonster": the other monster in the battle,
// whether this card attacks or defends).
function bounceToHand(ctx, args, targets) {
  const other = () => {
    const ev = ctx.event || {};
    return ev.attackerInstanceId === ctx.sourceInstanceId ? ev.defenderInstanceId : ev.attackerInstanceId;
  };
  const named = (args.targets || []).map((t) => (t === 'self' ? ctx.sourceInstanceId : t === 'opponentBattlingMonster' ? other() : null)).filter(Boolean);
  returnCardToHand(ctx, args, [...named, ...(targets || [])]);
}

// "Desplaza esta carta a una nueva ubicación en el tablero" (Íncubo, Súcubo): to another free zone
// of its own side — the player picks which when there's more than one.
function relocateSelf(ctx) {
  const loc = findInstanceLocation(ctx.state, ctx.sourceInstanceId);
  if (!loc || loc.zone !== 'field:monster') return;
  const pl = player(ctx.state, loc.ownerIndex);
  const blocked = corrodedSlots(pl, 'monsters');
  const slots = pl.field.monsters.reduce((acc, m, i) => (m === null && !blocked.includes(i) ? [...acc, i] : acc), []);
  if (!slots.length) return;
  if (slots.length === 1) {
    moveMonsterToSlot(ctx.state, ctx.sourceInstanceId, slots[0]);
    return;
  }
  ctx.state.pendingTriggerChoices = ctx.state.pendingTriggerChoices || [];
  ctx.state.pendingTriggerChoices.push({ kind: 'slot', purpose: 'relocate', zone: 'monster', controllerIndex: loc.ownerIndex, sourceInstanceId: ctx.sourceInstanceId, slots, prompt: 'Elige a qué zona se desplaza' });
}

function moveMonsterToSlot(state, instanceId, slot) {
  const loc = findInstanceLocation(state, instanceId);
  if (!loc || loc.zone !== 'field:monster') return false;
  const pl = player(state, loc.ownerIndex);
  if (pl.field.monsters[slot] !== null) return false;
  pl.field.monsters[slot] = pl.field.monsters[loc.slot];
  pl.field.monsters[loc.slot] = null;
  log(state, `${getCard(cardIdFromInstance(instanceId)).name} se desplaza a otra zona.`);
  return true;
}

function relocateSelfFromChoice(state, pending, slot) {
  return moveMonsterToSlot(state, pending.sourceInstanceId, slot);
}

// Mimeto: "ponlo boca abajo; no puede voltearse mientras esta carta esté en el Campo"
// (`lockWhileSource`). An Equipo turned face-down is no longer equipped to anything.
function setCardFaceDown(ctx, args, targets) {
  (targets || []).forEach((id) => {
    const s = ctx.state.players.flatMap((p) => p.field.support).find((x) => x && x.instanceId === id);
    if (s) {
      s.faceDown = true;
      delete s.equippedTo;
      if (args.lockWhileSource) s.flipLockedBy = ctx.sourceInstanceId;
      log(ctx.state, `${sourceName(ctx.state, id)} queda boca abajo (por ${ctxSource(ctx)}).`);
    }
    const m = getFieldMonster(ctx.state, id);
    if (m) { m.faceDown = true; m.position = 'defense'; }
  });
}

// Moneda de la Fortuna: "Cara: ganas 3 VP. Cruz: pierdes 3 VP" — runs the step the coin picks.
function coinFlip(ctx, args) {
  const heads = Math.random() < 0.5;
  ctx.state.lastCoinFlip = heads;
  log(ctx.state, heads ? 'La moneda sale cara.' : 'La moneda sale cruz.');
  const step = heads ? args.heads : args.tails;
  if (step && step.fn) runAction(ctx, step, []);
  return heads;
}

// Pegaso: "Convierte al objetivo en un Hada" — it counts as that breed while it's on the field.
function changeBeed(ctx, args, targets) {
  const list = targets && targets.length ? targets : [];
  list.forEach((id) => {
    const target = getFieldMonster(ctx.state, id);
    if (!target) return;
    if (args.family) target.familyOverride = args.family;
    else target.breedOverride = args.breed;
    log(ctx.state, `${getCard(target.cardId).name} se convierte en ${args.family || args.breed}.`);
  });
}

// Doppelganger: "es considerado de todos los tipos" (filters.js reads the flag).
function gainAllTypes(ctx) {
  const m = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  if (m) m.gainsAllTypes = true;
}

// "El Atk de esta carta se convierte en X" — for good, or until the end of this/the next turn.
function setAtk(ctx, args, targets) {
  const value = args.amount ?? args.value ?? 0;
  (targets && targets.length ? targets : [ctx.sourceInstanceId]).forEach((id) => {
    const m = getFieldMonster(ctx.state, id);
    if (!m) return;
    if (args.duration === 'endOfTurn' || args.duration === 'endOfNextTurn') {
      m.atkOverride = { value, expiresTurn: ctx.state.turnNumber + (args.duration === 'endOfNextTurn' ? 1 : 0), source: ctxSource(ctx) };
      log(ctx.state, `${sourceName(ctx.state, id)}: su Atk pasa a ser ${value} hasta el final del ${args.duration === 'endOfNextTurn' ? 'próximo turno' : 'turno'} (por ${ctxSource(ctx)}).`);
    } else {
      addPermanentMod(m, { atk: value - m.baseAtk }, ctxSource(ctx));
      log(ctx.state, `${sourceName(ctx.state, id)}: su Atk pasa a ser ${value} (por ${ctxSource(ctx)}).`);
    }
  });
}

// "Todos los monstruos del Inframundo pasan a tener 0 de Atk y Vida" (Solar): from a continuous
// effect with a filter, every matching monster (`scope: 'field'`: both sides) while it lasts —
// recomputeContinuous applies it after every other change. Otherwise it's setAtk.
function setStatValue(ctx, args, targets) {
  if (!isContinuous(ctx) || !args.filter) {
    setAtk(ctx, args, targets);
    return;
  }
  const list = args.scope === 'field' ? allFieldMonsters(ctx.state) : allOwnedMonsters(ctx.state, ctx.controllerIndex);
  list.filter((m) => m.instanceId !== ctx.sourceInstanceId && monsterMatches(m, args.filter)).forEach((m) => {
    m.statOverride = { atk: args.atk, def: args.def, source: ctxSource(ctx) };
  });
}

function damageMonster(ctx, args, targets) {
  (targets || []).forEach((id) => {
    const m = getFieldMonster(ctx.state, id);
    if (!m) return;
    const lost = Math.min(m.baseDef, args.amount || 0);
    addPermanentMod(m, { def: -lost }, ctxSource(ctx));
    logStatChange(ctx, id, { def: -lost });
  });
}

// "Tus monstruos de Metal pueden atacar este turno en Posición de Defensa" (Relicario): an ability
// kept on each monster until the turn ends (combat.js reads `attackInDefense`).
function grantAbility(ctx, args, targets) {
  const filter = args.filter || { attribute: args.attribute || args.atribute, breed: args.breed, name: args.name };
  const list = targets && targets.length ? targets.map((id) => getFieldMonster(ctx.state, id)).filter(Boolean)
    : args.target === 'self' ? [getFieldMonster(ctx.state, ctx.sourceInstanceId)].filter(Boolean)
      // "Los OTROS monstruos Bestia que controles" (Huargo): `excludeSelf` leaves the source out.
      : allOwnedMonsters(ctx.state, ctx.controllerIndex).filter((m) => monsterMatches(m, filter) && !(args.excludeSelf && m.instanceId === ctx.sourceInstanceId));
  // From a continuous effect (Ciudadela, Grover Guardián): only while it lasts, rebuilt every recompute.
  if (isContinuous(ctx)) {
    list.forEach((m) => { m.continuousAbilities = [...(m.continuousAbilities || []), args.ability]; });
    return;
  }
  const expiresTurn = END_OF_TURN.includes(args.duration) ? ctx.state.turnNumber : null;
  list.forEach((m) => {
    m.abilities = (m.abilities || []).filter((a) => a.name !== args.ability);
    m.abilities.push({ name: args.ability, expiresTurn });
  });
}

// Doppelganger: "Destruye 1 carta en el Campo, y si lo haces, el efecto de este monstruo es el del
// monstruo destruido" — copies the destroyed monster's effects onto itself (cardIndex.effectCodesOf).
function destroyAndCopyEffect(ctx, args, targets) {
  const destroyedIds = (targets || []).slice(0, 1);
  const before = destroyedIds.map((id) => ({ id, entry: getFieldMonster(ctx.state, id) }));
  require('./fieldActions').destroy(ctx, { ...args, target: 'selected' }, destroyedIds);
  if (!ctx.destroyedCount) return;
  const self = getFieldMonster(ctx.state, ctx.sourceInstanceId);
  const copied = before.find((b) => b.entry && !b.entry.isToken);
  if (!self || !copied) return;
  const { getEffect } = require('../cardIndex');
  self.copiedEffectCodes = (getCard(copied.entry.cardId).effectCodes || []).filter((id) => {
    const e = getEffect(id);
    return e && e.type !== 'summon_rule';
  });
  log(ctx.state, `${getCard(self.cardId).name} copia el efecto de ${getCard(copied.entry.cardId).name}.`);
}

function chooseEffect() {
  // "uno de estos efectos": handled by effect.choice (targets.js / effectEngine.resolveActions)
}

// Beholder: "tu oponente elige uno de estos efectos" — each alternative is something the rival does
// to their own cards: sacrifice a monster, exile a card from their Cementerio, discard. They pick
// which (only among the ones they can actually do), then which card.
const PENALTY_POOLS = {
  sacrifice: (pl) => pl.field.monsters.filter(Boolean).map((m) => m.instanceId),
  exileFromGraveyard: (pl) => [...pl.graveyard],
  discard: (pl) => [...pl.hand],
};
const PENALTY_PROMPTS = {
  sacrifice: 'Elige el monstruo que sacrificas',
  exileFromGraveyard: 'Elige la carta de tu Cementerio que exilias',
  discard: 'Elige qué carta descartas',
};

function opponentChoosesEffect(ctx, args) {
  const rival = opponentIndex(ctx.controllerIndex);
  const pl = player(ctx.state, rival);
  const labels = require('../targets').choiceLabels(ctx, { actions: args.options || [] });
  const options = (args.options || []).map((o, i) => ({ ...o, label: labels[i] }))
    .filter((o) => PENALTY_POOLS[o.fn] && PENALTY_POOLS[o.fn](pl).length);
  if (!options.length) {
    log(ctx.state, `${pl.userId} no puede aplicar ninguno de los efectos.`);
    return;
  }
  if (options.length === 1) {
    applyPenalty(ctx.state, rival, options[0]);
    return;
  }
  ctx.state.pendingTriggerChoices = ctx.state.pendingTriggerChoices || [];
  ctx.state.pendingTriggerChoices.push({
    kind: 'penalty',
    controllerIndex: rival,
    penalties: options,
    options: options.map((o, i) => ({ instanceId: `choice:${i}`, name: o.label, image: null })),
    prompt: `${ctxSource(ctx)}: elige qué efecto aplicas`,
  });
}

// The penalty the rival chose: done at once when there's no card to choose between.
function applyPenalty(state, playerIndex, option) {
  const count = (option.args && option.args.count) || 1;
  if (option.fn === 'discard') {
    requestDiscard(state, playerIndex, count, PENALTY_PROMPTS.discard);
    return;
  }
  const pool = PENALTY_POOLS[option.fn](player(state, playerIndex));
  if (pool.length <= count) {
    payPenalty(state, playerIndex, option.fn, pool);
    return;
  }
  const { describeCandidate } = require('../targets');
  state.pendingTriggerChoices = state.pendingTriggerChoices || [];
  state.pendingTriggerChoices.push({ kind: 'ownPick', action: option.fn, count, controllerIndex: playerIndex, options: pool.map((id) => describeCandidate(state, id)), prompt: PENALTY_PROMPTS[option.fn] });
}

function payPenalty(state, playerIndex, action, ids) {
  const pl = player(state, playerIndex);
  ids.forEach((id) => {
    if (action === 'sacrifice') {
      const name = sourceName(state, id);
      if (!String(id).startsWith('token:')) require('../zones').markSacrificed(state, cardIdFromInstance(id));
      moveToZone(state, id, 'graveyard');
      log(state, `${pl.userId} sacrifica a ${name}.`);
      require('../effectEngine').announceSentToGraveyard(state, id, playerIndex, { from: 'field', reason: 'cost', sacrificed: true });
    } else if (action === 'exileFromGraveyard') {
      moveToZone(state, id, 'banished');
      log(state, `${pl.userId} exilia ${sourceName(state, id)} de su Cementerio.`);
    }
  });
}

const registry = {
  drawCards,
  damageOpponent,
  burnOpponent,
  ownerLosesVP,
  damageSelf,
  gainVP,
  generatePixels,
  generatePixelsPerCreature,
  banishSelf,
  discart,
  discardRandomCard,
  exileTarget,
  changePosition,
  applyStatus,
  corrodeZone,
  poisonZone,
  decompileMonster,
  negateEffect,
  negateEffects: negateEffect,
  negateActivation,
  negateAttack,
  endBattlePhase,
  negateAndSendToGraveyard,
  grantBuff,
  summonTokens,
  summonToken,
  specialSummon,
  mirrorEvent,
  addCounter,
  millDeck,
  grantExtraAttack,
  winMatch,
  cannotBeNegated,
  buffAllies: applyScaledBuff,
  buffAtkPerMonster: applyScaledBuff,
  buffPerCount: applyScaledBuff,
  modifyStatPerCreature: applyScaledBuff,
  modifyStatsPerMonsterOnField: applyScaledBuff,
  disableEffects,
  negateActivationOfEffects,
  enableDirectAttack,
  limitUnique,
  preventBattleDestruction,
  setWinLoseLock,
  returnFromGraveyardToDeck,
  returnToDeck,
  returnCardToHand,
  bounceToHand,
  relocateSelf,
  setCardFaceDown,
  coinFlip,
  changeBeed,
  gainAllTypes,
  setAtk,
  setStatValue,
  damageMonster,
  grantAbility,
  destroyAndCopyEffect,
  chooseEffect,
  opponentChoosesEffect,
  gainVPFromGraveyard,
  weakenAllMonsters,
  preventAttacks,
  noBattleDamage,
  makeUntargetable,
  grantHandSpecialSummon,
};

const fieldActions = require('./fieldActions');
['destroy', 'destroyTarget', 'destroyCards', 'growSelf', 'takeControl', 'addCardToHandFromDeck', 'recoverCardsToHand', 'searchDeck', 'searchFromDeck', 'addCardToHandFromGraveyard', 'preventBattleDestruction', 'cannotBeDestroyedOrExiled', 'cannotBeDestroyedByOpponentEffects', 'summonFromDeck', 'specialSummonFromDeck', 'summonFromHand', 'specialSummonFromGY', 'summonFromZones', 'summon', 'sendFromDeckToGY', 'protectFromEffectDestruction', 'attacksOnlyOnStrongest', 'excavate', 'protectFromRemoval']
  .forEach((fn) => { registry[fn] = fieldActions[fn]; });
Object.assign(registry, require('./extraActions'));

function runAction(ctx, step, targets) {
  const impl = registry[step.fn];
  if (!impl) {
    log(ctx.state, `[motor] acción "${step.fn}" aún no implementada — se ignora.`);
    return;
  }
  // "...y si lo haces, X": X only runs when the step before it did its job.
  if (step.args && step.args.conditionalOn && ctx.previousSucceeded === false) return;
  // "Destruye ..., y si lo haces, X" (Héroe Fénix, Héroe de la Esperanza): the destroy before it
  // destroyed something.
  if (step.args && step.args.ifPreviousSucceeded && !(ctx.destroyedCount > 0)) return;
  // "..., si controlas a \"Anciana de los libros\" también robas 1 carta": only this step depends on it.
  if (step.args && step.args.ifConditions && !require('./conditions').checkConditions(ctx, step.args.ifConditions)) return;
  // Whose effect is moving cards right now (zones.moveToZone notes it for "si deja el Campo por un
  // efecto de carta de tu oponente").
  const acting = ctx.state.actingController;
  ctx.state.actingController = ctx.controllerIndex;
  try {
    impl(ctx, step.args || {}, targets);
  } finally {
    ctx.state.actingController = acting;
  }
}

module.exports = { applyPenalty, payPenalty, PENALTY_POOLS, runAction, registry, checkWin, requestDiscard, relocateSelfFromChoice, equipsOn, columnMonsters, allFieldMonsters, fieldEntry, graveyardMonstersToReturn };

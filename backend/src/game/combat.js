const { attributeMatches } = require('./filters');
const { getCard, getEffect } = require('./cardIndex');
const { player, opponentIndex, moveToZone, log, getFieldMonster } = require('./zones');
const { hasStatus, FREEZE, BURN } = require('./statuses');
const { cardIdFromInstance } = require('./deckUtils');
const { getEffectiveStats, fireTrigger, recomputeContinuous } = require('./effectEngine');
const { checkWin } = require('./outcome');

function isWater(entry) {
  if (entry.faceDown) return false;
  const attribute = entry.isToken ? entry.tokenDef.attribute : getCard(entry.cardId).attribute;
  return attributeMatches(attribute, require('./rules').rules().freezeBreakerAttribute);
}

const hasAbility = (m, name) => (m.abilities || []).some((a) => a.name === name) || (m.continuousAbilities || []).includes(name);
// By a continuous effect, or until the end of the turn (Polvo de Hada).
const battleImmune = (m) => m.cannotBeDestroyedByBattle || hasAbility(m, 'battleImmune');

// How many attacks a monster gets this turn: 1, plus a turn's extra (Bálor, Orco Gladiador) and a
// standing one (Damarco one per material, Hidra one per token).
function allowedAttacks(state, m) {
  const turnExtra = m.extraAttacksTurn && m.extraAttacksTurn.turn === state.turnNumber ? m.extraAttacksTurn.count : 0;
  return 1 + turnExtra + (m.extraAttacksContinuous || 0);
}

// Whether it still has an attack left this turn (a monster that just came back from a
// decompilation, or was just taken over, can't attack the turn that happened).
function canStillAttack(state, m) {
  if (m.attackLockTurn === state.turnNumber) return false;
  return (m.attacksThisTurn || 0) < allowedAttacks(state, m);
}

// Declaring an attack doesn't resolve it on the spot: it opens a response window (the attack is
// the bottom link of the Pila, see chain.js) so the defender can answer with a Speed 2+ card —
// Trampa de Madera "cuando un monstruo declara un ataque directo" — or pass, and then it happens.
// Why `attacker` can't attack `targetInstanceId` (null = directly) right now, or null if it can.
// The duel view also asks it, so the board only offers the direct attack when it's legal.
function attackBlockReason(state, controllerIndex, attacker, targetInstanceId) {
  if (state.phase !== 'battle') return 'not-battle-phase';
  if (state.turnPlayer !== controllerIndex) return 'not-your-turn';
  // Paseo Temporal: "no puedes atacar este turno".
  if (state.attackBans && state.attackBans[controllerIndex] === state.turnNumber) return 'attacks-disabled';
  if (attacker.cannotAttack) return 'cannot-attack';
  if (!canStillAttack(state, attacker)) return 'already-attacked';
  // Relicario de Engranaje: "pueden atacar este turno en Posición de Defensa boca arriba".
  const canAttackFromDefense = attacker.position === 'defense' && !attacker.faceDown && hasAbility(attacker, 'attackInDefense');
  if (attacker.position !== 'attack' && !canAttackFromDefense) return 'not-in-attack-position';

  const oppPl = player(state, opponentIndex(controllerIndex));
  if (!targetInstanceId) {
    // Motor de Engranaje "no puede ser objetivo de ataques": a board of only those doesn't stop a
    // direct attack. Golpe Maestro's Ladrones and Homúnculo/Acechador Invisible "puede atacar directamente" ignore the board.
    const attackable = oppPl.field.monsters.some((m) => m && !m.untargetable);
    if (attackable && !attacker.canAttackDirectly && !hasAbility(attacker, 'directAttack')) return 'must-target-a-monster';
  } else {
    const defender = oppPl.field.monsters.find((m) => m && m.instanceId === targetInstanceId);
    if (!defender) return 'defender-not-found';
    if (defender.untargetable) return 'cannot-be-targeted';
  }
  // Poder de las Plantas: only the defender's monster with the highest stat it names can be chosen.
  if (oppPl.attacksOnlyOnStrongest) {
    const stat = oppPl.attacksOnlyOnStrongest === true ? 'atk' : oppPl.attacksOnlyOnStrongest;
    const monsters = oppPl.field.monsters.filter((m) => m && !m.untargetable);
    if (monsters.length) {
      const top = Math.max(...monsters.map((m) => getEffectiveStats(m)[stat]));
      const defender = targetInstanceId && monsters.find((m) => m.instanceId === targetInstanceId);
      if (!defender || getEffectiveStats(defender)[stat] !== top) return 'must-attack-strongest';
    }
  }
  return null;
}

function declareAttack(state, controllerIndex, attackerInstanceId, targetInstanceId /* null = direct */) {
  if (state.phase !== 'battle') return { ok: false, reason: 'not-battle-phase' };
  if (state.turnPlayer !== controllerIndex) return { ok: false, reason: 'not-your-turn' };

  const attackerPl = player(state, controllerIndex);
  const attacker = attackerPl.field.monsters.find((m) => m && m.instanceId === attackerInstanceId);
  if (!attacker) return { ok: false, reason: 'attacker-not-found' };
  const reason = attackBlockReason(state, controllerIndex, attacker, targetInstanceId);
  if (reason) return { ok: false, reason };

  attacker.attacksThisTurn = (attacker.attacksThisTurn || 0) + 1;
  attacker.hasAttacked = !canStillAttack(state, attacker);
  const name = attacker.isToken ? attacker.tokenDef.name : getCard(attacker.cardId).name;
  // The window always opens, whatever the defender holds — opening it only when they had an answer
  // would tell the attacker they have one.
  const link = { kind: 'attack', controllerIndex, attackerInstanceId, targetInstanceId: targetInstanceId || null, sourceInstanceId: attackerInstanceId, cardName: `Ataque de ${name}`, speed: 1 };
  require('./chain').addAttackLink(state, link);
  return { ok: true, direct: !targetInstanceId, responseWindow: true };
}

// The battle itself, once the attack's response window has closed without it being negated.
function performBattle(state, link) {
  const controllerIndex = link.controllerIndex;
  const attackerPl = player(state, controllerIndex);
  const oppIdx = opponentIndex(controllerIndex);
  const oppPl = player(state, oppIdx);
  const attacker = getFieldMonster(state, link.attackerInstanceId);
  if (!attacker || !attackerPl.field.monsters.includes(attacker)) {
    log(state, 'El monstruo atacante ya no está en el Campo: no hay batalla.');
    return;
  }
  const attackerName = monsterName(attacker);
  if (attackStopped(state, attacker)) return;

  if (!link.targetInstanceId) {
    // "Antes de la fase de daño" (Serpiente de Muelle) for a direct attack too.
    fireTrigger(state, 'beforeDamageCalculation', { instanceId: attacker.instanceId, attackerInstanceId: attacker.instanceId, defenderInstanceId: null });
    if (!getFieldMonster(state, attacker.instanceId) || attackStopped(state, attacker)) return;
    const atk = getEffectiveStats(attacker).atk;
    const before = oppPl.vp;
    oppPl.vp = Math.max(0, oppPl.vp - atk);
    startBattleRecord(state, controllerIndex, { name: attackerName, atk }, null);
    battleStep(state, `${attackerPl.userId} ataca directamente con ${attackerName} (Atk ${atk}).`);
    battleStep(state, `${oppPl.userId} pierde ${before - oppPl.vp} VP (${before} → ${oppPl.vp}).`);
    if (atk > 0) damageEvents(state, attacker, controllerIndex, true);
    recomputeContinuous(state);
    checkWin(state);
    return;
  }

  const defender = oppPl.field.monsters.find((m) => m && m.instanceId === link.targetInstanceId);
  if (!defender) {
    log(state, 'El monstruo atacado ya no está en el Campo: el ataque no llega.');
    return;
  }
  // "Si se involucra a un monstruo Héroe en una batalla" (Héroe de la Esperanza).
  fireTrigger(state, 'involvedInBattle', { attackerInstanceId: attacker.instanceId, defenderInstanceId: defender.instanceId });
  // "Antes de la fase de daño" (Serpiente de Muelle: sube a la Mano esta carta y al defensor).
  fireTrigger(state, 'beforeDamageCalculation', { instanceId: attacker.instanceId, attackerInstanceId: attacker.instanceId, defenderInstanceId: defender.instanceId });
  // The rival may answer that effect (effectEngine.stackTriggered): it has to resolve before the
  // battle goes on — Perro de la Muerte destroys its target before any damage. finishChain resumes.
  if (state.chain.some((l) => l.awaitingResponse)) {
    state.pausedBattle = { ...link, beforeReveal: true };
    return;
  }
  return revealStep(state, link);
}

// From the attacker's "antes de la fase de daño" effects on: the defender turns over, then damage.
function revealStep(state, link) {
  const attacker = getFieldMonster(state, link.attackerInstanceId);
  const defender = getFieldMonster(state, link.targetInstanceId);
  if (!attacker || !defender) {
    log(state, 'Uno de los monstruos dejó el Campo antes del daño: no hay batalla.');
    recomputeContinuous(state);
    checkWin(state);
    return;
  }
  if (attackStopped(state, attacker)) return;

  // Rulebook, Rotación: a face-down defender is turned face-up so its Vida can be read, and its
  // "al ser girada" effects resolve right then, before the damage is calculated. What they do
  // stays even if the monster is destroyed in this same battle (Espora Venenosa's poison).
  if (defender.faceDown) {
    defender.faceDown = false;
    link.revealed = true;
    log(state, `${monsterName(defender)} estaba boca abajo: se gira para el combate.`);
    fireTrigger(state, 'flipped', { instanceId: defender.instanceId, attackerInstanceId: attacker.instanceId });
    recomputeContinuous(state);
    // An effect waiting on a pick ("selecciona un monstruo en el Campo") holds the battle until
    // it's answered; resolveTriggerChoice then carries on with resumeBattle.
    if (state.pendingTriggerChoices && state.pendingTriggerChoices.length) {
      state.pausedBattle = link;
      log(state, 'El combate espera a que se resuelva ese efecto.');
      return;
    }
  }
  return damageStep(state, link);
}

// Only a face-up monster in attack position attacks: one turned to defense / face-down while the
// attack waited (Hechizo de volteo in response) stops there, and no battle happens.
function attackStopped(state, attacker) {
  if (!attacker.faceDown && attacker.position === 'attack') return false;
  log(state, `${attacker.faceDown ? 'El monstruo atacante' : monsterName(attacker)} ya no está en posición de ataque: el ataque se detiene.`);
  recomputeContinuous(state);
  return true;
}

// The damage step of a battle between two monsters (after any face-down defender was turned over
// and its effects resolved).
function damageStep(state, link) {
  const controllerIndex = link.controllerIndex;
  const attackerPl = player(state, controllerIndex);
  const oppIdx = opponentIndex(controllerIndex);
  const oppPl = player(state, oppIdx);
  const attacker = getFieldMonster(state, link.attackerInstanceId);
  const defender = getFieldMonster(state, link.targetInstanceId);
  if (!attacker || !defender || !attackerPl.field.monsters.includes(attacker) || !oppPl.field.monsters.includes(defender)) {
    log(state, 'Uno de los monstruos dejó el Campo antes del daño: no hay batalla.');
    recomputeContinuous(state);
    checkWin(state);
    return;
  }
  // "Al inicio de la Fase de Daño, si esta carta batalla" (Serpiente de Muelle) when it is the one
  // attacked: already face-up by now (the attacker's own fired before the rotation).
  fireTrigger(state, 'beforeDamageCalculation', { instanceId: defender.instanceId, attackerInstanceId: attacker.instanceId, defenderInstanceId: defender.instanceId });
  if (!getFieldMonster(state, attacker.instanceId) || !getFieldMonster(state, defender.instanceId)) {
    log(state, 'Uno de los monstruos dejó el Campo antes del daño: no hay batalla.');
    recomputeContinuous(state);
    checkWin(state);
    return;
  }
  if (attackStopped(state, attacker)) return;
  const attackerName = monsterName(attacker);
  const wasFaceDown = !!link.revealed;
  const attackerStats = getEffectiveStats(attacker);
  const defenderStats = getEffectiveStats(defender);
  const defenderName = monsterName(defender);
  const inAttack = defender.position === 'attack';
  const defenderValue = inAttack ? defenderStats.atk : defenderStats.def;
  startBattleRecord(state, controllerIndex, { name: attackerName, atk: attackerStats.atk }, { name: defenderName, position: defender.position, stat: inAttack ? 'atk' : 'def', value: defenderValue, wasFaceDown });
  battleStep(state, `${attackerPl.userId} ataca con ${attackerName} (Atk ${attackerStats.atk}) a ${defenderName} (${inAttack ? `en Ataque, Atk ${defenderValue}` : `en Defensa, Vida ${defenderValue}`}).`);
  if (wasFaceDown && state.lastBattle) state.lastBattle.steps.push(`${defenderName} estaba boca abajo: se giró para el combate.`);

  // Rulebook, Congelado: a frozen monster fighting a water monster (either way round) is destroyed
  // before the damage step, so no damage is dealt.
  const attackerFrozen = hasStatus(state, attacker.instanceId, FREEZE);
  const defenderFrozen = hasStatus(state, defender.instanceId, FREEZE);
  if ((attackerFrozen && isWater(defender)) || (defenderFrozen && isWater(attacker))) {
    const frozenName = attackerFrozen && isWater(defender) ? attackerName : defenderName;
    if (attackerFrozen && isWater(defender)) destroyInBattle(state, controllerIndex, attacker, defender);
    else destroyInBattle(state, oppIdx, defender, attacker);
    battleStep(state, `${frozenName} está Congelado y lucha contra un monstruo de Agua: es destruido sin daño.`);
    recomputeContinuous(state);
    checkWin(state);
    return;
  }

  // Rulebook, Quemadura: a burning monster takes double damage from attacks it is part of.
  const burnMultiplier = (m) => (hasStatus(state, m.instanceId, BURN) ? 2 : 1);
  let damageToDefenderSide = 0;
  let damageToAttackerSide = 0;
  const loseVp = (pl, amount, involved) => {
    // "No recibes daño de batallas que involucren a esta carta".
    if (attacker.noBattleDamage && pl === attackerPl) return 0;
    if (defender.noBattleDamage && pl === oppPl) return 0;
    const lost = amount * burnMultiplier(involved);
    pl.vp = Math.max(0, pl.vp - lost);
    return lost;
  };

  let destroyedAttacker = false;
  let destroyedDefender = false;

  if (defender.position === 'attack') {
    if (attackerStats.atk > defenderStats.atk) destroyedDefender = true;
    if (defenderStats.atk > attackerStats.atk) destroyedAttacker = true;
    if (attackerStats.atk === defenderStats.atk && attackerStats.atk > 0) { destroyedAttacker = true; destroyedDefender = true; }
    if (destroyedDefender && !destroyedAttacker) damageToDefenderSide = loseVp(oppPl, attackerStats.atk - defenderStats.atk, defender);
    if (destroyedAttacker && !destroyedDefender) damageToAttackerSide = loseVp(attackerPl, defenderStats.atk - attackerStats.atk, attacker);
  } else {
    // Defending in defense position (rulebook): ATK > Vida destroys the defender with no VP loss;
    // ATK = Vida destroys nothing; ATK < Vida leaves both alive and the attacker's owner loses
    // the difference (Vida - ATK) in VP.
    if (attackerStats.atk > defenderStats.def) {
      destroyedDefender = true;
      if (hasAbility(attacker, 'piercing')) damageToDefenderSide = loseVp(oppPl, attackerStats.atk - defenderStats.def, defender);
    } else if (attackerStats.atk < defenderStats.def) {
      damageToAttackerSide = loseVp(attackerPl, defenderStats.def - attackerStats.atk, attacker);
    }
  }

  battleStep(state, `Se compara Atk ${attackerStats.atk} con ${inAttack ? 'Atk' : 'Vida'} ${defenderValue}.`);
  if (destroyedDefender && battleImmune(defender)) {
    battleStep(state, `${defenderName} no puede ser destruido en batalla.`);
    destroyedDefender = false;
  }
  if (destroyedAttacker && battleImmune(attacker)) {
    battleStep(state, `${attackerName} no puede ser destruido en batalla.`);
    destroyedAttacker = false;
  }
  if (destroyedDefender) battleStep(state, `${defenderName} es destruido.`);
  if (destroyedAttacker) battleStep(state, `${attackerName} es destruido.`);
  if (!destroyedDefender && !destroyedAttacker) battleStep(state, 'Ningún monstruo es destruido.');
  const vpStep = (pl, lost, involved) => {
    if (!lost) return;
    const burn = burnMultiplier(involved) > 1 ? ' (doble por Quemadura)' : '';
    battleStep(state, `${pl.userId} pierde ${lost} VP${burn} (queda con ${pl.vp}).`);
  };
  vpStep(oppPl, damageToDefenderSide, defender);
  vpStep(attackerPl, damageToAttackerSide, attacker);
  if (!damageToDefenderSide && !damageToAttackerSide) battleStep(state, 'Nadie pierde VP.');
  if (destroyedDefender) destroyInBattle(state, oppIdx, defender, attacker);
  if (destroyedAttacker) destroyInBattle(state, controllerIndex, attacker, defender);

  // "Si inflige daño de batalla" (Acechador Invisible) / "si esta carta hace daño a tu oponente"
  // (Esqueleto de relámpago): whichever monster's side made the other player lose VP.
  if (damageToDefenderSide > 0) damageEvents(state, attacker, controllerIndex, false);
  if (damageToAttackerSide > 0) damageEvents(state, defender, oppIdx, false);

  fireTrigger(state, 'onBattlePhase', {});
  recomputeContinuous(state);
  checkWin(state);
  return { destroyedAttacker, destroyedDefender };
}

// Carries on a battle a flip effect's pick had paused, once nothing is left to answer.
function resumeBattle(state) {
  if (!state.pausedBattle || (state.pendingTriggerChoices && state.pendingTriggerChoices.length)) return;
  if (state.chain.length) return; // chain.finishChain carries on with it
  const link = state.pausedBattle;
  delete state.pausedBattle;
  if (state.status !== 'active') return;
  if (link.beforeReveal) revealStep(state, { ...link, beforeReveal: false });
  else damageStep(state, link);
}

function monsterName(m) {
  return m.isToken ? m.tokenDef.name : getCard(m.cardId).name;
}

// The last battle, kept on the state so the board can show it step by step; every step also goes
// to the log.
function startBattleRecord(state, controllerIndex, attacker, defender) {
  state.lastBattle = { turn: state.turnNumber, controllerIndex, attacker, defender, steps: [] };
}

function battleStep(state, text) {
  if (state.lastBattle) state.lastBattle.steps.push(text);
  log(state, text);
}

// Battle damage `dealer` (controlled by `controllerIndex`) just dealt to the rival.
function damageEvents(state, dealer, controllerIndex, direct) {
  if (dealer.isToken) return;
  const event = { instanceId: dealer.instanceId, cardId: dealer.cardId, controllerIndex };
  fireTrigger(state, 'battleDamageDealt', event);
  fireTrigger(state, 'dealsDamageToOpponent', event);
  // "Cada vez que un monstruo de TIERRA inflige daño directo" (Relicario), Gigante Elemental.
  if (direct) fireTrigger(state, 'direct_damage_dealt', event);
}

// A monster destroyed in battle: to its owner's Cementerio (a token just disappears), then its own
// "cuando es enviada al Cementerio"/"si es destruida en batalla" effects and the destroyer's
// "cuando destruye un monstruo en batalla" (Matón).
function destroyInBattle(state, ownerIndex, victim, destroyer) {
  const pl = player(state, ownerIndex);
  const idx = pl.field.monsters.indexOf(victim);
  if (idx === -1) return;
  if (victim.isToken) {
    pl.field.monsters[idx] = null;
  } else {
    const atk = getEffectiveStats(victim).atk;
    // moveToZone also releases the materials under a compiled monster and ends its burning.
    moveToZone(state, victim.instanceId, 'graveyard');
    const bySourceCardId = destroyer && !destroyer.isToken ? destroyer.cardId : null;
    const event = { instanceId: victim.instanceId, cardId: cardIdFromInstance(victim.instanceId), ownerIndex: require('./zones').ownerOfInstance(victim.instanceId) ?? ownerIndex, reason: 'battle', from: 'field', byPlayer: ownerIndex === 0 ? 1 : 0, atk, bySourceCardId, controlledBy: ownerIndex, victim: require('./effects/fieldActions').entrySnapshot(victim) };
    fireTrigger(state, 'sentToGraveyard', event);
    fireTrigger(state, 'onMonsterDestroyed', event);
  }
  if (destroyer && getFieldMonster(state, destroyer.instanceId)) {
    fireTrigger(state, 'destroysMonsterInBattle', { instanceId: destroyer.instanceId, victimInstanceId: victim.instanceId });
  }
  // "Cuando un monstruo Bestia que controles destruya en batalla un monstruo del oponente" (Huargo):
  // for the destroyer's controller's cards. The destroyer as it was (it may have fallen too).
  if (destroyer) {
    const { cardId, isToken, tokenDef, breedOverride, familyOverride, nameOverride, gainsAllTypes } = destroyer;
    fireTrigger(state, 'allyDestroysMonsterInBattle', { controllerIndex: opponentIndex(ownerIndex), destroyerInstanceId: destroyer.instanceId, victimInstanceId: victim.instanceId, destroyer: { instanceId: destroyer.instanceId, cardId, isToken, tokenDef, breedOverride, familyOverride, nameOverride, gainsAllTypes } });
  }
}

module.exports = { declareAttack, attackBlockReason, performBattle, resumeBattle, canStillAttack, allowedAttacks, hasAbility };

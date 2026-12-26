// MDB (the AdB edition as the card sheet has it now): Avís and Huargo, which are new, and the cards
// whose rules changed with the new text (the baby Dragones, Serpiente de Muelle defending, the
// Safira line summoned only by the previous Safira, Hidra's token).
const { connectDB, disconnectDB } = require('../../mongo/connection');
const { applyAction, viewFor } = require('../../game/engine');
const { recomputeContinuous, getEffectiveStats } = require('../../game/effectEngine');
const { getCard } = require('../../game/cardIndex');
const { summonedOnlyBy } = require('../../game/cardIndex');
const { seedCatalog, makeDuel, toHand, toDeckTop, toGraveyard, onField, toPhase, passAll, monster, idOf } = require('./engineHelpers');
const { placePending } = require('./chainHelpers');
const cards = require('../../data/seed/cards_final.json');
const effects = require('../../data/seed/effects_final.json');

beforeAll(async () => {
  await connectDB();
  await seedCatalog();
});

afterAll(async () => {
  await disconnectDB();
});

// Answers every pending choice with its first option (or the one `pick` prefers).
const resolveChoices = (state, p, pick = () => null) => {
  let guard = 0;
  while (guard++ < 10) {
    const pending = viewFor(state, p).pendingTriggerChoice;
    if (!pending) break;
    if (pending.kind === 'slot') { placePending(state); continue; }
    const choice = pick(pending) || pending.options[0].instanceId;
    applyAction(state, p, { type: 'RESOLVE_TRIGGER_CHOICE', targets: [choice] });
    passAll(state);
    placePending(state);
  }
};
const attack = (state, p, attacker, target = null) => {
  const res = applyAction(state, p, { type: 'DECLARE_ATTACK', attackerInstanceId: attacker, targetInstanceId: target });
  if (res.ok) passAll(state);
  return res;
};

describe('The MDB list', () => {
  it('has the 30 cards of the sheet, numbered 1 to 30, every effect they name defined', () => {
    const mdb = cards.filter((c) => c.expansion === 'AdB');
    expect(mdb.map((c) => c.number).sort((a, b) => a - b)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    const ids = new Set(effects.map((e) => e._id));
    mdb.forEach((c) => c.effectCodes.forEach((code) => expect(ids.has(code) ? code : `${c.name}: ${code}`).toBe(code)));
  });
});

describe('Avís, Explorador de los Cielos', () => {
  it('summoned, adds a Bestia Alada from the Mazo (not another Avís); sent from the field to the Cementerio, gets one back', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const roc = await toHand(state, 0, 'Avís, Explorador de los Cielos');
    const otherRoc = await toDeckTop(state, 0, 'Avís, Explorador de los Cielos');
    const grifo = await toDeckTop(state, 0, 'Grifo');
    let offered = [];
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: roc }).ok).toBe(true);
    resolveChoices(state, 0, (pending) => { offered = pending.options.map((o) => o.instanceId); return null; });
    passAll(state);
    expect(offered).not.toContain(otherRoc);
    expect(state.players[0].hand).toContain(grifo);

    const hipo = await toGraveyard(state, 0, 'Hipogrifo');
    const relampago = await toHand(state, 1, 'Relámpago');
    toPhase(state, 'main1', 1);
    expect(applyAction(state, 1, { type: 'ACTIVATE_SUPPORT', instanceId: relampago, targets: [roc] }).ok).toBe(true);
    passAll(state);
    resolveChoices(state, 0, (pending) => (pending.options.find((o) => o.instanceId === hipo) || {}).instanceId);
    passAll(state);
    expect(state.players[0].hand).toContain(hipo);
  });
});

describe('Huargo, Señor de la Manada', () => {
  it('is special summoned by sacrificing 2 Bestias, and brings back a Bestia of Nivel 4 or less', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const huargo = await toHand(state, 0, 'Huargo, Señor de la Manada');
    const beasts = [await onField(state, 0, 'Grifo'), await onField(state, 0, 'Basilisco')];
    await onField(state, 0, 'Kraken'); // not a Bestia: can't pay
    const big = await toGraveyard(state, 0, 'Mantícora'); // Nivel 6: can't come back
    let res = applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: huargo });
    if (res.reason === 'choose-target') {
      expect(res.options.map((o) => o.instanceId).sort()).toEqual([...beasts].sort());
      res = applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: huargo, targets: beasts });
    }
    expect(res.ok).toBe(true);
    let offered = [];
    resolveChoices(state, 0, (pending) => {
      if (pending.options.some((o) => o.instanceId === beasts[1])) offered = pending.options.map((o) => o.instanceId);
      return (pending.options.find((o) => o.instanceId === beasts[1]) || {}).instanceId;
    });
    passAll(state);
    placePending(state);
    expect(monster(state, huargo)).toBeDefined();
    expect(offered).not.toContain(big);
    expect(monster(state, beasts[1])).toBeDefined();
  });

  it('gives the other Bestias +1/+1 and piercing damage, and draws once per turn when a Bestia wins a battle', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 1);
    toPhase(state, 'main1', 0); // a turn with a Battle Phase
    const huargo = await onField(state, 0, 'Huargo, Señor de la Manada');
    const gargola = await onField(state, 0, 'Gárgola');
    const grifo = await onField(state, 0, 'Grifo');
    recomputeContinuous(state);
    expect(monster(state, gargola).tempBuff).toEqual({ atk: 1, def: 1 });
    expect(monster(state, huargo).tempBuff).toEqual({ atk: 0, def: 0 });
    expect(monster(state, gargola).continuousAbilities).toContain('piercing');
    expect(monster(state, huargo).continuousAbilities || []).not.toContain('piercing');

    const slimes = [await onField(state, 1, 'Slime', { position: 'defense' }), await onField(state, 1, 'Slime', { position: 'defense' })];
    toPhase(state, 'battle', 0);
    const hand = state.players[0].hand.length;
    const vp = state.players[1].vp;
    const gargolaAtk = getEffectiveStats(monster(state, gargola)).atk;
    const slimeDef = getEffectiveStats(monster(state, slimes[0])).def;
    expect(attack(state, 0, gargola, slimes[0]).ok).toBe(true);
    expect(monster(state, slimes[0])).toBeUndefined();
    expect(state.players[1].vp).toBe(vp - Math.max(0, gargolaAtk - slimeDef));
    expect(state.players[0].hand.length).toBe(hand + 1);
    expect(attack(state, 0, grifo, slimes[1]).ok).toBe(true);
    expect(monster(state, slimes[1])).toBeUndefined();
    expect(state.players[0].hand.length).toBe(hand + 1); // once per turn
  });
});

describe('The baby Dragones', () => {
  it('discard themselves and another Dragón to special summon their big Dragón from the Mazo, never another baby', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const bebe = await toHand(state, 0, 'Dragón de Viento Bebé');
    const payer = await toHand(state, 0, 'Dragón de Fuego Bebé');
    const otherBaby = await toDeckTop(state, 0, 'Dragón de Viento Bebé');
    const sky = await toDeckTop(state, 0, 'Sky, el Dragón de Viento');
    const activate = (targets) => applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'DRAGON_VIENTO_BEBE_SUMMON', sourceInstanceId: bebe, targets });
    let res = activate([payer]);
    expect(res.reason).toBe('choose-target');
    expect(res.options.map((o) => o.instanceId)).toEqual([sky]);
    res = activate([payer, sky]);
    expect(res.ok).toBe(true);
    passAll(state);
    resolveChoices(state, 0, (pending) => (pending.options.find((o) => o.instanceId === sky) || {}).instanceId);
    expect([bebe, payer].every((id) => state.players[0].graveyard.includes(id))).toBe(true);
    expect(monster(state, sky)).toBeDefined();
    expect(monster(state, otherBaby)).toBeUndefined();
  });
});

describe('Serpiente de Muelle', () => {
  it('attacked, it goes back to its owner\'s hand with the attacker, and there is no damage', async () => {
    const state = await makeDuel();
    const serpiente = await onField(state, 1, 'Serpiente de Muelle');
    const orco = await onField(state, 0, 'Orco Guerrero');
    toPhase(state, 'battle', 0);
    const vp = [state.players[0].vp, state.players[1].vp];
    attack(state, 0, orco, serpiente);
    expect(state.players[1].hand).toContain(serpiente);
    expect(state.players[0].hand).toContain(orco);
    expect([state.players[0].vp, state.players[1].vp]).toEqual(vp);
  });
});

describe('The Safira line', () => {
  it('each Safira can only be summoned by the effect of the one before it', async () => {
    const only = async (name) => summonedOnlyBy(getCard(await idOf(name)));
    expect(await only('Safira, la Joven Heredera')).toEqual({ name: 'Safira, Bebé Dragón' });
    expect(await only('Safira, la Dragona Real')).toEqual({ name: 'Safira, la Joven Heredera' });
    expect(await only('Safira, la Reina Dragón')).toEqual({ name: 'Safira, la Dragona Real' });
  });

  it('so none of them can be Normal Summoned from the hand', async () => {
    for (const name of ['Safira, la Joven Heredera', 'Safira, la Dragona Real', 'Safira, la Reina Dragón']) {
      const state = await makeDuel();
      toPhase(state, 'main1', 0);
      const safira = await toHand(state, 0, name);
      expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: safira })).toMatchObject({ ok: false, reason: 'special-summon-only' });
    }
  });
});

describe('Hidra', () => {
  it('its Cabeza de Hidra tokens are Agua', () => {
    const token = effects.find((e) => e._id === 'HIDRA_HEAD_TOKEN').actions[0].args.token;
    expect(token).toMatchObject({ name: 'Cabeza de Hidra', family: 'Bestia', breed: 'Reptil', attribute: 'Agua', level: 2, atk: 0, def: 0 });
  });
});

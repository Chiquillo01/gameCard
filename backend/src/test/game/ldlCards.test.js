// Second edition (LDL, "Llegada de Leyendas"): the cards added for it.
const { connectDB, disconnectDB } = require('../../mongo/connection');
const { applyAction, viewFor } = require('../../game/engine');
const { fireTrigger, recomputeContinuous } = require('../../game/effectEngine');
const { seedCatalog, makeDuel, toHand, toDeckTop, toGraveyard, onField, toPhase, passAll, monster } = require('./engineHelpers');

beforeAll(async () => {
  await connectDB();
  await seedCatalog();
});

afterAll(async () => {
  await disconnectDB();
});

describe('Cambio de Elemento', () => {
  it('sacrifices an Elemental and special summons from the hand a "Gigante" of another Atributo', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    state.players[0].pixelcoins = 5;
    const espiritu = await onField(state, 0, 'Espíritu de Escarcha'); // Hielo
    const hielo = await toHand(state, 0, 'Gigante de Hielo');
    const fuego = await toHand(state, 0, 'Gigante de Fuego');
    const card = await toHand(state, 0, 'Cambio de Elemento');

    // The sacrifice is picked first; then only the Gigante of a different Atributo is offered
    // (the sacrificed one was Hielo).
    const ask = applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card, targets: [espiritu] });
    expect(ask.reason).toBe('choose-target');
    expect(ask.options.map((o) => o.instanceId)).toEqual([fuego]);
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card, targets: [espiritu, fuego] }).ok).toBe(true);
    passAll(state);
    let guard = 0;
    while (guard++ < 5 && viewFor(state, 0).pendingTriggerChoice) {
      const pending = viewFor(state, 0).pendingTriggerChoice;
      applyAction(state, 0, pending.slots ? { type: 'RESOLVE_TRIGGER_CHOICE', slot: pending.slots[0] } : { type: 'RESOLVE_TRIGGER_CHOICE', targets: [pending.options[0].instanceId] });
      passAll(state);
    }
    expect(state.players[0].graveyard).toContain(espiritu);
    expect(state.players[0].pixelcoins).toBe(3);
    expect(monster(state, fuego)).toBeDefined();
    expect(state.players[0].hand).toContain(hielo);
  });

  it('cannot be activated without an Elemental to sacrifice', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    state.players[0].pixelcoins = 5;
    await toHand(state, 0, 'Gigante de Fuego');
    const card = await toHand(state, 0, 'Cambio de Elemento');
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card }).ok).toBe(false);
  });
});

// Answers every pending choice of player p with its first option (or slot).
const settle = (state, p, pick) => {
  let guard = 0;
  while (guard++ < 10) {
    const pending = viewFor(state, p).pendingTriggerChoice;
    if (!pending) return;
    if (pending.slots) applyAction(state, p, { type: 'RESOLVE_TRIGGER_CHOICE', slot: pending.slots[0] });
    else {
      // A step that takes several cards asks again until it has them all: send them together.
      let sent = [(pick && pick(pending)) || pending.options[0].instanceId];
      let res = applyAction(state, p, { type: 'RESOLVE_TRIGGER_CHOICE', targets: sent });
      while (res.reason === 'choose-target' && sent.length < pending.options.length) {
        sent = [...sent, res.options.find((o) => !sent.includes(o.instanceId)).instanceId];
        res = applyAction(state, p, { type: 'RESOLVE_TRIGGER_CHOICE', targets: sent });
      }
    }
    passAll(state);
  }
};

describe('Reina Arpía', () => {
  it('summoned: adds 2 "Arpía" with different names from the Mazo, then discards 1', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const a1 = await toDeckTop(state, 0, 'Arpía');
    const copy = await toDeckTop(state, 0, 'Arpía');
    const a2 = await toDeckTop(state, 0, 'Reina Arpía');
    const reina = await onField(state, 0, 'Reina Arpía');
    const hand = state.players[0].hand.length;
    const grave = state.players[0].graveyard.length;
    fireTrigger(state, 'onSummon', { instanceId: reina, controllerIndex: 0, cardId: monster(state, reina).cardId, kind: 'special' });
    passAll(state);
    settle(state, 0);
    expect(state.players[0].hand.length).toBe(hand + 2 - 1);
    expect(state.players[0].graveyard.length).toBe(grave + 1);
    const out = [a1, copy, a2].filter((id) => !state.players[0].deck.includes(id));
    expect(out).toHaveLength(2);
    expect(out).toContain(a2); // the two copies of "Arpía" can't come together
  });

  it('once per turn, special summons an "Arpía" from the Cementerio in attack position', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const reina = await onField(state, 0, 'Reina Arpía');
    const arpia = await toGraveyard(state, 0, 'Arpía');
    const res = applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'REINA_ARPIA_SUMMON', sourceInstanceId: reina, targets: [arpia] });
    expect(res.ok).toBe(true);
    passAll(state);
    settle(state, 0);
    expect(monster(state, arpia)).toMatchObject({ position: 'attack' });
    const again = await toGraveyard(state, 0, 'Arpía');
    expect(applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'REINA_ARPIA_SUMMON', sourceInstanceId: reina, targets: [again] }).ok).toBe(false);
  });

  it('no longer protects the other "Arpía" from being destroyed in battle', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    await onField(state, 0, 'Reina Arpía');
    const arpia = await onField(state, 0, 'Arpía');
    recomputeContinuous(state);
    expect(monster(state, arpia).cannotBeDestroyedByBattle).toBeFalsy();
  });
});

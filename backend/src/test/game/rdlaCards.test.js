// Third edition (RDLA, "Rugido de la Horda"): the cards added or changed for it.
const { connectDB, disconnectDB } = require('../../mongo/connection');
const { applyAction, viewFor } = require('../../game/engine');
const { fireTrigger, getEffectiveStats } = require('../../game/effectEngine');
const { seedCatalog, makeDuel, instance, toHand, onField, toPhase, passAll, monster } = require('./engineHelpers');
const { placeSupport } = require('../../game/zones');

beforeAll(async () => {
  await connectDB();
  await seedCatalog();
});

afterAll(async () => {
  await disconnectDB();
});

// An "Orco" of player p leaves the field as a sacrifice: the zone move plus the event a cost sends.
const sacrifice = (state, p, instanceId) => {
  const entry = monster(state, instanceId);
  const slots = state.players[p].field.monsters;
  slots[slots.indexOf(entry)] = null;
  state.players[p].graveyard.push(instanceId);
  require('../../game/zones').markSacrificed(state, entry.cardId);
  fireTrigger(state, 'sentToGraveyard', { instanceId, cardId: entry.cardId, ownerIndex: p, from: 'field', reason: 'cost', sacrificed: true });
};

const settle = (state, p) => {
  let guard = 0;
  while (guard++ < 10) {
    const pending = viewFor(state, p).pendingTriggerChoice;
    if (!pending) return;
    applyAction(state, p, pending.slots ? { type: 'RESOLVE_TRIGGER_CHOICE', slot: pending.slots[0] } : { type: 'RESOLVE_TRIGGER_CHOICE', targets: [pending.options[0].instanceId] });
    passAll(state);
  }
};

describe('Rabia de Sangre Verde', () => {
  it('cannot be activated until an "Orco" has been sacrificed this turn', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    state.players[0].pixelcoins = 5;
    placeSupport(state, await instance(1, 'Catedral de los Goblins'), 1, { faceDown: false });
    const card = await toHand(state, 0, 'Rabia de Sangre Verde');
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card }).ok).toBe(false);
  });

  it('destroys a Soporte of the opponent once an "Orco" was sacrificed', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    state.players[0].pixelcoins = 5;
    const orco = await onField(state, 0, 'Orco Guerrero');
    const catedral = placeSupport(state, await instance(1, 'Catedral de los Goblins'), 1, { faceDown: false }).instanceId;
    const card = await toHand(state, 0, 'Rabia de Sangre Verde');
    sacrifice(state, 0, orco);
    const res = applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card, targets: [catedral] });
    expect(res.ok).toBe(true);
    passAll(state);
    settle(state, 0);
    expect(state.players[1].graveyard).toContain(catedral);
    expect(state.players[0].pixelcoins).toBe(3);
  });
});

describe('Furia de la Horda', () => {
  it('gives every "Orco" +2 Atk until the end of the turn once an "Orco" was sacrificed', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    state.players[0].pixelcoins = 5;
    const fodder = await onField(state, 0, 'Orco Guerrero');
    const orco = await onField(state, 0, 'Orco Gladiador');
    const goblin = await onField(state, 0, 'Goblin Guardián');
    const card = await toHand(state, 0, 'Furia de la Horda');
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card }).ok).toBe(false);
    sacrifice(state, 0, fodder);
    const before = getEffectiveStats(monster(state, orco)).atk;
    const goblinBefore = getEffectiveStats(monster(state, goblin)).atk;
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card }).ok).toBe(true);
    passAll(state);
    settle(state, 0);
    expect(getEffectiveStats(monster(state, orco)).atk).toBe(before + 2);
    expect(getEffectiveStats(monster(state, goblin)).atk).toBe(goblinBefore);
  });
});

describe('Orco Gigante', () => {
  it('gains +2 Atk each time an "Orco" is sacrificed, and keeps it', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const gigante = await onField(state, 0, 'Orco Gigante');
    const a = await onField(state, 0, 'Orco Guerrero');
    const goblin = await onField(state, 0, 'Goblin Guardián');
    const base = getEffectiveStats(monster(state, gigante)).atk;
    sacrifice(state, 0, a);
    settle(state, 0);
    expect(getEffectiveStats(monster(state, gigante)).atk).toBe(base + 2);
    sacrifice(state, 0, goblin); // not an Orco
    settle(state, 0);
    expect(getEffectiveStats(monster(state, gigante)).atk).toBe(base + 2);
    state.turnNumber += 1; // a later turn: the gain stays
    expect(getEffectiveStats(monster(state, gigante)).atk).toBe(base + 2);
  });
});

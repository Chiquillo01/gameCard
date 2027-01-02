// SBE cards programmed from the final card list.
const { connectDB, disconnectDB } = require('../../mongo/connection');
const { applyAction, viewFor } = require('../../game/engine');
const { getEffectiveStats, recomputeContinuous, fireTrigger } = require('../../game/effectEngine');
const { placeSupport, placeMonster } = require('../../game/zones');
const { sendToGraveyard } = require('../../game/effects/fieldActions');
const { seedCatalog, makeDuel, instance, toHand, toDeckTop, toGraveyard, onField, toPhase, passAll, monster } = require('./engineHelpers');
const { placePending, actPicking } = require('./chainHelpers');
const { runBotTurn } = require('../../game/botAI');
const { isSpecialSummonOnly } = require('../../game/summonRules');
const cards = require('../../data/seed/cards_final.json');
const effects = require('../../data/seed/effects_final.json');
const products = require('../../data/seed/store_products_final.json');
const { registry: actions } = require('../../game/effects/actions');
const { registry: costs } = require('../../game/effects/costs');
const { registry: conditions } = require('../../game/effects/conditions');

beforeAll(async () => {
  await connectDB();
  await seedCatalog();
});

afterAll(async () => {
  await disconnectDB();
});

// Answers the pending choices (whoever they belong to) with `picks`, then the first option.
const answer = (state, picks = []) => {
  let guard = 0;
  let sent = [];
  let asked = null;
  while (guard++ < 20) {
    const pending = state.pendingTriggerChoices && state.pendingTriggerChoices[0];
    if (!pending) return;
    if (pending.kind === 'slot') { applyAction(state, pending.controllerIndex, { type: 'RESOLVE_TRIGGER_CHOICE', slot: pending.slots[0] }); sent = []; continue; }
    const p = pending.controllerIndex;
    const view = asked || viewFor(state, p).pendingTriggerChoice;
    const next = picks.find((id) => view.options.some((o) => o.instanceId === id) && !sent.includes(id)) || view.options[0].instanceId;
    sent = [...sent, next];
    const res = applyAction(state, p, { type: 'RESOLVE_TRIGGER_CHOICE', targets: sent });
    asked = res.reason === 'choose-target' ? res : null;
    if (res.reason !== 'choose-target') { sent = []; passAll(state); }
  }
};
const fusionOnField = async (state, p, name) => {
  const id = await instance(p, name);
  placeMonster(state, id, p, { position: 'attack' });
  return id;
};
const atk = (state, id) => getEffectiveStats(monster(state, id)).atk;
const def = (state, id) => getEffectiveStats(monster(state, id)).def;
const effect = (state, p, effectId, source, targets) => applyAction(state, p, { type: 'ACTIVATE_EFFECT', effectId, sourceInstanceId: source, ...(targets ? { targets } : {}) });
const destroy = (state, by, p, id) => sendToGraveyard({ state, controllerIndex: by, sourceInstanceId: null }, { entry: monster(state, id), ownerIndex: p });

describe('Hada del Bosque Oscuro and the cards that need her', () => {
  it('her player\'s other "Bosque Oscuro" monsters +2 Atk; Nuberu and Busgosu can be special summoned only while a Hada is on the field, whoever\'s', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const nuberu = await toHand(state, 0, 'Nuberu del Bosque Oscuro');
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: nuberu }).ok).toBe(false);
    const theirs = await onField(state, 1, 'Hada del Bosque Oscuro'); // "en el Campo": the rival's counts
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: nuberu }).ok).toBe(true);
    placePending(state);
    recomputeContinuous(state);
    expect(atk(state, nuberu)).toBe(3); // "tus otros monstruos": the rival's Hada gives it nothing
    const hada = await onField(state, 0, 'Hada del Bosque Oscuro');
    recomputeContinuous(state);
    expect(atk(state, nuberu)).toBe(3 + 2);
    expect(atk(state, hada)).toBe(10);
    expect(atk(state, theirs)).toBe(10);
  });

  it('when an Hada of either side leaves the field: draw 1 and 2 Píxel, twice per turn at most', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    await onField(state, 0, 'Hada del Bosque Oscuro');
    const pl = state.players[0];
    const [h, px] = [pl.hand.length, pl.pixelcoins];
    const theirs = await onField(state, 1, 'Xana del Bosque Oscuro');
    destroy(state, 0, 1, theirs);
    recomputeContinuous(state);
    expect(pl.hand.length).toBe(h + 1);
    for (let i = 0; i < 2; i++) {
      const xana = await onField(state, 0, 'Xana del Bosque Oscuro'); // an Hada
      destroy(state, 1, 0, xana);
      recomputeContinuous(state);
    }
    expect(pl.hand.length).toBe(h + 2);
    expect(pl.pixelcoins).toBe(px + 4);
  });

  it('when its player adds an Hada monster from the Mazo to the hand, destroys a monster and gains VP equal to its Atk', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    await onField(state, 0, 'Hada del Bosque Oscuro');
    const kraken = await onField(state, 1, 'Kraken');
    const krakenAtk = atk(state, kraken);
    const atalaya = await toDeckTop(state, 0, 'Atalaya del Bosque Oscuro'); // Hada
    const busgosu = await onField(state, 0, 'Busgosu del Bosque Oscuro');
    await toDeckTop(state, 0, 'Pantano del Bosque Oscuro');
    const vp = state.players[0].vp;
    // Sabio's search from the Mazo finds the Atalaya (Hada).
    const sabio = await fusionOnField(state, 0, 'Sabio del Bosque Oscuro');
    fireTrigger(state, 'onSummon', { instanceId: sabio, controllerIndex: 0, cardId: monster(state, sabio).cardId, kind: 'special' });
    answer(state, [atalaya, kraken]);
    expect(state.players[0].hand).toContain(atalaya);
    expect(monster(state, kraken)).toBeUndefined();
    expect(state.players[0].vp).toBe(vp + krakenAtk);
    expect(busgosu).toBeDefined();
  });
});

describe('El Bosque Oscuro', () => {
  it('on play: a "Bosque Oscuro" monster from the Mazo or Cementerio, then a discard; +2/+2 to them; Píxel at the end with the Hada', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const cuelebre = await toGraveyard(state, 0, 'Cuélebre del Bosque Oscuro');
    const bosque = await toHand(state, 0, 'El Bosque Oscuro');
    const filler = await toHand(state, 0, 'Slime');
    state.players[0].pixelcoins = 10;
    expect(actPicking(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: bosque }).ok).toBe(true);
    passAll(state);
    // The search (only the Cuélebre fits), then which card to discard.
    answer(state, [filler]);
    expect(state.players[0].hand).toContain(cuelebre);
    expect(state.players[0].field.territory).toMatchObject({ instanceId: bosque });
    expect(effect(state, 0, 'EL_BOSQUE_OSCURO_ON_PLAY', bosque).ok).toBe(false);
    const xana = await onField(state, 0, 'Xana del Bosque Oscuro');
    recomputeContinuous(state);
    expect(atk(state, xana)).toBe(2 + 2);
    expect(def(state, xana)).toBe(3 + 2);
    // Its destroy needs the Hada.
    const kraken = await onField(state, 1, 'Kraken');
    expect(effect(state, 0, 'EL_BOSQUE_OSCURO_DESTROY', bosque, [kraken]).ok).toBe(false);
    await onField(state, 0, 'Hada del Bosque Oscuro');
    expect(effect(state, 0, 'EL_BOSQUE_OSCURO_DESTROY', bosque, [kraken]).ok).toBe(true);
    passAll(state);
    expect(monster(state, kraken)).toBeUndefined();
    const px = state.players[0].pixelcoins;
    fireTrigger(state, 'phase', { timing: 'endPhase' });
    expect(state.players[0].pixelcoins).toBe(px + 1);
  });
});

describe('Cuélebre / Nuberu / Xana / Atalaya / Busgosu', () => {
  it('Cuélebre, sent to the Cementerio, summons a "Bosque Oscuro" from the hand; Nuberu, one from the Cementerio', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const cuelebre = await onField(state, 0, 'Cuélebre del Bosque Oscuro');
    const xana = await toHand(state, 0, 'Xana del Bosque Oscuro');
    destroy(state, 1, 0, cuelebre);
    answer(state);
    expect(monster(state, xana)).toBeDefined();
    const nuberu = await onField(state, 0, 'Nuberu del Bosque Oscuro');
    destroy(state, 1, 0, nuberu);
    answer(state, [cuelebre]);
    expect(monster(state, cuelebre)).toBeDefined();
  });

  it('Xana sends a "Bosque Oscuro" from the Mazo to the Cementerio; with the Hada, turns a face-up monster face-down', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const target = await toDeckTop(state, 0, 'Cuélebre del Bosque Oscuro');
    const xana = await toHand(state, 0, 'Xana del Bosque Oscuro');
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: xana, position: 'attack' }).ok).toBe(true);
    answer(state, [target]);
    expect(state.players[0].graveyard).toContain(target);
    const kraken = await onField(state, 1, 'Kraken');
    await onField(state, 0, 'Hada del Bosque Oscuro');
    expect(effect(state, 0, 'XANA_BO_QUICK_FLIP', xana, [kraken]).ok).toBe(true);
    passAll(state);
    expect(monster(state, kraken)).toMatchObject({ position: 'defense', faceDown: true });
  });

  it('Busgosu searches a "Bosque Oscuro" Soporte once per turn', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const busgosu = await onField(state, 0, 'Busgosu del Bosque Oscuro');
    const pantano = await toDeckTop(state, 0, 'Pantano del Bosque Oscuro');
    expect(effect(state, 0, 'BUSGOSU_BO_SEARCH', busgosu, [pantano]).ok).toBe(true);
    passAll(state);
    answer(state, [pantano]);
    expect(state.players[0].hand).toContain(pantano);
    expect(effect(state, 0, 'BUSGOSU_BO_SEARCH', busgosu).ok).toBe(false);
  });

  it('Atalaya, with the Hada, compiles a "Bosque Oscuro" with materials from the hand', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const atalaya = await onField(state, 0, 'Atalaya del Bosque Oscuro');
    await onField(state, 0, 'Hada del Bosque Oscuro');
    const buho = await instance(0, 'Búho del bosque oscuro');
    state.players[0].extra.push(buho);
    const m = await toHand(state, 0, 'Cuélebre del Bosque Oscuro');
    expect(effect(state, 0, 'ATALAYA_BO_QUICK_COMPILE', atalaya, [buho]).ok).toBe(true);
    passAll(state);
    answer(state);
    expect(monster(state, buho)).toBeDefined();
    expect(monster(state, buho).materials.length).toBe(2);
    expect(m).toBeDefined();
  });
});

describe('Búho / Sabio / Guardián', () => {
  it('Búho, exiled from the Cementerio, returns up to 3 "Bosque Oscuro" to the Mazo', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const buho = await toGraveyard(state, 0, 'Búho del bosque oscuro');
    const a = await toGraveyard(state, 0, 'Cuélebre del Bosque Oscuro');
    const b = await toGraveyard(state, 0, 'Xana del Bosque Oscuro');
    expect(effect(state, 0, 'BUHO_BO_GY_RETURN', buho, [a, b, 'done:0']).ok).toBe(true);
    passAll(state);
    expect(state.players[0].banished).toContain(buho);
    expect(state.players[0].deck).toEqual(expect.arrayContaining([a, b]));
  });

  it('Guardián sends up to 2 "Bosque Oscuro" from the Mazo / Mazo-C and gets 1 Píxel each; destroys a card of its own field', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const guardian = await fusionOnField(state, 0, 'Guardián del Bosque Oscuro');
    const a = await toDeckTop(state, 0, 'Xana del Bosque Oscuro');
    const sabio = await instance(0, 'Sabio del Bosque Oscuro');
    state.players[0].extra.push(sabio);
    const px = state.players[0].pixelcoins;
    fireTrigger(state, 'onSummon', { instanceId: guardian, controllerIndex: 0, cardId: monster(state, guardian).cardId, kind: 'special' });
    answer(state, [a, sabio]);
    expect(state.players[0].graveyard).toEqual(expect.arrayContaining([a, sabio]));
    expect(state.players[0].pixelcoins).toBe(px + 2);
    const mine = await onField(state, 0, 'Slime');
    expect(effect(state, 0, 'GUARDIAN_BO_DESTROY', guardian, [mine]).ok).toBe(true);
    passAll(state);
    expect(monster(state, mine)).toBeUndefined();
  });
});

describe('Pantano / Pétalos de Rosa / Raíz Centenaria', () => {
  it('Pantano shuffles a "Bosque Oscuro" from the Exilio into the Mazo, once per turn, and draws nothing', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const pantano = await instance(0, 'Pantano del Bosque Oscuro');
    placeSupport(state, pantano, 0, { faceDown: false });
    const xana = await instance(0, 'Xana del Bosque Oscuro');
    state.players[0].banished.push(xana);
    const hand = state.players[0].hand.length;
    expect(effect(state, 0, 'PANTANO_BO_RECYCLE', pantano, [xana]).ok).toBe(true);
    passAll(state);
    expect(state.players[0].banished).not.toContain(xana);
    expect(state.players[0].deck).toContain(xana);
    expect(state.players[0].hand.length).toBe(hand);
  });

  it('Pétalos de Rosa: a petal per rival summon, +1 Atk each to the equipped monster; Raíz Centenaria: +1 Vida per root', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const ent = await onField(state, 0, 'Ent');
    const petalos = await toHand(state, 0, 'Pétalos de Rosa');
    const raiz = await toHand(state, 0, 'Raíz Centenaria');
    state.players[0].pixelcoins = 10;
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: petalos }).ok).toBe(true);
    passAll(state);
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: raiz }).ok).toBe(true);
    passAll(state);
    const [a0, d0] = [atk(state, ent), def(state, ent)];
    toPhase(state, 'main1', 1);
    expect(applyAction(state, 1, { type: 'NORMAL_SUMMON', instanceId: await toHand(state, 1, 'Slime'), position: 'attack' }).ok).toBe(true);
    answer(state);
    recomputeContinuous(state);
    expect(atk(state, ent)).toBe(a0 + 1);
    expect(def(state, ent)).toBe(d0 + 1);
  });
});

describe('Raiz Asfixiante', () => {
  it('equipped to a rival monster: it can\'t attack nor activate its effects', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const ent = await onField(state, 1, 'Ent');
    const raiz = await toHand(state, 0, 'Raiz Asfixiante');
    state.players[0].pixelcoins = 10;
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: raiz, targets: [ent] }).ok).toBe(true);
    passAll(state);
    toPhase(state, 'main1', 1);
    expect(effect(state, 1, 'ENT_SEARCH_PLANTA', ent).ok).toBe(false);
    toPhase(state, 'battle', 1);
    expect(applyAction(state, 1, { type: 'DECLARE_ATTACK', attackerInstanceId: ent, targetInstanceId: null })).toMatchObject({ ok: false });
  });
});

describe('Extensor de Vida / El poder de las plantas', () => {
  it('Extensor de Vida: only controlling an Hada, +6 VP; from the Cementerio, +6 more only while the rival has more VP', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const card = await toHand(state, 0, 'Extensor de Vida');
    state.players[0].pixelcoins = 10;
    const vp = state.players[0].vp;
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card }).ok).toBe(false);
    await onField(state, 0, 'Valkiria');
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card }).ok).toBe(true);
    passAll(state);
    expect(state.players[0].vp).toBe(vp + 6);
    state.graveyardTurn = {};
    expect(effect(state, 0, 'EXTENSOR_VIDA_GY', card).ok).toBe(false);
    state.players[1].vp = state.players[0].vp + 1;
    expect(effect(state, 0, 'EXTENSOR_VIDA_GY', card).ok).toBe(true);
    passAll(state);
    expect(state.players[0].vp).toBe(vp + 12);
  });

  it('El poder de las plantas: sacrifice any monster, Píxel = half its level, rounded down', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const ent = await onField(state, 0, 'Ent'); // Nivel 5
    const card = await toHand(state, 0, 'El poder de las plantas');
    const px = state.players[0].pixelcoins;
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card, targets: [ent] }).ok).toBe(true);
    passAll(state);
    expect(state.players[0].graveyard).toContain(ent);
    expect(state.players[0].pixelcoins).toBe(px + 2);
    const orco = await onField(state, 0, 'Orco Guerrero'); // not a Planta
    const again = await toHand(state, 0, 'El poder de las plantas');
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: again, targets: [orco] }).ok).toBe(true);
  });

  it('El poder de las plantas: a sacrificed Token has no level, so it gives no Píxel (and no error)', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const token = 'token:Ficha Sombra:t1';
    const slot = state.players[0].field.monsters.findIndex((m) => !m);
    state.players[0].field.monsters[slot] = { instanceId: token, cardId: null, isToken: true, tokenDef: { name: 'Ficha Sombra', atk: 1, def: 1 }, position: 'attack', faceDown: false, baseAtk: 1, baseDef: 1, summonedTurn: 0, equips: [], counters: {} };
    const card = await toHand(state, 0, 'El poder de las plantas');
    const px = state.players[0].pixelcoins;
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card, targets: [token] }).ok).toBe(true);
    passAll(state);
    expect(monster(state, token)).toBeUndefined();
    expect(state.players[0].pixelcoins).toBe(px);
  });

  it('Orco Gladiador: a sacrificed Token is not an Orco (and no error)', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const gladiador = await onField(state, 0, 'Orco Gladiador');
    const token = 'token:Ficha Sombra:t2';
    const slot = state.players[0].field.monsters.findIndex((m) => !m);
    state.players[0].field.monsters[slot] = { instanceId: token, cardId: null, isToken: true, tokenDef: { name: 'Ficha Sombra', atk: 1, def: 1 }, position: 'attack', faceDown: false, baseAtk: 1, baseDef: 1, summonedTurn: 0, equips: [], counters: {} };
    const atk = getEffectiveStats(monster(state, gladiador)).atk;
    const effectId = cards.find((c) => c.name === 'Orco Gladiador').effectCodes.find((id) => JSON.stringify(effects.find((e) => e._id === id)).includes('costCardFamily'));
    expect(effect(state, 0, effectId, gladiador, [token]).ok).toBe(true);
    passAll(state);
    expect(monster(state, token)).toBeUndefined();
    expect(getEffectiveStats(monster(state, gladiador)).atk).toBe(atk);
  });
});

describe('Otyugh / Tarasca', () => {
  it('Otyugh: at the end of the turn the rival\'s monsters lose 1 Vida for good; at 0 they stay, at -1 they are destroyed', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const end = () => { fireTrigger(state, 'phase', { timing: 'endPhase' }); recomputeContinuous(state); };
    const otyugh = await onField(state, 0, 'Otyugh');
    const mine = await onField(state, 0, 'Ent');
    const theirs = await onField(state, 1, 'Ent');
    monster(state, theirs).baseDef = 1;
    end();
    expect(def(state, theirs)).toBe(0);
    expect(monster(state, theirs)).toBeDefined();
    expect([def(state, otyugh), def(state, mine)]).toEqual([3, 4]); // its own side loses nothing
    end();
    expect(monster(state, theirs)).toBeUndefined();
  });

  it('Otyugh with Mantícora: the Vida lost counts twice', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    await onField(state, 0, 'Otyugh');
    await onField(state, 0, 'Mantícora');
    const theirs = await onField(state, 1, 'Ent'); // Vida 4
    const end = () => { fireTrigger(state, 'phase', { timing: 'endPhase' }); recomputeContinuous(state); };
    end();
    expect(def(state, theirs)).toBe(2);
    end();
    expect(def(state, theirs)).toBe(0);
    end();
    expect(monster(state, theirs)).toBeUndefined();
  });

  it('Tarasca destroys every monster with less Atk and gains 1 Atk per one, for good', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const tarasca = await fusionOnField(state, 0, 'Tarasca, el Titán del Reino');
    const a = await onField(state, 1, 'Slime');
    const b = await onField(state, 0, 'Ent');
    const strong = await onField(state, 1, 'Hada del Bosque Oscuro'); // Atk 10
    const base = atk(state, tarasca);
    expect(effect(state, 0, 'TARASCA_DESTROY_WEAKER', tarasca).ok).toBe(true);
    passAll(state);
    recomputeContinuous(state);
    expect(monster(state, a)).toBeUndefined();
    expect(monster(state, b)).toBeUndefined();
    expect(monster(state, strong)).toBeDefined();
    expect(atk(state, tarasca)).toBe(base + 2);
  });
});

describe('The SBE edition', () => {
  const sbe = cards.filter((c) => c.expansion === 'SBE').sort((a, b) => a.number - b.number);

  it('has its 30 cards, 151 to 180, 12/10/6/2 by rarity, and a 6-card chest', () => {
    expect(sbe.map((c) => c.number)).toEqual(Array.from({ length: 30 }, (_, i) => 151 + i));
    expect(['common', 'rare', 'epic', 'legendary'].map((r) => sbe.filter((c) => c.rarity === r).length)).toEqual([12, 10, 6, 2]);
    const chest = products.find((p) => p.expansion === 'SBE');
    expect(chest.reward.cards).toBe(6);
    expect(chest.dropTable.map((d) => d.count)).toEqual([3, 2, 1]);
  });

  it('every card has effects, made only of steps the engine knows; only Ankheg is "solo invocación especial"', () => {
    sbe.forEach((c) => {
      expect([c.name, c.effectCodes.length > 0]).toEqual([c.name, true]);
      c.effectCodes.forEach((id) => {
        const e = effects.find((x) => x._id === id);
        expect([id, !!e]).toEqual([id, true]);
        if (e.type !== 'summon_rule') e.actions.forEach((a) => expect([id, a.fn, typeof actions[a.fn]]).toEqual([id, a.fn, 'function']));
        (e.conditions || []).forEach((x) => expect([id, x.fn, typeof conditions[x.fn]]).toEqual([id, x.fn, 'function']));
        if (e.cost) expect([id, typeof costs[e.cost.fn]]).toEqual([id, 'function']);
      });
    });
    expect(sbe.filter((c) => c.category === 'monster' && isSpecialSummonOnly(c)).map((c) => c.name)).toEqual(['Ankheg']);
  });
});

describe('Nuberu del Bosque Oscuro, with no limit per turn', () => {
  it('two of them bring each other back every time, one step per destruction, never itself', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const a = await onField(state, 0, 'Nuberu del Bosque Oscuro');
    const b = await toGraveyard(state, 0, 'Nuberu del Bosque Oscuro');
    let [up, down] = [a, b];
    for (let i = 0; i < 30; i++) {
      destroy(state, 1, 0, up);
      answer(state);
      expect(state.pendingTriggerChoices || []).toHaveLength(0);
      expect(monster(state, down)).toBeDefined();
      expect(state.players[0].graveyard).toContain(up);
      [up, down] = [down, up];
    }
  });

  it('alone in the Cementerio, it summons nothing', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const a = await onField(state, 0, 'Nuberu del Bosque Oscuro');
    destroy(state, 1, 0, a);
    answer(state);
    expect(state.players[0].graveyard).toContain(a);
  });

  it('the bot ends its turn with two of them and a way to destroy its own cards', async () => {
    const state = await makeDuel();
    await onField(state, 1, 'Nuberu del Bosque Oscuro');
    await toGraveyard(state, 1, 'Nuberu del Bosque Oscuro');
    await fusionOnField(state, 1, 'Guardián del Bosque Oscuro');
    await toHand(state, 1, 'El poder de las plantas');
    await toHand(state, 1, 'El poder de las plantas');
    toPhase(state, 'main1', 1);
    let turns = 0;
    while (state.status === 'active' && (state.turnPlayer === 1 || state.chain.length) && turns++ < 40) {
      runBotTurn(state, 1);
      if (state.chain.length && state.priorityPlayer === 0) applyAction(state, 0, { type: 'PASS_CHAIN' });
    }
    expect(turns).toBeLessThan(40);
  }, 60000);
});

describe('Ankheg', () => {
  it('is special summoned sacrificing 3 Insectos, and only so', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const ankheg = await toHand(state, 0, 'Ankheg');
    await onField(state, 0, 'Cucaracha de Combate');
    await onField(state, 0, 'Araña de Fase');
    await onField(state, 0, 'Ent');
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: ankheg }).ok).toBe(false);
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: ankheg }).ok).toBe(false);
    expect(state.players[0].graveyard).toHaveLength(0);
    await onField(state, 0, 'Cucaracha de Combate');
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: ankheg }).ok).toBe(true);
    placePending(state);
    expect(monster(state, ankheg)).toBeDefined();
    expect(state.players[0].graveyard).toHaveLength(3);
  });

  it('once per turn makes the zone its player picks unusable, for as long as it stays on the field', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const ankheg = await onField(state, 0, 'Ankheg');
    const ask = effect(state, 0, 'ANKHEG_INTOXICATE_ZONE', ankheg);
    expect(ask).toMatchObject({ ok: false, reason: 'choose-target' });
    expect(ask.options.map((o) => o.name)).toEqual(expect.arrayContaining(['Zona de Monstruo 1 tuya', 'Zona de Soporte 1 del rival']));
    expect(effect(state, 0, 'ANKHEG_INTOXICATE_ZONE', ankheg, ['zone:1:monsters:2']).ok).toBe(true);
    passAll(state);
    expect(effect(state, 0, 'ANKHEG_INTOXICATE_ZONE', ankheg, ['zone:1:monsters:3']).ok).toBe(false);
    toPhase(state, 'main1', 1);
    const slime = await toHand(state, 1, 'Slime');
    const summon = () => applyAction(state, 1, { type: 'NORMAL_SUMMON', instanceId: slime, position: 'attack', slot: 2 });
    summon();
    expect(state.players[1].field.monsters[2]).toBeNull();
    destroy(state, 1, 0, ankheg);
    recomputeContinuous(state);
    expect(state.players[1].corrosion).toHaveLength(0);
  });
});

describe('Insecto Buscador / Cactus Violento / Espora Venenosa / Carnívoras', () => {
  it('Insecto Buscador, sent from the Campo, searches an Insecto of Nivel 5 or less', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const buscador = await onField(state, 0, 'Insecto Buscador');
    await toDeckTop(state, 0, 'Ankheg'); // Nivel 7
    const cucaracha = await toDeckTop(state, 0, 'Cucaracha de Combate');
    destroy(state, 1, 0, buscador);
    answer(state);
    expect(state.players[0].hand).toEqual([cucaracha]);
  });

  it('Cactus Violento destroys a Soporte when summoned, not once per turn', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const pantano = await instance(1, 'Pantano del Bosque Oscuro');
    placeSupport(state, pantano, 1, { faceDown: false });
    const cactus = await toHand(state, 0, 'Cactus Violento');
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: cactus, position: 'attack' }).ok).toBe(true);
    answer(state, [pantano]);
    expect(state.players[1].graveyard).toContain(pantano);
    expect(effect(state, 0, 'CACTUS_VIOLENTO_DESTROY_SUPPORT', cactus).ok).toBe(false);
  });

  it('Espora Venenosa: the owner of the poisoned monster loses the 2 VP, even its own player', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const espora = await onField(state, 0, 'Espora Venenosa');
    const ent = await onField(state, 0, 'Ent');
    const [mine, theirs] = state.players.map((p) => p.vp);
    fireTrigger(state, 'flipped', { instanceId: espora, cardId: espora.split(':')[1], controllerIndex: 0 });
    answer(state, [ent]);
    expect(state.players.map((p) => p.vp)).toEqual([mine - 2, theirs]);
  });

  it('Carnívora Come Hombres only equips monsters of Nivel 4 or less; Bestia-Moss gains +2 Atk per equip', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const carnivora = await onField(state, 0, 'Carnívora Come Hombres');
    const slime = await onField(state, 1, 'Slime');
    const hada = await onField(state, 1, 'Hada del Bosque Oscuro'); // Nivel 8
    expect(effect(state, 0, 'CARNIVORA_STEAL_EQUIP', carnivora).options.map((o) => o.instanceId)).toEqual([slime]);
    const moss = await fusionOnField(state, 0, 'Carnívora Bestia-Moss');
    expect(effect(state, 0, 'CARNIVORA_BESTIAMOSS_EQUIP_MONSTER', moss, [hada]).ok).toBe(true);
    passAll(state);
    answer(state);
    recomputeContinuous(state);
    expect(monster(state, hada)).toBeUndefined();
    expect(atk(state, moss)).toBe(4 + 2);
  });
});

describe('Lamprea del Bosque Oscuro', () => {
  const LAMPREA = 'Lamprea del Bosque Oscuro';

  it('when summoned, the rival\'s picked monster loses 2 Atk for good and its player gains 2 VP', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const ent = await onField(state, 1, 'Ent');
    const orco = await onField(state, 1, 'Orco Guerrero');
    const own = await onField(state, 0, 'Slime');
    const before = atk(state, orco);
    const vp = state.players[0].vp;
    const lamprea = await toHand(state, 0, LAMPREA);
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: lamprea, position: 'attack' }).ok).toBe(true);
    expect(viewFor(state, 0).pendingTriggerChoice.options.map((o) => o.instanceId).sort()).toEqual([ent, orco].sort());
    answer(state, [orco]);
    expect(atk(state, orco)).toBe(before - 2);
    expect(state.players[0].vp).toBe(vp + 2);
    expect(monster(state, own).permBuff).toBeUndefined();
    toPhase(state, 'main1', 1);
    recomputeContinuous(state);
    expect(atk(state, orco)).toBe(before - 2);
  });

  it('with no monster on the rival\'s Campo nothing happens', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const own = await onField(state, 0, 'Kraken');
    const [before, vp] = [atk(state, own), state.players[0].vp];
    const lamprea = await toHand(state, 0, LAMPREA);
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: lamprea, position: 'attack' }).ok).toBe(true);
    answer(state);
    recomputeContinuous(state);
    expect(state.players[0].vp).toBe(vp);
    expect([atk(state, own), atk(state, lamprea)]).toEqual([before, 3]);
  });

  it('Nuberu brings it back from the Cementerio, and its effect happens again', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const nuberu = await onField(state, 0, 'Nuberu del Bosque Oscuro');
    const lamprea = await toGraveyard(state, 0, LAMPREA);
    const orco = await onField(state, 1, 'Orco Guerrero');
    const [before, vp] = [atk(state, orco), state.players[0].vp];
    destroy(state, 1, 0, nuberu);
    answer(state, [lamprea, orco]);
    expect(monster(state, lamprea)).toBeDefined();
    expect(atk(state, orco)).toBe(before - 2);
    expect(state.players[0].vp).toBe(vp + 2);
  });

  it('is found by the cards that search a "Bosque Oscuro" monster', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const lamprea = await toDeckTop(state, 0, LAMPREA);
    const atalaya = await toHand(state, 0, 'Atalaya del Bosque Oscuro');
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: atalaya, position: 'attack' }).ok).toBe(true);
    answer(state, [lamprea]);
    expect(state.players[0].hand).toContain(lamprea);
  });
});

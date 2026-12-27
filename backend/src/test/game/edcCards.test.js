// EdC cards programmed from the final card list, plus the fixes to the ones that had an effect.
const { connectDB, disconnectDB } = require('../../mongo/connection');
const { applyAction, viewFor } = require('../../game/engine');
const { fireTrigger, fireMaterialTriggers, recomputeContinuous } = require('../../game/effectEngine');
const { placeSupport } = require('../../game/zones');
const { isSpecialSummonOnly } = require('../../game/summonRules');
const { hasStatus } = require('../../game/statuses');
const { sendToGraveyard } = require('../../game/effects/fieldActions');
const { seedCatalog, makeDuel, instance, toHand, toDeckTop, toGraveyard, onField, toPhase, passAll, monster, idOf } = require('./engineHelpers');
const { placePending, actPicking } = require('./chainHelpers');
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

// Answers every pending choice (of either player) with the option `pick` prefers (or the first),
// resending the picks so far while the same choice still asks for more.
const resolveChoices = (state, pick = () => null) => {
  let guard = 0;
  let picks = [];
  let ask = null;
  while (guard++ < 20) {
    const pending = state.pendingTriggerChoices && state.pendingTriggerChoices[0];
    if (!pending) break;
    if (pending.kind === 'slot') { placePending(state); picks = []; ask = null; continue; }
    const p = pending.controllerIndex;
    const view = ask || viewFor(state, p).pendingTriggerChoice;
    picks.push(pick(view) || view.options[0].instanceId);
    const res = applyAction(state, p, { type: 'RESOLVE_TRIGGER_CHOICE', targets: picks });
    if (res.reason === 'choose-target') { ask = res; continue; }
    picks = [];
    ask = null;
    passAll(state);
  }
};
const fieldEntry = (state, p, id) => state.players[p].field.monsters.find((m) => m && m.instanceId === id);
// Destroys a monster with the effect of `sourceId` (null: no card).
const destroyBy = (state, by, p, id, sourceId = null) => sendToGraveyard({ state, controllerIndex: by, sourceInstanceId: sourceId }, { entry: fieldEntry(state, p, id), ownerIndex: p });

describe('Beholder', () => {
  it('can only be special summoned, while its controller has a Demonio', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const beholder = await toHand(state, 0, 'Beholder');
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: beholder })).toMatchObject({ ok: false, reason: 'special-summon-only' });
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: beholder }).ok).toBe(false);
    await onField(state, 0, 'Rey Demonio');
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: beholder }).ok).toBe(false);
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: beholder }).ok).toBe(true);
  });

  it('the rival picks the penalty — sacrifice, exile from the Cementerio or discard — and the card', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    await onField(state, 0, 'Rey Demonio');
    const a = await onField(state, 1, 'Slime');
    const b = await onField(state, 1, 'Kraken');
    await toGraveyard(state, 1, 'Slime');
    state.players[1].hand = [];
    await toHand(state, 1, 'Slime');
    const beholder = await toHand(state, 0, 'Beholder');
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: beholder }).ok).toBe(true);
    expect(applyAction(state, 0, { type: 'RESOLVE_TRIGGER_CHOICE', targets: ['position:attack'] }).ok).toBe(true);
    const pending = viewFor(state, 1).pendingTriggerChoice;
    expect(pending.options.map((o) => o.name)).toEqual(['Sacrifica 1 monstruo.', 'Exilia 1 carta de su Cementerio.', 'Descarta 1 carta.']);
    expect(viewFor(state, 0).pendingTriggerChoice).toBeNull();
    expect(applyAction(state, 1, { type: 'RESOLVE_TRIGGER_CHOICE', targets: ['choice:0'] }).ok).toBe(true);
    expect(viewFor(state, 1).pendingTriggerChoice.options.map((o) => o.instanceId).sort()).toEqual([a, b].sort());
    expect(applyAction(state, 1, { type: 'RESOLVE_TRIGGER_CHOICE', targets: [b] }).ok).toBe(true);
    expect(state.players[1].graveyard).toContain(b);
    expect(monster(state, a)).toBeDefined();
  });

  it('with only one penalty possible, it just happens', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    await onField(state, 0, 'Rey Demonio');
    state.players[1].hand = [];
    const only = await toHand(state, 1, 'Slime');
    const beholder = await toHand(state, 0, 'Beholder');
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: beholder }).ok).toBe(true);
    expect(applyAction(state, 0, { type: 'RESOLVE_TRIGGER_CHOICE', targets: ['position:attack'] }).ok).toBe(true);
    expect(state.players[1].graveyard).toContain(only);
  });
});

describe('Herida Sangrante', () => {
  it('destroys a monster and its player gains VP equal to its Atk, with no ceiling', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const kraken = await onField(state, 1, 'Kraken');
    const atk = require('../../game/effectEngine').getEffectiveStats(monster(state, kraken)).atk;
    const card = await toHand(state, 0, 'Herida Sangrante');
    state.players[0].pixelcoins = 10;
    const vp = state.players[0].vp; // the starting VP: "gana" goes over them
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card, targets: [kraken] }).ok).toBe(true);
    passAll(state);
    expect(monster(state, kraken)).toBeUndefined();
    expect(state.players[0].vp).toBe(vp + atk);
  });
});

describe('Caballo de Paja', () => {
  it('gives the rival a 0/0 Flor monster', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const card = await toHand(state, 0, 'Caballo de Paja');
    state.players[0].pixelcoins = 5;
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card }).ok).toBe(true);
    passAll(state);
    resolveChoices(state);
    const horse = state.players[1].field.monsters.find((m) => m && m.isToken);
    expect(horse).toMatchObject({ tokenDef: { name: 'Caballo de Paja', family: 'Planta', breed: 'Flor', level: 2 }, baseAtk: 0, baseDef: 0 });
    expect(state.players[0].field.monsters.some((m) => m && m.isToken)).toBe(false);
  });
});

describe('Cáliz de Sangre', () => {
  it('searches an Inmortal; from the Cementerio (not the turn it was activated) +5 VP per Inmortal', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const vampiro = await toDeckTop(state, 0, 'Vampiro');
    const caliz = await toHand(state, 0, 'Cáliz de Sangre');
    state.players[0].vp = 60;
    expect(actPicking(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: caliz }).ok).toBe(true);
    passAll(state);
    resolveChoices(state, (p) => (p.options.find((o) => o.instanceId === vampiro) || {}).instanceId);
    expect(state.players[0].hand).toContain(vampiro);
    expect(state.players[0].graveyard).toContain(caliz);

    const gy = () => applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'CALIZ_SANGRE_GY_VP', sourceInstanceId: caliz });
    expect(gy().ok).toBe(false);
    state.activationsThisTurn.turn = state.turnNumber - 1; // it was activated last turn
    state.graveyardTurn[caliz] = state.turnNumber - 1;
    await onField(state, 0, 'Vampiro');
    await onField(state, 0, 'Vampiresa');
    const vp = state.players[0].vp;
    expect(gy().ok).toBe(true);
    passAll(state);
    expect(state.players[0].vp).toBe(vp + 10);
    expect(state.players[0].banished).toContain(caliz);
  });
});

describe('Compilaciones Héroe', () => {
  it('Frío Polar takes a monster of Hielo or of Agua, and Fénix one of Fuego, wherever the compiling allows', () => {
    const recipe = (n) => cards.find((x) => x.name === n).activationCost.args.materials;
    expect(recipe('Héroe Frío Polar')[1]).toEqual({ attributeIn: ['Hielo', 'Agua'], count: 1 });
    ['Héroe Fénix', 'Héroe Frío Polar', 'Héroe Berserker', 'Héroe del Caos', 'Héroe de la Esperanza']
      .forEach((n) => recipe(n).forEach((req) => expect(req.zone).toBeUndefined()));
  });

  it('Héroe de la Esperanza can be destroyed by effects', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const esperanza = await onField(state, 0, 'Héroe de la Esperanza');
    recomputeContinuous(state);
    destroyBy(state, 1, 0, esperanza);
    expect(monster(state, esperanza)).toBeUndefined();
  });
});

describe('Rule: a monster is special summoned by its own method once per turn and name', () => {
  const summon = (state, id) => applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: id });

  it('a second copy waits for the next turn; another name does not', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    await onField(state, 0, 'Héroe Montado');
    const first = await toHand(state, 0, 'Héroe Silencioso');
    const second = await toHand(state, 0, 'Héroe Silencioso');
    const other = await toHand(state, 0, 'Héroe Corrupto');
    expect(summon(state, first).ok).toBe(true);
    resolveChoices(state);
    passAll(state);
    expect(viewFor(state, 0).players[0].hand.find((x) => x.instanceId === second).specialSummonAvailable).toBe(false);
    expect(summon(state, second)).toMatchObject({ ok: false, reason: 'own-summon-used' });
    expect(summon(state, other).ok).toBe(true);
    resolveChoices(state);
    passAll(state);
    toPhase(state, 'end', 0);
    toPhase(state, 'main1', 1);
    toPhase(state, 'main1', 0);
    expect(summon(state, second).ok).toBe(true);
  });

  it('a refused summon does not use it up', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const id = await toHand(state, 0, 'Héroe Silencioso');
    expect(summon(state, id).ok).toBe(false); // no other Héroe yet
    await onField(state, 0, 'Héroe Montado');
    expect(summon(state, id).ok).toBe(true);
  });
});

describe('Héroe Frío Polar', () => {
  it('sent from the Campo to the Cementerio, freezes a monster', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const polar = await instance(0, 'Héroe Frío Polar');
    require('../../game/zones').placeMonster(state, polar, 0, { position: 'attack' });
    const kraken = await onField(state, 1, 'Kraken');
    destroyBy(state, 1, 0, polar);
    resolveChoices(state);
    expect(hasStatus(state, kraken, 'Congelado')).toBe(true);
  });
});

describe('Venganza de los Héroes', () => {
  it('answers a rival\'s effect by compiling a Héroe with materials from the Cementerio and the Exilio', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 1);
    const venganza = await instance(0, 'Venganza de los Héroes');
    placeSupport(state, venganza, 0, { faceDown: true });
    state.players[0].field.support.find((s) => s && s.instanceId === venganza).setTurn = state.turnNumber - 1;
    state.players[0].pixelcoins = 5;
    const berserker = await instance(0, 'Héroe Berserker');
    state.players[0].extra.push(berserker);
    const m1 = await toGraveyard(state, 0, 'Héroe Silencioso');
    const m2 = await instance(0, 'Héroe Montado');
    state.players[0].banished.push(m2);
    const caballo = await toHand(state, 1, 'Caballo de Paja');
    state.players[1].pixelcoins = 5;
    expect(applyAction(state, 1, { type: 'ACTIVATE_SUPPORT', instanceId: caballo }).ok).toBe(true);
    expect(actPicking(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'VENGANZA_HEROES_COMPILE', sourceInstanceId: venganza }).ok).toBe(true);
    passAll(state);
    resolveChoices(state);
    expect(monster(state, berserker)).toBeDefined();
    expect(monster(state, berserker).materials.sort()).toEqual([m1, m2].sort());
  });

  // Venganza activated against a rival's effect with `extra` in the Mazo-C, up to the materials' pick.
  async function revenge(state, extra) {
    toPhase(state, 'main1', 1);
    const venganza = await instance(0, 'Venganza de los Héroes');
    placeSupport(state, venganza, 0, { faceDown: true });
    state.players[0].field.support.find((s) => s && s.instanceId === venganza).setTurn = state.turnNumber - 1;
    const compiled = await instance(0, extra);
    state.players[0].extra.push(compiled);
    const caballo = await toHand(state, 1, 'Caballo de Paja');
    expect(applyAction(state, 1, { type: 'ACTIVATE_SUPPORT', instanceId: caballo }).ok).toBe(true);
    expect(actPicking(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'VENGANZA_HEROES_COMPILE', sourceInstanceId: venganza }).ok).toBe(true);
    passAll(state);
    return compiled;
  }
  const pick = (state, targets) => applyAction(state, 0, { type: 'RESOLVE_TRIGGER_CHOICE', targets });

  it('its player picks every material, from any of the four zones', async () => {
    const state = await makeDuel();
    await toGraveyard(state, 0, 'Héroe Silencioso');
    await toGraveyard(state, 0, 'Héroe Corrupto');
    const inHand = await toHand(state, 0, 'Héroe de Marfil');
    const onBoard = await onField(state, 0, 'Héroe Montado');
    const berserker = await revenge(state, 'Héroe Berserker');
    expect(state.pendingTriggerChoices[0]).toMatchObject({ kind: 'materials', controllerIndex: 0 });
    expect(state.pendingTriggerChoices[0].options).toHaveLength(4);
    const second = pick(state, [inHand]);
    expect(second.reason).toBe('choose-target');
    expect(second.options).toHaveLength(3);
    expect(pick(state, [inHand, onBoard]).ok).toBe(true);
    expect(state.pendingTriggerChoices[0]).toMatchObject({ kind: 'slot', purpose: 'effectCompile' }); // its zone comes next
    resolveChoices(state);
    expect(monster(state, berserker).materials.sort()).toEqual([inHand, onBoard].sort());
  });

  it('only offers cards that can still complete the recipe', async () => {
    const state = await makeDuel();
    const mareas = await toGraveyard(state, 0, 'Héroe de las Mareas'); // the only one of Agua
    const a = await toGraveyard(state, 0, 'Héroe Silencioso');
    const b = await toHand(state, 0, 'Héroe Corrupto');
    const polar = await revenge(state, 'Héroe Frío Polar');
    const after = pick(state, [a]); // Mareas is all that is left: nothing more to ask
    expect(after.ok).toBe(true);
    resolveChoices(state);
    expect(monster(state, polar).materials.sort()).toEqual([mareas, a].sort());
    expect(state.players[0].hand).toContain(b);
  });

  it('with every monster zone taken, one of the materials comes from the Campo', async () => {
    const state = await makeDuel();
    const g1 = await toGraveyard(state, 0, 'Héroe Silencioso');
    await toGraveyard(state, 0, 'Héroe Corrupto');
    const onBoard = await onField(state, 0, 'Héroe Montado');
    for (let i = 0; i < 4; i++) await onField(state, 0, 'Kraken');
    const berserker = await revenge(state, 'Héroe Berserker');
    expect(pick(state, [g1]).ok).toBe(true);
    resolveChoices(state);
    expect(monster(state, berserker).materials.sort()).toEqual([g1, onBoard].sort());
  });
});

describe('Noche Eterna', () => {
  it('gains VP equal to the Atk of a monster destroyed by an Inmortal\'s effect, not by others', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    placeSupport(state, await instance(0, 'Noche Eterna'), 0, { faceDown: false });
    const vampiro = await onField(state, 0, 'Vampiro');
    const kraken = await onField(state, 1, 'Kraken');
    const slime = await onField(state, 1, 'Slime');
    const reyDemonio = await onField(state, 0, 'Rey Demonio');
    const atk = require('../../game/effectEngine').getEffectiveStats(monster(state, kraken)).atk;
    const vp = state.players[0].vp;
    destroyBy(state, 0, 1, slime, reyDemonio);
    expect(state.players[0].vp).toBe(vp);
    destroyBy(state, 0, 1, kraken, vampiro);
    expect(state.players[0].vp).toBe(vp + atk);
  });

  it('once per turn takes an Inmortal from the Cementerio or Exilio to the hand and draws', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const noche = await instance(0, 'Noche Eterna');
    placeSupport(state, noche, 0, { faceDown: false });
    const vampiro = await instance(0, 'Vampiro');
    state.players[0].banished.push(vampiro);
    const hand = state.players[0].hand.length;
    const use = () => applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'NOCHE_ETERNA_RECYCLE', sourceInstanceId: noche });
    expect(actPicking(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'NOCHE_ETERNA_RECYCLE', sourceInstanceId: noche }).ok).toBe(true);
    passAll(state);
    expect(state.players[0].banished).not.toContain(vampiro);
    expect(state.players[0].hand).toContain(vampiro);
    expect(state.players[0].hand.length).toBe(hand + 2);
    expect(use().ok).toBe(false);
  });
});

describe('Héroe del Viento', () => {
  it('destroys ONE Apoyo (not one per Héroe)', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    await onField(state, 0, 'Héroe Silencioso');
    const s1 = await instance(1, 'Herida Sangrante');
    const s2 = await instance(1, 'Caballo de Paja');
    placeSupport(state, s1, 1, { faceDown: true });
    placeSupport(state, s2, 1, { faceDown: true });
    const viento = await toHand(state, 0, 'Héroe del Viento');
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: viento }).ok).toBe(true);
    resolveChoices(state, (p) => (p.options.find((o) => o.instanceId === 'choice:0') || {}).instanceId);
    expect(state.players[1].field.support.filter(Boolean)).toHaveLength(1);
  });
});

describe('Héroe de Marfil', () => {
  it('sent to the Cementerio, searches a Contraefecto that mentions "Héroe"', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const marfil = await onField(state, 0, 'Héroe de Marfil');
    await toDeckTop(state, 0, 'Contraataque de Batalla');
    const venganza = await toDeckTop(state, 0, 'Venganza de los Héroes');
    expect(applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'HEROE_MARFIL_SEARCH_COUNTER', sourceInstanceId: marfil }).ok).toBe(false);
    destroyBy(state, 1, 0, marfil);
    resolveChoices(state);
    expect(state.players[0].hand).toContain(venganza);
  });
});

describe('Héroe de la Esperanza', () => {
  it('when another Héroe battles, destroys a card and generates 1 Píxel', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const esperanza = await instance(0, 'Héroe de la Esperanza');
    require('../../game/zones').placeMonster(state, esperanza, 0, { position: 'attack' });
    const heroe = await onField(state, 0, 'Héroe Silencioso');
    const kraken = await onField(state, 1, 'Kraken');
    const pixels = state.players[0].pixelcoins;
    fireTrigger(state, 'involvedInBattle', { attackerInstanceId: heroe, defenderInstanceId: kraken });
    resolveChoices(state, (p) => (p.options.find((o) => o.instanceId === kraken) || {}).instanceId);
    expect(monster(state, kraken)).toBeUndefined();
    expect(state.players[0].pixelcoins).toBe(pixels + 1);
  });
});

describe('Héroe Fénix', () => {
  it('sent to the Cementerio, destroys a card and comes back itself', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const fenix = await instance(0, 'Héroe Fénix');
    require('../../game/zones').placeMonster(state, fenix, 0, { position: 'attack' });
    const other = await toGraveyard(state, 0, 'Héroe Fénix');
    const kraken = await onField(state, 1, 'Kraken');
    destroyBy(state, 1, 0, fenix);
    resolveChoices(state);
    recomputeContinuous(state);
    expect(monster(state, kraken)).toBeUndefined();
    expect(monster(state, fenix)).toBeDefined();
    expect(state.players[0].graveyard).toContain(other);

    // "Una vez por Match": not a second time, nor the other copy.
    const slime = await onField(state, 1, 'Slime');
    destroyBy(state, 1, 0, fenix);
    expect(state.pendingTriggerChoices || []).toHaveLength(0);
    expect(monster(state, slime)).toBeDefined();
    expect(monster(state, fenix)).toBeUndefined();
  });
});

describe('The EDC edition', () => {
  const edc = cards.filter((c) => c.expansion === 'EdC').sort((a, b) => a.number - b.number);
  const named = (name) => edc.find((c) => c.name === name);

  it('has its 30 cards, 121 to 150, 12/10/6/2 by rarity, and a 6-card chest', () => {
    expect(edc.map((c) => c.number)).toEqual(Array.from({ length: 30 }, (_, i) => 121 + i));
    const count = (r) => edc.filter((c) => c.rarity === r).length;
    expect(['common', 'rare', 'epic', 'legendary'].map(count)).toEqual([12, 10, 6, 2]);
    const chest = products.find((p) => p.expansion === 'EdC');
    expect(chest.reward.cards).toBe(6);
    expect(chest.dropTable.map((d) => d.count)).toEqual([3, 2, 1]);
    expect(named('Drácula, El primer Inmortal').rarity).toBe('epic');
    ['Vampiro', 'Héroe de Marfil', 'Cáliz de Sangre'].forEach((n) => expect(named(n).rarity).toBe('rare'));
    expect(named('Herida Sangrante').rarity).toBe('common');
  });

  it('Murciélago, Vampiro and Vampiresa are the only "solo invocación especial"', () => {
    const only = edc.filter((c) => c.category === 'monster' && isSpecialSummonOnly(c)).map((c) => c.name).sort();
    expect(only).toEqual(['Murciélago', 'Vampiresa', 'Vampiro']);
  });

  it('only uses effects, actions, costs and conditions the engine knows', () => {
    edc.flatMap((c) => c.effectCodes || []).forEach((code) => {
      const e = effects.find((x) => x._id === code);
      expect([code, !!e]).toEqual([code, true]);
      e.actions.forEach((a) => { if (e.type !== 'summon_rule') expect([code, a.fn, typeof actions[a.fn]]).toEqual([code, a.fn, 'function']); });
      (e.conditions || []).forEach((c) => expect([code, c.fn, typeof conditions[c.fn]]).toEqual([code, c.fn, 'function']));
      if (e.cost) expect([code, e.cost.fn, typeof costs[e.cost.fn]]).toEqual([code, e.cost.fn, 'function']);
    });
  });
});

describe('Héroe Silencioso', () => {
  it('+1 Atk only while its controller has another monster of the Héroe class', async () => {
    const state = await makeDuel();
    const silencioso = await onField(state, 0, 'Héroe Silencioso');
    recomputeContinuous(state);
    expect(monster(state, silencioso).tempBuff.atk).toBe(0);
    const polar = await onField(state, 0, 'Héroe Frío Polar');
    recomputeContinuous(state);
    expect(monster(state, silencioso).tempBuff.atk).toBe(1);
    monster(state, polar).breedOverride = 'Dragón'; // the class counts, not the name
    recomputeContinuous(state);
    expect(monster(state, silencioso).tempBuff.atk).toBe(0);
  });
});

describe('Materials: Héroe de las Brasas and Héroe de las Mareas', () => {
  const asMaterial = async (code) => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const id = await onField(state, 0, edcName(code));
    const vp = state.players.map((p) => p.vp);
    fireMaterialTriggers(state, 0, [id], `0:${await idOf('Héroe Berserker')}:x`);
    resolveChoices(state);
    passAll(state);
    return state.players.map((p, i) => p.vp - vp[i]);
  };
  const edcName = (code) => cards.find((c) => (c.effectCodes || []).includes(code)).name;

  it('Brasas takes 3 VP from the rival', async () => {
    expect(await asMaterial('HEROE_BRASAS_MATERIAL_DAMAGE')).toEqual([0, -3]);
  });
  it('Mareas gives its player 4 VP', async () => {
    expect(await asMaterial('HEROE_MAREAS_MATERIAL_VP')).toEqual([4, 0]);
  });
});

describe('Siervo de Sangre and Neófito Sediento', () => {
  const nameOf = (code) => cards.find((c) => (c.effectCodes || []).includes(code)).name;

  it('Siervo sends a Murciélago from the Mazo to the Cementerio when summoned', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const bat = await toDeckTop(state, 0, 'Murciélago');
    const siervo = await onField(state, 0, nameOf('SIERVO_SANGRE_SEND_MURCIELAGO'));
    fireTrigger(state, 'onSummon', { instanceId: siervo, cardId: siervo.split(':')[1], controllerIndex: 0 });
    resolveChoices(state);
    passAll(state);
    expect(state.players[0].graveyard).toContain(bat);
  });

  it('Neófito gains 4 VP when it destroys a monster in battle', async () => {
    const state = await makeDuel();
    toPhase(state, 'battle', 0);
    const neofito = await onField(state, 0, nameOf('NEOFITO_SEDIENTO_VP'));
    monster(state, neofito).baseAtk = 30;
    const slime = await onField(state, 1, 'Slime');
    const vp = state.players[0].vp;
    expect(applyAction(state, 0, { type: 'DECLARE_ATTACK', attackerInstanceId: neofito, targetInstanceId: slime }).ok).toBe(true);
    passAll(state);
    resolveChoices(state);
    expect(monster(state, slime)).toBeUndefined();
    expect(state.players[0].vp).toBe(vp + 4);
  });
});

describe('Strigoi Desenterrado', () => {
  // A Strigoi of player 0 is attacked and destroyed by a stronger monster.
  const beaten = async (state) => {
    const strigoi = await instance(0, 'Strigoi Desenterrado');
    require('../../game/zones').placeMonster(state, strigoi, 0, { position: 'attack' });
    const kraken = await onField(state, 1, 'Kraken');
    monster(state, kraken).baseAtk = 5;
    expect(applyAction(state, 1, { type: 'DECLARE_ATTACK', attackerInstanceId: kraken, targetInstanceId: strigoi }).ok).toBe(true);
    passAll(state);
    return strigoi;
  };
  const start = async () => {
    const state = await makeDuel();
    toPhase(state, 'battle', 1);
    return state;
  };
  const useIt = (view) => (view.options.find((o) => !/skip/.test(o.instanceId)) || {}).instanceId;

  it('destroyed in battle, pays 4 VP and comes back in Defense, once per match (any copy)', async () => {
    const state = await start();
    const strigoi = await beaten(state);
    expect(state.players[0].graveyard).toContain(strigoi);
    const vp = state.players[0].vp;
    resolveChoices(state, useIt);
    expect(monster(state, strigoi)).toMatchObject({ position: 'defense' });
    expect(state.players[0].vp).toBe(vp - 4);

    const second = await beaten(state);
    expect(state.pendingTriggerChoices || []).toHaveLength(0);
    expect(state.players[0].graveyard).toContain(second);
  });

  it('declined, it costs nothing and is not used up', async () => {
    const state = await start();
    const strigoi = await beaten(state);
    const vp = state.players[0].vp;
    expect(applyAction(state, 0, { type: 'RESOLVE_TRIGGER_CHOICE', targets: ['choice:skip'] }).ok).toBe(true);
    expect(state.players[0].graveyard).toContain(strigoi);
    expect(state.players[0].vp).toBe(vp);
    await beaten(state);
    expect(state.pendingTriggerChoices).toHaveLength(1);
  });

  it('is not offered without VP to pay, nor when an effect destroys it', async () => {
    const state = await start();
    const other = await instance(0, 'Strigoi Desenterrado');
    require('../../game/zones').placeMonster(state, other, 0, { position: 'attack' });
    destroyBy(state, 1, 0, other);
    expect(state.pendingTriggerChoices || []).toHaveLength(0);

    const poor = await start();
    const id = await instance(0, 'Strigoi Desenterrado');
    poor.players[0].vp = 4;
    fireTrigger(poor, 'sentToGraveyard', { instanceId: id, cardId: id.split(':')[1], ownerIndex: 0, from: 'field', reason: 'battle' });
    expect(poor.pendingTriggerChoices || []).toHaveLength(0);
  });
});

describe('Festín de Medianoche', () => {
  const setUp = async (where) => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    state.players[0].hand = [];
    state.players[0].pixelcoins = 1;
    const festin = await toHand(state, 0, 'Festín de Medianoche');
    const bat = where === 'hand' ? await toHand(state, 0, 'Murciélago') : where === 'field' ? await onField(state, 0, 'Murciélago') : null;
    return { state, festin, bat };
  };

  it.each(['hand', 'field'])('costs 1 Píxel and a Murciélago of the %s, whose search triggers; gains 6 VP', async (where) => {
    const { state, festin, bat } = await setUp(where);
    const searched = await toDeckTop(state, 0, 'Murciélago');
    const vp = state.players[0].vp;
    expect(actPicking(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: festin }).ok).toBe(true);
    expect(state.players[0].pixelcoins).toBe(0);
    expect(state.players[0].graveyard).toContain(bat);
    expect((state.sacrificedThisTurn || { cardIds: [] }).cardIds || []).toHaveLength(0); // "envía", not "sacrifica"
    resolveChoices(state, (v) => (v.options.find((o) => o.instanceId === searched) || {}).instanceId);
    passAll(state);
    resolveChoices(state);
    expect(state.players[0].hand).toContain(searched);
    expect(state.players[0].vp).toBe(vp + 6);
    expect(state.players[0].graveyard).toContain(festin);
  });

  it('can\'t be activated without a Murciélago, nor without the Píxel, and nothing is spent', async () => {
    const none = await setUp(null);
    await toGraveyard(none.state, 0, 'Murciélago');
    expect(applyAction(none.state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: none.festin }).ok).toBe(false);
    expect(none.state.players[0].pixelcoins).toBe(1);
    expect(none.state.players[0].hand).toContain(none.festin);

    const poor = await setUp('hand');
    poor.state.players[0].pixelcoins = 0;
    expect(applyAction(poor.state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: poor.festin, targets: [poor.bat] }).ok).toBe(false);
    expect(poor.state.players[0].hand).toEqual(expect.arrayContaining([poor.festin, poor.bat]));
  });
});

describe('Llamada al Héroe from the Cementerio', () => {
  it('only with 20 VP or less; exiles itself to put a Héroe back in the Mazo', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const llamada = await toGraveyard(state, 0, 'Llamada al Héroe');
    const heroe = await toGraveyard(state, 0, 'Héroe Silencioso');
    const use = () => actPicking(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'LLAMADA_HEROE_GY_RECOVER', sourceInstanceId: llamada });
    state.players[0].vp = 21;
    expect(use().ok).toBe(false);
    state.players[0].vp = 20;
    expect(use().ok).toBe(true);
    passAll(state);
    resolveChoices(state);
    expect(state.players[0].deck).toContain(heroe);
    expect(state.players[0].banished).toContain(llamada);
  });

  it('a Compilación Héroe counts too: it goes back to the Mazo-C', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const llamada = await toGraveyard(state, 0, 'Llamada al Héroe');
    const berserker = await toGraveyard(state, 0, 'Héroe Berserker');
    state.players[0].vp = 20;
    expect(actPicking(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'LLAMADA_HEROE_GY_RECOVER', sourceInstanceId: llamada }).ok).toBe(true);
    passAll(state);
    resolveChoices(state);
    expect(state.players[0].extra).toContain(berserker);
  });
});

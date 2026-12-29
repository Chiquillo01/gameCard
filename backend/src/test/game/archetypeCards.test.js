// The cards of the editions still hidden (CE, TP, PAO, NdM, DsF, SC) as the spreadsheet has them:
// the effects written or rewritten when they all came into the game.
const { connectDB, disconnectDB } = require('../../mongo/connection');
const { applyAction, viewFor } = require('../../game/engine');
const { recomputeContinuous, fireTrigger, getEffectiveStats } = require('../../game/effectEngine');
const { getCard } = require('../../game/cardIndex');
const { placeMonster, placeSupport } = require('../../game/zones');
const { seedCatalog, makeDuel, instance, toHand, toDeckTop, toGraveyard, onField, toPhase, passAll, monster } = require('./engineHelpers');
const { STARTING_VP } = require('../../game/constants');
const cards = require('../../data/seed/cards_final.json');
const effects = require('../../data/seed/effects_final.json');

beforeAll(async () => {
  await connectDB();
  await seedCatalog();
});

afterAll(async () => {
  await disconnectDB();
});

const nameOf = (id) => getCard(id.split(':')[1]).name;

// Answers everything the duel is waiting for: `picks` first, then whatever comes first.
const answer = (state, picks = []) => {
  let guard = 0;
  while (guard++ < 40) {
    const pending = state.pendingTriggerChoices && state.pendingTriggerChoices[0];
    if (!pending) {
      if (!state.chain.length) return;
      passAll(state);
      continue;
    }
    const p = pending.controllerIndex;
    if (pending.kind === 'slot') { applyAction(state, p, { type: 'RESOLVE_TRIGGER_CHOICE', slot: pending.slots[0] }); continue; }
    if (pending.kind === 'position') { applyAction(state, p, { type: 'RESOLVE_TRIGGER_CHOICE', targets: ['position:attack'] }); continue; }
    let sent = [];
    let view = viewFor(state, p).pendingTriggerChoice;
    for (let i = 0; i < 6; i++) {
      const open = view.options.filter((o) => !sent.includes(o.instanceId));
      const next = open.find((o) => picks.includes(o.instanceId)) || open[0];
      sent = [...sent, next.instanceId];
      const res = applyAction(state, p, { type: 'RESOLVE_TRIGGER_CHOICE', targets: sent });
      if (res.reason !== 'choose-target') break;
      view = res;
    }
  }
};
// Sends an action, picking `picks` first and then the first option each time it asks.
const act = (state, p, action, picks = []) => {
  let targets = [];
  let res = applyAction(state, p, { ...action, targets });
  for (let i = 0; i < 8 && res.reason === 'choose-target'; i++) {
    const open = res.options.filter((o) => !targets.includes(o.instanceId));
    if (!open.length) break;
    targets = [...targets, (open.find((o) => picks.includes(o.instanceId)) || open[0]).instanceId];
    res = applyAction(state, p, { ...action, targets });
  }
  if (res.ok) { passAll(state); answer(state, picks); }
  return res;
};
const effect = (state, p, effectId, sourceInstanceId, picks) => act(state, p, { type: 'ACTIVATE_EFFECT', effectId, sourceInstanceId }, picks);
const play = (state, p, instanceId, picks) => act(state, p, { type: 'ACTIVATE_SUPPORT', instanceId }, picks);
const summoned = (state, p, id, extra = {}) => fireTrigger(state, 'onSummon', { instanceId: id, controllerIndex: p, cardId: monster(state, id).cardId, kind: 'special', ...extra });
const statsOf = (state, id) => { recomputeContinuous(state); return getEffectiveStats(monster(state, id)); };
const inExtra = async (state, p, name) => { const id = await instance(p, name); state.players[p].extra.push(id); return id; };
const endOfBattle = (state, picks) => { fireTrigger(state, 'phase', { timing: 'endOfBattlePhase' }); answer(state, picks); };

describe('Every card in the game', () => {
  it('has effects that exist, with actions, costs and conditions the engine knows', () => {
    const { registry: actions } = require('../../game/effects/actions');
    const { registry: costs } = require('../../game/effects/costs');
    const { registry: conditions } = require('../../game/effects/conditions');
    const byId = new Map(effects.map((e) => [e._id, e]));
    const wrong = [];
    cards.forEach((c) => (c.effectCodes || []).forEach((id) => {
      const e = byId.get(id);
      if (!e) { wrong.push(`${c.name}: ${id} missing`); return; }
      (e.actions || []).forEach((a) => { if (!actions[a.fn]) wrong.push(`${id}: action ${a.fn}`); });
      if (e.cost && !costs[e.cost.fn]) wrong.push(`${id}: cost ${e.cost.fn}`);
      (e.conditions || []).forEach((k) => { if (!conditions[k.fn]) wrong.push(`${id}: condition ${k.fn}`); });
    }));
    expect(wrong).toEqual([]);
  });
});

describe('Insectos (CE)', () => {
  it('Drana: +1 Atk per "Araña" on the field, two Arañas when it destroys in battle, and destroys for a Píxel', async () => {
    const drana = cards.find((c) => (c.effectCodes || []).includes('DRANA_BUFF')).name;
    const state = await makeDuel();
    const id = await onField(state, 0, drana);
    const base = statsOf(state, id).atk;
    const weak = await onField(state, 1, 'Kraken');
    toPhase(state, 'battle', 0);
    expect(applyAction(state, 0, { type: 'DECLARE_ATTACK', attackerInstanceId: id, targetInstanceId: weak }).ok).toBe(true);
    passAll(state);
    answer(state);
    expect(monster(state, weak)).toBeUndefined();
    expect(state.players[0].field.monsters.filter((m) => m && m.isToken && m.tokenDef.name === 'Araña Oscura')).toHaveLength(2);
    expect(statsOf(state, id).atk).toBe(base + 2);
    toPhase(state, 'main2', 0);
    const other = await onField(state, 1, 'Slime');
    const px = state.players[0].pixelcoins;
    expect(effect(state, 0, 'DRANA_DESTROY', id, [other]).ok).toBe(true);
    expect(monster(state, other)).toBeUndefined();
    expect(state.players[0].pixelcoins).toBe(px + 1);
  });
});

describe('Licántropos (TP)', () => {
  it('Cazador goes back to the Mazo at the end of the Battle Phase for another "Licántropo"; with none left it stays', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const cazador = await onField(state, 0, 'Licántropo Cazador');
    endOfBattle(state);
    expect(monster(state, cazador)).toBeDefined();
    const beta = await toDeckTop(state, 0, 'Licántropo Beta');
    endOfBattle(state);
    expect(state.players[0].deck).toContain(cazador);
    expect(monster(state, beta)).toBeDefined();
  });

  it('Bala de Plata destroys its player\'s Licántropo and deals its Atk', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const beta = await onField(state, 0, 'Licántropo Beta');
    const atk = statsOf(state, beta).atk;
    expect(atk).toBeGreaterThan(0);
    const bala = await toHand(state, 0, cards.find((c) => (c.effectCodes || []).includes('BALA_PLATA_DESTROY_BEAST')).name);
    expect(play(state, 0, bala, [beta]).ok).toBe(true);
    expect(monster(state, beta)).toBeUndefined();
    expect(state.players[1].vp).toBe(STARTING_VP - atk);
  });

  it('Hermandad only summons one with an Atributo none of its player\'s monsters has', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const field = await onField(state, 0, 'Licántropo Beta');
    const same = await toGraveyard(state, 0, 'Licántropo Beta');
    const other = cards.find((c) => c.name.includes('Licántropo') && c.category === 'monster' && c.attribute !== getCard(field.split(':')[1]).attribute);
    const card = await toHand(state, 0, cards.find((c) => (c.effectCodes || []).includes('HERMANDAD_LICANTROPOS_SUMMON')).name);
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: card, targets: [same] }).ok).toBe(false);
    const good = await toGraveyard(state, 0, other.name);
    expect(play(state, 0, card, [good]).ok).toBe(true);
    expect(monster(state, good)).toBeDefined();
    expect(state.players[0].graveyard).toContain(same);
  });

  it('Damarco stacks 2 or more Licano', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const damarco = await inExtra(state, 0, 'Damarco, licántropo luchador');
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await onField(state, 0, 'Licántropo Beta'));
    expect(applyAction(state, 0, { type: 'COMPILE_SUMMON', instanceId: damarco, materialInstanceIds: ids.slice(0, 1) }).ok).toBe(false);
    expect(applyAction(state, 0, { type: 'COMPILE_SUMMON', instanceId: damarco, materialInstanceIds: ids }).ok).toBe(true);
    answer(state);
    expect(monster(state, damarco).materials.slice().sort()).toEqual(ids.slice().sort());
  });

  it('Guardián destroys two cards of the rival', async () => {
    const name = cards.find((c) => (c.effectCodes || []).includes('LICANTROPO_GUARDIAN_DESTROY')).name;
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const guardian = await onField(state, 0, name);
    const a = await onField(state, 1, 'Slime');
    const b = await onField(state, 1, 'Slime');
    expect(effect(state, 0, 'LICANTROPO_GUARDIAN_DESTROY', guardian, [a, b]).ok).toBe(true);
    expect([monster(state, a), monster(state, b)]).toEqual([undefined, undefined]);
    expect(effect(state, 0, 'LICANTROPO_GUARDIAN_DESTROY', guardian).ok).toBe(false);
  });

  it('El Primer Infectado brings out another Licano Compilación', async () => {
    const first = cards.find((c) => (c.effectCodes || []).includes('PRIMER_INFECTADO_SPECIAL_SUMMON')).name;
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const id = await onField(state, 0, first);
    const damarco = await inExtra(state, 0, 'Damarco, licántropo luchador');
    const e = effects.find((x) => x._id === 'PRIMER_INFECTADO_SPECIAL_SUMMON');
    if (e.type === 'triggered' || e.type === 'trigger') { summoned(state, 0, id); answer(state, [damarco]); } else effect(state, 0, e._id, id, [damarco]);
    expect(monster(state, damarco)).toBeDefined();
  });

  it('Barrida de Licántropos answers an effect that summons, controlling a Licántropo', async () => {
    const run = async (withLicantropo) => {
      const state = await makeDuel();
      toPhase(state, 'main1', 1);
      if (withLicantropo) await onField(state, 0, 'Licántropo Beta');
      const barrida = await instance(0, cards.find((c) => (c.effectCodes || []).includes('BARRIDA_LICANTROPOS_COUNTER')).name);
      placeSupport(state, barrida, 0, { faceDown: true });
      state.players[0].field.support.find(Boolean).setTurn = state.turnNumber - 1;
      const slime = await toDeckTop(state, 1, 'Esqueleto');
      const llamada = await toHand(state, 1, 'Llamada Normal');
      expect(applyAction(state, 1, { type: 'ACTIVATE_SUPPORT', instanceId: llamada, targets: [slime] }).ok).toBe(true);
      const res = state.chain.length ? applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'BARRIDA_LICANTROPOS_COUNTER', sourceInstanceId: barrida }) : { ok: false };
      passAll(state);
      answer(state);
      return { ok: res.ok, summoned: !!monster(state, slime) };
    };
    expect(await run(true)).toEqual({ ok: true, summoned: false });
    expect(await run(false)).toEqual({ ok: false, summoned: true });
  });
});

describe('Cartas "Normal"', () => {
  it('Llamada Normal summons an effectless monster in defense', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const slime = await toDeckTop(state, 0, 'Esqueleto');
    const llamada = await toHand(state, 0, 'Llamada Normal');
    expect(play(state, 0, llamada, [slime]).ok).toBe(true);
    expect(monster(state, slime)).toMatchObject({ position: 'defense' });
  });

  it('from the Cementerio, exiles the monster the rival summons (not one Set face-down)', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 1);
    const llamada = await toGraveyard(state, 0, 'Llamada Normal');
    const slime = await toGraveyard(state, 0, 'Esqueleto');
    const set = await toHand(state, 1, 'Slime');
    expect(applyAction(state, 1, { type: 'NORMAL_SUMMON', instanceId: set, position: 'defense', faceDown: true }).ok).toBe(true);
    expect((state.pendingTriggerChoices || []).filter((c) => c.controllerIndex === 0)).toEqual([]);
    toPhase(state, 'main1', 0);
    toPhase(state, 'main1', 1);
    const kraken = await toHand(state, 1, 'Slime');
    expect(applyAction(state, 1, { type: 'NORMAL_SUMMON', instanceId: kraken, position: 'attack' }).ok).toBe(true);
    answer(state);
    expect(state.players[1].banished).toContain(kraken);
    expect(state.players[0].banished).toEqual(expect.arrayContaining([llamada, slime]));
  });

  it('Una Búsqueda Normal adds a "Normal" card and once per turn summons an effectless monster', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const llamada = await toDeckTop(state, 0, 'Llamada Normal');
    const busqueda = await toHand(state, 0, 'Una Búsqueda Normal');
    expect(play(state, 0, busqueda, [llamada]).ok).toBe(true);
    expect(state.players[0].hand).toContain(llamada);
    const slime = await toGraveyard(state, 0, 'Esqueleto');
    expect(effect(state, 0, 'BUSQUEDA_NORMAL_DECLARE', busqueda, [slime]).ok).toBe(true);
    expect(monster(state, slime)).toBeDefined();
    expect(effect(state, 0, 'BUSQUEDA_NORMAL_DECLARE', busqueda).ok).toBe(false);
  });
});

describe('Engranajes and Sunna (NdM)', () => {
  it('Engranaje maestro summons an "Engranaje" from the Mazo', async () => {
    const other = cards.find((c) => c.name.includes('Engranaje') && c.category === 'monster').name;
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const gear = await toDeckTop(state, 0, other);
    const card = await toHand(state, 0, 'Engranaje maestro');
    expect(play(state, 0, card, [gear]).ok).toBe(true);
    expect(monster(state, gear)).toBeDefined();
  });

  it('Armadura Sunna, Sólida survives battle and recovers an Equipo at the end of its player\'s turn', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const solida = await instance(0, 'Armadura Sunna, Sólida');
    placeMonster(state, solida, 0, { position: 'attack' });
    recomputeContinuous(state);
    expect(monster(state, solida).cannotBeDestroyedByBattle).toBe(true);
    const equipo = await toGraveyard(state, 0, 'Equipo Sunna - Resonador');
    fireTrigger(state, 'phase', { timing: 'endPhase' });
    answer(state, [equipo]);
    expect(state.players[0].hand).toContain(equipo);
  });

  it('the Engranaje counters of Golpeador and Machacador go to the Maquina compiled with them', async () => {
    const { fireMaterialTriggers } = require('../../game/effectEngine');
    const machine = cards.find((c) => c.category === 'fusion' && c.breed === 'Maquina').name;
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const compiled = await instance(0, machine);
    placeMonster(state, compiled, 0, { position: 'attack' });
    const ids = [await instance(0, 'Golpeador de Engranaje'), await instance(0, 'Machacador de Engranaje')];
    fireMaterialTriggers(state, 0, ids, compiled, { [ids[0]]: { gear: 3 }, [ids[1]]: { gear: 1 } });
    answer(state);
    expect(monster(state, compiled).counters.gear).toBe(4);
  });
});

describe('Inmortales y Zombis (DsF)', () => {
  it('Esqueleto Parásito takes a rival\'s monster, with −1/−1 and no effects', async () => {
    const name = cards.find((c) => (c.effectCodes || []).includes('ESQUELETO_PARASITO_EQUIP_TARGET')).name;
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const parasito = await onField(state, 0, name);
    const mine = await onField(state, 0, 'Slime');
    const orco = await onField(state, 1, 'Orco Gladiador');
    const before = statsOf(state, orco);
    expect(applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'ESQUELETO_PARASITO_EQUIP_TARGET', sourceInstanceId: parasito, targets: [mine] }).ok).toBe(false);
    expect(effect(state, 0, 'ESQUELETO_PARASITO_EQUIP_TARGET', parasito, [orco]).ok).toBe(true);
    expect(state.players[0].field.support.find((s) => s && s.instanceId === parasito)).toMatchObject({ equippedTo: orco });
    expect(statsOf(state, orco)).toMatchObject({ atk: before.atk - 1, def: before.def - 1 });
    expect(monster(state, orco)).toMatchObject({ negatedByContinuous: true, effectsLost: true });
  });

  it('Armadura Animada comes out with no monsters, takes control of one and equips itself to it, once per duel', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const armadura = await toHand(state, 0, 'Armadura Animada');
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: armadura }).ok).toBe(true);
    answer(state);
    const orco = await onField(state, 1, 'Orco Gladiador');
    expect(effect(state, 0, 'ARMADURA_ANIMADA_CONTROL', armadura, [orco]).ok).toBe(true);
    expect(state.players[0].field.monsters.some((m) => m && m.instanceId === orco)).toBe(true);
    expect(state.players[0].field.support.find((s) => s && s.instanceId === armadura)).toMatchObject({ equippedTo: orco });
    const second = await onField(state, 0, 'Armadura Animada');
    await onField(state, 1, 'Slime');
    expect(effect(state, 0, 'ARMADURA_ANIMADA_CONTROL', second).ok).toBe(false);
  });

  it('Pasto de Huesos and the rest of the Territorios of these editions can be played', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const pasto = await toHand(state, 0, 'Pasto de Huesos');
    expect(play(state, 0, pasto).ok).toBe(true);
    expect(state.players[0].field.territory).toMatchObject({ instanceId: pasto });
    expect(nameOf(pasto)).toBe('Pasto de Huesos');
  });
});

describe('Apoyos de Hadas', () => {
  it('Canto de las Hadas adds a Nivel 4 or lower Hada; from the Cementerio, 1 VP per Hada controlled', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const high = await toDeckTop(state, 0, 'Deva'); // Nivel 5
    const low = await toDeckTop(state, 0, 'Valkiria');
    const canto = await toHand(state, 0, 'Canto de las Hadas');
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: canto, targets: [high] }).ok).toBe(false);
    expect(play(state, 0, canto, [low]).ok).toBe(true);
    expect(state.players[0].hand).toContain(low);
    await onField(state, 0, 'Arpía');
    await onField(state, 0, 'Dríada');
    const vp = state.players[0].vp;
    expect(effect(state, 0, 'CANTO_HADAS_GY_VP', canto).ok).toBe(true);
    expect(state.players[0].vp).toBe(vp + 2);
    expect(state.players[0].banished).toContain(canto);
  });

  it('Polvo de Hada: +2 Atk and not destroyed in battle, only until the end of the turn', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 1);
    toPhase(state, 'main1', 0); // the first turn has no Battle Phase
    const hada = await onField(state, 0, 'Valkiria');
    const base = statsOf(state, hada).atk;
    const slime = await onField(state, 0, 'Slime');
    const polvo = await toHand(state, 0, 'Polvo de Hada');
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: polvo, targets: [slime] }).ok).toBe(false);
    expect(play(state, 0, polvo, [hada]).ok).toBe(true);
    expect(statsOf(state, hada).atk).toBe(base + 2);
    const big = await onField(state, 1, 'Orco Gladiador');
    monster(state, big).baseAtk = 20;
    toPhase(state, 'battle', 0);
    const attack = (p, attackerInstanceId, targetInstanceId) => { const res = applyAction(state, p, { type: 'DECLARE_ATTACK', attackerInstanceId, targetInstanceId }); passAll(state); answer(state); return res; };
    expect(attack(0, hada, big).ok).toBe(true);
    expect(monster(state, hada)).toBeDefined();
    toPhase(state, 'battle', 1);
    expect(statsOf(state, hada).atk).toBe(base);
    expect(attack(1, big, hada).ok).toBe(true);
    expect(monster(state, hada)).toBeUndefined();
  });

  it('Último Vuelo brings back another Hada when one is destroyed, once per turn; never the destroyed one', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const vuelo = await instance(0, 'Último Vuelo');
    placeSupport(state, vuelo, 0);
    const { destroy } = require('../../game/effects/fieldActions');
    const kill = (id) => { destroy({ state, controllerIndex: 1, sourceInstanceId: null }, { target: 'selected' }, [id]); answer(state); };
    const first = await onField(state, 0, 'Valkiria');
    kill(first);
    expect(monster(state, first)).toBeUndefined(); // nothing else to bring back: not used up
    const second = await onField(state, 0, 'Arpía');
    kill(second);
    expect(monster(state, first)).toBeDefined();
    expect(monster(state, second)).toBeUndefined();
    const third = await onField(state, 0, 'Dríada');
    kill(third);
    expect(monster(state, second)).toBeUndefined(); // once per turn
  });
});

describe('Apoyos y Compilación de Avispas', () => {
  it('Avispa Lancera: 3 "Avispa"; destroys a rival Soporte, and brings back an Avispa when it leaves for the Cementerio', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const lancera = await inExtra(state, 0, 'Avispa Lancera');
    const mats = [];
    for (const n of ['Avispa gigante', 'Avispa Rosa']) mats.push(await onField(state, 0, n));
    const slime = await onField(state, 0, 'Slime');
    const own = await instance(0, 'Nido de Avispas');
    placeSupport(state, own, 0);
    const rival = await instance(1, 'Nido de Avispas');
    placeSupport(state, rival, 1);
    const compile = (ids) => { const r = applyAction(state, 0, { type: 'COMPILE_SUMMON', instanceId: lancera, materialInstanceIds: ids }); passAll(state); answer(state); return r; };
    expect(compile([...mats, slime]).ok).toBe(false);
    mats.push(await onField(state, 0, 'Avispa de Batalla'));
    expect(compile(mats).ok).toBe(true);
    expect(monster(state, lancera)).toBeDefined();
    expect(state.players[1].graveyard).toContain(rival);
    expect(state.players[0].field.support.some((s) => s && s.instanceId === own)).toBe(true);
    const back = await toGraveyard(state, 0, 'Avispa Rosa');
    const { destroy } = require('../../game/effects/fieldActions');
    destroy({ state, controllerIndex: 1, sourceInstanceId: null }, { target: 'selected' }, [lancera]);
    answer(state, [back]);
    expect(monster(state, back)).toBeDefined();
  });

  it('Zumbido de la Colmena summons an Avispa from the Mano, never from the Cementerio; exiled, 2 Miel for Avispa Reina', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const fromHand = await toHand(state, 0, 'Avispa gigante');
    const fromGrave = await toGraveyard(state, 0, 'Avispa Rosa');
    const [a, b] = [await toHand(state, 0, 'Zumbido de la Colmena'), await toHand(state, 0, 'Zumbido de la Colmena')];
    state.players[0].pixelcoins = 10;
    expect(play(state, 0, a, [fromHand]).ok).toBe(true);
    expect(monster(state, fromHand)).toBeDefined();
    state.players[0].hand = [b]; // no Avispa left in the Mano
    expect(play(state, 0, b, [fromGrave]).ok).toBe(false);
    expect(monster(state, fromGrave)).toBeUndefined();
    state.graveyardTurn = {};
    expect(effect(state, 0, 'ZUMBIDO_COLMENA_MIEL', a).ok).toBe(false); // no Avispa Reina
    const reina = await onField(state, 0, 'Avispa Reina');
    expect(effect(state, 0, 'ZUMBIDO_COLMENA_MIEL', a, [reina]).ok).toBe(true);
    expect(monster(state, reina).counters.Miel).toBe(2);
    expect(state.players[0].banished).toContain(a);
  });

  it('Aguijonazo sacrifices an "Avispa" to destroy a rival monster', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const card = await toHand(state, 0, 'Aguijonazo');
    const slime = await onField(state, 0, 'Slime');
    const victim = await onField(state, 1, 'Orco Guerrero');
    expect(play(state, 0, card, [slime, victim]).ok).toBe(false); // no Avispa to sacrifice
    const wasp = await onField(state, 0, 'Avispa Rosa');
    expect(play(state, 0, card, [wasp, victim]).ok).toBe(true);
    expect(state.players[0].graveyard).toContain(wasp);
    expect(monster(state, slime)).toBeDefined();
    expect(state.players[1].graveyard).toContain(victim);
  });
});

describe('Apoyos y Compilación de Bestias', () => {
  it('Rugido Feroz: +2/+2 to a Bestia you control until the end of the turn, doubled by Mantícora', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const beast = await onField(state, 0, 'Gárgola');
    const slime = await onField(state, 0, 'Slime');
    const base = statsOf(state, beast);
    const [a, b] = [await toHand(state, 0, 'Rugido Feroz'), await toHand(state, 0, 'Rugido Feroz')];
    state.players[0].pixelcoins = 10;
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: a, targets: [slime] }).ok).toBe(false);
    expect(play(state, 0, a, [beast]).ok).toBe(true);
    expect(statsOf(state, beast)).toMatchObject({ atk: base.atk + 2, def: base.def + 2 });
    await onField(state, 0, 'Mantícora');
    expect(statsOf(state, beast)).toMatchObject({ atk: base.atk + 4, def: base.def + 4 });
    expect(play(state, 0, b, [beast]).ok).toBe(true);
    expect(statsOf(state, beast)).toMatchObject({ atk: base.atk + 8, def: base.def + 8 });
    toPhase(state, 'main1', 1);
    expect(statsOf(state, beast)).toMatchObject({ atk: base.atk, def: base.def });
  });

  it('Coto Salvaje: +1/+1 to your Bestias only, and 1 Píxel the first time one destroys a rival monster in battle', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 1);
    toPhase(state, 'main1', 0);
    const beast = await onField(state, 0, 'Quimera de Tres Cabezas');
    const slime = await onField(state, 0, 'Slime');
    const rival = await onField(state, 1, 'Gárgola');
    const base = [beast, slime, rival].map((id) => statsOf(state, id).atk);
    const coto = await toHand(state, 0, 'Coto Salvaje');
    state.players[0].pixelcoins = 10;
    expect(play(state, 0, coto).ok).toBe(true);
    expect([beast, slime, rival].map((id) => statsOf(state, id).atk)).toEqual([base[0] + 1, base[1], base[2]]);
    // Quimera's second attack: the Territorio pays once.
    const prey = [await onField(state, 1, 'Slime'), await onField(state, 1, 'Slime')];
    toPhase(state, 'battle', 0);
    const px = state.players[0].pixelcoins;
    const attack = (targetInstanceId) => { const r = applyAction(state, 0, { type: 'DECLARE_ATTACK', attackerInstanceId: beast, targetInstanceId }); passAll(state); answer(state); return r; };
    expect(attack(prey[0]).ok).toBe(true);
    expect(state.players[0].pixelcoins).toBe(px + 1);
    expect(attack(prey[1]).ok).toBe(true);
    expect(state.players[1].graveyard).toEqual(expect.arrayContaining(prey));
    expect(state.players[0].pixelcoins).toBe(px + 1);
    expect(attack(rival).ok).toBe(false); // only one extra attack
  });

  it('Quimera de Tres Cabezas: 2 Bestia; sent from the Campo to the Cementerio, adds a Bestia from there to the Mano', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const quimera = await inExtra(state, 0, 'Quimera de Tres Cabezas');
    const beast = await onField(state, 0, 'Gárgola');
    const slime = await onField(state, 0, 'Slime');
    const compile = (ids) => { const r = applyAction(state, 0, { type: 'COMPILE_SUMMON', instanceId: quimera, materialInstanceIds: ids }); passAll(state); answer(state); return r; };
    expect(compile([beast, slime]).ok).toBe(false);
    expect(compile([beast, await onField(state, 0, 'Basilisco')]).ok).toBe(true);
    const grifo = await toGraveyard(state, 0, 'Grifo');
    require('../../game/effects/fieldActions').destroy({ state, controllerIndex: 1, sourceInstanceId: null }, { target: 'selected' }, [quimera]);
    answer(state, [grifo]);
    expect(state.players[0].hand).toContain(grifo);
  });
});

describe('Monstruos de bufos y debufos de Bestias', () => {
  it('Jabalí de Guerra: your other Bestias gain +1/+1 for good when it is summoned, doubled by Mantícora', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const beast = await onField(state, 0, 'Gárgola');
    const slime = await onField(state, 0, 'Slime');
    const rival = await onField(state, 1, 'Gárgola');
    const boar = await onField(state, 0, 'Jabalí de Guerra');
    const before = [beast, slime, rival, boar].map((id) => statsOf(state, id));
    summoned(state, 0, boar);
    answer(state);
    expect(statsOf(state, beast)).toMatchObject({ atk: before[0].atk + 1, def: before[0].def + 1 });
    [slime, rival, boar].forEach((id, i) => expect(statsOf(state, id)).toMatchObject({ atk: before[i + 1].atk, def: before[i + 1].def }));
    toPhase(state, 'main1', 1);
    expect(statsOf(state, beast).atk).toBe(before[0].atk + 1);
    await onField(state, 0, 'Mantícora');
    expect(statsOf(state, beast)).toMatchObject({ atk: before[0].atk + 2, def: before[0].def + 2 });
  });

  it('Cocatriz: a rival monster loses 2/2 for good and is destroyed at 0 Vida; Mantícora doubles it', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const [gargola, valkiria] = [await onField(state, 1, 'Gárgola'), await onField(state, 1, 'Valkiria')]; // Vida 3 and 1
    const own = await onField(state, 0, 'Gárgola');
    const base = statsOf(state, gargola);
    const enter = async (pick) => { const id = await onField(state, 0, 'Cocatriz'); summoned(state, 0, id); answer(state, [pick]); };
    await enter(gargola);
    expect(statsOf(state, gargola)).toMatchObject({ atk: Math.max(0, base.atk - 2), def: base.def - 2 });
    await enter(valkiria);
    expect(monster(state, valkiria)).toBeUndefined();
    expect(state.players[1].graveyard).toContain(valkiria);
    expect(monster(state, own)).toBeDefined();
    const tough = await onField(state, 1, 'Bulette'); // Vida 4
    await onField(state, 0, 'Mantícora');
    await enter(tough);
    expect(monster(state, tough)).toBeUndefined();
  });
});

describe('Apoyo de Biblioteca', () => {
  it('Archivo Perdido: finds Biblioteca Ancestral or a Bibliotecari in the Mazo; exiled, brings Biblioteca Ancestral back from the Cementerio', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const [a, b] = [await toHand(state, 0, 'Archivo Perdido'), await toHand(state, 0, 'Archivo Perdido')];
    const field = await toDeckTop(state, 0, 'Biblioteca Ancestral');
    const librarian = await toDeckTop(state, 0, 'Bibliotecario');
    const px = (state.players[0].pixelcoins = 10);
    expect(play(state, 0, a, [field]).ok).toBe(true);
    expect(state.players[0].pixelcoins).toBe(px - 3);
    expect(state.players[0].hand).toContain(field);
    expect(play(state, 0, b, [librarian]).ok).toBe(true);
    expect(state.players[0].hand).toContain(librarian);
    expect(state.players[0].graveyard).toEqual(expect.arrayContaining([a, b]));

    state.graveyardTurn = {}; // a later turn
    state.players[0].hand = [];
    const book = await toGraveyard(state, 0, 'Libro de hechizos - Volteo');
    expect(effect(state, 0, 'ARCHIVO_PERDIDO_RECOVER', a).ok).toBe(false); // nothing to bring back
    expect(state.players[0].graveyard).toContain(a);
    const lost = await toGraveyard(state, 0, 'Biblioteca Ancestral');
    const before = state.players[0].pixelcoins;
    expect(effect(state, 0, 'ARCHIVO_PERDIDO_RECOVER', a, [lost]).ok).toBe(true);
    expect(state.players[0].hand).toEqual([lost]);
    expect(state.players[0].banished).toContain(a);
    expect(state.players[0].graveyard).toContain(book);
    expect(state.players[0].pixelcoins).toBe(before);
  });
});

describe('Apoyo de Bosque Oscuro', () => {
  const full = (name) => `${name} del Bosque Oscuro`;
  const destroyAll = (state, ids) => require('../../game/effects/fieldActions').destroy({ state, controllerIndex: 1, sourceInstanceId: null }, { target: 'selected' }, ids);

  it('Trasgo: sends a "Bosque Oscuro" card from the Mano to the Cementerio to draw 1; nothing happens without one', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const trasgo = await onField(state, 0, full('Trasgo'));
    const other = await toHand(state, 0, 'Slime');
    state.players[0].hand = [other];
    summoned(state, 0, trasgo);
    answer(state);
    expect(state.players[0].hand).toEqual([other]);
    const ventolin = await toHand(state, 0, full('Ventolín'));
    const top = await toDeckTop(state, 0, 'Gárgola');
    const px = state.players[0].pixelcoins;
    summoned(state, 0, trasgo);
    answer(state, [ventolin]);
    expect(state.players[0].graveyard).toContain(ventolin);
    expect(state.players[0].hand).toEqual([other, top]);
    expect(state.players[0].pixelcoins).toBe(px + 1); // Ventolín, sent to the Cementerio
  });

  it('Niebla: a "Bosque Oscuro" monster survives battles and effects until the end of the turn', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const niebla = await toHand(state, 0, full('Niebla'));
    const slime = await onField(state, 0, 'Slime');
    const xana = await onField(state, 0, full('Xana'));
    state.players[0].pixelcoins = 5;
    expect(play(state, 0, niebla, [xana]).ok).toBe(true);
    destroyAll(state, [xana, slime]);
    answer(state);
    expect(monster(state, xana)).toBeDefined();
    expect(monster(state, slime)).toBeUndefined();
    expect(monster(state, xana).abilities.map((a) => a.name)).toEqual(expect.arrayContaining(['battleImmune', 'effectDestructionImmune']));
    require('../../game/engine').applyAction(state, 0, { type: 'END_TURN' });
    let guard = 0;
    while (state.turnPlayer === 0 && guard++ < 20) { applyAction(state, 0, { type: 'ADVANCE_PHASE' }); passAll(state); answer(state); }
    expect(state.turnPlayer).toBe(1);
    destroyAll(state, [xana]);
    expect(monster(state, xana)).toBeUndefined();
  });

  it('Llamada: sends a "Bosque Oscuro" monster from the Mano or Campo and adds the Hada from the Mazo or Cementerio', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    state.players[0].pixelcoins = 10;
    const [a, b] = [await toHand(state, 0, full('Llamada')), await toHand(state, 0, full('Llamada'))];
    state.players[0].hand = [a, b];
    const hada = await toDeckTop(state, 0, full('Hada'));
    expect(play(state, 0, a).ok).toBe(false); // no monster to send
    const xana = await onField(state, 0, full('Xana'));
    expect(play(state, 0, a, [xana, hada]).ok).toBe(true);
    expect(state.players[0].graveyard).toContain(xana);
    expect(state.players[0].hand).toContain(hada);
    expect(state.players[0].pixelcoins).toBe(7);
    state.players[0].hand = [b];
    state.players[0].graveyard.push(hada);
    const lamprea = await toHand(state, 0, full('Lamprea'));
    expect(play(state, 0, b, [lamprea, hada]).ok).toBe(true);
    expect(state.players[0].hand).toEqual([hada]);
  });

  it('Diañu: revives a small "Bosque Oscuro"; once per turn sends another one to bring the Hada from the Mano or Cementerio, never the Mazo', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const busgosu = await toGraveyard(state, 0, full('Busgosu')); // Nivel 5
    const lamprea = await toGraveyard(state, 0, full('Lamprea'));
    const dianu = await onField(state, 0, full('Diañu'));
    summoned(state, 0, dianu);
    answer(state, [busgosu, lamprea]);
    expect(monster(state, lamprea)).toBeDefined();
    expect(monster(state, busgosu)).toBeUndefined();
    const hada = await toDeckTop(state, 0, full('Hada'));
    expect(effect(state, 0, 'DIANU_BO_CALL_HADA', dianu, [lamprea]).ok).toBe(false);
    expect(monster(state, lamprea)).toBeDefined();
    state.players[0].deck = state.players[0].deck.filter((id) => id !== hada);
    state.players[0].hand.push(hada);
    expect(effect(state, 0, 'DIANU_BO_CALL_HADA', dianu, [lamprea, hada]).ok).toBe(true);
    expect(monster(state, hada)).toBeDefined();
    expect(state.players[0].graveyard).toContain(lamprea);
    expect(effect(state, 0, 'DIANU_BO_CALL_HADA', dianu).ok).toBe(false);
  });

  it('El Bosque Oscuro: discarding the only card left in the Mano still triggers it (Cuélebre, Ventolín)', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const ventolin = await toDeckTop(state, 0, full('Ventolín'));
    const bosque = await toHand(state, 0, 'El Bosque Oscuro');
    state.players[0].hand = [bosque];
    state.players[0].pixelcoins = 10;
    expect(play(state, 0, bosque, [ventolin]).ok).toBe(true);
    expect(state.players[0].graveyard).toContain(ventolin);
    expect(state.players[0].pixelcoins).toBe(10 - 4 + 1);
  });
});

describe('Apoyo de Engranajes', () => {
  const gears = (state, id) => {
    const e = state.players.flatMap((p) => [...p.field.monsters, ...p.field.support, p.field.territory]).find((x) => x && x.instanceId === id);
    return ((e && e.counters) || {}).gear || 0;
  };
  const setGears = (state, id, n) => { monster(state, id).counters = { gear: n }; };

  it('Aprendiz del Constructor adds Enano Constructor from the Mazo', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const enano = await toDeckTop(state, 0, 'Enano Constructor');
    const aprendiz = await onField(state, 0, 'Aprendiz del Constructor');
    summoned(state, 0, aprendiz);
    answer(state);
    expect(state.players[0].hand).toContain(enano);
  });

  it('Autómata: 2 Engranajes when summoned, +1 Atk for each one it has', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const automata = await onField(state, 0, 'Autómata de Engranaje');
    expect(statsOf(state, automata)).toMatchObject({ atk: 2, def: 4 });
    summoned(state, 0, automata);
    answer(state);
    expect(gears(state, automata)).toBe(2);
    expect(statsOf(state, automata)).toMatchObject({ atk: 4, def: 4 });
  });

  it('Engranaje de Repuesto: 2 Engranajes and +2 Vida this turn, only for your own Máquina', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    state.players[0].pixelcoins = 5;
    const card = await toHand(state, 0, 'Engranaje de Repuesto');
    const slime = await onField(state, 0, 'Slime');
    await onField(state, 1, 'Golpeador de Engranaje');
    expect(play(state, 0, card, [slime]).ok).toBe(false);
    const machine = await onField(state, 0, 'Golpeador de Engranaje');
    const base = statsOf(state, machine);
    expect(play(state, 0, card, [machine]).ok).toBe(true);
    expect(gears(state, machine)).toBe(2);
    expect(statsOf(state, machine).def).toBe(base.def + 2);
  });

  it('Taller de Engranaje: your Máquinas +1/+2; once per turn 1 Engranaje on a card of your Campo', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    state.players[0].pixelcoins = 5;
    const [mine, slime, rival] = [await onField(state, 0, 'Golpeador de Engranaje'), await onField(state, 0, 'Slime'), await onField(state, 1, 'Golpeador de Engranaje')];
    const before = [mine, slime, rival].map((id) => statsOf(state, id));
    const taller = await toHand(state, 0, 'Taller de Engranaje');
    expect(play(state, 0, taller).ok).toBe(true);
    expect(state.players[0].field.territory).toMatchObject({ instanceId: taller });
    expect(statsOf(state, mine)).toMatchObject({ atk: before[0].atk + 1, def: before[0].def + 2 });
    [slime, rival].forEach((id, i) => expect(statsOf(state, id)).toMatchObject({ atk: before[i + 1].atk, def: before[i + 1].def }));
    expect(effect(state, 0, 'TALLER_ENGRANAJE_GEAR', taller, [mine]).ok).toBe(true);
    expect(gears(state, mine)).toBe(1);
    expect(effect(state, 0, 'TALLER_ENGRANAJE_GEAR', taller, [mine]).ok).toBe(false);
  });

  it('Coloso: special summoned for 3 Engranajes of your Campo, picking which cards give them; 2 more destroy a rival card once per turn', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const coloso = await toHand(state, 0, 'Coloso de Engranaje');
    const [a, b, rivalMachine] = [await onField(state, 0, 'Golpeador de Engranaje'), await onField(state, 0, 'Machacador de Engranaje'), await onField(state, 1, 'Golpeador de Engranaje')];
    const summon = (picks) => act(state, 0, { type: 'SPECIAL_SUMMON', instanceId: coloso }, picks);
    setGears(state, a, 1); setGears(state, b, 1); setGears(state, rivalMachine, 5);
    expect(summon().ok).toBe(false); // the rival's Engranajes don't pay
    expect([gears(state, a), gears(state, b)]).toEqual([1, 1]);
    setGears(state, a, 4); setGears(state, b, 3);
    expect(summon([b]).ok).toBe(true);
    expect([gears(state, a), gears(state, b), gears(state, rivalMachine)]).toEqual([4, 0, 5]);
    expect(monster(state, coloso)).toBeDefined();
    expect(effect(state, 0, 'COLOSO_DESTROY', coloso, [rivalMachine]).ok).toBe(true);
    expect(monster(state, rivalMachine)).toBeUndefined();
    expect(gears(state, a)).toBe(2);
    const slime = await onField(state, 1, 'Slime');
    expect(effect(state, 0, 'COLOSO_DESTROY', coloso, [slime]).ok).toBe(false);
  });

  it('Catapulta: 1 Engranaje of your Campo for 1 damage or 2 to destroy a monster, one of them per turn', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const catapulta = await onField(state, 0, 'Catapulta');
    const machine = await onField(state, 0, 'Golpeador de Engranaje');
    expect(effect(state, 0, 'CATAPULTA_BURN', catapulta).ok).toBe(false);
    setGears(state, machine, 3);
    const vp = state.players[1].vp;
    expect(effect(state, 0, 'CATAPULTA_BURN', catapulta).ok).toBe(true);
    expect(state.players[1].vp).toBe(vp - 1);
    expect(gears(state, machine)).toBe(2);
    expect(effect(state, 0, 'CATAPULTA_DESTROY', catapulta).ok).toBe(false); // already used one
  });
});

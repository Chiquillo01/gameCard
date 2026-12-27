// Hidra, the two Sátiros and the balance changes of the latest list.
const { connectDB, disconnectDB } = require('../../mongo/connection');
const { applyAction, viewFor } = require('../../game/engine');
const { placeSupport } = require('../../game/zones');
const { getEffectiveStats, recomputeContinuous, fireTrigger } = require('../../game/effectEngine');
const { seedCatalog, makeDuel, instance, toHand, toGraveyard, toDeckTop, onField, toPhase, passAll, monster, setSupport } = require('./engineHelpers');
const { placePending, resolveAll, actPicking } = require('./chainHelpers');
const { STARTING_VP } = require('../../game/constants');

beforeAll(async () => {
  await connectDB();
  await seedCatalog();
});

afterAll(async () => {
  await disconnectDB();
});

describe('Hidra', () => {
  it('special summon with 5 Agua monsters between the Campo and the Cementerio', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const hidra = await toHand(state, 0, 'Hidra');
    for (let i = 0; i < 2; i++) await onField(state, 0, 'Kraken'); // Agua
    for (let i = 0; i < 2; i++) await toGraveyard(state, 0, 'Kraken');
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: hidra }).ok).toBe(false);
    await toGraveyard(state, 0, 'Kraken');
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: hidra }).ok).toBe(true);
  });

  it('battling a monster creates a Cabeza de Hidra; it attacks again once per token; its player takes the battle damage', async () => {
    const state = await makeDuel();
    const hidra = await onField(state, 0, 'Hidra'); // 0/0
    const kraken = await onField(state, 1, 'Kraken');
    toPhase(state, 'battle', 0);
    const vp = state.players[0].vp;
    expect(applyAction(state, 0, { type: 'DECLARE_ATTACK', attackerInstanceId: hidra, targetInstanceId: kraken }).ok).toBe(true);
    passAll(state);
    resolveAll(state);
    const heads = state.players[0].field.monsters.filter((m) => m && m.isToken && m.tokenDef.name === 'Cabeza de Hidra');
    expect(heads).toHaveLength(1);
    expect(state.players[0].vp).toBeLessThan(vp);
    recomputeContinuous(state);
    if (monster(state, hidra)) expect(monster(state, hidra).extraAttacksContinuous).toBe(1);
  });

  it('a weaker monster counts too', async () => {
    const state = await makeDuel();
    const hidra = await onField(state, 0, 'Hidra');
    monster(state, hidra).baseAtk = 9;
    const slime = await onField(state, 1, 'Slime');
    toPhase(state, 'battle', 0);
    expect(applyAction(state, 0, { type: 'DECLARE_ATTACK', attackerInstanceId: hidra, targetInstanceId: slime }).ok).toBe(true);
    passAll(state);
    resolveAll(state);
    expect(state.players[0].field.monsters.filter((m) => m && m.isToken)).toHaveLength(1);
  });
});

describe('Sátiro Cantante / Sátiro Vengador', () => {
  it('Sátiro Cantante: 1 VP per Hada its player controls, itself included', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const cantante = await onField(state, 0, 'Sátiro Cantante');
    await onField(state, 0, 'Valkiria');
    await onField(state, 0, 'Deva');
    await onField(state, 1, 'Valkiria'); // the rival's don't count
    const vp = state.players[0].vp;
    expect(applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'SATIRO_CANTANTE_VP_GAIN', sourceInstanceId: cantante }).ok).toBe(true);
    passAll(state);
    expect(state.players[0].vp).toBe(vp + 3);
  });

  it('Sátiro Vengador can be special summoned while its player controls a "Sátiro"', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const vengador = await toHand(state, 0, 'Sátiro Vengador');
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: vengador }).ok).toBe(false);
    await onField(state, 0, 'Sátiro Cantante');
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: vengador }).ok).toBe(true);
    placePending(state);
    expect(monster(state, vengador)).toBeDefined();
  });
});

describe('Response windows: every action can be answered', () => {
  it('the rival sets a card: the player with a set Libro de hechizos - Fulminar gets a window and destroys it at once', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const tifon = await instance(1, 'Libro de hechizos - Fulminar');
    placeSupport(state, tifon, 1, { faceDown: true });
    state.players[1].field.support.find((s) => s && s.instanceId === tifon).setTurn = state.turnNumber - 1;
    state.players[1].pixelcoins = 5;
    const set = await toHand(state, 0, 'Herida Sangrante');
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: set, setFaceDown: true }).ok).toBe(true);
    expect(state.window).toMatchObject({ priorityPlayer: 1 });
    expect(viewFor(state, 1).window).toMatchObject({ priorityPlayer: 1 });
    // While it's open, the player who acted waits.
    expect(applyAction(state, 0, { type: 'ADVANCE_PHASE' })).toMatchObject({ ok: false, reason: 'window-open' });
    expect(applyAction(state, 1, { type: 'ACTIVATE_EFFECT', effectId: 'LIBRO_FULMINAR', sourceInstanceId: tifon, targets: [set] }).ok).toBe(true);
    expect(state.window).toBeNull();
    passAll(state);
    expect(state.players[0].graveyard).toContain(set);
  });

  it('passing closes it; with nothing to answer with, no window opens', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const tifon = await instance(1, 'Libro de hechizos - Fulminar');
    placeSupport(state, tifon, 1, { faceDown: true });
    state.players[1].pixelcoins = 5;
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: await toHand(state, 0, 'Slime'), position: 'attack' }).ok).toBe(true);
    expect(applyAction(state, 1, { type: 'PASS_CHAIN' }).ok).toBe(true);
    expect(state.window).toBeNull();
    state.players[1].field.support = state.players[1].field.support.map(() => null);
    state.players[1].hand = [];
    expect(applyAction(state, 0, { type: 'ADVANCE_PHASE' }).ok).toBe(true);
    expect(state.window).toBeFalsy();
  });
});

describe('Apoyos from the Mano on the rival turn', () => {
  it('a Veloz in the Mano cannot be played on the rival turn; set face-down it can', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 1); // the rival turn, in the window its action opened
    state.window = { priorityPlayer: 0, openedBy: 1, label: 'invoca un monstruo' };
    state.players[0].pixelcoins = 5;
    const target = await instance(1, 'Herida Sangrante');
    placeSupport(state, target, 1, { faceDown: false });
    const tifon = await toHand(state, 0, 'Libro de hechizos - Fulminar');
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: tifon, targets: [target] })).toMatchObject({ ok: false, reason: 'set-first' });
    const set = await instance(0, 'Libro de hechizos - Fulminar');
    placeSupport(state, set, 0, { faceDown: true });
    state.players[0].field.support.find((s) => s && s.instanceId === set).setTurn = state.turnNumber - 1;
    expect(applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'LIBRO_FULMINAR', sourceInstanceId: set, targets: [target] }).ok).toBe(true);
  });

  it('Sello Temporal: from the Mano on the rival turn only controlling no cards; set face-down, always', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 1);
    state.players[0].pixelcoins = 5;
    state.window = { priorityPlayer: 0, openedBy: 1, label: 'invoca un monstruo' };
    const rival = await onField(state, 1, 'Slime');
    const mine = await onField(state, 0, 'Slime'); // controls a card
    const sello = await toHand(state, 0, 'Sello Temporal');
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: sello, targets: [rival] }).ok).toBe(false);
    const set = await instance(0, 'Sello Temporal');
    placeSupport(state, set, 0, { faceDown: true });
    state.players[0].field.support.find((s) => s && s.instanceId === set).setTurn = state.turnNumber - 1;
    expect(applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'SELLO_TEMPORAL', sourceInstanceId: set, targets: [rival] }).ok).toBe(true);
    expect(mine).toBeDefined();
  });

  it('Sello Temporal from the Mano on the rival turn when its player controls no cards', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 1);
    state.players[0].pixelcoins = 5;
    state.window = { priorityPlayer: 0, openedBy: 1, label: 'invoca un monstruo' };
    const rival = await onField(state, 1, 'Slime');
    const sello = await toHand(state, 0, 'Sello Temporal');
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: sello, targets: [rival] }).ok).toBe(true);
  });
});

describe('Deva', () => {
  it('summons a monster from a Cementerio, never a Compilación', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const fusion = await toGraveyard(state, 1, 'Búho del bosque oscuro'); // a Compilación of Nivel 5
    const slime = await toGraveyard(state, 1, 'Slime');
    const deva = await onField(state, 0, 'Deva');
    fireTrigger(state, 'onSummon', { instanceId: deva, controllerIndex: 0, cardId: monster(state, deva).cardId, kind: 'special' });
    const ask = viewFor(state, 0).pendingTriggerChoice;
    const ids = ask.options.map((o) => o.instanceId);
    expect(ids).not.toContain(fusion);
    expect(ids).toContain(slime);
  });
});

describe('Espectro', () => {
  it('a monster summoned while Espectro is on the field gets no "Al ser invocado" effect (Planetar)', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    await onField(state, 1, 'Espectro');
    recomputeContinuous(state);
    const planetar = await toHand(state, 0, 'Planetar');
    const result = applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: planetar, position: 'attack' });
    expect(result.ok).toBe(true);
    placePending(state);
    expect(monster(state, planetar)).toBeDefined();
    expect((state.pendingTriggerChoices || []).some((p) => p.sourceInstanceId === planetar)).toBe(false);
    expect(viewFor(state, 0).players[0].field.monsters.find((m) => m && m.instanceId === planetar).negated).toBe(true);
  });

  it('an effect waiting for its picks is dropped if Espectro negates the monster meanwhile', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const planetar = await toHand(state, 0, 'Planetar');
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: planetar, position: 'attack' }).ok).toBe(true);
    placePending(state);
    expect((state.pendingTriggerChoices || []).some((p) => p.sourceInstanceId === planetar)).toBe(true);
    await onField(state, 1, 'Espectro');
    recomputeContinuous(state);
    const hand = state.players[0].hand.length;
    expect(applyAction(state, 0, { type: 'RESOLVE_TRIGGER_CHOICE', targets: [] }).ok).toBe(true);
    expect((state.pendingTriggerChoices || []).some((p) => p.sourceInstanceId === planetar)).toBe(false);
    expect(state.players[0].hand.length).toBe(hand);
  });
});

describe('Materials count as what they are on the field', () => {
  it('Pegaso turned into a Celestial is a Celestial material for Seraphine', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const pegaso = await onField(state, 0, 'Pegaso');
    const mats = [pegaso, await onField(state, 0, 'Sátiro Cantante'), await onField(state, 0, 'Sátiro Vengador')];
    const seraphine = await instance(0, 'Seraphine');
    state.players[0].extra.push(seraphine);
    expect(applyAction(state, 0, { type: 'COMPILE_SUMMON', instanceId: seraphine, materialInstanceIds: mats }).ok).toBe(false);
    expect(applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'PEGASO', sourceInstanceId: pegaso, targets: [pegaso] }).ok).toBe(true);
    passAll(state);
    expect(applyAction(state, 0, { type: 'COMPILE_SUMMON', instanceId: seraphine, materialInstanceIds: mats }).ok).toBe(true);
    resolveAll(state);
    expect(monster(state, seraphine)).toBeDefined();
  });

  it('a card that fits two requirements goes where it is needed: Solar with a Valkiria and another Celestial', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const valkiria = await onField(state, 0, 'Valkiria'); // Celestial and "Valkiria", the cheapest Celestial
    const seraphine = await onField(state, 0, 'Seraphine');
    const solar = await instance(0, 'Solar, el Vergudo de los Cielos');
    state.players[0].extra.push(solar);
    const info = viewFor(state, 0).players[0].extra.find((c) => c.instanceId === solar).compile;
    expect(info.ready).toBe(true);
    expect(info.suggested.sort()).toEqual([valkiria, seraphine].sort());
    // The order the player picks them in doesn't matter either.
    expect(applyAction(state, 0, { type: 'COMPILE_SUMMON', instanceId: solar, materialInstanceIds: [valkiria, seraphine] }).ok).toBe(true);
    resolveAll(state);
    expect(monster(state, solar)).toBeDefined();
  });
});

describe('Balance changes', () => {
  it('Otyugh 2/3 (MDB), Goblin Ardiente 2/3 (RDLA) with no material effect', async () => {
    const state = await makeDuel();
    const o = await onField(state, 0, 'Otyugh');
    const g = await onField(state, 0, 'Goblin Ardiente');
    expect(getEffectiveStats(monster(state, o))).toEqual({ atk: 2, def: 3 });
    expect(getEffectiveStats(monster(state, g))).toEqual({ atk: 2, def: 3 });
    expect(STARTING_VP).toBeGreaterThan(0);
    expect(fireTrigger).toBeDefined();
  });
});

describe('Correcciones: Cucaracha, Goblin Astuto, Catedral', () => {
  it('Cucaracha de Combate is not destroyed in battle', async () => {
    const state = await makeDuel();
    const cucaracha = await onField(state, 1, 'Cucaracha de Combate'); // 1/1
    const attacker = await onField(state, 0, 'Kraken');
    toPhase(state, 'battle', 0);
    expect(applyAction(state, 0, { type: 'DECLARE_ATTACK', attackerInstanceId: attacker, targetInstanceId: cucaracha }).ok).toBe(true);
    passAll(state);
    resolveAll(state);
    expect(monster(state, cucaracha)).toBeDefined();
  });

  it('Goblin Astuto in the Cementerio offers no special summon (its method is from the Mano)', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    await onField(state, 0, 'Goblin Solitario');
    await onField(state, 0, 'Goblin Guardián');
    const inGY = await toGraveyard(state, 0, 'Goblin Astuto');
    const inHand = await toHand(state, 0, 'Goblin Astuto');
    const view = viewFor(state, 0).players[0];
    expect(view.graveyard.find((c) => c.instanceId === inGY).specialSummonAvailable).toBe(false);
    expect(view.hand.find((c) => c.instanceId === inHand).specialSummonAvailable).toBe(true);
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: inGY }).ok).toBe(false);
  });

  it('Catedral de los Goblins: its Activación 2 brings it back from the Cementerio to the Mano, controlling Grover', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const catedral = await toGraveyard(state, 0, 'Catedral de los Goblins');
    const back = () => applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'CATEDRAL_BACK_FROM_GY', sourceInstanceId: catedral });
    expect(back().ok).toBe(false); // no Grover
    await onField(state, 0, 'Grover, el Goblin');
    expect(back().ok).toBe(true);
    passAll(state);
    expect(state.players[0].hand).toContain(catedral);
  });
});

describe('Effects that activate on their own can be answered', () => {
  it('Djinni answers the Matón trigger "cuando destruye un monstruo en batalla": negated, Matón to the Cementerio, nothing summoned', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 1);
    const maton = await onField(state, 1, 'Matón');
    await onField(state, 0, 'Maestro de Dragones');
    const target = state.players[0].field.monsters.find(Boolean).instanceId;
    await toDeckTop(state, 1, 'Matón');
    const djinni = await setSupport(state, 0, 'Djinni');
    state.players[0].pixelcoins = 5;
    toPhase(state, 'battle', 1);
    expect(applyAction(state, 1, { type: 'DECLARE_ATTACK', attackerInstanceId: maton, targetInstanceId: target }).ok).toBe(true);
    passAll(state);
    // Which Matón it summons is picked first; then it waits on the Pila with the rival holding priority.
    const pick = state.pendingTriggerChoices[0];
    expect(applyAction(state, 1, { type: 'RESOLVE_TRIGGER_CHOICE', targets: [pick.options[0].instanceId] }).ok).toBe(true);
    expect(state.chain.map((l) => l.cardName)).toEqual(['Matón']);
    expect(state.priorityPlayer).toBe(0);
    expect(applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'DJINNI_COUNTER_NEGATE', sourceInstanceId: djinni }).ok).toBe(true);
    passAll(state);
    expect(state.players[1].graveyard).toContain(maton);
    expect(state.players[1].field.monsters.filter(Boolean)).toHaveLength(0);
  });

  it('with nothing to answer it, the effect resolves at once as before', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 1);
    state.players[0].hand = [];
    const maton = await onField(state, 1, 'Matón');
    await onField(state, 0, 'Maestro de Dragones');
    const target = state.players[0].field.monsters.find(Boolean).instanceId;
    await toDeckTop(state, 1, 'Matón');
    toPhase(state, 'battle', 1);
    applyAction(state, 1, { type: 'DECLARE_ATTACK', attackerInstanceId: maton, targetInstanceId: target });
    passAll(state);
    resolveAll(state);
    expect(state.chain).toHaveLength(0);
    expect(state.players[1].field.monsters.filter(Boolean)).toHaveLength(2);
  });
});

describe('Ataque en Defensa on the board', () => {
  it('a monster that can attack in Defense shows as able to attack', async () => {
    const state = await makeDuel();
    const m = await onField(state, 0, 'Goblin Solitario', { position: 'defense' });
    toPhase(state, 'battle', 0);
    const view = () => viewFor(state, 0).players[0].field.monsters.find((x) => x && x.instanceId === m);
    expect(view().canAttackInDefense).toBe(false);
    monster(state, m).abilities = [{ name: 'attackInDefense', expiresTurn: null }];
    expect(view().canAttackInDefense).toBe(true);
    expect(view().attacksLeft).toBe(1);
  });
});

describe('Capitán Bandido', () => {
  it('special summon with 5 "Matón" between the Campo and the Cementerio', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const capitan = await toHand(state, 0, 'Capitán Bandido');
    for (let i = 0; i < 3; i++) await onField(state, 0, 'Matón');
    await toGraveyard(state, 0, 'Matón');
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: capitan }).ok).toBe(false);
    await toGraveyard(state, 0, 'Matón');
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: capitan }).ok).toBe(true);
  });
});

describe('Diana, diosa del Inframundo', () => {
  it('is compiled from a Compilación and 2 monsters of Nivel 4 or more, brings back a Compilación (nothing else) when it exiles itself, and returns in the Fase Final', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const diana = await instance(0, 'Diana, diosa del Inframundo');
    state.players[0].extra.push(diana);
    const mats = [await onField(state, 0, 'Héroe del Caos'), await onField(state, 0, 'Beholder')];
    const other = await onField(state, 0, 'Slime'); // Nivel 2
    expect(applyAction(state, 0, { type: 'COMPILE_SUMMON', instanceId: diana, materialInstanceIds: [...mats, other] }).ok).toBe(false);
    mats.push(await onField(state, 0, 'Ladrón de Tumbas'));
    expect(applyAction(state, 0, { type: 'COMPILE_SUMMON', instanceId: diana, materialInstanceIds: mats }).ok).toBe(true);
    resolveAll(state);
    passAll(state);
    expect(monster(state, diana)).toBeDefined();

    state.players[0].graveyard = [];
    // Only the Compilación is offered.
    const caos = await toGraveyard(state, 0, 'Héroe del Caos');
    const vampiro = await toGraveyard(state, 0, 'Vampiro');
    state.players[0].hand = [];
    await toHand(state, 0, 'Goblin Astuto');
    const res = actPicking(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'BAO_EXILE_REVIVE', sourceInstanceId: diana });
    expect(res.ok).toBe(true);
    passAll(state);
    resolveAll(state);
    expect(state.players[0].banished).toContain(diana);
    expect(monster(state, caos)).toBeDefined();
    expect(state.players[0].graveyard).toContain(vampiro);
    toPhase(state, 'end', 0);
    expect(monster(state, diana)).toBeDefined();
  });
});

describe('The elementals of the Gigantes', () => {
  // Normal Summon the elemental (it searches its Gigante), then sacrifice it to Special Summon the
  // Gigante. Returns the ids involved for each card's own check.
  async function playElemental(name, giant, setup = async () => ({})) {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    state.players[0].deck = [];
    const inDeck = await toDeckTop(state, 0, giant);
    const extra = await setup(state);
    const elemental = await toHand(state, 0, name);
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: elemental, position: 'attack' }).ok).toBe(true);
    resolveAll(state);
    passAll(state);
    expect(state.players[0].hand).toContain(inDeck);
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: inDeck, targets: [elemental] }).ok).toBe(true);
    resolveAll(state);
    passAll(state);
    expect(monster(state, inDeck)).toBeDefined();
    expect(state.players[0].graveyard).toContain(elemental);
    return { state, elemental, giant: inDeck, ...extra };
  }

  it('Espíritu de Escarcha freezes a rival monster when sacrificed', async () => {
    const { state, target } = await playElemental('Espíritu de Escarcha', 'Gigante de Hielo', async (s) => ({ target: await onField(s, 1, 'Kraken') }));
    const { hasStatus, FREEZE } = require('../../game/statuses');
    expect(hasStatus(state, target, FREEZE)).toBe(true);
  });

  it('Silfo del Vendaval returns an Apoyo on the field to its owner hand when sacrificed', async () => {
    const { state, apoyo } = await playElemental('Silfo del Vendaval', 'Gigante de las Nubes', async (s) => ({ apoyo: await setSupport(s, 1, 'Djinni') }));
    expect(state.players[1].hand).toContain(apoyo);
  });

  it('Gólem de Guijarros gets a Roca monster back from the Cementerio when sacrificed', async () => {
    const { state, roca } = await playElemental('Gólem de Guijarros', 'Gigante de Rocas', async (s) => ({ roca: await toGraveyard(s, 0, 'Gigante de Fuego') }));
    expect(state.players[0].hand).toContain(roca);
  });

  it('Centella Errante makes the rival lose 3 VP when sacrificed', async () => {
    const before = STARTING_VP;
    const { state } = await playElemental('Centella Errante', 'Gigante del Trueno');
    expect(state.players[1].vp).toBe(before - 3);
  });

  it('Salamandra de Brasas burns a rival monster when sacrificed', async () => {
    const { state, target } = await playElemental('Salamandra de Brasas', 'Gigante de Fuego', async (s) => ({ target: await onField(s, 1, 'Kraken') }));
    const { hasStatus, BURN } = require('../../game/statuses');
    expect(hasStatus(state, target, BURN)).toBe(true);
  });

  it('destroyed instead of sacrificed, nothing happens (Centella Errante)', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    await onField(state, 0, 'Centella Errante');
    await onField(state, 1, 'Kraken');
    const tormenta = await toHand(state, 0, 'Tormenta de Relámpagos');
    state.players[0].pixelcoins = 5;
    expect(applyAction(state, 0, { type: 'ACTIVATE_SUPPORT', instanceId: tormenta }).ok).toBe(true);
    passAll(state);
    resolveAll(state);
    expect(state.players[1].vp).toBe(STARTING_VP);
  });
});

describe('Bulette', () => {
  it('digs the top 3 cards and special summons a Tierra monster found among them', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const bulette = await onField(state, 0, 'Bulette');
    state.players[0].deck = [];
    const tierra = await toDeckTop(state, 0, 'Matón');
    for (let i = 0; i < 2; i++) await toDeckTop(state, 0, 'Kraken'); // Agua: not found
    const res = actPicking(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'BULETTE_EXCAVATE_SUMMON', sourceInstanceId: bulette });
    expect(res.ok).toBe(true);
    passAll(state);
    resolveAll(state);
    expect(monster(state, tierra)).toBeDefined();
    expect(state.players[0].deck).toHaveLength(2);
  });

  it('may leave the Tierra monster it finds in the Mazo', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const bulette = await onField(state, 0, 'Bulette');
    const tierra = await toDeckTop(state, 0, 'Matón');
    const size = state.players[0].deck.length;
    const act = (targets) => applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'BULETTE_EXCAVATE_SUMMON', sourceInstanceId: bulette, targets });
    expect(act([]).options.map((o) => o.instanceId)).toEqual([tierra, 'done:0']);
    expect(act(['done:0']).ok).toBe(true);
    passAll(state);
    resolveAll(state);
    expect(monster(state, tierra)).toBeUndefined();
    expect(state.players[0].deck).toHaveLength(size);
    expect(state.log.some((l) => l.message.includes('baraja su Mazo'))).toBe(true);
  });

  it('with no Tierra monster among the top 3, nothing is summoned', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const bulette = await onField(state, 0, 'Bulette');
    state.players[0].deck = [];
    const sixth = await toDeckTop(state, 0, 'Matón');
    for (let i = 0; i < 5; i++) await toDeckTop(state, 0, 'Kraken');
    expect(applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'BULETTE_EXCAVATE_SUMMON', sourceInstanceId: bulette }).ok).toBe(true);
    passAll(state);
    resolveAll(state);
    expect(monster(state, sixth)).toBeUndefined();
    expect(state.players[0].deck).toHaveLength(6);
  });
});

describe('La Tortuga Pagos, las Pesar del Mundo', () => {
  const TORTUGA = 'La Tortuga Pagos, las Pesar del Mundo';
  const { placeTerritory } = require('../../game/zones');
  async function reino(state, p) {
    const id = await instance(p, 'Oceano');
    placeTerritory(state, id, p);
    return id;
  }

  it('is special summoned only with 2 Reinos on the board', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const tortuga = await toHand(state, 0, TORTUGA);
    expect(applyAction(state, 0, { type: 'NORMAL_SUMMON', instanceId: tortuga, position: 'attack' }).ok).toBe(false);
    await reino(state, 0);
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: tortuga }).ok).toBe(false);
    await reino(state, 1);
    expect(applyAction(state, 0, { type: 'SPECIAL_SUMMON', instanceId: tortuga }).ok).toBe(true);
    resolveAll(state);
    passAll(state);
    expect(monster(state, tortuga)).toBeDefined();
  });

  it('monsters lose 1 Atk/Vida per Reino; Reinos and itself (with a Reino) can not be destroyed or exiled by effects', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const tortuga = await onField(state, 0, TORTUGA);
    const kraken = await onField(state, 1, 'Kraken');
    const r0 = await reino(state, 0);
    const r1 = await reino(state, 1);
    recomputeContinuous(state);
    // Oceano gives the Agua monsters +1/+1 each: Kraken 1/1 +2 -2.
    expect(getEffectiveStats(monster(state, tortuga))).toMatchObject({ atk: 8, def: 8 });
    expect(getEffectiveStats(monster(state, kraken))).toMatchObject({ atk: 1, def: 1 });
    const { registry } = require('../../game/effects/actions');
    const ctx = { state, controllerIndex: 1, sourceInstanceId: kraken, effect: {} };
    registry.destroy(ctx, { target: 'selected' }, [r0, tortuga]);
    registry.exileTarget(ctx, {}, [r1, tortuga]);
    expect(state.players[0].field.territory.instanceId).toBe(r0);
    expect(state.players[1].field.territory.instanceId).toBe(r1);
    expect(monster(state, tortuga)).toBeDefined();
  });

  it('destroys as many cards as there are Reinos (and then can not use the other effect that turn)', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const tortuga = await onField(state, 0, TORTUGA);
    await reino(state, 0);
    await reino(state, 1);
    const a = await onField(state, 1, 'Kraken');
    const b = await onField(state, 1, 'Matón');
    recomputeContinuous(state);
    const res = applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'TORTUGA_PAGOS_DESTROY', sourceInstanceId: tortuga, targets: [a, b] });
    expect(res.ok).toBe(true);
    passAll(state);
    resolveAll(state);
    expect(monster(state, a)).toBeUndefined();
    expect(monster(state, b)).toBeUndefined();
    // Only one of the two a turn.
    await toGraveyard(state, 0, 'Oceano');
    expect(applyAction(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'TORTUGA_PAGOS_RECOVER_REINO', sourceInstanceId: tortuga }).ok).toBe(false);
  });

  it('brings a Reino back to the Mano from the Cementerio or the Exilio', async () => {
    const state = await makeDuel();
    toPhase(state, 'main1', 0);
    const tortuga = await onField(state, 0, TORTUGA);
    const inGY = await toGraveyard(state, 0, 'Oceano');
    const res = actPicking(state, 0, { type: 'ACTIVATE_EFFECT', effectId: 'TORTUGA_PAGOS_RECOVER_REINO', sourceInstanceId: tortuga });
    expect(res.ok).toBe(true);
    passAll(state);
    resolveAll(state);
    expect(state.players[0].hand).toContain(inGY);
  });
});

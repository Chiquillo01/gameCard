// The cards of the DAI edition (numbers 91-120): what's new in them — the Gremio de Ladrones — and the
// ones whose effect changed when they came to it.
const { connectDB, disconnectDB } = require('../../mongo/connection');
const { applyAction, viewFor } = require('../../game/engine');
const { placeSupport } = require('../../game/zones');
const { recomputeContinuous, getEffectiveStats, fireTrigger } = require('../../game/effectEngine');
const { isSpecialSummonOnly } = require('../../game/summonRules');
const cards = require('../../data/seed/cards_final.json');
const effects = require('../../data/seed/effects_final.json');
const products = require('../../data/seed/store_products_final.json');
const { registry: actions } = require('../../game/effects/actions');
const { registry: costs } = require('../../game/effects/costs');
const { registry: conditions } = require('../../game/effects/conditions');
const { seedCatalog, makeDuel, instance, toHand, toDeckTop, toGraveyard, onField, toPhase, passAll, monster, setSupport } = require('./engineHelpers');

beforeAll(async () => {
  await connectDB();
  await seedCatalog();
}, 60000);
afterAll(async () => { await disconnectDB(); });

const act = (state, p, action) => applyAction(state, p, action);
const effect = (state, p, effectId, source, targets = []) => act(state, p, { type: 'ACTIVATE_EFFECT', effectId, sourceInstanceId: source, targets });
const play = (state, p, instanceId, targets = []) => act(state, p, { type: 'ACTIVATE_SUPPORT', instanceId, targets });
const pending = (state) => (state.pendingTriggerChoices || [])[0];
const answer = (state, targets) => act(state, pending(state).controllerIndex, { type: 'RESOLVE_TRIGGER_CHOICE', targets });
const support = (state, id) => state.players.flatMap((p) => p.field.support).find((s) => s && s.instanceId === id);
const stats = (state, id) => getEffectiveStats(monster(state, id));
// Answers whatever is left to pick with the first option (zones and positions included) and passes.
function settle(state) {
  let guard = 0;
  while (guard++ < 40 && (pending(state) || state.chain.length || state.window)) {
    const p = pending(state);
    if (!p) passAll(state);
    else if (p.kind === 'slot') act(state, p.controllerIndex, { type: 'RESOLVE_TRIGGER_CHOICE', slot: p.slots[0] });
    else {
      const view = viewFor(state, p.controllerIndex).pendingTriggerChoice;
      const sent = [view.options[0].instanceId];
      for (let i = 0; i < 5; i++) {
        const res = answer(state, sent);
        if (res.reason !== 'choose-target') break;
        sent.push(res.options[0].instanceId);
      }
    }
  }
}
const attack = (state, p, attacker, target = null) => {
  const res = act(state, p, { type: 'DECLARE_ATTACK', attackerInstanceId: attacker, targetInstanceId: target });
  if (res.ok) passAll(state);
  return res;
};
async function equip(state, p, name, holder) {
  const id = await instance(p, name);
  placeSupport(state, id, p, { faceDown: false }).equippedTo = holder;
  recomputeContinuous(state);
  return id;
}
async function continuous(state, p, name) {
  const id = await instance(p, name);
  placeSupport(state, id, p, { faceDown: false });
  recomputeContinuous(state);
  return id;
}
async function duel(phase = 'main1', p = 0) {
  const state = await makeDuel();
  toPhase(state, phase, p);
  return state;
}

describe('The DAI edition', () => {
  const dai = cards.filter((c) => c.expansion === 'DAI');

  it('has its 30 cards, 91 to 120, 12/10/6/2 by rarity, and a 6-card chest', () => {
    expect(dai.map((c) => c.number)).toEqual(Array.from({ length: 30 }, (_, i) => 91 + i));
    const count = (r) => dai.filter((c) => c.rarity === r).length;
    expect(['common', 'rare', 'epic', 'legendary'].map(count)).toEqual([12, 10, 6, 2]);
    const chest = products.find((p) => p.expansion === 'DAI');
    expect(chest.reward.cards).toBe(6);
    expect(chest.dropTable.map((d) => d.count)).toEqual([3, 2, 1]);
  });

  it('every card has effects, made only of steps the engine knows', () => {
    const byId = new Map(effects.map((e) => [e._id, e]));
    dai.forEach((c) => {
      expect({ card: c.name, effects: c.effectCodes.length > 0 }).toEqual({ card: c.name, effects: true });
      c.effectCodes.forEach((id) => {
        const e = byId.get(id);
        expect({ id, exists: !!e }).toEqual({ id, exists: true });
        (e.actions || []).forEach((a) => expect({ id, fn: a.fn, known: !!actions[a.fn] }).toEqual({ id, fn: a.fn, known: true }));
        if (e.cost) expect({ id, known: !!costs[e.cost.fn] }).toEqual({ id, known: true });
        (e.conditions || []).forEach((x) => expect({ id, fn: x.fn, known: !!conditions[x.fn] }).toEqual({ id, fn: x.fn, known: true }));
      });
    });
  });

  it('"Solo invocación especial" cards can\'t be Normal Summoned; "Invocación especial" ones can', () => {
    const only = dai.filter((c) => c.category === 'monster' && isSpecialSummonOnly(c)).map((c) => c.name).sort();
    expect(only).toEqual(['Beholder', 'Bálor', 'Doppelganger', 'Jefe de Matones', 'Señora del Gremio']);
  });
});

describe('Señora del Gremio', () => {
  const search = (state, p, id) => fireTrigger(state, 'onSummon', { instanceId: id, controllerIndex: p, cardId: monster(state, id).cardId, kind: 'normal' });

  it('is special summoned with 2 Ladrones', async () => {
    const state = await duel();
    const senora = await toHand(state, 0, 'Señora del Gremio');
    await onField(state, 0, 'Cortabolsas');
    expect(act(state, 0, { type: 'SPECIAL_SUMMON', instanceId: senora }).ok).toBe(false);
    await onField(state, 0, 'Matón');
    expect(act(state, 0, { type: 'SPECIAL_SUMMON', instanceId: senora }).ok).toBe(true);
  });

  it('takes the card the rival searched, once per turn', async () => {
    const state = await duel();
    await onField(state, 1, 'Señora del Gremio');
    const found = await toDeckTop(state, 0, 'Matón');
    const informante = await onField(state, 0, 'Informante del Gremio');
    search(state, 0, informante);
    expect(answer(state, [found]).ok).toBe(true);
    expect(pending(state)).toMatchObject({ controllerIndex: 1, effectId: 'SENORA_GREMIO_INTERCEPT' });
    expect(answer(state, ['optional:yes']).ok).toBe(true);
    settle(state);
    expect(state.players[1].hand).toContain(found);
    expect(state.players[0].hand).not.toContain(found);
    // The second one of the turn stays where it is.
    const again = await toDeckTop(state, 0, 'Cortabolsas');
    search(state, 0, informante);
    answer(state, [again]);
    settle(state);
    expect(state.players[0].hand).toContain(again);
  });

  it('declining keeps its use for later in the turn', async () => {
    const state = await duel();
    await onField(state, 1, 'Señora del Gremio');
    const { drawCards } = require('../../game/draw');
    const [first] = drawCards(state, 0, 1, { fromEffect: true });
    answer(state, ['optional:no']);
    expect(state.players[0].hand).toContain(first);
    const [second] = drawCards(state, 0, 1, { fromEffect: true });
    answer(state, ['optional:yes']);
    settle(state);
    expect(state.players[1].hand).toContain(second);
  });

  it('does nothing about the draw of the Fase de Robo, nor about its own player\'s cards', async () => {
    const state = await duel();
    await onField(state, 1, 'Señora del Gremio');
    const { drawCards } = require('../../game/draw');
    drawCards(state, 1, 1, { fromEffect: true });
    expect(pending(state)).toBeUndefined();
    state.phase = 'draw';
    drawCards(state, 0, 1, { fromEffect: true });
    expect(pending(state)).toBeUndefined();
  });
});

describe('Jefe de Matones and the "Matón"', () => {
  it('takes a monster as a Ladrón without destroying the others', async () => {
    const state = await duel();
    const jefe = await onField(state, 0, 'Jefe de Matones');
    const taken = await onField(state, 1, 'Slime');
    const other = await onField(state, 1, 'Kraken');
    expect(effect(state, 0, 'JEFE_MATONES_STEAL', jefe, [taken]).ok).toBe(true);
    settle(state);
    expect(state.players[0].field.monsters.some((m) => m && m.instanceId === taken && m.familyOverride === 'Ladrón')).toBe(true);
    expect(state.players[1].field.monsters.some((m) => m && m.instanceId === other)).toBe(true);
  });

  it('gives +3/+3 to every "Matón", Ladrón de Tumbas included', async () => {
    const state = await duel();
    await onField(state, 0, 'Jefe de Matones');
    const maton = await onField(state, 0, 'Matón');
    const tumbas = await onField(state, 0, 'Ladrón de Tumbas');
    const corta = await onField(state, 0, 'Cortabolsas');
    recomputeContinuous(state);
    expect(stats(state, maton)).toEqual({ atk: 6, def: 4 });
    expect(stats(state, tumbas)).toEqual({ atk: 7, def: 6 });
    expect(stats(state, corta)).toEqual({ atk: 2, def: 2 });
  });

  it('needs 5 "Matón" between Campo and Cementerio', async () => {
    const state = await duel();
    const jefe = await toHand(state, 0, 'Jefe de Matones');
    for (let i = 0; i < 2; i++) await onField(state, 0, 'Matón');
    for (let i = 0; i < 2; i++) await toGraveyard(state, 0, 'Matón');
    expect(act(state, 0, { type: 'SPECIAL_SUMMON', instanceId: jefe }).ok).toBe(false);
    await toGraveyard(state, 0, 'Ladrón de Tumbas'); // counts as "Matón"
    expect(act(state, 0, { type: 'SPECIAL_SUMMON', instanceId: jefe }).ok).toBe(true);
  });

  it('Ladrón de Tumbas: special summoned with 2 "Matón", sends one from the Mazo once per turn', async () => {
    const state = await duel();
    const tumbas = await toHand(state, 0, 'Ladrón de Tumbas');
    await onField(state, 0, 'Matón');
    expect(act(state, 0, { type: 'SPECIAL_SUMMON', instanceId: tumbas }).ok).toBe(false);
    await onField(state, 0, 'Matón');
    expect(act(state, 0, { type: 'SPECIAL_SUMMON', instanceId: tumbas }).ok).toBe(true);
    settle(state);
    const milled = await toDeckTop(state, 0, 'Matón');
    expect(effect(state, 0, 'LADRON_TUMBAS_MILL', tumbas, [milled]).ok).toBe(true);
    settle(state);
    expect(state.players[0].graveyard).toContain(milled);
    await toDeckTop(state, 0, 'Matón');
    expect(effect(state, 0, 'LADRON_TUMBAS_MILL', tumbas)).toMatchObject({ ok: false, reason: 'once-per-turn' });
  });
});

describe('The Ladrones', () => {
  it('Informante del Gremio offers only Ladrones of Nivel 4 or less', async () => {
    const state = await duel();
    const maton = await toDeckTop(state, 0, 'Matón');
    await toDeckTop(state, 0, 'Señora del Gremio'); // Nivel 6
    await toDeckTop(state, 0, 'Slime');
    const informante = await toHand(state, 0, 'Informante del Gremio');
    expect(act(state, 0, { type: 'NORMAL_SUMMON', instanceId: informante }).ok).toBe(true);
    expect(pending(state).options.map((o) => o.instanceId)).toEqual([maton]);
    settle(state);
    expect(state.players[0].hand).toContain(maton);
  });

  it('Cortabolsas takes a random card of the rival\'s hand when it deals battle damage; used, it goes to its owner\'s Cementerio', async () => {
    const state = await duel('battle');
    const corta = await onField(state, 0, 'Cortabolsas');
    state.players[1].hand = [];
    const moneda = await toHand(state, 1, 'Moneda de la Fortuna');
    expect(attack(state, 0, corta).ok).toBe(true);
    expect(state.players[0].hand).toContain(moneda);
    expect(state.players[1].hand).toEqual([]);
    toPhase(state, 'main2', 0);
    expect(play(state, 0, moneda).ok).toBe(true);
    settle(state);
    expect(state.players[1].graveyard).toContain(moneda);
  });
});

describe('The Soportes of the Gremio', () => {
  it('Botín Robado needs a Ladrón and steals up to 2 Píxel', async () => {
    const state = await duel();
    const botin = await toHand(state, 0, 'Botín Robado');
    expect(play(state, 0, botin).ok).toBe(false);
    await onField(state, 0, 'Matón');
    state.players[0].pixelcoins = 5;
    state.players[1].pixelcoins = 1;
    expect(play(state, 0, botin).ok).toBe(true);
    settle(state);
    expect(state.players.map((p) => p.pixelcoins)).toEqual([5 - 2 + 1, 0]);
  });

  it('Emboscada en el Callejón negates the attack and brings out a "Matón" from the Mano or Cementerio', async () => {
    const state = await duel('battle');
    const card = await setSupport(state, 1, 'Emboscada en el Callejón');
    const attacker = await onField(state, 0, 'Kraken');
    const maton = await toGraveyard(state, 1, 'Matón');
    const declare = () => act(state, 0, { type: 'DECLARE_ATTACK', attackerInstanceId: attacker, targetInstanceId: null });
    expect(declare().ok).toBe(true);
    expect(effect(state, 1, 'EMBOSCADA_CALLEJON', card, [maton]).ok).toBe(false); // no Ladrón yet
    state.chain = [];
    monster(state, attacker).attacksThisTurn = 0;
    const ladron = await onField(state, 1, 'Cortabolsas');
    expect(act(state, 0, { type: 'DECLARE_ATTACK', attackerInstanceId: attacker, targetInstanceId: ladron }).ok).toBe(true);
    expect(effect(state, 1, 'EMBOSCADA_CALLEJON', card, [maton]).ok).toBe(true);
    settle(state);
    expect(monster(state, ladron)).toBeDefined();
    expect(monster(state, maton)).toBeDefined();
    expect(state.players[1].graveyard).toContain(card);
  });

  it('Daga del Gremio: only on a Ladrón, +2 Atk, and a card when that monster destroys in battle', async () => {
    const state = await duel();
    const daga = await toHand(state, 0, 'Daga del Gremio');
    const slime = await onField(state, 0, 'Slime');
    expect(play(state, 0, daga, [slime]).ok).toBe(false);
    const corta = await onField(state, 0, 'Cortabolsas');
    const maton = await onField(state, 0, 'Goblin Solitario');
    await equip(state, 0, 'Daga del Gremio', corta);
    expect(stats(state, corta).atk).toBe(4);
    toPhase(state, 'battle', 0);
    const a = await onField(state, 1, 'Slime', { position: 'defense' });
    const b = await onField(state, 1, 'Slime', { position: 'defense' });
    let hand = state.players[0].hand.length;
    attack(state, 0, maton, a); // another monster: no card
    expect(monster(state, a)).toBeUndefined();
    expect(state.players[0].hand.length).toBe(hand);
    hand = state.players[0].hand.length;
    attack(state, 0, corta, b);
    expect(state.players[0].hand.length).toBe(hand + 1);
  });

  it('Guarida del Gremio: +1 Atk to its Ladrones; one destroyed fetches another with a different name, once per turn', async () => {
    const state = await duel('battle');
    await continuous(state, 1, 'Guarida del Gremio');
    const maton = await onField(state, 1, 'Matón');
    const mine = await onField(state, 0, 'Matón');
    recomputeContinuous(state);
    expect(stats(state, maton).atk).toBe(4);
    expect(stats(state, mine).atk).toBe(3);
    await toDeckTop(state, 1, 'Matón');
    const other = await toDeckTop(state, 1, 'Cortabolsas');
    const { destroy } = require('../../game/effects/fieldActions');
    const ctx = { state, controllerIndex: 0, sourceInstanceId: null };
    destroy(ctx, { target: 'selected' }, [mine]); // the rival's Ladrón: nothing
    expect(pending(state)).toBeUndefined();
    destroy(ctx, { target: 'selected' }, [maton]);
    expect(pending(state).options.map((o) => o.instanceId)).toEqual([other]);
    settle(state);
    expect(state.players[1].hand).toContain(other);
    const third = await onField(state, 1, 'Cortabolsas');
    destroy(ctx, { target: 'selected' }, [third]);
    expect(pending(state)).toBeUndefined();
  });
});

describe('Cards whose effect changed', () => {
  it('Mimeto turns a rival\'s Soporte face-down and keeps it so while it is on the field', async () => {
    const state = await duel();
    const mimeto = await onField(state, 0, 'Mimeto');
    const guarida = await continuous(state, 1, 'Guarida del Gremio');
    const maton = await onField(state, 1, 'Matón');
    recomputeContinuous(state);
    expect(stats(state, maton).atk).toBe(4);
    expect(effect(state, 0, 'MIMETO_FLIP_SUPPORT', mimeto, [guarida]).ok).toBe(true);
    settle(state);
    expect(support(state, guarida).faceDown).toBe(true);
    expect(stats(state, maton).atk).toBe(3);
    toPhase(state, 'main1', 1);
    expect(act(state, 1, { type: 'ACTIVATE_SET_SUPPORT', instanceId: guarida })).toMatchObject({ ok: false, reason: 'flip-locked' });
    require('../../game/zones').moveToZone(state, mimeto, 'graveyard');
    recomputeContinuous(state);
    expect(act(state, 1, { type: 'ACTIVATE_SET_SUPPORT', instanceId: guarida }).ok).toBe(true);
  });

  it('Cubo Gelatinoso picks only monsters', async () => {
    const state = await duel();
    const cubo = await onField(state, 0, 'Cubo Gelatinoso');
    const slime = await onField(state, 1, 'Slime');
    await continuous(state, 1, 'Guarida del Gremio');
    const ask = effect(state, 0, 'CUBO_GELATINOSO_NEGATE', cubo);
    expect(ask.options.map((o) => o.instanceId)).toEqual([slime]);
  });

  it('Banshee deals exactly what the die shows', async () => {
    const state = await duel();
    const banshee = await onField(state, 0, 'Banshee');
    const before = state.players[1].vp;
    const roll = jest.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      expect(effect(state, 0, 'BANSHEE_DICE_DAMAGE', banshee).ok).toBe(true);
      settle(state);
    } finally { roll.mockRestore(); }
    expect(state.players[1].vp).toBe(before - 4);
  });

  it('Acechador Invisible stops growing at 6 Atk', async () => {
    const state = await duel('battle');
    const acechador = await onField(state, 0, 'Acechador Invisible');
    for (let i = 0; i < 7; i++) fireTrigger(state, 'battleDamageDealt', { instanceId: acechador, cardId: monster(state, acechador).cardId, controllerIndex: 0 });
    expect(stats(state, acechador).atk).toBe(6);
  });

  describe('Perro de la Muerte', () => {
    it('destroys the Nivel 5 or lower monster it attacks before any damage', async () => {
      const state = await duel('battle');
      const perro = await onField(state, 0, 'Perro de la Muerte');
      const can = await onField(state, 1, 'Can del Infierno'); // Nivel 5, Atk 4
      const vp = state.players.map((p) => p.vp);
      attack(state, 0, perro, can);
      expect(state.players[1].graveyard).toContain(can);
      expect(monster(state, perro)).toBeDefined();
      expect(state.players.map((p) => p.vp)).toEqual(vp);
    });

    it('not one of a higher level, nor when it is the one attacked', async () => {
      const state = await duel('battle');
      const perro = await onField(state, 0, 'Perro de la Muerte');
      const balor = await onField(state, 1, 'Bálor'); // Nivel 6, Atk 6
      attack(state, 0, perro, balor);
      expect(state.players[0].graveyard).toContain(perro);
      expect(monster(state, balor)).toBeDefined();
      const attacker = await onField(state, 0, 'Can del Infierno');
      const perro2 = await onField(state, 1, 'Perro de la Muerte');
      attack(state, 0, attacker, perro2);
      expect(monster(state, attacker)).toBeDefined();
      expect(state.players[1].graveyard).toContain(perro2);
    });

    it('when the rival can answer its effect, the battle waits for it', async () => {
      const state = await duel('battle');
      const perro = await onField(state, 0, 'Perro de la Muerte');
      const can = await onField(state, 1, 'Can del Infierno');
      await onField(state, 1, 'Djinni');
      const vp = state.players.map((p) => p.vp);
      expect(act(state, 0, { type: 'DECLARE_ATTACK', attackerInstanceId: perro, targetInstanceId: can }).ok).toBe(true);
      expect(act(state, 1, { type: 'PASS_CHAIN' }).ok).toBe(true);
      expect(state.chain.map((l) => l.cardName)).toEqual(['Perro de la Muerte']);
      expect(monster(state, can)).toBeDefined();
      passAll(state);
      expect(state.players[1].graveyard).toContain(can);
      expect(monster(state, perro)).toBeDefined();
      expect(state.players.map((p) => p.vp)).toEqual(vp);
      expect(state.pausedBattle).toBeUndefined();
    });
  });

  it('Rakshasa answers in any phase', () => {
    expect(effects.find((e) => e._id === 'RAKSHASA_NEGATE').trigger.args.phase).toBeUndefined();
  });
});

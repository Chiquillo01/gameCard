// The PvE bot: it tries its moves on a copy of the match (without seeing the rival's hidden cards),
// scores where each one leads and plays the best — so it picks sensible targets, doesn't make
// attacks it would lose, and never changes the real duel while it's thinking.
const { connectDB, disconnectDB } = require('../../mongo/connection');
const { Card } = require('../../data/Schema/card');
const { applyAction, createMatch } = require('../../game/engine');
const { runBotTurn } = require('../../game/botAI');
const { chooseAction } = require('../../game/bot/search');
const { determinize } = require('../../game/bot/simulate');
const { evaluate } = require('../../game/bot/evaluate');
const { seedCatalog, makeDuel, instance, toHand, onField, toPhase, passAll, monster } = require('./engineHelpers');
const { planTurn } = require('../../game/bot/plan');
const { signature } = require('../../game/bot/actions');
const { STARTING_VP } = require('../../game/constants');

beforeAll(async () => {
  await connectDB();
  await seedCatalog();
});

afterAll(async () => {
  await disconnectDB();
});

// The bot plays its whole turn; the human (player 0) always passes when the Pila waits on them.
function botTurn(state, bot = 1) {
  for (let i = 0; i < 40 && state.status === 'active' && (state.turnPlayer === bot || state.chain.length); i++) {
    runBotTurn(state, bot);
    if (state.chain.length && state.priorityPlayer !== bot) applyAction(state, state.priorityPlayer, { type: 'PASS_CHAIN' });
  }
}

describe('Bot decisions', () => {
  it("Relámpago: destroys the rival's strongest monster, not its own", async () => {
    const state = await makeDuel();
    const mine = await onField(state, 1, 'Slime');
    const weak = await onField(state, 0, 'Slime');
    const strong = await onField(state, 0, 'Orco Gladiador');
    await toHand(state, 1, 'Relámpago');
    toPhase(state, 'main1', 1);
    const action = chooseAction(state, 1);
    expect(action).toMatchObject({ type: 'ACTIVATE_SUPPORT' });
    expect(applyAction(state, 1, action).ok).toBe(true);
    passAll(state);
    expect(monster(state, strong)).toBeUndefined();
    expect(monster(state, weak)).toBeDefined();
    expect(monster(state, mine)).toBeDefined();
  });

  it('attacks straight at the VP when the rival has no monsters', async () => {
    const state = await makeDuel();
    const orco = await onField(state, 1, 'Orco Gladiador');
    toPhase(state, 'battle', 1);
    expect(chooseAction(state, 1)).toMatchObject({ type: 'DECLARE_ATTACK', attackerInstanceId: orco, targetInstanceId: null });
  });

  it('does not attack a stronger monster in attack position', async () => {
    const state = await makeDuel();
    await onField(state, 1, 'Slime');
    await onField(state, 0, 'Orco Gladiador');
    toPhase(state, 'battle', 1);
    const action = chooseAction(state, 1);
    expect(action === null || action.type !== 'DECLARE_ATTACK').toBe(true);
  });

  it('summons its monster from hand in its main phase', async () => {
    const state = await makeDuel();
    const orco = await toHand(state, 1, 'Orco Gladiador');
    toPhase(state, 'main1', 1);
    expect(chooseAction(state, 1)).toMatchObject({ type: 'NORMAL_SUMMON', instanceId: orco });
  });

  it("thinking never changes the real duel, and the copy hides the rival's cards", async () => {
    const state = await makeDuel();
    await onField(state, 0, 'Orco Gladiador', { position: 'defense', faceDown: true });
    await toHand(state, 0, 'Relámpago');
    await toHand(state, 1, 'Relámpago');
    await onField(state, 1, 'Orco Guerrero');
    toPhase(state, 'main1', 1);
    const before = JSON.stringify(state);
    chooseAction(state, 1);
    expect(JSON.stringify(state)).toBe(before);

    const { sim } = determinize(state, 1);
    expect(sim.players[0].hand).toHaveLength(state.players[0].hand.length);
    expect(sim.players[0].deck).toHaveLength(state.players[0].deck.length);
    expect(sim.players[0].field.monsters.filter(Boolean)).toHaveLength(1);
    // Scoring the board doesn't depend on what the rival's face-down monster really is.
    expect(evaluate(sim, 1)).toBeCloseTo(evaluate(state, 1));
  });

  it('plays a whole turn and hands it back', async () => {
    const state = await makeDuel();
    await toHand(state, 1, 'Orco Gladiador');
    await toHand(state, 1, 'Relámpago');
    await onField(state, 0, 'Slime');
    toPhase(state, 'main1', 1);
    const turn = state.turnNumber;
    botTurn(state);
    expect(state.turnPlayer).toBe(0);
    expect(state.turnNumber).toBe(turn + 1);
  });
});

// Neófito + Siervo -> Drácula loses board on its own (two monsters for one); it pays because Drácula
// then destroys the rival's blocker. Judging one move at a time, the bot never made it.
describe('Bot planning its turn', () => {
  async function draculaDuel() {
    const state = await makeDuel();
    await onField(state, 1, 'Neófito Sediento', { position: 'defense' });
    await onField(state, 1, 'Siervo de Sangre');
    const blocker = await onField(state, 0, 'Goblin Guardián', { position: 'defense' });
    const dracula = await instance(1, 'Drácula, El primer Inmortal');
    state.players[1].extra.push(dracula);
    toPhase(state, 'main1', 1);
    return { state, dracula, blocker };
  }

  it('compiles for the sake of the move that comes after it, and follows the plan', async () => {
    const { state, dracula, blocker } = await draculaDuel();
    const plan = planTurn(state, 1);
    expect(plan[0]).toMatchObject({ type: 'COMPILE_SUMMON', instanceId: dracula });
    expect(plan.length).toBeGreaterThan(1);
    botTurn(state);
    expect(monster(state, dracula)).toBeDefined();
    expect(monster(state, blocker)).toBeUndefined();
  });

  it('planning never changes the real duel, and a banned move is never the first of the plan', async () => {
    const { state } = await draculaDuel();
    const before = JSON.stringify(state);
    const [first] = planTurn(state, 1);
    expect(JSON.stringify(state)).toBe(before);
    const [other] = planTurn(state, 1, new Set([signature(first)]), [first]);
    expect(other === undefined || signature(other) !== signature(first)).toBe(true);
  });

  it('attacks with everything when nothing stops it, instead of ending the battle', async () => {
    const state = await makeDuel();
    await onField(state, 1, 'Orco Gladiador');
    await onField(state, 1, 'Slime');
    toPhase(state, 'main1', 1);
    const vp = state.players[0].vp;
    botTurn(state);
    expect(state.players[0].vp).toBeLessThan(vp - 1);
    expect(state.players[1].field.monsters.filter(Boolean).every((m) => m.position === 'attack')).toBe(true);
  });
});

// The limit of moves per turn (weights.js) stops it from choosing moves, not from answering: it used
// to do nothing at all from then on, and the duel hung.
describe('Bot past its limit of moves', () => {
  const S = require('../../game/bot/weights').search;
  const limit = S.maxActionsPerTurn;
  beforeEach(() => { S.maxActionsPerTurn = 1; });
  afterEach(() => { S.maxActionsPerTurn = limit; });

  it('still ends its turn', async () => {
    const state = await makeDuel();
    await toHand(state, 1, 'Orco Gladiador');
    toPhase(state, 'main1', 1);
    botTurn(state);
    expect(state.turnPlayer).toBe(0);
  });

  it('still passes on the Pila and answers its picks', async () => {
    const state = await makeDuel();
    await onField(state, 0, 'Orco Gladiador');
    const avis = await toHand(state, 1, 'Avís, Explorador de los Cielos');
    state.players[1].deck.push(await instance(1, 'Grifo'), await instance(1, 'Hipogrifo'));
    toPhase(state, 'main1', 1);
    expect(applyAction(state, 1, { type: 'NORMAL_SUMMON', instanceId: avis }).ok).toBe(true);
    expect(state.pendingTriggerChoices[0].controllerIndex).toBe(1); // which card it searches for
    botTurn(state);
    expect(state.turnPlayer).toBe(0);
    toPhase(state, 'battle', 0);
    expect(applyAction(state, 0, { type: 'DECLARE_ATTACK', attackerInstanceId: state.players[0].field.monsters.find(Boolean).instanceId, targetInstanceId: avis }).ok).toBe(true);
    expect(state.priorityPlayer).toBe(1);
    runBotTurn(state, 1);
    // The rival can answer Avís' effect with the Kraken it drew.
    if (state.chain.length) applyAction(state, 0, { type: 'PASS_CHAIN' });
    runBotTurn(state, 1);
    expect(state.chain).toHaveLength(0);
  });
});

describe('Bot against bot', () => {
  // Every card in the catalog, one copy each, so the bots run into as many effects as possible.
  async function catalogDeck() {
    const cards = await Card.find({ category: { $in: ['monster', 'support', 'fusion'] } }).lean();
    return {
      cards: cards.filter((c) => c.category !== 'fusion').map((card) => ({ card, amount: 1 })),
      fusionCards: cards.filter((c) => c.category === 'fusion').map((card) => ({ card, amount: 1 })),
    };
  }

  it('two bots play a duel without errors or getting stuck', async () => {
    const deck = await catalogDeck();
    const state = await createMatch({ matchId: `bvb-${Date.now()}`, playerA: 'BOT_A', deckA: deck, playerB: 'BOT_B', deckB: deck, vsBot: true, firstPlayer: 0 });
    const started = Date.now();
    let lastTurn = state.turnNumber;
    let stuck = 0;
    for (let i = 0; i < 400 && state.status === 'active' && state.turnNumber <= 20; i++) {
      const pending = state.pendingTriggerChoices && state.pendingTriggerChoices[0];
      const who = pending ? pending.controllerIndex : state.chain.length ? state.priorityPlayer : state.window ? state.window.priorityPlayer : state.turnPlayer;
      runBotTurn(state, who);
      stuck = state.turnNumber === lastTurn ? stuck + 1 : 0;
      lastTurn = state.turnNumber;
      expect(stuck).toBeLessThan(30);
    }
    expect(state.turnNumber > 8 || state.status !== 'active').toBe(true);
    expect(state.players.every((p) => p.vp <= STARTING_VP * 3)).toBe(true);
    expect(Date.now() - started).toBeLessThan(30000); // the bot thinks within a time budget
  }, 120000);
});

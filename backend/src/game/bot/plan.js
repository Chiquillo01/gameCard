// Plans the bot's own turn: instead of judging one move at a time, it tries whole lines (summon,
// then equip, then attack...) on a copy of the match and keeps the line that leaves the best board
// at the end of the turn. So it finds moves that only pay off with the next one: a cost that sets up
// a Compilación, clearing a blocker to attack straight at the VP, a boost before the battle.
//
// Three steps:
//   1. A beam search: from each of the best positions found so far, try every move (candidates.js).
//   2. The most promising lines are finished off — the attacks the bot would make afterwards — and
//      played again on other guesses of the hidden cards, so a line that only worked because of a
//      lucky draw or a lucky guess doesn't win.
//   3. The best line is compared with doing nothing more in this phase.
//
// Only the first move of the line is played; the rest is kept (memo.plan) and competes again on the
// next decision, so the bot follows its plan unless something better turns up or the rival spoils it.
const { cloneState, determinize, safeApply, answerFirst } = require('./simulate');
const { evaluate, attackPotential } = require('./evaluate');
const { candidateActions } = require('./candidates');
const { signature, toReal } = require('./actions');
const W = require('./weights');
const S = W.search;
const P = W.plan;

const newBudget = () => ({ sims: 0, until: Date.now() + P.maxMsPerDecision });
const spent = (budget, share = 1) => budget.sims >= P.maxSimsPerDecision * share || Date.now() > budget.until - P.maxMsPerDecision * (1 - share);

function tryAction(state, who, action, budget) {
  budget.sims++;
  const sim = cloneState(state);
  const res = safeApply(sim, who, action);
  return { sim, res };
}

// The bot's own pending pick, answered with the option that leaves it best (one pick at a time).
function answerBest(state, me, pending, budget) {
  if (pending.controllerIndex !== me || pending.kind === 'slot' || pending.kind === 'position') return null;
  const targets = [];
  for (let round = 0; round < S.maxPickDepth; round++) {
    const { sim, res } = tryAction(state, me, { type: 'RESOLVE_TRIGGER_CHOICE', targets }, budget);
    if (!res) return null;
    if (res.ok) return sim;
    if (res.reason !== 'choose-target' || !res.options || !res.options.length) return null;
    let best = null;
    res.options.slice(0, S.maxOptions).forEach((option) => {
      const picked = [...targets, option.instanceId];
      const next = tryAction(state, me, { type: 'RESOLVE_TRIGGER_CHOICE', targets: picked }, budget);
      if (!next.res || !next.res.ok) return;
      const score = evaluate(next.sim, me);
      if (!best || score > best.score) best = { score, sim: next.sim };
    });
    if (best) return best.sim;
    targets.push(res.options[0].instanceId); // it needs more picks than one
  }
  return null;
}

// Plays the line on until nothing is waiting (see simulate.settle), choosing the bot's own picks.
// Returns the settled state — another copy when a pick was made.
function settleFor(start, me, budget) {
  let state = start;
  for (let guard = 0; guard < 40 && state.status === 'active'; guard++) {
    const pending = state.pendingTriggerChoices && state.pendingTriggerChoices[0];
    if (pending) {
      const answered = answerBest(state, me, pending, budget);
      if (answered) state = answered;
      else if (!answerFirst(state, pending)) return state;
      continue;
    }
    if (!state.chain.length && !state.window) return state;
    const who = state.chain.length ? state.priorityPlayer : state.window.priorityPlayer;
    const res = safeApply(state, who, { type: 'PASS_CHAIN' });
    if (!res || !res.ok) return state;
  }
  return state;
}

// Every way of playing `action` from `state` (one per option it asks to pick), as settled states.
// `whole`: tries them all even with the budget spent.
function outcomes(state, me, action, budget, { depth = 0, whole = false } = {}) {
  if (!whole && spent(budget)) return [];
  const { sim, res } = tryAction(state, me, action, budget);
  if (!res) return [];
  if (res.ok) return [{ action, state: settleFor(sim, me, budget) }];
  if (res.reason !== 'choose-target' || !res.options || !res.options.length || depth >= S.maxPickDepth) return [];
  return res.options
    .slice(0, depth === 0 ? S.maxOptions : S.maxDeepOptions)
    .flatMap((option) => outcomes(state, me, { ...action, targets: [...(action.targets || []), option.instanceId] }, budget, { depth: depth + 1, whole }));
}

// How promising a position is in the middle of the turn: the board, plus the attacks still to come.
function promise(state, me) {
  const score = evaluate(state, me);
  if (state.status !== 'active' || state.turnPlayer !== me || !['main1', 'battle'].includes(state.phase)) return score;
  if (state.phase === 'main1' && state.firstTurn) return score;
  return score + P.attackNow * attackPotential(state, me);
}

// Two orders of the same moves lead to the same position: only one of them is worth exploring.
function positionKey(state) {
  const side = (p) => [
    p.vp, p.pixelcoins, p.normalSummonUsed, [...p.hand].sort(), p.graveyard.length, p.banished.length, p.extra.length, p.deck.length,
    p.field.monsters.filter(Boolean).map((m) => [m.instanceId, m.position, !!m.faceDown, m.attacksThisTurn || 0, m.atkMod, m.defMod, m.baseAtk, m.baseDef, (m.materials || []).length].join()).sort(),
    p.field.support.filter(Boolean).map((s) => [s.instanceId, !!s.faceDown, s.equippedTo].join()).sort(),
    p.field.territory && p.field.territory.instanceId,
  ];
  return JSON.stringify([state.phase, state.players.map(side)]);
}

// The rest of the turn after a line: into the battle, making the best attack each time while one
// improves the position. Returns the score of the board it leaves. It always runs to the end: lines
// are only comparable when every one of them got its attacks (the budget is checked between lines).
function finishTurn(start, me, budget) {
  let state = start;
  if (state.status === 'active' && state.turnPlayer === me && state.phase === 'main1' && !state.firstTurn) {
    const { sim, res } = tryAction(state, me, { type: 'ADVANCE_PHASE' }, budget);
    if (res && res.ok) state = settleFor(sim, me, budget);
  }
  let score = evaluate(state, me);
  for (let n = 0; n < P.maxAttacks && state.status === 'active' && state.phase === 'battle' && state.turnPlayer === me; n++) {
    let best = null;
    candidateActions(state, me).filter((a) => a.type === 'DECLARE_ATTACK').forEach((action) => {
      outcomes(state, me, action, budget, { whole: true }).forEach((o) => {
        const value = evaluate(o.state, me);
        const rank = promise(o.state, me);
        if (value > score + S.minGain && (!best || rank > best.rank)) best = { value, rank, state: o.state };
      });
    });
    if (!best) break;
    state = best.state;
    score = best.value;
  }
  return score;
}

// A real card's id as it's called in one copy (a hidden rival card gets another identity in it).
function fromReal(action, back) {
  const ids = Object.fromEntries(Object.entries(back).map(([simId, realId]) => [realId, simId]));
  return toReal(action, ids);
}

// The score of playing `steps` (real ids) and then finishing the turn, on one copy of the match.
// A step that turns out not to be possible there ends the line.
function playLine(copy, me, steps, budget) {
  let state = copy.sim;
  let done = 0;
  for (const step of steps) {
    if (state.status !== 'active' || state.turnPlayer !== me) break;
    const { sim, res } = tryAction(state, me, fromReal(step, copy.back), budget);
    if (!res || !res.ok) break;
    state = settleFor(sim, me, budget);
    done++;
  }
  return { done, score: finishTurn(state, me, budget) };
}

// The line to play now ([] = nothing worth doing: move on to the next phase).
function planTurn(state, me, banned = new Set(), previous = null) {
  const budget = newBudget();
  const root = determinize(state, me);

  // 1. Beam search.
  const seen = new Set([positionKey(root.sim)]);
  let beam = [{ state: root.sim, steps: [], score: promise(root.sim, me) }];
  const found = [];
  for (let depth = 0; depth < P.maxDepth && beam.length && !spent(budget, P.searchShare); depth++) {
    const next = [];
    for (const node of beam) {
      if (node.state.status !== 'active' || node.state.turnPlayer !== me || node.state.phase !== state.phase) continue;
      const moves = candidateActions(node.state, me).filter((a) => !banned.has(signature(a)));
      for (const move of moves) {
        if (spent(budget, P.searchShare)) break;
        for (const o of outcomes(node.state, me, move, budget)) {
          const key = positionKey(o.state);
          if (seen.has(key)) continue;
          seen.add(key);
          const steps = [...node.steps, toReal(o.action, root.back)];
          next.push({ state: o.state, steps, score: promise(o.state, me) - P.stepCost * steps.length });
        }
      }
    }
    next.sort((a, b) => b.score - a.score);
    beam = next.slice(0, P.beamWidth);
    found.push(...beam);
  }

  // 2. The best lines (and the plan already under way) against doing nothing, on several copies.
  found.sort((a, b) => b.score - a.score);
  const lines = found.slice(0, P.finalists).map((n) => ({ steps: n.steps, bonus: 0 }));
  if (previous && previous.length && !banned.has(signature(previous[0]))) lines.unshift({ steps: previous, bonus: P.keepPlan });
  if (!lines.length) return [];
  const totals = lines.map(() => 0);
  const firstWorks = lines.map(() => false);
  let nothing = 0;
  let samples = 0;
  for (let i = 0; i < P.samples && (i === 0 || !spent(budget)); i++) {
    const copy = i === 0 ? root : determinize(state, me);
    // Moving on from the Fase Principal still leaves the attacks; moving on from the battle doesn't.
    const idle = state.phase === 'battle' ? evaluate(copy.sim, me) : finishTurn(copy.sim, me, budget);
    const results = [];
    for (const line of lines) {
      // Out of time: the first copy keeps the lines compared so far (best first), a later one is dropped.
      if (results.length && spent(budget)) break;
      results.push(playLine(copy, me, line.steps, budget));
    }
    if (i === 0) lines.length = results.length;
    else if (results.length < lines.length) break;
    nothing += idle;
    results.forEach(({ done, score }, n) => {
      if (done) firstWorks[n] = true;
      totals[n] += score;
    });
    samples++;
  }

  // 3. The winner, if it beats doing nothing.
  let best = null;
  lines.forEach((line, n) => {
    if (!firstWorks[n]) return;
    const score = totals[n] / samples - P.stepCost * line.steps.length + line.bonus;
    if (!best || score > best.score) best = { score, steps: line.steps };
  });
  return best && best.score > nothing / samples + S.minGain ? best.steps : [];
}

module.exports = { planTurn };

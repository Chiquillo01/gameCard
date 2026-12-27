import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { toast } from 'react-toastify';
import 'react-toastify/dist/ReactToastify.css';
import styles from './duel.module.css';
import { getUserDecks } from '../../../../lib/utils/apiDeck';
import { startPveDuel, getDuelState, sendDuelAction } from '../../../../lib/utils/apiDuel';
import { fetchCards } from '../../../../lib/utils/apiCard';
import CardFace from '../CreateNewDeck/CardModal/CardFace';
import { getSocket } from '../../../../lib/socket';
import { isDeckPlayable, hasHiddenCards } from '../../../../lib/utils/deckRules';
import { PHASE_LABELS, STATUS_ICONS, PhaseTracker, GuideBar, guideFor, forecastBattle, ChainBar, WindowBar, DetailsPanel, LastBattlePanel, trend, PHASES } from './DuelInfo';
import { ChoiceOptionList } from './ChoiceOptions';
import CompileModal from './CompileModal';
import { DuelChat, useDuelChat } from './DuelChat';
import { PIXELCOIN_ICON, PIXELGEM_ICON } from '../../../../lib/utils/storeConstants';


const PILE_LABELS = { graveyard: 'Cementerio', banished: 'Exilio', materials: 'Materiales', extra: 'Mazo-C' };

// "WASP_SWARM_GRAVE" -> "Wasp Swarm Grave" — the server only sends an effect id, no human label.
const formatEffectId = (id) =>
  id
    .toLowerCase()
    .split('_')
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');

const showToast = (type, message) =>
  toast[type](message, {
    autoClose: 2500,
    hideProgressBar: true,
    closeOnClick: true,
    pauseOnHover: true,
    draggable: true,
    theme: 'dark',
  });

const DuelPage = () => {
  const { matchId } = useParams();
  const navigate = useNavigate();
  const [decks, setDecks] = useState([]);
  const [selectedDeckId, setSelectedDeckId] = useState('');
  const [starting, setStarting] = useState(false);
  const [view, setView] = useState(null);
  const [selectedAttacker, setSelectedAttacker] = useState(null);
  // A monster from hand is waiting on the player to pick attack/defense/set.
  const [pendingSummon, setPendingSummon] = useState(null);
  // A Veloz/Contraefecto support from hand is waiting on activate-now-vs-set-face-down.
  const [pendingSupportChoice, setPendingSupportChoice] = useState(null);
  // One of your own monsters was clicked in a main phase: pick the position to switch it to.
  const [pendingPosition, setPendingPosition] = useState(null);
  // Fusion in progress: the Compilación card plus the material instanceIds picked so far.
  const [fusion, setFusion] = useState(null);
  // Rulebook: the player chooses where on the board a card lands. Set once what to place is known
  // (a Normal/Special Summon, a support placement, a Compilación) but before it's sent: the board's
  // own empty zones become clickable — { zone: 'monster'|'support', action, freeing }.
  const [pendingBoardSlot, setPendingBoardSlot] = useState(null);
  // A Cementerio/Exilio/Mazo-C pile the player clicked open: { side: 'me'|'enemy', zone }.
  const [openPile, setOpenPile] = useState(null);
  // The server asked us to pick a target for the action we just sent (a search effect's matches
  // from the deck/cementerio, or an Equipo card's legal monsters): { action, options }.
  const [pendingChoice, setPendingChoice] = useState(null);
  const socketRef = useRef(null);
  // Every card's full data (art, effect text, ...) by id, fetched once for the hover preview, and
  // the card the cursor last rested on.
  const [cardsById, setCardsById] = useState({});
  const [hovered, setHovered] = useState(null);
  // Wide screens: one column left of the board shows either the enlarged card or the info panel
  // (guide, details, log). The player's pick is remembered between duels.
  const [leftView, setLeftViewState] = useState(() => localStorage.getItem('duelLeftView') || 'card');
  const setLeftView = (v) => {
    setLeftViewState(v);
    localStorage.setItem('duelLeftView', v);
  };

  useEffect(() => {
    fetchCards()
      .then((res) => setCardsById(Object.fromEntries(res.data.map((c) => [c._id, c]))))
      .catch(() => {});
  }, []);
  const chat = useDuelChat(matchId, view ? view.you : null, leftView === 'card');
  const logRef = useRef(null);
  const lastLogAt = view && view.log.length ? view.log[view.log.length - 1].at : 0;

  // Keep the newest log line in sight.
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [lastLogAt]);

  // Atk/Vida and VP changes between two updates float over the card/badge for a moment
  // ("+2 Atk", "-3 VP"), so a buff, a debuff or a hit is seen as it happens.
  const flashes = useStatFlashes(view);

  const boardRef = useRef(null);
  const fieldsRef = useRef(null);
  const handCount = view ? view.players[view.you].hand.length : 0;
  const { width: boardWidth, side: sideWidth, slotHeight } = useBoardWidth(boardRef, fieldsRef, [!!view, handCount]);

  // A short banner when the turn passes from one player to the other.
  const [turnBanner, setTurnBanner] = useState(null);
  const turnKey = view ? `${view.turnNumber}:${view.turnPlayer}` : null;
  const prevTurnKey = useRef(null);
  useEffect(() => {
    if (!view || view.status !== 'active') return undefined;
    const first = prevTurnKey.current === null;
    prevTurnKey.current = turnKey;
    if (first) return undefined;
    setTurnBanner(view.turnPlayer === view.you ? `Turno ${view.turnNumber} · ¡Tu turno!` : `Turno ${view.turnNumber} · Turno de ${view.players[view.turnPlayer].name}`);
    const t = setTimeout(() => setTurnBanner(null), 1600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turnKey]);

  useEffect(() => {
    if (matchId) return;
    getUserDecks().then(setDecks);
  }, [matchId]);

  // A view update can itself carry a pending choice — an automatic trigger's search (Avispa de
  // Obsidiana, Nido de Avispas...) waiting on this viewer's pick, not just a failed action's
  // choose-target. Reuses the same picker modal as ACTIVATE_SUPPORT/ACTIVATE_EFFECT's.
  const applyView = (data) => {
    setView(data);
    // A 'slot' choice (Avispa Mutante summoning itself) is answered on the board, not in the modal.
    if (data && data.pendingTriggerChoice && data.pendingTriggerChoice.kind === 'slot') {
      setPendingChoice(null);
    } else if (data && data.pendingTriggerChoice) {
      // An automatic effect's pick, or which cards to discard (hand limit, a rival's effect).
      setPendingChoice({ action: { type: 'RESOLVE_TRIGGER_CHOICE' }, options: data.pendingTriggerChoice.options, prompt: data.pendingTriggerChoice.prompt, forced: true });
    }
  };

  const refreshState = useCallback(async (id) => {
    try {
      const data = await getDuelState(id);
      applyView(data);
    } catch (e) {
      showToast('error', 'No se pudo cargar la partida.');
    }
  }, []);

  useEffect(() => {
    if (!matchId) return;
    refreshState(matchId);

    // The tab's shared connection (lib/socket.js): only this listener is removed on the way out.
    const socket = getSocket();
    socketRef.current = socket;
    const onState = (data) => {
      if (data.id === matchId) applyView(data);
    };
    socket.on('duel:state', onState);

    return () => socket.off('duel:state', onState);
  }, [matchId, refreshState]);

  const handleStart = async () => {
    if (!selectedDeckId) return;
    setStarting(true);
    try {
      const data = await startPveDuel(selectedDeckId);
      navigate(`/duel/${data.id}`);
    } catch (e) {
      showToast('error', 'No se pudo iniciar la partida. ¿Tu mazo cumple los requisitos?');
    } finally {
      setStarting(false);
    }
  };

  const act = async (action) => {
    if (!matchId) return;
    try {
      const result = await sendDuelAction(matchId, action);
      applyView(result.state); // may itself open the picker if the new state has a trigger waiting
      if (!result.ok) {
        // Not a rule violation — the server needs the player to pick which of these it means.
        if (result.reason === 'choose-target' && result.options && result.options.length) {
          setPendingChoice({ action, options: result.options, prompt: result.prompt, forced: action.type === 'RESOLVE_TRIGGER_CHOICE' });
        } else {
          showToast('error', humanizeReason(result.reason));
        }
      } else if (!(result.state && result.state.pendingTriggerChoice) || result.state.pendingTriggerChoice.kind === 'slot') {
        setPendingChoice(null);
      }
      return result;
    } catch (e) {
      showToast('error', 'Error al procesar la acción.');
      return { ok: false };
    }
  };

  // A phase picked on the tracker: the turn steps forward one phase at a time until it gets there,
  // pausing while a response window, the Pila or a pick is open (each phase change can open one).
  // "Final" goes on to pass the turn once the End Phase's own effects have been dealt with.
  const [phaseTarget, setPhaseTarget] = useState(null); // { phase, turn }
  const advancingRef = useRef(false);
  const goToPhase = (phase) => {
    if (!view) return;
    setPhaseTarget({ phase, turn: view.turnNumber, passTurn: phase === 'end' });
  };
  useEffect(() => {
    if (!phaseTarget || !view || advancingRef.current) return;
    const order = PHASES.map((p) => p.id);
    const gone = view.status !== 'active' || view.turnPlayer !== view.you || view.turnNumber !== phaseTarget.turn;
    const reached = order.indexOf(view.phase) >= order.indexOf(phaseTarget.phase);
    if (gone || (reached && !phaseTarget.passTurn)) {
      setPhaseTarget(null);
      return;
    }
    // Wait for whatever the last step opened (End Phase triggers included) to be answered.
    if (view.chain || view.window || view.pendingTriggerChoice || pendingChoice) return;
    advancingRef.current = true;
    act({ type: 'ADVANCE_PHASE' }).then((r) => {
      advancingRef.current = false;
      if (!r || !r.ok) setPhaseTarget(null);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, phaseTarget, pendingChoice]);

  const cancelPendingChoices = () => {
    setPendingSummon(null);
    setPendingSupportChoice(null);
    setPendingPosition(null);
    setFusion(null);
    setSelectedAttacker(null);
    setPendingBoardSlot(null);
  };

  // The player picked one of the options the server offered for a pending choose-target action:
  // resend the same action with that pick added to whatever was already chosen — a cost needing
  // more than one card (Inferno's "descarta 2 Dragones") re-asks for the rest instead of grabbing
  // them itself, so this has to accumulate picks across rounds rather than replace them.
  const chooseTarget = (instanceId) => {
    if (!pendingChoice) return;
    const targets = [...(pendingChoice.action.targets || []), instanceId];
    act({ ...pendingChoice.action, targets });
  };

  // Only one decision can be open at a time: opening a new one replaces whatever was pending, so the
  // single panel always shows the card that was just picked.
  const closeChoices = () => {
    setPendingSummon(null);
    setPendingSupportChoice(null);
    setPendingPosition(null);
    setFusion(null);
    setPendingChoice(null);
    setPendingBoardSlot(null);
  };

  const confirmPositionChange = (position) => {
    if (!pendingPosition) return;
    act({ type: 'CHANGE_POSITION', instanceId: pendingPosition.instanceId, position });
    setPendingPosition(null);
  };

  // `preset`: materials already picked (the Mazo-C's suggestion) — the player can still change them.
  const startFusion = (card, preset = []) => {
    closeChoices();
    setFusion({ instanceId: card.instanceId, materials: new Set(preset) });
    setOpenPile(null);
  };

  const onHandCardClick = (card) => {
    const isMyTurn = view.turnPlayer === view.you;
    const isMainPhase = view.phase === 'main1' || view.phase === 'main2';
    const chainOpen = !!view.chain;
    const canRespondToChain = (chainOpen && view.chain.priorityPlayer === view.you) || (!!view.window && view.window.priorityPlayer === view.you);
    // Rulebook, Velocidades: an Apoyo Veloz/Contraefecto (Speed 2/3) can be activated from hand in
    // any phase of its controller's own turn, not just Main Phase — and, like any Speed 2+ card,
    // as a response whenever it's this player's priority on an open Pila.
    const isFastSupport = card.category === 'support' && (card.subtype === 'instant' || card.subtype === 'counter');
    const canPlayNow = canRespondToChain || (isMyTurn && (isMainPhase || isFastSupport));
    if (!canPlayNow) {
      showToast('info', chainOpen ? 'Ahora mismo le toca responder al rival.' : 'Solo puedes jugar cartas en tu fase principal.');
      return;
    }

    if (fusion) {
      if (card.instanceId === fusion.instanceId || card.category !== 'monster') return;
      // Rulebook: Compilación materials come from the field, not hand, unless the card's own
      // recipe names "hand" for a specific requirement — check the real data instead of assuming.
      const fusionCardData = cardsById[cardInPlay(fusion.instanceId)?.cardId];
      const materialReqs = fusionCardData?.activationCost?.args?.materials || [];
      const allowsHand = materialReqs.some((m) => (m.zone ? [].concat(m.zone).includes('hand') : false));
      if (!allowsHand) {
        showToast('info', 'Esta Compilación solo acepta materiales que ya estén en tu Campo.');
        return;
      }
      toggleFusionMaterial(card.instanceId);
      return;
    }

    if (card.category === 'fusion') {
      startFusion(card);
      return;
    }

    closeChoices();

    if (card.category === 'support') {
      // The Territorio has its own zone and can't be set; every other support can be activated
      // now or set in the support zone.
      if (card.subtype !== 'field') {
        setPendingSupportChoice(card.instanceId);
        return;
      }
      act({ type: 'ACTIVATE_SUPPORT', instanceId: card.instanceId });
      return;
    }

    // Rulebook: a monster whose invocation method says "Solo puede..." can only be special
    // summoned — with no Normal Summon option at all, its own card click just does that directly.
    if (card.normalSummonable === false) {
      if (card.specialSummonAvailable) {
        placeOnBoard('monster', { type: 'SPECIAL_SUMMON', instanceId: card.instanceId });
      } else {
        showToast('error', humanizeReason(card.cannotBeSummoned ? 'cannot-be-summoned' : 'special-summon-only'));
      }
      return;
    }

    // With both ways open (e.g. Avispa gigante), ask which one first — the Normal Summon slot for
    // the turn is only checked once that's the one picked.
    setPendingSummon({ instanceId: card.instanceId, stage: card.specialSummonAvailable ? 'method' : 'position' });
  };

  const toggleFusionMaterial = (instanceId) => {
    setFusion((prev) => {
      if (!prev) return prev;
      const materials = new Set(prev.materials);
      if (materials.has(instanceId)) materials.delete(instanceId);
      else materials.add(instanceId);
      return { ...prev, materials };
    });
  };

  // Which of the player's own board zones are empty right now — `freeing` lets a Compilación
  // count the slots its own field materials are about to vacate as available too.
  const emptySlots = (zone, freeing = []) => {
    const arr = zone === 'monster' ? me.field.monsters : me.field.support;
    return arr.reduce((acc, entry, i) => (entry === null || (entry && freeing.includes(entry.instanceId)) ? [...acc, i] : acc), []);
  };

  // Rulebook: the player chooses where on the board a card lands, not the engine — same "ask only
  // when it's a real choice" rule as everywhere else (cost payers, search picks): with 0 or 1
  // legal empty zone there's nothing to decide, otherwise the board's own empty zones light up.
  const placeOnBoard = async (zone, action, { freeing = [], onSuccess } = {}) => {
    const free = emptySlots(zone, freeing);
    if (free.length > 1) {
      setPendingBoardSlot({ zone, action, freeing, onSuccess });
      return;
    }
    const result = await act({ ...action, slot: free[0] });
    if (result?.ok && onSuccess) onSuccess();
  };

  // A card that summons itself (Avispa Mutante: "Si es añadida a tu Mano... invocarlo
  // inmediatamente") still lands where the player says — the server holds the duel until they
  // pick one of its legal zones. It comes from the view, so no local cancel can drop it.
  const triggerSlot = view?.pendingTriggerChoice?.kind === 'slot' ? view.pendingTriggerChoice : null;
  const boardSlotPicker = triggerSlot
    ? { zone: triggerSlot.zone, action: { type: 'RESOLVE_TRIGGER_CHOICE' }, freeing: [], slots: triggerSlot.slots, card: triggerSlot.card, forced: true, prompt: triggerSlot.prompt }
    : pendingBoardSlot;

  const pickBoardSlot = async (slot) => {
    if (!boardSlotPicker) return;
    const { action, onSuccess } = boardSlotPicker;
    setPendingBoardSlot(null);
    const result = await act({ ...action, slot });
    if (result?.ok && onSuccess) onSuccess();
  };

  const confirmSummon = (position, faceDown) => {
    if (!pendingSummon) return;
    const instanceId = pendingSummon.instanceId;
    setPendingSummon(null);
    placeOnBoard('monster', { type: 'NORMAL_SUMMON', instanceId, position, faceDown });
  };

  const confirmSpecialSummon = () => {
    if (!pendingSummon) return;
    const instanceId = pendingSummon.instanceId;
    setPendingSummon(null);
    placeOnBoard('monster', { type: 'SPECIAL_SUMMON', instanceId });
  };

  const confirmSupportChoice = (setFaceDown) => {
    if (!pendingSupportChoice) return;
    const instanceId = pendingSupportChoice;
    setPendingSupportChoice(null);
    placeOnBoard('support', { type: 'ACTIVATE_SUPPORT', instanceId, setFaceDown });
  };

  const confirmFusion = () => {
    if (!fusion) return;
    // A material already on the board frees its own slot — the compiled monster can land there too.
    const freeing = [...fusion.materials].filter((id) => me.field.monsters.some((m) => m && m.instanceId === id));
    placeOnBoard(
      'monster',
      { type: 'COMPILE_SUMMON', instanceId: fusion.instanceId, materialInstanceIds: [...fusion.materials] },
      { freeing, onSuccess: () => setFusion(null) }
    );
  };

  // What the preview panel shows: the hovered card as printed (base Atk/Vida; the current ones are on
  // the stat bar over the card and in Detalles). Tokens have no card data, so they get a stub.
  const previewCard = (() => {
    if (!hovered) return null;
    if (hovered.isToken) return { name: hovered.name, category: 'monster', atk: hovered.atk, def: hovered.def, effect: 'Ficha de monstruo.' };
    const card = cardsById[hovered.cardId];
    if (!card) return null;
    return card;
  })();

  // Clicking one of your own face-down supports in a main phase activates it (Veloz/Contraefecto
  // cards have their own effect buttons instead).
  const onFieldSupportClick = (support) => {
    if (!support.faceDown || support.subtype === 'instant' || support.subtype === 'counter') return;
    if (view.turnPlayer !== view.you) return;
    if (view.phase !== 'main1' && view.phase !== 'main2') return;
    act({ type: 'ACTIVATE_SET_SUPPORT', instanceId: support.instanceId });
  };

  const onFieldMonsterClick = (monster, isOwn) => {
    if (!monster) return;
    if (fusion) {
      if (isOwn) toggleFusionMaterial(monster.instanceId);
      return;
    }
    if (isOwn) {
      if (view.turnPlayer !== view.you) return;
      if (view.phase === 'main1' || view.phase === 'main2') {
        closeChoices();
        setPendingPosition({ instanceId: monster.instanceId, faceDown: monster.faceDown, position: monster.position });
        return;
      }
      if (view.phase !== 'battle') return;
      setSelectedAttacker(monster.instanceId === selectedAttacker ? null : monster.instanceId);
      return;
    }
    if (!selectedAttacker) return;
    act({ type: 'DECLARE_ATTACK', attackerInstanceId: selectedAttacker, targetInstanceId: monster.instanceId });
    setSelectedAttacker(null);
  };

  const onDirectAttack = () => {
    if (!selectedAttacker) return;
    act({ type: 'DECLARE_ATTACK', attackerInstanceId: selectedAttacker, targetInstanceId: null });
    setSelectedAttacker(null);
  };

  const activateEffect = (effectId, sourceInstanceId) => {
    act({ type: 'ACTIVATE_EFFECT', effectId, sourceInstanceId });
    setOpenPile(null);
  };

  if (!matchId) {
    return (
      <div className={styles.duelPage}>
        <div className={styles.pickerWrapper}>
          <div className={styles.titleBanner}>
            <div className={styles.titlePlaque}>
              <div className={styles.titleText}>Nueva Partida</div>
            </div>
          </div>

          <div className={styles.picker}>
            <select
              className={styles.deckSelect}
              value={selectedDeckId}
              onChange={(e) => setSelectedDeckId(e.target.value)}
            >
              <option value=''>Elige un mazo</option>
              {decks.map((d) => (
                <option key={d._id} value={d._id} disabled={!isDeckPlayable(d)}>
                  {d.deckTitle}
                  {isDeckPlayable(d) ? '' : hasHiddenCards(d) ? ' (cartas no disponibles)' : ' (incompleto)'}
                </option>
              ))}
            </select>
            {selectedDeckId && !isDeckPlayable(decks.find((d) => d._id === selectedDeckId) || {}) && (
              <p className={styles.deckWarning}>
                {hasHiddenCards(decks.find((d) => d._id === selectedDeckId) || {})
                  ? 'Este mazo lleva cartas de ediciones que aún no se pueden jugar.'
                  : 'Este mazo no tiene entre 40 y 50 cartas (o supera las 10 de Compilación) — termínalo antes de jugar.'}
              </p>
            )}
            <button
              className={styles.startButton}
              disabled={!selectedDeckId || starting || !isDeckPlayable(decks.find((d) => d._id === selectedDeckId) || {})}
              onClick={handleStart}
            >
              {starting ? 'Iniciando...' : 'Jugar contra la IA'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!view) return <div className={styles.duelPage}>Cargando partida...</div>;

  const you = view.you;
  const opp = you === 0 ? 1 : 0;
  const isMyTurn = view.turnPlayer === you;
  const me = view.players[you];
  const enemy = view.players[opp];
  const attackerView = selectedAttacker && me.field.monsters.find((m) => m && m.instanceId === selectedAttacker);
  const canAttackDirectly = !!attackerView && attackerView.canAttackDirectly && !view.chain;

  // `inline` renders plain buttons in a row (for the pile modal's list); the default is a small
  // dropdown that pops up above the card (for a slot out on the field).
  const renderEffectButtons = (card, inline = false) => {
    if (!card.availableEffects || !card.availableEffects.length) return null;
    return (
      <div className={inline ? styles.effectButtonsInline : styles.effectButtons}>
        {card.availableEffects.map((effectId) => {
          const label = (card.effectLabels && card.effectLabels[effectId]) || formatEffectId(effectId);
          return (
            <button
              key={effectId}
              className={styles.effectButton}
              onClick={(e) => {
                e.stopPropagation();
                activateEffect(effectId, card.instanceId);
              }}
              title={`Activar: ${label}`}
            >
              ⚡ {label}
            </button>
          );
        })}
      </div>
    );
  };

  // One panel for every pending decision (summon, position change, support, compilation): the card
  // it is about plus the options that make sense for it right now.
  const cardInPlay = (instanceId) => me.hand.find((c) => c.instanceId === instanceId) || me.field.monsters.find((m) => m && m.instanceId === instanceId);
  const myWindow = !!view.window && view.window.priorityPlayer === you;

  const choicePanel = (() => {
    const cancel = { label: 'Cancelar', variant: 'cancel', onClick: cancelPendingChoices };
    if (boardSlotPicker) {
      const zoneLabel = boardSlotPicker.zone === 'monster' ? 'zona de Monstruos' : 'zona de Apoyo';
      return {
        card: boardSlotPicker.card || cardInPlay(boardSlotPicker.action.instanceId),
        prompt: boardSlotPicker.forced ? boardSlotPicker.prompt || 'Se invoca de forma especial: elige dónde' : 'Elige dónde colocarla',
        hint: `Haz click en una casilla vacía de tu ${zoneLabel}`,
        options: boardSlotPicker.forced ? [] : [cancel],
      };
    }
    if (fusion) {
      const fusionCard = cardInPlay(fusion.instanceId);
      const requirement = cardsById[fusionCard?.cardId]?.invocationText;
      return {
        card: fusionCard,
        prompt: 'Compilar',
        hint: `${requirement ? `${requirement} — ` : ''}Selecciona los materiales en tu Campo (${fusion.materials.size} elegidos)`,
        options: [{ label: 'Confirmar compilación', variant: 'confirm', onClick: confirmFusion }, cancel],
      };
    }
    if (pendingSummon && pendingSummon.stage === 'method') {
      return {
        card: cardInPlay(pendingSummon.instanceId),
        prompt: '¿Invocas de forma normal o especial?',
        options: [
          { label: 'Invocar normal', onClick: () => setPendingSummon({ ...pendingSummon, stage: 'position' }) },
          { label: 'Invocar especial', variant: 'confirm', onClick: confirmSpecialSummon },
          cancel,
        ],
      };
    }
    if (pendingSummon) {
      return {
        card: cardInPlay(pendingSummon.instanceId),
        prompt: '¿Cómo invocas esta carta?',
        options: [
          { label: 'Ataque', onClick: () => confirmSummon('attack', false) },
          { label: 'Defensa', onClick: () => confirmSummon('defense', false) },
          { label: 'Boca abajo', onClick: () => confirmSummon('defense', true) },
          cancel,
        ],
      };
    }
    if (pendingPosition) {
      const options = [];
      // Defense (face up or down) can only go to attack; attack only to defense.
      if (pendingPosition.position !== 'attack') options.push({ label: 'Ataque', onClick: () => confirmPositionChange('attack') });
      if (pendingPosition.position === 'attack') options.push({ label: 'Defensa', onClick: () => confirmPositionChange('defense') });
      return {
        card: pendingPosition.faceDown ? null : cardInPlay(pendingPosition.instanceId),
        prompt: pendingPosition.faceDown ? 'Voltear boca arriba en:' : 'Cambiar posición a:',
        options: [...options, cancel],
      };
    }
    if (pendingSupportChoice) {
      return {
        card: cardInPlay(pendingSupportChoice),
        prompt: '¿Activar ahora o colocar boca abajo?',
        options: [
          { label: 'Activar', onClick: () => confirmSupportChoice(false) },
          { label: 'Boca abajo', onClick: () => confirmSupportChoice(true) },
          cancel,
        ],
      };
    }
    return null;
  })();

  const isFusionMaterialCandidate = (card) => !!fusion && card.instanceId !== fusion.instanceId && card.category === 'monster';

  const names = view.players.map((p, idx) => (idx === you ? 'Tú' : p.name));
  const guide = guideFor({ view, me, enemy, isMyTurn, attacker: attackerView, canAttackDirectly, choicePending: !!pendingChoice || !!view.pendingTriggerChoice });
  // While an attacker is picked, resting the cursor on a rival monster previews the battle.
  const forecast =
    attackerView && !view.chain && hovered && hovered.owner === 'enemy' && hovered.kind === 'monster' && hovered.entry
      ? forecastBattle(attackerView, hovered.entry, cardsById)
      : null;
  const isMyBattle = isMyTurn && view.phase === 'battle';

  return (
    <div className={styles.duelPage} style={{ '--board-w': `${boardWidth}px`, '--side-w': `${sideWidth}px`, ...(slotHeight ? { '--slot-h': `${slotHeight}px` } : {}) }}>
      {view.status === 'finished' && (
        <div className={styles.gameOverOverlay}>
          <div className={styles.gameOverPlaque}>
            <div>{view.winnerIndex === you ? '¡Victoria!' : view.winnerIndex === opp ? 'Derrota' : 'Partida terminada'}</div>
            {view.endReason && <p className={styles.gameOverReason}>{view.endReason}</p>}
            <p className={styles.gameOverScore}>
              VP finales — {me.name}: {me.vp} · {enemy.name}: {enemy.vp}
            </p>
            {view.reward && (
              <div className={styles.gameOverReward}>
                {view.reward.pixelcoins || view.reward.pixelgems ? (
                  <>
                    <span>Recompensa:</span>
                    {view.reward.pixelcoins > 0 && (
                      <span className={styles.gameOverRewardItem}>
                        +{view.reward.pixelcoins} <img src={PIXELCOIN_ICON} alt='Pixelcoins' className={styles.pixelIcon} />
                      </span>
                    )}
                    {view.reward.pixelgems > 0 && (
                      <span className={styles.gameOverRewardItem}>
                        +{view.reward.pixelgems} <img src={PIXELGEM_ICON} alt='Pixelgems' className={styles.pixelIcon} />
                      </span>
                    )}
                  </>
                ) : (
                  <span>Sin recompensa en esta partida.</span>
                )}
              </div>
            )}
            <div className={styles.gameOverActions}>
              <button className={styles.actionButton} onClick={() => navigate('/duel')}>
                Jugar de nuevo
              </button>
              <button className={styles.surrenderButton} onClick={() => navigate('/')}>
                Salir
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingChoice && (
        <PileModal
          title={pendingChoice.prompt || 'Elige un objetivo'}
          cards={pendingChoice.options}
          // A choice the duel is waiting on (an automatic effect's pick, a forced discard) can't be
          // dismissed — nothing else can happen until it's answered.
          onClose={pendingChoice.forced ? null : () => setPendingChoice(null)}
          renderCardExtra={(card) => (
            <button className={styles.effectButton} onClick={() => chooseTarget(card.instanceId)}>
              Elegir
            </button>
          )}
        />
      )}

      {openPile && openPile.side === 'me' && openPile.zone === 'extra' && (
        <CompileModal
          cards={me.extra || []}
          cardsById={cardsById}
          canCompileNow={isMyTurn && (view.phase === 'main1' || view.phase === 'main2') && !view.chain && !view.pendingTriggerChoice}
          onCompile={(card, suggested) => startFusion(card, suggested)}
          onClose={() => setOpenPile(null)}
        />
      )}

      {openPile && !(openPile.side === 'me' && openPile.zone === 'extra') && (
        <PileViewer
          pile={openPile.zone === 'extra' ? { ...openPile, zone: 'graveyard' } : openPile}
          me={me}
          enemy={enemy}
          onChange={setOpenPile}
          onClose={() => setOpenPile(null)}
          renderCardExtra={(card) =>
            openPile.side === 'me' && openPile.zone === 'extra' ? (
              <button className={styles.effectButton} onClick={() => startFusion(card)}>
                Compilar
              </button>
            ) : openPile.side === 'me' && card.specialSummonAvailable ? (
              // Aboleth, Perro Esqueleto: their invocation method names the Cementerio/Exilio as
              // a legal source, not just the Mano.
              <button
                className={styles.effectButton}
                onClick={() => {
                  placeOnBoard('monster', { type: 'SPECIAL_SUMMON', instanceId: card.instanceId });
                  setOpenPile(null);
                }}
              >
                Invocar especial
              </button>
            ) : (
              renderEffectButtons(card, true)
            )
          }
        />
      )}

      <div className={styles.topBar}>
        <Link to='/' className={styles.backLink}>
          ← Volver a la taberna
        </Link>
        <PhaseTracker
          phase={view.phase}
          isMyTurn={isMyTurn}
          turnNumber={view.turnNumber}
          turnPlayerName={view.players[view.turnPlayer].name}
          canAct={view.status === 'active' && !view.chain && !view.window && !view.pendingTriggerChoice && !pendingChoice && !phaseTarget}
          onPick={goToPhase}
        />
        <div className={styles.topBarActions}>
          <button className={styles.surrenderButton} onClick={() => act({ type: 'SURRENDER' })}>
            Rendirse
          </button>
        </div>
      </div>

      {turnBanner && <div className={styles.turnBanner}>{turnBanner}</div>}

      {/* On wide screens these two move into the column beside the board (sidePanel), leaving the
          height above the board to the board itself. */}
      {/* The Pila floats in the middle of the screen while it's open (the board stays usable under it,
          to answer with a card). */}
      {view.chain && <ChainBar className={styles.chainPopup} chain={view.chain} you={you} names={names} onPass={() => act({ type: 'PASS_CHAIN' })} />}
      {/* Same place for a response window you have to answer; while the rival is the one deciding, it is
          just a notice above the board (or in the info panel on wide screens). */}
      {view.window && <WindowBar className={myWindow ? styles.chainPopup : styles.topOnly} window={view.window} you={you} onPass={() => act({ type: 'PASS_CHAIN' })} />}
      <GuideBar className={styles.topOnly} guide={guide} forecast={forecast} />

      <div className={styles.board} ref={boardRef}>
        {/* Both players' data on one line above the board: yours on the left, the rival's on the right. */}
        <div className={styles.playerHeader}>
          <div className={styles.headerGroup}>
            <span className={styles.playerName}>{me.name} (tú)</span>
            <VpBadge vp={me.vp} max={view.startingVp} flash={flashes[`vp${you}`]} />
            <span className={styles.pixelBadge} title='Sirven para pagar las activaciones de los apoyos'>
              <img src={PIXELCOIN_ICON} alt='Pixeles' className={styles.pixelIcon} /> {me.pixelcoins}
            </span>
            {isMyTurn && (
              <span className={`${styles.handCountBadge} ${me.normalSummonUsed ? styles.badgeMuted : ''}`}>{me.normalSummonUsed ? 'Invocación normal usada' : 'Invocación normal disponible'}</span>
            )}
          </div>
          <div className={styles.headerGroup}>
            <span className={styles.playerName}>{enemy.name}</span>
            {/* A direct attack hits the rival's VP, so their VP is where the player clicks for it —
                lit up only while the selected attacker can legally attack directly. */}
            <VpBadge vp={enemy.vp} max={view.startingVp} flash={flashes[`vp${opp}`]} onDirectAttack={canAttackDirectly ? onDirectAttack : null} />
            <span className={styles.handCountBadge} title='Cartas en la Mano del rival'>
              <span className={styles.handBackIcon} aria-hidden='true' /> {enemy.handCount}
            </span>
            <span className={styles.handCountBadge} title='Píxeles del rival: sirven para pagar las activaciones de los apoyos'>
              <img src={PIXELCOIN_ICON} alt='Pixeles' className={styles.pixelIcon} /> {enemy.pixelcoins}
            </span>
            {view.turnPlayer === opp && (
              <span className={`${styles.handCountBadge} ${enemy.normalSummonUsed ? styles.badgeMuted : ''}`}>{enemy.normalSummonUsed ? 'Invocación normal usada' : 'Invocación normal disponible'}</span>
            )}
          </div>
        </div>
        <div className={styles.fieldsRow} ref={fieldsRef}>
        <div className={`${styles.leftTabs} ${styles.sideOnly}`}>
          <button className={leftView === 'card' ? styles.leftTabActive : styles.leftTab} onClick={() => setLeftView('card')}>
            Carta{chat.unread ? ` · ${chat.unread} ✉` : ''}
          </button>
          <button className={leftView === 'info' ? styles.leftTabActive : styles.leftTab} onClick={() => setLeftView('info')}>
            Información
          </button>
        </div>
        {leftView === 'card' && <CardPreview card={previewCard} sideWidth={sideWidth} />}
        <DuelChat chat={chat} you={you} names={names} vsBot={enemy.userId === 'BOT'} hidden={leftView !== 'card'} top={chatTop(sideWidth)} />
        {/* The two fields as one tabletop, tilted away from the player (wide screens). */}
        <div className={styles.tabletop}>
        <PlayerField
          player={enemy}
          cardsById={cardsById}
          isOwner={false}
          flipped
          selectedAttacker={selectedAttacker}
          fusion={fusion}
          onMonsterClick={(m) => onFieldMonsterClick(m, false)}
          onOpenPile={(zone, focus) => setOpenPile({ side: 'enemy', zone, focus })}
          renderEffectButtons={renderEffectButtons}
          onHover={setHovered}
          flashes={flashes}
          attackTargetMode={!!attackerView && !view.chain}
        />

        <div className={styles.divider} />

        <PlayerField
          player={me}
          cardsById={cardsById}
          isOwner
          flipped={false}
          selectedAttacker={selectedAttacker}
          fusion={fusion}
          canDecompile={isMyTurn && view.phase === 'battle'}
          onDecompile={(instanceId) => act({ type: 'DECOMPILE', instanceId })}
          onMonsterClick={(m) => onFieldMonsterClick(m, true)}
          onSupportClick={onFieldSupportClick}
          onOpenPile={(zone, focus) => setOpenPile({ side: 'me', zone, focus })}
          renderEffectButtons={renderEffectButtons}
          onHover={setHovered}
          slotPicker={boardSlotPicker}
          onPickSlot={pickBoardSlot}
          flashes={flashes}
          isMyBattle={isMyBattle && !view.chain}
        />
        </div>

        <div className={`${styles.sidePanel} ${leftView === 'card' ? styles.sidePanelCollapsed : ''}`}>
          {view.window && !myWindow && <WindowBar className={styles.sideOnly} window={view.window} you={you} onPass={() => act({ type: 'PASS_CHAIN' })} />}
          <GuideBar className={styles.sideOnly} guide={guide} forecast={forecast} />
          <DetailsPanel hovered={hovered} isMyBattle={isMyBattle} />
          <LastBattlePanel battle={view.lastBattle} you={you} names={names} />
          <div className={styles.log}>
            <span className={styles.logTitle}>Registro</span>
            <div className={styles.logScroll} ref={logRef}>
              {view.log.map((l, i) => (
                <div key={`${l.at}-${i}`}>
                  {(i === 0 || view.log[i - 1].turn !== l.turn) && <div className={styles.logTurn}>── Turno {l.turn} ──</div>}
                  <div className={`${styles.logLine} ${l.actor === you ? styles.logMine : l.actor === opp ? styles.logRival : ''}`}>
                    <span className={styles.logPhase}>{PHASE_LABELS[l.phase] || l.phase}</span> {l.message}
                  </div>
                </div>
              ))}
            </div>
          </div>
          {choicePanel && (
            <div className={styles.actionSlot}>
              <ChoicePanel panel={choicePanel} />
            </div>
          )}
        </div>
        </div>

        <div className={styles.hand}>
          {me.hand.map((card) => (
            <div
              key={card.instanceId}
              className={`${styles.handCard} ${
                fusion && (fusion.instanceId === card.instanceId || (isFusionMaterialCandidate(card) && fusion.materials.has(card.instanceId)))
                  ? styles.selected
                  : ''
              }`}
              onClick={() => onHandCardClick(card)}
              onMouseEnter={() => setHovered({ cardId: card.cardId, owner: 'me', kind: 'hand' })}
              title={card.name}
            >
              <FieldCardFace card={cardsById[card.cardId]} image={card.image} name={card.name} />
              {!fusion && renderEffectButtons(card)}
            </div>
          ))}
        </div>
      </div>

    </div>
  );
};

// A card on the field drawn whole (name, art, text, Atk/Vida), scaled down from its natural 480x700
// to fit its zone and centred in it; `sideways` (defense) lays it on its left side. Without the card's
// data yet, just its picture.
function FieldCardFace({ card, image, name, sideways = false }) {
  const ref = useRef(null);
  const [fit, setFit] = useState(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      const [faceW, faceH] = sideways ? [FACE_HEIGHT, FACE_WIDTH] : [FACE_WIDTH, FACE_HEIGHT];
      const scale = Math.min(w / faceW, h / faceH);
      // Turned -90° about its top-left corner the face goes up from there, so it starts lower.
      setFit({ scale, x: (w - faceW * scale) / 2, y: (h - faceH * scale) / 2 + (sideways ? faceH * scale : 0) });
    };
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (observer) observer.observe(el);
    return () => observer && observer.disconnect();
  }, [!!card, sideways]); // the frame only exists once the card data is there
  if (!card) return <img src={image} alt={name} title={name} />;
  return (
    <div ref={ref} className={styles.fieldFace} title={name}>
      {fit && (
        <div style={{ width: FACE_WIDTH, height: FACE_HEIGHT, transform: `translate(${fit.x}px, ${fit.y}px) ${sideways ? 'rotate(-90deg) ' : ''}scale(${fit.scale})`, transformOrigin: 'top left' }}>
          <CardFace card={card} />
        </div>
      )}
    </div>
  );
}

// Renders one player's side of the board as a 7-column grid, from its owner's point of view:
//   row 1: 5 Monster zones, Cementerio, Exilio
//   row 2: Territorio, 4 Apoyo zones, Mazo, Mazo-C
// `flipped` (the opponent) turns it 180°, as if they sat across the table: rows and columns
// both reversed, so their monsters sit next to the battle line and their Mazo is on THEIR right
// (our left), like ours is on ours.
function PlayerField({ player, cardsById, isOwner, flipped, selectedAttacker, fusion, canDecompile, onDecompile, onMonsterClick, onOpenPile, renderEffectButtons, onHover, onSupportClick, slotPicker, onPickSlot, flashes, isMyBattle, attackTargetMode }) {
  const row = (r) => (flipped ? 3 - r : r);
  const col = (c) => (flipped ? 8 - c : c);
  // In your Battle Phase your monsters that can still attack glow and the spent ones fade; once an
  // attacker is picked, the rival's monsters are marked as targets.
  const attackStateClass = (m) => {
    if (!m) return '';
    if (!isOwner) return attackTargetMode ? styles.attackTarget : '';
    if (!isMyBattle || m.faceDown) return '';
    return m.attacksLeft > 0 && (m.position === 'attack' || m.canAttackInDefense) ? styles.canAttack : styles.spent;
  };
  // A zone the player can click to place the card they're summoning/compiling/setting — either
  // empty, or one of a Compilación's own field materials that's about to vacate it.
  // `slots`, when the server sent them, is the exact legal list (it already skips corroded zones).
  const isPickable = (zone, m, i) =>
    isOwner && slotPicker && slotPicker.zone === zone && (slotPicker.slots ? slotPicker.slots.includes(i) : m === null || (m && slotPicker.freeing.includes(m.instanceId)));

  const hoverOf = (m) => ({ cardId: m.cardId, isToken: m.isToken, name: m.name, atk: m.atk, def: m.def, entry: m, owner: isOwner ? 'me' : 'enemy', kind: 'monster' });

  return (
    <div className={styles.fieldGrid}>
      {player.field.monsters.map((m, i) => (
        <div
          key={`m${i}`}
          style={{ gridRow: row(1), gridColumn: col(i + 1) }}
          className={`${styles.slot} ${styles.monsterSlot} ${m?.position === 'defense' ? styles.defense : ''} ${
            m && (m.instanceId === selectedAttacker || (fusion && isOwner && fusion.materials.has(m.instanceId))) ? styles.selected : ''
          } ${isPickable('monster', m, i) ? styles.pickable : ''} ${attackStateClass(m)}`}
          onClick={() => (isPickable('monster', m, i) ? onPickSlot(i) : m && onMonsterClick(m))}
          onMouseEnter={() => m && onHover(hoverOf(m))}
        >
          {m && (flashes || {})[m.instanceId] && <FlashDelta flash={flashes[m.instanceId]} />}
          {m && m.faceDown && isOwner && m.atk != null && <StatBar m={m} />}
          {m && !m.faceDown && (
            <>
              {m.isToken ? (
                <div className={styles.tokenFace}>{m.name}</div>
              ) : (
                <FieldCardFace card={cardsById[m.cardId]} image={m.image} name={m.name} sideways={m.position === 'defense'} />
              )}
              <StatBar m={m} />
              <SlotTags m={m} />
              {((m.statuses && m.statuses.length > 0) || m.negated) && (
                <span className={styles.statusBadges}>
                  {m.negated && (
                    <span className={`${styles.statusBadge} ${styles.statusNegado}`} title="Efectos negados">
                      ⊘
                    </span>
                  )}
                  {(m.statuses || []).map((st) => (
                    <span key={st} className={`${styles.statusBadge} ${styles['status' + st]}`} title={st}>
                      {STATUS_ICONS[st] || st}
                    </span>
                  ))}
                </span>
              )}
              {isOwner && !fusion && renderEffectButtons(m)}
              {isOwner && !fusion && canDecompile && m.canDecompile && (
                <div className={styles.effectButtons}>
                  <button
                    className={styles.effectButton}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDecompile(m.instanceId);
                    }}
                    title='Devolver este monstruo al Mazo-C e invocar sus materiales'
                  >
                    Descompilar
                  </button>
                </div>
              )}
            </>
          )}
          {m && m.faceDown && <div className={styles.faceDown} />}
          {m && m.materials && m.materials.length > 0 && (
            <MaterialStrip
              materials={m.materials}
              // While the board is waiting for a click on a monster or a zone, the whole card takes it.
              passive={!!fusion || !!slotPicker || !!attackTargetMode}
              onOpen={() => onOpenPile('materials', m.instanceId)}
              onHoverMaterial={(card) => (card ? onHover({ cardId: card.cardId, owner: isOwner ? 'me' : 'enemy', kind: 'pile' }) : onHover(hoverOf(m)))}
            />
          )}
        </div>
      ))}

      <PileSlot
        style={{ gridRow: row(1), gridColumn: col(6) }}
        label='Cementerio'
        count={player.graveyard.length}
        top={player.graveyard[player.graveyard.length - 1]}
        cardsById={cardsById}
        onHover={onHover}
        owner={isOwner ? 'me' : 'enemy'}
        onClick={() => onOpenPile('graveyard')}
      />
      <PileSlot
        style={{ gridRow: row(1), gridColumn: col(7) }}
        label='Exilio'
        count={player.banished.length}
        top={player.banished[player.banished.length - 1]}
        cardsById={cardsById}
        onHover={onHover}
        owner={isOwner ? 'me' : 'enemy'}
        onClick={() => onOpenPile('banished')}
      />

      <div style={{ gridRow: row(2), gridColumn: col(1) }} className={`${styles.slot} ${styles.territorySlot}`} title='Territorio' onMouseEnter={() => player.field.territory && onHover({ cardId: player.field.territory.cardId, entry: player.field.territory, owner: isOwner ? 'me' : 'enemy', kind: 'support' })}>
        {player.field.territory && (
          <>
            <FieldCardFace card={cardsById[player.field.territory.cardId]} image={player.field.territory.image} name={player.field.territory.name} />
            {isOwner && renderEffectButtons(player.field.territory)}
          </>
        )}
      </div>

      {player.field.support.map((s, i) => (
        <div
          key={`s${i}`}
          style={{ gridRow: row(2), gridColumn: col(i + 2) }}
          className={`${styles.slot} ${styles.supportSlot} ${isPickable('support', s, i) ? styles.pickable : ''}`}
          title='Soporte'
          onClick={() => (isPickable('support', s, i) ? onPickSlot(i) : s && isOwner && onSupportClick && onSupportClick(s))}
          onMouseEnter={() => s && onHover({ cardId: s.cardId, entry: s, owner: isOwner ? 'me' : 'enemy', kind: 'support' })}
        >
          {s && !s.faceDown && <FieldCardFace card={cardsById[s.cardId]} image={s.image} name={s.name} />}
          {s && s.faceDown && <div className={styles.faceDown} />}
          {s && s.equippedToName && (
            <span className={styles.slotTag} title={`Equipada a ${s.equippedToName}`}>
              ✚
            </span>
          )}
          {s && isOwner && renderEffectButtons(s)}
        </div>
      ))}

      {isOwner ? (
        <PileSlot
          style={{ gridRow: row(2), gridColumn: col(7) }}
          label='Mazo-C'
          count={player.extra ? player.extra.length : player.extraCount}
          onClick={() => onOpenPile('extra')}
        />
      ) : (
        <PileSlot style={{ gridRow: row(2), gridColumn: col(7) }} label='Mazo-C' count={player.extraCount} />
      )}

      <PileSlot style={{ gridRow: row(2), gridColumn: col(6) }} label='Mazo' count={player.deckCount} />
    </div>
  );
}

// VP with a bar out of the starting VP (the server says how many) and the last change floating over it. For the rival, while
// a direct attack is possible, it is also the button for that attack.
function VpBadge({ vp, max, flash, onDirectAttack }) {
  const pct = Math.max(0, Math.min(100, (vp / max) * 100));
  const content = (
    <>
      <span>
        {onDirectAttack ? '⚔ ' : ''}VP {vp}
      </span>
      <span className={styles.vpBar}>
        <span className={`${styles.vpFill} ${pct <= 25 ? styles.vpLow : ''}`} style={{ width: `${pct}%` }} />
      </span>
      <FlashDelta flash={flash} />
    </>
  );
  if (onDirectAttack) {
    return (
      <button className={`${styles.vpBadge} ${styles.directTarget}`} onClick={onDirectAttack} title='Atacar directamente a los VP del rival'>
        {content}
      </button>
    );
  }
  return (
    <span className={styles.vpBadge} title='Puntos de victoria: pierde quien llega a 0'>
      {content}
    </span>
  );
}

// The materials under a Compilación, as small pictures over its card: resting on one shows it enlarged,
// and a click opens them all (Materiales tab of the pile viewer).
function MaterialStrip({ materials, passive, onOpen, onHoverMaterial }) {
  return (
    <button
      type='button'
      className={`${styles.materialStrip} ${passive ? styles.materialStripPassive : ''}`}
      title={`Materiales: ${materials.map((card) => card.name).join(', ')} — pulsa para verlos`}
      aria-label={`Ver los materiales: ${materials.map((card) => card.name).join(', ')}`}
      onClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
      onMouseLeave={() => onHoverMaterial(null)}
    >
      {materials.map((card) => (
        <span key={card.instanceId} className={styles.materialThumb} style={{ backgroundImage: `url("${card.image}")` }} onMouseEnter={() => onHoverMaterial(card)} />
      ))}
    </button>
  );
}

// Small markers on a monster's top-left corner: equips and counters on it.
function SlotTags({ m }) {
  const tags = [];
  if (m.equips && m.equips.length) tags.push({ text: `✚${m.equips.length}`, title: `Equipos: ${m.equips.join(', ')}` });
  Object.entries(m.counters || {}).forEach(([k, v]) => {
    if (v > 0) tags.push({ text: `⚙${v}`, title: `${k === 'gear' ? 'Engranajes' : k}: ${v}` });
  });
  if (!tags.length) return null;
  return (
    <span className={styles.slotTags}>
      {tags.map((t) => (
        <span key={t.text} className={styles.slotTag} title={t.title}>
          {t.text}
        </span>
      ))}
    </span>
  );
}

// "⚔ 5 ▲" — Atk and Vida on the card, green when above the printed value, red when below.
function StatBar({ m }) {
  const atkTrend = trend(m.atk, m.printedAtk);
  const defTrend = trend(m.def, m.printedDef);
  const cls = (t) => (t === 'up' ? styles.statUp : t === 'down' ? styles.statDown : '');
  const arrow = (t) => (t === 'up' ? '▲' : t === 'down' ? '▼' : '');
  return (
    <span className={`${styles.statBadge} ${m.position === 'defense' ? styles.statBadgeDefense : ''}`}>
      <span className={`${cls(atkTrend)} ${m.position === 'attack' ? styles.statActive : ''}`} title={`Atk ${m.atk}${atkTrend !== 'same' ? ` (impreso ${m.printedAtk})` : ''}`}>
        ⚔{m.atk}
        {arrow(atkTrend)}
      </span>
      <span className={`${cls(defTrend)} ${m.position === 'defense' ? styles.statActive : ''}`} title={`Vida ${m.def}${defTrend !== 'same' ? ` (impresa ${m.printedDef})` : ''}`}>
        ♥{m.def}
        {arrow(defTrend)}
      </span>
    </span>
  );
}

// A single face-down pile with a count badge — Cementerio/Exilio/Mazo-C/Mazo are always exactly
// one board slot each, however many cards they hold (see the rulebook grid). Clickable only when
// `onClick` is given (Cementerio/Exilio are public on both sides; Mazo-C only for its owner).
// The single decision panel: a thumbnail of the card in question, what is being asked, and one button
// per option. It wraps on narrow screens (thumbnail + text on top, buttons below).
function ChoicePanel({ panel }) {
  const variants = { confirm: 'directAttackButton', cancel: 'surrenderButton' };
  return (
    <div className={styles.choiceBar}>
      <div className={styles.choiceInfo}>
        {panel.card && panel.card.image && <img className={styles.choiceThumb} src={panel.card.image} alt={panel.card.name} />}
        <div className={styles.choiceText}>
          {panel.card && panel.card.name && <span className={styles.choiceCardName}>{panel.card.name}</span>}
          <span>{panel.prompt}</span>
          {panel.hint && <span className={styles.choiceHint}>{panel.hint}</span>}
        </div>
      </div>
      <div className={styles.choiceOptions}>
        {panel.options.map((o) => (
          <button key={o.label} className={styles[variants[o.variant] || 'actionButton']} onClick={o.onClick}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

// `top`: for the public piles (Cementerio, Exilio), the last card that went in, shown face up.
function PileSlot({ style, label, count, onClick, top, cardsById, onHover, owner }) {
  return (
    <div
      style={style}
      className={`${styles.slot} ${styles.pileSlot} ${count ? '' : styles.pileSlotEmpty} ${onClick ? styles.pileSlotClickable : ''}`}
      title={label}
      onClick={onClick}
    >
      {/* An empty pile shows no card back: a back would read as face-down cards waiting there. */}
      {count > 0 && !top && <div className={styles.faceDown} />}
      {top && (
        <div className={styles.pileTop} onMouseEnter={() => onHover && onHover({ cardId: top.cardId, owner, kind: 'pile' })}>
          <FieldCardFace card={cardsById && cardsById[top.cardId]} image={top.image} name={top.name} />
        </div>
      )}
      <span className={styles.pileLabel}>{label}</span>
      <span className={styles.pileCount}>{count}</span>
    </div>
  );
}

// The public piles of both players in one window: Cementerio, Exilio and the materials under each
// Compilación on the field, with a switch between your side and the rival's.
function PileViewer({ pile, me, enemy, onChange, onClose, renderCardExtra }) {
  const owner = pile.side === 'me' ? me : enemy;
  const compiled = (owner.field.monsters || []).filter((m) => m && m.materials && m.materials.length);
  const counts = {
    graveyard: (owner.graveyard || []).length,
    banished: (owner.banished || []).length,
    materials: compiled.reduce((n, m) => n + m.materials.length, 0),
  };
  const tabs = ['graveyard', 'banished', 'materials'];
  return (
    <div className={styles.pileOverlay} onClick={onClose}>
      <div className={styles.pileModal} onClick={(e) => e.stopPropagation()}>
        <div className={styles.pileSides}>
          {[['me', 'Tú'], ['enemy', 'Rival']].map(([side, label]) => (
            <button key={side} className={`${styles.pileSide} ${pile.side === side ? styles.pileSideActive : ''}`} onClick={() => onChange({ ...pile, side })}>
              {label}
            </button>
          ))}
        </div>
        <div className={styles.pileTabs} role='tablist'>
          {tabs.map((zone) => (
            <button key={zone} role='tab' aria-selected={pile.zone === zone} className={`${styles.pileTab} ${pile.zone === zone ? styles.pileTabActive : ''}`} onClick={() => onChange({ ...pile, zone })}>
              {PILE_LABELS[zone]} ({counts[zone]})
            </button>
          ))}
        </div>
        <div className={styles.pileModalList}>
          {pile.zone === 'materials' ? (
            compiled.length === 0 ? (
              <p className={styles.pileEmpty}>No hay Compilaciones con materiales en el Campo.</p>
            ) : (
              compiled.map((m) => (
                <div key={m.instanceId} className={`${styles.pileGroup} ${pile.focus === m.instanceId ? styles.pileGroupFocus : ''}`}>
                  <h4 className={styles.pileGroupTitle}>◆ Bajo {m.name}</h4>
                  <div className={styles.pileGroupCards}>
                    {m.materials.map((card) => (
                      <div key={card.instanceId} className={styles.pileModalCard}>
                        {card.image && <img src={card.image} alt={card.name} />}
                        <div className={styles.materialInfo}>
                          <span className={styles.pileModalCardName}>{card.name}</span>
                          <span className={styles.materialStats}>
                            Nivel {card.level} · ⚔ {card.atk} · ♥ {card.def}
                          </span>
                          {card.effect && <span className={styles.materialEffect}>{card.effect.replace(/\{\{|\}\}/g, '')}</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))
            )
          ) : (
            <>
              {(owner[pile.zone] || []).length === 0 && <p className={styles.pileEmpty}>Vacío.</p>}
              {(owner[pile.zone] || []).map((card) => (
                <div key={card.instanceId} className={styles.pileModalCard}>
                  {card.image && <img src={card.image} alt={card.name} />}
                  <span className={styles.pileModalCardName}>{card.name}</span>
                  {renderCardExtra && renderCardExtra(card)}
                </div>
              ))}
            </>
          )}
        </div>
        <button className={styles.surrenderButton} onClick={onClose}>
          Cerrar
        </button>
      </div>
    </div>
  );
}

function PileModal({ title, cards, onClose, renderCardExtra }) {
  return (
    <div className={styles.pileOverlay} onClick={onClose || undefined}>
      <div className={styles.pileModal} onClick={(e) => e.stopPropagation()}>
        <h3 className={styles.pileModalTitle}>
          {title} ({cards.length})
        </h3>
        <div className={styles.pileModalList}>
          {cards.length === 0 && <p className={styles.pileEmpty}>Vacío.</p>}
          {/* A pick's options say where each card is: grouped by zone, with its position and a map. */}
          {cards.some((card) => card.where) ? (
            <ChoiceOptionList cards={cards} renderCardExtra={renderCardExtra} />
          ) : (
            cards.map((card) => (
              <div key={card.instanceId} className={styles.pileModalCard}>
                {card.image && <img src={card.image} alt={card.name} />}
                <span className={styles.pileModalCardName}>{card.name}</span>
                {renderCardExtra && renderCardExtra(card)}
              </div>
            ))
          )}
        </div>
        {onClose && (
          <button className={styles.surrenderButton} onClick={onClose}>
            Cerrar
          </button>
        )}
      </div>
    </div>
  );
}

// Wide screens: the side column (enlarged card or info panel, one at a time) takes a share of the
// window at its left edge, and the board fills the width to the right of it. Its rows
// then take the height that fits without scrolling, close to square so a card in defense fits too. Narrower: 700px, as before.
const WIDE_LAYOUT = 1421; // keep in sync with the media query in duel.module.css
const BASE_BOARD = 700;
const ZONE_RATIO = { min: 1, max: 1.1 }; // zone height / width
const CHAT_MIN_HEIGHT = 170; // what the enlarged card always leaves under it
const SIDE_GAP = 16; // between a side column and the board (margin in duel.module.css)
const sideColumnWidth = () => Math.round(Math.min(380, Math.max(300, window.innerWidth * 0.19)));

function useBoardWidth(boardRef, fieldsRef, deps) {
  const [layout, setLayout] = useState({ width: BASE_BOARD, side: 0, slotHeight: 0 });
  useLayoutEffect(() => {
    const fit = () => {
      const board = boardRef.current;
      const fields = fieldsRef.current;
      if (!board || !fields) return;
      if (window.innerWidth < WIDE_LAYOUT) {
        setLayout((l) => (l.width === BASE_BOARD && !l.slotHeight ? l : { width: BASE_BOARD, side: 0, slotHeight: 0 }));
        return;
      }
      const side = sideColumnWidth();
      const pageStyle = getComputedStyle(board.parentElement);
      const pagePadX = (parseFloat(pageStyle.paddingLeft) || 0) + (parseFloat(pageStyle.paddingRight) || 0);
      const room = window.innerWidth - pagePadX - (side + SIDE_GAP);

      // The fields hold 4 rows of 7 zones; whatever else they hold (padding, gaps, the divider)
      // keeps its height, so the rows share what the window leaves.
      const b = board.getBoundingClientRect();
      const f = fields.getBoundingClientRect();
      const slot = fields.querySelector(`.${styles.slot}`);
      const rowsNow = slot ? 4 * slot.offsetHeight : 0; // layout size: the tabletop's tilt doesn't count
      const pagePadBottom = parseFloat(pageStyle.paddingBottom) || 0;
      const other = f.top + window.scrollY + (b.bottom - f.bottom) + pagePadBottom;
      const fixed = f.height - rowsNow;
      const tableStyle = getComputedStyle(fields.querySelector(`.${styles.tabletop}`));
      const tableMargins = (parseFloat(tableStyle.marginLeft) || 0) + (parseFloat(tableStyle.marginRight) || 0);
      const GRID_EXTRA = 26 + 6 * 6.4 + tableMargins; // grid padding + borders + 6 gaps + the tabletop's margins
      const byHeight = (window.innerHeight - other - fixed) / 4;
      // About square zones: when the height runs short the board stops before the right edge rather
      // than flattening them.
      const width = Math.floor(Math.max(BASE_BOARD, Math.min(room, 7 * (byHeight / ZONE_RATIO.min) + GRID_EXTRA)));
      const slotWidth = (width - GRID_EXTRA) / 7;
      const slotHeight = Math.floor(Math.max(slotWidth * ZONE_RATIO.min, Math.min(slotWidth * ZONE_RATIO.max, byHeight)));
      setLayout((l) =>
        Math.abs(l.width - width) > 4 || l.side !== side || l.slotHeight > slotHeight || slotHeight - l.slotHeight > 2 ? { width, side, slotHeight } : l,
      );
    };
    fit();
    window.addEventListener('resize', fit);
    // Fonts, images and banners settle after the first paint and move the board: measure again then
    // (a change the fit itself causes lands on the same numbers, so this doesn't loop).
    const observer = typeof ResizeObserver !== 'undefined' && boardRef.current ? new ResizeObserver(fit) : null;
    if (observer) {
      observer.observe(boardRef.current);
      observer.observe(boardRef.current.parentElement);
    }
    return () => {
      window.removeEventListener('resize', fit);
      if (observer) observer.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return layout;
}

// The card face is drawn at its natural 480x700 and scaled down (never up) to the left column.
const FACE_WIDTH = 480;
const FACE_HEIGHT = 700;

function previewScale(sideWidth) {
  return Math.max(0, Math.min(1, sideWidth / FACE_WIDTH, (window.innerHeight - 150 - CHAT_MIN_HEIGHT) / FACE_HEIGHT));
}

const MIN_PREVIEW_SCALE = 0.45;

// Where the chat starts: right under the enlarged card, or at the top when there is no room for one.
function chatTop(sideWidth) {
  const scale = previewScale(sideWidth);
  return scale < MIN_PREVIEW_SCALE ? 0 : FACE_HEIGHT * scale + 12;
}

// Enlarged card shown to the left of the board for whatever the cursor last rested on.
function CardPreview({ card, sideWidth }) {
  const scale = previewScale(sideWidth);
  if (scale < MIN_PREVIEW_SCALE) return null; // not enough room at this window size
  return (
    <div className={styles.cardPreview} style={{ width: FACE_WIDTH * scale, height: FACE_HEIGHT * scale }}>
      {card ? (
        <div style={{ width: FACE_WIDTH, height: FACE_HEIGHT, transform: `scale(${scale})`, transformOrigin: 'top left' }}>
          <CardFace card={card} />
        </div>
      ) : (
        <div className={styles.cardPreviewEmpty}>Pasa el cursor sobre una carta para verla en grande.</div>
      )}
    </div>
  );
}

// Compares every field monster's Atk/Vida and each player's VP with the previous view and keeps the
// differences for a couple of seconds: { [instanceId | 'vp0' | 'vp1']: { atk?, def?, vp?, stamp } }.
function useStatFlashes(view) {
  const prevRef = useRef(null);
  const [flashes, setFlashes] = useState({});
  useEffect(() => {
    if (!view) return;
    const current = {};
    view.players.forEach((p, idx) => {
      current[`vp${idx}`] = { vp: p.vp };
      p.field.monsters.forEach((m) => {
        if (m && m.atk != null) current[m.instanceId] = { atk: m.atk, def: m.def };
      });
    });
    const prev = prevRef.current;
    prevRef.current = current;
    if (!prev) return;
    const stamp = Date.now();
    const changed = {};
    Object.entries(current).forEach(([key, now]) => {
      const before = prev[key];
      if (!before) return;
      const diff = {};
      Object.keys(now).forEach((stat) => {
        if (before[stat] != null && now[stat] !== before[stat]) diff[stat] = now[stat] - before[stat];
      });
      if (Object.keys(diff).length) changed[key] = { ...diff, stamp };
    });
    const keys = Object.keys(changed);
    if (!keys.length) return;
    setFlashes((f) => ({ ...f, ...changed }));
    setTimeout(() => {
      setFlashes((f) => {
        const next = { ...f };
        keys.forEach((k) => {
          if (next[k] && next[k].stamp === stamp) delete next[k];
        });
        return next;
      });
    }, 2600);
  }, [view]);
  return flashes;
}

const signed = (n) => (n > 0 ? `+${n}` : `${n}`);

// "+2 Atk", "-1 Vida", "-3 VP" floating over the card or badge that just changed.
function FlashDelta({ flash }) {
  if (!flash) return null;
  const parts = [
    flash.atk ? { text: `${signed(flash.atk)} Atk`, up: flash.atk > 0 } : null,
    flash.def ? { text: `${signed(flash.def)} Vida`, up: flash.def > 0 } : null,
    flash.vp ? { text: `${signed(flash.vp)} VP`, up: flash.vp > 0 } : null,
  ].filter(Boolean);
  return (
    <span className={styles.flashDelta} key={flash.stamp}>
      {parts.map((p) => (
        <span key={p.text} className={p.up ? styles.flashUp : styles.flashDown}>
          {p.text}
        </span>
      ))}
    </span>
  );
}

function humanizeReason(reason) {
  const map = {
    'normal-summon-used': 'Ya has hecho tu invocación normal este turno.',
    'cannot-pay-summon-cost': 'No puedes pagar el coste de invocación.',
    'no-field-space': 'No tienes espacio en el campo.',
    'not-in-hand': 'Esa carta no está en tu mano.',
    'invalid-position': 'Esa combinación de posición no es válida.',
    'not-available': 'Esa carta de compilación no está disponible.',
    'already-attacked': 'Ese monstruo ya atacó este turno.',
    'not-main-phase': 'Solo puedes hacer eso en tu Fase Principal.',
    'summoned-this-turn': 'Ese monstruo no puede cambiar de posición el turno en que fue invocado.',
    'already-changed-position': 'Ese monstruo ya cambió de posición este turno.',
    'same-position': 'Ese monstruo ya está en esa posición.',
    'monster-not-found': 'No se encontró ese monstruo.',
    'not-battle-phase': 'Solo puedes atacar en la fase de batalla.',
    'must-target-a-monster': 'El rival tiene monstruos: debes elegir uno como objetivo.',
    'must-attack-strongest': 'Un efecto del rival te obliga a atacar a su monstruo más fuerte.',
    'not-your-turn': 'No es tu turno.',
    'set-first': 'En el turno del rival un Apoyo no se juega desde la Mano: tiene que estar colocado boca abajo.',
    'not-in-graveyard': 'Esa carta no está en el cementerio.',
    'not-in-exile': 'Esa carta no está en el exilio.',
    'cannot-pay-cost': 'No puedes pagar el coste de este efecto.',
    'own-summon-used': 'Ya has invocado de forma especial un monstruo con ese nombre este turno por su propio método.',
    'once-per-turn': 'Ese efecto ya se activó este turno.',
    'conditions-not-met': 'No se cumplen las condiciones para ese efecto.',
    'unknown-effect': 'Ese efecto no existe.',
    'cannot-be-summoned': 'Esa carta no puede ser invocada.',
    'special-summon-only': 'Esa carta solo puede invocarse de forma especial: cumple el requisito de su método de invocación.',
    'summon-requirement': 'No cumples lo que esa carta necesita para ser invocada (mira su método de invocación).',
    'cannot-set-territory': 'Un Territorio no se puede colocar boca abajo.',
    'not-set-support': 'Ese apoyo no está colocado boca abajo.',
    'flip-locked': 'Un efecto del rival impide voltear ese apoyo.',
    'use-its-effect': 'Ese apoyo se activa con su efecto.',
    'no-legal-equip-target': 'No tienes ningún monstruo válido para equipar esta carta.',
    'too-slow': 'Esa carta no es lo bastante rápida para responder ahora mismo.',
    'chain-open': 'Hay una cadena abierta: primero hay que resolverla.',
    'not-your-priority': 'Ahora mismo le toca responder al rival.',
    'no-chain': 'No hay ninguna cadena que pasar.',
    'trigger-choice-pending': 'Primero tienes que elegir la carta para ese efecto.',
    'no-response-window': 'Esa carta solo se puede usar en respuesta a lo que indica su texto.',
    'no-legal-target': 'No hay ningún objetivo válido para ese efecto.',
    'attacks-disabled': 'No puedes atacar este turno.',
    'cannot-be-targeted': 'Ese monstruo no puede ser objetivo de ataques.',
    'unique-card': 'Solo puedes tener una carta con ese nombre en el Campo.',
    'invalid-equip-target': 'Esa carta no se puede equipar a ese monstruo.',
    'not-your-card': 'Esa carta no es tuya.',
    'face-down': 'Una carta boca abajo no puede activar sus efectos.',
    negated: 'Los efectos de ese monstruo están negados.',
    frozen: 'Esa carta está congelada y no puede activar efectos.',
    'attacker-not-found': 'Ese monstruo ya no está en el Campo.',
    'defender-not-found': 'El monstruo atacado ya no está en el Campo.',
    'not-your-choice': 'Esa elección le corresponde al rival.',
    'no-pending-choice': 'No hay ninguna elección pendiente.',
    'no-special-summon-method': 'Esa carta no tiene un método de invocación especial.',
    'special-summon-condition-not-met': 'No cumples la condición para invocarla de forma especial.',
    'cannot-pay-special-summon-cost': 'No puedes pagar el coste de la invocación especial.',
    'invalid-equip-target': 'Ese monstruo no puede llevar este equipo.',
    frozen: 'Ese monstruo está congelado y no puede activar efectos.',
    'not-compiled': 'Ese monstruo no es un monstruo compilado.',
    'compiled-this-turn': 'No puedes descompilar un monstruo el turno en que fue compilado.',
  };
  if (reason && reason.startsWith('missing-material')) return 'Los materiales elegidos no cumplen el requisito de compilación.';
  return map[reason] || 'Acción no válida.';
}

export default DuelPage;

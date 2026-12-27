// A deck can be SAVED while still under construction (the deck-builder only blocks going over the
// max sizes), but it can only be PLAYED once it meets every size rule — checked here the same way
// the backend checks it before starting a duel, with the sizes the server sends (gameRules.js).
import { getGameRules } from './gameRules';
import { isHiddenEdition } from './expansions';
import { isAdminSession } from './localStorage.utils';

export function deckSizes(cards, fusionCards) {
  const totalMain = cards.reduce((sum, c) => sum + (c.amount || 0), 0);
  const totalFusion = fusionCards.reduce((sum, c) => sum + (c.amount || 0), 0);
  return { totalMain, totalFusion };
}

// Cards of an edition that isn't out yet can be kept in a deck, but not played — except by an admin,
// who tries them out.
export const hasHiddenCards = (deck) => !isAdminSession() && [...(deck.cards || []), ...(deck.fusionCards || [])].some((c) => isHiddenEdition(c.card?.expansion));

export function isDeckPlayable(deck) {
  if (hasHiddenCards(deck)) return false;
  const totalMain = (deck.cards || []).reduce((sum, c) => sum + (c.amount || 0), 0);
  const totalFusion = (deck.fusionCards || []).reduce((sum, c) => sum + (c.amount || 0), 0);
  const { minDeckSize, maxDeckSize, maxFusionCards } = getGameRules();
  return totalMain >= minDeckSize && totalMain <= maxDeckSize && totalFusion <= maxFusionCards;
}

import { useEffect, useState } from 'react';
import axios from 'axios';
import { isAdminSession } from './localStorage.utils';
// The same file the server seeds its editions from: what's shown until the server answers.
import defaults from '../../../../backend/src/data/seed/expansions_final.json';

// The game's editions (code, name, order) come from the server (GET /card/expansions, read from
// the database), fetched once and shared by every component. Cards only carry the code ("AdB").
let current = defaults;
let loading = null;
const listeners = new Set();

export function loadExpansions() {
  if (!loading) {
    loading = axios
      .get(`${import.meta.env.VITE_BACKEND_API_URL}/card/expansions`)
      .then((res) => {
        // A server that doesn't say yet which editions are visible: what the file says.
        if (Array.isArray(res.data) && res.data.length) current = res.data.map((e) => ({ visible: defaults.find((d) => d.code === e.code)?.visible, ...e }));
        listeners.forEach((notify) => notify(current));
        return current;
      })
      .catch(() => {
        loading = null; // try again next time a component asks
        return current;
      });
  }
  return loading;
}

// The editions in their listing order, re-rendering the component once the server's list arrives.
export function useExpansions() {
  const [expansions, setExpansions] = useState(current);
  useEffect(() => {
    listeners.add(setExpansions);
    loadExpansions();
    return () => listeners.delete(setExpansions);
  }, []);
  return expansions;
}

// Whether a card is shown for now: only those of an edition marked `visible` (expansions_final.json),
// and not the ones taken out of their edition (kept aside on a negative number).
// Hidden cards are still owned and still work in the decks that have them.
export const isVisibleCard = (card, expansions = current) =>
  !!card && !(card.number < 0) && expansions.some((e) => e.visible && e.code === card.expansion);

// Whether the signed-in player can build decks with a card (collection and deck editor): an admin
// also gets those of the hidden editions, to test them before they come out.
export const canBuildWith = (card, expansions = current) =>
  isVisibleCard(card, expansions) || (isAdminSession() && !!card && !(card.number < 0));

// An edition players can't use yet (`visible: false`).
export const isHiddenEdition = (code, expansions = current) => expansions.some((e) => e.code === code && !e.visible);

// An edition's name from its code, or the code itself if it is unknown.
export const expansionName = (code, expansions = current) => expansions.find((e) => e.code === code)?.name || code;

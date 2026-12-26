import { useEffect, useState } from 'react';
import axios from 'axios';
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
        if (Array.isArray(res.data) && res.data.length) current = res.data;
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

// An edition's name from its code, or the code itself if it is unknown.
export const expansionName = (code, expansions = current) => expansions.find((e) => e.code === code)?.name || code;

export const getStorageObject = (key) => {
  const item = localStorage.getItem(key);
  if (item !== null) {
    return JSON.parse(item);
  }
  return null;
};

export const setStorageObject = (key, object) => {
  localStorage.setItem(key, JSON.stringify(object));
};

export const deleteStorageObject = (key) => {
  localStorage.removeItem(key);
};

// What the session token (a JWT) says — {} if it can't be read.
const tokenPayload = (token) => {
  try {
    return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) || {};
  } catch (e) {
    return {};
  }
};

// When it expires, in seconds since 1970 — null if it doesn't say.
const tokenExpiry = (token) => {
  const { exp } = tokenPayload(token);
  return typeof exp === 'number' ? exp : null;
};

// The stored token, or null once it has expired (the session is dropped then, so the app sends
// the player back to the login screen instead of failing every request).
export const getUserToken = () => {
  const session = getStorageObject('user-session');
  if (!session || !session.token) return null;
  const exp = tokenExpiry(session.token);
  if (exp !== null && exp * 1000 <= Date.now()) {
    deleteStorageObject('user-session');
    return null;
  }
  return session.token;
};

// Whether the session is an admin's. Only for what the pages show: the server checks it by itself.
export const isAdminSession = () => {
  const token = getUserToken();
  return !!token && tokenPayload(token).admin === true;
};

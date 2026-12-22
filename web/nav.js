// Shared application state and navigation hooks so views never import from app.js (avoiding circular imports).

export const state = { me: null, libraries: [] };

let handlers = {
  go(path, { replace = false } = {}) {
    if (replace) location.replace('#' + path);
    else location.hash = '#' + path;
  },
  canGoBack() {
    return false;
  },
  async refreshLibraries() {
    return state.libraries;
  },
};

export function registerNavigation(next) {
  handlers = { ...handlers, ...next };
}

export function go(path, opts) {
  return handlers.go(path, opts);
}

export function canGoBack() {
  return handlers.canGoBack();
}

export function refreshLibraries() {
  return handlers.refreshLibraries();
}

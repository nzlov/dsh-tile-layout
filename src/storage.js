export const STORAGE_KEY = 'dsh-tile-layout:order:v1';

export function parseOrder(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? [...new Set(parsed.filter(id => typeof id === 'string' && id.trim()))]
      : [];
  } catch {
    return [];
  }
}

export const SESSION_BINDINGS_KEY = 'dsh-tile-layout:session-bindings:v1';
export const bindingIdValid = id => typeof id === 'string' && id.trim().length > 0;

export function parseSessionBindings(raw) {
  const targets = Object.create(null);
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return targets;
    for (const [anchor, target] of Object.entries(value)) {
      if (bindingIdValid(anchor) && bindingIdValid(target)) targets[anchor] = target;
    }
  } catch { /* Unavailable storage has no redirects. */ }
  return targets;
}

export function tileSessionId(targets, anchor) {
  return Object.hasOwn(targets, anchor) && bindingIdValid(targets[anchor]) ? targets[anchor] : anchor;
}

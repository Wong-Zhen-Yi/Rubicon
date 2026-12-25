// Short lists of names for error messages: the ones most like what was asked for come first.

const plain = (s) => String(s).toLowerCase().replace(/^(bone|mesh|node)\s*:\s*/, '');
const words = (s) => String(s).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);

/** 0..1, by the pairs of letters two words share. */
function alike(a, b) {
  if (a === b) return 1;
  const pairs = new Map();
  for (let i = 0; i + 1 < a.length; i++) pairs.set(a.slice(i, i + 2), (pairs.get(a.slice(i, i + 2)) ?? 0) + 1);
  let same = 0;
  for (let i = 0; i + 1 < b.length; i++) {
    const n = pairs.get(b.slice(i, i + 2)) ?? 0;
    if (n > 0) {
      same++;
      pairs.set(b.slice(i, i + 2), n - 1);
    }
  }
  return (2 * same) / Math.max(1, a.length + b.length - 2);
}

/**
 * At most `limit` of `names`, those nearest to `wanted` (a name or list of names) first, and how many more there are.
 * @param {string[]} names
 * @param {string | string[] | null} [wanted]
 */
export function nearestNames(names, wanted = null, limit = 12) {
  const all = [...new Set(names.map((n) => String(n ?? '').trim()).filter(Boolean))];
  const asked = [wanted ?? []].flat().filter((w) => typeof w === 'string' && w.trim()).map((w) => [plain(w).trim(), words(w.replace(/^(bone|mesh|node)\s*:\s*/i, ''))]);
  const score = (name) => {
    const low = name.toLowerCase();
    const own = words(name);
    return Math.max(0, ...asked.map(([w, parts]) => {
      const shared = parts.filter((p) => own.includes(p)).length / Math.max(1, parts.length);
      return Math.max(alike(w, low), shared * 0.9, low.length > 2 && w.includes(low) ? 0.8 : 0);
    }));
  };
  const scored = asked.length ? all.map((n) => [n, score(n)]).sort((a, b) => b[1] - a[1]).map(([n]) => n) : all;
  const more = scored.length - limit;
  return scored.slice(0, limit).join(', ') + (more > 0 ? `, ... (+${more} more; inspect_3d_model lists all)` : '');
}

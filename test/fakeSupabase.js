'use strict';

// Supabase em memória, só com o que os serviços do Vendeu? usam.
function fakeSupabase(tables = {}) {
  const db = {};
  for (const [k, v] of Object.entries(tables)) db[k] = v.map(r => ({ ...r }));
  const log = [];

  function query(table) {
    const rows = () => (db[table] = db[table] || []);
    let filters = [];
    let op = 'select';
    let payload = null;
    let order = null;
    let single = false;
    let limit = null;

    const match = r => filters.every(f => f(r));
    const run = () => {
      if (op === 'insert') {
        const list = Array.isArray(payload) ? payload : [payload];
        list.forEach(r => rows().push({ id: rows().length + 1, enviado_em: new Date().toISOString(), resposta: null, ...r }));
        log.push({ op, table, payload });
        return { data: null, error: null };
      }
      if (op === 'upsert') {
        const { rows: list, key, ignore } = payload;
        for (const r of list) {
          const i = rows().findIndex(x => x[key] === r[key]);
          if (i === -1) rows().push({ ...r });
          else if (!ignore) rows()[i] = { ...rows()[i], ...r };
        }
        log.push({ op, table, payload: list });
        return { data: null, error: null };
      }
      if (op === 'update') {
        const hit = rows().filter(match);
        hit.forEach(r => Object.assign(r, payload));
        log.push({ op, table, payload, ids: hit.map(r => r.id) });
        return { data: null, error: null };
      }
      let out = rows().filter(match).map(r => ({ ...r }));
      if (order) out.sort((a, b) => (a[order.col] < b[order.col] ? 1 : -1) * (order.asc ? -1 : 1));
      if (limit !== null) out = out.slice(0, limit);
      if (single) return out.length ? { data: out[0], error: null } : { data: null, error: { message: 'not found' } };
      return { data: out, error: null };
    };

    const q = {
      select: () => q,
      insert: p => { op = 'insert'; payload = p; return q; },
      update: p => { op = 'update'; payload = p; return q; },
      upsert: (p, o = {}) => { op = 'upsert'; payload = { rows: Array.isArray(p) ? p : [p], key: o.onConflict, ignore: !!o.ignoreDuplicates }; return q; },
      eq: (c, v) => { filters.push(r => r[c] === v); return q; },
      in: (c, vs) => { filters.push(r => vs.includes(r[c])); return q; },
      is: (c, v) => { filters.push(r => (r[c] ?? null) === v); return q; },
      gt: (c, v) => { filters.push(r => r[c] > v); return q; },
      lt: (c, v) => { filters.push(r => r[c] < v); return q; },
      limit: n => { limit = n; return q; },
      order: (col, o = {}) => { order = { col, asc: o.ascending !== false }; return q; },
      single: () => { single = true; return Promise.resolve(run()); },
      then: (res, rej) => Promise.resolve().then(run).then(res, rej),
    };
    return q;
  }

  return { from: query, db, log };
}

module.exports = { fakeSupabase };

// Memory cache in front of the Firestore store.
//
// Why: every open planner asks for the whole farm list every few seconds.
// Straight to Firestore that is (number of farms + 1) reads per poll, which
// burns through the free daily read quota (50,000) in an hour or two, after
// which Firestore refuses every read and the planner shows no farms.
//
// This server is the only thing that writes to the farm data (the Firestore
// rules block browsers), so it can keep an exact copy in memory:
//   - each document is read from Firestore once, then served from memory
//   - writes go to Firestore first, then update the copy
//   - every REFRESH_MS the copy is reloaded once, in case something was
//     changed outside this server (for example in the Firebase console)
// When Render puts the server to sleep the copy is lost and simply reloaded.

const REFRESH_MS = 30 * 60 * 1000;

module.exports = function cached(base) {
  const docs = new Map();   // path -> data object, or null when it doesn't exist
  const docAt = new Map();  // path -> time it was read
  const cols = new Map();   // collection path -> { ids: Set, at: time }
  const loading = new Map(); // de-duplicates parallel loads of the same thing

  const parentOf = p => p.slice(0, p.lastIndexOf('/'));
  const idOf = p => p.slice(p.lastIndexOf('/') + 1);
  const fresh = at => at && Date.now() - at < REFRESH_MS;

  function once(key, fn) {
    if (loading.has(key)) return loading.get(key);
    const pr = fn().finally(() => loading.delete(key));
    loading.set(key, pr);
    return pr;
  }

  function remember(path, data) {
    docs.set(path, data);
    docAt.set(path, Date.now());
    const c = cols.get(parentOf(path));
    if (c) { if (data === null) c.ids.delete(idOf(path)); else c.ids.add(idOf(path)); }
  }

  async function loadDoc(path) {
    return once('d:' + path, async () => {
      const d = await base.getDoc(path);
      remember(path, d.exists ? d.data : null);
    });
  }

  async function loadCol(path) {
    return once('c:' + path, async () => {
      const list = await base.listCollection(path);
      const now = Date.now();
      for (const k of [...docs.keys()]) if (parentOf(k) === path) { docs.delete(k); docAt.delete(k); }
      list.forEach(d => { docs.set(path + '/' + d.id, d.data); docAt.set(path + '/' + d.id, now); });
      cols.set(path, { ids: new Set(list.map(d => d.id)), at: now });
    });
  }

  return {
    kind: base.kind + '+cache',
    stats: () => ({ docs: docs.size, collections: cols.size }),

    async getDoc(path) {
      if (!docs.has(path) || !fresh(docAt.get(path))) await loadDoc(path);
      const data = docs.get(path);
      return { exists: data !== null && data !== undefined, data: data == null ? null : data };
    },

    async setDoc(path, data) {
      await base.setDoc(path, data);
      remember(path, JSON.parse(JSON.stringify(data)));
    },

    async updateDoc(path, partial) {
      await base.updateDoc(path, partial);
      // Firestore merges field paths its own way; re-read this one document
      // so the copy is exactly what Firestore now holds (1 read per update).
      docs.delete(path);
      await loadDoc(path);
    },

    async deleteDoc(path) {
      await base.deleteDoc(path);
      remember(path, null);
    },

    async listCollection(path) {
      const c = cols.get(path);
      if (!c || !fresh(c.at)) await loadCol(path);
      const ids = cols.get(path).ids;
      const out = [];
      for (const id of ids) {
        const p = path + '/' + id;
        if (!docs.has(p)) await loadDoc(p);
        const data = docs.get(p);
        if (data != null) out.push({ id, data });
      }
      return out;
    }
  };
};

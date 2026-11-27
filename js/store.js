// store.js -- courses drawn on the map, kept in this browser (IndexedDB).
// Two stores: 'meta' holds a small summary of each course for lists, 'courses' the
// whole thing (terrain and all, usually 1-3 MB).

const DB = 'golden-hour-ride';

function open() {
  return new Promise((res, rej) => {
    const rq = indexedDB.open(DB, 1);
    rq.onupgradeneeded = () => { rq.result.createObjectStore('meta'); rq.result.createObjectStore('courses'); };
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
  });
}
async function tx(stores, mode, fn) {
  const db = await open();
  try {
    return await new Promise((res, rej) => {
      const t = db.transaction(stores, mode), out = fn(t);
      t.oncomplete = () => res(out?.result);
      t.onerror = t.onabort = () => rej(t.error);
    });
  } finally { db.close(); }
}

export const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const summary = (id, c) => ({ id, name: c.name, km: c.km, climb: c.climb, steepest: c.steepest, built: c.built, start: c.start, profile: c.profile, open: !!c.open, waypoints: c.waypoints || null });

/** Summaries of every saved course, newest first. */
export async function listCourses() {
  try {
    const all = await tx(['meta'], 'readonly', t => t.objectStore('meta').getAll());
    return (all || []).sort((a, b) => (b.built || '').localeCompare(a.built || ''));
  } catch { return []; }
}
export const getCourse = id => tx(['courses'], 'readonly', t => t.objectStore('courses').get(id));
export async function saveCourse(id, course) {
  await tx(['meta', 'courses'], 'readwrite', t => { t.objectStore('courses').put(course, id); t.objectStore('meta').put(summary(id, course), id); });
  return id;
}
export async function renameCourse(id, name) {
  const c = await getCourse(id);
  if (c) { c.name = name; await saveCourse(id, c); }
}
export const deleteCourse = id => tx(['meta', 'courses'], 'readwrite', t => { t.objectStore('courses').delete(id); t.objectStore('meta').delete(id); });

// =====================
// ملاحظات المستخدم الخاصة على كل لقاء
// كل ملاحظة مستقلة: وقتها داخل اللقاء (اختياري) ونصها
// تُحفظ على الجهاز، وتُرفع مع الحساب مشفّرة برمز الدخول (AES-GCM)
// فلا يستطيع أحد قراءتها من قاعدة البيانات دون معرفة الرمز
// =====================
const NOTES_KEY = 'afaf_notes_v2';
const NOTES_KEY_V1 = 'afaf_notes_v1';      // الصيغة القديمة: نص واحد لكل لقاء
const NOTE_MAX = 500;                      // أقصى طول للملاحظة الواحدة
const NOTE_LEGACY_MAX = 2000;              // الملاحظات القديمة المنقولة قد تكون أطول
const NOTES_BUDGET = 2000;                 // حد اللقاء الواحد: مجموع الحروف + تكلفة ثابتة لكل ملاحظة
const NOTE_COST = 20;
const NOTES_PER_LECTURE = 150;
const NOTE_TOMB_MS = 90 * 24 * 3600 * 1000;
const NOTES_SALT = 'afaf-notes-v1';
// «ميزان القرار»: أسباب يكتبها المستمع في تمرين اللقاء، تُحفظ وتُرفع مع الملاحظات مشفّرة بالطريقة نفسها
const BAL_KEY = 'afaf_bal_v1';
const BAL_MAX_ROWS = 20;      // في القسم الواحد
const BAL_MAX_TEXT = 120;

const notes = (() => {
  // الحالة: { لقاء: { معرّف: [الوقت بالثواني أو -1، وقت آخر تعديل، النص أو null إذا حُذفت] } }
  // الملاحظة المحذوفة تبقى سجلًا فارغًا بتاريخه، حتى يصل الحذف إلى الأجهزة الأخرى
  const validItem = (n) => Array.isArray(n) && n.length === 3
    && typeof n[0] === 'number' && typeof n[1] === 'number' && (n[2] === null || typeof n[2] === 'string');

  // نسخة نظيفة من بيانات محفوظة أو قادمة من جهاز آخر
  function clean(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    Object.entries(raw).forEach(([lid, items]) => {
      if (!items || typeof items !== 'object' || Array.isArray(items)) return;
      const o = {};
      let count = 0;
      Object.entries(items).forEach(([nid, n]) => {
        if (count >= NOTES_PER_LECTURE || !/^[a-z0-9]{1,12}$/.test(nid) || !validItem(n)) return;
        o[nid] = [n[0] >= 0 ? Math.floor(n[0]) : -1, n[1], n[2] === null ? null : n[2].slice(0, NOTE_LEGACY_MAX)];
        count++;
      });
      if (count) out[lid] = o;
    });
    return out;
  }

  // تحويل الصيغة القديمة: نص اللقاء كله يصير ملاحظة واحدة بلا وقت، بمعرّف ثابت حتى لا تتكرر عند الدمج
  function fromV1(old) {
    const out = {};
    if (!old || typeof old !== 'object') return out;
    Object.entries(old).forEach(([lid, n]) => {
      if (!n || typeof n.t !== 'string' || typeof n.u !== 'number') return;
      out[lid] = { old0: [-1, n.u, n.t.trim() ? n.t : null] };
    });
    return out;
  }

  // سجلات الحذف القديمة لا حاجة إليها بعد أن وصلت إلى كل الأجهزة
  function prune(s) {
    const limit = Date.now() - NOTE_TOMB_MS;
    Object.keys(s).forEach(lid => {
      Object.keys(s[lid]).forEach(nid => { if (s[lid][nid][2] === null && s[lid][nid][1] < limit) delete s[lid][nid]; });
      if (!Object.keys(s[lid]).length) delete s[lid];
    });
    return s;
  }

  function load() {
    const v2 = storage.getJSON(NOTES_KEY);
    if (v2 && typeof v2 === 'object') return prune(clean(v2));
    const s = clean(fromV1(storage.getJSON(NOTES_KEY_V1)));
    if (Object.keys(s).length) storage.setJSON(NOTES_KEY, s);
    return s;
  }

  let state = load();

  // الميزان: { لقاء: { معرّف: [القسم 0..3، الوزن 0..10 (0: لم يُحدَّد)، وقت آخر تعديل، النص أو null إذا حُذف] } }
  const validRow = (r) => Array.isArray(r) && r.length === 4 && [0, 1, 2, 3].includes(r[0])
    && Number.isInteger(r[1]) && r[1] >= 0 && r[1] <= 10 && typeof r[2] === 'number' && (r[3] === null || typeof r[3] === 'string');
  function cleanBal(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    Object.entries(raw).forEach(([lid, rows]) => {
      if (!/^[cL][0-9]{2}$/.test(lid) || !rows || typeof rows !== 'object' || Array.isArray(rows)) return;
      const o = {};
      let n = 0;
      Object.entries(rows).forEach(([rid, r]) => {
        if (n >= BAL_MAX_ROWS * 6 || !/^[a-z0-9]{1,12}$/.test(rid) || !validRow(r)) return;
        o[rid] = [r[0], r[1], r[2], r[3] === null ? null : r[3].slice(0, BAL_MAX_TEXT)];
        n++;
      });
      if (n) out[lid] = o;
    });
    return out;
  }
  function pruneBal(b) {
    const limit = Date.now() - NOTE_TOMB_MS;
    Object.keys(b).forEach(lid => {
      Object.keys(b[lid]).forEach(rid => { if (b[lid][rid][3] === null && b[lid][rid][2] < limit) delete b[lid][rid]; });
      if (!Object.keys(b[lid]).length) delete b[lid];
    });
    return b;
  }
  let bal = pruneBal(cleanBal(storage.getJSON(BAL_KEY)));

  let rev = 0;
  const listeners = new Set();
  const notify = () => listeners.forEach(fn => fn());
  const persist = () => { storage.setJSON(NOTES_KEY, state); storage.setJSON(BAL_KEY, bal); };
  const commit = () => { rev++; persist(); notify(); };

  const timeOf = (s) => (typeof s === 'number' && s >= 0 ? Math.floor(s) : -1);
  const newId = () => Math.random().toString(36).slice(2, 8) || 'n' + Date.now().toString(36).slice(-5);

  // الملاحظات الظاهرة: ذات الوقت أولًا مرتبة به، ثم العامة بترتيب كتابتها
  function list(lid) {
    return Object.entries(state[lid] || {})
      .filter(([, n]) => n[2] !== null)
      .map(([id, n]) => ({ id, s: n[0] >= 0 ? n[0] : null, u: n[1], x: n[2] }))
      .sort((a, b) => (a.s === null) - (b.s === null) || (a.s ?? 0) - (b.s ?? 0) || a.u - b.u);
  }
  const count = (lid) => Object.values(state[lid] || {}).filter(n => n[2] !== null).length;
  const has = (lid) => count(lid) > 0;

  // المساحة المستعملة من حد اللقاء، والمتاحة لنص ملاحظة (جديدة، أو تعديل ملاحظة موجودة)
  const used = (lid) => Object.values(state[lid] || {}).reduce((sum, n) => sum + NOTE_COST + (n[2] ? n[2].length : 0), 0);
  function room(lid, nid) {
    const cur = nid && state[lid] && state[lid][nid];
    const curLen = cur && cur[2] ? cur[2].length : 0;
    const free = NOTES_BUDGET - used(lid) + (cur ? NOTE_COST + curLen : 0) - NOTE_COST;
    return Math.max(curLen, Math.min(cur ? NOTE_LEGACY_MAX : NOTE_MAX, free));
  }

  // يعيد معرّف الملاحظة الجديدة، أو null إذا كان النص فارغًا أو امتلأ حد اللقاء
  function add(lid, sec, text) {
    const x = String(text || '').trim();
    if (!x || x.length > room(lid, null)) return null;
    if (!state[lid]) state[lid] = {};
    let id = newId();
    while (state[lid][id]) id = newId();
    state[lid][id] = [timeOf(sec), Date.now(), x];
    commit();
    return id;
  }

  function update(lid, nid, sec, text) {
    const cur = state[lid] && state[lid][nid];
    if (!cur || cur[2] === null) return false;
    const x = String(text || '').trim();
    if (!x) { remove(lid, nid); return true; }
    if (x.length > room(lid, nid)) return false;
    state[lid][nid] = [timeOf(sec), Date.now(), x];
    commit();
    return true;
  }

  function remove(lid, nid) {
    if (!state[lid] || !state[lid][nid]) return;
    state[lid][nid] = [-1, Date.now(), null];
    commit();
  }

  // أسباب قسم من الميزان بترتيب كتابتها
  function balList(lid, sec) {
    return Object.entries(bal[lid] || {})
      .filter(([, r]) => r[3] !== null && r[0] === sec)
      .map(([id, r]) => ({ id, w: r[1], x: r[3], u: r[2] }))
      .sort((a, b) => a.u - b.u || (a.id < b.id ? -1 : 1));
  }
  function balAdd(lid, sec, text) {
    const x = String(text || '').trim().slice(0, BAL_MAX_TEXT);
    if (!x || balList(lid, sec).length >= BAL_MAX_ROWS) return null;
    if (!bal[lid]) bal[lid] = {};
    let id = newId();
    while (bal[lid][id]) id = newId();
    bal[lid][id] = [sec, 0, Date.now(), x];
    commit();
    return id;
  }
  // تعديل النص أو الوزن؛ النص الفارغ يحذف السبب
  function balSet(lid, rid, patch) {
    const r = bal[lid] && bal[lid][rid];
    if (!r || r[3] === null) return;
    const x = patch.x != null ? String(patch.x).trim().slice(0, BAL_MAX_TEXT) : r[3];
    if (!x) { balRemove(lid, rid); return; }
    const w = patch.w != null ? Math.max(0, Math.min(10, Math.round(patch.w))) : r[1];
    bal[lid][rid] = [r[0], w, Math.max(Date.now(), r[2] + 1), x];
    commit();
  }
  function balRemove(lid, rid) {
    const r = bal[lid] && bal[lid][rid];
    if (!r) return;
    bal[lid][rid] = [r[0], 0, Math.max(Date.now(), r[2] + 1), null];
    commit();
  }
  function mergeBal(remote) {
    let changed = false;
    Object.entries(cleanBal(remote)).forEach(([lid, rows]) => {
      Object.entries(rows).forEach(([rid, r]) => {
        const mine = bal[lid] && bal[lid][rid];
        if (mine && mine[2] >= r[2]) return;
        if (!bal[lid]) bal[lid] = {};
        bal[lid][rid] = r;
        changed = true;
      });
    });
    return changed;
  }

  // الدمج: لكل ملاحظة تبقى النسخة الأحدث، فلا يضيع ما كُتب على جهاز آخر
  function merge(remote, remoteBal) {
    let changed = remoteBal ? mergeBal(remoteBal) : false;
    Object.entries(clean(remote)).forEach(([lid, items]) => {
      Object.entries(items).forEach(([nid, n]) => {
        const mine = state[lid] && state[lid][nid];
        if (mine && mine[1] >= n[1]) return;
        if (!state[lid]) state[lid] = {};
        state[lid][nid] = n;
        changed = true;
      });
    });
    if (changed) { persist(); notify(); }
  }

  // مسح الملاحظات من هذا الجهاز فقط (عند الخروج)، وتبقى محفوظة في الحساب
  function reset() { state = {}; bal = {}; storage.set(NOTES_KEY, ''); storage.set(NOTES_KEY_V1, ''); storage.set(BAL_KEY, ''); rev++; notify(); }

  // مفتاح التشفير مشتق من رمز الدخول بملح مختلف عن البصمة المخزّنة
  const keyCache = {};
  async function keyFor(name) {
    if (keyCache[name]) return keyCache[name];
    const enc = new TextEncoder();
    const base = await crypto.subtle.importKey('raw', enc.encode(name), 'PBKDF2', false, ['deriveKey']);
    keyCache[name] = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: enc.encode(NOTES_SALT), iterations: 100000, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    return keyCache[name];
  }
  const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s); };
  const fromB64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

  // يعيد نصًا مشفّرًا لكل الملاحظات، أو null إذا لم تُكتب أي ملاحظة على هذا الجهاز
  async function encrypt(name) {
    if (!Object.keys(state).length && !Object.keys(bal).length) return null;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new TextEncoder().encode(JSON.stringify({ v: 2, n: state, b: bal }));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyFor(name), data));
    const out = new Uint8Array(iv.length + ct.length);
    out.set(iv); out.set(ct, iv.length);
    return toB64(out);
  }

  // يقبل الصيغة الجديدة والقديمة المحفوظة في الحساب
  async function decryptMerge(name, blob) {
    if (typeof blob !== 'string' || !blob) return;
    try {
      const all = fromB64(blob);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, await keyFor(name), all.slice(12));
      const data = JSON.parse(new TextDecoder().decode(plain));
      if (data && data.v === 2) merge(data.n, data.b); else merge(fromV1(data));
    } catch (e) {}
  }

  function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  return { list, count, has, room, add, update, remove, reset, encrypt, decryptMerge, subscribe,
    balList, balAdd, balSet, balRemove, get rev() { return rev; } };
})();

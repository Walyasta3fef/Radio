// =====================
// البحث في كلام اللقاءات
// الفهرس ملف واحد search-data.json يُبنى من التفريغات بالأداة tools/build-search.js، ويُنزَّل عند أول بحث
// ثم يُحفظ على الجهاز (يتولاه ملف التطبيق sw.js)، فيعمل البحث بعدها دون إنترنت.
// كل لقاء: m نص كل دقيقة، وs (إن وُجدت) فترات الكلام داخل كل دقيقة من علامات السكتات، لتقدير موضع الكلمة
// =====================
const SEARCH_URL = 'search-data.json';
const SEARCH_READY_KEY = 'afaf_search_ready';
const SEARCH_RECENT_KEY = 'afaf_search_recent_v1';
const SEARCH_RECENT_MAX = 8;
const SEARCH_LEAD = 6;   // يبدأ التشغيل قبل الموضع المقدَّر للكلمة بهذه الثواني

// توحيد الكتابة: بلا تشكيل ولا تطويل، والهمزات والتاء المربوطة والألف المقصورة بصورة واحدة،
// وكل ما ليس حرفًا أو رقمًا مسافة. يعيد النص الموحّد ومقابل كل حرف فيه في النص الأصلي
const SR_MAP = { 'أ': 'ا', 'إ': 'ا', 'آ': 'ا', 'ٱ': 'ا', 'ة': 'ه', 'ى': 'ي', 'ؤ': 'و', 'ئ': 'ي' };
function srNormalize(text, withMap) {
  let out = '';
  const map = withMap ? [] : null;
  let space = true;
  for (let i = 0; i < text.length; i++) {
    let c = text[i];
    const code = c.charCodeAt(0);
    if ((code >= 0x064B && code <= 0x065F) || code === 0x0670 || code === 0x0640 || c === 'ء') continue;
    if (code >= 0x0660 && code <= 0x0669) c = String(code - 0x0660);
    else if (code >= 0x06F0 && code <= 0x06F9) c = String(code - 0x06F0);
    else c = SR_MAP[c] || c.toLowerCase();
    const k = c.charCodeAt(0);
    if (!((k >= 0x0621 && k <= 0x064A) || (k >= 48 && k <= 57) || (k >= 97 && k <= 122))) {
      if (space) continue;
      c = ' ';
      space = true;
    } else space = false;
    out += c;
    if (map) map.push(i);
  }
  if (out.endsWith(' ')) { out = out.slice(0, -1); if (map) map.pop(); }
  return withMap ? { n: out, map } : out;
}

// هل الكلمتان بينهما حرف واحد مختلف أو زائد أو ناقص على الأكثر
function srOneEdit(a, b) {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la > lb) return srOneEdit(b, a);
  let i = 0;
  while (i < la && a[i] === b[i]) i++;
  if (la === lb) return a.slice(i + 1) === b.slice(i + 1);
  return a.slice(i) === b.slice(i + 1);
}
// الجزء من الكلمة الذي يطابق كلمة البحث مع خطأ حرف واحد (فتُقبل السوابق مثل «وال» و«فال»)، أو null
function srFuzzyForm(tok, w) {
  if (w.includes(tok)) return tok;
  if (tok.length < 4 || w.length < tok.length - 1) return null;
  for (let len = tok.length; len >= tok.length - 1 && len >= 1; len = len === tok.length ? len + 1 : len === tok.length + 1 ? tok.length - 1 : 0) {
    for (let s = 0; s + len <= w.length; s++) { const f = w.slice(s, s + len); if (srOneEdit(tok, f)) return f; }
  }
  return null;
}

const search = (() => {
  let state = 'idle';     // idle | loading | ready | offline | error
  let docs = null;        // { lid: [{ o: النص الأصلي، n: الموحّد، map، s: فترات الكلام } لكل دقيقة] }
  let vocab = null;       // كل كلمة موحّدة وعدد مرات ورودها، لتصحيح خطأ الكتابة في البحث
  let loading = null;
  const listeners = new Set();
  const emit = () => listeners.forEach(fn => { try { fn(); } catch (e) {} });

  function build(json) {
    const out = {};
    Object.keys((json && json.lectures) || {}).forEach(lid => {
      if (!LECTURE_BY_ID[lid]) return;
      const e = json.lectures[lid];
      out[lid] = (e.m || []).map((o, i) => {
        const r = srNormalize(String(o || ''), true);
        return { o: String(o || ''), n: r.n, map: r.map, s: e.s ? e.s[i] : null };
      });
    });
    return out;
  }

  function load() {
    if (state === 'ready') return Promise.resolve();
    if (loading) return loading;
    state = 'loading';
    emit();
    // no-cache: يسأل الخادم إن تغيّر الملف (ردّ صغير إن لم يتغير)، فيصل الفهرس الجديد دون تغيير الموقع
    loading = fetch(SEARCH_URL, { cache: 'no-cache' })
      .then(r => { if (!r.ok) throw new Error('http ' + r.status); return r.json(); })
      .then(json => {
        docs = build(json);
        vocab = new Map();
        Object.values(docs).forEach(rows => rows.forEach(r => r.n.split(' ').forEach(w => { if (w) vocab.set(w, (vocab.get(w) || 0) + 1); })));
        state = 'ready';
        storage.set(SEARCH_READY_KEY, '1');
      })
      .catch(() => { state = navigator.onLine === false ? 'offline' : 'error'; })
      .finally(() => { loading = null; emit(); });
    return loading;
  }

  // موضع الكلمة داخل الدقيقة بالتقريب: نسبة موضعها في نص الدقيقة، موزعة على فترات الكلام فقط
  function secOf(lid, minute, row, at) {
    const base = minute * 60;
    const ratio = row.n.length ? at / row.n.length : 0;
    let within;
    const s = row.s;
    if (s === 0 || !s || !s.length) within = ratio * 60;
    else {
      let total = 0;
      for (let i = 0; i + 1 < s.length; i += 2) total += s[i + 1] - s[i];
      let want = ratio * total;
      within = s[0];
      for (let i = 0; i + 1 < s.length; i += 2) {
        const len = s[i + 1] - s[i];
        if (want <= len) { within = s[i] + want; break; }
        want -= len;
        within = s[i + 1];
      }
    }
    const dur = LECTURE_BY_ID[lid].normal;
    return Math.max(base, Math.min(dur - 1, Math.floor(base + within - SEARCH_LEAD)));
  }

  // مقتطف حول أول تطابق في الدقيقة، مع مواضع التلوين في النص الأصلي
  function snippet(row, ranges) {
    const o = row.o;
    const os = ranges.map(([a, b]) => [row.map[a], row.map[b - 1] + 1]);
    const first = os[0][0];
    let start = Math.max(0, first - 55);
    if (start > 0) { const sp = o.indexOf(' ', start); start = sp >= 0 && sp < first ? sp + 1 : start; }
    let end = Math.min(o.length, first + 150);
    if (end < o.length) { const sp = o.lastIndexOf(' ', end); end = sp > os[0][1] ? sp : end; }
    const marks = os.filter(([a, b]) => a >= start && b <= end).map(([a, b]) => [a - start, b - start]);
    return { text: o.slice(start, end), marks, pre: start > 0, post: end < o.length };
  }

  // البحث: مطابقة كاملة بعد توحيد الكتابة، وإن لم توجد أي نتيجة فمطابقة تقبل خطأ حرف واحد في كل كلمة
  function run(q) {
    const qn = srNormalize(q || '');
    if (!docs || qn.replace(/ /g, '').length < 2) return null;
    const order = Object.keys(docs).sort((a, b) => courseIndex(a) - courseIndex(b));

    const exactRanges = (row) => {
      const out = [];
      let at = row.n.indexOf(qn);
      while (at >= 0) { out.push([at, at + qn.length]); at = row.n.indexOf(qn, at + qn.length); }
      return out;
    };
    const toks = qn.split(' ');
    // لكل كلمة في البحث: الصيغ القريبة منها (حرف واحد) الموجودة فعلًا في اللقاءات، وتُبقى الشائعة منها فقط
    // فكلمة «الصداغ» تصير «الصداع» ولا تجرّ معها «الصياغة» النادرة
    let forms = null;
    const pickForms = () => toks.map(tok => {
      const freq = new Map();
      vocab.forEach((n, w) => { const f = srFuzzyForm(tok, w); if (f) freq.set(f, (freq.get(f) || 0) + n); });
      const top = Math.max(0, ...freq.values());
      return [...freq.entries()].filter(([, n]) => n >= top / 2).map(([f]) => f);
    });
    const cache = toks.map(() => new Map());
    const fuzzyRanges = (row) => {
      const out = [];
      const words = [];
      const re = /\S+/g;
      let m;
      while ((m = re.exec(row.n))) words.push([m.index, m.index + m[0].length, m[0]]);
      for (let i = 0; i + toks.length <= words.length; i++) {
        let ok = true;
        for (let k = 0; k < toks.length && ok; k++) {
          const w = words[i + k][2];
          let hit = cache[k].get(w);
          if (hit == null) { hit = forms[k].some(f => w.includes(f)); cache[k].set(w, hit); }
          ok = hit;
        }
        if (ok) { out.push([words[i][0], words[i + toks.length - 1][1]]); i += toks.length - 1; }
      }
      return out;
    };

    const collect = (finder) => {
      const groups = [];
      let places = 0;
      order.forEach(lid => {
        const hits = [];
        docs[lid].forEach((row, minute) => {
          if (!row.n) return;
          const ranges = finder(row);
          if (!ranges.length) return;
          hits.push({ minute, sec: secOf(lid, minute, row, ranges[0][0]), snip: snippet(row, ranges) });
        });
        if (hits.length) { groups.push({ lid, hits }); places += hits.length; }
      });
      return { groups, places };
    };
    let res = collect(exactRanges);
    let fuzzy = false;
    if (!res.places && toks.some(tk => tk.length >= 4)) {
      forms = pickForms();
      if (forms.every(f => f.length)) { res = collect(fuzzyRanges); fuzzy = res.places > 0; }
    }
    return { q, groups: res.groups, places: res.places, lectures: res.groups.length, fuzzy };
  }

  // عمليات البحث السابقة على هذا الجهاز فقط
  const recent = () => (storage.getJSON(SEARCH_RECENT_KEY) || []).filter(x => typeof x === 'string');
  function addRecent(q) {
    q = String(q || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (srNormalize(q).length < 2) return;
    const qn = srNormalize(q);
    storage.setJSON(SEARCH_RECENT_KEY, [q, ...recent().filter(x => srNormalize(x) !== qn)].slice(0, SEARCH_RECENT_MAX));
    emit();
  }
  function removeRecent(q) { storage.setJSON(SEARCH_RECENT_KEY, recent().filter(x => x !== q)); emit(); }
  function clearRecent() { storage.setJSON(SEARCH_RECENT_KEY, []); emit(); }

  return {
    load, run, recent, addRecent, removeRecent, clearRecent,
    get state() { return state; },
    get everReady() { return storage.get(SEARCH_READY_KEY) === '1'; },
    has: (lid) => !!(docs && docs[lid]),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
})();

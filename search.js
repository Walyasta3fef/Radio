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
const SEARCH_ANY_MAX = 30;   // أقصى عدد للنتائج في البحث بأي كلمة من الجملة
// كلمات شائعة لا يُبحث بها وحدها (بعد توحيد الكتابة)
const SR_STOP = new Set(('انا انت انتي احنا انتو هو هي هم ده دي دا دول كده كدا خلاص لازم طالما عايز عاوز عايزه مش ما في من علي الي اللي او يعني بس كان كانت ليه ازاي ايه طيب لو لما مع عن ان الا اني انه انها وانا لكن بعد قبل كل حاجه حد اقدر ممكن تمام اوكي هل اي هذا هذه ذلك التي الذي الان دلوقتي دلوقت برضه برضو بقي اوي جدا كمان عشان علشان يا بتاع بتاعي ازيك').split(' '));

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

// مطابقة الكلمة كاملة: تُقبل قبلها «و ف ب ك ل» و«ال/لل»، وبعدها ضمائر ونهايات شائعة،
// فكلمة «الان» لا تطابق «الانسحاب»، و«اتفرج» تطابق «واتفرجت»
const SR_SUF = '(?:ه|ها|هم|ك|كم|ي|ني|نا|ت|تي|تو|وا|و|ون|ات|يه)?';
const srBase = (tok) => (tok.length > 4 && tok.startsWith('ال') ? tok.slice(2) : tok);
const srEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function srWordRe(tok) { return new RegExp('^(?:[وفبكل])?(?:ال|لل)?' + srEsc(srBase(tok)) + SR_SUF + '$'); }
// كلمات الدقيقة الموحّدة ومواضعها، تُحسب مرة واحدة
function srWords(row) {
  if (row.w) return row.w;
  const out = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(row.n))) out.push([m.index, m.index + m[0].length, m[0]]);
  row.w = out;
  return out;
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

    const toks = qn.split(' ');
    // العبارة كلمات كاملة متتالية
    const phraseRanges = (row, match) => {
      const out = [];
      const words = srWords(row);
      for (let i = 0; i + toks.length <= words.length; i++) {
        let ok = true;
        for (let k = 0; k < toks.length && ok; k++) ok = match(k, words[i + k][2]);
        if (ok) { out.push([words[i][0], words[i + toks.length - 1][1]]); i += toks.length - 1; }
      }
      return out;
    };
    const exactRes = toks.map(srWordRe);
    const exactCache = toks.map(() => new Map());
    const exactRanges = (row) => phraseRanges(row, (k, w) => {
      let hit = exactCache[k].get(w);
      if (hit == null) { hit = exactRes[k].test(w); exactCache[k].set(w, hit); }
      return hit;
    });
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
    let formRes = null;
    const fuzzyRanges = (row) => phraseRanges(row, (k, w) => {
      let hit = cache[k].get(w);
      if (hit == null) { hit = formRes[k].some(re => re.test(w)); cache[k].set(w, hit); }
      return hit;
    });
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
      if (forms.every(f => f.length)) { formRes = forms.map(fs => fs.map(srWordRe)); res = collect(fuzzyRanges); fuzzy = res.places > 0; }
    }
    // جملة كاملة لا توجد كما هي: تُرتَّب الدقائق حسب عدد كلماتها الموجودة فيها
    if (!res.places && toks.length > 1) res = anyWord(order, toks);
    return { q, groups: res.groups, places: res.places, lectures: res.groups.length, fuzzy };
  }

  // البحث بأي كلمة من الجملة: تُهمَل الكلمات الشائعة القصيرة، وتُرتَّب الدقائق حسب عدد الكلمات المختلفة
  // الموجودة فيها ثم عدد مرات ورودها، ويُكتفى بأفضلها
  function anyWord(order, toks) {
    const words = [...new Set(toks.filter(tk => tk.length >= 2 && !SR_STOP.has(tk)))];
    if (!words.length) return { groups: [], places: 0 };
    const res = words.map(srWordRe);
    const cache = new Map();
    const need = Math.min(2, words.length);
    const found = [];
    order.forEach(lid => {
      docs[lid].forEach((row, minute) => {
        if (!row.n) return;
        const kinds = new Set();
        const ranges = [];
        srWords(row).forEach(([a, b, w]) => {
          let k = cache.get(w);
          if (k == null) { k = res.findIndex(re => re.test(w)); cache.set(w, k); }
          if (k >= 0) { kinds.add(k); ranges.push([a, b]); }
        });
        if (kinds.size < need) return;
        found.push({ lid, minute, score: kinds.size * 1000 + ranges.length, ranges, row });
      });
    });
    found.sort((a, b) => b.score - a.score);
    const groups = [];
    const byLid = {};
    found.slice(0, SEARCH_ANY_MAX).forEach(f => {
      let g = byLid[f.lid];
      if (!g) { g = byLid[f.lid] = { lid: f.lid, hits: [] }; groups.push(g); }
      g.hits.push({ minute: f.minute, sec: secOf(f.lid, f.minute, f.row, f.ranges[0][0]), snip: snippet(f.row, f.ranges) });
    });
    return { groups, places: Math.min(found.length, SEARCH_ANY_MAX) };
  }

  // عمليات البحث السابقة على هذا الجهاز فقط
  // لا يُحفظ أي نص يكتبه المستخدم: كانت آخر عمليات البحث تُحفظ على الجهاز، فتُمسح إن وُجدت
  try { localStorage.removeItem(SEARCH_RECENT_KEY); } catch (e) {}
  const recent = () => [];
  function addRecent() {}
  function removeRecent() {}
  function clearRecent() {}

  return {
    load, run, recent, addRecent, removeRecent, clearRecent,
    get state() { return state; },
    get everReady() { return storage.get(SEARCH_READY_KEY) === '1'; },
    has: (lid) => !!(docs && docs[lid]),
    minuteText: (lid, minute) => (docs && docs[lid] && docs[lid][minute - 1] ? docs[lid][minute - 1].o : ''),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
})();

// =====================
// البحث بالمعنى: الخادم يحوّل النص إلى متجه ويعيد أقرب 5 دقائق، ومن كل دقيقة أقرب جملتين.
// يعمل مع الإنترنت فقط؛ وعند انقطاعه تعرض صفحة البحث نتائج البحث بالكلمات.
// وإن تعذّر لسبب عابر يُعاد مرة واحدة بصمت، ثم تظهر رسالة وزر لإعادة البحث
// =====================
const SEM_URL = 'https://walyastaafef-search.ka-abdullah1133.workers.dev/search';
const SEM_BASE = SEM_URL.replace(/\/search$/, '');
const SEM_TIMEOUT = 15000;
const SEM_RETRY_WAIT = 800;      // قبل الإعادة الصامتة
const SEM_RETRY_TIMEOUT = 10000; // مهلة الإعادة أقصر، فلا يطول انتظار الزائر

const semantic = {
  // يعيد { results, none } أو يرمي خطأ فيه kind: offline | busy | quota | error
  // الإعادة للأخطاء العابرة وحدها: كثرة الطلبات ونفاد رصيد اليوم لا تصلحهما الإعادة
  query(q) {
    return semantic.once(q, SEM_TIMEOUT).catch(e => {
      if (e.kind !== 'error') throw e;
      return new Promise(r => setTimeout(r, SEM_RETRY_WAIT)).then(() => semantic.once(q, SEM_RETRY_TIMEOUT));
    });
  },
  once(q, timeout) {
    if (navigator.onLine === false) return Promise.reject({ kind: 'offline' });
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = setTimeout(() => ctl && ctl.abort(), timeout);
    return fetch(SEM_URL + '?q=' + encodeURIComponent(q), { signal: ctl ? ctl.signal : undefined, cache: 'no-store' })
      .then(r => r.json().catch(() => ({})).then(j => {
        if (r.status === 429) throw { kind: 'busy' };
        if (!r.ok && /\b4006\b|daily free allocation/.test(String(j.detail || ''))) throw { kind: 'quota' };
        // قائمة فارغة دون العلامة none ليست جوابًا بأن لا شيء يناسب
        if (!r.ok || !Array.isArray(j.r) || (!j.r.length && !j.none)) throw { kind: 'error' };
        return {
          none: !j.r.length,
          lg: typeof j.lg === 'string' ? j.lg : null,
          results: j.r.filter(x => x && LECTURE_BY_ID[x.l] && x.m > 0).map(x => ({
            lid: x.l, minute: x.m, quotes: (x.q || []).map(String), text: String(x.t || ''),
            sec: Math.min(LECTURE_BY_ID[x.l].normal - 1, (x.m - 1) * 60),
            // نهاية المقطع في «استمع للكل»: من الخادم، وإلا دقيقتان
            end: Math.min(LECTURE_BY_ID[x.l].normal, (Math.max(x.m + 1, Number(x.e) || 0)) * 60),
            endMin: Math.max(x.m + 1, Number(x.e) || 0),
            best: Number(x.b) || x.m,
          })),
        };
      }))
      .catch(e => { throw (e && e.kind) ? e : { kind: navigator.onLine === false ? 'offline' : 'error' }; })
      .finally(() => clearTimeout(timer));
  },
  // نص المقطع كاملًا للقراءة: يُحمّل عند الطلب ويبقى في الذاكرة فقط
  clip(lid, s, e) {
    const key = lid + ':' + s + ':' + e;
    if (semantic.clips.has(key)) return Promise.resolve(semantic.clips.get(key));
    return fetch(SEM_BASE + '/clip?l=' + encodeURIComponent(lid) + '&s=' + s + '&e=' + e, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error('clip ' + r.status))))
      .then(j => { const m = j.m || {}; semantic.clips.set(key, m); return m; });
  },
  clips: new Map(),
  // سجل التطوير: فُتحت نتيجة من هذا البحث (تشغيل أو عرض الدقيقة أو مشاركة). مرة واحدة لكل بحث
  opened(lg) {
    if (!lg || semantic.sent.has(lg)) return;
    semantic.sent.add(lg);
    try {
      fetch(SEM_BASE + '/log/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: lg }), keepalive: true }).catch(() => {});
    } catch (e) {}
  },
  sent: new Set(),
  // للمالك فقط: آخر أسئلة البحث. يتحقق الخادم من حساب Google نفسه
  async list() {
    const user = firebase.auth().currentUser;
    if (!user) throw new Error('auth');
    const token = await user.getIdToken();
    const r = await fetch(SEM_BASE + '/log/list', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: '{}', cache: 'no-store' });
    if (!r.ok) throw new Error('list ' + r.status);
    const j = await r.json();
    return { rows: j.rows || [], daily: j.daily || [], today: j.today || '', cap: j.cap || 300 };
  },
};

// هل النص عن إيذاء النفس أو تمني الموت؟ عبارات صريحة فقط، فلا يظهر سطر المساعدة لمجرد «كرهت نفسي» أو «زهقت»
const SR_HARM = [
  'انتحر', 'انتحار', 'اموت نفسي', 'اقتل نفسي', 'اموت روحي', 'اقتل روحي', 'مش عايز اعيش', 'مش عاوز اعيش', 'مش عايز اكمل حياتي',
  'عايز اموت', 'عاوز اموت', 'نفسي اموت', 'اتمني الموت', 'اتمني اموت', 'نفسي في الموت', 'اذي نفسي', 'اوذي نفسي', 'ايذاء نفسي',
  'ايذاء النفس', 'اجرح نفسي', 'انهي حياتي', 'اخلص من حياتي', 'اخلص علي نفسي', 'اموت واستريح', 'الموت احسن', 'الموت ارحم',
  'ارمي نفسي', 'اشنق نفسي', 'مش عايز اصحي', 'ياريتني اموت', 'يا ريتني اموت', 'اريد ان اموت', 'لا اريد ان اعيش',
].map(x => srNormalize(x));
const srIsHarm = (q) => { const n = ' ' + srNormalize(q || '') + ' '; return SR_HARM.some(p => n.includes(p)); };

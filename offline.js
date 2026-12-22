// =====================
// الاستماع دون اتصال (للكورس فقط، والراديو يبقى بثًا مباشرًا)
// يُحمَّل اللقاء كاملًا ويُحفظ في مخزن خاص بالموقع داخل المتصفح (Cache Storage)،
// ثم يُشغَّل منه مباشرة دون إنترنت
// المتصفح قد يحذف المخزن إذا امتلأت ذاكرة الجهاز أو مُسحت بيانات الموقع،
// لذلك تُراجَع القائمة عند كل فتح وتُطابَق مع الموجود فعلًا
// =====================
const OFFLINE_KEY = 'afaf_offline_v1';
const OFFLINE_SIZES_KEY = 'afaf_media_sizes_v1';
const AUDIO_CACHE = 'audio-v1';              // ملف sw.js يُبقي كل مخزن يبدأ بـ audio- عند التحديث
const SIZES_FRESH_MS = 7 * 24 * 3600 * 1000;
const SIZES_RETRY_MS = 10 * 60 * 1000;
// التحميل على أجزاء: كل جزء يُحفظ فور اكتماله، فإذا توقف التحميل أكمل من حيث توقف
const OFFLINE_PARTS_KEY = 'afaf_offline_parts_v1';
const PART_SIZE = 4 * 1024 * 1024;
const PART_PARALLEL = 3;                     // عدد الأجزاء التي تُحمَّل في الوقت نفسه
const PART_RETRIES = 4;                      // محاولات الجزء الواحد قبل الإيقاف
const PART_KEEP_MS = 30 * 24 * 3600 * 1000;  // التحميل الناقص المتروك يُحذف بعد 30 يومًا من آخر نشاط

const offline = (() => {
  const supported = (() => {
    try {
      return 'caches' in window && typeof fetch === 'function'
        && typeof AbortController === 'function' && typeof URL.createObjectURL === 'function';
    } catch (e) { return false; }
  })();

  const savedIndex = storage.getJSON(OFFLINE_KEY);
  const index = savedIndex && typeof savedIndex === 'object' ? savedIndex : {};   // { 'normal:L05': الحجم بالبايت }
  // التحميلات الناقصة: { 'normal:c01': { total, got: [أرقام الأجزاء المحفوظة], at: آخر نشاط } }
  const savedParts = storage.getJSON(OFFLINE_PARTS_KEY);
  const parts = savedParts && typeof savedParts === 'object' ? savedParts : {};
  const urls = new Map();        // روابط التشغيل الجاهزة للملفات المحمّلة
  const preparing = new Map();
  const jobs = new Map();        // التحميلات الجارية: { loaded, total, ctrl }
  const errors = new Map();      // آخر خطأ تحميل لكل لقاء (مفتاح نص في i18n)
  const broken = new Set();      // ملفات تعذّرت قراءتها في هذه الجلسة
  const listeners = new Set();
  let notifyTimer = null;

  const keyOf = (variant, id) => variant + ':' + id;
  // مفتاح الملف داخل المخزن: عنوان داخلي ثابت لا يُطلب من الشبكة أبدًا
  const cacheUrl = (variant, id) => new URL('offline-audio/' + variant + '/' + id + '.mp3', location.href.split('#')[0]).href;
  const partUrl = (variant, id, i) => new URL('offline-part/' + variant + '/' + id + '/' + i, location.href.split('#')[0]).href;
  const openCache = () => caches.open(AUDIO_CACHE);
  const persistParts = () => storage.setJSON(OFFLINE_PARTS_KEY, parts);
  const partCount = (total) => Math.ceil(total / PART_SIZE);
  const partLen = (total, i) => Math.min(PART_SIZE, total - i * PART_SIZE);
  const partLoaded = (rec) => rec.got.reduce((s, i) => s + partLen(rec.total, i), 0);

  const persist = () => storage.setJSON(OFFLINE_KEY, index);
  const notify = () => { clearTimeout(notifyTimer); notifyTimer = null; listeners.forEach(fn => fn()); };
  const notifySoon = () => { if (!notifyTimer) notifyTimer = setTimeout(notify, 300); };

  const has = (variant, id) => !!index[keyOf(variant, id)] && !broken.has(keyOf(variant, id));
  const url = (variant, id) => urls.get(keyOf(variant, id)) || null;

  function forget(k) {
    delete index[k];
    urls.delete(k);
    persist();
  }

  // تجهيز رابط التشغيل لملف محمّل. يعيد الرابط، أو null إذا لم يعد الملف موجودًا
  function prepare(variant, id) {
    const k = keyOf(variant, id);
    if (urls.has(k)) return Promise.resolve(urls.get(k));
    if (!supported || !has(variant, id)) return Promise.resolve(null);
    if (preparing.has(k)) return preparing.get(k);
    const p = (async () => {
      try {
        const res = await (await openCache()).match(cacheUrl(variant, id));
        const blob = res && await res.blob();
        if (!blob || !blob.size) { forget(k); notify(); return null; }
        const u = URL.createObjectURL(blob);
        urls.set(k, u);
        return u;
      } catch (e) {
        broken.add(k);
        notify();
        return null;
      } finally { preparing.delete(k); }
    })();
    preparing.set(k, p);
    return p;
  }

  // تعذّر تشغيل الملف المحفوظ: يُجهَّز من جديد في المحاولة التالية
  function invalidate(variant, id) { urls.delete(keyOf(variant, id)); }

  function errorKey(e, aborted) {
    if (aborted) return null;
    if (!navigator.onLine) return 'dlNeedNet';
    if (e && (e.name === 'QuotaExceededError' || e.message === 'space')) return 'dlNoSpace';
    return 'dlFailed';
  }

  // تحميل واحد: بالكتابة إلى المخزن أثناء التحميل (stream)، أو بتحميل الملف كله ثم حفظه (blob)
  async function fetchInto(variant, id, job, useStream) {
    const k = keyOf(variant, id);
    const target = cacheUrl(variant, id);
    const res = await fetch(mediaUrl(variant, id), { signal: job.ctrl.signal, mode: 'cors', credentials: 'omit' });
    if (res.status !== 200) throw new Error('http ' + res.status);
    if (/^text\//i.test(res.headers.get('content-type') || '')) throw new Error('type');
    const declared = parseInt(res.headers.get('content-length') || '0', 10) || 0;
    job.total = declared || sizes.s[k] || 0;
    job.loaded = 0;

    // التأكد من وجود مساحة كافية قبل البدء
    let est = null;
    try { est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null; } catch (e) {}
    if (est && est.quota && job.total && est.quota - (est.usage || 0) < job.total * 1.05) throw new Error('space');

    const cache = await openCache();
    const headers = { 'Content-Type': 'audio/mpeg' };
    job.storing = true;
    if (useStream) {
      // فلا يُحمَّل الملف كله في ذاكرة الجهاز
      const reader = res.body.getReader();
      const stream = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) { controller.close(); return; }
            job.loaded += value.byteLength;
            notifySoon();
            controller.enqueue(value);
          } catch (e) { controller.error(e); }
        },
        cancel(reason) { try { reader.cancel(reason); } catch (e) {} },
      });
      await cache.put(target, new Response(stream, { headers }));
    } else {
      const blob = await res.blob();
      job.loaded = blob.size;
      await cache.put(target, new Response(blob, { headers }));
    }
    if (job.ctrl.signal.aborted) throw new Error('aborted');
    if (!job.loaded || (declared && job.loaded !== declared)) throw new Error('short');
    return job.loaded;
  }

  // انتظار عودة الاتصال، أو إلغاء التحميل
  function waitOnline(job) {
    if (navigator.onLine) return Promise.resolve();
    job.waiting = true; notify();
    return new Promise((resolve, reject) => {
      const done = () => { window.removeEventListener('online', done); job.ctrl.signal.removeEventListener('abort', done); job.waiting = false; notify(); job.ctrl.signal.aborted ? reject(new Error('aborted')) : resolve(); };
      window.addEventListener('online', done);
      job.ctrl.signal.addEventListener('abort', done);
    });
  }
  // الشاشة مطفأة أو الصفحة في الخلفية: المتصفح يوقف التحميل، فيُنتظر رجوعها دون احتساب ذلك فشلًا
  function waitVisible(job) {
    if (!document.hidden) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => { if (document.hidden && !job.ctrl.signal.aborted) return; document.removeEventListener('visibilitychange', done); job.ctrl.signal.removeEventListener('abort', done); resolve(); };
      document.addEventListener('visibilitychange', done);
      job.ctrl.signal.addEventListener('abort', done);
    });
  }

  // العنوان النهائي للملف بعد تحويل الأرشيف: طلب عادي يُقطع فور وصول الرد فلا يُحمَّل منه شيء يُذكر.
  // طلب جزء من العنوان الأصلي مباشرة يرفضه المتصفح، لأن الأرشيف يحوّله إلى خادم آخر
  async function resolveUrl(job, url) {
    const c = new AbortController();
    const stop = () => c.abort();
    job.ctrl.signal.addEventListener('abort', stop);
    try {
      const res = await fetch(url, { signal: c.signal, mode: 'cors', credentials: 'omit' });
      const final = res.url || url;
      c.abort();
      return res.ok ? final : url;
    } finally { job.ctrl.signal.removeEventListener('abort', stop); }
  }

  // منع الشاشة من الانطفاء طوال التحميل، في المتصفحات التي تدعم ذلك
  let wake = null;
  async function holdScreen() {
    if (!jobs.size || document.hidden || wake || !navigator.wakeLock) return;
    try {
      wake = await navigator.wakeLock.request('screen');
      wake.addEventListener('release', () => { wake = null; });
      if (!jobs.size) freeScreen();
    } catch (e) { wake = null; }
  }
  function freeScreen() {
    if (jobs.size || !wake) return;
    try { wake.release(); } catch (e) {}
    wake = null;
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) holdScreen(); });

  const sleep = (ms, job) => new Promise(r => { const tm = setTimeout(r, ms); job.ctrl.signal.addEventListener('abort', () => { clearTimeout(tm); r(); }); });

  // طلب جزء من الملف. يعيد الاستجابة إن كانت جزئية (206)، أو null إن لم يدعم الخادم طلب الأجزاء
  async function fetchRange(job, url, from, to) {
    const res = await fetch(url, { signal: job.ctrl.signal, mode: 'cors', credentials: 'omit', headers: { Range: 'bytes=' + from + '-' + to } });
    if (res.status === 200) { try { res.body && res.body.cancel(); } catch (e) {} return null; }
    if (res.status !== 206) throw new Error('http ' + res.status);
    return res;
  }

  // التحميل على أجزاء. يعيد الحجم عند الاكتمال، أو null إن لم يدعم الخادم الأجزاء (فيُستعمل التحميل الكامل)
  async function fetchParts(variant, id, job) {
    const k = keyOf(variant, id);
    const original = mediaUrl(variant, id);
    let url = await resolveUrl(job, original);
    let rec = parts[k];
    if (!rec || !rec.total) {
      let res;
      // متصفح أو خادم يرفض طلب الأجزاء: الرجوع إلى التحميل الكامل
      try { res = await fetchRange(job, url, 0, PART_SIZE - 1); }
      catch (e) { if (job.ctrl.signal.aborted || !navigator.onLine || !(e instanceof TypeError)) throw e; return null; }
      if (!res) return null;
      const m = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '');
      const total = m ? parseInt(m[1], 10) : 0;
      if (!total) { try { res.body && res.body.cancel(); } catch (e) {} return null; }
      let est = null;
      try { est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null; } catch (e) {}
      if (est && est.quota && est.quota - (est.usage || 0) < total * 2.05) throw new Error('space');
      const blob = await res.blob();
      if (blob.size !== partLen(total, 0)) throw new Error('short');
      rec = parts[k] = { total, got: [], at: Date.now() };
      await (await openCache()).put(partUrl(variant, id, 0), new Response(blob));
      rec.got.push(0); persistParts();
    }
    job.total = rec.total;
    job.loaded = partLoaded(rec);
    job.storing = true;
    rec.at = Date.now(); persistParts(); notify();

    const n = partCount(rec.total);
    const queue = [];
    for (let i = 0; i < n; i++) if (!rec.got.includes(i)) queue.push(i);
    const cache = await openCache();
    job.resumable = true;

    async function one(i) {
      const want = partLen(rec.total, i);
      for (let tries = 0; ; tries++) {
        if (job.ctrl.signal.aborted) throw new Error('aborted');
        if (fail) throw fail;
        await waitOnline(job);
        await waitVisible(job);
        try {
          let res;
          try { res = await fetchRange(job, url, i * PART_SIZE, i * PART_SIZE + want - 1); }
          catch (e) {
            // العنوان النهائي قد يتغيّر مع الوقت: يُطلب من جديد
            if (job.ctrl.signal.aborted) throw e;
            url = await resolveUrl(job, original);
            res = await fetchRange(job, url, i * PART_SIZE, i * PART_SIZE + want - 1);
          }
          if (!res) throw new Error('range');
          const blob = await res.blob();
          if (blob.size !== want) throw new Error('short');
          await cache.put(partUrl(variant, id, i), new Response(blob));
          rec.got.push(i); rec.at = Date.now(); persistParts();
          job.loaded += want; notifySoon();
          return;
        } catch (e) {
          if (job.ctrl.signal.aborted || (e && (e.name === 'QuotaExceededError' || e.message === 'space'))) throw e;
          // ما فشل والصفحة في الخلفية أو بلا اتصال لا يُحتسب من المحاولات
          if (document.hidden || !navigator.onLine) { tries--; continue; }
          if (tries >= PART_RETRIES) throw e;
          await sleep(1500 * (tries + 1), job);
        }
      }
    }
    // عند فشل جزء تتوقف بقية الأجزاء، ويُنتظر انتهاء الجاري منها قبل الإبلاغ
    let fail = null;
    async function worker() {
      while (queue.length && !fail) {
        try { await one(queue.shift()); } catch (e) { fail = fail || e; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(PART_PARALLEL, queue.length) }, worker));
    if (fail) throw fail;

    // تجميع الأجزاء في ملف واحد، ثم حذفها
    const blobs = [];
    for (let i = 0; i < n; i++) {
      const r = await cache.match(partUrl(variant, id, i));
      const b = r && await r.blob();
      if (!b || b.size !== partLen(rec.total, i)) { rec.got = rec.got.filter(x => x !== i); persistParts(); throw new Error('short'); }
      blobs.push(b);
    }
    const whole = new Blob(blobs, { type: 'audio/mpeg' });
    if (whole.size !== rec.total) throw new Error('short');
    await cache.put(cacheUrl(variant, id), new Response(whole, { headers: { 'Content-Type': 'audio/mpeg' } }));
    await dropParts(variant, id);
    return whole.size;
  }

  async function dropParts(variant, id) {
    const k = keyOf(variant, id);
    const rec = parts[k];
    delete parts[k];
    persistParts();
    if (!rec) return;
    try {
      const cache = await openCache();
      for (let i = 0; i < partCount(rec.total); i++) await cache.delete(partUrl(variant, id, i));
    } catch (e) {}
  }

  async function download(variant, id) {
    const k = keyOf(variant, id);
    if (!supported || !LECTURE_BY_ID[id] || jobs.has(k) || has(variant, id)) return;
    errors.delete(k);
    if (!navigator.onLine) { errors.set(k, 'dlNeedNet'); notify(); return; }
    const job = { loaded: 0, total: 0, storing: false, waiting: false, resumable: null, ctrl: new AbortController() };
    jobs.set(k, job);
    holdScreen();
    broken.delete(k);
    notify();
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (e) {}

    const canStream = typeof ReadableStream === 'function' && typeof Response === 'function'
      && 'body' in Response.prototype;
    let size = 0, failure = null;
    let chunked = null;
    try { chunked = await fetchParts(variant, id, job); } catch (e) { failure = e; }
    if (chunked) size = chunked;
    else if (chunked === null && !failure) {
      // الخادم لا يدعم طلب الأجزاء: التحميل الكامل كما كان
      await dropParts(variant, id);
      job.loaded = 0;
      job.resumable = false;
      try { size = await fetchInto(variant, id, job, canStream); }
      catch (e) {
        failure = e;
        // متصفح لا يقبل الكتابة أثناء التحميل: محاولة واحدة بالطريقة البسيطة
        const storeFailed = canStream && job.storing && !job.loaded && !job.ctrl.signal.aborted
          && navigator.onLine && e && e.name !== 'QuotaExceededError' && e.message !== 'space';
        if (storeFailed) {
          job.storing = false;
          try { size = await fetchInto(variant, id, job, false); failure = null; } catch (e2) { failure = e2; }
        }
      }
    }

    jobs.delete(k);
    freeScreen();
    if (!failure && size) {
      index[k] = size;
      persist();
      notify();
      prepare(variant, id);
      return;
    }
    // التحميل الناقص على أجزاء يبقى ليُستكمل لاحقًا
    if (!parts[k]) { try { await (await openCache()).delete(cacheUrl(variant, id)); } catch (e) {} }
    const key = errorKey(failure, job.ctrl.signal.aborted);
    if (key) {
      errors.set(k, key);
      try { errLog.add('offline dl: ' + (failure && (failure.name + ' ' + failure.message))); } catch (e) {}
    }
    notify();
  }

  function cancel(variant, id) {
    const job = jobs.get(keyOf(variant, id));
    if (job) { try { job.ctrl.abort(); } catch (e) {} }
  }

  async function remove(variant, id) {
    const k = keyOf(variant, id);
    cancel(variant, id);
    errors.delete(k);
    broken.delete(k);
    forget(k);
    notify();
    try { await (await openCache()).delete(cacheUrl(variant, id)); } catch (e) {}
    await dropParts(variant, id);
    notify();
  }

  async function removeAll() {
    Array.from(jobs.keys()).forEach(k => { const [v, id] = k.split(':'); cancel(v, id); });
    Object.keys(index).forEach(k => delete index[k]);
    Object.keys(parts).forEach(k => delete parts[k]);
    urls.clear(); errors.clear(); broken.clear();
    persist(); persistParts();
    notify();
    try { await caches.delete(AUDIO_CACHE); } catch (e) {}
  }

  // حالة لقاء واحد كما تُعرض:
  // { st: 'done', size } أو { st: 'loading', loaded, total } أو { st: 'error', error, size } أو { st: 'none', size }
  function state(variant, id) {
    const k = keyOf(variant, id);
    const job = jobs.get(k);
    if (job) return { st: 'loading', loaded: job.loaded, total: job.total, waiting: job.waiting, resumable: job.resumable };
    if (has(variant, id)) return { st: 'done', size: index[k] };
    if (parts[k] && parts[k].total) return { st: 'partial', loaded: partLoaded(parts[k]), total: parts[k].total, error: errors.get(k) || null };
    const size = sizes.s[k] || 0;
    if (errors.has(k)) return { st: 'error', error: errors.get(k), size };
    return { st: 'none', size };
  }

  function usage() {
    const keys = Object.keys(index);
    const half = Object.values(parts).filter(r => r && r.total);
    return {
      count: keys.length, partial: half.length,
      bytes: keys.reduce((s, k) => s + (index[k] || 0), 0) + half.reduce((s, r) => s + partLoaded(r), 0),
    };
  }

  // أحجام الملفات قبل التحميل: تُقرأ من فهرس الأرشيف مرة كل أسبوع، وغيابها لا يمنع التحميل
  const savedSizes = storage.getJSON(OFFLINE_SIZES_KEY);
  let sizes = savedSizes && savedSizes.s && typeof savedSizes.s === 'object' ? savedSizes : { at: 0, s: {} };
  let sizesTriedAt = 0;
  async function loadSizes() {
    if (!supported || !navigator.onLine) return;
    if (Object.keys(sizes.s).length && Date.now() - (sizes.at || 0) < SIZES_FRESH_MS) return;
    if (Date.now() - sizesTriedAt < SIZES_RETRY_MS) return;
    sizesTriedAt = Date.now();
    try {
      const items = {};
      LECTURES.forEach(l => (FAST_MP3_ENABLED ? ['normal', 'fast'] : ['normal']).forEach(v => {
        const m = /\/download\/([^/]+)\/(.+)$/.exec(mediaUrl(v, l.id));
        if (m) (items[m[1]] = items[m[1]] || []).push({ k: keyOf(v, l.id), name: decodeURIComponent(m[2]) });
      }));
      const out = {};
      for (const [item, wants] of Object.entries(items)) {
        const r = await fetch('https://archive.org/metadata/' + item + '/files', { credentials: 'omit' });
        if (!r.ok) continue;
        const j = await r.json();
        const files = (j && (j.result || j.files)) || [];
        const byName = {};
        files.forEach(f => { if (f && f.name) byName[f.name] = parseInt(f.size, 10) || 0; });
        wants.forEach(w => { if (byName[w.name]) out[w.k] = byName[w.name]; });
      }
      if (Object.keys(out).length) {
        sizes = { at: Date.now(), s: out };
        storage.setJSON(OFFLINE_SIZES_KEY, sizes);
        notify();
      }
    } catch (e) {}
  }

  // مطابقة القائمة المحفوظة مع الموجود فعلًا في المخزن
  async function init() {
    if (!supported) return;
    try {
      const cache = await openCache();
      const keys = await cache.keys();
      const present = new Set(keys.map(r => r.url));
      let changed = false;
      Object.keys(index).forEach(k => {
        const [v, id] = k.split(':');
        if (jobs.has(k)) return;
        // النسخ السريعة أُلغيت من الكورس، فلا داعي لبقائها على الجهاز
        if (v === 'fast' || !LECTURE_BY_ID[id] || !present.has(cacheUrl(v, id))) { delete index[k]; urls.delete(k); changed = true; }
      });
      for (const r of keys) {
        const m = /offline-audio\/(normal|fast)\/(\w+)\.mp3$/.exec(r.url);
        if (m && m[1] === 'fast') { try { await cache.delete(r); } catch (e) {} continue; }
        if (!m || !LECTURE_BY_ID[m[2]] || index[keyOf(m[1], m[2])]) continue;
        try {
          const res = await cache.match(r);
          const blob = res && await res.blob();
          if (blob && blob.size) { index[keyOf(m[1], m[2])] = blob.size; changed = true; }
        } catch (e) {}
      }
      // التحميلات الناقصة: حذف المتروك منها، ومطابقة أجزائها مع الموجود فعلًا
      for (const [k, rec] of Object.entries(parts)) {
        const [v, id] = k.split(':');
        if (jobs.has(k)) continue;
        if (!rec || !rec.total || !Array.isArray(rec.got) || v === 'fast' || !LECTURE_BY_ID[id] || Date.now() - (rec.at || 0) > PART_KEEP_MS || index[k]) {
          await dropParts(v, id); changed = true; continue;
        }
        const kept = rec.got.filter(i => present.has(partUrl(v, id, i)));
        if (kept.length !== rec.got.length) { rec.got = kept; persistParts(); changed = true; }
      }
      for (const r of keys) {
        const m = /offline-part\/(\w+)\/(\w+)\/\d+$/.exec(r.url);
        if (m && !parts[keyOf(m[1], m[2])]) { try { await cache.delete(r); } catch (e) {} }
      }
      if (changed) { persist(); notify(); }
    } catch (e) {}
  }
  init();

  function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  return { supported, has, url, prepare, invalidate, download, cancel, remove, removeAll, state, usage, loadSizes, subscribe };
})();

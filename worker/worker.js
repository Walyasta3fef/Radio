// =====================
// خادم البحث بالمعنى لموقع وليستعفف (Cloudflare Worker)
// الربط المطلوب في إعدادات الـ Worker:
//   INDEX       مخزن KV للفهرس
//   AI          Workers AI
//   ADMIN_PASS  كلمة مرور صفحة بناء الفهرس (Secret)
// الطلبات:
//   GET  /search?q=...      أقرب 5 دقائق لمعنى النص، ومن كل دقيقة أقرب جملتين
//   POST /admin/status      ما بُني من اللقاءات
//   POST /admin/lecture     بناء لقاء واحد
//   POST /admin/finish      جمع اللقاءات في فهرس واحد
// =====================
const MODEL = '@cf/baai/bge-m3';
const ORIGINS = [
  'https://walyasta3fef.github.io',
  'https://walyasta3fef.netlify.app',
  'https://walyasta3fef.vercel.app',
];
const TOP = 5;               // عدد النتائج
const PICK = 2;              // الجمل المختارة من كل دقيقة
const AI_BATCH = 20;         // نصوص في كل طلب للنموذج
const HOUR_LIMIT = 100;      // حماية خفية من البرامج الآلية: بحث في الساعة من الجهاز الواحد
const ADMIN_FAILS = 10;      // محاولات كلمة مرور خاطئة في الساعة
const FMT = 2;               // رقم طريقة بناء الفهرس: تغييره يجعل صفحة البناء تعيد بناء كل اللقاءات
const MIN_WORDS = 25;        // الدقيقة التي فيها أقل من هذا من كلام الكوتش لا تدخل الفهرس
const CTX_WORDS = 30;        // كلمات من الدقيقة السابقة واللاحقة تُضاف للمعنى
// سطر المعنى يدل على دقيقة بلا محتوى (انتظار، صمت، كلام تقني...)، فلا تدخل الفهرس إلا إن كان فيها كلام كثير
const FILLER_RE = /^(?:صمت|كلام تقني|تحية|استراحة|اختبار الصوت|غير واضح|انتظار (?:الحضور|الحاضرين|من |ردود|مشارك|المشارك|الباقين|انتهاء))|\((?:كلام تقني|كلام قليل)\)/;
const FILLER_MAX = 80;

const mem = { meta: null, vec: null, at: 0, texts: new Map(), hits: new Map() };

function cors(req) {
  const o = req.headers.get('Origin') || '';
  const h = { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' };
  if (ORIGINS.includes(o)) h['Access-Control-Allow-Origin'] = o;
  return h;
}
function json(req, body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, cors(req)) });
}

// عدّاد في ذاكرة الخادم لكل جهاز، يُصفَّر كل ساعة
function tooMany(key, limit) {
  const now = Date.now();
  let e = mem.hits.get(key);
  if (!e || now - e.t > 3600000) { e = { t: now, n: 0 }; mem.hits.set(key, e); }
  e.n++;
  if (mem.hits.size > 5000) for (const [k, v] of mem.hits) if (now - v.t > 3600000) mem.hits.delete(k);
  return e.n > limit;
}

// تقسيم نص الدقيقة إلى جمل: عند علامات الوقف، والجملة الطويلة تُقسم كل 16 كلمة تقريبًا،
// والقصيرة جدًا تُضم إلى ما قبلها. كل جملة جزء حرفي من النص الأصلي
function pieces(text) {
  const out = [];
  const re = /[^.؟?!…\n]+[.؟?!…]*/g;
  let m;
  while ((m = re.exec(text))) {
    const s = m[0].trim();
    if (!s) continue;
    const words = s.split(/\s+/);
    if (words.length <= 24) { out.push(s); continue; }
    const n = Math.ceil(words.length / 16);
    const size = Math.ceil(words.length / n);
    for (let i = 0; i < words.length; i += size) out.push(words.slice(i, i + size).join(' '));
  }
  const merged = [];
  for (const s of out) {
    if (merged.length && s.split(/\s+/).length < 4) merged[merged.length - 1] += ' ' + s;
    else merged.push(s);
  }
  // الضم يصنع نصًا ليس جزءًا حرفيًا إن اختلفت المسافات، فيُعاد البحث عنه في الأصل
  return merged.map(s => findIn(text, s)).filter(Boolean);
}
function findIn(text, s) {
  if (text.includes(s)) return s;
  const words = s.split(/\s+/);
  const a = text.indexOf(words[0]);
  if (a < 0) return null;
  const last = words[words.length - 1];
  const b = text.indexOf(last, a + words[0].length - 1);
  return b < 0 ? null : text.slice(a, b + last.length);
}

// جملة يقرأ فيها الكوتش رسالة مشارك («يوسف بيقول ...») أو يتكلم فيها مشارك («يا كوتش ...»):
// لا تدخل في المعنى ولا تُعرض، ويبقى رد الكوتش بعدها
const SPEAKER_NOT = new Set(('ربنا الله النبي الرسول الشيطان نفسك عقلك المخ مخك دماغك الواحد الكورس الحديث القرآن الآية الاية العلم العلماء علماء الطب الدين الشرع الناس ناس ' +
  'انت أنت انتي إنت انتو أنتم احنا إحنا مين اللي الي هنا تعالى وتعالى سبحانه مش كان كانت كانوا حد لما ما لو كده كدا الكفار وهو ده دي دا اللى إللي حاجه حاجة مؤشرات ' +
  'الآيه الايه الحديث اللي وانت وأنت فانت فأنت بقى يعني وبعدين ليه شايفها بعضها مؤخرا متعافي').split(' '));
const READ_RE = /(?:^|[\s،,.؟?!])(\S+)\s+(?:هنا\s+|كمان\s+)?(?:بيقول|بتقول|بيسأل|بتسأل|بيسال|بتسال|كاتب|كاتبة|كاتبه|بيكتب|بتكتب)(?=$|[\s:،,.؟?!])(?!\s*(?:لك|لي|ليك|له|لها|لهم|لكم|ليا|لنفسه|لنفسك)(?:$|[\s،,.؟?!]))/g;
const VOICE_RE = /يا\s+(?:كوتش|دكتور|شيخ|استاذ|أستاذ|أستاذنا|استاذنا)(?:\s|$|[،,.؟?!])/;
function isParticipant(p) {
  if (VOICE_RE.test(p)) return true;
  READ_RE.lastIndex = 0;
  let m;
  while ((m = READ_RE.exec(p))) if (!SPEAKER_NOT.has(m[1]) && !/^\d/.test(m[1])) return true;
  return false;
}
const coachPieces = (text) => pieces(text).filter(p => !isParticipant(p));
const wordCount = (s) => (s.match(/\S+/g) || []).length;
const headWords = (s, n) => (s.match(/\S+/g) || []).slice(0, n).join(' ');
const tailWords = (s, n) => (s.match(/\S+/g) || []).slice(-n).join(' ');

// متجهات النموذج لعدة نصوص، مع دعم شكلي الرد المعروفين
async function embed(env, texts) {
  const out = [];
  for (let i = 0; i < texts.length; i += AI_BATCH) {
    const part = texts.slice(i, i + AI_BATCH);
    const r = await env.AI.run(MODEL, { text: part });
    let vecs = null;
    if (r && Array.isArray(r.data)) vecs = r.data;
    else if (r && Array.isArray(r.response) && r.response.length && r.response[0].embedding) vecs = r.response.map(x => x.embedding);
    if (!vecs || vecs.length !== part.length) throw new Error('unexpected model reply: ' + JSON.stringify(r).slice(0, 200));
    vecs.forEach(v => out.push(normalize(v)));
  }
  return out;
}
function normalize(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  s = Math.sqrt(s) || 1;
  const f = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) f[i] = v[i] / s;
  return f;
}
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

// المتجه بدقة 8 بت ومعه معامل التكبير، لتصغير الفهرس أربع مرات
function quantize(f) {
  let mx = 0;
  for (let i = 0; i < f.length; i++) mx = Math.max(mx, Math.abs(f[i]));
  const sc = mx / 127 || 1;
  const q = new Int8Array(f.length);
  for (let i = 0; i < f.length; i++) q[i] = Math.round(f[i] / sc);
  return { q, sc };
}
const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192)); return btoa(s); };
const fromB64 = (b) => { const s = atob(b); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };

// الفهرس في ذاكرة الخادم، ويُعاد تحميله إن تغيّر رقم نسخته (يُفحص كل 5 دقائق)
async function loadIndex(env) {
  const now = Date.now();
  if (mem.meta && now - mem.at < 300000) return mem.meta;
  const meta = await env.INDEX.get('meta', { type: 'json' });
  if (!meta) return null;
  if (!mem.meta || mem.meta.ver !== meta.ver) {
    const buf = await env.INDEX.get('vec', { type: 'arrayBuffer' });
    if (!buf) return null;
    mem.vec = new Int8Array(buf);
    mem.texts.clear();
    mem.meta = meta;
  }
  mem.at = now;
  return mem.meta;
}
async function lectureTexts(env, lec) {
  if (mem.texts.has(lec)) return mem.texts.get(lec);
  const t = (await env.INDEX.get('t:' + lec, { type: 'json' })) || {};
  mem.texts.set(lec, t);
  return t;
}

async function handleSearch(req, env) {
  const url = new URL(req.url);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
  if (q.replace(/\s/g, '').length < 2) return json(req, { error: 'short' }, 400);
  const ip = req.headers.get('CF-Connecting-IP') || 'x';
  if (tooMany('s:' + ip, HOUR_LIMIT)) return json(req, { error: 'busy' }, 429);

  const meta = await loadIndex(env);
  if (!meta) return json(req, { error: 'no-index' }, 503);
  const [qv] = await embed(env, [q]);
  const dim = meta.dim, n = meta.ids.length, vec = mem.vec, sc = meta.sc;

  // أعلى 5 دقائق
  const best = [];
  for (let r = 0; r < n; r++) {
    let s = 0;
    const off = r * dim;
    for (let i = 0; i < dim; i++) s += qv[i] * vec[off + i];
    s *= sc[r];
    if (best.length < TOP || s > best[best.length - 1].s) {
      best.push({ r, s });
      best.sort((a, b) => b.s - a.s);
      if (best.length > TOP) best.pop();
    }
  }

  // من كل دقيقة: أقرب جملتين لمعنى النص، بترتيبهما في الكلام
  const rows = [];
  const all = [];
  for (const b of best) {
    const [lec, min] = meta.ids[b.r];
    const text = (await lectureTexts(env, lec))[min] || '';
    let ps = coachPieces(text);
    if (!ps.length) ps = pieces(text);
    rows.push({ l: lec, m: min, s: Math.round(b.s * 1000) / 1000, t: text, ps, from: all.length });
    ps.forEach(p => all.push(p));
  }
  const pv = all.length ? await embed(env, all) : [];
  const results = rows.map(row => {
    const scored = row.ps.map((p, i) => ({ i, s: dot(qv, pv[row.from + i]) }));
    const pick = scored.sort((a, b) => b.s - a.s).slice(0, PICK).map(x => x.i).sort((a, b) => a - b);
    return { l: row.l, m: row.m, s: row.s, q: pick.map(i => row.ps[i]), t: row.t };
  });
  return json(req, { r: results });
}

async function readBody(req) { try { return await req.json(); } catch (e) { return {}; } }
function passOk(env, given) {
  const a = String(env.ADMIN_PASS || ''), b = String(given || '');
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function handleAdmin(req, env, path) {
  const ip = req.headers.get('CF-Connecting-IP') || 'x';
  const fails = mem.hits.get('a:' + ip);
  if (fails && fails.n >= ADMIN_FAILS && Date.now() - fails.t < 3600000) return json(req, { error: 'busy' }, 429);
  const body = await readBody(req);
  if (!passOk(env, body.pass)) {
    tooMany('a:' + ip, ADMIN_FAILS);
    return json(req, { error: 'pass' }, 401);
  }

  if (path === '/admin/status') {
    const done = {};
    let cursor;
    do {
      const l = await env.INDEX.list({ prefix: 'h:', cursor });
      l.keys.forEach(k => { done[k.name.slice(2)] = (k.metadata && k.metadata.h) || ''; });
      cursor = l.list_complete ? null : l.cursor;
    } while (cursor);
    const meta = await env.INDEX.get('meta', { type: 'json' });
    return json(req, { done, ver: meta ? meta.ver : null, lecs: meta ? meta.lecs : [], fmt: FMT });
  }

  if (path === '/admin/lecture') {
    const lec = String(body.lec || '');
    const mins = Array.isArray(body.mins) ? body.mins : [];
    if (!/^[A-Za-z0-9]{2,8}$/.test(lec) || !mins.length) return json(req, { error: 'bad' }, 400);
    // كلام الكوتش وحده في كل دقيقة، وتُترك الدقائق الفارغة أو التي كلها انتظار وكلام تقني
    const all = mins.filter(x => x && String(x.t || '').trim()).map(x => {
      const coach = coachPieces(String(x.t)).join(' ');
      return { n: x.n, t: String(x.t), p: String(x.p || ''), coach, w: wordCount(coach) };
    });
    const items = all.filter(x => x.w >= MIN_WORDS && !(FILLER_RE.test(x.p) && x.w < FILLER_MAX));
    // ما يُحوَّل إلى متجه: سطر المعنى بالفصحى، ثم كلام الكوتش في الدقيقة، ثم طرف مما قبلها وما بعدها
    const byN = new Map(all.map(x => [x.n, x]));
    const vecs = await embed(env, items.map(x => {
      const prev = byN.get(x.n - 1), next = byN.get(x.n + 1);
      return [x.p, x.coach, prev ? tailWords(prev.coach, CTX_WORDS) : '', next ? headWords(next.coach, CTX_WORDS) : ''].filter(Boolean).join('\n');
    }));
    const dim = vecs.length ? vecs[0].length : 0;
    const packed = new Int8Array(vecs.length * dim);
    const sc = [];
    vecs.forEach((v, i) => { const { q, sc: s } = quantize(v); packed.set(q, i * dim); sc.push(s); });
    const texts = {};
    items.forEach(x => { texts[x.n] = x.t; });
    await env.INDEX.put('v:' + lec, JSON.stringify({ dim, mins: items.map(x => x.n), sc, b64: toB64(new Uint8Array(packed.buffer)) }));
    await env.INDEX.put('t:' + lec, JSON.stringify(texts));
    await env.INDEX.put('h:' + lec, '1', { metadata: { h: String(body.h || '') } });
    return json(req, { ok: true, n: items.length, skipped: all.length - items.length });
  }

  if (path === '/admin/finish') {
    const lecs = (Array.isArray(body.lecs) ? body.lecs : []).filter(x => /^[A-Za-z0-9]{2,8}$/.test(x));
    const parts = [];
    for (const lec of lecs) {
      const v = await env.INDEX.get('v:' + lec, { type: 'json' });
      if (!v) return json(req, { error: 'missing', lec }, 409);
      parts.push([lec, v]);
    }
    const dim = Math.max(0, ...parts.map(([, v]) => v.dim || 0));
    const ids = [], sc = [];
    let total = 0;
    parts.forEach(([, v]) => { total += v.mins.length; });
    const out = new Int8Array(total * dim);
    let at = 0;
    parts.forEach(([lec, v]) => {
      if (!v.mins.length) return;
      out.set(new Int8Array(fromB64(v.b64).buffer), at * dim);
      v.mins.forEach((m, i) => { ids.push([lec, m]); sc.push(v.sc[i]); });
      at += v.mins.length;
    });
    const ver = Date.now();
    await env.INDEX.put('vec', out.buffer);
    await env.INDEX.put('meta', JSON.stringify({ ver, dim, ids, sc, lecs }));
    mem.meta = null;
    return json(req, { ok: true, n: total, ver });
  }
  return json(req, { error: 'not-found' }, 404);
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    const path = new URL(req.url).pathname;
    try {
      if (req.method === 'GET' && path === '/search') return await handleSearch(req, env);
      if (req.method === 'POST' && path.startsWith('/admin/')) return await handleAdmin(req, env, path);
      return json(req, { error: 'not-found' }, 404);
    } catch (e) {
      return json(req, { error: 'server', detail: String(e && e.message || e).slice(0, 300) }, 500);
    }
  },
};

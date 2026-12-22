// =====================
// خادم البحث بالمعنى لموقع وليستعفف (Cloudflare Worker)
// الربط المطلوب في إعدادات الـ Worker:
//   INDEX       مخزن KV للفهرس
//   AI          Workers AI
//   ADMIN_PASS  كلمة مرور صفحة بناء الفهرس (Secret)
// الطلبات:
//   GET  /search?q=...      أقرب 5 دقائق لمعنى النص، ومن كل دقيقة أقرب جملتين
//   GET  /search?q=...&x=1  تجربة الاختيار من فهرس مواضيع الكورس (تطلبها صفحة الاختبار وحدها)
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
// المقطع: الموضوع كله لا دقيقة واحدة. نتائج اللقاء الواحد المتقاربة تصير مقطعًا واحدًا،
// ثم يمتد المقطع ما دام كلام الكوتش متصلًا (كل دقيقة قريبة في معناها من التي قبلها)
const CLIP_MIN = 2;          // أقصر مقطع بالدقائق
const CLIP_MAX = 30;         // أطول مقطع بالدقائق
const CLIP_JOIN = 8;         // نتيجتان من لقاء واحد بينهما هذا العدد من الدقائق أو أقل تصيران مقطعًا واحدًا
const CLIP_BACK = 1;         // يبدأ المقطع من أقوى نتيجة فيه، أو قبلها بدقيقة واحدة فقط إن كان الكلام متصلًا
const CLIP_BREAK_Q = 0.35;   // في كل لقاء: أضعف 35% من الصلات بين الدقائق المتتالية تُعدّ تغيّرًا محتملًا في الموضوع
const RERANK_DAY_MAX = 300;  // الترتيب الذكي يستهلك أغلب الرصيد المجاني: يتوقف بعد هذا العدد في اليوم (بتوقيت UTC)،
                             // فيبقى الرصيد لموديل المعنى ويستمر البحث بالمعنى بالترتيب العادي
const LOG_DAYS = 90;         // سجل أسئلة البحث: يُمسح ما مضى عليه أكثر من 90 يومًا
const LOG_LIST_MAX = 500;    // أقصى عدد يُعرض في صفحة المديرين
const FB_PROJECT = 'walyast3fef';
const FB_DB = 'https://walyast3fef-default-rtdb.europe-west1.firebasedatabase.app';
const FMT = 5;               // رقم طريقة بناء الفهرس: تغييره يجعل صفحة البناء تعيد بناء كل اللقاءات
const MIN_WORDS = 25;        // الدقيقة التي فيها أقل من هذا من كلام الكوتش لا تدخل الفهرس
const CTX_WORDS = 30;        // كلمات من الدقيقة السابقة واللاحقة تُضاف للمعنى
// سطر المعنى يدل على دقيقة بلا محتوى (انتظار، صمت، كلام تقني...)، فلا تدخل الفهرس إلا إن كان فيها كلام كثير
const FILLER_RE = /^(?:صمت|كلام تقني|تحية|استراحة|اختبار الصوت|غير واضح|انتظار (?:الحضور|الحاضرين|من |ردود|مشارك|المشارك|الباقين|انتهاء))|\((?:كلام تقني|كلام قليل)\)/;
const FILLER_MAX = 80;
const POOL = 20;              // المرشحون من البحث بالمتجهات قبل إعادة الترتيب
const RERANK_MODEL = '@cf/google/gemma-4-26b-a4b-it';
const RERANK_WORDS = 60;     // حد أقصى لكلمات الجملتين المعروضتين على نموذج الترتيب
const RERANK_SEED = 7;       // رقم ثابت يجعل إجابة النموذج تتكرر أكثر للسؤال نفسه     // كلمات من كلام الكوتش لكل مرشح يقرؤها نموذج الترتيب
const PART_WEIGHT = 0.93;    // دقيقة أغلبها مشاركات: تنزل قليلًا في الترتيب
const ADMIN_WEIGHT = 0.8;    // دقيقة سطر معناها كلام إداري فقط (ختام، أذان، كلام تقني): تنزل كثيرًا ولا تُحذف

const mem = { meta: null, vec: null, at: 0, texts: new Map(), hits: new Map() };

function cors(req) {
  const o = req.headers.get('Origin') || '';
  const h = { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Vary': 'Origin' };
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
function pieces(text) { return pieceList(text).map(x => x.s); }
// الجمل مع رقم الجملة الأصلية التي جاءت منها (الجملة الطويلة بلا علامات وقف تُقسم أجزاء لها رقم واحد)
function pieceList(text) {
  const out = [];
  const re = /[^.؟?!…\n]+[.؟?!…]*/g;
  let m, g = 0;
  while ((m = re.exec(text))) {
    const s = m[0].trim();
    if (!s) continue;
    g++;
    const words = s.split(/\s+/);
    if (words.length <= 24) { out.push({ s, g }); continue; }
    const n = Math.ceil(words.length / 16);
    const size = Math.ceil(words.length / n);
    for (let i = 0; i < words.length; i += size) out.push({ s: words.slice(i, i + size).join(' '), g });
  }
  const merged = [];
  for (const x of out) {
    if (merged.length && x.s.split(/\s+/).length < 4) merged[merged.length - 1].s += ' ' + x.s;
    else merged.push({ s: x.s, g: x.g });
  }
  // الضم يصنع نصًا ليس جزءًا حرفيًا إن اختلفت المسافات، فيُعاد البحث عنه في الأصل
  return merged.map(x => ({ s: findIn(text, x.s), g: x.g })).filter(x => x.s);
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
// جمل لا معنى لها في البحث: استراحة، نهاية اللقاء، ترحيب، طلب الكتابة في الشات، الصوت والمايك
const NOISE_RE = /ناخد بريك|ناخد استراحه|ناخد استراحة|نرجع نكمل|للأذان|للاذان|بعد الأذان|بعد الاذان|كانت نهاية|كانت نهايه|نكتفي|كفارة المجلس|كفاره المجلس|السلام عليكم|ازيكم|إزيكم|أهلا وسهلا|اهلا وسهلا|اهلا بيكم|أهلا بيكم|العدد بيزيد|العدد ما شاء الله|نورتونا|منورين|منورة|اكتبوا واحد|يكتب واحد|اكتب واحد|اللي خلص يكتب|ارفع ايدك|ارفع إيدك|يرفع ايده|يرفع إيده|المايك|الميكروفون|المايكروفون|سامعني|سامعيني|سامعينني|الصوت واضح|الصوت مش واضح|افتح المايك|\[غير واضح\]/;
// كلمة يبدأ بها رد الكوتش بعد قراءة رسالة مشارك
const REPLY_RE = /(?:^|[\s،,])(?:تمام|جميل|بالظبط|بالضبط|أوكي|اوكي|طيب|ماشي|حلو|الله ينور|عاش|ممتاز|بص|شوف|ما هو|لا|لأ)(?=$|[\s،,.؟?!])/;
// رسالة المشارك المقروءة تمتد إلى آخر الجملة التي بدأت فيها (التفريغ قليل علامات الوقف)، إلا إن ظهر فيها رد الكوتش
function coachPieces(text) {
  const out = [];
  let readG = -1;
  for (const { s: p, g } of pieceList(text)) {
    let q = p;
    if (isParticipant(q)) {
      readG = g;
      continue;
    }
    if (g === readG) {
      const m = REPLY_RE.exec(q);
      if (!m) continue;
      q = q.slice(m.index + (/^[\s،,]/.test(m[0]) ? 1 : 0)).replace(/^[\s،,]+/, '');
      readG = -1;
    } else readG = -1;
    if (NOISE_RE.test(q)) continue;
    if (wordCount(q) >= 3) out.push(q);
  }
  return out;
}
// دقيقة إدارية: سطر معناها لا يبقى فيه بعد حذف العبارات الإدارية إلا كلمتان على الأكثر،
// فالدقيقة التي فيها فكرة مع كلام إداري تبقى في ترتيبها
const ADMIN_PH_RE = new RegExp([
  'دعاء كفارة المجلس', 'كفارة المجلس', 'والسلام', 'السلام', 'تحية الختام', 'ختام (?:اللقاء|الفقرة|النقاش)?', 'الختام', 'الاكتفاء بهذا القدر',
  'شكر (?:الحضور|المشاركين|المشارك|المتطوع|الكوتش للمشاركين)', 'الشكر', 'الثناء على (?:التفاعل|الحضور|المشاركة)',
  'تحية (?:الحضور|المشاركين|للمشارك|المشترك\\S*)', 'تحية', 'الترحيب(?: بالحضور| بالحاضرين)?', 'ترحيب بحاضر', 'ترحيب',
  'استراحة(?: للأذان| قصيرة)?', 'التوقف لترديد الأذان', 'ترديد الأذان',
  'انتظار (?:الأذان|الحضور|الحاضرين|ردود الحضور|مشاركات الحاضرين|كتابة الحاضرين|المشاركين|الباقين)', 'الأذان',
  'كلام تقني(?: عن \\S+(?: \\S+)?)?', 'ضبط الصوت', '(?:مشكلة|مشكلات|صعوبات تقنية) في الصوت', 'الصوت', 'الميكروفون', 'المايك',
  '(?:الدعوة|دعوة) (?:لتفعيل|إلى تفعيل) المجموعة', 'تفعيل المجموعة', 'موعد اللقاء القادم', 'رفع التسجيل(?: في اليوم التالي)?',
  'سؤال الحضور عن (?:أكثر )?ما استفادوه(?: اليوم)?', 'افتتاح (?:لقاء|اللقاء)(?: \\S+){0,3}',
].join('|'), 'g');
const ADMIN_STOP = new Set('و ثم مع في عن على من إلى أن بعد قبل كالعادة كالمعتاد المعتادة اليوم هذا هذه بسبب لأن الحضور للحضور الحاضرين المشاركين بحاضر'.split(' '));
function isAdminTopic(p) {
  p = String(p || '');
  ADMIN_PH_RE.lastIndex = 0;
  if (!ADMIN_PH_RE.test(p)) return false;
  ADMIN_PH_RE.lastIndex = 0;
  const rest = p.replace(ADMIN_PH_RE, ' ').split(/[\s،,:؛.؟?()«»]+/)
    .filter(x => x && !ADMIN_STOP.has(x) && !/^[وف]?(?:ال)?(?:لقاء|اللقاء)$/.test(x));
  return rest.length <= 2;
}
// «تمام يا مصطفى» وأمثالها في أول الجملة المعروضة أو آخرها: تُحذف من المقطع فقط، ويبقى الباقي جزءًا حرفيًا من كلام الدقيقة
const VOC = '(?:تمام|ماشي|أوكي|اوكي|بالظبط|بالضبط|جميل|طيب|حلو|عاش|ايوه|أيوه)\\s+يا\\s+[^\\s،,.؟?!]+';
const VOC_END_RE = new RegExp('[\\s،,]*' + VOC + '[\\s،,.؟?!]*$');
const VOC_START_RE = new RegExp('^' + VOC + '[\\s،,.]*');
const VOC_MID_RE = new RegExp('[\\s،,]+' + VOC + '[\\s،,.]*');
function cleanQuote(x) {
  let s = String(x || '').trim();
  for (let k = 0; k < 2; k++) s = s.replace(VOC_END_RE, '').replace(VOC_START_RE, '').trim();
  // في وسط الجملة: يبقى الجزء الأطول إن كان أربع كلمات فأكثر
  const parts = s.split(VOC_MID_RE).map(x => x.trim()).filter(Boolean);
  if (parts.length > 1) {
    const long = parts.slice().sort((a, b) => wordCount(b) - wordCount(a))[0];
    if (wordCount(long) >= 4) s = long;
  }
  return s;
}
const PART_TOPIC_RE = /^(?:مشاركة|مشاركات|مشارك|إجابة المشارك|إجابات|سؤال المشارك|قراءة|حصيلة المشاركين|حصيلة الحضور|ما استفاده الحاضرون|ما استفاده المشاركون|المشاركون يذكرون)/;
const wordCount = (s) => (s.match(/\S+/g) || []).length;
const headWords = (s, n) => (s.match(/\S+/g) || []).slice(0, n).join(' ');
const tailWords = (s, n) => (s.match(/\S+/g) || []).slice(-n).join(' ');

// متجهات النموذج لعدة نصوص، مع دعم شكلي الرد المعروفين
async function embed(env, texts) {
  const parts = [];
  for (let i = 0; i < texts.length; i += AI_BATCH) parts.push(texts.slice(i, i + AI_BATCH));
  const done = await Promise.all(parts.map(async (part) => {
    const r = await env.AI.run(MODEL, { text: part });
    let vecs = null;
    if (r && Array.isArray(r.data)) vecs = r.data;
    else if (r && Array.isArray(r.response) && r.response.length && r.response[0].embedding) vecs = r.response.map(x => x.embedding);
    if (!vecs || vecs.length !== part.length) throw new Error('unexpected model reply: ' + JSON.stringify(r).slice(0, 200));
    return vecs.map(normalize);
  }));
  return done.flat();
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
    mem.rowOf = new Map(meta.ids.map(([l, m], r) => [l + ':' + m, r]));
    mem.links = new Map();
  }
  mem.at = now;
  return mem.meta;
}
async function lectureTexts(env, lec) {
  if (mem.texts.has(lec)) return mem.texts.get(lec);
  const raw = (await env.INDEX.get('t:' + lec, { type: 'json' })) || {};
  const t = raw.t ? raw : { t: raw, p: {} };     // الصيغة القديمة: نصوص فقط
  mem.texts.set(lec, t);
  return t;
}

async function handleSearch(req, env, ctx) {
  const url = new URL(req.url);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
  if (q.replace(/\s/g, '').length < 2) return json(req, { error: 'short' }, 400);
  const ip = req.headers.get('CF-Connecting-IP') || 'x';
  if (tooMany('s:' + ip, HOUR_LIMIT)) return json(req, { error: 'busy' }, 429);

  const meta = await loadIndex(env);
  if (!meta) return json(req, { error: 'no-index' }, 503);
  if (url.searchParams.get('x') === '1') return handleTrial(req, env, q);
  const [qv] = await embed(env, [q]);
  const dim = meta.dim, n = meta.ids.length, vec = mem.vec, sc = meta.sc;

  // أقرب POOL دقيقة بالمتجهات
  const best = [];
  for (let r = 0; r < n; r++) {
    let s = 0;
    const off = r * dim;
    for (let i = 0; i < dim; i++) s += qv[i] * vec[off + i];
    s *= sc[r];
    if (best.length < POOL || s > best[best.length - 1].s) {
      best.push({ r, s });
      best.sort((a, b) => b.s - a.s);
      if (best.length > POOL) best.pop();
    }
  }
  const cands = [];
  for (const b of best) {
    const [lec, min] = meta.ids[b.r];
    const lt = await lectureTexts(env, lec);
    const text = lt.t[min] || '';
    let ps = coachPieces(text).map(cleanQuote).filter(x => wordCount(x) >= 3);
    if (!ps.length) ps = pieces(text).map(cleanQuote).filter(Boolean);
    cands.push({ l: lec, m: min, s: b.s, t: text, p: lt.p[min] || '', ps });
  }

  // من كل مرشح: أقرب جملتين لمعنى النص، بترتيبهما في الكلام. يقرؤهما نموذج الترتيب ويظهران في النتيجة
  const all = [];
  cands.forEach(c => { c.from = all.length; c.ps.forEach(p => all.push(p)); });
  const pv = all.length ? await embed(env, all) : [];
  cands.forEach(c => {
    const scored = c.ps.map((p, i) => ({ i, s: dot(qv, pv[c.from + i]) }));
    const pick = scored.sort((a, b) => b.s - a.s).slice(0, PICK).map(x => x.i).sort((a, b) => a - b);
    c.q = pick.map(i => c.ps[i]);
  });

  // إعادة الترتيب بنموذج لغوي يقرأ السؤال والمرشحين؛ وإن تعذّر (أو نفدت الحصة المجانية) يبقى ترتيب المتجهات
  let order = null, why = 'few';
  if (await rerankCapped(env)) why = 'cap';
  else {
    try { const rk = await rerank(env, q, cands); order = rk.order; why = rk.why; }
    catch (e) { order = null; why = 'error: ' + String((e && e.message) || e).slice(0, 160); }
    if (order) mem.rrDay.n++;
  }
  const ranked = (order || cands.map((_, i) => i)).map(i => cands[i]);

  // تجميع: نتائج اللقاء الواحد المتقاربة (أو داخل بعضها) مقطع واحد، ترتيبه ترتيب أفضل نتيجة فيه
  const groups = [];
  for (const c of ranked) {
    const g = groups.find(g => g.l === c.l && c.m >= g.s - CLIP_JOIN && c.m <= g.e + CLIP_JOIN
      && Math.max(g.e, c.m) - Math.min(g.s, c.m) + 1 <= CLIP_MAX);
    if (g) { g.s = Math.min(g.s, c.m); g.e = Math.max(g.e, c.m); }
    else groups.push({ l: c.l, s: c.m, e: c.m, best: c });
  }
  // مقطعان من لقاء واحد صارا متقاربين بعد التجميع: يُدمجان
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      const a = groups[i], b = groups[j];
      if (a.l === b.l && b.s <= a.e + CLIP_JOIN && b.e >= a.s - CLIP_JOIN && Math.max(a.e, b.e) - Math.min(a.s, b.s) + 1 <= CLIP_MAX) {
        a.s = Math.min(a.s, b.s); a.e = Math.max(a.e, b.e); groups.splice(j, 1); j = i;
      }
    }
  }
  // امتداد كل مقطع بالكلام المتصل، ثم دمج مقطعين من لقاء واحد صارا متلاصقين بعد الامتداد
  // بداية المقطع: أقوى نتيجة في المجموعة (أعلاها ترتيبًا)، فلا تسحب النتائج الأضعف قبلها البداية إلى الوراء.
  // النتائج الأضعف بعدها تبقى داخل المقطع، والتي قبلها تخرج منه
  const clips = [];
  for (const g of groups) {
    const [s0, e0] = extendClip(g.l, g.best.m, Math.max(g.e, g.best.m));
    const near = clips.find(x => x.l === g.l && s0 <= x.e + 1 && e0 >= x.s - 1);
    if (near) {
      // مقطع أضعف ملاصق لمقطع أقوى من اللقاء نفسه: يُضم ما بعد بدايته فقط، وما قبلها يُترك
      if (e0 > near.e && e0 - near.s + 1 <= CLIP_MAX) near.e = e0;
      continue;
    }
    clips.push({ l: g.l, s: s0, e: e0, best: g.best });
    if (clips.length >= TOP) break;
  }
  // مقاطع اللقاء الواحد تأتي متتالية بترتيب دقائقها، في موضع أفضلها، فلا يقفز «استمع للكل» بين اللقاءات ثم يعود
  const ordered = [];
  clips.forEach(x => { if (!ordered.includes(x)) clips.filter(y => y.l === x.l).sort((a, b) => a.s - b.s).forEach(y => ordered.push(y)); });
  const results = ordered.map(x => {
    const c = x.best;
    return { l: x.l, m: x.s, e: x.e, b: c.m, s: Math.round(c.s * 1000) / 1000, q: c.q, t: c.t };
  });
  const lg = env.LOG ? randomId() : null;
  if (lg) waitLater(ctx, logSearch(env, lg, q, results, !!order));
  return json(req, { r: results, rr: !!order, rrw: why, lg });
}

// ===== تجربة الفهرس (x=1) =====
// النموذج يقرأ سؤال الزائر كما كتبه وفهرس مواضيع الكورس كله، ويختار أرقام المواضيع المناسبة.
// لا تحويل للسؤال ولا بحث بالمتجهات، ولا تدخل التجربة سجل أسئلة الزوار
const TOC_TOP = 5;           // أقصى عدد من المواضيع لكل سؤال
const TOC_DAY_MAX = 50;      // حد يومي تقريبي للتجربة (في ذاكرة الخادم)، كي لا تستهلك رصيد بحث الزوار المجاني
const TOC_PIECES = 24;       // أقصى عدد من جمل كل موضوع تُقارن بسطره لاختيار الجملتين المعروضتين
const TOC_SYS = 'أنت تساعد في البحث داخل لقاءات مدرب يساعد الشباب على التعافي من إدمان الإباحية. أمامك فهرس مرقم لما يناقشه المدرب في لقاءاته، وفي كل سطر الفكرة أو العذر الذي يرد عليه. '
  + 'سيكتب الزائر بالعامية سؤالًا أو فكرة تدور في ذهنه، وقد تكون ناقصة أو كأنه يكلم نفسه. افهم ما يقصده، ثم اختر من الفهرس المواضيع التي يناقش فيها المدرب هذه الفكرة نفسها أو يرد عليها، ولو اختلفت الكلمات. '
  + 'ابدأ بالأنسب. لا تختر موضوعًا لمجرد تشابه الكلمات، ولا موضوعًا عامًا لا يجيب الزائر، ولا موضوعين يكرران الفكرة نفسها إن وُجد غيرهما مناسبًا. '
  + `لا تكمل العدد: قد يكفي موضوع واحد أو اثنان، و${TOC_TOP} على الأكثر. وإن لم يناسب أي موضوع فأجب بالرقم 0. `
  + 'أجب بأرقام فقط مفصولة بفواصل، دون أي كلام آخر.\n\nالفهرس:\n';

// يعيد { ids, why, use }: ids مواضع المواضيع المختارة في TOC (فارغة إن لم يناسب شيء)، وuse عدد وحدات النص المقروءة والمكتوبة
async function pickTopics(env, q) {
  const r = await env.AI.run(RERANK_MODEL, {
    messages: [
      { role: 'system', content: TOC_SYS + TOC.map((x, i) => `${i + 1}. ${x[3]}`).join('\n') },
      { role: 'user', content: `كلام الزائر: «${q}»\n\nالأرقام:` },
    ],
    max_completion_tokens: 100, temperature: 0, seed: RERANK_SEED,
    chat_template_kwargs: { enable_thinking: false },
  });
  let txt = '', fin = '';
  if (r && typeof r.response === 'string') txt = r.response;
  else if (r && r.choices && r.choices[0]) {
    const c = r.choices[0];
    txt = (c.message && c.message.content) || c.text || '';
    fin = c.finish_reason || '';
  }
  txt = String(txt).replace(/<think>[\s\S]*?(<\/think>|$)/g, '')
    .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x660));
  const u = (r && r.usage) || {};
  const use = { in: u.prompt_tokens || 0, out: u.completion_tokens || 0 };
  const nums = (txt.match(/\d+/g) || []).map(Number);
  const ids = [];
  nums.forEach(n => { if (n >= 1 && n <= TOC.length && !ids.includes(n - 1) && ids.length < TOC_TOP) ids.push(n - 1); });
  if (ids.length) return { ids, why: 'ok', use };
  if (nums.length && nums.every(n => n === 0)) return { ids, why: 'none', use };
  throw new Error('no numbers' + (fin ? ' (' + fin + ')' : '') + ': ' + txt.slice(0, 80));
}

// المواضيع المختارة مقاطعَ بدقائقها، والمتلاصق منها في اللقاء نفسه مقطع واحد بسطرين
function topicClips(ids) {
  const out = [];
  for (const i of ids) {
    const [l, s, e, p] = TOC[i];
    const c = out.find(x => x.l === l && s <= x.e + 1 && e >= x.s - 1 && Math.max(x.e, e) - Math.min(x.s, s) + 1 <= CLIP_MAX);
    if (c) { c.s = Math.min(c.s, s); c.e = Math.max(c.e, e); c.p.push(p); }
    else out.push({ l, s, e, p: [p] });
  }
  return out;
}

async function handleTrial(req, env, q) {
  const day = new Date().toISOString().slice(0, 10);
  if (!mem.toc || mem.toc.day !== day) mem.toc = { day, n: 0 };
  if (mem.toc.n >= TOC_DAY_MAX) return json(req, { r: [], ok: false, why: 'cap' });
  mem.toc.n++;
  let pick;
  // تعذّر النموذج يظهر في صفحة الاختبار صريحًا، ولا تحل محله نتائج البحث الحالي
  try { pick = await pickTopics(env, q); }
  catch (e) { return json(req, { r: [], ok: false, why: 'error: ' + String((e && e.message) || e).slice(0, 160) }); }

  const clips = topicClips(pick.ids);
  for (const c of clips) {
    const lt = await lectureTexts(env, c.l);
    let ps = [];
    for (let m = c.s; m <= c.e; m++) coachPieces(lt.t[m] || '').map(cleanQuote).forEach(p => { if (wordCount(p) >= 5) ps.push({ m, p }); });
    // موضوع كلام الكوتش فيه مختلط برسالة مشارك في الجملة نفسها: تُعرض جمل الدقائق كما هي
    if (!ps.length) for (let m = c.s; m <= c.e; m++) pieces(lt.t[m] || '').map(cleanQuote).filter(Boolean).forEach(p => ps.push({ m, p }));
    const step = ps.length / TOC_PIECES;
    if (step > 1) ps = Array.from({ length: TOC_PIECES }, (_, k) => ps[Math.floor(k * step)]);
    c.ps = ps;
  }
  // الجملتان المعروضتان: أقرب كلام الكوتش في هذه الدقائق إلى سطر الموضوع. وإن تعذّر ذلك فأول جملتين
  try {
    const all = clips.flatMap(c => [c.p.join('، '), ...c.ps.map(x => x.p)]);
    const v = all.length ? await embed(env, all) : [];
    let at = 0;
    for (const c of clips) {
      const tv = v[at++];
      c.ps.forEach(x => { x.s = dot(tv, v[at++]); });
    }
  } catch (e) { clips.forEach(c => c.ps.forEach(x => { x.s = 0; })); }
  const r = clips.map(c => {
    const top = c.ps.map((x, i) => ({ ...x, i })).sort((a, b) => b.s - a.s || a.i - b.i).slice(0, PICK);
    return {
      l: c.l, m: c.s, e: Math.max(c.e, c.s + CLIP_MIN - 1), b: top.length ? top[0].m : c.s,
      p: c.p, q: top.sort((a, b) => a.i - b.i).map(x => x.p),
    };
  });
  return json(req, { r, ok: true, why: pick.why, use: pick.use });
}

// نص المقطع كاملًا للقراءة: نص كل دقيقة من دقائقه الموجودة في الفهرس (الدقائق الفارغة لا نص لها)
async function handleClip(req, env) {
  const url = new URL(req.url);
  const lec = url.searchParams.get('l') || '';
  const s = Number(url.searchParams.get('s')), e = Number(url.searchParams.get('e'));
  if (!/^[A-Za-z0-9]{2,8}$/.test(lec) || !(s >= 1) || !(e >= s) || e - s + 1 > CLIP_MAX) return json(req, { error: 'bad' }, 400);
  const ip = req.headers.get('CF-Connecting-IP') || 'x';
  if (tooMany('c:' + ip, HOUR_LIMIT * 2)) return json(req, { error: 'busy' }, 429);
  const meta = await loadIndex(env);
  if (!meta) return json(req, { error: 'no-index' }, 503);
  const lt = await lectureTexts(env, lec);
  const m = {};
  for (let n = s; n <= e; n++) if (lt.t[n]) m[n] = lt.t[n];
  return json(req, { m });
}

// صلة كل دقيقة بالتي تليها في اللقاء (تشابه متجهيهما)، وحدّ التغيّر في كل لقاء من توزيع صلاته نفسه
function cosRows(a, b) {
  const v = mem.vec, dim = mem.meta.dim;
  let s = 0, na = 0, nb = 0;
  const oa = a * dim, ob = b * dim;
  for (let i = 0; i < dim; i++) { const x = v[oa + i], y = v[ob + i]; s += x * y; na += x * x; nb += y * y; }
  return na && nb ? s / Math.sqrt(na * nb) : 0;
}
// يعيد صلة الدقيقة m بما بعدها: إن غابت الدقيقة التالية (دقيقة فارغة لم تدخل الفهرس) يُقارن بالتي بعدها
function lectureLinks(lec) {
  mem.links = mem.links || new Map();
  if (mem.links.has(lec)) return mem.links.get(lec);
  const mins = mem.meta.ids.filter(x => x[0] === lec).map(x => x[1]).sort((a, b) => a - b);
  const link = new Map(), vals = [];
  for (let i = 0; i < mins.length - 1; i++) {
    const a = mins[i], b = mins[i + 1];
    if (b - a > 2) continue;                       // فجوة طويلة: تغيّر في الموضوع
    const v = cosRows(mem.rowOf.get(lec + ':' + a), mem.rowOf.get(lec + ':' + b));
    link.set(a, { to: b, v }); vals.push(v);
  }
  vals.sort((x, y) => x - y);
  const cut = vals.length ? vals[Math.floor(vals.length * CLIP_BREAK_Q)] : 1;
  const out = { link, cut, prev: new Map([...link].map(([a, x]) => [x.to, { to: a, v: x.v }])) };
  mem.links.set(lec, out);
  return out;
}
// المقطع من s إلى e يمتد قبلها قليلًا وبعدها ما دام الكلام متصلًا، بين CLIP_MIN وCLIP_MAX دقيقة
function extendClip(lec, s, e) {
  const L = lectureLinks(lec);
  let start = s, end = e;
  while (s - start < CLIP_BACK) {
    const p = L.prev.get(start);
    if (!p || p.v < L.cut || end - p.to + 1 > CLIP_MAX) break;
    start = p.to;
  }
  while (true) {
    const n = L.link.get(end);
    if (!n || n.v < L.cut || n.to - start + 1 > CLIP_MAX) break;
    end = n.to;
  }
  if (end - start + 1 < CLIP_MIN) end = start + CLIP_MIN - 1;
  return [start, end];
}

// النموذج يرجع أرقام المرشحين الأنسب للسؤال بالترتيب؛ يُكمَّل الباقي بترتيب المتجهات
// يعيد { order, why }: order ترتيب المرشحين أو null، وwhy سبب قصير يظهر في صفحة الاختبار
async function rerank(env, q, cands) {
  if (cands.length <= 1) return { order: null, why: 'few' };
  const list = cands.map((c, i) => `[${i + 1}] ${c.p ? 'الموضوع: ' + c.p + '\n' : ''}من كلامه: ${headWords((c.q || []).join(' … '), RERANK_WORDS)}`).join('\n\n');
  const sys = 'أنت تساعد في البحث داخل لقاءات مدرب يساعد الشباب على التعافي من إدمان الإباحية. سيكتب الزائر جملة بالعامية عمّا يشغله، وأمامك مقاطع مرقمة من كلام المدرب. '
    + 'رتّب المقاطع من الأنسب إلى الأقل. ضع أولًا المقطع الذي يذكر فيه المدرب فكرة الزائر نفسها أو ما يشبهها في المعنى ثم يرد عليها، ثم المقاطع التي تناقش الموضوع نفسه مباشرة. '
    + 'تجاهل ما هو ختام أو شكر أو ترحيب أو استراحة أو كلام تقني أو قراءة لرسائل الحضور دون رد عليها، وما يذكر الكلمات نفسها دون معناها. '
    + `أجب بأرقام فقط مفصولة بفواصل، ${TOP} أرقام على الأكثر، دون أي كلام آخر.`;
  const r = await env.AI.run(RERANK_MODEL, {
    messages: [{ role: 'system', content: sys }, { role: 'user', content: `جملة الزائر: «${q}»\n\nالمقاطع:\n${list}\n\nالأرقام:` }],
    max_completion_tokens: 200, temperature: 0, seed: RERANK_SEED,
    chat_template_kwargs: { enable_thinking: false },
  });
  let txt = '', fin = '';
  if (r && typeof r.response === 'string') txt = r.response;
  else if (r && r.choices && r.choices[0]) {
    const c = r.choices[0];
    txt = (c.message && c.message.content) || c.text || '';
    fin = c.finish_reason || '';
  }
  txt = String(txt).replace(/<think>[\s\S]*?(<\/think>|$)/g, '')
    .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x660));
  const seen = new Set(), order = [];
  (txt.match(/\d+/g) || []).forEach(x => { const i = Number(x) - 1; if (i >= 0 && i < cands.length && !seen.has(i)) { seen.add(i); order.push(i); } });
  if (!order.length) return { order: null, why: 'no numbers' + (fin ? ' (' + fin + ')' : '') + ': ' + txt.slice(0, 80) };
  cands.forEach((_, i) => { if (!seen.has(i)) order.push(i); });
  return { order, why: 'ok' };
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
      const w = wordCount(coach);
      const p = String(x.p || '');
      const part = PART_TOPIC_RE.test(p) || w < wordCount(String(x.t)) * 0.6;
      const wt = Math.min(part ? PART_WEIGHT : 1, isAdminTopic(p) ? ADMIN_WEIGHT : 1);
      return { n: x.n, t: String(x.t), p, coach, w, wt };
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
    const texts = {}, topics = {};
    items.forEach(x => { texts[x.n] = x.t; topics[x.n] = x.p; });
    // معامل التكبير يحمل وزن الدقيقة أيضًا (الدقائق التي أغلبها مشاركات تنزل قليلًا)
    await env.INDEX.put('v:' + lec, JSON.stringify({ dim, mins: items.map(x => x.n), sc: sc.map((v, i) => v * items[i].wt), b64: toB64(new Uint8Array(packed.buffer)) }));
    await env.INDEX.put('t:' + lec, JSON.stringify({ t: texts, p: topics }));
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

// =====================
// سجل أسئلة البحث لتطوير البحث: النص بعد حذف الأرقام والبريد والروابط، والنتائج، وهل فُتحت نتيجة، والتاريخ (يوم فقط).
// لا يُحفظ أي شيء يعرّف الشخص: لا حساب ولا جهاز ولا عنوان IP ولا وقت. يُمسح بعد 90 يومًا.
// قاعدة البيانات D1 مربوطة باسم LOG؛ إن لم تكن موجودة يعمل البحث كالمعتاد دون سجل
// =====================
// عدد مرات الترتيب الذكي اليوم: من سجل الأسئلة نفسه (rr = 1)، ويُحدَّث من القاعدة كل 30 ثانية ويزيد في الذاكرة بينهما
async function rerankCapped(env) {
  const d = today(), now = Date.now();
  if (!mem.rrDay || mem.rrDay.d !== d) mem.rrDay = { d, n: 0, at: 0 };
  // قرب الحد يُقرأ العدد من القاعدة في كل بحث، فلا يتجاوزه أكثر من بحثين أو ثلاثة
  if (env.LOG && (now - mem.rrDay.at > 30000 || mem.rrDay.n >= RERANK_DAY_MAX - 30)) {
    try {
      await logTable(env);
      const r = await env.LOG.prepare('SELECT COUNT(*) AS n FROM searches WHERE d = ? AND rr = 1').bind(d).all();
      const n = Number(((r.results || [])[0] || {}).n) || 0;
      mem.rrDay.n = Math.max(mem.rrDay.n, n); mem.rrDay.at = now;
    } catch (e) {}
  }
  return mem.rrDay.n >= RERANK_DAY_MAX;
}
const randomId = () => { const a = new Uint8Array(12); crypto.getRandomValues(a); return [...a].map(x => x.toString(16).padStart(2, '0')).join(''); };
const today = () => new Date().toISOString().slice(0, 10);
function waitLater(ctx, p) { const q = p.catch(() => {}); if (ctx && ctx.waitUntil) ctx.waitUntil(q); }
function cleanLogText(q) {
  return String(q || '')
    .replace(/https?:\/\/\S+|www\.\S+/gi, '…')
    .replace(/\S+@\S+/g, '…')
    .replace(/[0-9٠-٩۰-۹][0-9٠-٩۰-۹\s+\-()]*/g, ' # ')
    .replace(/\s+/g, ' ').trim().slice(0, 200);
}
async function logTable(env) {
  if (mem.logReady) return;
  await env.LOG.prepare('CREATE TABLE IF NOT EXISTS searches (id TEXT PRIMARY KEY, d TEXT NOT NULL, q TEXT NOT NULL, res TEXT, rr INTEGER, opened INTEGER DEFAULT 0)').run();
  await env.LOG.prepare('CREATE INDEX IF NOT EXISTS searches_d ON searches (d)').run();
  mem.logReady = true;
}
async function logPurge(env) {
  await env.LOG.prepare("DELETE FROM searches WHERE d < date('now', ?)").bind('-' + LOG_DAYS + ' days').run();
}
async function logSearch(env, id, q, results, rr) {
  await logTable(env);
  const res = JSON.stringify(results.map(r => [r.l, r.m]));
  await env.LOG.prepare('INSERT INTO searches (id, d, q, res, rr) VALUES (?, ?, ?, ?, ?)').bind(id, today(), cleanLogText(q), res, rr ? 1 : 0).run();
  if (Math.random() < 0.05) await logPurge(env);
}
async function handleLogOpen(req, env) {
  const body = await readBody(req);
  const id = String(body.id || '');
  if (!env.LOG || !/^[0-9a-f]{24}$/.test(id)) return json(req, { ok: false });
  await logTable(env);
  await env.LOG.prepare('UPDATE searches SET opened = 1 WHERE id = ?').bind(id).run();
  return json(req, { ok: true });
}

// قراءة السجل لمالك الموقع فقط: يُتحقق من رمز دخول Firebase نفسه، ثم من أن صاحبه «المالك» في قائمة staff
const b64url = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
async function googleKeys() {
  if (mem.jwk && Date.now() - mem.jwk.t < 3600000) return mem.jwk.keys;
  const r = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
  if (!r.ok) throw new Error('keys');
  const keys = (await r.json()).keys || [];
  mem.jwk = { t: Date.now(), keys };
  return keys;
}
async function verifyFirebaseToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const head = JSON.parse(new TextDecoder().decode(b64url(parts[0])));
  const body = JSON.parse(new TextDecoder().decode(b64url(parts[1])));
  const now = Math.floor(Date.now() / 1000);
  if (head.alg !== 'RS256' || body.aud !== FB_PROJECT || body.iss !== 'https://securetoken.google.com/' + FB_PROJECT) return null;
  if (!body.sub || body.exp < now || body.iat > now + 300) return null;
  const jwk = (await googleKeys()).find(k => k.kid === head.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  return ok ? body.sub : null;
}
async function handleLogList(req, env) {
  const ip = req.headers.get('CF-Connecting-IP') || 'x';
  if (tooMany('l:' + ip, 60)) return json(req, { error: 'busy' }, 429);
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const uid = await verifyFirebaseToken(token).catch(() => null);
  if (!uid) return json(req, { error: 'auth' }, 401);
  const r = await fetch(FB_DB + '/staff/' + encodeURIComponent(uid) + '.json?auth=' + encodeURIComponent(token));
  const me = r.ok ? await r.json() : null;
  if (!me || me.owner !== true) return json(req, { error: 'auth' }, 403);
  if (!env.LOG) return json(req, { rows: [], nolog: true });
  await logTable(env);
  await logPurge(env);
  const out = await env.LOG.prepare('SELECT d, q, res, rr, opened FROM searches ORDER BY d DESC, rowid DESC LIMIT ?').bind(LOG_LIST_MAX).all();
  const days = await env.LOG.prepare('SELECT d, COUNT(*) AS n, SUM(rr) AS r FROM searches GROUP BY d ORDER BY d').all();
  const daily = (days.results || []).map(x => ({ d: x.d, n: Number(x.n) || 0, r: Number(x.r) || 0 }));
  const rows = (out.results || []).map(x => { let res = []; try { res = JSON.parse(x.res || '[]'); } catch (e) {} return { d: x.d, q: x.q, res, rr: !!x.rr, o: !!x.opened }; });
  return json(req, { rows, daily, today: today(), cap: RERANK_DAY_MAX });
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    const path = new URL(req.url).pathname;
    try {
      if (req.method === 'GET' && path === '/search') return await handleSearch(req, env, ctx);
      if (req.method === 'GET' && path === '/clip') return await handleClip(req, env);
      if (req.method === 'POST' && path === '/log/open') return await handleLogOpen(req, env);
      if (req.method === 'POST' && path === '/log/list') return await handleLogList(req, env);
      if (req.method === 'POST' && path.startsWith('/admin/')) return await handleAdmin(req, env, path);
      return json(req, { error: 'not-found' }, 404);
    } catch (e) {
      return json(req, { error: 'server', detail: String(e && e.message || e).slice(0, 300) }, 500);
    }
  },
};

// فهرس مواضيع الكورس: [اللقاء، أول دقيقة، آخر دقيقة، ما يناقشه الكوتش فيها]. ملخص من كلام الكوتش في اللقاءات الستة والثلاثين
const TOC = [
  ['c01', 6, 8, "كيف تستفيد من الكورس: اسمعه مرات واكتب، وركز على الجديد وكيف ينطبق عليك أنت"],
  ['c01', 13, 14, "هل ينفع الكورس للعادة السرية والشذوذ والتحرش وسائر المشكلات الجنسية؟"],
  ['c01', 16, 21, "هل أشفى تمامًا فلا أقع ولا تخطر ببالي أبدًا؟ المشكلة متغيرة والتعافي ليس عصمة"],
  ['c01', 22, 31, "لماذا الذنب الجنسي ملح أكثر من غيره: غريزة لا تُتعلم وبيئة مليئة بالمثيرات"],
  ['c01', 32, 38, "التعافي كالمناعة من البرد: قد تصاب لكن أخف وأسرع زوالًا، والهدف مناعة أقوى لا حصانة"],
  ['c01', 41, 48, "ليس للإباحية سبب واحد إن عولج انتهت، كما أن المذاكرة وحدها لا تضمن النجاح"],
  ['c01', 49, 59, "«أشاهد رغمًا عني لأني مدمن»: الإدمان عامل واحد لا مبرر، وأنت مسؤول عن اختيارك"],
  ['c01', 60, 64, "كلما سددت حجة جاءك الشيطان بغيرها، والوقوع بعد مدة ثغرة جديدة لا انتكاسة كاملة"],
  ['c01', 65, 67, "التعافي ليس خطًا مستقيمًا: كما نزلت وقعة بعد وقعة تصعد درجة بعد درجة"],
  ['c01', 68, 73, "كيف أعرف أني أتحسن وأنا ما زلت أقع؟ مؤشرات مثل طول الفترات وزيادة المقاومة"],
  ['c01', 81, 82, "رأيه في منهج الزمالات والخطوات الاثنتي عشرة"],
  ['c02', 7, 9, "قدّر التحسن الصغير، ولا تقل إما أن أتعافى كليًا أو أنا فاشل"],
  ['c02', 14, 17, "لا تقع إلا وأنت مقتنع بمبرر ما: التشوهات المعرفية وراء كل وقوع"],
  ['c02', 18, 21, "تشوه التنبؤ: تظن أن شعور اللحظة سيدوم، كطفل يريد اللعبة الآن ولا يفهم الغد"],
  ['c02', 22, 31, "«أنا متضايق أو مخنوق أو مكتئب ولن يتحسن مزاجي إلا بالمشاهدة»: الشعور يمر وحده"],
  ['c02', 32, 36, "«استُثرت ولن أهدأ حتى أشاهد أو أمارس العادة السرية»: الاستثارة تزول وحدها"],
  ['c02', 37, 41, "«لن أنام أو لن أركز إلا بعدها»: الأرق والتشتت يقلان يومًا بعد يوم"],
  ['c02', 42, 43, "هل لترك الإباحية أعراض انسحاب؟ ضعيفة ومؤقتة مقارنة بالمخدرات"],
  ['c02', 48, 55, "«لا شيء يخرجني من الضيق أو يسعدني مثلها»: البدائل الأقل متعة ليست بلا قيمة"],
  ['c02', 56, 63, "لماذا لم يعد القليل يكفيني؟ طلب الأمتع والأجد لا نهاية له ولا توجد متعة كاملة"],
  ['c02', 64, 70, "«مجرد مقطع وليس من الكبائر»: الشيطان يريدك أن تذوق ثم يجرك خطوة خطوة إلى ما هو أكبر"],
  ['c02', 71, 73, "كيف أتعامل مع المتعة؟ الرضا والاكتفاء، فالدنيا لا متعة كاملة فيها"],
  ['c02', 74, 77, "«سأتوقف حين أتزوج» و«زوجتي لا تكفيني»: الزواج يساعد ولا يكفي مع عقلية طلب الأكمل"],
  ['c02', 78, 81, "ستقف حتمًا عند حد في المتعة، فليكن الحد الذي شرعه الله، وغض البصر"],
  ['c02', 86, 91, "تطبيق عملي: الصبر على الشهوة وعدم إشباعها فورًا، وتغيير الهدف من الاستمتاع إلى رضا الله"],
  ['c03', 11, 13, "التفكير بالتمني: تفاؤل زائد بلا استعداد، كطالب لم يذاكر وينتظر النجاح"],
  ['c03', 14, 18, "«أشاهد هذه المرة ثم أتوب»: كل مشاهدة تزيد التعلق وتجعل التوبة أصعب"],
  ['c03', 19, 21, "«كان يومي جيدًا ولن يضرني شيء» والتأجيل: التعلق يقوى كشجرة يصعب قلعها كلما أخرتها"],
  ['c03', 22, 25, "«فسد اليوم أو الأسبوع فلأكمل وأبدأ غدًا»: الوقوع مرة ليس كالتكرار"],
  ['c03', 26, 33, "«أتوب متى شئت»: التوبة تحتاج توفيقًا من الله لا تضمنه، والخوف من سوء الخاتمة"],
  ['c03', 34, 44, "«أستغفر فيغفر لي»: الاستغفار طلب لا ضمان، وقبول التوبة له شروط"],
  ['c03', 45, 50, "قصة كعب بن مالك والثلاثة الذين خُلّفوا: لم تُقبل توبتهم فورًا، والأمن من مكر الله"],
  ['c03', 51, 52, "«كل الناس تذنب وأنا أحسن من غيري، فلماذا يعاقبني على ذنب صغير؟»"],
  ['c03', 57, 63, "جلد الذات واحتقار النفس بعد الوقوع: أنت لست سلوكك، كحاسوب أصابه فيروس"],
  ['c03', 64, 69, "«أنا من يفعل هذا فأنا سيئ»: الفعل عارض كورق الشجرة، فاكره السلوك لا نفسك"],
  ['c03', 76, 78, "تحمل المسؤولية دون أن تشتم نفسك ودون أن تلوم الظروف أو الإدمان"],
  ['c03', 79, 83, "الهوس بالعلاج طوال اليوم حتى تهمل عملك وأهلك، وظن أن كل شيء سيصلح بتركها"],
  ['c03', 84, 87, "«الإباحية دمرت حياتي وذاكرتي وثقتي»: لها أثر لكنها عامل بين عوامل، والتهويل يضرك"],
  ['c03', 88, 96, "هل من يشاهد الإباحية أقل قيمة عند نفسه والناس؟ قيمة الإنسان كالذهب لا ينقصها مكانه"],
  ['c04', 10, 19, "كلمة «لازم» و«مضطر» تخفي عنك الأسباب الحقيقية لما تفعل: الضرورة والاختيار"],
  ['c04', 20, 24, "«الجنس احتياج وأنا غير متزوج» و«لا أتخيل حياتي بدونها» والشعور بالظلم من التحريم"],
  ['c04', 25, 30, "ماذا يعني لك غياب الإباحية؟ الحرمان والنقص والتعاسة التي تتخيلها"],
  ['c04', 31, 37, "هل السعادة تعتمد على الجنس وحده؟ لو أخذته وفقدت كل شيء آخر هل تسعد؟"],
  ['c04', 38, 45, "المتعة ليست السعادة: لماذا تحزن بعد المشاهدة، ومثال متعاطي الهيروين"],
  ['c04', 48, 53, "«أكون عاقلًا وهادئًا وحين تهجم الشهوة لا أعرف ماذا أفعل»: عالج القناعة وقت الهدوء"],
  ['c04', 54, 59, "«سيعاقبني الله بزوجة سيئة ولن أستحق الحلال»: ليس كل ذنب تتبعه مصيبة"],
  ['c04', 59, 61, "«إن وقعت بعد مدة فلن أقوم مرة أخرى»: لحظة الضعف لا تدوم"],
  ['c04', 61, 63, "كيف أحافظ على تحسن استمر مدة طويلة؟ وكيف أستفيد من كل وقعة؟"],
  ['c04', 64, 67, "ضغوط الحياة توقعني: لا تنتظر حل الضغوط، ولماذا ربطت الهروب بالإباحية تحديدًا؟"],
  ['c04', 67, 69, "المثالية تسيطر على عملي وحياتي: محاولة التخلص منها كلها مثالية أيضًا"],
  ['c04', 70, 75, "«لا أحد معصوم وكلنا نخطئ»: القابلية للخطأ لا تعني الاستسلام له"],
  ['c04', 76, 78, "كيف أعمل على نفسي وحدي؟ بعد كل وقوع ابحث أي التشوهات السبعة أوقعك"],
  ['L01', 7, 8, "التغيير بطيء وتراكمي، فاحتفل ولو بتحسن واحد في المئة"],
  ['L01', 16, 22, "مراحل التغيير الأربع: الرغبة ثم القرار ودفع الثمن ثم التغيير ثم التثبيت"],
  ['L01', 25, 36, "تمرين: اكتب المواقف التي تقع فيها وشروطها من وقت ومكان ووحدة ومزاج"],
  ['L01', 43, 56, "تمرين المعجزة: تخيل نفسك بعد سنة بلا إباحية في الموقف نفسه، كيف تفكر وماذا تفعل بدلها؟"],
  ['L01', 68, 71, "تعافيت مدة وأخاف أن أقع: الخوف وحده لا يمنع الوقوع وقد يوقعك"],
  ['L01', 72, 73, "رأيه في مناهج أخرى وفكرة أن التوقف ثلاثة أشهر يجعلك إنسانًا آخر"],
  ['L01', 74, 76, "«أنا مدمن»: مشكلة أن تصف نفسك بهذا الوصف وتلغي إرادتك"],
  ['L01', 77, 86, "قراءة أعراض الإدمان على الإنترنت تضرك: ما تتوقعه من نفسك تميل إلى تنفيذه"],
  ['L02', 8, 12, "لماذا يأخذ التعافي وقتًا؟ التعلق بُني تدريجيًا ويزول تدريجيًا، فلا تحتقر تقدمك"],
  ['L02', 13, 15, "الإحباط شهوة تريح: «لا فائدة، الحياة فاسدة أصلًا» يدفعك إلى الاستسلام"],
  ['L02', 21, 22, "هل أقلل بالتدريج وأحدد موعدًا للوقوع؟ لا، التعمد يزيد التعلق"],
  ['L02', 23, 24, "لماذا أعود بعد رمضان أو العمرة رغم توبتي؟ الحماس لا يسد الثغرات"],
  ['L02', 25, 28, "الفرق بين أن تتمنى ترك الإباحية وأن تقرر: هل أنت مستعد لدفع الثمن؟"],
  ['L02', 29, 31, "تمرين الكفتين ١: ماذا تكسب لو تركت الإباحية في دينك ونفسك وزواجك وعملك؟"],
  ['L02', 49, 51, "تمرين الكفتين ٢: ما أضرار الإباحية في حياتك أنت؟"],
  ['L02', 60, 65, "تمرين الكفتين ٣: بصراحة، ماذا تعطيك الإباحية؟ هروب ونوم ومتعة وتخفيف ضغط"],
  ['L02', 72, 74, "تمرين الكفتين ٤: ما الذي سيضايقك إن تركتها نهائيًا؟"],
  ['L02', 81, 92, "قراءة الكفتين: ستدفع ثمنًا سواء تركتها أو بقيت عليها، ولا بأس إن ثقلت كفة الإباحية"],
  ['L02', 93, 96, "ثمن الترك يبدو ضخمًا لأن الشيطان ينفخ في متعة الإباحية، ويخف كلما عملت على نفسك"],
  ['L02', 97, 102, "أهمية الجماعة: اطلب العون حين تقع وشارك فرحك رغم الحرج، ولو باسم مجهول"],
  ['L03', 12, 13, "تنظيف فيسبوك وغيره: الخوارزميات تجلب المثير وكيف تعلمها محتوى نظيفًا"],
  ['L03', 14, 15, "الخواطر الجنسية التي تأتي وحدها: ورودها ليس المشكلة بل الاستمتاع بها"],
  ['L03', 16, 18, "«أنا زهقان ولا مخرج غيرها»: المزاج مؤقت، ولست ضحية بل خذ خطوة بسيطة"],
  ['L03', 21, 24, "«ممتعة جدًا وتركها تضييع فرصة لا تعوض»، وأن الوقوع بعد امتناع طويل ألذ"],
  ['L03', 25, 28, "«وقعت أول اليوم فاليوم كله إجازة»: كمن أفسد الحمية فأجلها أسبوعًا"],
  ['L03', 28, 38, "هل مشاهدة خمس دقائق مثل ساعتين؟ كل نظرة تُحسب، والكمية فارقة عند الله"],
  ['L03', 39, 43, "الذنوب الصغيرة تتجمع فتهلك صاحبها: حديث محقرات الذنوب"],
  ['L03', 45, 56, "«إما أن يغفر لي أو يعذبني، والاستغفار يرفع احتمالي»: خطأ دخول الذنب بهذه الحسبة"],
  ['L03', 61, 66, "المغفرة درجات لا كل شيء أو لا شيء، وقد لا يكفي استغفار واحد"],
  ['L03', 67, 70, "«أنا عند ظن عبدي بي»: هل حسن الظن بالله يلغي العقاب على الذنب؟"],
  ['L03', 71, 76, "التوازن بين الخوف والرجاء: خوف السلف دون يأس، والقنوط من الكبائر"],
  ['L04', 5, 7, "هل أبدأ من الصفر بعد الوقوع؟ لا، وحذف التطبيقات عامل مساعد لا علاج"],
  ['L04', 10, 11, "هل الوصول إلى الإثارة يعني أن الوقوع حتمي؟ لا، يمكنك الرجوع"],
  ['L04', 16, 19, "تحليل وقوع: مريض في السرير والهاتف معه وقد شعر أن يومه ضاع"],
  ['L04', 20, 27, "كيف ينزلق التصفح البريء: بحث بكلمة عادية ثم إثارة متدرجة وأنت تعلم نيتك"],
  ['L04', 28, 35, "«أختبر نفسي لأرى هل سأقع»: لا تضع البنزين بجوار النار، حتى يوسف احتاج عصمة الله"],
  ['L04', 39, 44, "«إذا جاءت الفكرة فلن تخرج حتى أقع»: الخوف من الفكرة وتهويلها يقودك إليها"],
  ['L04', 45, 54, "«الفكرة تلح عليّ وتسيطر»: الفكرة ليست كائنًا له إرادة، أنت من يفكر"],
  ['L04', 55, 59, "«مخي يحتاج الدوبامين وهو الذي أوقعني»: هل تقول ذلك أمام الله؟ تنصل من المسؤولية"],
  ['L04', 60, 63, "قل «أنا وقعت» لا «الفكرة أوقعتني»: ما دمت الفاعل فأنت قادر على ألا تقع"],
  ['L05', 5, 7, "«الرغبة مكبوتة ولا بد من تنفيسها»: الرغبة لا تساوي الإباحية، والعقل يوجه الإنسان"],
  ['L05', 9, 11, "الهروب من المشاعر السلبية إليها: تحسن المزاج لحظة ثم يفسده الذنب"],
  ['L05', 12, 14, "أغلقت ثغرة فشعرت أن أبوابًا أكبر انفتحت، والعيش في بيئة مليئة بالعري"],
  ['L05', 18, 24, "كيف أضع مؤشرات لتقدمي؟ أمثلة محددة مثل ضغط أو سفر الزوجة دون وقوع"],
  ['L05', 26, 32, "لا أستطيع تجاوز خمسة عشر يومًا: عدد الأيام محطة لا هدف، ولا تكافئ نفسك بالوقوع"],
  ['L05', 33, 38, "متى أنتهي من هذه المشكلة؟ الترك عملية مستمرة لا نتيجة تصل إليها"],
  ['L05', 39, 45, "هل هناك ذنب يستحيل أن تقع فيه؟ أنت تحمي نفسك من الذنوب كل يوم دون أن تنتبه"],
  ['L05', 46, 53, "«هل سأجاهد طول عمري؟»: الجهاد درجات ويسهل، والفوز النهائي عند لقاء الله"],
  ['L05', 55, 62, "هل النظر إلى النساء في الشارع أو علاقة الصديقة إباحية؟ المعيار ما حرم الله"],
  ['L05', 66, 72, "مشكلتك تُعرّف بالدين فلا تستورد حلها من منظومة غربية تبيح ما نعدّه ذنبًا"],
  ['L05', 77, 83, "«مهما جاهدت سأقع وأرجع أسوأ» وفكرة أن المدمن يبقى مدمنًا: مثال الصحابة والخمر"],
  ['L05', 84, 91, "هل الروابط العصبية في المخ تتحكم فيّ؟ تؤثر ولا تتحكم، وتتكون روابط للعفة أيضًا"],
  ['L06', 4, 5, "علامات التقدم حتى لو شعرت أنك ترجع إلى الوراء: وقت أقل ومقاومة وضمير يؤنب"],
  ['L06', 7, 10, "تركت العادة السرية وما زلت أشاهد: تقدم مهم وليس إقرارًا بالمشاهدة"],
  ['L06', 11, 12, "كل خطأ وراءه تشوه في التفكير، حتى في المذاكرة، واكتشافه يضعفه"],
  ['L06', 13, 14, "هل أترك المعاصي واحدة بعد أخرى أم معًا؟ المعصية تجر المعصية"],
  ['L06', 18, 19, "الرياضة تزيد شهوتي، هل أتوقف عنها؟ لا، فهي تحسن صحتك والتزامك"],
  ['L06', 33, 35, "هل العادة السرية تضر الجسد؟ الضرر في كثرتها والهوس بها"],
  ['L06', 36, 42, "ترك الإباحية خوفًا من مصيبة أو ليتحسن التركيز: أسباب خاطئة، وليس كل ذنب تتبعه عقوبة"],
  ['L06', 43, 44, "هل الاستغفار يضمن المغفرة؟ سبب من أسبابها لا ضمان"],
  ['L06', 45, 54, "«لماذا يعيش العاصي في نعيم وأُعاقب أنا؟»: لعبة الشيطان بخوف العقوبة ثم إسقاطه"],
  ['L06', 55, 58, "القنوط من رحمة الله والأمن من مكره خطأ واحد: ذنب يساوي عقوبة وطاعة تساوي مكافأة"],
  ['L06', 59, 65, "تصيبني مصيبة بعد كل معصية: كيف تعرف أنها عقوبة؟ مات للنبي ستة من أولاده"],
  ['L06', 66, 67, "«أنا ملتزم ورزقي قليل»: الطاعة رجاء لا استحقاق للمكافأة"],
  ['L07', 3, 10, "هل أقلل المشاهدة عمدًا من كل يوم إلى يوم بعد يوم؟ التعافي تدريجي لكن الوقوع المتعمد ثغرة"],
  ['L07', 11, 17, "الفرق بين تقبل الوقوع والرضا به، كمن لا يحب المطر لكنه يصبر عليه"],
  ['L07', 23, 24, "الأشياء البسيطة تجر إلى الأكبر، والإباحية مسكن للملل والضغط: متعة لحظية بذنب كبير"],
  ['L07', 24, 26, "أفعل طاعة بعد الوقوع، لكن احذر خدعة «أشاهد ثم أقوم الليل»"],
  ['L07', 27, 28, "«لا أشعر بأي تقدم»: من لا يرى إلا التقدم الضخم لن يتقدم، كمن يرمي الطوبة لأنها ليست حائطًا"],
  ['L07', 36, 37, "هل يوجد إنسان لا يقع في هذا أبدًا؟ الزنا درجات تبدأ من النظرة"],
  ['L07', 38, 46, "أريد أن أرى النساء باحترام لا كجسد: الرغبة طبيعة في الرجل، فلا تطلب من نفسك المثالية"],
  ['L07', 47, 49, "لا وقت عندي لسماع الكورس: عشر دقائق يوميًا في الطريق أو السيارة"],
  ['L07', 50, 58, "التخيلات الجنسية: الخاطرة تأتي بلا ذنب، أما الاسترسال في التفكير فمسؤوليتك ولا يقف عند حد"],
  ['L07', 59, 61, "ميول شاذة وسادية وفتش جاءت من الإباحية: تنطفئ تدريجيًا حين تتركها"],
  ['L07', 66, 70, "«الشيوخ أباحوا العادة السرية فلأكتف بها»: تحتاج خيالًا يعيدك إلى الإباحية"],
  ['L07', 71, 73, "هل منع التخيلات كبت؟ وهل تجوز العادة خوفًا من الزنا؟"],
  ['L07', 74, 81, "«بلا جنس أنا محروم وحياتي مملة»: لو أخذته وفقدت أهلك وصحتك هل تسعد؟"],
  ['L08', 4, 5, "الفرق بين الموقف الذي تقع فيه والثغرة التي خدعتك، واكتب الثغرة بعد كل وقوع"],
  ['L08', 5, 7, "«سأقع على كل حال فلماذا أجاهد؟»: كل يوم بعيد عنها مكسب، والانشغال والقرب من الله يساعدان"],
  ['L08', 17, 28, "الشعور الزائد بالمسؤولية: أنت مسؤول عن السعي لا عن النتيجة، ومقارنة نفسك بالعظماء تظلمك"],
  ['L08', 29, 37, "الهداية والتوبة من الله: دعاء يوسف و«لا تكلني إلى نفسي طرفة عين»"],
  ['L08', 38, 47, "«أنا سأعالج نفسي بنفسي»: العجب بالنفس قد يتركك للشيطان ويحبط العمل"],
  ['L08', 51, 55, "إن كانت التوبة من الله فما دوري؟ هل أنا مجبر؟"],
  ['L08', 55, 62, "«الله لا يريد هدايتي لأني سيئ وهو يستقصدني»: الوقوع ابتلاء واختبار كموظف أُعطي أدوات"],
  ['L08', 63, 71, "«أشاهد ثم أتوب» اعتماد على نفسك وأمن من مكر الله، فالتوبة ليست متى شئت"],
  ['L08', 81, 82, "لا تحارب وحدك: اطلب المساعدة أو ساعد غيرك حتى لو كنت واقعًا"],
  ['L09', 5, 7, "لا يقع الجميع أمام المثير نفسه: ابحث عن الفكرة التي تضعفك أنت، والفراغ بلا خطة"],
  ['L09', 8, 9, "«أريد أن أشاهد المزيد حتى أشبع»: الشبع هنا غير موجود"],
  ['L09', 10, 10, "كيف أثبت وأستمر؟ ترك الإباحية نتيجة لا هدف"],
  ['L09', 11, 14, "عند تحرك الشهوة تقول إما قوة تامة أو استسلام: الضعف والقوة درجات"],
  ['L09', 14, 16, "اختبار النفس بالمشاهدة للتأكد من القوة أو من سرعة القذف: لا تفعل، واقبل ضعفك"],
  ['L09', 18, 25, "تحليل وقوع: وقع قبل عرفة أو رمضان ليدخل الموسم نظيفًا ولا يقع فيه"],
  ['L09', 26, 32, "«لا أصمد أكثر من أسبوعين»: عد الأيام وانتظار السقوط يثيران الشهوة"],
  ['L09', 33, 38, "تشوه التصنيف: «أنا عصبي» و«أقع كل أسبوعين» نبوءة تحقق نفسها"],
  ['L09', 39, 43, "حزين لأني أشتهي ولست متزوجًا والزواج بعيد، ولماذا هو حرام أصلًا؟"],
  ['L09', 44, 46, "قل «أحيانًا أقع» بدل قاعدة ثابتة عن نفسك"],
  ['L09', 47, 49, "أحتاج تفريغ الشهوة وطبيب نصح بالاستمناء مرة أسبوعيًا: رأي الطب ورأي الكوتش"],
  ['L09', 50, 53, "«أقع لأفرغ ذهني وأركز في العمل والعبادة»: هذا يقوي العادة"],
  ['L09', 55, 62, "«أقع اليوم حتى لا أقع غدًا»: الهدف التخلص من العادة لا تهدئة اليوم"],
  ['L09', 63, 66, "«سأقع على أي حال فلأقع الآن» و«غصبًا عني»: من أجبرك؟"],
  ['L09', 67, 73, "لماذا تلح الشهوة كل أسبوعين أو ثلاثة؟ هرمونات طبيعية، ولا يلزم تفريغها كلما ألحت"],
  ['L09', 75, 83, "«أنا مظلوم ومكبوت لأن رغبتي لا تُلبى»: السعادة من أشياء كثيرة لا من واحد"],
  ['L09', 85, 88, "لا تسمّ نقص شيء واحد معاناة: تضخيم، وابحث عن السعادة في المباح"],
  ['L10', 4, 9, "الوقوع نتيجة لا أصل المشكلة، كالصداع من ضرس مسوس أو رسوب من لم يذاكر"],
  ['L10', 10, 12, "هل انتكست ورجعت إلى الصفر؟ لا، الأعراض خفت وإن عادت"],
  ['L10', 13, 19, "هل عد الأيام مفيد؟ مؤشر واحد بين مؤشرات، والهدف علاج القناعات"],
  ['L10', 20, 21, "رأيت شيئًا دون قصد فوقعت وشعرت أني رجعت من البداية: هل تغيرت قناعتك فعلًا؟"],
  ['L10', 23, 24, "الخوف من ألم الترك: أغلبه وهم، وستتألم في الحالتين فاختر الاتجاه"],
  ['L10', 25, 28, "«إن لم أفرغ شهوتي سيصيبني احتقان ومشكلات تناسلية»: الضرر جاء من الإباحية نفسها"],
  ['L10', 29, 33, "قيل إن الاستمناء مفيد طبيًا: صحيح نظريًا لكنه في الواقع يفتح باب الإباحية كله"],
  ['L10', 34, 37, "داخل الإباحية ثمن وخارجها ثمن: اكتب المقارنة وعلقها أمامك واختر"],
  ['L10', 38, 40, "«أفهم كل شيء في الجلسات وأنساه حين تبدأ الشهوة»: المعرفة ليست اقتناعًا"],
  ['L10', 41, 42, "ترديد «أنا واثق وأنا قوي» لا يهدم قناعة متجذرة"],
  ['L10', 43, 48, "جذور في الطفولة ومبررات في الكبر: اكتشف الفكرة الخاطئة المدفونة التي توقعك"],
  ['L10', 49, 51, "ماذا تفعل بك كلمة «أنا مدمن»؟ ترفع المسؤولية وتجعلك تتوقع الوقوع"],
  ['L10', 59, 60, "السهر وقلة النوم يوقعانني: السهر تعلق بالترفيه"],
  ['L11', 4, 9, "تركز على وقعاتك وتنسى تقدمك: رؤية التشابه ورؤية الاختلاف"],
  ['L11', 10, 14, "متى أنظر إلى نواقصي؟ بعد بناء أساس قوي لا في البداية"],
  ['L11', 15, 17, "ضاعت مني سنين وأريد أن أتعافى بسرعة: الاستعجال يضيع سنين أكثر"],
  ['L11', 18, 19, "أكره نفسي بعد الزلة وأشعر أنها نهاية العالم وأني سأبقى هكذا للأبد"],
  ['L11', 20, 29, "بدأت صغيرًا ولا أذكر حياتي بدونها: لست إما مدمنًا أو متعافيًا، فالتدرج موجود"],
  ['L11', 32, 39, "«حاولت كثيرًا ولا فائدة مني»: اليأس شهوة تريحك من التفكير والاجتهاد"],
  ['L11', 40, 43, "بعد كل وقوع اسأل: كيف كانت هذه المرة أفضل من سابقتها؟"],
  ['L11', 44, 45, "أخاف أن أموت على هذا الذنب وقد انحدرت إلى محتوى شاذ: سوء الخاتمة"],
  ['L11', 46, 54, "أترك بالتدريج كالمدخن الذي يقلل العلب؟ لا تطفئ ضميرك، والفرق بين التدرج والتعمد"],
  ['L11', 57, 62, "الفرق بين الندم الصحي وجلد الذات الذي يدخل منه الشيطان"],
  ['L11', 63, 63, "أعرف أن الله يراني فلماذا أخاف من الناس أكثر؟"],
  ['L12', 3, 4, "«لم أتغير»: التغيير إدراكات صغيرة، ومن لا يقدرها يقتلها"],
  ['L12', 7, 8, "وصلت إلى أربعين يومًا ثم رجعت بعنف: انظر إلى الاتجاه وتعلم من الوقعة"],
  ['L12', 12, 15, "الشهوة فترة وستمر: قلها بدل «لا بد أن أشاهد لأطفئ الإثارة وأركز»"],
  ['L12', 16, 19, "لماذا تأتي أيام أرى فيها كل الفتيات جميلات رغم أني لا أشاهد؟ دورات هرمونية"],
  ['L12', 20, 30, "الاستثارة تعني أنك مستعد للجنس لا محتاج إليه، كالمتوضئ المستعد للصلاة"],
  ['L12', 33, 36, "الشهوة ضغط ملح لا أحتمله: تفسيرك لها هو ما يزيدها"],
  ['L12', 38, 40, "محبط ولم أبدأ العلاج بعد: ابدأ، فاليأس يريحك من المحاولة"],
  ['L12', 41, 42, "أعالج نفسي بالقوة منذ سنين بلا نتيجة: العلاج فهم وسياسة لا منع بالقوة"],
  ['L12', 43, 44, "هل ترك الإباحية يعني أن تنعدم شهوتي؟ لا تخجل منها فهي تدفع إلى الزواج"],
  ['L12', 47, 48, "لا أكمل الكورس أو أعيده من أوله: خمس دقائق يوميًا بلا ضغط، وأكمله بنصف استيعاب"],
  ['L12', 49, 53, "أصلي وأقرأ القرآن وأمارس الرياضة وما زلت أقع: تقوي المناعة ولا تغني عن علاج الثغرة"],
  ['L12', 54, 56, "أنتكس كل مرة وأبرر بأن الإنسان ينتكس: في الصعود كل وقعة أخف من سابقتها"],
  ['L12', 57, 60, "افصل بين نفسك وشعورك وأفكارك: «هذا شعوري لا أنا»، و«أنا فاشل»"],
  ['L12', 63, 65, "حجب المواقع والرياضة والخروج من الوحدة: عوامل مساعدة مهمة لا علاج"],
  ['L12', 68, 70, "عقلي يستغل «الوقوع طبيعي في التعافي» ليوقعني: التقبل ليس إذنًا"],
  ['L13', 8, 21, "تقدمت بقوة في البداية ثم تراجعت: كان حماسًا، وبعده تظهر القناعات التي لم تتغير"],
  ['L13', 13, 15, "هل سأظل مدمنًا؟ لا، ولا جملة سحرية تمنعك، الفكرة غير القناعة"],
  ['L13', 22, 27, "كيف تستغل الحماس؟ وتغيير القناعة باكتشاف خطئها لا بإقناع نفسك"],
  ['L13', 31, 33, "أزلت سببًا فظهر غيره: المشكلة طبقات، وكل قناعة تزال تضعف السلوك"],
  ['L13', 34, 37, "أحتاج ساعات بحثًا عن محتوى مثير بعد أن كان مقطع يكفي: المتعة لا آخر لها"],
  ['L13', 38, 41, "وصلت إلى محتوى شاذ جدًا وأخاف أن أفعله في الواقع: الرغبة تجف حين تتوقف"],
  ['L13', 42, 44, "توقف سنة ونصفًا ثم عاد: كبت بلا علاج أو قناعات رجعت، وانظر إلى اتجاهك"],
  ['L13', 45, 46, "توقع عودة الاشتياق واستعد له دون أن تتوقع السقوط، والقرآن وقيام الليل يعينان"],
  ['L13', 47, 54, "لماذا تكتفي بالإباحية ولا تزني؟ خوفك من الله درجة من التقوى"],
  ['L13', 55, 57, "قصة رجل الغار الذي ترك ابنة عمه خوفًا من الله"],
  ['L13', 58, 62, "لا تتركها لأنها تضعف ثقتك وتركيزك بل لأنها حرام، فبعض العصاة ناجحون واثقون"],
  ['L13', 67, 72, "فصل الدين عن علاج الإباحية خطأ، ومن يمنع نفسه بالقوة ينفجر كصاحب الحمية"],
  ['L14', 4, 5, "ثبتُّ شهرين ثم وقعت، هل هو حسد لأني حكيت تقدمي؟ لا، ثغرات لم تعالج بعد"],
  ['L14', 6, 9, "أتقدم رغم أني ما زلت أقع: قياس شهري، والهدف ألا ترغب لا أن تمتنع فقط"],
  ['L14', 10, 13, "السياق: سهر ووحدة وغياب الزوجة، اعرف مواقفك لتلاحظ تقدمك فيها"],
  ['L14', 14, 19, "احتقرت عشرة أيام فوقعت كل يوم: «مدمن أو غير مدمن» مدخل للشيطان"],
  ['L14', 20, 31, "أخاف من الوقوع حتى أقع: الخوف الزائد يشل كطالب مرعوب من المراقب"],
  ['L14', 32, 43, "هل كل ذنب ينزل بعده بلاء؟ الذنوب سبب من أسباب، والأنبياء أشد الناس بلاء"],
  ['L14', 44, 52, "خوف المصيبة بعد كل مشاهدة يفقدك اتزانك، وإن لم تنزل تماديت أو سخطت على الله"],
  ['L14', 53, 56, "أخجل أن أدعو الله بعد الذنب: هذا اعتماد على عملك لا على فضل الله"],
  ['L14', 57, 58, "انشغلت فنسيت الأمر، ثم وقعت حين فرغت: «لا بأس بمرة»"],
  ['L14', 59, 61, "هل الرغبة في المشاهدة طبيعية؟ حب النساء فطرة تُهذب ولا تُلغى"],
  ['L14', 63, 64, "هل المعاصي تمنع إجابة الدعاء؟"],
  ['L14', 65, 67, "لا أركز في المذاكرة وأنتظر أعراض الانسحاب: لضعف التركيز مئة سبب"],
  ['L14', 68, 70, "تركتها من أجل خطوبة ثم عدت: الدافع الخارجي مؤقت"],
  ['L14', 70, 73, "«لن تضرني مرة، أنا ثابت منذ مدة»: المرة تزيد التعلق، والثبات نعمة تُشكر"],
  ['L14', 74, 76, "قلّت رغبتي بعد الترك وأخاف على رجولتي فأشاهد لأطمئن"],
  ['L14', 83, 84, "هل الثغرات تنتهي؟ وكيف أبدأ في تحديدها؟"],
  ['L15', 7, 8, "أمسك نفسي بالقوة وأعد الأيام ثم أنفجر فجأة"],
  ['L15', 9, 13, "متى ينفع القطع مرة واحدة؟ التعلق بفتاة وحظرها، وقصة قاتل المئة وترك البيئة"],
  ['L15', 14, 19, "لماذا لا ينجح ترك الإباحية بقرار مفاجئ؟ بيئة لا تُعتزل وغريزة لا تُلغى"],
  ['L15', 20, 22, "أن تُغلب غير أن تسمح لنفسك بالوقوع، والثبات أن تقوم فورًا"],
  ['L15', 23, 26, "تسعون يومًا بلا وقوع لا تعني التعافي: مؤشرات أخرى مثل وقت أقل ومحتوى أخف"],
  ['L15', 27, 28, "تب واعزم في كل مرة، فالعزم المتكرر جزء من التعافي"],
  ['L15', 30, 31, "تنام محبطًا بعد الوقوع وتترك مذاكرتك؟ اغتسل وصل وأكمل يومك"],
  ['L15', 33, 34, "أشاهد دون استمتاع، أو أغلق بعد دقيقة: هذا تغير داخلي مهم"],
  ['L15', 35, 37, "«صبرت شهرًا فأكافئ نفسي بالمشاهدة»: شكر الثبات بالاستمرار لا بالمعصية"],
  ['L15', 38, 41, "احترم نفسك فتصونها: من يسب نفسه يستسلم، ومثال الذهب في القمامة"],
  ['L15', 43, 49, "«أشاهد ثم أصلي فالحسنات يذهبن السيئات»: حسبة مع الله وعجب بالطاعة أخطر من الذنب"],
  ['L15', 50, 60, "طاعتك فضل من الله عليك لا دين لك عنده، و«ليس بأمانيكم»"],
  ['L15', 65, 66, "الإباحية تشوه نظرتك إلى النساء، فلا تقبل أن تعبث بعقلك"],
  ['L15', 72, 76, "املأ الفراغ الروحي بالقرآن، ولا تجمع على المعصية كسلًا وإحباطًا"],
  ['L16', 2, 9, "أتمنى أن أكره الإباحية فجأة: التغيير لا يأتي بضغطة زر، والتنقل بين الحلول يضيعك"],
  ['L16', 10, 11, "السؤال الذهبي بعد الوقوع: كيف كانت أفضل من التي قبلها؟"],
  ['L16', 12, 17, "لا تجعل الترك هدفك بل تغيير تفكيرك، كفريق يلعب جيدًا فيأتي الفوز"],
  ['L16', 17, 25, "تطلب مئة يوم مرة واحدة كفريق ضعيف يطمع في البطولة، أو أوراد لا تطيقها: تدرج"],
  ['L16', 29, 30, "الإباحية تمثيل لا علاقة له بالجنس الحقيقي، والإثارة لا تعني حتمية الوقوع"],
  ['L16', 30, 38, "أريد خطوات عملية محددة: لا وصفة كدليل الغسالة، الخطوة أن تفهم كيف خدعت نفسك"],
  ['L16', 45, 49, "لا أبذل جهدًا وأجد اللقاءات مملة: العلاج ليس حبة دواء"],
  ['L16', 50, 51, "أكون بخير في الغربة وأنتكس حين أعود إلى البيت"],
  ['L16', 53, 58, "أفكاري كقرد يقفز في رأسي ولا أتحكم فيها: الوصف نفسه يعطيك عذرًا"],
  ['L16', 59, 66, "«كيف أسيطر على نفسي؟»: نفسك هي أنت، فاسأل كيف أمتنع لا كيف أمنعها"],
  ['L16', 67, 71, "«لا أقدر أن أترك المعصية»: الترك في قدرتك، والعذر يكون في الأوامر الشاقة"],
  ['L16', 72, 75, "«نفسك إن لم تشغلها بالحق شغلتك بالباطل»: ما معنى النفس هنا؟"],
  ['L17', 12, 14, "«أشاهد هذه المرة فأنا أتعالج على أي حال»: استسهال الوقوع ثغرة"],
  ['L17', 14, 22, "أشعر بالقرف حين أعود بعد انقطاع: فطرة سليمة، وقصة جريج ووجوه المومسات"],
  ['L17', 24, 33, "حجب الإنترنت وعد الأيام وبيع الهاتف كبت كقدر مغلق يغلي، والاستسهال خطأ أيضًا"],
  ['L17', 33, 36, "المثيرات واحدة للجميع، فلماذا توقعك أنت؟ قناعتك هي النار"],
  ['L17', 40, 45, "«متى أتخلص منها نهائيًا؟»: لا نقطة نهاية قبل الموت، كأندية كبيرة هبطت"],
  ['L17', 51, 57, "كم يأخذ الترك؟ كالمدخن الذي حاول سنين، وفائدة الجماعة أن تسرع"],
  ['L17', 59, 65, "ركز أولًا على ما بنيته ثم على العيوب، كتجهيز شقة: الأساس قبل الستائر"],
  ['L18', 8, 11, "أحلام ووساوس وومضات جنسية بعد الترك: لا تحاسب عليها، بل على الاسترسال"],
  ['L18', 12, 17, "شهوتي قلت فأشاهد لأتأكد أني سليم: الاستثارة الدائمة ليست طبيعية"],
  ['L18', 18, 19, "الفراغ بعد ترك الإباحية ثمن تتحمله، ولو بترفيه حلال"],
  ['L18', 20, 28, "«الله غاضب عليّ وأنا غير مقبول»: كيف أكره الذنب ولا أكره نفسي وأنا المسؤول؟"],
  ['L18', 29, 36, "«لا أقدر أن أتحكم»: تنقصك مهارة تُتعلم لا قدرة، وأخرج نفسك من الصورة لتعود سريعًا"],
  ['L18', 38, 46, "«الحقوني سأسقط»: الذعر من السقوط ومن عودة العداد إلى الصفر هو ما يسقطك"],
  ['L18', 49, 50, "جاءتني فكرة شاذة أو عن المحارم: وسوسة لا تعني أنك سيئ"],
  ['L18', 51, 56, "هل يتعافى الدماغ بالانقطاع تسعين يومًا؟ العلاج فكري، فاسمع وراجع نفسك"],
  ['L18', 59, 71, "هل أتزوج قبل أن أتعافى؟ نعم إلا في حالات خاصة، والحياة أقصر من الانتظار"],
  ['L19', 6, 7, "طال ثباتي فتهاونت بمقاطع خفيفة حتى وقعت: الاطمئنان إلى النفس"],
  ['L19', 10, 13, "وقوعي زاد وأشعر أني أتراجع: مؤشر واحد لا يكفي، وعدم رؤية التقدم أكبر ثغرة"],
  ['L19', 16, 19, "الفرق بين التوقف والتعافي: توقفت لسفر أو عمرة وما زلت تتمنى لو كانت حلالًا"],
  ['L19', 20, 28, "لو كانت حلالًا بممثلة واحدة لمللت: الإباحية تغذي التنوع لا الجنس، فليست بديل الزواج"],
  ['L19', 37, 37, "هل إثارة الشهوة في الخطوبة تؤثر على التعافي؟ لا"],
  ['L19', 39, 48, "أخاف من أعراض الانسحاب كالاكتئاب والأرق: مقارنتها بالهيروين خطأ"],
  ['L19', 48, 60, "كلام الدوبامين يقال عن السكر والهاتف أيضًا: الإباحية مشكلة أخلاقية لا مرض يحتاج مصحة أو دواء"],
  ['L19', 62, 73, "ضيقك بعد الترك ليس بالضرورة انسحابًا: التركيز عليه يضخمه، وللضيق أسباب كثيرة"],
  ['L20', 10, 16, "«اليوم أو الأسبوع فسد»: عش يومك، فكل غض بصر يُحسب بمثقال ذرة"],
  ['L20', 17, 27, "تظن أنك تملك أمر نفسك؟ أنت مسؤول لكن لا تتوب إلا بإذن الله"],
  ['L20', 31, 34, "هل أشغل نفسي طوال اليوم حتى لا أقع؟ الإرهاق الشديد يوقع كالفراغ"],
  ['L20', 35, 37, "تشعر أن الدنيا انهدمت بعد الوقوع: هذا ليس تقوى، اندم دون أن تهدم نفسك"],
  ['L20', 40, 43, "حلقة مفرغة وجرعة تزيد حتى المحادثات والتحرش والدعارة"],
  ['L20', 44, 50, "الفرق بين الإباحية والزواج: تنوع لا ينتهي وطمع مقابل قناعة، و«ادخل وانظر ما الجديد»"],
  ['L20', 51, 53, "هل أحتاج دواءً نفسيًا أو تجديد الدافع؟"],
  ['L20', 55, 60, "ضع خمسة مؤشرات لتقدمك، منها هل تتذكر وقعاتك بلذة أم بكره؟"],
  ['L20', 62, 62, "«غير متزوج» كقلة المال: لا تبيح السرقة ولا الإباحية"],
  ['L21', 4, 6, "لا أحد يتغير رغمًا عنه لأجل أمه أو زوجته: احسب ثمن الترك وقرر بنفسك"],
  ['L21', 19, 25, "هل ترك جلد الذات يميت الضمير؟ الشعور بالذنب غير احتقار النفس"],
  ['L21', 26, 27, "تتزوج أم تنتظر تسعين يومًا نظيفة؟ تعاف وأنت متزوج"],
  ['L21', 28, 30, "الشهوة إذا صبرت عليها تزول: المشي والعمل والدراجة حتى تهدأ"],
  ['L21', 30, 39, "«سأقع في النهاية أو سأنفجر لو صبرت»: التأخير يقلل الوقعات كطفل يطلب كعكة قبل الغداء"],
  ['L21', 42, 45, "الكبت غير العلاج: مقاومة بلا تغيير أفكار تنفجر، وأفكار بلا مقاومة تفلت"],
  ['L21', 47, 50, "أستبدل الإباحية بالعادة السرية أو الخيال؟ تبقى في الدائرة نفسها كيوم مفتوح في الحمية"],
  ['L21', 52, 53, "لا أنام إلا بالعادة السرية: أرق أيام خير من مشكلة طويلة"],
  ['L22', 2, 7, "كثيرون توقفوا سنة ثم عادوا: التعافي استغناء من الداخل لا مجرد توقف"],
  ['L22', 7, 10, "هل تبقى المجاهدة صعبة مدى العمر؟ تنخفض من عشر درجات إلى درجة"],
  ['L22', 11, 16, "أحاول منذ خمس سنين بلا تحسن وأريد نتيجة أسرع: احترم سنة التدرج، قصة المتدرب"],
  ['L22', 21, 24, "«أقاوم لكن أقع»: كلمة «لكن» تلغي تقدمك، وسد ثغرة واحدة تقدم حقيقي"],
  ['L22', 25, 30, "هل آخذ دواءً يقلل الشهوة؟ يخفض الحرارة ولا يعالج المرض، كحقن التخسيس"],
  ['L22', 31, 35, "قل «أقع لكن أقاوم»، واسأل كيف تحسنت فتفسد على الشيطان خطة اليأس"],
  ['L22', 36, 43, "زيادة الصلاة والصيام والقرآن تقلل المعاصي وحدها، وكل وقوع متعمد يترك أثرًا"],
  ['L22', 44, 45, "ذنوبي كثيرة وسأدخل النار: الاستغفار كلما تكرر الذنب"],
  ['L22', 49, 51, "لا تقس تقدمك بمؤشر واحد، كقياس الجنيه بعملات كثيرة"],
  ['L22', 52, 55, "متى أحتاج جلسات فردية مع متخصص؟"],
  ['L23', 7, 10, "«هلكت وسينتقم الله مني»: سوء ظن بالله وجلد ذات يضعفانك"],
  ['L23', 10, 13, "وقعت بعد الصلاة مباشرة، فهل صلاتي غير مقبولة؟ رغم الوقوع وفقك الله للصلاة"],
  ['L23', 14, 21, "الله ليس متربصًا بك وهو أرحم من الأم: حسن الظن يورث الحياء لا التهاون"],
  ['L23', 25, 27, "أخاف أن أسمع الكورس وأنا ما زلت أقع: صُنع ليساعدك وأنت تقع"],
  ['L23', 28, 34, "«أشاهد لأن شهوتي عالية»: اكتمال الرجولة يجعلك تأنف من الإباحية"],
  ['L23', 35, 38, "كيف أصبر؟ العفة بناء تدريجي، والاستثارة الدائمة من آثار التعلق"],
  ['L23', 39, 40, "حين أقع أسارع لمشاهدة أكبر قدر قبل أن أعود لضبط نفسي"],
  ['L23', 41, 51, "«لا بد أن أترك»: الإلزام يقسمك شخصين فينفجر المكبوت"],
  ['L23', 52, 58, "قل «أريد أن أترك» لا «مجبر»: تترك باختيارك لله ولعقلك ولمصلحتك"],
  ['L24', 4, 8, "توقفت لانشغالك أو بتطبيقات الحجب وكلمات المرور: منع يعود بعده الوقوع"],
  ['L24', 9, 12, "هل أحتاج رفيقًا يتابعني كل يوم ويمنعني؟"],
  ['L24', 12, 20, "أدوية الطبيب النفسي والحقن توقف العرض ثم يعود: القناعات تسعون بالمئة من العلاج"],
  ['L24', 22, 27, "كيف أصبر على الطريق الطويل؟ علامات المسافة، وقارن وقعاتك ببعضها"],
  ['L24', 28, 32, "أنتظر معجزة أو لحظة أستيقظ فيها وقد تركتها كقصة الفضيل بن عياض"],
  ['L24', 33, 38, "حتى تحريم الخمر جاء بالتدريج، ووراء كل توبة مفاجئة رحلة طويلة"],
  ['L24', 39, 41, "لا تقارن بدايتك بنهاية غيرك، والمهم أن تموت على الطريق"],
  ['L24', 42, 47, "الهداية تأتي خطوة خطوة كما جاء الضلال: خذ بالأسباب بعد كل وقعة"],
  ['L24', 56, 58, "تراجعت دراستي بسبب الإباحية: لا تدعها تتحكم في حياتك، فالدراسة جزء من المقاومة"],
  ['L25', 10, 12, "الصدقة والدعاء والتضرع: ادع الله أن يفهمك ولا تعتمد على نفسك"],
  ['L25', 13, 14, "أمل من سماع اللقاءات وأعود عند الملل: ربع ساعة يوميًا توفر مقاومة شاقة"],
  ['L25', 16, 18, "«لا بأس هذه المرة ما دمت أتعافى وأتعالج»: تسويف التعافي"],
  ['L25', 19, 23, "أعرف كل هذا الكلام وما زلت أقع: العبرة أن تلتقط الخطأ في نفسك"],
  ['L25', 26, 38, "هل أترك منع النفس لأنه ليس تعافيًا؟ لا، هو أداة لازمة كالدواء مع التدفئة"],
  ['L25', 39, 43, "المتقي قد يقع لكنه لا يصر: أمسك نفسك سريعًا حتى في وسط الوقوع"],
  ['L25', 46, 52, "كل وقعة متعمدة تثبت الجذور كشجرة تؤجل قلعها، والله يحب أن يراك تحاول"],
  ['L25', 56, 58, "العفة تجلب العفة، وامرأة أرسلت له صورًا فحظرها"],
  ['L26', 11, 22, "لو كانت المشكلة إدمانًا فقط لكفى تقليلها كالسكر والألعاب ووسائل التواصل"],
  ['L26', 23, 29, "نتركها لأنها حرام أولًا ثم لأنها غير أخلاقية، لا لأجل الدوبامين"],
  ['L26', 30, 35, "الزواج مسؤولية وبيت، والإباحية متعة مجانية تهدم الأسرة والمجتمع"],
  ['L26', 37, 38, "الصلاة أهم من ترك الإباحية وهي من أركان التعافي وتعين عليه"],
  ['L26', 41, 48, "أقضي ساعات أبحث عن الأمتع ومحتوى أشد: لا يوجد أمتع شيء"],
  ['L26', 49, 52, "تشاهد لتهدأ الرغبة فتكبر، كوسواس الوضوء كلما أطعته زاد"],
  ['L26', 56, 60, "«حرام لكنه بسيط والله يغفر»: الأمن من العقوبة، وحديث القبرين"],
  ['L26', 61, 64, "لا تطمئن لأن غيرك أسوأ: قصة الشملة وذنوب نراها صغيرة"],
  ['L26', 65, 65, "زواجي قريب ووقعت بعد مئة يوم"],
  ['L26', 67, 68, "هل علاقة قديمة أو خطوبة فُسخت أو صدمة هي سبب وقوعي؟ عالج السلوك ولا تركز كثيرًا على سببه"],
  ['L26', 70, 70, "مكتئب، هل أذهب إلى طبيب نفسي؟"],
  ['L27', 3, 10, "محبط لأني رجعت إلى الصفر: لا توجد لحظة خلاص نهائي، كمن يريد ألا يصاب بالبرد أبدًا"],
  ['L27', 14, 15, "كم مدة البرنامج؟ ولماذا لا أسمع كل شيء بسرعة؟"],
  ['L27', 22, 23, "الإباحية ليست ضرورية لتحسين المزاج، كمن يأخذ مخدرًا لصداع بسيط"],
  ['L27', 24, 26, "غيّرت عادة فقلّ وقوعي، لكن ما المبرر الذي كنت تقنع به نفسك؟"],
  ['L27', 28, 35, "الرغبة في النساء من خلقتك أما المشاهدة فسلوك عارض: الحاسوب والفيروس"],
  ['L27', 36, 47, "هل أستسهل الوقوع إن احترمت نفسي؟ من يعرف قيمته لا يرضى بما لا يليق به"],
  ['L27', 47, 52, "الندم مطلوب: الوسط بين تخدير الضمير واحتقار النفس"],
  ['L27', 56, 56, "«غاب عقلي ووقعت رغم ثباتي»: قل أنا لا عقلي"],
  ['L27', 57, 61, "زفافي قريب وأخاف أثر الإباحية على ليلة الدخلة وزواجي"],
  ['L27', 62, 63, "أقع بعد القهوة أو النادي، هل أمتنع عنهما؟ ابحث عن المبرر"],
  ['L27', 63, 65, "هل أعتزل الناس وفيسبوك حتى أتعافى؟ تعاف وأنت تعيش حياتك"],
  ['L28', 2, 6, "من أين أبدأ؟ ربع ساعة يوميًا، والتخويف بأضرار الإباحية لا يعالج"],
  ['L28', 8, 13, "الوقوع عرض كالحرارة، ولا تحتاج همة خارقة بل أن تفهم سبب تعلقك"],
  ['L28', 14, 27, "من أين آتي بالصبر؟ كمن يتمرن ولا يرى عضلاته: راقب المؤشرات الصغيرة"],
  ['L28', 36, 50, "«أقع الآن وأتوب بعدها»: للتوبة شروط، والاستهانة ذنب آخر، وتوبة الثلاثة تأخرت خمسين يومًا"],
  ['L28', 51, 56, "الرعب من عقوبة الله بعد الوقوع: وسط بين الجزع والاستهانة"],
  ['L28', 59, 64, "أريد حيلة تمنعني حين أعمل وحدي تحت ضغط: لا حيلة، والفكرة تلح لأنك تعطيها أملًا، فما مبررك؟"],
  ['L29', 3, 7, "«لا فائدة مني» بعد كل وقوع: كمن يترك النادي بعد أسبوعين، والمناعة لم تكتمل"],
  ['L29', 11, 15, "الاشمئزاز من العري علامة صحة وليس كرهًا للنساء"],
  ['L29', 15, 25, "«الإباحية أهون من الزنا وتحميني منه»: هي تقرب منه خطوة خطوة وتسحب الإيمان"],
  ['L29', 27, 28, "صرت أدرك أني سأقع قبل الوقوع: الوعي تقدم"],
  ['L29', 29, 38, "«أترك الإباحية أولًا ثم أذاكر وأتزوج وأتدين»: لا توقف حياتك، عالجها بالتوازي"],
  ['L29', 39, 51, "«الإباحية سبب فشلي واكتئابي وضعفي الجنسي»: عامل بين عوامل، ولوم يهرب من المسؤولية"],
  ['L29', 52, 53, "أريد دخول مصحة لأترك الإباحية: المصحات لمدمني المخدرات، فتحمل مسؤولية نفسك"],
  ['L29', 57, 59, "سرعة القذف والخوف من الفشل ليلة الدخلة: أمر شائع والجنس يُتعلم"],
  ['L30', 11, 15, "لا أستطيع الزواج: فقراء الصحابة و«وليستعفف الذين لا يجدون نكاحًا»"],
  ['L30', 18, 22, "لم أتقدم رغم السنين: التفكير بخيارين كسل، ومقاومتك نفسها تقدم"],
  ['L30', 24, 25, "لا تنعزل مكتئبًا بعد الوقعة: الذئب يأكل الشاة القاصية"],
  ['L30', 27, 34, "«لماذا أقاوم وأنا سأقع في النهاية؟»: كل ساعة صبر مكسب، والنصر صبر ساعة"],
  ['L30', 35, 42, "أشاهد لأتخلص من إلحاح الفكرة: كامرأة تستسلم للمراود فيعود أجرأ"],
  ['L30', 43, 46, "ماذا أفعل حين يلح الشيطان؟ وهل الوقوع مرة بعد صبر أسوأ من كل يوم؟"],
  ['L30', 47, 50, "أصبر شهرًا ونصفًا ثم أقع بنهم شديد: أطفئ النار تحت القدر لا أن تضغط الغطاء"],
  ['L30', 50, 56, "تعبت واستسلمت من كثرة الوقوع: المحاولة مستمرة كالرياضة، حتى بعد الزواج"],
  ['L31', 4, 7, "الصبر على الشهوة هو اختبار الدنيا، ورؤية التقدم هي ما يصبرك"],
  ['L31', 12, 21, "«مسارات المخ لا تموت وستبقى مدمنًا»: لماذا لم يعد الصحابة إلى الخمر؟"],
  ['L31', 22, 34, "هل أنا مجبر بسبب أعصاب مخي؟ لا تقبل هذا العذر من متحرش، ولديك مسارات تمنع أيضًا"],
  ['L31', 35, 41, "قناعاتك تحرك المسارات لا العكس: من انقطع في الجيش أو السجن ثم عاد"],
  ['L32', 2, 6, "لا معنى لقول «متعاف منذ ثلاثة أيام»: التعافي تغير داخلي يُبنى طوبة طوبة"],
  ['L32', 9, 15, "«لن أكون وليًا وكل ابن آدم خطاء»: الانهزامية رضا بالنقص، والمثالية احتقار له"],
  ['L32', 16, 24, "كيف أقبل ضعفي دون أن أرضى بالذنب؟ «ذنب يعتاده الفينة بعد الفينة» عزاء بعد الوقوع لا إذن قبله"],
  ['L32', 25, 35, "الذنوب درجات والتكرار درجات: لست معصومًا، لكن لماذا كل يوم ساعة؟"],
  ['L32', 36, 40, "هل أقرر الوقوع يومًا بعد يوم؟ ومن تعب من جلد الذات فاستسلم وتعايش مع الذنب"],
  ['L32', 44, 47, "التخويف المبالغ فيه من أضرار الإباحية والعادة السرية يسبب الوسوسة"],
  ['L32', 47, 50, "هل أظلم زوجتي إن تزوجت وأنا أشاهد؟ الزواج يعين على العفة"],
  ['L32', 53, 54, "إذا بدأت لا أستطيع إيقاف نفسي: لكنك تتوقف إن دخل عليك أحد"],
];

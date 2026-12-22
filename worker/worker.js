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
const TOC_DAY_MAX = 12;      // حد يومي تقريبي للتجربة (في ذاكرة الخادم)، كي لا تستهلك رصيد بحث الزوار المجاني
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
  ['c01', 1, 1, "هل البرنامج للعزاب فقط؟ لا، هو لكل محتاج إلى المساعدة، متزوجًا كان أو غير متزوج"],
  ['c01', 6, 7, "كيف أستفيد من الكورس؟ تفاعل واكتب وأعد سماع التسجيل مرات، فكل مرة تضيف جديدًا"],
  ['c01', 7, 9, "«هذا الكلام أعرفه من قبل»: ركز على الجديد وعلى كيف ينطبق عليك أنت شخصيًا"],
  ['c01', 9, 13, "خذ الفكرة مجردة كتجربة في معمل، ولا تجادل في حجم البرتقالتين والكلام عن عددهما"],
  ['c01', 13, 14, "هل ينفع الكورس للعادة السرية والشذوذ والتحرش والفيتش؟ نعم، ينطبق على معظم المشكلات الجنسية"],
  ['c01', 17, 21, "هل أشفى فلا أقع أبدًا ولا تخطر ببالي؟ لا، هي مشكلة ديناميكية لا استاتيكية والنفس متقلبة"],
  ['c01', 19, 20, "كان النبي ﷺ يدعو «ثبت قلبي على دينك»: فكيف تظن أنك ستصير معصومًا من الإباحية؟"],
  ['c01', 21, 26, "«لا أسرق ولا أقتل، فلماذا أقع في هذا؟»: لا تقارنه بغيره من الذنوب، فباعثه غريزة أعمق فيك"],
  ['c01', 22, 22, "حديث «كُتب على ابن آدم حظه من الزنا»: لم يُقل مثله في القتل أو السرقة، فهذا الذنب متفرد"],
  ['c01', 23, 26, "الشهوة الجنسية غريزة خُلقت فيك لا تتعلمها، كالبطة تسبح والرضيع يبحث عن اللبن"],
  ['c01', 25, 25, "«أنا مؤدب ومن بيئة محافظة، فمن أين الشهوة؟»: غريزة خُلقت فيك، كمن رُبي معزولًا ثم احتلم"],
  ['c01', 26, 28, "بيئتنا أكثر بيئة محفزة على الإباحية: إنترنت وشارع وتلفاز، كساكن بين مروجي المخدرات"],
  ['c01', 29, 29, "قصة قاتل المئة الذي أُمر بترك أرض السوء: البيئة أساسية جدًا في دفعك إلى السلوك"],
  ['c01', 30, 30, "استأذن بعض الصحابة في الاختصاء من تعب الغريزة وحدها، فكيف وقد اجتمعت مع البيئة الآن؟"],
  ['c01', 31, 31, "«أريد يومًا أكون فيه محصنًا ضد الشهوات»: حلم بريء جدًا، فتعرضك للإغراء طبيعي ما دمت رجلًا"],
  ['c01', 32, 35, "الإباحية كنزلة البرد: لا أحد محصن منها، لكن شدة الإصابة تختلف حسب مناعتك"],
  ['c01', 35, 36, "ما معنى التعافي إذن؟ أن تتحسن استجابتك للمثير، كمن يعطس عطستين ويخف، فتصرف الخاطرة سريعًا"],
  ['c01', 37, 38, "متى أنتهي من هذه المشكلة؟ ستظل تجاهد طول عمرك، فلا تغفل ولا ترخِ دفاعاتك"],
  ['c01', 40, 40, "«تركت الإباحية لكني أشاهد جيم أوف ثرونز»: لا تذهب إلى بيئة موبوءة ثم تشكو المرض"],
  ['c01', 42, 46, "المذاكرة لا تضمن النجاح والسعي ليس وحده سبب الرزق: عوامل كثيرة تصنع النتيجة"],
  ['c01', 46, 48, "ما السبب الذي يجعلني أشاهد؟ ليس واحدًا، فالمشكلة نظامية لا خطية: خلاط عوامل جسدية ونفسية"],
  ['c01', 50, 53, "«أشاهد رغمًا عني لأني مدمن»: لن تقبل هذا العذر من لص سرقك أو من متحرش بأختك"],
  ['c01', 53, 55, "هل الإباحية إدمان؟ ليست إدمانًا فقط، فهو موجود علميًا لكنه عامل صغير جدًا بين عوامل كثيرة"],
  ['c01', 55, 56, "المدمن ليس كالمجنون فاقد العقل: إدمانك لا يعني أنك مغيب أو غير مسؤول عن سلوكك"],
  ['c01', 56, 57, "من 40 إلى 60% من متعافي المخدرات يعودون خلال سنة: فالإدمان ليس العامل الوحيد"],
  ['c01', 57, 59, "لا تحركك الغريزة وحدها كالحيوان: لا تفعل شيئًا إلا وأنت مقتنع به بشكل ما"],
  ['c01', 59, 60, "كيف أعالج المشكلة نفسيًا؟ بسد الثغرات الفكرية التي يدخل منها الشيطان"],
  ['c01', 61, 61, "«الزواج صار غاليًا» و«أنا متضايق ولا شيء يسليني»: ثغرات يدخل منها الشيطان ليقنعك بالمشاهدة"],
  ['c01', 61, 61, "«حاولت كثيرًا» و«لست متزوجًا» و«أفعلها ثم أتوب»: منافذ يفتحها الشيطان ويقنعك بها"],
  ['c01', 62, 63, "«رددت على حجة الشيطان، فهل شُفيت؟» لا، سيأتيك بغيرها مثل «كل الناس تخطئ»"],
  ['c01', 63, 64, "«انتكستُ بعد فترة من الترك»: الانتكاس الحقيقي نادر، بل وقعت من ثغرة أخرى لم تسدها"],
  ['c01', 64, 64, "«أشاهد منذ سنوات طويلة»: كلما طالت المدة فتح الشيطان عليك ثغرات أكثر تحتاج إلى سدها"],
  ['c01', 65, 66, "لماذا يسوء حالي كل مرة؟ كل وقعة أعمق مما قبلها، ولا تعود بعدها إلى مستواك السابق"],
  ['c01', 66, 67, "هل يكون التعافي صعودًا بلا وقوع؟ لا، كما نزلت تصعد: تسد ثغرة ثم تقع من أخرى"],
  ['c01', 68, 69, "تمرين مؤشرات التحسن «كي بي آي»: اكتب المواقف التي إن حدثت عرفت أنك تتعافى رغم الوقوع"],
  ['c01', 70, 73, "ما زلت أقع، فهل أتحسن؟ نعم إن قصرت المدة أو تباعدت الوقعات أو مر الضيق بلا مشاهدة"],
  ['c01', 73, 74, "هل المشكلة في الجسم؟ العوامل الجسدية دورها محدود، والنظام النفسي أقوى منها بكثير"],
  ['c01', 79, 79, "التعامل مع الشهوة إدارة أزمة لا إنهاء لها: لن تعتزل بيئتك ولن تقهر غريزتك"],
  ['c02', 3, 4, "هل ينجو أحد من هذا الذنب؟ لا أحد معصوم، فالزنا درجات: زنا العين النظر والأذن الاستماع"],
  ['c02', 8, 9, "«إما أني شُفيت أو ما زلت أشاهد»: لا تحسبها أبيض وأسود، فلن تتقدم إلا خطوة خطوة"],
  ['c02', 9, 9, "تمرين أسبوعي: اسأل نفسك كل أسبوع في أي شيء تقدمت وما الذي تحسن، لتقدّر الصغير"],
  ['c02', 10, 11, "«أنا بشر ولست معصومًا»: لذلك احفظ نفسك ولا تتركها للبيئة السيئة ثم تقول وقعت"],
  ['c02', 12, 12, "هل تفيدني مشاركة تجربتي مع غيري؟ نعم، تحس أنك لست وحدك، فتدعم غيرك ويدعمك"],
  ['c02', 12, 12, "هل أضع ضوابط لتعاملي مع الجنس الآخر؟ نعم، هي أمر مهم جدًا بلا شك"],
  ['c02', 14, 15, "لماذا أشاهد وأنا أعرف أنها مؤذية؟ لأنك لا تقع إلا وأنت مقتنع بمبرر ما"],
  ['c02', 15, 16, "ما التشوهات المعرفية؟ أفكار غير منطقية تقنع بها نفسك لتبرر الوقوع في الإباحية"],
  ['c02', 16, 17, "هناك خمسة تشوهات كبرى شائعة: التقطها وأنت تفكر بها، فيصير الوقوع نادرًا وعابرًا"],
  ['c02', 19, 22, "تشوه التنبؤ: تتخيل أن الزمن واقف، كطفل يبكي يريد اللعبة الآن ولا يفهم معنى الغد"],
  ['c02', 22, 30, "«الإباحية تطبطب عليّ، ودونها أظل متضايقًا مخنوقًا أشعر بالملل»: مزاجك سيتغير حتمًا ولا يثبت"],
  ['c02', 27, 29, "«لا يغير مزاجي إلا الإباحية»: نفسك كخلية نحل، تؤثر فيها عشرات العوامل كالأفكار والصحة والصحبة"],
  ['c02', 30, 31, "قصة من قال لمعالجه «أنا مكتئب منذ 16 سنة»: أحتى وأنت نائم؟ الشعور يتبدل ولا يدوم"],
  ['c02', 32, 34, "«رأيت امرأة في الشارع فاستُثرت ولن أهدأ حتى أشاهد»: الاستثارة لا تدوم وستنساها"],
  ['c02', 35, 36, "«أظل مستثارًا يومين كاملين»: السبب أنك تواصل التفكير فيها، لا أنك رأيت امرأة"],
  ['c02', 37, 41, "«لا أستطيع النوم إلا بعد المشاهدة أو العادة السرية»: ستسهر اليوم ثم يقل السهر كل ليلة"],
  ['c02', 39, 39, "أن تنظر تحت قدميك فقط: تظن حالك الآن سيدوم، ولا تستوعب أن الزمن يتحرك ويتغير"],
  ['c02', 41, 42, "«لا أذاكر ولا أعمل ولا أركز إلا بعد تفريغ شهوتي»: التشتت يقل تدريجيًا إن استغنيت"],
  ['c02', 42, 43, "هل لترك الإباحية أعراض انسحاب كالصداع؟ ضعيفة جدًا مقارنة بالمواد المخدرة، وهي مؤقتة أيضًا"],
  ['c02', 48, 49, "تشوه المثالية: إما ملابسي وأولادي ومالي على أكمل وجه وإما لا قيمة لشيء"],
  ['c02', 50, 50, "ماذا أفعل وأنا متضايق أو أشعر بالملل؟ نم أو كُل أو العب أو قابل صديقًا، فالمزاج يتغير"],
  ['c02', 51, 52, "«أذهب إليها غصبًا عني»: كف عن هذا التعبير الضار، أنت تذهب بإرادتك ولديك مبررات قوية"],
  ['c02', 51, 55, "«الإباحية أقوى ما يخرجني من الضيق وغيرها بلا قيمة»: هذا تفكير بالأبيض والأسود"],
  ['c02', 56, 59, "لماذا كانت تكفيني خمس دقائق وصرت أشاهد ساعات؟ لأنك تطلب الأكثر والأجد بلا نهاية"],
  ['c02', 59, 62, "«الإباحية أمتع شيء»: لا توجد متعة مطلقة، فغيرك يراها لعب أطفال ويطلب الزنا والمخدرات"],
  ['c02', 62, 63, "«صرت أشترط فتيات وتصويرًا بمواصفات معينة»: طلب الأمتع يبتلعك كالثقب الأسود"],
  ['c02', 64, 65, "«مجرد مقطع وليس من الكبائر»: الشيطان يريدك أن تذوق فقط، لأنها ستعجبك وتطلب أكثر"],
  ['c02', 65, 66, "إلى أين يصل طلب الأكثر؟ زحليقة من مقطع إلى محادثة فلقاء، حتى الكبائر وما بعدها"],
  ['c02', 66, 67, "كيف ينحرف شخص متدين محترم؟ لا يتغير فجأة بل خطوة خطوة، والشيطان لا يستعجل"],
  ['c02', 68, 69, "طبيب أو مهندس محترم له أسرة يُحبس بتهمة التحرش: أصله عقلية «أريد أكثر وأمتع»"],
  ['c02', 71, 73, "كيف أتعامل مع المتعة وهي بلا نهاية؟ بالقناعة والوقوف عند مستوى لا أتعداه"],
  ['c02', 74, 74, "لماذا يشاهد المتزوجون الإباحية أيضًا؟ من لا يقنع بزوجته يظل يبحث عن الأجمل"],
  ['c02', 74, 75, "«سأتوقف حين أتزوج»: كان غيرك أشطر، فمن يبحث عن المتعة المثالية لن يجدها في الزواج أيضًا"],
  ['c02', 76, 76, "هل تكفيني زوجة واحدة وعلى الإنترنت ملايين النساء؟ لا، ما دامت عقليتك طلب الأمتع دائمًا"],
  ['c02', 76, 76, "هل أؤجل الزواج حتى أترك الإباحية؟ لا، تزوج فهو يعفك ويساعدك، لكنه لا يكفي وحده"],
  ['c02', 77, 77, "«زوجتي لا تكفيني ولا تهتم بنفسها»: هذا وارد، لكن المشكلة عندك أنت أكثر"],
  ['c02', 77, 80, "ما دمت سأقف حتمًا عند قدر من المتعة، فأين أقف؟ عند الحد الذي عيّنه الله من البداية"],
  ['c02', 80, 80, "وقعت عيني على مشهد بالخطأ: لا تنظر ثانية، والآية تأمر بغض البصر وحفظ الفرج"],
  ['c02', 80, 81, "«أنا متضايق وسأستمتع حتى أشبع»: المتعة لا آخر لها، فضع أنت الحد الذي تقف عنده"],
  ['c02', 82, 82, "«إن لم أشاهد فلن أنام أو أركز كما يجب»: ليس لازمًا أن يكون مثاليًا، وستتحسن مع الوقت"],
  ['c02', 91, 91, "الشهوة كالأكل: من يترك نفسه لها لا يشبع أبدًا، فلا بد من حد تقف عنده"],
  ['c03', 1, 2, "الإباحية والعادة السرية والتحرش والشذوذ: تشترك في معظم المبررات وطرق التفكير المشوهة"],
  ['c03', 2, 2, "انتظار تغير مفاجئ لن يغيرك: جزء من العلاج أن تتدرب على ملاحظة التقدم الصغير"],
  ['c03', 5, 6, "«ما زلت أشاهد فأنا لم أتقدم»: قطع المشاهدة في منتصفها تحسن ينبغي أن تلاحظه"],
  ['c03', 11, 13, "التفكير بالتمني: تفاؤل زائد بلا استعداد، كطالب لم يذاكر وينتظر النجاح"],
  ['c03', 14, 18, "«سأشاهد هذه المرة فقط ثم أتوب، ماذا سيحدث؟»: كل مشاهدة تزيد التعلق وتجعل التوبة أصعب"],
  ['c03', 18, 19, "«أشاهد لأهدأ وأركز في المذاكرة أو العمل»: قد تهدأ الآن لكن تعلقك يزيد على المدى البعيد"],
  ['c03', 19, 20, "«كان يومي جيدًا فلن يضرني أن أشاهد في آخره»: بل تقوي التعلق وتعمق جذور المشكلة"],
  ['c03', 20, 21, "مثال ابن القيم: من أجّل قلع الشجرة سنة ضعف هو وقويت هي، وكذلك «أشاهد ثم أتوب»"],
  ['c03', 22, 25, "«هي خربانة، فسد اليوم أو الأسبوع فلأكمل ثم أبدأ»: تفكير بالأبيض والأسود، وكل وقوع يؤثر فيك"],
  ['c03', 25, 25, "«وقعت أول اليوم فسأظل مستثارًا»: ظن دوام الشعور ثغرة تساعد ثغرة «فسد اليوم»"],
  ['c03', 26, 28, "«سأشاهد ثم أتوب»: التوبة تحتاج توفيق الله، كالترقية لا تنالها رغمًا عن صاحب الشركة"],
  ['c03', 29, 30, "«وُفقت للتوبة والستر كل مرة»: لا ضمان لدوام ذلك، وقد يأتي وقت لا تريد فيه أن تتوب"],
  ['c03', 30, 31, "بكاء سفيان الثوري حتى الفجر: لم يخف الذنوب بل سوء الخاتمة وألا يُوفق للتوبة"],
  ['c03', 32, 33, "الكفار أقسموا أن يؤمنوا إن جاءتهم آية: لا تجزم أنت بأنك ستتوب، فالله يقلب القلوب"],
  ['c03', 33, 34, "المعصية نفسها تبعدك عن توفيق الله الذي تحتاجه لتتوب"],
  ['c03', 34, 37, "هل يضمن الاستغفار المغفرة؟ لا، هو طلب لها، كالمذاكرة سبب للنجاح وليست ضمانًا"],
  ['c03', 36, 37, "«استغفارنا يحتاج إلى استغفار»: حتى بعد الصلاة والحج تستغفر الله من تقصيرك فيهما"],
  ['c03', 37, 40, "«هي من الصغائر والله قال فاستغفروني أغفر لكم»: وقال أيضًا «ومن يعمل مثقال ذرة شرًا يره»"],
  ['c03', 39, 40, "«قال الله ادعوني أستجب لكم فلماذا لم يستجب لي؟»: الدعاء ليس العامل الوحيد"],
  ['c03', 41, 43, "«يؤتون ما آتوا وقلوبهم وجلة»: من يصلون ويصومون ويخافون ألا يُقبل منهم، لا من يعصون"],
  ['c03', 44, 45, "«الله يغفر الذنوب جميعًا»: نعم، وبعدها «وأنيبوا»، فليست ذنبًا زائد استغفار يساوي مغفرة"],
  ['c03', 45, 49, "قصة كعب بن مالك والثلاثة الذين خُلّفوا: لم تُقبل توبتهم إلا بعد 50 يومًا من العزلة"],
  ['c03', 50, 50, "الأمن من مكر الله: أبو بكر لا يأمنه ولو كانت إحدى قدميه في الجنة"],
  ['c03', 51, 52, "«كل الناس تذنب وذنبي صغير وأنا أحسن من غيري»: قد تُفتن وتنجر خطوة خطوة إلى الكبائر"],
  ['c03', 58, 59, "جلد الذات واحتقار النفس بعد الوقوع: سببه الخلط بين ذاتك وسلوكك، ويجر إلى الإحباط والعزلة"],
  ['c03', 59, 63, "مثال الحاسوب الغالي الذي أصابه فيروس: الخلل من سوء استخدامه، وقيمته لا تنقص"],
  ['c03', 63, 67, "هل أشاهد الإباحية لأني سيئ أو حقير؟ فعلك عارض كورق الشجرة، وليس ذاتك كخشبها"],
  ['c03', 68, 70, "«أنا من يفعله فكيف أكره السلوك دون نفسي؟»: قابليتك للخطأ من طبيعتك، أما وقوعك فعارض"],
  ['c03', 73, 74, "«ذاتي هي السيئة»: هذا الظن يقتل دافع التغيير، أما السلوك المكتسب فيمكن تغييره"],
  ['c03', 74, 74, "تمرين من العلاج المعرفي: قل لنفسك «أنا مركز وعي، أنا لست سلوكي»"],
  ['c03', 77, 78, "«أنا جيد لكن الإدمان أو الظروف أو مخي السبب»: تنصل من المسؤولية هربًا من جلد الذات"],
  ['c03', 79, 83, "الهوس بالعلاج طوال اليوم حتى تهمل عملك وأهلك: سببه ظنك أن الإباحية تقلل قيمتك"],
  ['c03', 83, 83, "«سينصلح كل شيء في حياتي إذا تركت الإباحية»: فكرة غير منطقية وشكل من الهوس"],
  ['c03', 83, 87, "«الإباحية دمرت حياتي ودراستي وعملي»: كأنها ترد «أنا يا بنتي؟»، فهي تساهم مع عوامل أخرى فقط"],
  ['c03', 85, 85, "هل تؤثر الإباحية على الذاكرة والثقة بالنفس والتفاعل الاجتماعي؟ نعم، لكن بنسبة"],
  ['c03', 86, 86, "«نجحت في الكلية وأنا أشاهد فلماذا أترك؟»: مدخل للشيطان إن ربطت الترك بالنجاح"],
  ['c03', 88, 88, "«أكيد من يشاهد الإباحية أقل قيمة ممن لا يشاهد»: الفعل معصية ويؤذيك لكنه لا يقلل قيمتك"],
  ['c03', 88, 89, "«أحس أن الناس تنظر لي بسوء ولست واثقًا»: أنت تربط قيمتك بنظرة الناس إليك"],
  ['c03', 89, 89, "شجرة سقط ورقها وثمرها في الخريف، هل نقطعها؟ كذلك قيمتك لا تأتي من نظرة الناس إليك"],
  ['c03', 90, 92, "مثال سبيكة الذهب في القمامة: السلوك والسياق خطأ لكن قيمتك كإنسان لا تنقص"],
  ['c03', 92, 96, "دعاء النبي أن يعز الإسلام بعمر أو أبي جهل وهما كافران: قيمة الإنسان ليست من أفعاله"],
  ['c04', 5, 5, "التحسن تدريجي بطبيعته: من لا يقدّر تقدمه ولو 1% لن يحقق أي تقدم"],
  ['c04', 10, 18, "«أذهب للعمل لأنه لازم ومسؤولية»: كلمة «لازم» تحذف الأسباب الحقيقية وتجعل الاختيار إجبارًا"],
  ['c04', 18, 19, "من يترك عبادة لما علم أنها سنة لا فرض: اعتاد ألا يفعل إلا ما هو لازم، لا لفائدته"],
  ['c04', 20, 25, "«الجنس احتياج أساسي في هرم ماسلو وأنا غير متزوج»: لم تسأل نفسك ماذا سيحدث لو لم تشاهد"],
  ['c04', 21, 22, "«لماذا خلق الله فيّ الاحتياج وحرم علي المشاهدة؟»: شعور بالظلم لأنك تراها ضرورة"],
  ['c04', 25, 30, "اسأل مشاعرك لا عقلك: ماذا يعني لك غياب الإباحية؟ حرمان أم نقص أم تعاسة؟"],
  ['c04', 31, 33, "لو أُبيحت لك الإباحية وأُخذ منك عملك وأولادك ومالك، هل تسعد؟ السعادة ليست شيئًا واحدًا"],
  ['c04', 34, 37, "هل وجود الجنس هو الفرق بين السعيد والتعيس؟ لا، فروافد السعادة والاستقرار كثيرة"],
  ['c04', 37, 38, "«الجنس احتياج لا بد من إشباعه»: لا أحد يلبي كل احتياجاته، والحياة قائمة على النقص"],
  ['c04', 38, 40, "لماذا أحزن بعد المشاهدة؟ المتعة ليست السعادة: متعاطي الهيروين يتمتع أضعافك وليس سعيدًا"],
  ['c04', 40, 41, "«لا أستطيع العيش بلا جنس أو إباحية وسأبقى محرومًا»: تفكير خطي يربط السعادة بشيء واحد"],
  ['c04', 44, 44, "هل الجنس من أسباب السعادة؟ في الحلال نعم، فالمتعة من أسبابها لكن نوعها يفرق"],
  ['c04', 48, 50, "«أكون هادئًا وحين تهجم الشهوة لا أعرف ماذا أقول لنفسي»: تحركك قناعة مخفية لا نقص أفكار"],
  ['c04', 50, 51, "كل وقوع فرصة: ابحث عن المبرر الذي قلته لنفسك فاستسلمت، وسد ثغرته حتى لا تقع منها"],
  ['c04', 52, 52, "«لم أقع منذ 100 يوم»: عد الأيام ليس المقياس، فقد تبقى المبررات وتقع في سياق معين"],
  ['c04', 53, 53, "ماذا أفعل بعد الوقوع؟ تب واعمل صالحًا، ثم افهم وقت الهدوء كيف خُدعت، وناقش صديقًا أو شيخًا"],
  ['c04', 54, 59, "«سيعاقبني الله بزوجة سيئة ولن أصل للحلال»: وسواس وتفكير خطي، فليس حتميًا أن تُعاقب هكذا"],
  ['c04', 55, 56, "«فلان يعصي ويعيش سعيدًا وأنا معذب بسبب مقاطع»: مدخل للشيطان بعد تخويفك بالمصائب"],
  ['c04', 56, 58, "هل تنزل مصيبة بكل ذنب؟ المعاصي من أسباب البلاء، لكن الآية تكمل «ويعفو عن كثير»"],
  ['c04', 59, 61, "«إن وقعت بعد مدة فلن أقوم مرة أخرى»: لحظة الضعف لا تدوم، ولست الشخص نفسه قبل سنة"],
  ['c04', 61, 63, "كيف أحافظ على تحسن استمر طويلًا؟ قدّره ولا تره أبيض وأسود، وافهم سبب كل وقوع"],
  ['c04', 63, 63, "هل أحتاج إلى متخصص؟ أحيانًا، ليساعدك على فهم نفسك فيما لا تعرفه وحدك"],
  ['c04', 64, 65, "«لا أعرف إدارة ضغوطي فكيف أترك الإباحية؟»: لا تجعلها شرطًا، فعلاج الإباحية يحسنها"],
  ['c04', 66, 67, "«أهرب من الضغوط بالإباحية»: غيرك ينام أو يقرأ القرآن، فالمشكلة أنك ربطتها بالضغوط"],
  ['c04', 67, 67, "هل الهروب من الضغوط خطأ؟ قد نحتاج إليه أحيانًا، لكن ليس إلى شيء حرام"],
  ['c04', 67, 69, "المثالية تسيطر على عملي وحياتي: محاولة التخلص منها كلها مثالية أيضًا"],
  ['c04', 69, 69, "أخطاء التفكير جزء من النقص البشري ونقع فيها كلنا: ليس المطلوب أن تتخلص منها كلها"],
  ['c04', 70, 73, "«لا أحد معصوم وكلنا نخطئ»: قابليتك للخطأ لا تعني أن تفعله الآن أو ترضى به"],
  ['c04', 71, 72, "الحاسوب قابل للفيروسات، فهل تترك الفيروس يعمل؟ كذلك قابليتك للخطأ لا تبرر الرضا به"],
  ['c04', 72, 72, "هل أصير محصنًا تمامًا من الخطأ؟ لا، كالحاسوب تزيد حمايته ولا تلغي قابليته للفيروسات"],
  ['c04', 74, 74, "ما حل التفكير المثالي؟ أوقفه وواجهه حين يظهر في موقف، ولا تسع إلى محو قابليتك له"],
  ['c04', 76, 76, "معرفة التشوهات الخمسة وحدها لا تنفعك: الشرط أن ترصد في نفسك كيف تقع فيها"],
  ['c04', 76, 78, "كيف أعمل على نفسي وحدي؟ بعد كل وقوع راجع التشوهات الخمسة والمبدأين واسأل أيها أوقعك"],
  ['L01', 7, 8, "التغيير بطيء وتراكمي، فاحتفل ولو بتحسن واحد في المئة"],
  ['L01', 8, 8, "علامات التقدم: قلت مدة المشاهدة ومتعتها، وضميرك يلومك أكثر، وتقاوم أكثر"],
  ['L01', 10, 10, "هل أتخلص من المشكلة تمامًا؟ لا عصمة لأحد، ستبقى معرضًا للفتنة طول عمرك فابق متيقظًا"],
  ['L01', 10, 11, "«ما دمت مستثارًا فسأظل مستثارًا حتى أشاهد»: هذا ليس شرطًا"],
  ['L01', 12, 13, "«تعافيت وتحصنت فلن تضرني البيئات المثيرة»: بل ستتأثر، والتعافي حماية مستمرة للنفس"],
  ['L01', 15, 16, "تغيير أي عادة سلبية له أربعة محاور متوازية: التحفيز والقرار والتغيير والتثبيت"],
  ['L01', 17, 19, "محور التحفيز: لن تتغير وأنت لا تريد، كمن يجرب قبل تكميم المعدة ليريح ضميره فقط"],
  ['L01', 18, 18, "«ذهبت إلى أطباء كثيرين، فأرني ماذا ستفعل أنت»: هذا تحدٍّ لمن يساعدك لا رغبة في التغيير"],
  ['L01', 19, 19, "من جاء فاقد الأمل يحتاج إلى علاج نفسي أولًا قبل أن يحاول التغيير"],
  ['L01', 19, 21, "محور القرار: حديث «كل أمتي يدخلون الجنة إلا من أبى»، هل أنت مستعد لدفع ثمن التغيير؟"],
  ['L01', 21, 21, "ما ثمن ترك الإباحية؟ ترك بعض المتع، والصبر على الشهوة، ومعالجة مشاعرك بطريقة أخرى"],
  ['L01', 21, 22, "محور التغيير: افهم كيف تقع وكيف تبرر لنفسك ومن أين يدخل الشيطان، ثم سد الثغرات"],
  ['L01', 22, 22, "محور التثبيت: التقدم يأتي بخطوات صغيرة، فقدّرها وثبّتها حتى تصنع التغيير"],
  ['L01', 25, 26, "تريد ترك الإباحية ولا تعرف شكل الحياة بعدها: هدف لا تتخيله يصعب الوصول إليه"],
  ['L01', 26, 27, "تمرين: متى تقع في الإباحية؟ اكتب من ثلاثة إلى خمسة مواقف، كالضغط أو عند النوم"],
  ['L01', 33, 36, "تمرين: أضف لكل موقف ثلاثة شروط لوقوعك: الوقت والمكان ومن حولك وجسدك ونفسيتك"],
  ['L01', 38, 39, "مستثار ووحدك وتريد النوم والهاتف في يدك: إذا اجتمعت الشروط فالوقوع شبه مؤكد"],
  ['L01', 43, 53, "تمرين المعجزة: تخيل نفسك بعد سنة بلا إباحية في الموقف نفسه، كيف تفكر وماذا تفعل بدلها؟"],
  ['L01', 55, 56, "«لا أتخيل أن أعيش بلا إباحية»: تخيل شكل حياتك من دونها أولًا ثم اسعَ إليه"],
  ['L01', 63, 65, "«الجلسات الفردية مكلفة»: مجتمع يدعم أعضاؤه بعضهم بعضًا يعوض وجود كوتش متفرغ لك"],
  ['L01', 64, 66, "انشط في المجموعة: اكتب ما استفدته، وإن وقعت فاطلب المساعدة، فالكل يستفيد من الدعم"],
  ['L01', 68, 69, "«بقيت شهرين بلا مشاهدة فقد تعافيت»: لا تعافي نهائي، مناعتك تزيد وتقل فابق حذرًا"],
  ['L01', 69, 69, "سددت ثغراتك ووقعت مرة أخرى؟ ربما انفتحت ثغرة قديمة لم تنتبه لها، فانتبه لها الآن"],
  ['L01', 70, 71, "«أخاف أن أقع»: الخوف لا يمنع الوقوع، وقد يوقعك لأنك تربط الوقوع بقيمتك"],
  ['L01', 71, 73, "هل أتبع منهجًا آخر؟ امشِ مع ما يفيدك، لكن بعض المناهج يترك تشوهات تعمق المشكلة"],
  ['L01', 73, 73, "«لو توقفت ثلاثة أشهر أصير إنسانًا آخر»: فكرة غير حقيقية"],
  ['L01', 74, 75, "«أنا فلان، أنا مدمن»: الإدمان درجات، وهذا الوصف أبيض وأسود يضعك في أعلى درجة"],
  ['L01', 75, 76, "«أنا مدمن» أو «عندي فرط حركة»: وصف يوهمك أن الأمر غصب عنك وأنك ستبقى هكذا"],
  ['L01', 76, 77, "تقرأ علامات إدمان الإباحية فتجدها كلها فيك: متلازمة طلبة الطب"],
  ['L01', 77, 78, "«أعراض الإدمان مذكورة في الكتب العلمية»: صحيحة، لكنها مكتوبة للمعالج لا لصاحب المشكلة"],
  ['L01', 79, 80, "ما تتوقعه من نفسك تميل إلى تنفيذه دون أن تشعر، ولهذا تقول لابنك: أنت مؤدب وذكي"],
  ['L01', 81, 85, "لماذا تفيد قراءة الأعراض المعالج وتضرك؟ هو يتوقع ما تخفيه، وأنت تنفذ ما تتوقعه"],
  ['L01', 82, 82, "متى أحتاج إلى معالج نفسي لا كوتشينج؟ إذا لم تكن مستعدًا للتغيير والانفتاح"],
  ['L01', 86, 86, "لماذا يكذب المريض على معالجه؟ يخاف مواجهة نفسه وماضيه، ويخاف على صورته، ولا يثق به"],
  ['L02', 5, 5, "«هل أحجز لزوجي أو أخي ليترك الإباحية؟»: لا، لا بد أن يريد هو التغيير ويتواصل بنفسه"],
  ['L02', 5, 6, "هل تكفي الرغبة في ترك الإباحية؟ لا، بعدها قرار، ثم عمل على التغيير، ثم تثبيت له"],
  ['L02', 8, 10, "لماذا يأخذ التعافي وقتًا؟ التعلق بُني قطعة قطعة ويزول كذلك، وغالبًا ستترك دون أن تنتبه"],
  ['L02', 9, 10, "جلسات الكوتشينج تسرّع التغيير التدريجي، بدل سنوات تقوم فيها وتقع وحدك وترجع بأخطائك"],
  ['L02', 10, 11, "تغيرت خمسين في المئة: من يقول «خمسين فقط؟» يستسلم، ومن يقدّر ما وصل إليه يكمل"],
  ['L02', 12, 12, "«أنا لم أتقدم»: بل تقدمت ولا ترى، ودرب نفسك على رؤية تقدمك فهذا جزء من العلاج"],
  ['L02', 13, 14, "«لا فائدة، هي خربانة أصلًا، سأتوقف عن المحاولة»: الإحباط شهوة سهلة تغرقك أكثر"],
  ['L02', 14, 15, "قاوم شهوة الاستسلام بتقدم صغير: صبرت يومًا زيادة، أو باتت زوجتك خارج البيت ولم تشاهد"],
  ['L02', 18, 19, "«أبقى مستثارًا وقتًا طويلًا»: مع الوقت تقصر المدة، من خمس ساعات إلى نصف ساعة، وتتعود"],
  ['L02', 21, 21, "هل أخطط للتقليل، مرة بدل مرتين؟ لا، التدريج بلا تعمد وعليك شرعًا أن تتوب وتعزم كلما وقعت"],
  ['L02', 21, 22, "«سأسمح لنفسي بمرة في الأسبوع»: ستنتظرها وتوقع نفسك فيها، كاليوم الحر في الدايت يزيد التعلق"],
  ['L02', 23, 24, "لماذا أعود بعد رمضان أو العمرة رغم توبتي؟ الحماس لا يسد الثغرات"],
  ['L02', 25, 28, "الفرق بين أن تتمنى ترك الإباحية وأن تقرر: كمن يتمنى العمرة، هل أنت مستعد لدفع الثمن؟"],
  ['L02', 29, 32, "تمرين الكفتين لاتخاذ القرار: ابدأ بما تكسبه لو تركت الإباحية في دينك ونفسك وزواجك وعملك"],
  ['L02', 60, 61, "افهم نفسك بصدق قبل أن تعالجها: من يدهن المرهم في ذقنه والحبة في جبهته لن يشفى"],
  ['L02', 61, 65, "ما مميزات الإباحية عندك؟ هروب أو نوم أو متعة: اكتبها بصدق، فلولاها ما وقعت فيها"],
  ['L02', 80, 82, "حساب الكفتين: مميزات الترك وعيوب الإباحية في كفة، ومميزاتها وعيوب الترك في الأخرى"],
  ['L02', 87, 92, "ستدفع ثمنًا في كل حال: إما أن تخسر متعة الإباحية، وإما أن تخسر مكاسب تركها وتتحمل ضررها"],
  ['L02', 90, 91, "«كفة الإباحية عندي أثقل»: معناه أن ثمن تركها عليك أكبر، فهل أنت مستعد لدفعه؟"],
  ['L02', 93, 94, "ثمن ترك الإباحية أصغر مما تشعر: الشيطان والشهوة ونفسك نفخوا فيه، فهذا وزن مشاعرك"],
  ['L02', 94, 96, "كلما رصدت التشوهات التي تعلقك بالإباحية خفت كفتها، حتى تراها لا تستحق ويسهل تركها"],
  ['L02', 96, 97, "كيف أخفف تعلقي بالإباحية؟ اسمع الكورس أولًا، ثم احضر اللقاءات، ثم شارك في المجموعة"],
  ['L02', 96, 97, "«يكفيني سماع التسجيل»: احضر ما استطعت، فالتسجيلات تتراكم عليك وتسرح ولا تؤدي التمرين"],
  ['L02', 97, 101, "لا تكتم وقوعك ولا إحباطك: اطلب العون من المجموعة، واحتفل معهم بنجاحك، وساعد غيرك"],
  ['L02', 101, 102, "«أتحرج من المشاركة في المجموعة»: اعتبرها سنة حسنة تشجع غيرك، أو اكتب باسم مجهول"],
  ['L02', 107, 108, "أعد تمرين الكفتين كل فترة: إن كنت تعمل على نفسك فستجد كفة الإباحية تخف"],
  ['L03', 4, 10, "مراحل ترك العادة أربع: تحفيز، ثم قرار، ثم تغيير الأفكار والثغرات، ثم تثبيت التغيير"],
  ['L03', 6, 9, "الفرق بين التحفيز والقرار: كلنا يتمنى العمرة، والقرار هو الاستعداد لدفع ثمنها"],
  ['L03', 8, 9, "ما ثمن ترك الإباحية؟ أوقات ضيق ورغبة وفراغ لا تكون المشاهدة فيها خيارًا"],
  ['L03', 10, 12, "«ما زلت أقع»: احتفل بالتغيير الصغير ولو 1%، كمرة في اليوم بدل مرتين"],
  ['L03', 11, 11, "لن تتخلص من الإباحية إلا تدريجيًا: خطوات صغيرة ثم تجد فرقًا ضخمًا دون أن تشعر"],
  ['L03', 12, 13, "فيسبوك ويوتيوب يجلبان لك العري لأنك تفتحه: افتح محتوى نظيفًا وتعليميًا فيتغير المعروض"],
  ['L03', 14, 14, "«وقعت إذن أنا مدمن»: هذا يأس، واليأس شهوة لأنه يريحك نفسيًا"],
  ['L03', 14, 15, "خواطر جنسية يرميها الشيطان ويمشي: ورودها عادي، والمشكلة أن تستحليها وتتمادى فيها"],
  ['L03', 15, 15, "هل ينتهي التعافي يومًا؟ هو عملية ديناميكية تظل فيها تحمي نفسك طول عمرك"],
  ['L03', 16, 16, "هل يتوقف الوقوع مرة واحدة؟ لا، ستظل تقع لكن بشكل متناقص"],
  ['L03', 17, 17, "«هذا إدمان غصبًا عني»: لست ضحية، وإن لم تتحمل مسؤولية نفسك فلن ينفعك أحد"],
  ['L03', 21, 25, "«ممتعة جدًا وتركها تضييع فرصة»: فكرة من عدة طبقات، أولها التفكير بالأبيض والأسود"],
  ['L03', 22, 23, "«امتنعت مدة، فلو وقعت الآن سأستمتع أكثر»: فكرة قد تقع فيها دون أن تنتبه"],
  ['L03', 23, 25, "«نظرت إلى واحدة فلأكمل، فرصة قبل أن أفيق»: هذا تفكير «خربانة خربانة»"],
  ['L03', 24, 25, "«صليت العشاء ولا صلاة بعدها، وسأستحم، ففرصة بالمرة»: هذا تفكير «خربانة خربانة»"],
  ['L03', 25, 27, "«وقعت أول اليوم فاليوم إجازة، يوم فري»: أبيض وأسود، كمن أفسد الدايت فأجله للأسبوع القادم"],
  ['L03', 26, 26, "انتبه إلى الفكرة التي توقعك والتقطها داخلك: التشخيص الصحيح نصف العلاج"],
  ['L03', 27, 37, "هل مشاهدة خمس دقائق مثل ساعتين؟ لا، كل نظرة تُحسب بالواحدة لا «باللوكشا»"],
  ['L03', 33, 36, "هل عدد الذنوب مهم عند الله؟ نعم: آية «مثقال ذرة» والميزان وأصحاب الأعراف"],
  ['L03', 37, 38, "«هذه واحدة لا تفرق»: ازدراء للقليل، وكورس من عشرين لا يكتمل إلا واحدًا واحدًا"],
  ['L03', 39, 41, "حديث محقرات الذنوب: الذنوب الصغيرة تتجمع كأعواد الحطب حتى تهلك صاحبها"],
  ['L03', 41, 43, "الكم مقابل الكيف: لا تنظر إلى حجم الذنب فقط، فالصغير إذا تكرر صار حجمًا"],
  ['L03', 43, 43, "«ضاع اليوم بخمس دقائق فلأكمل»: لا، لن تُحسب عليك يوم القيامة كأنك جلست ساعتين"],
  ['L03', 45, 49, "«أستغفر فيُغفر الكل، دقيقتين كانت أو ساعتين»: نظرة أبيض وأسود إلى المغفرة"],
  ['L03', 49, 56, "«إما يغفر لي أو يعذبني، 50% لكل منهما»: لا، الأصل أن الذنب يُحاسب عليه 100%"],
  ['L03', 57, 58, "ما التجريد؟ أن تعزل كل مفهوم وتفهمه وحده أولًا: برتقالة زائد برتقالة تساوي برتقالتين"],
  ['L03', 59, 64, "«أذنب ومعي نصف المغفرة»: تفكير بالتمني، تبدأ نظريًا من صفر والاستغفار يملأ العداد"],
  ['L03', 64, 66, "هل المغفرة كل شيء أو لا شيء؟ لا، هي والتوبة درجات، بحسب اجتهادك ورحمة الله"],
  ['L03', 65, 65, "«استغفارنا يحتاج إلى استغفار»: قد لا يُقبل استغفارك، أو يغطي جزءًا فقط مما فعلت"],
  ['L03', 67, 69, "«أنا عند ظن عبدي بي» فهل أستسهل الذنب؟ حسن الظن جزء من المعادلة ولا يلغي العقاب"],
  ['L03', 69, 71, "هل أضمن قبول استغفاري؟ لا، هي معادلة: حجم الذنب وتكراره وحالة قلبك وقبول الله"],
  ['L03', 71, 73, "«أستغفر فيغفر، ما المشكلة؟»: عمر خاف وهو مبشَّر بالجنة، وابن عمر لم يضمن قبول سجدة"],
  ['L03', 73, 74, "هل الخوف من الله يعني اليأس؟ لا، السلف خافوا ولم ييأسوا، والقنوط من الكبائر"],
  ['L03', 74, 74, "«هذا الكلام يخيفني فسأتجاهله وأسمع ما يطمئنني فقط»: بهذا تضيع نفسك أيضًا"],
  ['L03', 75, 76, "«إن الله يغفر الذنوب جميعًا» لا تلغي «مثقال ذرة»: خذ نصوص الخوف والرجاء معًا"],
  ['L03', 81, 84, "محبط أو تشعر بالضعف؟ اكتب سطرًا عفويًا في المجموعة: «شجعوني»، وشارك نجاحك أيضًا"],
  ['L03', 83, 83, "كتب أحدهم في المجموعة إنه محبط، هل أرد؟ نعم، شجعه بأي كلمة: «عاش يا بطل»، فالتجاهل محبط"],
  ['L04', 2, 2, "ستترك الإباحية دون أن تحس: لا أحد يتغير فجأة، بل تراكمات صغيرة تبني بنية نفسية قوية"],
  ['L04', 3, 3, "الضعف بعد رمضان والعيد: الشيطان ينشط في هذه الفترة، فركز على أي تقدم مهما صغر"],
  ['L04', 4, 5, "الريلز وفيسبوك وإنستغرام مدخل للوقوع: ما إن تتجه نحو المثير حتى تقول لك «يلا بينا»"],
  ['L04', 5, 6, "هل أبدأ من الصفر بعد الوقوع؟ لا، لكن الوقوع يزيد تعلقك ويقلل مناعتك"],
  ['L04', 6, 7, "هل أحذف تويتر وإنستغرام؟ قد يكون حكمة إن كانا يوقعانك، لكنه عامل مساعد مؤقت لا علاج"],
  ['L04', 7, 8, "«لن أشاهد، فقط بعض الإثارة»: الشيطان يكتفي بإثارتك خطوة خطوة، ثم تكمل نفسك الباقي"],
  ['L04', 10, 10, "«إذا وصلت إلى الاستثارة فلا رجوع»: لا، يمكنك الرجوع وليس شرطًا أن تقع"],
  ['L04', 11, 11, "هل يقع غيري بالطريقة نفسها؟ غالبًا، فالشيطان ممل: يكرر أفكارًا قليلة والأفكار مشتركة"],
  ['L04', 16, 26, "مريض وملول في السرير والهاتف معك: تساهلت فيه، ثم فتحت المتصفح وأنت تعلم أنك ستنزلق"],
  ['L04', 20, 21, "كيف أحلل وقوعي؟ ركز على موقف واحد محدد وكيف فكرت فيه، لا على ما يحدث عادة"],
  ['L04', 21, 27, "«سأبحث بكلمة عادية بريئة»: أنت تعلم في داخلك أنها زحليقة ترفع إثارتك حتى تقع"],
  ['L04', 28, 33, "«تحسنت وأريد أن أختبر مناعتي»: لن تبلغ قوة تدخل بها هذا وتخرج منه سليمًا"],
  ['L04', 32, 34, "قصة يوسف وامرأة العزيز: نبي ابن أنبياء احتاج إلى برهان ربه، فكيف تختبر نفسك؟"],
  ['L04', 39, 49, "«ظهرت الفكرة فلن تخرج حتى توقعني»: تعد شيئًا داخلك كيانًا خارجيًا (إكسترنالايزينج)"],
  ['L04', 49, 55, "«الفكرة تطاردني وتلح عليّ»: الفهد يطاردك لأنه كائن مستقل، أما الفكرة فلا إرادة لها"],
  ['L04', 52, 55, "«الفكرة زنّت عليّ وضغطت عليّ»: كلام مجازي لا حقيقة، فالفكرة محتوى يدور في دماغك"],
  ['L04', 55, 58, "«مخي هو الذي يحتاج الدوبامين»: ليس كائنًا مستقلًا، وهل تقول يوم القيامة: مخي فعلها؟"],
  ['L04', 58, 63, "«الفكرة أوقعتني» تنصل من المسؤولية: بقدر ما تتخلى عن مسؤوليتك تضعف ولا تكبر"],
  ['L04', 60, 62, "قل «أنا وقعت» بدل «الفكرة أوقعتني»: ما دمت أنت من وقع فأنت قادر على ألا تقع"],
  ['L04', 61, 62, "لوم الفكرة تمويه: كل سبب غير حقيقي لوقوعك يشتتك عن الأسباب الحقيقية"],
  ['L04', 69, 69, "هل تنصح بكتب معينة؟ لا، ارجع إلى تسجيلات اللقاءات ففيها محتوى كثير"],
  ['L05', 2, 3, "«إما شُفيت أو لم أُشفَ»: غرقت في الإباحية بالتدريج وتخرج منها بالتدريج، ولكل تقدم صغير قيمة"],
  ['L05', 4, 5, "لا تكتفِ برصد تقدمك: افهم الوعي الجديد الذي صنعه حتى تعرف كيف تحافظ عليه"],
  ['L05', 5, 6, "«رغبتي مكبوتة ولا بد أن أنفس عنها»: الرغبة لا تساوي الإباحية، ولا يلزم تنفيسها أصلًا"],
  ['L05', 7, 7, "هل تحركنا الغريزة كالحيوان؟ هي جزء فقط، والأفكار هي الجزء الأكبر، ولكل فعل عندنا مبرر"],
  ['L05', 8, 8, "تمرين السياقات: اعرف المواقف التي تقع فيها عادة، وهو تمرين ضروري لمن لم يعمله"],
  ['L05', 8, 9, "«توقفت فترة فصرت بخير» ثم أعود: يوسف نجا بمعجزة، فلا تترك نفسك وسط الفتن وتظن أنك ستسلم"],
  ['L05', 9, 10, "لماذا أهرب من الأفكار السلبية إلى الإباحية؟ لأنها من أقوى ما يغير المزاج فيزينها الشيطان"],
  ['L05', 10, 10, "«وقعت مرة أخرى فأنا أسوأ»: إن أغلقت ثغرات فالغالب أنك لا تقع من الثغرة نفسها، وهذا تقدم"],
  ['L05', 11, 11, "هل الإباحية تحسن المزاج أم تفسده؟ يتحسن جسديًا، ثم يفسده الشعور بالذنب فتكون المحصلة سيئة"],
  ['L05', 12, 12, "«بدأت غض البصر فصدمتني كثرة المثيرات»: بيئة شديدة السمية، لا نجاة منها إلا بتوفيق الله"],
  ['L05', 13, 14, "«أغلقت الثغرات فصار الزنا أقرب إليّ»: ليست قاعدة، والمفترض أن تنتبه لذنوب كانت خفية عنك"],
  ['L05', 14, 14, "أعيش في دبي وسط العري والمثيرات: كل شيء بحسابه، «إنما يوفى الصابرون أجرهم بغير حساب»"],
  ['L05', 16, 16, "أنا جديد وأشعر بالتيه، من أين أبدأ؟ الكورس الأساسي ثم اللقاءات المسجلة، خطوة خطوة"],
  ['L05', 17, 22, "كيف أعرف أنني أتقدم؟ حدد خمسة مؤشرات (KPIs) على الأقل: مواقف لو حدثت دلت على تقدمك"],
  ['L05', 19, 24, "هل قلة عدد المرات تقدم؟ نعم: تباعد الوقوع وقصر مدته وتغير الثغرة مؤشرات تقدم"],
  ['L05', 19, 19, "شاهدت الإباحية ولم تمارس العادة السرية، هل هذا تقدم؟ نعم، هذا دليل على أنك تتقدم"],
  ['L05', 20, 21, "مثال لمؤشر التقدم: أن ترجع من الامتحان، أو تبيت زوجتك عند أهلها، ولا تشاهد الإباحية"],
  ['L05', 26, 27, "«لا أستطيع كسر حاجز خمسة عشر يومًا»: كسره مؤشر واحد ضمن مؤشرات أخرى للتقدم"],
  ['L05', 28, 32, "«هدفي شهر أو سنة بلا إباحية»: جيد، لكنه محطة ولا يحصنك، فالإباحية مشكلة ديناميكية"],
  ['L05', 33, 39, "متى أنتهي من علاج الإباحية؟ ليس امتحانًا ينتهي بنتيجة، بل عملية مستمرة حتى الموت"],
  ['L05', 36, 38, "«سأتعافى وتقوى مناعتي فلا أقع أبدًا»: لا يوجد ضمان ولا حصانة تجعلك تترك المجاهدة"],
  ['L05', 39, 42, "«مستحيل أن أقع في القتل أو الكفر أو الخيانة»: لو تركت نفسك في بيئة الذنب قد تقع فيه"],
  ['L05', 43, 45, "مثال المخدرات: تحمي نفسك منها طول عمرك باختيار أصحابك دون أن تنتبه، وكذلك الإباحية"],
  ['L05', 46, 48, "«هل سأظل أجاهد نفسي طول عمري؟» نعم، لكن الجهاد درجات، والمطلوب أن يصير أسهل عليك"],
  ['L05', 49, 49, "«أريد أن أنتصر على الشهوة للأبد»: لا تضع السيف وتنتهي المجاهدة إلا حين تلقى الله"],
  ['L05', 50, 51, "«لماذا لم أنجح بعد؟» كطالب يريد الامتياز في نصف الترم: هذا وقت المذاكرة لا النتيجة"],
  ['L05', 51, 52, "هل تقدمي الآن يضمن نجاحي؟ هو كدرجة الميدتيرم: مؤشر مطمئن لا يضمن النتيجة النهائية"],
  ['L05', 53, 57, "هل الإباحية هي المواقع فقط؟ لا، كل ما يثير الشهوة خارج المباح، والمعيار هو الشرع"],
  ['L05', 55, 56, "«من بلغ 25 سنة ولم يترك الإباحية فلن يتركها»: وهل قائلها لم ينظر إلى امرأة في الشارع؟"],
  ['L05', 56, 59, "«لا أشاهد الإباحية، فقط أنظر إلى البنات أو أنام مع صديقتي»: ترك المواقع لا يجعله مقبولًا"],
  ['L05', 57, 57, "الإباحية مرض و«الاستريب كلوب» نشاط اجتماعي؟ تناقض غربي، والشرع هو الذي يحدد لك الخطأ"],
  ['L05', 66, 69, "تشعر بالذنب بناءً على دينك ثم تستورد العلاج من منظومة غربية: من هنا يأتي التناقض"],
  ['L05', 71, 72, "هل النظر إلى امرأة في الشارع من المشكلة؟ نعم، فأصل المشكلة عندنا ديني ولا يجوز النظر"],
  ['L05', 75, 75, "«أشعر أني مجرم بالمشاهدة وأرى علاقات أصحابي بالبنات عادية»: هذا خلل في المرجعية"],
  ['L05', 77, 78, "«مهما جاهدت سأقع وأرجع أسوأ»: قد تكون وراءها فكرة أن المدمن يبقى مدمنًا طول عمره"],
  ['L05', 78, 83, "هل يبقى المدمن مدمنًا طول عمره؟ الصحابة تركوا الخمر ولم يبقوا ضعافًا أمامها"],
  ['L05', 84, 87, "هل الروابط العصبية في المخ تتحكم في سلوكي؟ تؤثر فيه ولا تتحكم، وهي جزء من منظومة كبيرة"],
  ['L05', 85, 86, "لماذا يقول المتخصصون إنك ستبقى ضعيفًا طول عمرك؟ كل علم وراءه فلسفة، ومنظورهم غربي"],
  ['L05', 89, 90, "«لو شاهدت مرة واحدة سأعود إلى الحضيض»: هذه نظرة خطية سطحية، والموضوع أكبر من ذلك"],
  ['L05', 90, 90, "كما تتكون في المخ روابط للإباحية تتكون روابط للعفة، وليست المؤثر الوحيد في السلوك"],
  ['L05', 91, 91, "«أفعلها غصبًا عني»: الله لا يحاسبك على ما ليس بيدك، وما دمت محاسبًا فأنت تستطيع التحكم"],
  ['L06', 1, 2, "هل أحضر اللقاءات قبل سماع الكورس الأساسي؟ يمكنك ذلك، لكن بادر بسماعه ففيه الأساسيات"],
  ['L06', 3, 4, "«أريد أن أترك الإباحية في أسبوع أو أسبوعين»: لن تُعالج فجأة، والتخلص من التعلق بها تدريجي"],
  ['L06', 4, 4, "«مر وقت ولا أرى جديدًا»: إن لم تقدر التقدم الصغير وتحتفل به فلن تعرف كيف تحافظ عليه"],
  ['L06', 4, 4, "«إذا تعافيت، هل تنتهي المجاهدة؟» لا، ستظل تحمي نفسك من الفتنة حتى بعد زوال التعلق"],
  ['L06', 5, 5, "علامات التقدم: فترة أطول، ومقاومة في موقف، ومدة مشاهدة أقل، واستمتاع أقل، وتأنيب ضمير أكثر"],
  ['L06', 5, 5, "«أشعر أني أرجع إلى الوراء»: لست ترجع، ربما «جاب الشيطان رجلك» في موضع لم تثبته بعد"],
  ['L06', 6, 6, "هل يتحسن التركيز بترك الإباحية؟ طبيعي، فالإدمان والهوس بها يشتتانك، وإذا قل تحسن تركيزك"],
  ['L06', 7, 10, "«تركت العادة السرية وما زلت أشاهد الإباحية»: تقدم ممتاز، وليس معناه أن المشاهدة مقبولة"],
  ['L06', 7, 7, "«ما دمت أشاهد فلا بد من العادة السرية»: ليس شرطًا، وهي المكافأة التي تزيد تعلقك بالإباحية"],
  ['L06', 8, 8, "«أجلد نفسي وأقسو عليها»: مهم جدًا ألا تشخصن المشكلة وألا تجلد نفسك"],
  ['L06', 8, 8, "«لا أشعر برغبة في المشاهدة منذ فترة»: اكتشف السر والوعي الذي ساعدك حتى تحافظ عليه"],
  ['L06', 8, 9, "«أنا ثابت على غض البصر ولا أتقدم»: الثبات أيامًا أكثر بعيدًا عن معصية هو تقدم في ذاته"],
  ['L06', 9, 9, "«أشاهد أحيانًا، إذن أترك نفسي تمامًا»: تفكير أبيض وأسود، وما تسيطر عليه يعينك على الباقي"],
  ['L06', 11, 11, "«ما زلت أقع رغم أني أتحسن»: طبيعي، فالتقدم معناه أن الوقوع يقل لا أنه يختفي"],
  ['L06', 11, 12, "وراء أي خطأ تفعله تشوه معرفي، واكتشافه يساعدك على التخلص من القناعة التي كوّنها"],
  ['L06', 12, 12, "«أريد أن أتخلص من المثالية»: هي في فطرتك، لكن أمسك قناعة مثالية بعينها تتخلص منها"],
  ['L06', 12, 13, "لماذا قل شعوري بالملل بعد ترك الإباحية؟ المعاصي والإدمان يؤثران في نظامك النفسي كله"],
  ['L06', 13, 14, "«أترك الإباحية أولًا ثم العادة السرية»: اترك ما تقدر عليه بالتوازي، فالمعصية تجر معصية"],
  ['L06', 16, 17, "«محبط لأني وقعت مرة أخرى»: التعافي عملية مستمرة لا هدف تصله، والتقدم الصغير يعطيك الأمل"],
  ['L06', 17, 17, "هل تساعدني الصلاة على ترك الإباحية؟ الطاعة تجر الطاعة، فلا تستهن بأي عمل صالح"],
  ['L06', 18, 19, "«الجيم يزيد شهوتي، هل أتوقف عنه؟» لا، زيادة الرغبة من تحسن صحتك، فلا تترك ما ينفعك"],
  ['L06', 19, 19, "الالتزام بالجيم يشعرك أنك قادر على إلزام نفسك بشيء شاق، وهذا يصب في البعد الروحي"],
  ['L06', 33, 35, "هل العادة السرية تضر الجسد؟ عضويًا العملية نفسها طبيعية، والضرر في كثرتها والهوس بها"],
  ['L06', 34, 35, "«أمارس العادة السرية عدة مرات يوميًا»: خطر، يسبب سرعة القذف واحتقان البروستاتا والخصية"],
  ['L06', 36, 37, "«أريد ترك الإباحية ليتحسن تركيزي أو تنضبط حياتي أو أتجنب المصائب»: أسباب خاطئة وخطيرة"],
  ['L06', 37, 39, "«شاهدت الإباحية فستنزل عليّ مصيبة»: الله قد يعاقب بالذنب، لكنها ليست معادلة ولا شرطًا"],
  ['L06', 39, 42, "آية «وما أصابكم من مصيبة فبما كسبت أيديكم» تكملتها «ويعفو عن كثير»: فالذنب سبب لا معادلة"],
  ['L06', 43, 44, "هل الاستغفار يضمن المغفرة؟ سبب من أسبابها لا ضمان"],
  ['L06', 45, 47, "«جاري يعصي أكثر مني ويعيش في نعيم، لماذا أنا؟»: المعصية من أسباب العقوبة لا ضمان لها"],
  ['L06', 47, 49, "لعبة الشيطان: يخوفك من مصيبة إن شاهدت، ثم يهدم الفكرة فجأة فتجد نفسك «عريانًا» بلا حماية"],
  ['L06', 50, 54, "لماذا يعصي شخص ولا تصيبه مصيبة؟ كالمذاكرة لا تضمن النجاح، المعصية عامل واحد من عوامل"],
  ['L06', 54, 54, "«غيري يعصي ولا يُعاقب»: ما شأنك به؟ يكفيك أن المعصية من أسباب العقوبة فتجنبها"],
  ['L06', 55, 57, "القنوط من رحمة الله والأمن من مكره وجهان لعملة واحدة: كلاهما يحسب الذنب والطاعة معادلات"],
  ['L06', 56, 57, "«عملت معاصي كثيرة فأنا هالك»: لا يصح أن تقنط، فأنت لا تعرف ماذا سيفعل الله معك"],
  ['L06', 56, 57, "«أنا أطيع الله فأنا تمام»: لا يصح أن تأمن، فأنت لا تعرف هل سيقبل الله منك أم لا"],
  ['L06', 59, 60, "«كلما عصيت أصابتني مصيبة»: كيف عرفت أنها عقوبة، وأنها ما كانت لتحدث لو لم تعص؟"],
  ['L06', 61, 64, "هل كل مصيبة عقوبة على ذنب؟ لا، فقد مات للنبي ﷺ ستة من أولاده السبعة في حياته"],
  ['L06', 65, 65, "«أنا مهووس بالخوف من العقوبة»: الخوف يردعك عن المعصية، لكن الهوس به تفكير خاطئ"],
  ['L06', 66, 67, "«أنا ملتزم ورزقي قليل»: الطاعة رجاء لا استحقاق للمكافأة"],
  ['L06', 68, 73, "مثال البرتقالتين: 1+1=2 صحيح كعدد، لكن الواقع تحكمه عوامل كثيرة، وكذلك «ذاكر تنجح»"],
  ['L06', 73, 75, "«دعوت ولم يُستجب لي»: الدعاء من أسباب الاستجابة، لكنه ليس الشرط الوحيد لها"],
  ['L06', 76, 76, "هل الإباحية سبب مشكلاتي الصحية والنفسية؟ قد تساهم فيها، لكن الموضوع ليس خطيًا"],
  ['L06', 81, 81, "كيف أفكر في الثواب والعقاب؟ لا تضمن هذا ولا ذاك، فتحاول أن تعمل الصواب"],
  ['L06', 82, 82, "«سأفعلها والله سيعفو عني»: كأنك ضامن للعفو، وأنت لا تضمن العفو ولا العقوبة"],
  ['L06', 82, 83, "«الفكرة تدور في رأسي ولم أستوعبها بعد»: أعط نفسك فرصة لتتشربها تدريجيًا ولا تستعجل"],
  ['L07', 2, 2, "«أشعر أني ضعيف أو تائه أو سأقع الآن»: ارجع إلى تسجيلات اللقاءات في أي وقت لتدعمك"],
  ['L07', 3, 6, "المدخن الذي يبدو أنه أقلع فجأة ظل يحاول ويتغير من داخله طويلًا، وترك الإباحية مثله تدريجي"],
  ['L07', 6, 10, "«سأقلل المشاهدة من كل يوم إلى يوم بعد يوم»: تعمد الوقوع ثغرة تفتحها بيدك وتزيد تعلقك"],
  ['L07', 8, 9, "لماذا أتحسن ثم أقع؟ تغلق شباكًا فيدخل الشيطان من شباك آخر، لكن كل وقعة أخف مما قبلها"],
  ['L07', 11, 17, "الفرق بين تقبل الوقوع والرضا به: كمطر الشتاء أو ظلم في امتحان، لا تحبه لكنك تبلعه وتصبر"],
  ['L07', 14, 14, "«لا مشكلة أن أقع، فأنا أتعالج وأحضر الكورس»: هذا اتخاذ للعلاج حجة للوقوع"],
  ['L07', 19, 20, "مارست العادة السرية ولم أستمتع كالسابق، هل هذا تقدم؟ نعم، والمهم أن تفهم السبب"],
  ['L07', 21, 22, "صور ومقاطع مثيرة تظهر لي على فيسبوك: من الضروري جدًا أن تنظف حسابك"],
  ['L07', 22, 22, "ما التقدم الحقيقي في التعافي؟ أن تتقدم قناعاتك وأفكارك ورؤيتك"],
  ['L07', 23, 23, "الأشياء البسيطة تجر إلى الأكبر، لأن النظام النفسي متصل ويؤثر بعضه في بعض"],
  ['L07', 24, 25, "أفعل طاعة بعد الوقوع: «وأتبع السيئة الحسنة تمحها»، فأنت تغذي نظامك النفسي بعلاج"],
  ['L07', 26, 27, "«أشاهد الآن ثم أقوم أصلي ركعتين»: خدعة من الشيطان، والذنب المتعمد يضعفك عن الطاعة"],
  ['L07', 27, 28, "«لا أشعر بأي تقدم»: من لا يرى إلا التقدم الضخم لن يتقدم، كمن يرمي الطوبة لأنها ليست حائطًا"],
  ['L07', 30, 30, "أعد أيام الامتناع لأشجع نفسي: عد الأيام مؤشر جيد وليس الوحيد، فلا تعتمد عليه كليًا"],
  ['L07', 36, 37, "هل يوجد أحد لا يقع في الإباحية؟ «كتب على ابن آدم حظه من الزنا»، ولا أحد إلا ونظر نظرة سيئة"],
  ['L07', 38, 39, "أريد أن أرى النساء باحترام لا كجسد: كلما ابتعدت عن الإباحية تحسن هذا تلقائيًا"],
  ['L07', 39, 40, "أفكر جنسيًا في امرأة أمامي رغم غض بصري: رغبة طبيعية يزيدها لبسها وهرموناتك ومثير عابر"],
  ['L07', 41, 43, "«عيني زائغة ولست محترمًا لأني أشتهي النساء»: معيار نسائي لا يفهم الرجل، وأنت إنسان طبيعي"],
  ['L07', 43, 44, "تحريم النظر بشهوة والتبرج وتعطر المرأة دليل على أن في الرجل قدرًا طبيعيًا من الشهوة"],
  ['L07', 43, 44, "ما الكبت؟ أن تنكر شهوتك وتتجاهل حقيقتها، فاعترف بطبيعتك لتعرف كيف تحتويها"],
  ['L07', 45, 46, "يوسف نبي واحتاج معجزة كي لا يفتن بامرأة العزيز، فلا تطلب من نفسك المثالية وسط النساء"],
  ['L07', 47, 49, "«وقتي ضيق ولم أسمع الكورس»: اسمع عشر دقائق أو ربع ساعة يوميًا، ولو في الطريق أو السيارة"],
  ['L07', 51, 53, "«تأتيني خواطر جنسية فتفكيري ما زال ملوثًا»: الخاطرة عفوية لست مسؤولًا عنها، وكلنا كذلك"],
  ['L07', 53, 53, "من أين تأتي الخواطر الجنسية؟ من الشيطان أو الهرمونات أو مكان أو رائحة أو طعام يذكرك"],
  ['L07', 54, 54, "«جاءتني خاطرة جنسية فهي بايظة بايظة، فلأكمل التفكير»: هذا خلط بين الخاطرة والتفكير"],
  ['L07', 54, 55, "هل يمكن ألا تأتيني خواطر جنسية أصلًا؟ مستحيل، تقبلها كجزء من طبيعتك وستمضي"],
  ['L07', 55, 57, "«مجرد التخيل الجنسي ليس حرامًا»: لن تقف عنده، فالأفكار تحرك مشاعر وذكريات وقناعات"],
  ['L07', 57, 58, "بالبعد عن الإباحية تنغلق ثغرات وحدها، والتفكير الجنسي يعيد تنشيطها بعد أن خملت"],
  ['L07', 59, 61, "ميول للسادية أو الشذوذ أو الفتش بسبب الإباحية: اتركها وستنطفئ الميول عادةً من نفسها"],
  ['L07', 66, 69, "«الشيوخ أباحوا العادة السرية فلأكتف بها»: تحتاج تخيلات تعيدك إلى المواقع الإباحية"],
  ['L07', 67, 69, "تخيلات العادة السرية ترتبط بالقذف، وهو أقوى شعور، فيزيد تعلقك العاطفي بها"],
  ['L07', 69, 70, "متزوج يتخيل علاقته بزوجته: مرة قبل لقاء قريب غير تكراره وهو بعيد عنها سنة مثلًا"],
  ['L07', 70, 71, "التخيل الجنسي يشعل داخلك رغبة لن تجد لها مصرفًا حلالًا"],
  ['L07', 71, 73, "«ترك التخيلات كبت لشيء خلقه الله فيّ وسأجف»: أصل هذا فكرة أن الجنس لازم وإلا فأنا محروم"],
  ['L07', 72, 73, "العادة السرية خوفًا من الزنا: هذا لمن أمامه امرأة وسيزني بها الآن، وهو أمر مختلف تمامًا"],
  ['L07', 73, 76, "«بلا أي نشاط جنسي أنا محروم وحياتي ناقصة ومملة»: تفكير خطي يعلق السعادة بشيء واحد"],
  ['L07', 77, 79, "لو معك شيك على بياض لكل الإباحية وفقدت بيتك وصحتك ومالك وأهلك وأصحابك، هل ستكون سعيدًا؟"],
  ['L07', 79, 81, "السعادة منظومة نعم لا شيء واحد، كما أن المذاكرة وحدها لا تضمن النجاح"],
  ['L07', 82, 83, "ما بديل التفكير الجنسي؟ لا بديل، أوقفه تمامًا وأمت الرغبة المحرمة ولا تدعها تكبر"],
  ['L07', 83, 83, "«الجنس ينقصني فعلًا، فأنا محروم»: هو شيء ناقص ويا ليته يكتمل، لكن سعادتك لا تقف عليه"],
  ['L08', 2, 2, "«أتوقع أن أتغير فجأة»: هذا لا يحدث أبدًا، درّب نفسك على رؤية التقدم الصغير ولا تقلل منه"],
  ['L08', 3, 3, "كنت أقع يوميًا بالساعات والآن كل يومين لدقائق: تقدم كبير، والوقوع جزء من عملية التعافي"],
  ['L08', 4, 4, "«وقعت في الموقف نفسه، إذن أنا لا أتعلم»: لا، قد تقع في السياق نفسه من ثغرات مختلفة"],
  ['L08', 4, 5, "ما الفرق بين السياق والثغرة؟ السياق موقف الوقوع، والثغرة فكرة خاطئة تخدع بها نفسك"],
  ['L08', 5, 5, "اضبط حياتك: الالتزام والإنتاج يبعدانك تلقائيًا، والإباحية تميل إلى الفوضى والإحباط"],
  ['L08', 6, 6, "«سأقع على كل حال فلماذا أجاهد؟»: كل يوم بعيد مكسب، حتى لو أجلت الوقوع ساعة أو ساعتين"],
  ['L08', 6, 7, "هل يكفي الانشغال والبعد عن الإباحية؟ ليس علاجًا في ذاته، لكنه عامل مساعد مهم جدًا"],
  ['L08', 13, 17, "الشعور الزائد بالمسؤولية تشوه معرفي: أن تحاول التحكم في أمور ليست بيدك"],
  ['L08', 16, 17, "هل يحاسبني الله على ما هو خارج سيطرتي؟ يسألك عما تستطيع التحكم فيه"],
  ['L08', 19, 23, "«ذاكر تنجح»: المذاكرة تزيد فرصك ولا تضمن النجاح، فأنت مسؤول عن السعي لا عن النتيجة"],
  ['L08', 24, 26, "مثال كرة القدم: فريق يسدد خمسين كرة ويخسر، فعوامل النجاح أكثر من أن تسيطر عليها"],
  ['L08', 26, 28, "«لماذا لست مثل بيل جيتس أو محمد الفاتح أو الشافعي؟»: النتائج أرزاق يقدرها الله"],
  ['L08', 29, 30, "التعافي من الإباحية كالنجاح في الامتحان: عوامل كثيرة جدًا، وليس بيدك منها إلا القليل"],
  ['L08', 30, 32, "دعاء يوسف «وإلا تصرف عني كيدهن أصب إليهن»: النجاة من الفتنة لا تكون إلا بتوفيق الله"],
  ['L08', 33, 34, "«سأصرف عن آياتي الذين يتكبرون في الأرض»: المتكبر يرى الآية أمامه كأنه لا يراها"],
  ['L08', 34, 35, "من يبدأ التوبة، العبد أم الله؟ الله: «ثم تاب عليهم ليتوبوا»، وهو من لقن آدم الكلمات"],
  ['L08', 35, 35, "حب الإيمان وكره المعصية من الله: «حبب إليكم الإيمان وكره إليكم الكفر والفسوق والعصيان»"],
  ['L08', 35, 37, "اطلب الهداية بالدعاء: «فاستهدوني أهدكم»، و«لا تكلني إلى نفسي طرفة عين»"],
  ['L08', 38, 39, "«أنا من سيهدي نفسي وأتعافى بنفسي»: هذا عجب، وقد يتركك الله تقع في الإباحية عقوبة عليه"],
  ['L08', 39, 40, "إن تركك الله للشيطان غلبك بخبرته: «يراكم هو وقبيله من حيث لا ترونهم»"],
  ['L08', 40, 41, "لسانك يقول إن الهداية من الله وقلبك يقول «سأتركها وحدي»: ثغرة خفية جدًا، فتش عنها"],
  ['L08', 41, 44, "من لا يشاهد الإباحية لم ينجح باجتهاده وحده، كهدف لا تصنعه الهجمة وحدها بل عوامل ييسرها الله"],
  ['L08', 44, 47, "«تركت الإباحية بنفسي واجتهادي»: العجب يحبط العمل، فقد تترك الذنب ولا تقبل توبتك"],
  ['L08', 46, 46, "قصة قارون: قال «إنما أوتيته على علم عندي» فخسف به، وهذا عقاب الإعجاب بالنفس"],
  ['L08', 51, 61, "إن كانت التوبة من الله فما دوري؟ هل أنا مسير؟ أنت مختبر: تجتهد وتستعين به ولا تنسى فضله"],
  ['L08', 52, 55, "«الله لا يريد هدايتي لأني سيئ وهو يستقصدني»: ليس استقصادًا، الذنب ابتلاء واختبار"],
  ['L08', 53, 54, "لا تبرئ نفسك بقول «أعرف الرد»: فتش بصدق هل الفكرة داخلك، كي تمسكها وتعالجها"],
  ['L08', 55, 60, "كموظف أعطاه المدير أدوات: إن اجتهدت زادك الله، وإن جحدت فضله أو اغتررت تركك لنفسك"],
  ['L08', 60, 60, "كيف أستعين بالله وأنا أجاهد نفسي؟ اجتهد وقل: يا رب أعني، ما لي غيرك، أنت من يوفقني"],
  ['L08', 61, 62, "قل: يا رب أنا غلبان وليس بيدي شيء، أدخل بحولك وقوتك لا بنفسي"],
  ['L08', 63, 63, "هل يكفي أن أكتشف ثغراتي وأسدها؟ لا فائدة بلا توفيق الله، والشيطان يهد كل ذلك بنفخة واحدة"],
  ['L08', 64, 67, "«أشاهد الآن ثم أتوب»: تفكير بالتمني وأمن من مكر الله، فالتوبة ليست بمزاجك"],
  ['L08', 67, 68, "«كما امتنعت وقمت من قبل سأقوم ثانية»: ليس بمزاجك، خف أن يتخلى الله عنك"],
  ['L08', 68, 69, "«أقع مرة بعد مرة»: اختبار قد تسقط فيه فراجع نفسك، دون ظن أن الله يستقصدك"],
  ['L08', 70, 72, "«أشاهد هذه المرة وأتصرف أنا بعدها»: اتكال على نفسك، تبقى وحدك أمام الشيطان فتخسر"],
  ['L08', 70, 70, "لا تكتفِ بسماع الفكرة، قلها بنفسك لتترسخ داخلك، كمن يكتب الدرس وهو يذاكر ليحفظه"],
  ['L08', 81, 82, "لا تحارب وحدك ولا تكتفِ بسماع التسجيلات: ادخل المجموعة وشارك واطلب المساعدة"],
  ['L08', 82, 82, "انصح غيرك حتى لو كنت واقعًا أو تشاهد الإباحية الآن، فنصيحتك تؤثر فيك أنت أيضًا"],
  ['L09', 2, 3, "«إما أن أبطل كأنني معصوم وإما ما زلت في المستنقع قذرًا عاصيًا»: تخلص من هذه العقلية لتتقدم"],
  ['L09', 2, 3, "«ما قيمة تقدم صغير وأنا ما زلت أقع؟»: من يرمي كل طوبة لن يبني حائطًا، فقدّر كل طوبة"],
  ['L09', 3, 3, "كيف ألاحظ أنني أتقدم؟ في مدة المشاهدة وتكرار الوقوع ونوع المقاطع والاستمتاع والشعور بالذنب"],
  ['L09', 4, 4, "حين تتقدم ارصد ما تعلمته وساعدك على ذلك: هذا هو التقدم الحقيقي الذي ولّد تقدمك"],
  ['L09', 6, 6, "«وقعت في العيد مع الفراغ»: الوقوع نتيجة طريقة تفكيرك، وستتقدم تدريجيًا وأنت ما زلت تقع"],
  ['L09', 7, 7, "لماذا يوقعني مثير معين ولا يوقعني غيره؟ لأنك تستقبله بطريقة مختلفة، فابحث عن الفكرة التي تضعفك"],
  ['L09', 8, 9, "«أريد أن أشاهد أكثر حتى أشبع»: لن تشبع، كمن يزيد الأرغفة فتتعود معدته ويزداد وزنه"],
  ['L09', 10, 10, "كيف أثبت وأستمر في المقاومة؟ الترك نتيجة لا هدف، كالنجاح في الامتحان نتيجة المذاكرة"],
  ['L09', 11, 12, "«عرفت أن تفكيري خاطئ فلماذا ما زلت أقع؟»: المثالية جزء من شبكة أفكار تكونت عبر سنين"],
  ['L09', 12, 13, "هل سأتخلص من التشوهات تمامًا؟ لا، كلنا نقع فيها، والعبرة أن تقف مع التشوه حين ترصده"],
  ['L09', 13, 14, "«إذا تحركت شهوتي أشعر بالضعف فأستسلم»: لست إما حصينًا أو مستسلمًا، الضعف والقوة درجات"],
  ['L09', 14, 15, "«أجرب المشاهدة لأختبر قوتي أو أطمئن من سرعة القذف»: لا تختبر، هذا وضع البنزين على النار"],
  ['L09', 15, 15, "«أنا قوي وسأصمد أمام الفتنة»: سيدنا يوسف نبي ونجاه الله بمعجزة، أما أنت فضعيف فلا تختبر نفسك"],
  ['L09', 15, 16, "هل ضعفي أمام الشهوة عيب في رجولتي؟ كل رجل طبيعي كذلك، واحترام ضعفك جزء كبير من العلاج"],
  ['L09', 16, 18, "كيف أكتشف المبرر الخفي وراء وقوعي؟ اختر مرة بعينها وحللها، فالتفكير نفسه غالبًا يتكرر"],
  ['L09', 33, 34, "تشوه التصنيف (Labeling): قولك «أنا عصبي» يزيدك عصبية، نبوءة تحقق نفسها لأنك توقعتها"],
  ['L09', 34, 36, "لست مروحة تراقبها من الخارج: توقعك السقوط يزيد احتماله، كحيوان يتغير سلوكه إذا رُوقب"],
  ['L09', 37, 38, "«ما زلت أقع كل أسبوعين كما كنت»: تفكيرك تغير، فلا تتجاهل كل تغيراتك وتركز على المدة وحدها"],
  ['L09', 37, 38, "«لا أصمد أكثر من أسبوعين»: لا تجعلها قاعدة، ظروفها قد لا تتكرر، وتربصك بالموعد يثير شهوتك"],
  ['L09', 44, 46, "كيف أتخلص من التصنيف؟ بالكلمة السحرية «ساعات»: قل «ساعات أقع بعد أسبوعين»، فهي ليست قاعدة"],
  ['L09', 47, 48, "هل تضعف العادة السرية البصر والركب؟ طبيًا قد لا تكون فيها مشكلة، لكن فيها جانب إدماني"],
  ['L09', 47, 49, "«طبيب نصحني بالعادة السرية لتفريغ الشهوة بلا إباحية»: خيالاتها تجر إلى الإباحية، فالأفضل تركها"],
  ['L09', 48, 49, "لماذا يلجأ المتزوج إلى العادة السرية؟ لأنها أسهل، فالجماع يحتاج إلى تهيئة وليس كما في الأفلام"],
  ['L09', 50, 60, "«أقع الآن كي لا أقع في رمضان أو عرفة»: خدعة شيطان، فالهدف ترك العادة لا تأجيل الوقوع"],
  ['L09', 51, 53, "«أقع لأفرغ ذهني وأركز في العمل أو العبادة»: حيلة من الشيطان، تعزز العادة وتزيد تعلقك بها"],
  ['L09', 56, 62, "«أقع اليوم وأرتاح»: قد تقع بعده وبعده لأنك غذيت العادة فقويت، فلا تنظر تحت قدميك"],
  ['L09', 60, 62, "مثال الشجرة لابن القيم: من يؤجل خلعها تقوى هي ويضعف هو، والوقوع اليوم يقوي العادة"],
  ['L09', 63, 66, "«سأقع على أي حال فلأقع الآن، غصبًا عني»: تكرار الوقوع بنمط لا يعني أنك مجبر عليه"],
  ['L09', 65, 66, "«أنا مُكره على الوقوع»: دقات قلبك غصب عنك ولا تحاسب عليها، أما الوقوع فمن أجبرك عليه؟"],
  ['L09', 67, 71, "«شهوتي تنغز عليّ كل أسبوعين أو ثلاثة رغم التدين وغض البصر»: هرمونات وغريزة، طبيعي جدًا"],
  ['L09', 69, 70, "هل يمنع التدين والبعد عن النساء تحرك الشهوة؟ لا، ومن لا تتحرك شهوته هو الذي عنده خلل"],
  ['L09', 72, 73, "هل يجب أن أفرغ شهوتي كلما ألحت علي؟ هذا غير منطقي، واسأل نفسك من أين جاء شعور «لا بد»"],
  ['L09', 75, 81, "«محروم من حقي ومظلوم والزواج بعيد»: لو نلت الجنس وفقدت أهلك وعملك فلن تسعد، السعادة منظومة"],
  ['L09', 83, 83, "«أشعر أنني أدور في الدائرة نفسها»: أنت تتقدم، والإحباط من «إما ترك تام أو لا فائدة»"],
  ['L09', 85, 87, "«أنا أعاني لأن رغبتي لا تُلبى»: تسميتها معاناة تضخيم، هي ظروف غير مهيأة ولا أحد يأخذ كل شيء"],
  ['L09', 90, 90, "«سأبقى في حرب مع الغريزة حتى أموت»: هذا هو الاختبار، ومن ترك نفسه لغرائزه آذاها كشهوة الأكل"],
  ['L09', 92, 93, "كيف أستفيد من المجموعة؟ ادخل بتلقائية، اشتكِ وقل إنك وقعت، واطلب المساعدة أو ساعد غيرك"],
  ['L10', 2, 3, "«لا فائدة، أنا لا أتحسن»: هذا هو الكلام الأسهل، قاومه وقدّر كل طوبة، فالحائط يُبنى طوبة طوبة"],
  ['L10', 4, 6, "«كيف وقعت؟»: الوقوع كالرسوب في الامتحان نتيجة لا مشكلة، والمذاكرة هي علاج أفكارك وقناعاتك"],
  ['L10', 7, 8, "الوقوع كصداع سببه ضرس مسوس: المسكن لا يكفي، وسيعود ما دمت لم تعالج السبب"],
  ['L10', 8, 9, "«وقعت وحزنت كثيرًا»: ليست آخر الدنيا، انشغل بكيف وقعت وعالج الثغرة، فهذا دليل تقدم"],
  ['L10', 10, 12, "هل الانتكاسة رجوع إلى نقطة الصفر؟ لا، الوقوع عرض، والسبب تحسن فخفت حدته وتكراره ومدته"],
  ['L10', 12, 15, "هل عد الأيام مفيد؟ نعم مؤشرًا بين مؤشرات لا هدفًا، والعبرة بمجموعها: أتقدم أم أتراجع؟"],
  ['L10', 15, 17, "ما أصل مشكلة الإباحية؟ منظومة قناعات عن نفسي والشهوة والنساء والضغوط والحرمان، وهي ما نعالجه"],
  ['L10', 18, 19, "ما علامات تحسني غير عدد الأيام؟ التكرار والمدة والاستمتاع وتأنيب الضمير وهدوء نظرتي للنساء"],
  ['L10', 20, 21, "«أشعر أني رجعت من البداية»: اسأل نفسك هل ما زلت مقتنعًا بأفكارك القديمة؟ إن تغيرت فلم ترجع"],
  ['L10', 22, 23, "«أريد أن أقتل شهوتي»: ستظل معرضًا للإغراء ما دامت لك شهوة، والنبي نهى صحابة عن الاختصاء"],
  ['L10', 23, 24, "«أخاف من ألم الترك وأعراض الانسحاب»: ستتألم في كل الأحوال، فاختر في أي اتجاه تتألم"],
  ['L10', 25, 28, "«إن لم أفرغ شهوتي سيصيبني احتقان»: عميل قال ذلك كان سليمًا، ومشكلاته جاءت من الإباحية نفسها"],
  ['L10', 29, 32, "«العادة السرية تنشط الدورة الدموية»: صحيح نظريًا، لكن إن فتحت لها الباب دخلت معها الإباحية كلها"],
  ['L10', 32, 34, "من فتح لنفسه باب الإباحية ركب زحليقة: لا يعلم أين سيمسك نفسه ولا أين سيقف"],
  ['L10', 34, 36, "«سأختنق وأشعر بالنقص بلا إباحية»: ستدفع ثمنًا معها وثمنًا بدونها، فأيهما أنت مستعد لدفعه؟"],
  ['L10', 35, 35, "هل تعطيني الإباحية شيئًا فعلًا؟ نعم، اعترف بذلك وبأنك ستتعب في تركها، لكن لها ثمنها أيضًا"],
  ['L10', 36, 37, "تمرين: اكتب في ورقة ثمن البقاء داخل الإباحية وثمن الخروج منها، وعلقها أمامك"],
  ['L10', 38, 40, "«أفهم في الجلسات وأنسى كل شيء حين تبدأ الشهوة»: معرفة الفكرة ليست اقتناعًا بها"],
  ['L10', 39, 39, "ماذا أقول لنفسي حين أوشك على الوقوع؟ لا توجد فكرة سحرية توقفك فجأة، الهدف تغيير القناعة"],
  ['L10', 41, 42, "هل تنفع التنمية البشرية وتوكيدات «أنا واثق، أنا أقدر»؟ كلام فارغ، يسخّنك ولا يهدم قناعة متجذرة"],
  ['L10', 42, 42, "«أفعل ما لست مقتنعًا به»: مستحيل، فخلف كل سلوك قناعة، وحتى الغريزة تجد لها ما يبررها"],
  ['L10', 42, 44, "المازوخية أو المثلية الجنسية: قد تنشأ من طفولة قاسية، وتثبتها مبررات إن زالت توقف السلوك"],
  ['L10', 44, 46, "«أعرف الصواب وأقع ساعة الشهوة»: حدد القناعة المدفونة، فكريم الحبوب لا ينفع بعيدًا عن الحبة"],
  ['L10', 46, 48, "كيف أحول الفكرة إلى قناعة؟ اكتشف القناعة الخاطئة وافهم خطأها فتزول ويحل الصواب مكانها تلقائيًا"],
  ['L10', 48, 50, "ماذا تفعل بي كلمة «أنا مدمن»؟ ترفع عنك المسؤولية وتعمم المشكلة وتجعلك تتوقع الوقوع"],
  ['L10', 51, 51, "لماذا يصفني الطبيب بالمدمن ولا أصف نفسي؟ هو يصنف ليعالجك، أما أنت فتتأثر بأفكارك عن نفسك"],
  ['L10', 57, 57, "«أشعر أني ضعيف وينقصني شيء»: أعد سماع الكورس واللقاءات، فكلما ارتفع مستواك فهمت جديدًا"],
  ['L10', 58, 58, "هل يكفي أن أعرف أسماء التشوهات؟ لا، العبرة أن تكتشف التشوه داخلك لا أن تجمع معلومة جديدة"],
  ['L10', 59, 60, "«مشكلة النوم تسبب لي انتكاسات»: أحيانًا يكون إدمانًا للترفيه والسهر، فعالج رغبتك في إطالة السهر"],
  ['L11', 1, 2, "«إما أن أُشفى وإما لم يحدث شيء»: نظرة تبطئك، درّب نفسك على رؤية التقدم مهما صغر"],
  ['L11', 2, 2, "أين أرى تقدمي إن لم يظهر على سلوكي؟ في أفكارك ومشاعرك تجاه الإباحية، وهذا هو الأهم"],
  ['L11', 4, 6, "«تباعدت وقعاتي لكني حين أقع أقع بشدة»: تركيزك على الوقوع لا التقدم، كمن يعيب ملح الطعام"],
  ['L11', 7, 8, "ماتشينج ومس ماتشينج: أترى في قميصين كاروهات التشابه أم اختلاف اللون؟ هكذا تميل في رؤية الواقع"],
  ['L11', 8, 10, "هل أركز على تقدمي أم على نقصي؟ في البداية على ما يقربك من هدفك، كبناء حائط طوبة طوبة"],
  ['L11', 10, 14, "متى أنظر إلى نواقصي ولماذا أقع؟ بعد بناء أساس قوي، كأن تقع مرة كل شهرين أو ثلاثة"],
  ['L11', 13, 13, "«تقدمت ثم وقعت فالمحصلة صفر»: هكذا تهدم نفسك ولن تبني شيئًا، شجعها على ما تقدمته"],
  ['L11', 15, 15, "«أتضايق جدًا مع كل زلة»: تقبل التقدم التدريجي لتبني عليه، ولومك لنفسك يهدم الأساس"],
  ['L11', 16, 17, "«أريد أن أترك الإباحية فجأة»: لم تسقط فجأة ولن تصعد فجأة، بل مرة كل يوم ثم كل أسبوع ثم كل شهر"],
  ['L11', 16, 17, "«ضاعت مني سنين وأريد التعافي بسرعة»: كلما استعجلت ضاعت سنين أكثر، فتقبل أن الصعود منحنى تدريجي"],
  ['L11', 18, 19, "«أكره نفسي بعد الزلة وأشعر أني سأبقى هكذا للأبد»: درب نفسك أن تراها وقعة إلى الأمام"],
  ['L11', 20, 24, "«أدمنت منذ صغري ولا أذكر نفسي بلا إدمان»: تقسيم الحياة إلى إدمان وتعافٍ تفكير أبيض وأسود"],
  ['L11', 24, 27, "«ما دمت أقع ولو مرة في السنة فأنا مدمن»: من يقع مرة في الشهر ليس كمن يقع كل يوم"],
  ['L11', 25, 26, "هل تباعد الوقعات هو المقياس الوحيد للتقدم؟ لا، هو معيار من معايير، ونذكره للتبسيط"],
  ['L11', 27, 29, "«ماذا فعلت؟ ما زلت مدمنًا»: كلمة يوقعك بها الشيطان بعد تقدمك، لذلك كلمة مدمن خطيرة"],
  ['L11', 32, 32, "كيف أتخلص من التفكير بالأبيض والأسود؟ ليست خطوات، بل واجه القناعة المبنية عليه كلما ظهرت"],
  ['L11', 33, 38, "«تعبت وأنا لا أنفع»: اليأس شهوة تريحك من الاجتهاد، كالحائر بين القمصان يقول: لن أشتري"],
  ['L11', 39, 39, "«الإدمان متمكن مني وأشاهد غصبًا عني»: كلام يريحك من ضغط التفكير ومحاولة التغيير"],
  ['L11', 40, 43, "«وقعت ولا جديد»: قبل أن تسأل لماذا، اسأل كيف كانت أفضل من سابقتها: مدة أقل؟ ضمير أيقظ؟"],
  ['L11', 44, 45, "«أخاف أن أموت على هذا الذنب»: لا أحد يضمن خاتمته، بكى لها سفيان الثوري، واجتهادك عمل صالح"],
  ['L11', 46, 46, "«أتوب وأعزم ألا أعود ثم أقع»: التوبة الصادقة والعزم واجبان كل مرة، ومع ذلك قد تقع ثانية"],
  ['L11', 46, 47, "«التعافي تدريجي، إذن أقع بالتدريج»: لا، تب بصدق كل مرة واعزم ألا تعود، ولا تتخذه حجة"],
  ['L11', 47, 49, "الفرق بين تقبل الوقوع والرضا به: كمن يذهب إلى عمله في المطر والبرد وهو لا يحب ذلك"],
  ['L11', 49, 51, "هل أقلل بالتدريج عمدًا كمن يقلل علب السجائر؟ يفشل دائمًا، لأنه يطفئ الشعور بالذنب"],
  ['L11', 51, 52, "كيف أتعامل مع ضميري بعد الوقوع؟ لا تجلد نفسك ولا تطفئه، غذِّه حتى يمنعك المرة القادمة"],
  ['L11', 55, 55, "«أنا مثالي، بيرفكشنست»: هذه خيبة لا ميزة تفخر بها، تظنها تدفعك إلى الأمام وهي ترجعك إلى الوراء"],
  ['L11', 57, 58, "الفرق بين الشعور بالذنب وجلد الذات: الندم صحي يمنعك، والجلد أن تحتقر نفسك لأنك أذنبت"],
  ['L11', 58, 60, "هل أصل إلى تعافٍ تام فلا أذنب؟ لا أحد معصوم، ويوسف النبي استعاذ بالله، فلا تظن أنك قوي"],
  ['L11', 60, 60, "كل ما يقربك من اليأس بعد الوقوع، كجلد الذات، من الشيطان: يجب أن تقوى وتريد أن تقوم"],
  ['L11', 63, 63, "«أعرف أن الله يراني ومع ذلك أقع»: قناعات خفية تضربك من تحت الحزام هي التي توقعك، فافهمها"],
  ['L12', 3, 4, "«لم أتغير ولا جديد»: لن تصحو فتجد كل شيء تغير، التغيير «تاتا تاتا» خطوة خطوة، فقدّر الصغير"],
  ['L12', 7, 7, "«وصلت إلى أربعين يومًا ثم رجعت بعنف»: لا تحبط، تصعد بالتدريج وأنت تقع، فافهم كيف وقعت"],
  ['L12', 8, 8, "هل عدد أيام الامتناع هو الهدف؟ لا، مؤشر مهم لا تستهن به، لكنه ليس مرجعك الوحيد للتقدم"],
  ['L12', 11, 11, "هل أنا مسؤول عن أفعالي؟ نعم ما دمت عاقلًا، فالعقل مناط التكليف: «رفع القلم عن ثلاث»"],
  ['L12', 11, 12, "لماذا أفعل الخطأ؟ لأن وراءه قناعات أنت مقتنع بها، وتغييرها أساس تغيير أي سلوك"],
  ['L12', 12, 15, "«لن تذهب الشهوة حتى أشاهد فأركز»: تشوه التنبؤ، عقلك ليس متفرغًا لها، وستمر كأي شعور إن تقبلتها"],
  ['L12', 15, 19, "لماذا تحلو كل البنات في عيني فجأة مع أني أغض بصري ولا أشاهد؟ دورات هرمونية طبيعية تأتي وتذهب"],
  ['L12', 20, 23, "«أنا مستثار، إذن أنا محتاج إلى الجنس»: لا، أنت مستعد له فقط، كالمتوضئ الجاهز للصلاة"],
  ['L12', 24, 25, "لماذا أغض بصري عن البنات؟ لأن النظر يجهز جسدك لشيء لن تفعله، فلماذا تشغله من الأول؟"],
  ['L12', 26, 28, "ماذا أقول لنفسي حين أُستثار؟ «أنا مستعد لا محتاج»: أقدر على الفعل ولست مضطرًا إليه الآن"],
  ['L12', 29, 29, "«أغرق في التخيلات الجنسية فتزيد شهوتي»: لماذا تشغل في نفسك شيئًا لن تستخدمه الآن؟"],
  ['L12', 33, 34, "«الشهوة رغبة ضاغطة ملحة»: إن فسرتها احتياجًا زادت، وإن رأيتها استعدادًا يمر قدرت أن تديرها"],
  ['L12', 34, 35, "«أنا مستثار فلا بد أن أمارس»: ليس لازمًا، هذا تشوه الشودينج، أنت تقدر ولست مضطرًا"],
  ['L12', 34, 34, "«أكلت حارًا أو سي فود أو شربت جنزبيلًا فاستثرت»: مجرد استعداد زائد سيمر، ولا يلزمك أن تمارس"],
  ['L12', 37, 38, "«تحسنت ثم وقعت ثانية»: سلوكك طبقات، كل طبقة تزيلها تحسنك، وقد توقعك طبقة أخرى بعدها"],
  ['L12', 38, 40, "«أنا محبط ولا شيء يعالجني»: حضورك دليل استعدادك، ابدأ واصبر، أغلب الشباب قالوا مثلك"],
  ['L12', 38, 39, "«لن ينفع معي شيء»: الإحباط لعبة من الشيطان، واليأس شهوة تريحك لأنك تتوقف عن المحاولة"],
  ['L12', 39, 39, "لمن أجاهد نفسي؟ لنفسك لا لغيرك: «اللي بياكل على ضرسه بينفع نفسه»، فاستعن بالله ولا تعجز"],
  ['L12', 41, 42, "«أمنع نفسي بالعافية مدة وسأصير بخير»: لا يحدث، الأمر فن وصبر وسياسة للنفس وفهم لها"],
  ['L12', 43, 43, "هل ترك الإباحية يعني أن تنعدم شهوتي وأرى البنات أخواتي؟ لا، ولذلك فُرض الحجاب وغض البصر"],
  ['L12', 43, 44, "«أستعر من شهوتي»: لا تستعر منها ولا تخجل، خلقها الله، تقبلها واحضنها لتعرف كيف توجهها"],
  ['L12', 43, 44, "«يقولون عني شهواني وعيني زائغة»: هكذا خُلقت، ولولا الشهوة ما تزوج الرجل وتعب ليبني بيتًا"],
  ['L12', 46, 46, "«حين أغضب أطفئ غضبي بالإباحية فورًا»: تذكر أن المشاعر مؤقتة وستذهب وحدها"],
  ['L12', 46, 47, "«أؤجل سماع الكورس كل مرة»: اسمع خمس دقائق أو عشرًا وأغلق، لست تذاكر لامتحان فلا تضغط نفسك"],
  ['L12', 48, 48, "«أنقطع عن الكورس فأعيده من أوله»: لا، ستبقى في أول نصف ساعة، أكمله بنصف استيعاب ثم أعد سماعه"],
  ['L12', 50, 53, "«أصلي وأقرأ القرآن وألعب رياضة وأقع»: أكملها، لكنها كالرياضة للمريض لا تغني عن الدواء"],
  ['L12', 52, 53, "ما العلاج إذن مع العبادة والرياضة؟ أن تكتشف كيف تقع ولماذا، ومن أي ثغرة يخدعك الشيطان"],
  ['L12', 54, 55, "«أنتكس مرة بعد مرة منذ شهور»: ارصد تقدمك، فالصاعد يقع أيضًا لكن كل وقعة أحسن مما قبلها"],
  ['L12', 57, 57, "«الفكرة الجنسية هي التي أوقعتني»: ليست الفكرة بل أنت، فالاسترسال في الخيال تفكير متعمد"],
  ['L12', 57, 58, "كيف أتجنب جلد الذات؟ افصل ذاتك عن شعورك وأفكارك وسلوكك: «هذا مجرد شعور يمر وليس أنا»"],
  ['L12', 60, 60, "«أنا فاشل ولن أكون إنسانًا طبيعيًا أبدًا»: هذا تشوه التعريف، أن تخلط بين ذاتك وأفكارك"],
  ['L12', 60, 60, "هل أنتظر حتى أنهي الكورس لأحضر اللقاءات؟ لا، احضر وأنت تسمعه، لكن الكورس هو الأساس"],
  ['L12', 63, 63, "هل يكفي حجب المواقع أو الرياضة أو الانشغال؟ ليست علاجًا بل عوامل مساعدة مهمة، فاستعملها"],
  ['L12', 64, 64, "«إن بقيت وحدي سأشاهد»: انزل، كلم صديقًا، صلِّ أو اذهب إلى الجيم، فهذا يساعد وإن لم يعالج"],
  ['L12', 65, 65, "«أشاهد فيلمًا أو مسلسلًا وأشعر أنه يثيرني»: أغلقه، فهذا عامل مساعد مهم وإن لم يكن العلاج"],
  ['L12', 68, 70, "«الوقوع طبيعي في التعافي، فلأقع إذن»: ثغرة تفتحها بنفسك، وكل وقعة تؤخرك وتزيد تعلقك"],
  ['L12', 68, 70, "ما الفرق بين تقبل الوقوع والرضا به؟ تتقبله لأنه طبيعي في الطريق، لا أن توقع نفسك بمزاجك"],
  ['L13', 3, 4, "«أريد أن أترك الإباحية فجأة»: هي نظام تكوّن على مدار سنين، فلا يتفكك إلا تدريجيًا"],
  ['L13', 4, 5, "«أنتظر فرقعة أو تغيرًا ضخمًا يوقفني»: لن يحدث، تعمد رؤية التقدمات الصغيرة وإلا فلن تتقدم"],
  ['L13', 5, 6, "كيف أتقدم وأنا ما زلت أقع؟ انظر إلى إدراكك ورغبتك ونوع المشاهدة ومدتها والفترات بينها"],
  ['L13', 6, 6, "«صبرت ثلاثين يومًا لأول مرة»: شيء تغير داخلك، فادرسه وافهمه لتحافظ عليه"],
  ['L13', 7, 7, "«ما زلت أقع وما زلت مدمنًا»: تبكيت نفسك يستنزف طاقتك، ورؤية التقدم الصغير تعطيك طاقة"],
  ['L13', 7, 7, "أن تقع ثم تقوم فورًا دون جلد للذات ولا يأس: هذا في حد ذاته تقدم يقويك"],
  ['L13', 13, 13, "«لن أتعافى أبدًا من شوقي للإباحية»: غير صحيح، الشوق يُعالج، لكنك تبقى معرضًا للفتنة"],
  ['L13', 13, 14, "«أنا مدمن وسأظل مدمنًا»: لا تصف نفسك بهذا أبدًا، فكلمة مدمن تشوه معرفي"],
  ['L13', 14, 15, "الفرق بين الفكرة والقناعة: قد تقول إن اسمك علي دون أن تقتنع، والمطلوب تغيير القناعة"],
  ['L13', 15, 15, "ماذا أقول لنفسي حين أوشك على الوقوع؟ لا عبارة تمنعك، بل غيّر القناعة التي عندك"],
  ['L13', 16, 19, "لماذا تقدمت بقوة أول الكورس ثم تراجعت؟ ذهب الحماس فانكشفت قناعات لم تتغير بعد"],
  ['L13', 17, 18, "حديث «لكل عمل شرة ولكل شرة فترة»: بعد الحماس فتور، فليكن لك حد أدنى تحافظ عليه"],
  ['L13', 20, 20, "«قررت التوقف فانقطعت شهرًا»: الاندفاع وقوة الإرادة لا يكفيان ما لم تتغير من الداخل"],
  ['L13', 21, 22, "هل الحماس سيئ؟ لا، «الغربال الجديد له شدة» كبداية شغل جديد، استغله ولا تعتمد عليه"],
  ['L13', 23, 24, "كم قناعة أحتاج أن أغير؟ كثيرة وتزيد كلما طال وقوعك، وتخرج من الحفرة واحدة واحدة"],
  ['L13', 24, 24, "كيف أغرس القناعات في نفسي؟ ليست غرسًا ولا إقناعًا، افهم خطأ قناعتك فتتغير وحدها"],
  ['L13', 25, 25, "محاور التغيير الأربعة: الرغبة في التغيير، ثم القرار، ثم تصميم التغيير، ثم تثبيته"],
  ['L13', 26, 27, "«للشيطان مداخل كثيرة يوقعني منها»: كلما سددت مدخلًا من العشرة نقصت، حتى تنتهي بإذن الله"],
  ['L13', 29, 29, "«سأشاهد ثم أتوب بعدها»: هذه ثغرة التفكير بالتمني، ما أدراك أن الله سيوفقك للتوبة؟"],
  ['L13', 30, 30, "ماذا أسمع بعد الكورس الأساسي إن لم أقدر على كل التسجيلات؟ اللقاء الأول والثاني والثامن"],
  ['L13', 30, 33, "«أزلت سببًا فظهر غيره»: المشكلة طبقات، وكل قناعة تزيلها تضعف السلوك وتنبهك لما بعدها"],
  ['L13', 33, 33, "«أشاهد لكنني لم أعد أستمتع وأتضايق»: ضميرك بدأ ينبهك أكثر، وهذا تقدم"],
  ['L13', 35, 37, "«كان مقطع أو صورة في مجلة يكفيني والآن أبحث بالأيام»: المتعة لا آخر لها، تتعودها فتطلب أقوى"],
  ['L13', 37, 37, "«سأشاهد مقطع خمس دقائق ولن يفرق»: بل يفرق، فالمرة القادمة لن يكفيك وستطلب الأقوى"],
  ['L13', 38, 39, "المحتوى الشاذ قد ينتقل إلى الواقع: تطلب من زوجتك ما تنفر منه فتتغير نظرتها إليك"],
  ['L13', 39, 41, "«وصلت إلى محتوى شاذ جدًا»: لا تخف ما دمت تعالج الإباحية، فهذه الرغبات تجف مع الوقت"],
  ['L13', 42, 42, "ما زلت أقع، فهل أقلق؟ انظر إلى اتجاهك: إن كنت تغرق أكثر فخف، وإن كنت تخرج فاطمئن"],
  ['L13', 43, 43, "توقفت سنة ونصفًا ثم رجعت: إما كبت بالمنع بلا علاج، أو تركت نفسك تكتسب القناعات ثانية"],
  ['L13', 43, 44, "«توقفت فلن أرجع أبدًا»: لا، كلنا معرضون للفتنة، ويوسف عليه السلام خاف على نفسه"],
  ['L13', 44, 44, "«لا أعرف كيف أحدد مداخل الشيطان»: حدد مدخلًا واحدًا واعمل عليه، ثم انتقل إلى الثاني"],
  ['L13', 46, 46, "هل ورد القرآن وقيام الليل يعينان على الترك؟ نعم، كل ما يقربك من الله يبعدك عن الذنب"],
  ['L13', 47, 55, "لماذا أكتفي بالإباحية ولا أزني؟ لأنك تستعظم الزنا وتخاف الله، وهذا في ذاته درجة من التقوى"],
  ['L13', 55, 57, "قصة أصحاب الغار: ترك الزنا بابنة عمه في آخر لحظة خوفًا من الله، فنجاه الله بهذا العمل"],
  ['L13', 58, 58, "«أتركها لأنها إدمان وتعزلني»: هذا جزء، أما الأساس فرضا الله والخوف من الآخرة"],
  ['L13', 59, 60, "«الإباحية تهز ثقتي وتضعف شخصيتي»: من يرتكب الكبائر قد يكون أوثق منك، فليست هذه مشكلتك"],
  ['L13', 59, 59, "«أصحاب الكبائر فتح الله عليهم في الدنيا»: هذا ابتلاء واختبار أيضًا، والمهم ما تجده في الآخرة"],
  ['L13', 60, 62, "«الإباحية تفقدني التركيز وتخفض درجاتي»: ليس شرطًا، فهناك من يشرب الحشيش وينجح، اتركها لله"],
  ['L13', 63, 63, "هل حضور اللقاءات المباشرة إلزامي؟ لا، لكنه يفرق معك كثيرًا وعلامة طيبة على أنك ستتقدم"],
  ['L13', 65, 65, "هل يساعدني تغيير السكن والانشغال مع رفقة؟ عامل مساعد وليس العلاج، فابحث معه عن ثغراتك"],
  ['L13', 67, 67, "«هدفي أن أتوقف عن الإباحية»: اجعل هدفك تغيير قناعاتك، والتوقف نتيجة تأتي بعد ذلك"],
  ['L13', 69, 70, "لماذا أعود بعد فترة توقف؟ منعت نفسك بالقوة بلا اقتناع، كصاحب الحمية القاسية يسمن ثانية"],
  ['L13', 71, 71, "لا تكتف باللقاءات: كلم زملاءك في المجموعة حتى لو لم تقع، واسألهم متى وقعوا وماذا تعلموا"],
  ['L13', 72, 72, "هل أفصل الدين عن العلاج كالمنظور العلماني؟ لا، فالدين هو المكون الأساسي لقناعات المسلم"],
  ['L14', 1, 2, "«أنام وأصحو فأجدني قد توقفت»: «ده في المشمش»، خيال طفولي، فالتقدم لا يحدث إلا تدريجيًا"],
  ['L14', 2, 3, "«لم أتقدم في شيء»: لو فكرت ستجد، وتحقيرك لكل تقدم صغير يهدم ما تبنيه فلا تصل"],
  ['L14', 4, 5, "ثبتُّ شهرين ونشرت ذلك فوقعت، هل هو حسد؟ لا، مسار طبيعي تظهر فيه أسباب لم تعالج بعد"],
  ['L14', 5, 5, "«كلما حكيت عن تقدمي فسد»: بالعكس، أن تحكي عنه يثبته، وألا تحكي هو ما يفسده"],
  ['L14', 6, 7, "«ما زلت أقع فأنا لا أتقدم»: الجملة السحرية «أتقدم رغم أني ما زلت أقع»، كمدة ومتعة أقل"],
  ['L14', 7, 8, "كيف أقيس تقدمي؟ «كي بي آيز»: قارن كل شهر بسابقه بخمسة مؤشرات أو ستة، فالأيام وحدها قد تضللك"],
  ['L14', 9, 9, "«امتنعت سنة كاملة لكن نفسي تشتهيها»: لم تبلغ الهدف بعد، فالهدف ألا ترغب فيها من داخلك"],
  ['L14', 10, 10, "حين تحكي تقدمك اسأل: لماذا حدث هذه المرة؟ وما الذي تغير داخلي فغيّر سلوكي؟"],
  ['L14', 10, 13, "سياق الوقوع: سهر وخلوة وغياب الزوجة، حدد سياقاتك لتلتقط أي تقدم يحدث فيها"],
  ['L14', 14, 18, "احتقرت عشرة أيام نظيفة فصرت أقع كل يوم: «مدمن أو غير مدمن» تفكير بالأبيض والأسود"],
  ['L14', 17, 18, "«وقعت مرة وخربت، فلا فرق بين مرة وعشر»: لا تستوي مشاهدة كل يوم ومشاهدة كل شهر أو سنة"],
  ['L14', 18, 19, "هل أنا مدمن؟ الفعل فيه صفات إدمانية بدرجات، لكنها صفة للفعل لا لك، فلا تلصقها بنفسك"],
  ['L14', 19, 19, "هل إدمان الإباحية جسدي؟ الجزء الجسدي صغير جدًا من المعادلة، والإدمان حقيقي لكنه درجات كثيرة"],
  ['L14', 20, 20, "الإحباط شهوة: يريحك لأنه يجعلك تكف عن المحاولة بحجة أن الأمر قد فسد"],
  ['L14', 23, 30, "«كلما شاهدت ستنزل بي مصيبة»: كممتحن فوق رأسه مراقب يصفعه لكل خطأ، لا يستطيع الحل"],
  ['L14', 29, 31, "«أخاف من الوقوع حتى أقع»: كثرة الخوف أشبه بالهوس، تفقدك السيطرة والاتزان فلا تفكر جيدًا"],
  ['L14', 32, 37, "«ما نزل بلاء إلا بذنب»: لا يعني أن كل ذنب يتبعه بلاء، كما أن ليس كل من يعمل يغتني"],
  ['L14', 38, 43, "هل كل مصيبة بسبب ذنوبي؟ الذنوب سبب لا السبب الوحيد، فالنبي أتقى الخلق ومات ستة من أولاده"],
  ['L14', 43, 43, "هل يوقعني الشيطان بأدلة دينية؟ نعم، يقول لك «قال الله وقال النبي» وهو يفهمك المعنى خطأ"],
  ['L14', 44, 46, "لماذا يقربك الرعب من المصيبة إلى الوقوع؟ لأن مواجهة الإغراء تحتاج أن تكون راكزًا متزنًا"],
  ['L14', 47, 47, "متى يكون الخوف صحيًا؟ أن تخاف أن تغضب الله دون رعب يفقدك عقلك وتركيزك واتزانك"],
  ['L14', 48, 48, "لا تعالج وسوسة الإباحية بوسوسة دينية: بعض المدارس النفسية تعد إدمان الجنس وسواسًا"],
  ['L14', 49, 51, "«شاهدت ولم يحدث لي شيء»: من كان رادعه خوف المصيبة وحده يتمادى حين لا تنزل"],
  ['L14', 50, 52, "«لماذا يعاقبني الله أنا وغيري يعصي وهو منعّم؟» هذا السخط أخطر من الإباحية نفسها"],
  ['L14', 53, 54, "«الله يترصدني عند كل معصية»: الله منزه عن ذلك، وقد يبتلي العبد ليؤدبه ويكفر ذنبه"],
  ['L14', 55, 56, "«أخجل أن أدعو الله بعد الذنب»: قد يدل نقصان رجائك على اعتمادك على عملك، والله يعطي تفضلًا"],
  ['L14', 57, 58, "انشغلت بالعمل فنسيت الإباحية، هل تحسنت؟ مدة الانقطاع وحدها لا تكفي، فقد يكون سببها الانشغال"],
  ['L14', 58, 59, "«منقطع منذ فترة، فلا بأس بمرة»: طول الانقطاع نفسه قد يكون سياقًا يوقعك فانتبه له"],
  ['L14', 59, 60, "«الرغبة في المشاهدة طبيعية»: الطبيعي حب النساء، وهو غريزة تُهذب فلا تستمتع بهن في الحرام"],
  ['L14', 60, 60, "هل أفقد الرغبة في الفرجة تمامًا؟ المقصود الفرجة الحرام، أما الرغبة في النساء فشيء آخر"],
  ['L14', 61, 61, "لن تشبع مهما شاهدت: الشهوة لا آخر لها، فقف عند قدر الحلال قبل الكبائر والنار"],
  ['L14', 62, 62, "«سأشاهد هذه المرة وحسب»: تفتح على نفسك باب فتنة وتغذي داخلك شيئًا سيئًا"],
  ['L14', 63, 64, "هل تمنع المعاصي إجابة الدعاء؟ هي سبب لا السبب الوحيد، فالله استجاب لكفار دعوه في البحر"],
  ['L14', 65, 65, "هل مدة الانقطاع مؤشر على علاج الإدمان الجسدي؟ نعم، لكن لا تعتمد عليها مؤشرًا وحيدًا"],
  ['L14', 66, 67, "أعراض الانسحاب وتعويض الدوبامين بعد الترك: ترقبك لها في حد ذاته يزيدها، فلا تركز عليها"],
  ['L14', 66, 67, "«لا أستطيع المذاكرة لأني تركت الإباحية»: لضعف التركيز مئة سبب كقلة النوم، فابحث عن الحل"],
  ['L14', 68, 70, "توقفت لأخطب فتاة ثم عدت حين خُطبت: الدافع الخارجي مؤقت، والعلاج تغيير القناعات"],
  ['L14', 69, 69, "«أشاهد حين أُحبط»: غيرك يذهب إلى الجيم أو المقهى، فاكتشف القناعات التي تعلقك بالإباحية"],
  ['L14', 70, 71, "«ما جاتش من مرة، لن تضرني»: بل تضرك، فهي تزيد تعلقك ومبرراتك لأن نظامك النفسي مترابط"],
  ['L14', 71, 72, "«أنا ثابت منذ مدة فلا بأس أن أشاهد»: إعجاب بالنفس، فالثبات توفيق من الله يُشكر بالطاعة"],
  ['L14', 72, 74, "دعاء يوسف عليه السلام و«يا مقلب القلوب ثبت قلبي»: الأنبياء سألوا الثبات فلا تأمن نفسك"],
  ['L14', 74, 75, "«قلّت رغبتي بعد الترك وأخاف على رجولتي»: ما دام الانتصاب الصباحي موجودًا فأنت بخير طبيًا"],
  ['L14', 74, 76, "«أشاهد لأطمئن على رجولتي»: هذه حجة، فمن عنده مشكلة يذهب إلى الطبيب لا إلى الإباحية"],
  ['L14', 75, 76, "«الانتصاب الصباحي لا يحدث لي»: قد يكون لقلة رياضة أو نقص فيتامينات أو تغذية، والمشكلة للطبيب"],
  ['L14', 83, 84, "هل الثغرات لا تنتهي؟ بل تنتهي، وتحسن مؤشراتك دليل على أنك أغلقت بعضها"],
  ['L14', 84, 84, "كيف أحدد ثغراتي؟ ابدأ من السياقات: أكمل الكورس الأساسي ثم اللقاء الأول والثاني والثامن"],
  ['L15', 2, 4, "«سأسمع الكورس حين أتفرغ ويصفو ذهني»: ابدأ بعشر دقائق كل يوم، فشيء أفضل من لا شيء"],
  ['L15', 3, 4, "«أريد سماع الكورس كله في جلسة واحدة بورقة وقلم»: مثالية لا تلزمك، تكفي عشر دقائق يوميًا"],
  ['L15', 7, 7, "«أريد أن يحدث التغيير بضغطة زر فأشفى»: هذا لا يحدث أبدًا، وتخيله جزء كبير من المشكلة"],
  ['L15', 7, 9, "«أمسك نفسي وأعد الأيام ولا أكمل أكثر من أسبوع»: تعالجها بالقوة فتنفجر فجأة"],
  ['L15', 9, 11, "متى قد ينفع الترك بالقوة؟ إن استطعت اعتزال البيئة، كمن تعلق بفتاة فحظرها أو سافرت"],
  ['L15', 11, 13, "قصة قاتل المئة نفس: من تمام التوبة أن تترك البيئة التي تذكرك بالمعصية"],
  ['L15', 14, 16, "مدمن المخدرات يعتزل أصحابه ومنطقته، أما الإباحية فغريزة ومثيراتها في كل مكان"],
  ['L15', 16, 17, "«ليتني ألغي شهوتي»: لم يأذن النبي بالاختصاء، فهو يؤثر في الشجاعة والطموح، فابق رجلًا بين الناس"],
  ['L15', 18, 19, "«سأترك الإباحية من اليوم بالعافية»: ستفشل، فالبيئة والغريزة تضغطان عليك، فخذها خطوة خطوة"],
  ['L15', 19, 20, "هل أقلل المشاهدة بجدول، ساعتين ثم ساعة ثم نصف؟ لا، المشاهدة المتعمدة تغذي التعلق"],
  ['L15', 20, 21, "ستقع مرات وأنت تترك، لكن أن تُغلب شيء وأن تسمح لنفسك بالوقوع متعمدًا شيء آخر"],
  ['L15', 22, 26, "لماذا أحتفل بتقدم صغير وأنا ما زلت أقع؟ لأنك إن لم تر تقدمك فلن تعالج المشكلة"],
  ['L15', 23, 24, "«تسعون يومًا بلا وقوع وأتعافى»: عد الأيام ليس خطأ، الخطأ أن يكون المؤشر الوحيد"],
  ['L15', 24, 27, "كيف أتقدم وما زلت أقع؟ وقوع أقل، ومقاومة أطول، ووقت مشاهدة أقصر، ومحتوى أخف"],
  ['L15', 27, 27, "هل يمكن أن أترك الإباحية مرة واحدة نهائيًا؟ لا، هذا لا يحدث على أرض الواقع"],
  ['L15', 27, 28, "«كيف أتوب وقد أقع ثانية؟»: اعزم بعد كل وقوع، فالله يقبل ولو لم تتأكد أنك سددت كل ضعفك"],
  ['L15', 28, 29, "كيف أعرف كل مواطن ضعفي؟ لن تعرفها مرة واحدة، بل خطوة خطوة وطبقة طبقة"],
  ['L15', 30, 30, "«أحبط بعد المشاهدة فأنام وأترك المذاكرة والأصحاب»: هذا ما يفرح الشيطان"],
  ['L15', 31, 33, "تمرين: اذكر التقدم في آخر وقوع، ثم اسأل عن سره: ما الذي فهمته جديدًا فساعدك؟"],
  ['L15', 33, 33, "«أشاهد ولا أستمتع كما كنت»: تقدم مهم جدًا، معناه أن شيئًا يتغير في داخلك"],
  ['L15', 35, 36, "«أنا جامد ولست مدمنًا فلن تضرني المثيرات»: غريزتك باقية، ويوسف نفسه استعان بالله، فاحم نفسك"],
  ['L15', 36, 37, "«ثبتّ شهرًا فلا بأس أن أشاهد مرة»: شكر نعمة الثبات بالاستمرار والحمد لا بالمشاهدة"],
  ['L15', 38, 39, "«أنا إنسان سيئ لأني أقع»: السلوك هو السيئ لا أنت، كالكمبيوتر غير برامجه السيئة"],
  ['L15', 39, 41, "«أنا نجس ومدمن»: من يشتم نفسه يستسلم، ومن يحترمها يصونها كذهب يرفعه من القمامة"],
  ['L15', 42, 43, "لماذا نقول «لا حول ولا قوة إلا بالله» عند «حي على الصلاة»؟ لأنك لن تصلي إلا بتوفيق الله"],
  ['L15', 43, 46, "«أشاهد ثم أصلي فالحسنات يذهبن السيئات»: تجعلها عملية حسابية، وصلاتك توفيق لا بحولك وقوتك"],
  ['L15', 46, 47, "العجب بالطاعة يحبط العمل: تظن أنك صليت بنفسك لا بتوفيق الله، فلا تجد أجرها يوم القيامة"],
  ['L15', 48, 49, "«هي من الصغائر، أشاهد وأصلي ركعتين»: يزرع فيك العجب، وهو كبيرة قلبية أكبر من الإباحية"],
  ['L15', 50, 52, "«يكفي أني أصلي»: صلاتك دين عليك لا منة على الله، و«بل الله يمن عليكم أن هداكم»"],
  ['L15', 52, 57, "لماذا كان إرسال النبي منة من الله؟ أعطاك الفطرة والآيات، ثم أرسله ليسهل الامتحان"],
  ['L15', 57, 60, "«أشاهد ثم أستغفر وأتوب»: تفكير بالتمني، «ليس بأمانيكم»، فما أدراك أن تُوفق للتوبة أو تُقبل؟"],
  ['L15', 64, 64, "«عاطفتي تغلب عقلي فأفقد القرار»: السبب قناعات خاطئة خفية، وبمواجهتها يغلب العقل مع الوقت"],
  ['L15', 64, 65, "هل شغل النفس مفيد في العلاج؟ نعم، املأ فراغك بما هو أحسن ولو بترفيه مباح"],
  ['L15', 65, 66, "الإباحية تشوه نظرتك إلى البنات، فقاوم الإغراء بقولك: لن أقبل أن يُلعب في دماغي"],
  ['L15', 72, 72, "حين يحبطك الشيطان بعد الوقوع اسأل: كيف كانت هذه المرة أفضل من التي قبلها؟"],
  ['L15', 75, 75, "لماذا أترك الإباحية؟ لأنها معصية وغايتك رضا الله، قبل أضرارها على الصحة والتركيز والعمل"],
  ['L15', 76, 77, "وقعت؟ لا تجعل البلوى بلوتين فتضيف إلى المعصية كسلًا وإحباطًا، قم وأكمل طريقك"],
  ['L15', 82, 83, "هل أستفيد من الرد على زملائي في المجموعة؟ نعم، تشجيعك لغيرك ينعكس عليك فتعالج نفسك بنفسك"],
  ['L16', 1, 2, "«أنا فارغ والشيطان يلاعبني»: افتح تسجيل أي لقاء قديم واسمع، ستجد فيه ما يساعدك"],
  ['L16', 2, 3, "التغيير المفاجئ يحدث في الأفلام فقط، والحقيقي يُبنى طوبة طوبة، فلا ترم الطوبة الصغيرة"],
  ['L16', 3, 3, "لماذا ألاحظ التغيرات الصغيرة؟ لأنك حين تقدّرها لن تكون مستعدًا للتنازل عنها فتثبت أكثر"],
  ['L16', 4, 5, "«لا أشعر بأي تقدم»: ليس شرطًا أن تشعر به، أجبر نفسك في البداية على رؤيته ولو كان 1%"],
  ['L16', 5, 7, "«أتمنى أن أغمض عيني وأفتحها فأكره الإباحية»: عادة بُنيت في سنين لا تُهدم فجأة"],
  ['L16', 6, 7, "«أعالج المشكلة منذ سنين ولا أتحسن»: العلاج بطريقة خاطئة يعمق المشكلة ويعزز العادة"],
  ['L16', 7, 7, "هل يحتاج تفكيك العادة سنين كبنائها؟ لا، وقته أقصر كثيرًا إن التزمت باللقاءات والتسجيلات"],
  ['L16', 8, 9, "«جربت حلولًا كثيرة ولم تنفع»: تنتظر حلًا مفاجئًا فتتنقل بينها ولا تعطي أيها وقته"],
  ['L16', 10, 11, "السؤال الذهبي بعد الوقوع: كيف كانت أفضل من التي قبلها؟ فأنت تتقدم رغم أنك تقع"],
  ['L16', 12, 14, "لا تجعل ترك الإباحية هدفك بل تغيير تفكيرك، كفريق كرة يلعب جيدًا فيأتي الفوز نتيجة"],
  ['L16', 15, 15, "لماذا ما زلت أقع؟ لأن قناعاتك ونظرتك إلى الإباحية والنساء والجنس لم تتغير بعد بما يكفي"],
  ['L16', 16, 16, "هل يمكن أن أقع بعد أن أترك؟ نعم، لست معصومًا وتجاهد طول عمرك، والمقصود ترك الاعتياد"],
  ['L16', 17, 17, "هل يقاس التعافي بعدد الأيام؟ الأيام مجرد مؤشر، والتعافي هو تعافي طريقة التفكير"],
  ['L16', 17, 20, "«سأترك من الغد مئة يوم»: كفريق درجة ثانية يطلب دوري الأبطال، تدرج واعمل على نفسك أولًا"],
  ['L16', 21, 24, "«سأقرأ خمسة أجزاء يوميًا في رمضان كالشافعي»: لست مؤهلًا بعد، خذ على قدرك، كمبتدئ الجيم"],
  ['L16', 24, 24, "«هذا الكلام بديهيات أعرفها»: إن كانت بديهيات فلماذا لا نعمل بها؟"],
  ['L16', 26, 27, "«منقطع منذ شهر لكن أتعرض لمحتوى أخف على فيسبوك وإنستغرام»: هذا طبيعي، وخفة المحتوى تقدم"],
  ['L16', 27, 28, "إن ثبتّ شهرًا فاسأل نفسك: ما الذي فهمته جديدًا فساعدني على ألا أشاهد؟"],
  ['L16', 29, 29, "هل ما في الإباحية هو الجنس الطبيعي؟ لا، ليس الشكل الذي خلق الله عليه العلاقة الجنسية"],
  ['L16', 29, 30, "«أنا مثار إذن سأقع»: الإثارة شيء، واتخاذها حجة للوقوع شيء آخر"],
  ['L16', 30, 30, "«لا ألتزم بأي شيء ولا بخطوات صغيرة»: العلاج ليس مسألة التزام ولا سلوك فقط"],
  ['L16', 30, 33, "«أريد خطوات عملية أو شيئًا ألحق به نفسي»: لا يوجد، ومن يعدك بها يخدعك، غيّر تفكيرك أولًا"],
  ['L16', 34, 34, "منع النفس بالقوة دون علاج الأفكار كبت، والمجاهدة لازمة لكنها 10 أو 20% من العملية"],
  ['L16', 37, 38, "لا خطوات ككتالوج الغسالة أو إيكيا: الخطوة أن تفهم بعد الوقوع كيف أقنعت نفسك وسكّنت ضميرك"],
  ['L16', 39, 42, "«لم أكتسب معلومة جديدة من اللقاءات»: ليست للتعليم، اسأل: ماذا فهمت عن نفسي اليوم؟"],
  ['L16', 43, 43, "«سأترك الإباحية بقوتي وعلمي وعملي على نفسي»: إياك والعجب بنفسك، فلا حول ولا قوة إلا بالله"],
  ['L16', 45, 45, "«أنا مقصر ولم أسمع التسجيلات»: ألزم نفسك بعشر دقائق يوميًا على الأقل، وابدأ بالكورس الأساسي"],
  ['L16', 45, 47, "«اللقاءات مملة ولا أركز»: العلاج ليس حبة دواء، فإن لم تجتهد في السماع فكيف تترك الإباحية؟"],
  ['L16', 47, 48, "«مجاهدة نفسي صعبة جدًا»: تصعب لأنك لا تفهم نفسك جيدًا، وسماع اللقاءات يجعلها أسهل"],
  ['L16', 50, 51, "«بخير في الغربة وأنتكس حين أعود إلى البيت»: حدد ما يسهل الوقوع هناك وكيف تبرره لنفسك"],
  ['L16', 53, 58, "«في رأسي قرد يقفز ويدفعني للإباحية»: لا قرود، أنت من يفكر ويستحلي، وليس غصبًا عنك"],
  ['L16', 54, 57, "«أنا مدمن»: تصنيف خارجي ينفع الطبيب، أما قولك له عن نفسك فخطر، يوهمك أن الأمر ليس بيدك"],
  ['L16', 59, 66, "«كيف أسيطر على نفسي أو أفكاري؟»: نفسك هي أنت، فاسأل كيف أمتنع لا كيف أمنع نفسي"],
  ['L16', 66, 67, "«نفسي مستعصية وتحتاج ترويضًا»: تشبيه لا حقيقة، فإن صعّب عليك الأمر فغيّر الوصف"],
  ['L16', 67, 71, "«لا أقدر أن أترك المعصية»: الترك بيدك، «فاجتنبوه» بلا استثناء، و«ما استطعتم» في الأوامر"],
  ['L16', 72, 75, "ما معنى «نفسك إن لم تشغلها بالحق شغلتك بالباطل»؟ تشبيه لحكم العادة، لا كيان مستقل عنك"],
  ['L16', 78, 78, "هل الإدمان يعني أني فقدت السيطرة على نفسي؟ لا، ربط الكلمة بفقدان السيطرة غير حقيقي"],
  ['L17', 1, 1, "هل يلزم أن أسمع كل اللقاءات؟ لا، المهم الكورس الأساسي، ثم اختر لقاءً شدك عنوانه"],
  ['L17', 3, 4, "ما أركان تغيير أي عادة سلبية؟ أربعة: الحافزية ثم القرار ثم التغيير ثم التثبيت"],
  ['L17', 4, 5, "«جربت كل شيء ولا شيء ينفع»: قد تكون تثبت أنك حاولت فقط، دون رغبة صادقة في التغيير"],
  ['L17', 5, 5, "«أحب المشاهدة وأحاول تركها لأنها حرام فقط»: ينقصك الصدق، فانظر أثر الترك في آخرتك ثم دنياك"],
  ['L17', 5, 7, "الرغبة في الترك غير القرار: كلنا نتمنى العمرة، ومن قرر هو المستعد لدفع ثمنها وترتيبها"],
  ['L17', 7, 8, "ما ثمن ترك الإباحية؟ فقد مخدر الزهق والإحباط، وتأجيل الشهوة للزواج، والصبر على الوقعات"],
  ['L17', 7, 8, "ما ثمن ترك الإباحية إن كنت متزوجًا؟ ألا تستمتع بنساء أخريات غير زوجتك"],
  ['L17', 9, 13, "ماذا أفعل بعد أن قررت التغيير؟ راجع قناعاتك وواجهها من الداخل، ولا تستسهل الوقوع من الخارج"],
  ['L17', 12, 14, "«أشاهد هذه المرة فأنا أتعالج على أي حال»: الوقوع وارد، لكن استسهاله في ذاته ثغرة"],
  ['L17', 13, 13, "«أتعالج فلماذا ما زلت أقع؟»: المشكلة طبقات، وكل طبقة تزيلها تقوي مناعتك، وتبقى ثغرات"],
  ['L17', 14, 21, "لماذا أشعر بالقرف أول ما أفتح موقعًا إباحيًا بعد انقطاع؟ لأن فطرتك قويت من جديد"],
  ['L17', 15, 20, "قصة جريج العابد: رؤية وجوه المومسات عقوبة في ذاتها، ومومسات عصرنا هن ممثلات الإباحية"],
  ['L17', 22, 23, "لماذا أتجنب النظر إلى المحرمات ما استطعت وأنا أتعالج؟ لتحافظ على فطرتك فلا تلوثها"],
  ['L17', 23, 28, "«أبيع هاتفي وأحجب المواقع وأعد الأيام»: كبت لا علاج، كقدر بخار مغلق، وترجع متى توفرت"],
  ['L17', 29, 31, "«أعالج نفسي من الداخل وسأتوقف وحدي»: ترك النفس تقع بحجة العلاج تطرف مقابل للمنع بالقوة"],
  ['L17', 30, 31, "«أكمل 90 يومًا فقط وأصبح بخير»: من يفعل ذلك يقع، لأنه يراكم الضغط ولا يعالج"],
  ['L17', 31, 32, "ما الصحيح بين المنع بالقوة والاستسهال؟ أطفئ النار تحت القدر بالعلاج، وابتعد قدر ما تستطيع"],
  ['L17', 33, 36, "المؤثرات واحدة للجميع، فلماذا توقعني أنا؟ قناعاتك وفهمك لها يحددان استجابتك"],
  ['L17', 40, 40, "«أتوب وأنا أعرف أني سأعود»: التوبة والعفة متجددتان، فقم كلما وقعت واعزم ألا تعود"],
  ['L17', 40, 40, "«أنا صادق في التغيير، فمتى أتوقف؟»: ليس هذا المهم، المهم أن تقوم كلما وقعت وتنفض ثيابك وتتوب"],
  ['L17', 41, 41, "متى أقدر على الابتعاد مدة أطول؟ تدريجيًا، مثلًا من كل يوم إلى أسبوع ثم شهر، وكل وقعة أخف"],
  ['L17', 42, 45, "«نفسي أخلص منها نهائيًا»: لا نقطة نهاية قبل الموت، كأندية كبيرة قد تهبط للدرجة الثانية"],
  ['L17', 44, 45, "«أرى غيري ابتعد عنها تمامًا»: صعد السلم باجتهاد ووقت، وقد يقع هو أيضًا"],
  ['L17', 45, 49, "«سأقع على أي حال فلا أقدر أن أكمل»: الوقعات ليست سواء، فخمس دقائق ليست كساعتين"],
  ['L17', 46, 49, "هل النظر إلى امرأة في الشارع وقعة؟ نعم إن كان بشهوة، لكنه ليس كيومين من مشاهدة الإباحية"],
  ['L17', 47, 49, "هل عدد أيام الانقطاع مقياس التقدم؟ ليس الوحيد؛ انظر إلى شدة الوقعة ونوعها ومدتها وتكرارها"],
  ['L17', 50, 50, "كيف أثبت تقدمي؟ ابحث بعدسة أو ميكروسكوب عن أصغر تقدم، فأنت لا تتقدم إلا خطوة خطوة"],
  ['L17', 51, 53, "كيف ترك المدخن السجائر؟ توقف ورجع مرات على مدى سنين، وقناعاته تتغير من الداخل"],
  ['L17', 54, 58, "أحاول الترك وحدي أم مع مجتمع؟ ممكن وحدك، لكن المجتمع يسرع المراحل، ويبقى التغيير تدريجيًا"],
  ['L17', 59, 60, "«هذا تقدم صغير لا قيمة له»: التغيير حائط يبنى طوبة طوبة، فاحتفل بكل درجة لتحافظ عليها"],
  ['L17', 59, 60, "«أريد أن أتغير أسرع»: لا توضع خمس طوبات معًا، حتى مع الإسراع تبقى طوبة طوبة وبلا كروتة"],
  ['L17', 60, 65, "متى أركز على عيوبي ووقعاتي؟ بعد بناء الأساس، كشقة تحت المحارة لا وقت فيها لاختيار الستائر"],
  ['L17', 62, 64, "«تقدمت لكن ينقصني الكثير»: ركز على التقدم أولًا، فلا أحد يطلب الترابيس قبل أن يبني كتفًا"],
  ['L17', 72, 72, "«أكون متحمسًا ثم أدمر كل شيء فجأة»: هذا تفكير بالأبيض والأسود، وهو سبب الإحباط"],
  ['L17', 73, 74, "«أنا لا أتقدم» وأنت لا تسمع اللقاءات: المقاومة وحدها لا تكفي، اسمع 10 دقائق يوميًا"],
  ['L17', 74, 74, "«أشعر أني في حرب مع نفسي»: اسمع اللقاءات لتفهم من أين تقع، فيصبح الأمر أسهل إن شاء الله"],
  ['L18', 2, 3, "لماذا أحتفل بالتقدم الصغير؟ لأنه كأساس العمارة، لا يظهر لكن يبنى عليه التغيير الكبير"],
  ['L18', 3, 5, "«ما زلت أقع فأين التقدم؟»: اسأل كيف كانت آخر وقعة أحسن مما قبلها، وما السر وراء ذلك"],
  ['L18', 6, 6, "هل ستظل الخيالات الجنسية تأتيني بعد الترك؟ لا تفكر فيها، وستقل مع البعد والوقت"],
  ['L18', 7, 7, "«أقع في العادة السرية وحدها دون إباحية»: تقدم كبير جدًا، افرح به وابن عليه لما هو أفضل"],
  ['L18', 7, 7, "بم أقيس تقدمي؟ بعدد ساعات المشاهدة ونوع الفيديوهات والمدة بين الوقعات ودرجة تأنيب الضمير"],
  ['L18', 8, 8, "«أحلم أني عدت إلى الإباحية»: علامة جيدة، قد يكون الشيطان يغريك بعروض كزبون «طفش» منه"],
  ['L18', 8, 9, "حديث «ذلك صريح الإيمان» عن وساوس الكفر: المؤمن قد تأتيه وساوس فلا يلتفت إليها"],
  ['L18', 10, 11, "«تأتيني ومضات وفلاش باك بعد الترك»: الخاطرة ليست مسؤوليتك، والاسترسال معها مسؤوليتك"],
  ['L18', 11, 18, "«شهوتي قلت، سأشاهد لأطمئن على نفسي»: مدخل للشيطان، فمرور أيام بلا استثارة هو الطبيعي"],
  ['L18', 14, 18, "هل يمارس المتزوجون الجنس كل يوم كما تصور الإباحية؟ لا، ذلك في شهر العسل ثم يقل"],
  ['L18', 15, 15, "كيف يصبر المتزوجون عن الجنس شهرًا؟ التكرار يورث الملل ولو كانت الزوجة جميلة ويحبها"],
  ['L18', 16, 17, "«أخاف أن يكون عندي ضعف جنسي»: القدرة الجنسية تتبع صحتك العامة، فإن كانت سليمة فاطمئن"],
  ['L18', 16, 17, "«الجنس مسيطر على تفكيري»: ليس هذا المعتاد، الطبيعي أن يكون جزءًا صغيرًا، مثلًا 1% منه"],
  ['L18', 18, 19, "الفراغ بعد ترك الإباحية والعادة السرية ثمن تتقبله، وسيمتلئ مع الوقت ولو بترفيه حلال"],
  ['L18', 19, 19, "«وقعت فضاع اليوم كله»: لا يوجد يوم ضائع، كل ذنب يحسب وحده، فلا تترك نفسك بعد الوقوع"],
  ['L18', 20, 23, "«الله غاضب عليّ ومستقصدني ولن يقبلني»: قد تكون شخصنة منك، والله أكبر من ذلك"],
  ['L18', 21, 24, "«أنا فاسد وأكره نفسي حين أقع»: السلوك هو السيئ لا أنت، ككمبيوتر غالٍ دخله فيروس"],
  ['L18', 22, 22, "«أنا فاسد، فلم يعد يفرق معي شيء»: فكرة أضاعت شبابًا كثيرين، وكرهك لنفسك خطر جدًا"],
  ['L18', 25, 28, "كيف لا أكره نفسي وأنا المسؤول عن الذنب؟ وقوعك زلة عارضة مؤقتة، وليس شيئًا في تركيبتك"],
  ['L18', 29, 29, "«أفهم الفكرة بعقلي لكنها لم تستقر في نفسي»: افهمها جيدًا أولًا وستستقر وحدها تدريجيًا"],
  ['L18', 29, 35, "«لا أقدر أن أتحكم في نفسي»: ليس عجزًا في خلقتك، بل مهارة تنقصك وتتعلمها مع الوقت"],
  ['L18', 32, 36, "لماذا أترك جلد الذات بعد الوقوع؟ إذا أخرجت نفسك من الصورة رجعت سريعًا دون وصمة"],
  ['L18', 34, 35, "«غيري أحسن مني، فماذا ينقصني؟»: أنت إنسان مثله، وحتى الحيوان يكتسب المهارة بالتدريب"],
  ['L18', 38, 38, "«أقع بمجرد حضور الفكرة، فهل أنا غير صادق؟»: وقعتك تدل على مستوى مناعتك الآن"],
  ['L18', 38, 44, "«الحقوني سأقع»: قاوم وخف من الله، لكن لا ترتعب، فالذعر نفسه يضعفك ويوقعك أسرع"],
  ['L18', 41, 41, "«بدأت العلاج وما زلت أقع»: هذا متوقع، ومع الوقت تتباعد الوقعات وتخف ويقوى ضميرك ودينك"],
  ['L18', 43, 44, "أثر سفيان الثوري: الذنوب كالتراب وخوفه من سوء الخاتمة، فما دمت تجاهد فأنت على خير"],
  ['L18', 45, 46, "«وقعت فرجعت إلى الصفر»: هذا لأنك جعلت عدد أيام الانقطاع معيارك الوحيد، وهو خطأ"],
  ['L18', 45, 45, "«سأتوقف بالعافية وأعد الأيام»: ليس بالقوة، في داخلك قناعات تحتاج أن تكشفها وتعالجها"],
  ['L18', 47, 47, "«الإباحية ممتعة»: فيها شهوة، لكن الطبيعي أن تقرف منها لأنها مخالفة للفطرة"],
  ['L18', 47, 48, "دعاء «اللهم لا تمته حتى يرى وجوه المومسات»: مجرد رؤية وجوه الزانيات عقوبة"],
  ['L18', 49, 50, "«تأتيني فكرة شاذة أو أحتلم بإحدى محارمي»: وسوسة لا تعني أنك سيئ، دعها تمر ولا تسر وراءها"],
  ['L18', 51, 52, "«رجعت بسبب الضغوط ولا رغبة لي في سماع اللقاءات»: السماع هو العلاج، كأنه كبسولات دواء"],
  ['L18', 52, 52, "كيف أستفيد من سماع اللقاءات؟ اصبر واسرح مع نفسك، فأغلب السكتات متعمد لتفكر"],
  ['L18', 54, 55, "هل يتعافى دماغي بالانقطاع 90 يومًا فأترك الإباحية؟ خرافة، كحبس مدمن المخدرات ليتركها"],
  ['L18', 54, 56, "هل من خطة 30 أو 90 يومًا أمشي عليها؟ لا، العمل فكري: اسمع وافهم كيف تقع وراجع نفسك"],
  ['L18', 55, 56, "ما العلاج الأهم؟ أن تفهم نفسك: لماذا تحب الإباحية؟ وكيف تتجاهل أنها حرام وأن الله يراك؟"],
  ['L18', 57, 58, "أنهيت الكورس وأريد ملخصًا بدل إعادته: الكورس نفسه مكثف، فابدأ باللقاءات المسجلة"],
  ['L18', 59, 63, "«لن أتزوج حتى أتعافى»: الحياة أقصر من مشيها «بالتوالي»، ولا ضمان ألا تقع بعدها، إلا لحالات خاصة"],
  ['L18', 60, 62, "«أؤجل زواجي سنوات وأنا قادر ماليًا حتى أتعافى»: غير منطقي، فلو وقعت بعد الزواج هل تطلق؟"],
  ['L18', 63, 64, "شرط التعافي قبل الزواج مأخوذ من برنامج 12 خطوة، وهو ناجح لكنه لا يناسب كل شخص"],
  ['L18', 64, 64, "هل الزواج علاج للإباحية؟ ليس هو العلاج، لكنه بلا شك عامل مساعد"],
  ['L18', 64, 65, "متى أقول إني تعافيت؟ لا نقطة تصل إليها، بل مناعة نفسية تبنيها وقد تقع إن ضعفت"],
  ['L18', 64, 65, "هل أؤجل الزواج لأني أنظر إلى البنات؟ لا، فالزنا درجات أولها النظرة، والناس ليسوا سواء"],
  ['L18', 65, 68, "من الذي يتعالج قبل أن يتزوج؟ من لا يثار إلا بطريقة معينة كالفيتش والمازوخية فيظلم زوجته"],
  ['L18', 69, 71, "«إدماني سيؤثر على واجبي تجاه زوجتي»: ليس شرطًا، فمن يجاهد نفسه ليس كمن أطلق لها العنان"],
  ['L19', 3, 4, "«سأستيقظ فأجد نفسي تعافيت»: تصور مثالي، الطبيعي تقدمات صغيرة تتراكم حتى تصنع الفرق"],
  ['L19', 4, 5, "ما علامات التقدم وأنا ما زلت أقع؟ كره أكثر، ومدة أقصر، ومتعة أقل، ومحتوى أقل صراحة"],
  ['L19', 5, 5, "سددت ثغرة وما زلت أقع: بقيت ثغرات لم تسدها، احتفل بما سددته لتجد الطاقة لسد الباقي"],
  ['L19', 6, 7, "«توقفت ولن أعود»: لا أحد معصوم، والشيطان يدخل من ثغرة أخرى إذا اطمأننت إلى نفسك وتراخيت"],
  ['L19', 7, 9, "ماذا أفعل بعد الوقوع مباشرة؟ قبل أن تحزن اسأل نفسك: كيف تقدمت هذه المرة رغم أني وقعت؟"],
  ['L19', 10, 11, "«صرت أقع أكثر، إذن أنا أتراجع»: عدد مرات الوقوع مؤشر واحد، فانظر إلى شدتها ومدتها أيضًا"],
  ['L19', 11, 13, "«أنا لا أتقدم»: أسهل ما يقوله عقلك وأكبر ثغرة يوقعك منها الشيطان، فأجبر نفسك على رؤية تقدمك"],
  ['L19', 11, 11, "«لم أعد أحب حضور الدروس»: ربما من يأس أدخلت نفسك فيه حين جعلت عدد الوقعات مؤشرك الوحيد"],
  ['L19', 12, 12, "أقع أكثر من قلة النوم وأشاهد في العمل لأفيق: سياق جديد لم تعالجه بعد، وقد يكون تقدمًا"],
  ['L19', 16, 18, "ما الفرق بين «التبطيل» والتعافي؟ التبطيل أن تمسك نفسك شهرًا أو سنة وأنت من داخلك تريد المشاهدة"],
  ['L19', 16, 18, "«توقفت بعد عمرة أو اعتكاف في رمضان ثم عدت»: ظرف ساعدك على الابتعاد، ولم تتغير من داخلك"],
  ['L19', 18, 24, "«ليت الإباحية حلال»: لو أبيحت بأربع ممثلات فقط طوال عمرك لمللت، فهي تغذي التنوع لا الجنس"],
  ['L19', 24, 26, "«أشاهد لأني غير متزوج»: غير صحيح، الزواج لا يغذي التنوع اللانهائي وستظل جائعًا ولو بأربع"],
  ['L19', 27, 28, "لماذا تتحول المشاهدة إلى هوس وإدمان؟ جديد كل يوم بلا نهاية كمغارة علي بابا، رغبة مريضة"],
  ['L19', 29, 31, "«لماذا أتحمل مسؤولية الزواج والإباحية متعة بلا تعب؟»: كالدعارة، نهايتها ضياع البيت والأسرة"],
  ['L19', 32, 32, "«أنا فقط أستمتع برؤية امرأة جميلة»: لا، هي منظومة فكرية تفسد أخلاقك وتدخلها وأنت لا تشعر"],
  ['L19', 33, 34, "«توقفت وما زالت نفسي تريد المشاهدة»: الهدف التعافي لا عدد الأيام، أصلح المنظومة التي بداخلك"],
  ['L19', 34, 36, "إذا تعافيت فهل أستغني عن الزواج؟ لا، الزواج يشبع الجنس واحتياجات سوية أخرى"],
  ['L19', 35, 35, "كيف أعالج رغبتي في التنوع؟ لا تستسلم لها بحجة أنك غير متزوج، واسمع اللقاءات كدواء تبلعه"],
  ['L19', 35, 36, "«أسمع اللقاءات ومستواي ينزل»: نفسك نظام متحرك، يتقدم ما دمت تسمع ولو حركة صغيرة"],
  ['L19', 38, 38, "«أنا أسوأ من غيري، أقع دائمًا وهم نادرًا»: لا تقارن نفسك بأحد، قارن بحالك الآن وتقدم"],
  ['L19', 40, 46, "«أخاف أعراض الانسحاب كالاكتئاب والأرق»: موجودة، لكنها لا تقارن بمن يكاد يموت بلا هيروين"],
  ['L19', 46, 47, "هل أسمي مشكلتي إدمان إباحية؟ هي حقيقة، لكن الكلمة تجعل عقلك يقارنها خطأ بإدمان المخدرات"],
  ['L19', 47, 48, "«أريد دخول مصحة للعلاج من الإباحية»: المصحة لمن قد تقتله جرعة مخدر زائدة، لا لمن يشاهد"],
  ['L19', 48, 53, "فيلم «المعضلة الاجتماعية»: كلام الدوبامين والانسحاب يقال عن فيسبوك والسكر، والإدمانات لا تتساوى"],
  ['L19', 53, 57, "هل الإباحية خطر على الجسم كالمخدرات؟ لا، بل كالسكر والقهوة، وخطرها على الدين والأخلاق والمجتمع"],
  ['L19', 57, 58, "هل إدمان الدوبامين كإدمان المخدرات؟ لا، الدوبامين يصنعه جسمك أما المخدرات فمواد خارجية خطرة"],
  ['L19', 58, 59, "علاج الإباحية بمناهج علاج إدمان المخدرات خطر في ذاته، ويوصل الشباب إلى الهزيمة النفسية"],
  ['L19', 59, 60, "هل تعالج الإباحية بالأدوية؟ لا، هي عادة سيئة علاجها معرفي وسلوكي، وجانبها الجسدي صغير جدًا"],
  ['L19', 60, 61, "«أشاهد غصبًا عني، سلوك قهري»: لو دخل أبوك فجأة لتوقفت، أنت تشاهد بإرادتك وتنقصك المهارة"],
  ['L19', 62, 64, "الخوف من أعراض الانسحاب وكثرة التفكير فيها يزيدانها، كألم القولون العصبي والصداع المزمن"],
  ['L19', 64, 65, "«أنا مقريف لأني لم أشاهد»: للضيق «5000 سبب» غيره كقلة النوم أو خلاف أو هم، فلماذا اخترت هذا؟"],
  ['L19', 64, 65, "«أرتاح فور المشاهدة، إذن تركها سبب ضيقي»: الراحة طبيعية من الهرمونات ولا تثبت ذلك"],
  ['L19', 65, 66, "تفسير ضيقك بأنه أعراض انسحاب يدفعك إلى المشاهدة لتتخلص منه، فيغذي المعصية"],
  ['L19', 71, 73, "كيف أتعامل مع أعراض الانسحاب؟ لا تعاملها كانسحاب ولو كانت: اخرج أو العب أو نم أو قابل صاحبًا"],
  ['L19', 75, 75, "هل الزواج علاج الإباحية؟ هو عامل مساعد كبير، لكنه ليس علاجها ولا بديلًا عنها"],
  ['L19', 76, 76, "«عندي مشكلة وأحتاج إلى الدوبامين»: حل المشكلة نفسها، ولا تسمها أعراض انسحاب لترجع وتشاهد"],
  ['L19', 77, 77, "هل آخذ دواءً نفسيًا للإباحية؟ لا يشجع عليه، أما المرض النفسي الذي وصف له الطبيب دواءً فأمر آخر"],
  ['L20', 1, 2, "«تقدمي في البداية صغير جدًا»: طبيعي، ما زلت تزيل «رغوة» القناعات السطحية، فاصبر وتدرب على رصده"],
  ['L20', 3, 6, "«لم أتقدم لأني ابتعدت عن المجموعة واللقاءات»: البعد يبطئ التقدم ولا يمنعه، فابحث عنه"],
  ['L20', 3, 3, "«ليس عندي تقدم وأنا محبط»: حضورك اللقاء رغم الإحباط تقدم في حد ذاته"],
  ['L20', 4, 5, "«أمسك نفسي مدة حتى يعتاد مخي غياب الدوبامين»: خرافة، البعد عامل مساعد وليس علاجًا"],
  ['L20', 7, 8, "كيف أستفيد من تقدمي؟ ابحث عن سره: ماذا فهمت، وما الذي تغير في قناعاتك ونظرتك؟"],
  ['L20', 8, 10, "«تركت الإباحية لكني أشاهد الرقص»: ليس حسنًا، لكن الاحتفال بالخطوة يمنعك من الرجوع للوراء"],
  ['L20', 10, 11, "هل ألتزم بهدف 90 يومًا؟ المدة ليست مهمة، خذ كل يوم بيومه ولا تفكر بالأبيض والأسود"],
  ['L20', 11, 12, "«شاهدت اليوم ففسد اليوم»: الحساب ليس «باللوكشة»، بل بكل نظرة، وبمثقال ذرة من خير أو شر"],
  ['L20', 12, 14, "«نظرت مرة فلأكمل»: غض بصرك ثانية وثالثة، ولا تستصغر ذلك فالنار تتقى «ولو بشق تمرة»"],
  ['L20', 14, 17, "ما فائدة أن أقاوم وأنا ما زلت أقع؟ لعل الله يقبل محاولتك الصغيرة فيغفر لك أو يتوب عليك بها"],
  ['L20', 15, 16, "«الأسبوع فسد، أبدأ من السبت»: عقلية «الدايت»، تعطي نفسك سماحًا بإكمال الإفساد"],
  ['L20', 17, 21, "«أملك أمر نفسي»: لن تترك الذنب إلا بإذن الله، كقولك مع الأذان «لا حول ولا قوة إلا بالله»"],
  ['L20', 19, 20, "حتى النبي دعا بتثبيت قلبه، وقيل له «ولولا أن ثبتناك»: الثبات على الدين من الله لا منك"],
  ['L20', 21, 27, "أليس هذا تواكلًا؟ لا، لك إرادة وأنت مسؤول، لكن إرادة الله فوقها، كبرنامج ذكاء اصطناعي ومبرمجه"],
  ['L20', 26, 27, "«سأترك الذنب باجتهادي وحدي»: كموظف يقول «سأترقى رغمًا عن صاحب الشركة»، اجتهد والتوفيق من الله"],
  ['L20', 28, 29, "كم مدة البرنامج ومتى أتعافى؟ لا مدة محددة، فأنت تبني نظامًا نفسيًا قويًا ويختلف ذلك بحالك"],
  ['L20', 30, 30, "«وقعت لكني بقيت هادئًا رحيمًا بنفسي»: هذا تقدم، فاحتفل به بلا «ولولة»، فالتوتر يضعفك"],
  ['L20', 31, 34, "هل أملأ فراغي وأنشغل طوال اليوم حتى لا أقع؟ لا، الانشغال حتى الاحتراق من مسببات الإدمان، اعتدل"],
  ['L20', 34, 36, "«تنهدم الدنيا في عيني حين أقع»: ليس تقوى ولا ورعًا، جلد الذات يضعفك فتستسلم أسرع"],
  ['L20', 36, 37, "«أنا إنسان سيئ لأني أقع»: اندم كما تشاء لكن لا تشخصن الأمر، السلوك هو السيئ، أما أنت فبشر"],
  ['L20', 39, 40, "«لا أستطيع التفرغ لسماع اللقاءات»: عشر دقائق يوميًا أو في الخلفية وأنت تقود خير من لا شيء"],
  ['L20', 40, 43, "«أشاهد وأستمتع وينتهي الأمر»: حلقة مفرغة، تزيد الجرعة حتى لمس البنات ومحادثتهن، ولن تشبع"],
  ['L20', 44, 48, "لماذا يكفي الزواج ولا تكفي الإباحية؟ الزواج له آخر وفيه مسؤولية وقناعة، والإباحية طمع بلا آخر"],
  ['L20', 46, 46, "«ادخل وانظر ما الجديد» بعد أسبوع أو أسبوعين بلا مشاهدة: من أهم مداخل الشيطان للإيقاع بك"],
  ['L20', 48, 51, "«أريد أن أشبع»: لن تشبع، بل تحتاج أن تقنع بالحلال، وعقلية الطمع قد توصلك إلى قضية تحرش"],
  ['L20', 48, 49, "«إنها مجرد نظرة أو فيديو»: المشكلة ليست في الفيديو، بل في عقلية الطمع التي أوصلتك إليه"],
  ['L20', 51, 52, "كيف أجدد دوافعي؟ دوافعك موجودة وتتجدد تلقائيًا، تخلص من المبرر الذي تعطيه لنفسك"],
  ['L20', 52, 53, "متى أحتاج دواءً نفسيًا؟ لمرض كالذهان أو إن منعتك الأعراض من العلاج النفسي، وإلا فلا «حبة سحرية»"],
  ['L20', 55, 55, "«لا أكمل ثلاثة أيام وأقع»: قد تكون مشكلتك أن الأيام مؤشرك الوحيد، ضع خمسة مؤشرات على الأقل"],
  ['L20', 56, 57, "«ما زلت أستلذ بتذكر وقعاتي»: علامة عدم تقدم، والتقدم أن تقل لذة التذكر حتى تكرهها"],
  ['L20', 57, 58, "أنهيت اللقاءات كلها فماذا أفعل؟ أعد السماع من أول الكورس الأساسي، فكثرة السماع سبيل التقدم"],
  ['L20', 58, 59, "«تعبت من المجاهدة كأني في حرب»: لا بد من قدر منها، لكن فك «الكلاكيع» التي بداخلك لتصبح سهلة"],
  ['L20', 59, 60, "كيف أحدد مؤشرات تقدمي؟ اختر خمسة: كالمدة بين الوقعات ومدة المشاهدة وكره الذنب ونظرتك للبنات"],
  ['L20', 60, 61, "أقلق وأخاف من تكرار الوقوع: شعور طبيعي ومهم، ما لم يصل إلى توتر زائد يوقعك أسهل"],
  ['L20', 62, 62, "«الزواج غير متاح فأشاهد»: قلة المال لا تجعلك تسرق، وسوء المزاج لا يجعلك تتعاطى المخدرات"],
  ['L20', 63, 64, "كنت أقع كل يومين والآن كل شهر، لكن خمس مرات في اليوم: تقدم كبير، فادرس لماذا صرت أقوى"],
  ['L21', 1, 1, "«اللقاءات كثيرة فأُحبط ولا أسمع»: أي شيء تسمعه مفيد، ولا يلزم أن تنهيها كلها لتستفيد"],
  ['L21', 3, 7, "كيف أغير عادة سلبية؟ أربعة محاور: الحافز، والقرار بدفع الثمن، وصناعة التغيير، والتثبيت"],
  ['L21', 4, 4, "زوجي أو ابني يشاهد الإباحية وأريده أن يتركها: إن لم يُرد هو فلن يستطيع أحد مساعدته"],
  ['L21', 4, 6, "للترك ثمن: الإباحية تخفف ضغوطك وتسليك، فهل أنت مستعد أن تستغني عن ذلك؟"],
  ['L21', 6, 7, "هل ينفع نظام 90 يومًا أو 30 يومًا؟ لا قيمة له، العادة طبقات تزول بالتدريج"],
  ['L21', 7, 7, "«مستعجل أبني وخلاص»: أي هواء سيطيّر ما بنيته، فثبّت كل خطوة صغيرة واحتفل بها قبل الجديدة"],
  ['L21', 8, 9, "ما الذي يعد تقدمًا؟ وقوع أقل، أو وقت أقصر، أو مشاهد أقل تطرفًا، أو ضمير بدأ يتحرك"],
  ['L21', 9, 10, "«أريد أن أتغير فجأة»: لا حل إلا أن تمشي خطوة خطوة «تاتا تاتا»، فلا قفزات"],
  ['L21', 9, 10, "ما فائدة المجتمع والمجموعة؟ يسرّع خطواتك الصغيرة ويعرّفك أين وصلت، ولا يلغي التدرج"],
  ['L21', 11, 14, "«ما زلت أقع وأتأثر بما أراه»: طبيعي، قل «وقعت لكني أفضل» وانظر إلى ما تحسن"],
  ['L21', 12, 12, "أنا جديد، من أين أبدأ؟ أنهِ المحاضرات الأربع الأساسية ولو سريعًا، ثم أعد سماعها مرات"],
  ['L21', 17, 18, "«انتكست ورجعت من الأول»: لا رجوع إلى الصفر، العبرة بتطور تفكيرك لا بالوقوع"],
  ['L21', 19, 22, "ما الفرق بين الشعور بالذنب وجلد الذات؟ الندم يدفعك للتغيير، والجلد احتقار لنفسك"],
  ['L21', 20, 20, "«أنا سيئ وسأظل سيئًا»: أنت إنسان طبيعي معرض للوقوع، والوقعة هي السيئة"],
  ['L21', 21, 22, "«أنا معفن، أنا حيوان»: شتم نفسك واحتقارها يضعفك حتى تستسلم، وهذا من مصلحة الشيطان"],
  ['L21', 21, 22, "كيف أعامل نفسي بدل جلدها؟ أحبها واحترمها لدرجة ألا تقبل عليها الحرام والقذارة"],
  ['L21', 22, 25, "«إن لم أجلد نفسي مات ضميري»: البديل أن تندم دون أن تحتقر نفسك، فالندم محرك التغيير"],
  ['L21', 23, 25, "لا أشعر بالذنب إطلاقًا، هل هذا أفضل؟ موت الضمير مرض أخطر من جلد الذات، والحل الندم"],
  ['L21', 24, 25, "«أقع رغمًا عني ولا ذنب لي»: بل بإرادتك، لكن تنقصك مهارات ومعرفة فتعلمها"],
  ['L21', 26, 27, "هل أتزوج أم أنتظر حتى أتم 90 يومًا وأتعافى؟ هذه حلقة بلا آخر، تزوج وتعافَ وأنت متزوج"],
  ['L21', 27, 27, "متى أكون قد تعافيت؟ التعافي عملية مستمرة وليس نقطة تصل إليها"],
  ['L21', 28, 28, "«تقدمت لكن ضغط المذاكرة مشكلتي»: طبيعي في البداية أن تبقى مواقف تقع فيها، فافرح بتقدمك"],
  ['L21', 28, 29, "«أنا مثار ولا بد أن أشاهد وإلا بقيت هكذا»: انتظر قليلًا، الشهوة تزول والحياة تشغلك عنها"],
  ['L21', 30, 32, "«سأقع في النهاية فلا فرق»: البعد غنيمة، فلقاء الله بوقعة واحدة غير لقائه بعشر"],
  ['L21', 32, 37, "مثال الطفل والكعكة: تأخيرها ساعتين يقلل ما يأكله، وكذلك تأجيل المشاهدة يقلل الوقعات"],
  ['L21', 37, 38, "«سأشاهد غدًا على كل حال فلأشاهد اليوم»: من أدراك أنك ستقع غدًا؟ ومقاومة اليوم تقويك"],
  ['L21', 39, 40, "«لو أمسكت نفسي أسبوعًا سأنفجر»: وقعة آخر الأسبوع أهون من المشاهدة كل يوم"],
  ['L21', 42, 44, "ما الفرق بين الكبت والعلاج؟ الكبت مجاهدة بلا تغيير للأفكار، والعلاج يجمع الاثنين"],
  ['L21', 44, 44, "«أعمل على أفكاري فقط ولا أجاهد نفسي»: هذه «مرقعة»، العلاج أن تجمع بين الاثنين"],
  ['L21', 44, 46, "«لو ابتعدت أطول مدة سأشفى»: خرافة، البعد مهم لكنه لا ينفع وحده دون معالجة الأفكار"],
  ['L21', 45, 45, "«كلما صبرت من قبل انفجرت»: لأنك كنت تكبت، ومع معالجة أفكارك يكون أخف إن حدث"],
  ['L21', 46, 46, "هل للدعاء دور في التعافي؟ نعم محوري، فالهداية من الله، وأنت تحاول وتسأله إياها"],
  ['L21', 46, 47, "«هذا مجرد خيال جنسي لا مشاهدة»: التخيل يعني أنك ما زلت متعلقًا، ويغذي المشكلة"],
  ['L21', 47, 50, "«أستبدل الإباحية بالعادة السرية فقد أجازها علماء»: تحايل، ستتخيل ما كنت تشاهده وترجع إليه"],
  ['L21', 48, 49, "مثال «اليوم الفري» في الدايت: يزيد تعلقك بالأكل ولا يعالجه، وكذلك المنفذ البديل للإباحية"],
  ['L21', 51, 51, "«فيديوهات فيها عُري لن تؤثر فيّ»: شهوتك طبيعية، فطبيعي أن تثيرها بيئة محفزة"],
  ['L21', 51, 51, "«ابتعدت مدة فصرت محصنًا»: من أوهام التعافي، أنت معرض للوقوع في أي لحظة"],
  ['L21', 51, 52, "لماذا لا أثير غريزتي؟ خلقها الله لهدف وسياق معين، فلا توقظها في غير مكانها"],
  ['L21', 52, 53, "«لا أنام إلا بالعادة السرية أو المشاهدة»: أرق يومين أو ثلاثة ثم تعتاد النوم دونها"],
  ['L22', 2, 3, "ما البرنامج الشهري الذي أمشي عليه لأترك الإباحية؟ ليست واحدًا زائد واحد، والترك وحده ليس الهدف"],
  ['L22', 3, 3, "«توقفت سنة أو أكثر ثم رجعت»: لأنك توقفت عن المشاهدة ولم تتعافَ"],
  ['L22', 4, 7, "ما الفرق بين التبطيل والتعافي؟ التبطيل إمساك للنفس، والتعافي استغناء: «شغل جوه يا شبح»"],
  ['L22', 5, 6, "«لا أشاهد الآن لأني في الجيش أو سفر أو سكن مشترك»: توقف ظاهري، فهل استغنيت من داخلك؟"],
  ['L22', 7, 10, "هل سأجاهد بهذه الصعوبة طول عمري؟ تستمر المجاهدة لكنها تخف كلما تعافيت: من عشر درجات إلى درجة"],
  ['L22', 8, 9, "هل تختفي الشهوة بعد التعافي؟ تزول الرغبة المشوهة وتبقى الغريزة، وأمرها سهل إن شاء الله"],
  ['L22', 10, 11, "«ما زلت أقع وأنا أتعافى»: متوقع، فأنت تتقدم وتستغني أكثر رغم الوقوع، لذلك نحتفل بالخطوات"],
  ['L22', 11, 12, "«أحاول منذ خمس سنين بلا تحسن»: ربما تنتظر قفزات، وهذا تصور رومانسي، فالتحسن خطوات صغيرة"],
  ['L22', 12, 16, "«أريد أن أتعافى بسرعة»: الاستعجال يأتي بنتيجة عكسية، وإن احترمت وقت العملية وصلت أسرع"],
  ['L22', 13, 14, "قصة متعلم القتال: ثلاثة أيام أسبوعيًا يتقن في خمس سنين، وستة أيام في عشر، فاحترم العملية"],
  ['L22', 15, 16, "مثال الجيم: العضلات لا تكبر بلا أيام راحة، وكذلك التعافي لا يأتي «بالعافية» ولا بالاستعجال"],
  ['L22', 17, 18, "كيف أعرف أني أتقدم رغم الوقوع؟ متعة أقل، وضمير يؤنبك أكثر، ومجاهدة ربع ساعة بدل خمس دقائق"],
  ['L22', 19, 19, "«حين أبتعد أنفجر مرة واحدة»: انفجار ساعتين أو ثلاث آخر الأسبوع أهون من سبع ساعات خلاله"],
  ['L22', 19, 20, "كيف تعالجني اللقاءات؟ هي كبسولة يومية، وأنت تسمعها تتحرك أفكارك نحو التعافي وتقوى مناعتك"],
  ['L22', 20, 23, "«أقاوم لكني ما زلت أقع»: كلمة «لكن» تلغي قيمة تقدمك، وهذه مثالية تشترط تقدمًا كاملًا"],
  ['L22', 23, 24, "الشيطان فتح عليك عشر ثغرات: سد واحدة تقدم حقيقي ولو أوقعك من التسع الباقية"],
  ['L22', 24, 25, "بماذا أقيس تقدمي؟ بنضج أفكارك وتغيرها، لا بعدد مرات الوقوع"],
  ['L22', 25, 26, "الوقوع عرض كالحمى وليس أصل المشكلة: عالج السبب، فخافض الحرارة وحده قد يعقدها"],
  ['L22', 26, 30, "هل آخذ دواءً يقلل الشهوة لأترك الإباحية؟ فكرة فاشلة، لا يغير القناعات، كحقن التخسيس"],
  ['L22', 29, 29, "«آخذ الدواء حتى أتزوج»: سيبقى تعلقك بالتنوع ومقارنة زوجتك بمن شاهدتهن بلا علاج"],
  ['L22', 31, 32, "«أقاوم ثم أقع، فما الفائدة؟» لمقاومتك قيمة، فغيرك توقف عنها، فاحمد الله واسأله القوة"],
  ['L22', 32, 32, "«العمل يمنعني وحين أجلس أرجع»: تركيزك على عوامل خارجية، اسمع التسجيلات ولو عشر دقائق يوميًا"],
  ['L22', 33, 34, "قل «أقع لكني أقاوم» بدل «أقاوم لكني أقع»: عكس الجملة يدفعك خطوة إلى الأمام كل يوم"],
  ['L22', 34, 36, "ماذا أسأل نفسي بعد الوقوع مباشرة؟ كيف كانت أفضل من سابقتها؟ فتفسد خطة الشيطان لتيأس"],
  ['L22', 36, 39, "هل تقلل النوافل والصيام المشاهدة؟ نعم، ومن زاد طاعته لن يستوي بعد سنة بمن اكتفى بالفرض"],
  ['L22', 37, 40, "لماذا قلّت صلاتي وعبادتي مع المشاهدة؟ نفسك نظام واحد، إذا زادت المعاصي قلّت الطاعات تلقائيًا"],
  ['L22', 39, 40, "«سأشاهد هذه المرة فقط ولن يحدث شيء»: كل وقوع متعمد يزيد تعلقك، والمعصية تجلب معصية"],
  ['L22', 41, 43, "حديث المؤمنين كالجسد الواحد: نفسك كذلك نظام واحد، كل ما تفعله يؤثر في الباقي خيرًا وشرًا"],
  ['L22', 47, 48, "«لا أستطيع إلا زيادة ركعتين أو قليل من القرآن»: يخفف ذلك مشكلتك بشرط ألا تستسهل الوقوع"],
  ['L22', 49, 51, "«زادت وقعاتي فهل تراجعت؟» قس بعدة مؤشرات كقياس الجنيه بعدة عملات، فالمؤشر الواحد يحبطك"],
  ['L22', 52, 52, "«أشعر أن قناعاتي لم تتغير»: ليست قناعة واحدة بل عشرات، تتغير واحدة بعد أخرى"],
  ['L22', 52, 55, "متى أحتاج جلسات فردية؟ ليس في البداية، بل بعد لقاءات كثيرة وتقدم إن بقيت ثغرة عنيدة"],
  ['L22', 54, 55, "«تقدمت كثيرًا لكن عندي ثغرة واحدة لا أقدر عليها»: كصخرة تحفر فيها، إن زالت انفتح الطريق"],
  ['L22', 56, 56, "«الإدمان مجرد دوبامين إذا ضبطته انضبط كل شيء»: ليس بهذه البساطة، بل مجموعة قناعات"],
  ['L23', 2, 2, "«قررت أن أتوقف ولم أتوقف»: المشاهدة نتيجة قناعات بُنيت عبر السنين، ولا تُهدم بمجرد القرار"],
  ['L23', 3, 4, "بناء الإباحية داخلك يُهدم «طوبة طوبة» بكل تقدم صغير، ويُبنى مكانه بناء العفة"],
  ['L23', 3, 4, "«تقدمي صغير»: وقوفك خمس دقائق قبل المشاهدة تقدم، وانتظار التغيرات الضخمة لا يجلب إلا الإحباط"],
  ['L23', 6, 6, "هل يفيدني التعافي في غير الإباحية؟ نعم، سترى آثاره الجانبية على حياتك كلها بإذن الله"],
  ['L23', 6, 7, "«جلد الذات دليل على أن ضميري حي ويدفعني للأمام»: بل من أقوى أسلحة الشيطان لأنه يضعفك نفسيًا"],
  ['L23', 7, 9, "«روحت في داهية، ستنزل عليّ مصيبة» بعد الوقوع: تشاؤم وسوء ظن بالله، انظر إلى لطفه بك"],
  ['L23', 10, 13, "«صليت ثم وقعت، فصلاتي لم تُقبل»: اعكسها، فرغم وقوعك ما زال الله يوفقك إلى الصلاة"],
  ['L23', 13, 14, "حسن الظن بالله غير التمني: يورثك الحياء، وقال الحسن البصري «لو أحسنوا الظن لأحسنوا العمل»"],
  ['L23', 15, 17, "«الله متربص بي ينتظر غلطتي»: لا يريد أن يعذبك، وهو أرحم بك من الأم بولدها كما في حديث السبي"],
  ['L23', 18, 18, "هل أتوب من سوء ظني بالله؟ قد تحتاج ذلك قبل توبتك من الإباحية، فهو تفكير لا يليق به"],
  ['L23', 18, 19, "«كل معصية لا بد أن تنزل بعدها عقوبة»: تفكير خطي خاطئ لا يليق بالله، ويجعلك تقع أكثر وأسرع"],
  ['L23', 19, 20, "هل هذه اللقاءات وعظ؟ لا، التخصص نفسي لا شرعي، والهدف أن تتعلم كيف تفكر تفكيرًا صحيحًا"],
  ['L23', 20, 21, "ماذا أفعل أول ما أقع؟ قبل الندم اسأل: فيم كانت أحسن من سابقتها؟ مقاومة أكثر، متعة أو مدة أقل"],
  ['L23', 25, 26, "«أخاف أن أسمع التسجيلات وأنا ما زلت أقع»: صُنعت لتسمعها وأنت تقع، فتقل الوقعات تدريجيًا"],
  ['L23', 26, 27, "لماذا أفكر بالمثالية والأبيض والأسود؟ مشكلة جيل نشأ على أن العبرة بالنتائج لا بالعملية"],
  ['L23', 27, 28, "«ما زلت أقع» ولم تسمع الكورس: الترك ليس بالقوة، اسمع وأعد السماع لتفهم نفسك ومبرراتك"],
  ['L23', 29, 35, "«أشاهد الإباحية لأن شهوتي عالية»: مغالطة، فكلما اكتملت رجولتك أنفت من الإباحية وقرفت منها"],
  ['L23', 33, 33, "عندي شهوة ولا يتوفر لي الزواج: الرجل يمسك نفسه، «وليستعفف الذين لا يجدون نكاحًا»"],
  ['L23', 33, 34, "«أغلق الغرفة وأخاف أن يدخل عليّ أحد وأنا أشاهد»: الرجل لا يقبل على نفسه هذا الوضع"],
  ['L23', 34, 37, "كيف أصبر وأستعفف؟ العفة تُبنى خطوة خطوة بأشياء كثيرة، وليست نصيحة واحدة ولا إلهامًا ينزل عليك"],
  ['L23', 35, 36, "«أنا مستثار طوال الوقت لأني شاب»: ليس طبيعيًا، بل من آثار التعلق النفسي بالإباحية والنساء"],
  ['L23', 37, 38, "التخفي لمشاهدة فتيات إنستجرام والمقاطع المثيرة ليس رجولة: امسك شهوتك واعمل لتتزوج"],
  ['L23', 39, 41, "«وقعت، فلأشاهد أكبر قدر اليوم وأتوب غدًا»: ليست فسحة ولا خصمًا، ستحاسب على كل نظرة"],
  ['L23', 42, 43, "«الجنس احتياج وأنا مضطر إليه»: تشوه معرفي اسمه الينبغيات، ففي الحقيقة عندك اختيارات"],
  ['L23', 44, 47, "«لا بد أن أتعافى رغمًا عني»: لا أحد يجبرك، فحتى الأكل اختيار ترفضه لو صُفعت مع كل لقمة"],
  ['L23', 47, 51, "لماذا أنفجر حين أقع وأقول «سيبوني آخد راحتي»؟ «لا بد أن أترك» تقسمك اثنين فينفلت المكبوت"],
  ['L23', 52, 57, "قل «أريد أن أترك» لا «لا بد»: تترك بإرادتك قربًا من الله وحفظًا لعقلك، فلا كبت ولا انفجار"],
  ['L23', 54, 56, "لماذا أترك الإباحية؟ لتحفظ عقلك فلا تصير كالزومبي تجري وراء البنات، ولتركز وتبني أسرة"],
  ['L23', 61, 62, "قارن مزايا التعافي بعواقب الإباحية: يمكنك أن تستمر فيها، لكن لكل اختيار ثمنًا تتحمله"],
  ['L24', 4, 5, "لماذا أشاهد الإباحية؟ المشكلة ليست في الذنب نفسه بل في طريقة التفكير والقناعات التي أوصلتك إليه"],
  ['L24', 6, 7, "انقطعت شهرين لانشغالي، هل تعافيت؟ إن كنت من داخلك تشتهيها وتمسك نفسك فهذا تبطيل لا تعافٍ"],
  ['L24', 7, 9, "هاتف بأزرار أو إغلاق فيسبوك وإنستجرام أو حجب بكلمة مرور: إلى متى ستقدر؟ أنت ممسك نفسك لم تتعافَ"],
  ['L24', 9, 12, "هل أحتاج رفيقًا للتعافي أو من يتابعني كل يوم؟ ليس خطأ لكنه يعالج العرض لا المرض فترجع"],
  ['L24', 12, 15, "مثال حقن التخسيس مونجارو: تسد الشهية ثم يعود الوزن بعد تركها، لأن قناعاته عن الأكل لم تُعالج"],
  ['L24', 13, 14, "هل منع نفسي عن الإباحية بلا فائدة؟ بل هو حسن ومطلوب، لكنه وحده لا يعالج جذور المشكلة"],
  ['L24', 15, 15, "«إن تعودت الترك فترة فهم عقلي أن العادة ماتت»: عامل واحد من عوامل كثيرة، يساعدك ولا يكفي"],
  ['L24', 16, 18, "«أريد من الطبيب النفسي دواء يجعلني أترك»: قد ينفع، لكن بمجرد إيقافه ترجع لأنه يعالج العرض"],
  ['L24', 18, 19, "هل أستعمل الحجب والانشغال والبعد عن الفتنة؟ نعم إن ساعدتك، لكن لا تعطها أكثر من 10% من تركيزك"],
  ['L24', 19, 19, "هل الإدمان مرض عضوي أم نفسي؟ الإدمان موجود لكنه جزء صغير جدًا من المشكلة"],
  ['L24', 19, 20, "دواء الاكتئاب والقلق هدفه تهدئة الأعراض ليستقبل المريض العلاج النفسي، والأفكار 90% من العلاج"],
  ['L24', 20, 20, "«أترك ثم أرجع ثم أترك ثم أرجع ولا أتقدم»: لأنك تعالج الأعراض وتترك الجذر، وهو عالم أفكارك"],
  ['L24', 20, 21, "أدوية تثبيط الشهوة والرغبة في مشاهدة الإباحية: قد تكون لها أضرار بعيدة المدى لا نعرفها"],
  ['L24', 22, 22, "لماذا أحتفل بتقدم صغير؟ لأن علاج الجذر رحلة طويلة نسبيًا، وإن لم تحتفل بالصغير فلن تكمل"],
  ['L24', 22, 24, "كيف أصبر على طريق التعافي الطويل؟ كعلامات الكيلومترات في السفر: انظر إلى ما قطعته لا إلى وقوعك"],
  ['L24', 24, 26, "كيف ألاحظ تقدمي وأنا أقع؟ قارن وقعاتك: مدة أقصر، إثارة أضعف، إنستجرام بدل الإباحية، وتباعد"],
  ['L24', 26, 27, "تحسنت قليلًا، فماذا أفعل بهذا التحسن؟ افهم كيف حدث وما الذي فهمته جديدًا فجعلك تتقدم"],
  ['L24', 26, 27, "إن ذهبت إلى مجتمع أو منهج آخر فخذ هذه فقط: لا تستسلم وراقب التقدم الصغير، فقد تكون نصف العلاج"],
  ['L24', 28, 28, "«أخاف من التغيير وأخاف أن أتعافى»: هذا من التصورات غير الواقعية لعملية التغيير"],
  ['L24', 28, 31, "«أنتظر معجزة تنتشلني من المستنقع، أو أستيقظ تاركًا كالفضيل بن عياض»: غلط، فسنة الله التدرج"],
  ['L24', 31, 38, "«فلان ترك السجائر فجأة، والفضيل تاب بآية»: ما تراه لحظة أخيرة سبقتها مجاهدة طويلة ربما سنين"],
  ['L24', 33, 36, "حديث عائشة: ذُكرت الجنة والنار ثم نزل تحريم الخمر والزنا، فلم يتغير الصحابة فجأة بل تهيؤوا"],
  ['L24', 36, 37, "«سيصلحني الله في ليلة»: حديث «المهدي يصلحه الله في ليلة» استثناء ومعجزة، فلا تمنِّ نفسك بها"],
  ['L24', 38, 39, "قصص التوبة المفاجئة التي ينشرها بعض الدعاة ليست هي الطبيعي، فكن واقعيًا ولا تقس تعافيك عليها"],
  ['L24', 39, 39, "«غيري تاب وأنا ما زلت أقع»: هو في آخر رحلته وأنت في بدايتها، فلا تقارن وركز في رحلتك أنت"],
  ['L24', 39, 40, "ماذا لو لم أصل؟ المهم أن تموت على الطريق وأنت تقوم بعد كل وقعة وتتوب، أما الوصول فلله"],
  ['L24', 40, 41, "هل سأظل أجاهد نفسي طوال عمري؟ نعم، تجاهد نفسك والشيطان وتزكي نفسك وتعالج عيوبك حتى تموت"],
  ['L24', 40, 41, "«سأترك الإباحية بالتدريج»: ليس هذا معنى التدرج، بل أن تعرف أن الوقوع وارد فتقوم وتكمل"],
  ['L24', 41, 44, "«يا رب اهدني فأستيقظ تاركًا»: كمن يدعو بملايين في البنك غدًا، والله يوفقك إلى أسباب وفهم جديد"],
  ['L24', 44, 45, "لماذا تأتي الهداية بالتدريج؟ لأن الضلال كان رحلة، ومن وقع في الزنا أو الشذوذ وصل خطوة خطوة"],
  ['L24', 46, 46, "«أدعو بالهداية وما زلت أقع»: توفيقك إلى الاستغفار والدعاء والصلاة هداية، والله معك ما دمت تحاول"],
  ['L24', 46, 47, "متى أنتهي من الطريق؟ ذلك لله، فاجعل 90% من تركيزك على تقدمك وقيامك بعد الوقوع لا على النهاية"],
  ['L24', 54, 54, "«سأصحو يومًا فأكره الإباحية وينتهي الأمر»: تمنّي نفسك بشيء غير موجود، فالتعافي بالتدرج"],
  ['L24', 56, 57, "ساءت دراستي بسبب الإباحية: اعتبر المذاكرة شكلًا من المقاومة، وأكمل عملك وصلاتك رغم الوقوع"],
  ['L24', 57, 58, "«الإباحية جعلتني لا أستطيع التركيز»: تساهم قليلًا، لكن استسلامك لهذه الفكرة يضعف تركيزك أكثر"],
  ['L25', 2, 4, "كيف أعرف أني أتقدم؟ وقوع أقل وأقصر ومتعة أضعف وضمير أيقظ، والأهم أن تتغير قناعاتك ونظرتك"],
  ['L25', 5, 5, "ما معنى 90 يومًا؟ مدة تقريبية للتخلص من الآثار الجسدية للمشاهدة، أما التعلق النفسي فشيء آخر"],
  ['L25', 5, 6, "«أمسك نفسي بالعافية 90 يومًا فأشفى»: لا، المشكلة نفسية في الأساس، والهدف أن تتغير من الداخل"],
  ['L25', 5, 6, "«عد الأيام يضغطني ويتعبني»: لا تعتمد عليه، فهو مجرد مؤشر واحد من مؤشرات كثيرة"],
  ['L25', 8, 9, "«حالي سيئ ولا أرى أي تقدم»: لا تفكر بالأبيض والأسود، ودرب نفسك على رؤية التقدم الصغير"],
  ['L25', 10, 12, "هل تفيد الصدقة والعمل الصالح بنية التوبة؟ نعم، فالتوبة توفيق من الله فلا تعتمد على نفسك"],
  ['L25', 11, 11, "لماذا أشاهد الإباحية؟ لأن لديك أفكارًا خاطئة عن نفسك وعن النساء وعن الإباحية وعن الله والمغفرة"],
  ['L25', 11, 12, "بماذا أدعو لأتوب من الإباحية؟ تضرع: يا رب ما الذي أفهمه خطأ؟ فهمني ووفقني واهدني"],
  ['L25', 13, 14, "«أمل ولا أقدر على سماع اللقاءات»: لا تثقل على نفسك، عشر دقائق أو ربع ساعة يوميًا كحد أدنى"],
  ['L25', 14, 14, "هل يأتي التعافي وحده؟ لا، التعافي لا ينزل من السماء، بل له أسباب لا بد أن تبذلها وتجتهد فيها"],
  ['L25', 14, 14, "«مقاومة الرغبة شاقة علي»: كلما فهمت أكثر ضعفت الرغبة نفسها فلم تحتج إلى مقاومة كثيرة"],
  ['L25', 15, 15, "هل أعيد سماع الحلقة الآن أم أكمل الكورس؟ أكمل الحلقات كلها أولًا ثم ارجع إليها"],
  ['L25', 16, 25, "«أنا أتعافى فلا بأس أن أقع هذه المرة»: تسويف للتعافي، وهي ثغرة إن قلتها قبل الوقوع لا بعده"],
  ['L25', 19, 23, "«أعرف هذا الكلام كله ولا أطبقه»: العبرة أن تلتقط الخطأ الذي في داخلك وتضع يدك على الجرح"],
  ['L25', 21, 22, "«الفيديوهات تملأ الدنيا، فلماذا أسمع الكورس؟»: ليست الفكرة في المعلومات بل أن تلتقط خطأك أنت"],
  ['L25', 24, 25, "ماذا أقول لنفسي بعد الوقوع؟ قل: ما زلت ماشيًا على الطريق، أما قولها قبل الوقوع فثغرة"],
  ['L25', 25, 25, "هل أترك الإباحية بالتدريج؟ التعافي تدريجي على كل حال، لكن التبطيل ليس تدريجيًا"],
  ['L25', 25, 28, "«أنا متعافٍ منذ عشرة أيام»: بل مبطّل، والتعافي غير التبطيل: هو تبطيل ومعه أشياء أخرى"],
  ['L25', 28, 33, "«منع النفس بالقوة ليس تعافيًا، فهل أتركها تشاهد؟»: لا، المنع جزء من التعافي وأداة فيه"],
  ['L25', 30, 31, "كيف أمنع نفسي حين تأتي الرغبة؟ أغلق اللابتوب والإنترنت، وضع الهاتف جانبًا، وانزل لتقابل صاحبك"],
  ['L25', 33, 34, "«سأتعافى حتمًا، فلماذا أمنع نفسي الآن؟»: كمريض برد يرفض الدواء لأنه سيشفى بعد أسبوعين"],
  ['L25', 33, 36, "مثال نزلة البرد: دواء وتدفئة وغذاء معًا، والتعافي منظومة أدوات لا تأخذ بعضها وتترك بعضها"],
  ['L25', 38, 38, "ماذا أفعل كلما وقعت؟ ارجع وأمسك نفسك من جديد في كل مرة، فهذه هي التوبة"],
  ['L25', 38, 41, "هل يقع المتقي في الفاحشة؟ قد يقع لكنه لا يصر، بل يستغفر ويمسك نفسه: آية آل عمران"],
  ['L25', 41, 42, "«بدأت أقع فلأستسلم»: لا تترك نفسك بأي حجة، وحتى في أثناء الوقوع اضغط الفرامل والحق نفسك"],
  ['L25', 42, 42, "«أترك الإباحية لأن الإدمان يفسد حياتي»: الأهم أنها ذنب، فهناك آخرة وجنة ونار"],
  ['L25', 46, 50, "«لا مشكلة في هذه المرة»: كل وقوع متعمد يزيد تعلقك، كشجرة تؤجل قلعها فتمتد جذورها"],
  ['L25', 50, 51, "متى يكون توفيق الله أقرب؟ حين يراك تحاول وتجاهد ولو وقعت، لا حين تتساهل وتقول لا مشكلة"],
  ['L25', 52, 54, "«أحاول وما زلت أقع»: أنت تتحسن خطوة خطوة، كمريض البرد لا يشفيه الدواء في اليوم التالي"],
  ['L25', 56, 57, "هل يعين البقاء على طهارة؟ الطهارة تجلب الطهارة، و«من يستعفف يعفه الله» فلا تجد رغبة"],
  ['L25', 58, 59, "«اشتركت ولم أبدأ الكورس بعد»: ابدأ سماعه الآن، فهو أساس العمل كله وسيغير أشياء كثيرة في تفكيرك"],
  ['L25', 62, 63, "زميلي في المجموعة يحتاج إلى دعم، هل أرد عليه؟ نعم، فأنت تساعد نفسك وأنت تساعده"],
  ['L26', 4, 6, "ما علامات التقدم؟ مشاهدة أقل وأخف، ومتعة أضعف وشعور بالقرف والذنب، والأساس تغير القناعات"],
  ['L26', 6, 7, "«سأتوقف 90 يومًا وينتهي كل شيء»: لن يحدث، فأنت تغير شيئًا تكون في سنين ويحتاج إلى صبر"],
  ['L26', 6, 7, "«أنا محبط وأشعر أني لم أتغير»: درب نفسك على رؤية تقدمك، فهو نصف التعافي ويدفعك للإكمال"],
  ['L26', 11, 15, "هل الإباحية كإدمان الخمر والمخدرات؟ الخمر أشد وأعراض انسحابها أقسى، والإدمان جزء من المشكلة"],
  ['L26', 12, 12, "هل أعراض انسحاب الإباحية شديدة؟ لا، هي «لعب عيال» مقارنة بأعراض الخمر والمخدرات"],
  ['L26', 15, 19, "هل نترك وسائل التواصل لأنها تسبب إدمانًا؟ لا، نقللها وندير وقتها: فيلم «سوشيال ديليما»"],
  ['L26', 19, 28, "«مشكلتي إدمان دوبامين فقط»: لو صح لكفى تقليل المشاهدة كالسكر والألعاب، لكنها حرام"],
  ['L26', 28, 29, "لماذا نترك الإباحية؟ لأنها حرام أولًا ثم لأنها غير أخلاقية، وليس لأنها إدمان فقط"],
  ['L26', 30, 32, "ما الفرق الأخلاقي بين الزواج والإباحية؟ الزواج مسؤولية وبيت ونفقة وأولاد، وهي شهوة بلا ثمن"],
  ['L26', 32, 32, "هل الزواج كله جنس؟ لا، كلما كبر البيت وكبرتما وجاء الأولاد قلت نسبة الجنس في حياتكما"],
  ['L26', 32, 34, "«الزواج مكلف والإباحية مجانًا، فلماذا أدفع؟»: لو أخذها الجميع مجانًا فلا زواج ولا أسر ولا أطفال"],
  ['L26', 34, 35, "لماذا حرم الله الإباحية؟ لأنها فاحشة تدمر الدين وتفسد المجتمع، لا لمجرد أنها تسبب الإدمان"],
  ['L26', 37, 38, "المحافظة على الصلاة أهم من ترك الإباحية وتعين عليه، وترك الصلاة ذنب أكبر من المشاهدة"],
  ['L26', 41, 42, "«أبحث عن أمتع مقطع»: لا يوجد شيء اسمه الأمتع، والاستمرار في البحث عنه ينحدر بك"],
  ['L26', 43, 47, "كانت تكفيني خمس دقائق والآن أقلب بالساعات، لماذا؟ تعودت على المتعة فتطلب كمية أكبر وأشد"],
  ['L26', 47, 49, "هل تجر الإباحية إلى التحرش أو الزنا؟ فوق كل متعة أمتع منها، ولولا ما يمسكك كالصلاة لوصلت"],
  ['L26', 49, 52, "«أشاهد لتهدأ الرغبة»: كلما استجبت لها غذيتها وسمّنتها، كوسواس الوضوء يزيد كلما أطعته"],
  ['L26', 54, 56, "«ما دامت حرامًا فلا فائدة من تمارين الكورس»: ليس هذا المقصود، الإدمان جزء والحرام أولًا"],
  ['L26', 55, 55, "ما أكبر ضرر للإباحية؟ أذاها لك في الآخرة أكبر بكثير من أي أذى دنيوي يصيبك بسببها"],
  ['L26', 55, 56, "لماذا هي غير أخلاقية؟ لأنها تصرف منحط لا ترضاه على نفسك: كيف تقبل على نفسك شيئًا كهذا؟"],
  ['L26', 56, 57, "«لا أحد يخلو من الخطأ، وكل الناس تفعل الحرام»: ثغرة من أكبر الثغرات التي يجب أن تعمل عليها"],
  ['L26', 56, 58, "«حرام لكنه بسيط، أشاهد ثم أتوب والله يغفر»: تفكير بالتمني وأمن من العقوبة، وهو أكبر ثغرة"],
  ['L26', 58, 58, "«لا أستطيع أن أمسك نفسي»: لو جلس أبوك بجانبك أو وقف من يضربك بالحزام فلن تشاهد"],
  ['L26', 59, 60, "«ذنب صغير والله يتجاوز عنه»: حديث القبرين، مسلمان يعذبان بسبب النميمة وعدم التستر من البول"],
  ['L26', 60, 61, "«هذه آخر مرة ثم أتوب وأستغفر»: لا تسمح لنفسك أن تتمادى في هذا التفكير، فهو أخطر ما في الموضوع"],
  ['L26', 61, 62, "لماذا أسمع الكورس بالترتيب وأعيده؟ لأنه علاج لا معلومات، وكل إعادة تكشف لك طبقة أعمق"],
  ['L26', 62, 62, "«أعطني خطة تعافٍ جاهزة»: لا توجد خطة، اسمع الكورس فلكل واحد تركيبته"],
  ['L26', 62, 64, "«غيري يفعل أسوأ مني»: لست في أمان، وقصة رجل قُتل في معركة فعُذب بشملة أخذها من الغنائم"],
  ['L26', 65, 65, "زواجي قريب ووقعت بعد مئة يوم وأنا قلق، ماذا أفعل؟ تزوج وتوكل على الله ولا تخف"],
  ['L26', 65, 66, "«أنا تائه ولا أعرف كيف أستفيد»: الكورس الأساسي أولًا ثم المتابعة 1 و2 و8، ربع ساعة يوميًا"],
  ['L26', 67, 68, "هل خطوبة فُسخت أو صدمة قديمة سبب وقوعي؟ تؤثر بحسب كل شخص، فعالج السلوك ولا تركز كثيرًا في سببه"],
  ['L26', 68, 68, "زفافي قريب، ماذا أفعل حتى موعده؟ لا تفعل شيئًا خاصًا، واصل السماع ربع ساعة كل يوم كما أنت"],
  ['L26', 74, 74, "هل أحكي عن تقدمي في المجموعة؟ نعم، فمشاركة التقدم تثبته عندك وتشجع من معك"],
  ['L26', 74, 75, "«أخاف أن أفتن أحدًا بسؤالي في المجموعة»: لا تخف واسأل، فقد مر علينا مثله ويستفيد الجميع"],
  ['L26', 76, 76, "«أخاف دخول مكان مشبوه وأدخل هذه المواقع»: هي مثله تمامًا، دعارة إلكترونية في الحقيقة"],
  ['L27', 2, 3, "«ما زلت مدمنًا فلا قيمة لتقدمي»: ارصد أي تقدم مهما كان صغيرًا وقدّره ولا تتجاهله"],
  ['L27', 3, 5, "«وقعت فرجعت إلى الصفر»: إحباطك يأتي من تخيل التعافي لحظة خلاص نهائي تصل إليها"],
  ['L27', 5, 7, "«متى أضمن أني لن أشاهد أبدًا؟»: هذا غيب، والنبي ﷺ نفسه كان يدعو الله أن يثبت قلبه"],
  ['L27', 7, 10, "مثال نزلة البرد: لا يأمن المرض إلا ميت، فقوّ مناعتك ليقل احتمال الوقوع وتخف شدته"],
  ['L27', 9, 11, "كمن يستحم ويخرج إلى التكييف ثم يسأل لماذا أصابه البرد: لا تعرّض نفسك للفتنة"],
  ['L27', 10, 12, "التعافي رحلة لا هدف: تزكي نفسك طول عمرك، وبعد كل وقوع تبحث من أي مدخل خُدعت"],
  ['L27', 10, 12, "«أريد ألا أعصي أبدًا»: لن تصل إلى العصمة، والفرق بين الناس في درجة المعصية وحجمها"],
  ['L27', 12, 13, "علامات التقدم التدريجي: يقل الوقوع وتخف شدته، من مشاهد شاذة إلى مجرد نظرة نادرة"],
  ['L27', 14, 15, "«سأتفرغ ثلاث ساعات يوميًا لأنهي التسجيلات»: التعافي ليس مشروعًا، افهم ثغراتك دون استعجال"],
  ['L27', 15, 15, "كم مدة البرنامج وبعد كم شهر أتعافى؟ لا مدة له، فهي رحلتك وتختلف بحسب ثغراتك"],
  ['L27', 16, 20, "تمرين: قيّم مناعتك من صفر إلى عشرة (كسيدنا يوسف) قديمًا والآن، وما الذي فهمته فنقلك؟"],
  ['L27', 21, 21, "«وقعت عيني على شيء ففسد كل شيء»: تفكير أبيض وأسود، فنظرة واحدة ليست كعشر نظرات"],
  ['L27', 22, 23, "«أشاهد لأحسّن مزاجي»: كمن يأخذ الترامادول لصداع خفيف، وغيرها مئة شيء يحسن المزاج"],
  ['L27', 23, 23, "ماذا أفعل إذا ساء مزاجي؟ انزل الشارع، شاهد مقاطع قطط، اتصل بصديق، اذهب إلى الجيم، أو نم"],
  ['L27', 24, 24, "«تركت الحاسوب فقلّت مشاهدتي»: هذا تغير سلوكي، فابحث عن المبرر الذي كنت تقنع به نفسك"],
  ['L27', 25, 25, "«لا بأس أن أقع فأنا أتعافى»: استسهال الوقوع يهدم التعافي، ومنع نفسك جزء منه لا كله"],
  ['L27', 28, 35, "مثال الحاسوب والفيروس: لا ترميه لأنه أصيب، والمشاهدة سلوك عارض ليس من ذاتك ولا يجعلك سيئًا"],
  ['L27', 34, 35, "الرغبة في النساء من تركيبة الرجل، أما الاستجابة لها بالمشاهدة فسلوك يمكن أن يتغير"],
  ['L27', 36, 42, "«إن لم أجلد نفسي استسهلت الوقوع»: بل احترامك لنفسك يجعلك تستقذره ولا ترضاه لها"],
  ['L27', 41, 42, "ما احترام الذات؟ قيمتك من كونك إنسانًا كرّمه الله، لا من أفعالك أو مالك أو أهلك"],
  ['L27', 43, 45, "«أنا سيئ أصلًا وخربانة خربانة»: أنت إنسان جيد وفعلك هو السيئ، فاتركه لأنه لا يليق بك"],
  ['L27', 45, 48, "مثال الذهب في القمامة: الوقوع لا ينقص قيمتك، لكن لا يصح أن تلقي بنفسك فيه"],
  ['L27', 47, 52, "هل أشعر بالذنب بعد الوقوع؟ نعم، فالندم توبة تمنع الاستسهال، لكن دون شتم نفسك وتحقيرها"],
  ['L27', 48, 50, "«كل الناس تذنب فلا تحزن، اقبلوني كما أنا»: هذا تخدير للضمير، كمن أفسدت حميتها"],
  ['L27', 51, 51, "هل يريد الله أن أشتم نفسي بعد الذنب؟ يحب أن يراك نادمًا، لا أن تجلد نفسك وهي خلقته"],
  ['L27', 54, 55, "«أريد خطوات سلوكية لترك الإباحية»: اجلس واستمع إلى لقاءات المجتمع، فهذا سلوك"],
  ['L27', 55, 55, "«وقعت بعد 57 يومًا فسأعيد العد من الأول»: لا عدّاد عندنا ولا شيء اسمه البدء من جديد"],
  ['L27', 56, 56, "«غاب عقلي فوقعت» أو «عقلي يريد وأنا أريد»: عقلك هو أنت، فقل أنا ولا تقل عقلي"],
  ['L27', 56, 57, "«لماذا وقعت رغم ثباتي مدة طويلة؟»: لديك عشر ثغرات، سددت بعضها وبقي بعضها، فهذا طبيعي"],
  ['L27', 57, 59, "«زفافي قريب وأخاف الفشل ليلة الدخلة»: التعثر فيها شائع من الضغط، شاهدت أم لم تشاهد"],
  ['L27', 59, 60, "«لا أعرف كيف أعاشر زوجتي»: الزواج ليس ليلة الدخلة، تتعلمان ذلك معًا ويتطور كل مرة"],
  ['L27', 60, 61, "«هل أتزوج إن لم أتعاف؟»: تزوج إن كنت محترمًا تعمل وتصلي وتقوم من ذنبك، فالأهلية عوامل عدة"],
  ['L27', 60, 60, "«إن لم أتعافَ ستتأثر علاقتي بزوجتي»: لا تخف إن كنت محترمًا تتقي الله وتقوم من ذنبك"],
  ['L27', 60, 60, "«لن أتزوج حتى أصير كسيدنا يوسف»: لو اشترط كل واحد هذا لما تزوج أحد، فكلنا نتعرض للفتن"],
  ['L27', 61, 62, "«أنتظر الفرصة المثلى لأبدأ التعافي»: تسويفك من تخيل التعافي هدفًا تركز فتصل إليه"],
  ['L27', 62, 63, "«أقع بعد الجيم أو القهوة، هل أتركهما؟»: لا، افهم مبررك، مثل: نشاطي عالٍ فسأستمتع أكثر"],
  ['L27', 63, 63, "ماذا أسأل نفسي بعد الوقوع؟ بماذا كان أخف من سابقه لتحتفل، ثم ما المبرر الذي أوقعك؟"],
  ['L27', 64, 65, "«سأغلق فيسبوك وأعتزل حتى أتعافى»: لا توقف حياتك، ولا تذهب إلى الفتن برجليك"],
  ['L28', 2, 4, "«سماع ساعة ونصف ثقيل عليّ»: اسمع ربع ساعة كل يوم قبل النوم، وإن اندمجت فأكمل"],
  ['L28', 2, 3, "«أنهيت الكورس الأساسي، هل أعيده؟»: نعم، اسمعه مرة ثانية وثالثة ورابعة، ربع ساعة يوميًا"],
  ['L28', 4, 5, "«سأجاهد نفسي وأنقطع 90 يومًا فأشفى»: لا تعالج بالقوة تركيبة نفسية تكونت عبر سنين"],
  ['L28', 5, 6, "هل معرفة أضرار الإباحية كإدمان الدوبامين تكفي؟ لا، فالتوعية والتحفيز لا يعالجان الجذور"],
  ['L28', 8, 11, "مثال الحرارة وخافضها: الوقوع عرض لا مرض، فعالج سببه بدل أن تحارب العرض وحده"],
  ['L28', 11, 13, "«تنقصني الهمة وقوة الإيمان»: تركت ذنوبًا كثيرة بإيمانك الحالي، فافهم تعلقك بالإباحية"],
  ['L28', 13, 21, "«الطريق طويل، من أين الصبر؟»: كمن لا يرى عضلاته في مرآة الجيم، تصبّره زيادة عدّتين"],
  ['L28', 22, 24, "كيف أعرف أني أتقدم وأنا ما زلت أقع؟ أيام أقل، ومدة أقصر، ومشاهد أخف، وسقطات كبيرة أندر"],
  ['L28', 24, 25, "«أراقب تقدمي وحدي ولا أجده»: شرطه متابعة التسجيلات والمجموعة لتتغير قناعاتك الخاطئة"],
  ['L28', 25, 26, "«لا فائدة مني»: هذا ما يريد الشيطان أن تصل إليه، فأجبر نفسك على رؤية التقدم الصغير"],
  ['L28', 26, 26, "«أريد ألا أقع أبدًا من الآن»: ليس وقته، انغمس ستة أشهر أو سنة ثم قارن أين كنت"],
  ['L28', 27, 28, "محاور التغيير أربعة: التحفيز والقرار وصناعة التغيير والتثبيت، والاحتفال بالتقدم تثبيت"],
  ['L28', 32, 32, "هل تؤثر مجالسة من يقعون كثيرًا؟ نعم، كنافخ الكير، ومن قتل 99 نفسًا نُصح بصحبة قوم عابدين"],
  ['L28', 34, 34, "«لا ينفع معي أي حل»: اصبر بمراقبة تقدمك، بشرط انتظامك معنا، ولا تأخذ الأمر بالقوة"],
  ['L28', 41, 47, "«أقع الآن وأتوب بعدها»: الاستهانة بالذنب وبنظر الله ذنب آخر يحتاج توبة وقد يمنع قبولها"],
  ['L28', 44, 46, "قصة الثلاثة الذين خُلّفوا: صحابة أجلاء تحملوا المقاطعة ولم تُقبل توبتهم إلا بعد 50 يومًا"],
  ['L28', 47, 48, "التفكير بالتمني: أن تأمل ما احتمال حدوثه ضعيف جدًا، وهو غير حسن الظن بالله"],
  ['L28', 49, 50, "«سأستغفر فيغفر الله لي حتمًا»: الاستغفار عمل وحصول المغفرة شيء آخر، فلا ضمان معك"],
  ['L28', 50, 53, "«وقعت فستنزل عليّ كارثة»: هذا تفكير كارثي، والجزع يجعلك مهزوزًا فيتلاعب بك الشيطان"],
  ['L28', 53, 56, "«كل الناس تخطئ ولست عمر بن الخطاب»: لا تستهن ولا ترتعب، وأحسن الظن بالله ظنًا يجعلك تستحي"],
  ['L28', 54, 55, "«أشعر أن الله يترصدني لأني وقعت»: الله رحيم كريم، قم وأكمل وقل: يا رب أطمع في رحمتك"],
  ['L28', 54, 55, "ماذا أدعو بعد الوقوع؟ يا رب، كما أعنتني فقمت وصليت ولم تحرمني الصلاة، نجّني من هذا الذنب"],
  ['L28', 56, 59, "«أريد حيلة تمنعني وأنا أعمل وحدي في غرفتي»: لا حيلة، أشغل نفسك حتى تعالج القناعة"],
  ['L28', 59, 60, "«الفكرة تأتيني وتضغط عليّ»: الخاطرة تمر لحظة، أما الاستمرار فأنت من يفكر مستمتعًا بها"],
  ['L28', 60, 62, "مثال الطفل الزنّان: الرغبة تلح لأنك تعدها أن تستسلم إذا اشتدت وقلت «لا أقدر»"],
  ['L28', 62, 63, "«أعرف أنه حرام ومع ذلك أقع»: ابحث عن حجتك ساعتها، مثل «لم أشاهد منذ مدة فلا مشكلة»"],
  ['L28', 63, 64, "«يحدث الأمر في ثوانٍ ولا أعرف مبرري»: وراءه قناعات، وكشفها يحتاج وقتًا ومعرفة بالتشوهات"],
  ['L28', 66, 66, "هل يكفي أن أتجنب المواقف التي أقع فيها؟ تجنب ما تستطيع، لكن كثيرًا منها من صميم الحياة"],
  ['L29', 3, 5, "التعافي كبناء العضلات في الجيم: يحتاج إلى استمرار ووقت، فلا تترك بعد أسبوعين بلا نتيجة"],
  ['L29', 5, 6, "«وقعت، إذن لا فائدة مني»: اعزم ألا تعود واستعن بالله، والوقوع وارد ما دامت مناعتك لا تكفي"],
  ['L29', 6, 7, "«قررت التوقف اليوم، فلماذا أقع؟»: عند الشيطان 5000 حجة صارت قناعات عندك، وزوالها يأخذ وقتًا"],
  ['L29', 7, 7, "لماذا نحتفل بتقدم صغير؟ لئلا تحبط: ركز على الكيلو الذي زدته في الجيم لا على اكتمال العضلات"],
  ['L29', 8, 8, "مساعدة زملائك في المجتمع بعد أن تتقدم تثبتك أكثر وتجعلك تفهم ثغراتك أحسن"],
  ['L29', 9, 10, "كيف أعرف أني أتقدم وأنا ما زلت أقع؟ مرات أقل، ومقاطع أخف، ومشاهدة بلا عادة سرية أو العكس"],
  ['L29', 10, 15, "«صرت أقرف من العري»: فطرة سليمة لا نفور من النساء أو الجنس، كما في قصتي جريج ويوسف"],
  ['L29', 11, 13, "قصة جريج العابد: مجرد رؤية وجوه المومسات كانت عقوبة، فالطبيعي أن تنفر من هذه المشاهد"],
  ['L29', 15, 20, "«أشاهد الإباحية أحسن من أن أزني»: أنت تعتاد الفواحش وتألفها، فيصير الزنا أقرب إليك لا أبعد"],
  ['L29', 20, 21, "لا أحد يستيقظ فيقرر أن يزني: الشيطان يستدرجه خطوة خطوة"],
  ['L29', 22, 25, "«لا يزني الزاني وهو مؤمن» وقصة أصحاب الغار: الإباحية تسحب إيمانك الذي يحميك من الزنا"],
  ['L29', 26, 27, "«ما زلت أقع فأنا ما زلت مدمنًا»: انظر بتفاؤل إلى ما تحسن، كمن كان يقع يوميًا ثم صبر أسبوعين"],
  ['L29', 27, 28, "«صرت أعرف قبل الوقعة أني سأقع»: انتقلت المشكلة من اللاوعي إلى الوعي، وهذا في ذاته تقدم"],
  ['L29', 28, 32, "«أترك الإباحية أولًا ثم أذاكر وأتمرن وألتزم»: الحياة أقصر من أن توقفها وتمشيها بالتوالي"],
  ['L29', 28, 30, "الأعمال الصالحة يجلب بعضها بعضًا: كمن قلّ حبه للمشاهدة لأنه لا يقدر بعدها على أوزان الجيم"],
  ['L29', 32, 35, "لا تترك الصلاة والدراسة والجيم بحجة الإباحية: حياتك نظام، والحسن فيها يحارب السيئ ويحجمه"],
  ['L29', 34, 34, "«لن أتزوج إلا حين أترك الإباحية»: الزواج نفسه سيساعدك على تركها"],
  ['L29', 36, 37, "ما البديل عن إيقاف حياتي حتى أتعافى؟ عالج الإباحية بالتوازي، فمشاكلك وذنوبك لن تنتهي يومًا"],
  ['L29', 37, 38, "«سأفرغ يومي كله للتعافي»: لن تسرّعه، فليس امتحانًا تجمع مادته، تكفي ربع أو نصف ساعة يوميًا"],
  ['L29', 38, 40, "«الإباحية سبب فشلي واكتئابي وفقدان شغفي»: لوم وتفكير خطي خطير تعمقه حملات التوعية"],
  ['L29', 41, 44, "مثال «ذاكر تنجح»: المذاكرة عامل لا ضمان، وهذا فرق التفكير الخطي عن التفكير النظامي"],
  ['L29', 45, 49, "«سأعاني ضعفًا جنسيًا مع زوجتي بسبب الإباحية»: هي عامل، والتوتر من هذا الخوف عامل آخر"],
  ['L29', 50, 50, "هل تسبب الإباحية الاكتئاب وضعف الثقة والشغف؟ هي عامل ضمن عوامل، ولا تؤثر في الجميع بدرجة واحدة"],
  ['L29', 51, 51, "«سأصلح حياتي حين تُعالج الإباحية»: تخلٍّ عن المسؤولية، وهذه العقلية أخطر من الإباحية نفسها"],
  ['L29', 52, 53, "«أريد دخول مصحة لأترك الإباحية»: المصحات لمدمني المخدرات، وهذه عقلية استسلام، فقوِّ نفسك"],
  ['L29', 53, 53, "هل هناك أمل في التعافي؟ نعم طبعًا بإذن الله، ولولا الأمل ما اجتمعنا هنا"],
  ['L29', 57, 58, "كيف أتأكد قبل الزواج أني سليم من سرعة القذف؟ لا أحد يعرف ذلك إلا بعد أن يتزوج"],
  ['L29', 58, 59, "الفشل أو سرعة القذف ليلة الدخلة أمر طبيعي بسبب التوتر، والجنس يُتعلم أثناء الزواج"],
  ['L30', 1, 3, "بأي ترتيب أسمع اللقاءات؟ الكورس الأساسي ثم المتابعة 1 و2 و8، ثم البقية حسب العنوان"],
  ['L30', 3, 3, "هل يكفي سماع الكورس الأساسي مرة واحدة؟ هو مركز، وتحتاج إلى سماعه أكثر من مرة لتستفيد"],
  ['L30', 8, 10, "متى أقول إني تعافيت نهائيًا؟ لا توجد هذه اللحظة، فالكل معرض للفتنة، ويوسف نفسه لجأ إلى ربه"],
  ['L30', 11, 12, "«الصحابة كانوا يعيشون بين الزوجات وملك اليمين»: غير قليل منهم كان فقيرًا لا يقدر على الزواج"],
  ['L30', 13, 14, "«لا أجد ما أتزوج به فأشاهد الإباحية»: آية «وليستعفف الذين لا يجدون نكاحًا» نزلت لحالتك فاستعفف"],
  ['L30', 14, 15, "لماذا نهى النبي الصحابة عن الاختصاء لقتل الشهوة؟ لأنه يسلب صفات الرجل، والشهوة جزء من رجولتك"],
  ['L30', 14, 14, "هل المطلوب مني أن أترهبن؟ لا، المطلوب أن تستعفف وتصبر، ومن يستعفف يعفه الله"],
  ['L30', 15, 16, "لماذا اشتدت الفتنة اليوم؟ غريزة وصناعة مربحة وضعف تدين، والدعارة صارت تدخل بيتك بالإنترنت"],
  ['L30', 17, 18, "«هل سأبقى أشاهد طوال عمري؟»: لا، هي درجات، وكلما عملت على نفسك ضعف أثر المغريات عليك"],
  ['L30', 18, 19, "«أعمل على نفسي منذ سنين وما زلت مكاني»: مستحيل، فالمحاولة تقدمك، وعليك إجبار نفسك على رؤية ذلك"],
  ['L30', 19, 22, "«تقدمت لكن وقعت فأنا ما زلت مدمنًا»: تفكير أبيض وأسود كسول يحبطك ويكسر مجاديفك"],
  ['L30', 22, 23, "لماذا «الاحتفالات» بتقدم صغير أراه تافهًا؟ لتدرب عقلك على رؤيته، فهو وقود التغيير"],
  ['L30', 22, 22, "«باظت خلاص» بعد الوقوع: هذا كل ما يريده الشيطان منك، أن تترك نفسك"],
  ['L30', 24, 26, "لا تنعزل مكتئبًا بعد الوقعة، انزل وصلِّ وقابل أصحابك: الذئب يأكل من الغنم القاصية"],
  ['L30', 26, 27, "«صرت أفكر كثيرًا قبل أن أقع لكني أقع»: تقدم ممتاز، فمناعتك زادت والساعة ستصبح يومًا"],
  ['L30', 27, 29, "«لماذا أقاوم وأنا سأقع في النهاية؟»: كل ساعة مقاومة تضاف إلى رصيدك وتصير يومًا ثم أسبوعًا"],
  ['L30', 28, 29, "إلى متى أؤجل هذه الرغبة؟ حتى تتزوج، وإن كنت متزوجًا فاصبر عن الحرام حتى الجنة، ففيها أحلى"],
  ['L30', 30, 32, "«سلام عليكم بما صبرتم»: اختبار الدنيا أن تؤجل المتعة المحرمة قدر ما تستطيع، لا أن تكون مثاليًا"],
  ['L30', 33, 34, "«قاومت ثلاثة أيام ثم وقعت من ضغط العمل»: صرت أقوى، والتعافي ألا تحتاج إلى هذه المتعة في يومك"],
  ['L30', 35, 41, "«أقع لأخلص من زن الشهوة وأتفرغ لعملي»: تهدأ الآن، لكن تعلقك بها يزيد على المدى الطويل"],
  ['L30', 37, 40, "مثال المرأة العفيفة ومن يراودها: إن أطعت الشيطان مرة عرف أنك «تأتي بالزن» وعاد إليك أجرأ"],
  ['L30', 41, 43, "هل الوقوع بعد مقاومة أيام أحسن من الوقوع الآن؟ نعم، وصبرك تثاب عليه حتى لو وقعت"],
  ['L30', 43, 43, "ماذا أفعل حين يلح عليَّ الشيطان؟ هو يستغل نقاط ضعفك، فاسمع اللقاءات ولاحظ ثغراتك وسدها"],
  ['L30', 43, 44, "«مرة أصبر كثيرًا ومرة لا أصبر»: التقدم زجزاج لا خط مستقيم، ووقعتك إجمالًا أحسن مما قبلها"],
  ['L30', 44, 46, "«بعد مدة صبر أقع أكثر من قبل»: غالبًا لا يعادل وقوعك كل يوم، فقاوم أطول في المرة التالية"],
  ['L30', 46, 47, "هل طول مدة الصبر هو المقياس الوحيد لتقدمي؟ لا، هو مؤشر واحد من مؤشرات وعوامل كثيرة"],
  ['L30', 47, 49, "«أمسك نفسي شهرًا ونصفًا ثم أقع بنهم»: كمن يكبس غطاء حلة تغلي فتنفجر، أطفئ النار أولًا"],
  ['L30', 48, 49, "«العلاج فن مش عافية»: لا تكتفِ بقول «لن أتفرج» وقناعة «أنا محروم وهذا حقي» تغلي داخلك"],
  ['L30', 49, 50, "هل يكفي الصبر وحده للتعافي؟ لا، الاعتماد عليه وحده كبت ينفجر، فعالج قناعاتك وقاوم معًا"],
  ['L30', 50, 55, "«مللت من كثرة المحاولة، فإلى متى؟»: حتى تموت، كالرياضة لا يكفيك فيها سنة جيم ثم تتركها"],
  ['L30', 53, 54, "«اشترك معنا وستترك الإباحية في 90 يومًا»: تضليل، فستحافظ على عفتك حتى تموت"],
  ['L30', 54, 56, "هل يغنيني الزواج عن المجاهدة؟ لا، يساعدك ولا يعصمك ولو تزوجت أربعًا، فالإنسان لا يشبع"],
  ['L30', 56, 56, "هل سأجاهد نفسي طوال عمري بالشدة نفسها؟ لا، يسهل الأمر كلما عملت على نفسك، لكن لا تترك يدك"],
  ['L30', 56, 56, "هل يقع المتزوجون في هذه المشكلة أيضًا؟ نعم، نحو نصف الحاضرين في اللقاء متزوجون"],
  ['L30', 60, 61, "ماذا أفعل حين تكون الشهوة عالية؟ أشغل نفسك وقاوم، وهذا حل مؤقت، فلا بد أن تعمل على نفسك"],
  ['L30', 60, 60, "«أشتكي من الشعور بالذنب»: ما تشتكي منه جلد ذات، أما الشعور بالذنب فشعور صحي"],
  ['L30', 61, 61, "«أحس أن هناك حياة سعيدة لن أعيشها»: أنت تصل إليها تدريجيًا ما دمت تعمل على نفسك"],
  ['L31', 2, 3, "لماذا نبدأ بالاحتفال بالتقدم قبل البحث عما ينقصنا؟ لأن أفكارك في حركة دائمة ولو لم ترها"],
  ['L31', 3, 4, "«أنا حقير وفاشل بعد كل وقعة»: تعودت جلد ذاتك فلا ترى تقدمك، ورصده قرابة نصف التعافي"],
  ['L31', 4, 7, "هل سأجاهد الشهوة طول عمري؟ نعم، هذا اختبار الدنيا، ورؤية تقدمك والفرح به يصبّرانك"],
  ['L31', 5, 7, "اختبار الدنيا في كبسولة: صبر على الطاعة، وصبر عن المعصية والشهوة المحرمة، وصبر على البلاء"],
  ['L31', 8, 9, "أول سؤال بعد الوقوع والتوبة: بماذا كانت هذه الوقعة أحسن من السابقة؟ ما دمت تعمل فثمة تقدم"],
  ['L31', 9, 10, "وقعت لكني أتقدم، كيف أعرف؟ ضمير يؤنب أكثر، تردد قبل الفتح، محتوى أخف، ومدة أقصر"],
  ['L31', 9, 9, "«ضميري صار يؤنبني أكثر بعد الوقوع»: تقدم، كان نائمًا وبدأ يصحو، وهو الذي سيمنعك"],
  ['L31', 11, 12, "رصد التقدم تدريب كالجيم: لا تقدر على 10 كيلو؟ احمل 5، صعب في البداية ثم تزيد"],
  ['L31', 12, 20, "«الإباحية غيرت ميولي ومسارات مخي بلا رجعة»: ضلال، فالصحابة شربوا الخمر سنين ولم يعودوا لها"],
  ['L31', 21, 23, "هل سلوكي مجرد مسارات عصبية؟ لا، السلوك محصلة عوامل كثيرة والمسارات واحد منها"],
  ['L31', 24, 26, "«مسار الإباحية سيعيدني إليها طول حياتي»: مراقبة الله وخوف النار والصلاة مسارات أيضًا"],
  ['L31', 26, 26, "هل إدمان الإباحية موجود فعلًا؟ نعم لا ننكره، لكنه ليس الجزء الوحيد في مخك"],
  ['L31', 27, 31, "«أنا مريض ومسارات مخي تجبرني»: عذر ناقص مضلل، فلن تقبله ممن يتحرش بأختك في الشارع"],
  ['L31', 31, 32, "«أنا مسيّر لا مخيّر»: حجة الجبرية، ولو ضربت قائلها وقلت «غصبًا عني» لما قبل عذرك"],
  ['L31', 33, 34, "هل أنا مجبر على المشاهدة؟ لا، في مخك مليارات المسارات الأخرى، وأنت مكلف تختار وتحاسب"],
  ['L31', 37, 37, "«المشاهدة غصب عني»: هذه القناعة نفسها تولّد مسارات تجعلك تستسلم للإباحية"],
  ['L31', 38, 39, "ما الذي يحرك سلوكي؟ قناعاتك، والمسارات العصبية مجرد وصلة بين ما تقتنع به وما تفعله"],
  ['L31', 39, 40, "انقطعت طويلًا في الجيش أو السجن ثم عدت للمشاهدة: ضعف المسار لا يكفي ما دامت القناعات كما هي"],
  ['L31', 40, 41, "أي قناعات أراجعها؟ ما تمثله لك الإباحية، ونظرتك للذنب والتوبة والآخرة والنساء وخوفك من الله"],
  ['L31', 41, 41, "هل تحكمني الغريزة كالحيوان؟ لا، لست قطة ولا عصفورة، لك عقل وقناعات بعلاجها يتوجه سلوكك"],
  ['L31', 41, 43, "هل أركز على علاج الإدمان؟ لا، الإدمان والتعود جزء مهمل، نحو 5% فقط، والباقي قناعاتك"],
  ['L31', 41, 41, "كيف أمحو مسار الإباحية من مخي؟ لا تنشغل به، يتغير حتمًا وأنت تعمل، وافهم قناعاتك أولًا"],
  ['L31', 42, 42, "«معكم منذ سنة وما زلت أعافر»: هل سمعت الكورس أصلًا؟ العلاج أمامك، اسمع ربع ساعة يوميًا"],
  ['L31', 43, 45, "سكب الصحابة خمرهم المخزنة حتى صارت الشوارع كالنهر: بشر مكلفون نزل عليهم الأمر فأطاعوا"],
  ['L31', 46, 46, "احذر من يقول إن أثر الإباحية لا يزول: كلامه يحبطك ويغرزك فيها أكثر، ولو كان ينوي محاربتها"],
  ['L32', 2, 3, "«سأمسك نفسي 90 يومًا وأتعافى»: حكايات كألف ليلة وليلة، فالتعافي رحلة وليس هدفًا"],
  ['L32', 3, 4, "«أنا متعافٍ منذ ثلاثة أيام»: هذا توقف، والتعافي تغير قناعاتك عن نفسك والجنس والنساء والذنوب"],
  ['L32', 4, 4, "هل آخذ إجازة من العمل أو الجامعة لأركز على التعافي؟ لا، هو عملية يومية موازية لحياتك"],
  ['L32', 5, 6, "تحتقر كل تغير صغير؟ كمن يرمي كل طوبة تعطى له، والجدار بينك وبين الإباحية يبنى طوبة طوبة"],
  ['L32', 7, 8, "ما علامات التقدم وأنا ما زلت أشاهد؟ تباعد الوقعات، نفور أكثر، صبر أطول، واندماج أقل"],
  ['L32', 9, 9, "هل الوقوع يعني أني لا أتعافى؟ هو طبيعي في رحلة التعافي، والمهم أن تتقدم رغم الوقوع"],
  ['L32', 9, 14, "«كل الناس تغلط وكل ابن آدم خطاء، فما المشكلة لو وقعت مرة؟»: انهزامية، أي رضا بالنقص"],
  ['L32', 11, 14, "«الإباحية والعادة السرية أهون من الزنا» أصبّر بها نفسي: هو تشوه الانهزامية نفسه"],
  ['L32', 12, 13, "«ما دمت أقع فأنا ما زلت مدمنًا»: مثالية تحتقر النقص حتى لو صارت وقعاتك أحسن بكثير"],
  ['L32', 14, 17, "ما الفرق بين تقبل النقص والرضا به؟ التقبل فهم لضعفك مع سعي للتحسن، والرضا استسلام للخطأ"],
  ['L32', 20, 22, "«ما من عبد إلا له ذنب يعتاده الفينة بعد الفينة»: تذكّره بعد الوقوع صواب، وقبله مدخل للشيطان"],
  ['L32', 25, 27, "«الذنب ذنب في النهاية»: لا، درجات: التحرش أو الزنا ليس كنظرة عابرة في الشارع"],
  ['L32', 28, 29, "كم مدة «الفينة بعد الفينة»؟ درجات: من يشاهد مرة في الشهر ليس كمن يشاهد كل يوم"],
  ['L32', 30, 33, "كيف أتقبل ضعفي دون رضا بالذنب؟ لست معصومًا، لكن لماذا كل يوم؟ ولماذا ساعة أمام الإباحية؟"],
  ['L32', 33, 34, "نكتة «ضربني مئة قلم على سهوة»: قلم أو اثنان سهو، أما المئة فمعناها أنك تركت نفسك"],
  ['L32', 35, 36, "ما الوسط بين المثالية والانهزامية؟ التعافي الحقيقي: تقبل الخطأ مع إدراك أن الذنوب درجات"],
  ['L32', 36, 39, "هل أترك الإباحية بالتدريج فأقرر المشاهدة يومًا بعد يوم؟ لا، هذا رضا بالذنب يميت ضميرك"],
  ['L32', 38, 39, "«أنيّم ضميري اليوم وأشاهد»: لا تمته، فهو أهم مورد خلقه الله داخلك ليمنعك من الذنب"],
  ['L32', 39, 39, "ما معنى أن التعافي تدريجي؟ كانت عشر ثغرات، سددت واحدة فقد يوقعك الشيطان من التسع الباقية"],
  ['L32', 40, 40, "«تعبت من جلد الذات، ذنب وسأتعايش معه»: انتقلت من المثالية إلى الانهزامية، وكلاهما خطأ"],
  ['L32', 42, 42, "صمدت أسبوعين ثم وقعت، لماذا؟ سددت ثغرات، وعملت ثغرة أخرى لم تنتبه لها"],
  ['L32', 44, 44, "«محبط وأشعر أني لن أصل أبدًا»: لأنك تتخيل التعافي عصمة من الخطأ، وهذا غير واقعي"],
  ['L32', 44, 45, "«الإباحية أفسدت حياتي وجعلتني لا أصلي»: لا تستسلم لأثرها، ضع لنفسك نمط حياة صحيًا"],
  ['L32', 45, 47, "التحذير المبالغ فيه من أضرار الإباحية يسبب الوسوسة، والصواب التحذير منها دون مبالغة"],
  ['L32', 46, 47, "هل العادة السرية تضعف البصر والركب؟ لا، هذه أضرار غير حقيقية من مبالغات التحذير"],
  ['L32', 47, 50, "«أشاهد إذن لا يصح أن أتزوج»: وسوسة لا تنطبق على أغلب الشباب، والزواج من أهم عوامل العفة"],
  ['L32', 48, 48, "من المشاهد الذي لا يصلح للزواج؟ قلة مشكلاتها أكبر من الإباحية: لا مسؤولية وغالبًا لا صلاة"],
  ['L32', 50, 50, "هل أظلم زوجتي إن تزوجت وأنا أشاهد؟ لا، ما دمت مجتهدًا متحملًا للمسؤولية فتوكل على الله"],
  ['L32', 53, 54, "«إذا بدأت يستحيل أن أوقف نفسي»: تتوقف لو دخل عليك أحد، فافهم ما اقتنعت به فتركت نفسك"],
];

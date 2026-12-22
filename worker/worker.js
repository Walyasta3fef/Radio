// =====================
// خادم البحث بالمعنى لموقع وليستعفف (Cloudflare Worker)
// الربط المطلوب في إعدادات الـ Worker:
//   INDEX       مخزن KV للفهرس
//   AI          Workers AI
//   ADMIN_PASS  كلمة مرور صفحة بناء الفهرس (Secret)
// الطلبات:
//   GET  /search?q=...      أقرب 5 دقائق لمعنى النص، ومن كل دقيقة أقرب جملتين
//   GET  /search?q=...&x=1  تجربة تحويل السؤال إلى جملة فصحى (تطلبها صفحة الاختبار وحدها)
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
const POOL_BOTH = 30;         // المرشحون حين يُبحث بالسؤال الأصلي وبجملته الفصحى وبالقناعة التي وراءه معًا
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

// أقرب POOL دقيقة بالمتجهات
function nearestRows(meta, qv) {
  const dim = meta.dim, n = meta.ids.length, vec = mem.vec, sc = meta.sc;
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
  return best;
}
// واحدة من كل قائمة بالتناوب دون تكرار، فلا تطغى نتائج الجملة الفصحى أو القناعة على نتائج السؤال الأصلي
function mergeRows(lists) {
  const out = [], seen = new Set();
  for (let i = 0; i < POOL; i++) {
    for (const x of lists.map(l => l[i])) if (x && !seen.has(x.r) && out.length < POOL_BOTH) { seen.add(x.r); out.push(x); }
  }
  return out;
}

async function handleSearch(req, env, ctx) {
  const url = new URL(req.url);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
  if (q.replace(/\s/g, '').length < 2) return json(req, { error: 'short' }, 400);
  const ip = req.headers.get('CF-Connecting-IP') || 'x';
  if (tooMany('s:' + ip, HOUR_LIMIT)) return json(req, { error: 'busy' }, 429);

  const meta = await loadIndex(env);
  if (!meta) return json(req, { error: 'no-index' }, 503);
  // التجربة: يُبحث بالسؤال كما كُتب وبجملته الفصحى وبالقناعة التي وراءه معًا. إن تعذّر التحويل يبقى البحث بالسؤال وحده
  const trial = url.searchParams.get('x') === '1';
  const capped = await rerankCapped(env);
  let q2 = '', beliefs = [];
  if (trial && !capped) { try { ({ q2, beliefs } = await rewrite(env, q)); } catch (e) { q2 = ''; beliefs = []; } }
  const qvs = await embed(env, [q, q2, ...beliefs].filter(Boolean));
  const best = qvs.length > 1 ? mergeRows(qvs.map(v => nearestRows(meta, v))) : nearestRows(meta, qvs[0]);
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
    const scored = c.ps.map((p, i) => ({ i, s: Math.max(...qvs.map(v => dot(v, pv[c.from + i]))) }));
    const pick = scored.sort((a, b) => b.s - a.s).slice(0, PICK).map(x => x.i).sort((a, b) => a - b);
    c.q = pick.map(i => c.ps[i]);
  });

  // إعادة الترتيب بنموذج لغوي يقرأ السؤال والمرشحين؛ وإن تعذّر (أو نفدت الحصة المجانية) يبقى ترتيب المتجهات
  let order = null, why = 'few';
  if (capped) why = 'cap';
  else {
    try { const rk = await rerank(env, q, cands, trial ? { q2, beliefs } : null); order = rk.order; why = rk.why; }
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
  // التجربة لا تدخل سجل أسئلة الزوار
  if (trial) return json(req, { r: results, rr: !!order, rrw: why, q2, bl: beliefs });
  const lg = env.LOG ? randomId() : null;
  if (lg) waitLater(ctx, logSearch(env, lg, q, results, !!order));
  return json(req, { r: results, rr: !!order, rrw: why, lg });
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

// نص رد النموذج اللغوي بشكلي الرد المعروفين، بلا تفكير وبأرقام غربية
function modelText(r) {
  let txt = '', fin = '';
  if (r && typeof r.response === 'string') txt = r.response;
  else if (r && r.choices && r.choices[0]) {
    const c = r.choices[0];
    txt = (c.message && c.message.content) || c.text || '';
    fin = c.finish_reason || '';
  }
  txt = String(txt).replace(/<think>[\s\S]*?(<\/think>|$)/g, '')
    .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x660));
  return { txt, fin };
}

// قناعات تتكرر في كلام المشاركين ويرد عليها الكوتش، من خريطة تفكيره المستخرجة من اللقاءات.
// s: الجملة التي يُبحث بها، eg: أمثلة بالعامية تساعد النموذج على الاختيار. النموذج يختار رقمًا ولا يؤلف قناعة
const BELIEFS = [
  { s: 'سأشاهد هذه المرة فقط، ومرة واحدة لن تضر ولن يحدث شيء', eg: 'ما جاتش من مرة، شوية وخلاص، دي آخر مرة' },
  { s: 'سأشاهد الآن ثم أتوب وأستغفر بعدها', eg: 'هتفرج وأبقى أتوب، ربنا غفور' },
  { s: 'المشاهدة أكبر متعة ولا شيء آخر يسعدني مثلها', eg: 'أتبسط، دي أكتر حاجة ممتعة، فرصة ما تتعوضش' },
  { s: 'إن لم أشاهد فسأبقى متضايقًا ولن أنام ولن أستطيع التركيز', eg: 'مش هعرف أنام غير كده، أتفرج عشان أهدى' },
  { s: 'سأقع في النهاية على أي حال، فلا فائدة من المقاومة', eg: 'كده كده هقع، الفكرة جات خلاص' },
  { s: 'كل الناس تخطئ، فوقوعي أمر عادي', eg: 'كل الناس بتغلط، كلهم بيتفرجوا' },
  { s: 'هذا ذنب صغير، وهو أهون من الزنا', eg: 'دي من الصغائر، أحسن ما أزني' },
  { s: 'الأمر خارج عن إرادتي، والفكرة أو الإدمان يجبرني', eg: 'غصب عني، مخي بيخليني' },
  { s: 'ما دمت وقعت فقد ضاع اليوم كله، فلأكمل', eg: 'اليوم باظ، باظت باظت' },
  { s: 'أنا سيئ ولا أستحق، وأكره نفسي بسبب وقوعي', eg: 'أنا حقير، كرهت نفسي' },
  { s: 'ما زلت أقع، إذن أنا لا أتقدم ولن أتعافى', eg: 'مفيش فايدة، لسه بقع' },
  { s: 'تعافيت ولن أعود أبدًا، فلا أحتاج إلى الحذر', eg: 'خلاص خفيت، مش هشوف تاني' },
  { s: 'أنا أسير في طريق التعافي، فلا بأس أن أقع هذه المرة', eg: 'ما أنا كده كده بتعافى، بقالي كتير ثابت' },
  { s: 'الشهوة احتياج لا بد من إشباعه', eg: 'احتياج طبيعي، لازم أفضّيها' },
  { s: 'أنا محروم من حقي الطبيعي، فأنا مظلوم', eg: 'مش قادر أتجوز، ده حقي' },
  { s: 'الله غاضب علي ولن يغفر لي، وكل ذنب تنزل بعده مصيبة', eg: 'ربنا بيعاقبني، ليه أنا بالذات' },
  { s: 'لن أتعافى إلا بعد أن أتزوج أو تتغير ظروفي', eg: 'لما أتجوز هبطل، لما أشتغل هبطل' },
];
const BELIEF_MAX = 2;        // أقصى عدد من القناعات لكل سؤال

// يكتب ما يقصده الزائر بجملة فصحى واحدة واضحة، دون جواب أو نصيحة، ويختار من القائمة القناعة التي وراء السؤال إن وُجدت
async function rewrite(env, q) {
  const sys = 'سيكتب شاب يتعافى من إدمان الإباحية جملة بالعامية المصرية أو غيرها، وقد تكون ناقصة أو كأنه يكلم نفسه. '
    + 'اكتب الفكرة نفسها بجملة فصحى واحدة قصيرة وواضحة، بصيغة المتكلم. '
    + 'إن حذف كلمة يدل عليها الكلام فاذكرها: «أتفرج» تعني مشاهدة الإباحية، و«أقع» تعني العودة إليها. '
    + 'إن كانت الجملة حجة يقنع بها نفسه فأظهر الحجة كما هي. إن كانت الجملة لا تذكر المشاهدة ولا تدل عليها فلا تضفها. '
    + 'لا تجب ولا تنصح ولا تضف فكرة لم يقلها.\n'
    + `ثم اختر من القائمة الآتية رقم القناعة التي تقف وراء الجملة، أو رقمين إن كان في الجملة فكرتان، الأوضح أولًا. لا تختر إلا ما تدل عليه الجملة، وإن لم يناسب شيء فاكتب 0.\n`
    + BELIEFS.map((b, i) => `${i + 1}. ${b.s} (مثل: ${b.eg})`).join('\n') + '\n'
    + 'أجب بسطرين فقط دون أي كلام آخر:\nالجملة: ...\nالأرقام: ...\n'
    + 'مثال: «مش قادر اركز في المذاكرة»\nالجملة: لا أستطيع التركيز في المذاكرة\nالأرقام: 0';
  const r = await env.AI.run(RERANK_MODEL, {
    messages: [{ role: 'system', content: sys }, { role: 'user', content: `الجملة: «${q}»` }],
    max_completion_tokens: 160, temperature: 0, seed: RERANK_SEED,
    chat_template_kwargs: { enable_thinking: false },
  });
  const lines = modelText(r).txt.split('\n').map(x => x.replace(/\*/g, '').trim()).filter(Boolean);
  const numLine = lines.find(x => /^الأرقام|^الارقام|^[\d\s،,]+$/.test(x)) || '';
  const line = lines.find(x => x !== numLine) || '';
  const beliefs = [];
  (numLine.match(/\d+/g) || []).forEach(x => { const b = BELIEFS[Number(x) - 1]; if (b && !beliefs.includes(b.s) && beliefs.length < BELIEF_MAX) beliefs.push(b.s); });
  return { q2: line.replace(/^الجملة\s*[:：]\s*/, '').replace(/^[«"'\s]+|[»"'\s.]+$/g, '').slice(0, 200), beliefs };
}

// النموذج يرجع أرقام المرشحين الأنسب للسؤال بالترتيب؛ يُكمَّل الباقي بترتيب المتجهات
// يعيد { order, why }: order ترتيب المرشحين أو null، وwhy سبب قصير يظهر في صفحة الاختبار
// في التجربة (trial): يقرأ السؤال وجملته الفصحى، ويعيد المناسب فقط فقد تقل النتائج عن 5
async function rerank(env, q, cands, trial) {
  if (cands.length <= 1) return { order: null, why: 'few' };
  const list = cands.map((c, i) => `[${i + 1}] ${c.p ? 'الموضوع: ' + c.p + '\n' : ''}من كلامه: ${headWords((c.q || []).join(' … '), RERANK_WORDS)}`).join('\n\n');
  const sys = 'أنت تساعد في البحث داخل لقاءات مدرب يساعد الشباب على التعافي من إدمان الإباحية. سيكتب الزائر جملة بالعامية عمّا يشغله، وأمامك مقاطع مرقمة من كلام المدرب. '
    + 'رتّب المقاطع من الأنسب إلى الأقل. ضع أولًا المقطع الذي يذكر فيه المدرب فكرة الزائر نفسها أو ما يشبهها في المعنى ثم يرد عليها، ثم المقاطع التي تناقش الموضوع نفسه مباشرة. '
    + 'تجاهل ما هو ختام أو شكر أو ترحيب أو استراحة أو كلام تقني أو قراءة لرسائل الحضور دون رد عليها، وما يذكر الكلمات نفسها دون معناها. '
    + (trial ? 'لا تذكر مقطعًا لا علاقة له بفكرة الزائر، ولو قلّ عدد الأرقام. قدّم المقطع الذي يرد فيه المدرب على القناعة التي وراء الجملة، ولا تختر مقطعين يكرران الفكرة نفسها إن وُجد غيرهما مناسبًا. وإن لم يناسب أي مقطع فأجب بالرقم 0. ' : '')
    + `أجب بأرقام فقط مفصولة بفواصل، ${TOP} أرقام على الأكثر، دون أي كلام آخر.`;
  const ask = `جملة الزائر: «${q}»` + (trial && trial.q2 ? `\nمعناها المحتمل بالفصحى: «${trial.q2}» (إن خالفت جملة الزائر فالعبرة بجملة الزائر)` : '')
    + (trial && trial.beliefs.length ? `\nالقناعة المحتملة وراءها: ${trial.beliefs.map(b => `«${b}»`).join(' و')}` : '');
  const r = await env.AI.run(RERANK_MODEL, {
    messages: [{ role: 'system', content: sys }, { role: 'user', content: `${ask}\n\nالمقاطع:\n${list}\n\nالأرقام:` }],
    max_completion_tokens: 200, temperature: 0, seed: RERANK_SEED,
    chat_template_kwargs: { enable_thinking: false },
  });
  const { txt, fin } = modelText(r);
  const seen = new Set(), order = [];
  (txt.match(/\d+/g) || []).forEach(x => { const i = Number(x) - 1; if (i >= 0 && i < cands.length && !seen.has(i)) { seen.add(i); order.push(i); } });
  if (trial && !order.length && /^\D*0\D*$/.test(txt)) return { order: [], why: 'none' };
  if (!order.length) return { order: null, why: 'no numbers' + (fin ? ' (' + fin + ')' : '') + ': ' + txt.slice(0, 80) };
  if (!trial) cands.forEach((_, i) => { if (!seen.has(i)) order.push(i); });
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

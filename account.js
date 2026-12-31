// =====================
// رمز الدخول
// الرمز هو كلمة المرور في Firebase Auth، والبريد مشتق منه سرًا، فلا يعرف أحد الرموز أو قائمة بها
// بيانات كل حساب في /users/{uid} لا يقرؤها ولا يكتبها غير صاحبها
// =====================
const ACCOUNT_KEY = 'afaf_account_v1';
const NAME_SHOWN_KEY = 'afaf_code_shown_day';   // الرمز مخفي افتراضيًا لأنه كلمة مرور
const NAME_MIN = 8;
const PUSH_EVERY_MS = 30000;
// أرقام الحسابات بالترتيب: /stats/seq آخر رقم أُعطي، وأول رقم جديد 16 (الحسابات الخمسة عشر الأولى رُقّمت يدويًا)
const NICK_FIRST = 16;
const TITLE_MAX = 15;

// توحيد الكتابة: إزالة المسافات، وتحويل الأرقام العربية، وعدم التفريق بين الحروف الكبيرة والصغيرة
function normalizeName(raw) {
  return String(raw || '')
    .normalize('NFKC')
    .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06F0))
    .replace(/\s+/g, '')
    .toLowerCase();
}

// يعيد مفتاح رسالة الخطأ، أو null إذا كان الاسم صالحًا
// أمثلة قوية تظهر في خانة الرمز الجديد، يتغير المثال كل مرة حتى لا ينسخ الجميع مثالًا واحدًا،
// ولا يُقبل أي منها رمزًا
const CODE_EXAMPLES = ['moon37garden', 'blue58castle', 'rain4window9', 'cedar61lantern', 'stone83river',
  'olive2harbor7', 'night46candle', 'amber9forest3', 'cloud72bridge', 'pearl5desert8', 'maple38ocean',
  'tiger6valley2', 'silver47pine', 'falcon3meadow', 'coral85tower', 'ivory7canyon4', 'lemon62sailor',
  'quiet9harbor5', 'crimson48dune', 'winter3orchard'];
const randomCodeExample = () => CODE_EXAMPLES[Math.floor(Math.random() * CODE_EXAMPLES.length)];
function validateName(name) {
  if (CODE_EXAMPLES.includes(name)) return 'nameIsExample';
  if (/[^a-z0-9]/.test(name)) return 'nameLatinOnly';
  if (name.length < NAME_MIN) return 'nameTooShort';
  if (!/\p{L}/u.test(name) || !/\p{N}/u.test(name)) return 'nameNeedsMix';
  if (name.length > 40) return 'nameTooLong';
  return null;
}

// قوة رمز الدخول: إرشادية فقط ولا تمنع الحفظ
// ضعيف: قصير، أو كلمة يليها رقم قصير، أو أرقام متتالية أو مكررة، أو سنة في آخره
function codeStrength(raw) {
  const s = normalizeName(raw);
  if (!s) return null;
  const weak = s.length < 10 || /^\p{L}+\d{1,4}$/u.test(s) || /^\d+\p{L}+$/u.test(s) || /(.)\1{3,}/.test(s)
    || /(0123|1234|2345|3456|4567|5678|6789|9876|8765|4321)/.test(s) || /(19|20)\d\d$/.test(s);
  if (weak) return 'weak';
  const mixed = /\p{L}.*\d.*\p{L}|\d.*\p{L}.*\d/u.test(s);
  return s.length >= 12 && mixed ? 'strong' : 'medium';
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// =====================
// الدخول الحقيقي عبر Firebase Auth
// رمز الدخول هو كلمة المرور، والبريد مشتق منه بطريقة سرية لا يعرفها غير صاحبه
// تطبيق Firebase منفصل للحسابات، حتى لا يتعارض مع دخول المشرفين بحساب Google
// =====================
const acctApp = firebase.initializeApp(firebaseConfig, 'acct');
const acctAuth = acctApp.auth();
const acctDb = acctApp.database();
// اتصال الحساب يُفتح عند الحاجة فقط ثم يُغلق بعد فترة سكون، حتى لا يستهلك كل مستخدم اتصالين دائمين
// (الخطة المجانية في Firebase تسمح بعدد محدود من الاتصالات المتزامنة)
acctDb.goOffline();
let acctIdleTimer = null;
function acctDbNow() {
  acctDb.goOnline();
  clearTimeout(acctIdleTimer);
  acctIdleTimer = setTimeout(() => acctDb.goOffline(), 20000);
  return acctDb;
}
const AUTH_EMAIL_DOMAIN = '@u.walyasta3fef.app';
const authEmail = async (name) => (await sha256Hex('afaf-auth|' + name)).slice(0, 40) + AUTH_EMAIL_DOMAIN;

// أخطاء «لا يوجد حساب بهذا الرمز» تختلف حسب إعدادات المشروع
function isNoUser(e) {
  const c = (e && e.code) || '', m = (e && e.message) || '';
  return c === 'auth/user-not-found' || c === 'auth/invalid-credential' || c === 'auth/invalid-login-credentials'
    || m.includes('INVALID_LOGIN_CREDENTIALS') || m.includes('EMAIL_NOT_FOUND');
}
const authError = (e) => ((e && e.code) === 'auth/too-many-requests' ? 'tooManyTries'
  : (e && e.code) === 'auth/network-request-failed' ? 'needOnline' : 'syncFailed');

// =====================
// أسماء التعليقات: /titles/{رقم} = الاسم المختار بدل «أخ»
// تُعرض كل التعليقات بالاسم الحالي لصاحب الرقم، فتغييره يغيّر القديم والجديد معًا
// لا يكتب اسم رقمٍ إلا صاحبه (القواعد تتحقق من /owners)
// =====================
// الأرقام المتتالية (1، 2، 3...) قد يعيدها Firebase مصفوفةً لا كائنًا، فتُحوَّل إلى كائن بمفاتيحها
const asObject = (v) => {
  if (!v) return {};
  if (!Array.isArray(v)) return v;
  const o = {};
  v.forEach((x, i) => { if (x != null) o[i] = x; });
  return o;
};
const titles = (() => {
  let map = {};
  let version = 0;
  const listeners = new Set();
  try { map = JSON.parse(localStorage.getItem('titlesCache') || '{}') || {}; } catch (e) {}
  database.ref('/titles').on('value', snap => {
    map = asObject(snap.val());
    version++;
    try { localStorage.setItem('titlesCache', JSON.stringify(map)); } catch (e) {}
    listeners.forEach(fn => fn());
  }, () => {});
  return {
    get: (n) => (n != null && typeof map[n] === 'string' ? map[n] : null),
    get version() { return version; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
})();

const account = (() => {
  let acc = storage.getJSON(ACCOUNT_KEY);   // { name, uid, nick }
  let syncStatus = acc ? 'idle' : 'none';   // none | idle | syncing | synced | error
  let lastSync = 0;
  let fetched = false;      // وصلت بيانات الحساب مرة منذ فتح الموقع أو العودة إليه
  let pushedRev = -1;
  let pushedNotesRev = -1;
  let remoteNotes = null;   // آخر ملاحظات مشفّرة في الحساب، حتى لا يمسحها جهاز لم يكتب ملاحظات
  const listeners = new Set();
  const notify = () => listeners.forEach(fn => fn());
  const setStatus = (s) => { syncStatus = s; notify(); };

  // بيانات الحساب في /users/{uid}: لا يقرؤها ولا يكتبها إلا صاحبها
  const userRef = (uid) => acctDbNow().ref('/users/' + uid);
  // k: رقم الاسم المعروض في التعليقات (أخ 12)، ثابت للحساب على كل الأجهزة.
  // لا يُرسل مع كل حفظ، بل يُكتب وحده عند حجزه أو تغيّره (writeNick)، فلا يكتب جهاز رقمًا قديمًا فوق الجديد
  const payload = () => ({ d: progress.exportState(), u: firebase.database.ServerValue.TIMESTAMP });
  const writeNick = (n) => userRef(acc.uid).child('k').set(n).catch(e => errLog.add('nick write: ' + (e && (e.code || e.message))));

  // الاتصال بالحساب: دخول أو إنشاء
  async function connect(name, mode) {
    const email = await authEmail(name);
    const cur = acctAuth.currentUser;
    if (cur && cur.email === email) return { uid: cur.uid };
    if (cur) await acctAuth.signOut();
    if (mode === 'create') {
      const c = await acctAuth.createUserWithEmailAndPassword(email, name);
      return { uid: c.user.uid };
    }
    try {
      const c = await acctAuth.signInWithEmailAndPassword(email, name);
      return { uid: c.user.uid };
    } catch (e) {
      if (isNoUser(e)) return { notFound: true };
      throw e;
    }
  }

  // اللقب الذي يسبق الرقم في التعليقات (افتراضيًا «أخ»): حروف ومسافات فقط، دون أرقام حتى لا يلتبس بالرقم الحقيقي
  function checkTitle(raw) {
    const v = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!v) return { error: 'titleEmpty' };
    if (v.length > TITLE_MAX) return { error: 'titleTooLong' };
    if (!/^[\u0621-\u064Aa-zA-Z ]+$/.test(v)) return { error: 'titleChars' };
    return { ok: true, value: v };
  }
  // حفظ الاسم في جدول الأسماء، ولا يُعد ناجحًا إلا بعد تأكيد Firebase
  async function setTitle(raw) {
    if (!acc || !acc.nick) return { error: 'commentNeedName' };
    const r = checkTitle(raw);
    if (r.error) return r;
    if (!navigator.onLine) return { error: 'needOnline' };
    try {
      if (!(await ready())) return { error: 'saveFailed' };
      const ref = acctDbNow().ref('/titles/' + acc.nick);
      await withTimeout(r.value === t('nickPrefix') ? ref.remove() : ref.set(r.value));
      notify();
      return { ok: true };
    } catch (e) {
      errLog.add('title save: ' + (e && (e.code || e.message)));
      return { error: 'saveFailed' };
    }
  }

  // ملكية الأرقام في /owners/{رقم} = uid، لا يقرؤها غير صاحبها، والقواعد تتحقق منها عند كل تعليق
  const ownerRef = (n) => acctDbNow().ref('/owners/' + n);
  async function ownsNick(n) {
    try { return (await withTimeout(ownerRef(n).once('value'))).val() === acc.uid; } catch (e) { return false; }
  }
  async function takeNick(n) {
    try { await withTimeout(ownerRef(n).set(acc.uid)); return true; }
    catch (e) { errLog.add('nick set ' + n + ': ' + (e && (e.code || e.message))); return ownsNick(n); }
  }
  // حجز الرقم التالي بالترتيب في عملية واحدة: زيادة العدّاد، وتسجيل الرقم باسم الحساب، وحفظه في بيانات الحساب.
  // القواعد لا تقبل الحجز إلا للرقم التالي مباشرة، ولحساب حقيقي ليس له رقم بعد، فلا يحجز أحد أرقامًا مقدمًا.
  // إن سبقنا حساب آخر إلى الرقم نفسه تُرفض العملية كلها ونعيد بالرقم الذي بعده؛
  // وإن كان الرقم محجوزًا من قبل (أرقام قديمة) يُتخطى العدّاد وحده ثم نعيد
  async function claimNick() {
    const db = acctDbNow();
    const uid = acc && acc.uid;
    if (!uid) return null;
    for (let i = 0; i < 25; i++) {
      let cur;
      try { cur = (await withTimeout(db.ref('/stats/seq').once('value'))).val(); }
      catch (e) { errLog.add('nick seq: ' + (e && (e.code || e.message))); return null; }
      const n = Number.isInteger(cur) ? cur + 1 : NICK_FIRST;
      try {
        await withTimeout(db.ref().update({
          'stats/seq': n,
          ['owners/' + n]: uid,
          ['users/' + uid + '/k']: n,
        }));
        return n;
      } catch (e) {
        errLog.add('nick claim ' + n + ': ' + (e && (e.code || e.message)));
        try { await withTimeout(db.ref('/stats/seq').set(n)); } catch (e2) {}
      }
    }
    return null;
  }

  // التأكد من وجود رقم للحساب: رقمه المحفوظ أو رقمه القديم، وإلا حجز رقم جديد
  // التأكد من رقم الحساب: رقمه المحفوظ، وإلا حجز رقم جديد
  // رقم الحساب يُحجز مرة واحدة فقط عند إنشائه، ثم لا يتغير أبدًا
  // nv: تأكدنا مرة أن الرقم مسجّل باسم هذا الحساب في /owners. إن فشل التأكد يبقى الرقم كما هو ويُسجَّل السبب
  // الرقم الخفي الذي تابع هذا الجهاز قبل الحساب (إن وُجد)، يُحفظ مع الحساب مرة
  function linkAnon(remote) {
    const an = typeof anonTrack !== 'undefined' ? anonTrack.uid() : null;
    if (!an || (remote && remote.an === an)) return;
    userRef(acc.uid).child('an').set(an).catch(() => {});
  }

  async function renumOf(n) {
    if (!Number.isInteger(n)) return null;
    try {
      const v = (await withTimeout(acctDbNow().ref('/renum/' + n).once('value'))).val();
      return Number.isInteger(v) ? v : null;
    } catch (e) { return null; }
  }

  async function ensureNick(remote) {
    linkAnon(remote);
    if (!acc || !acc.uid) return;
    // الرقم في قاعدة البيانات يُقدَّم على المحفوظ في الجهاز إن كان مسجّلًا باسم هذا الحساب
    // (أُعيد ترقيم الحسابات مرة)، حتى لا يكتب الجهاز رقمه القديم فوق الجديد
    const remoteK = remote && Number.isInteger(remote.k) ? remote.k : null;
    let known = acc.nick || remoteK;
    if (remoteK && remoteK !== acc.nick && await ownsNick(remoteK)) { known = remoteK; acc.nv = true; }
    // أُعيد ترقيم الحسابات القديمة مرة: /renum/{الرقم القديم} = الرقم الجديد. يُؤخذ الجديد حتى لو كتب جهاز
    // بنسخة قديمة من الموقع رقمه القديم فوقه، والقواعد تمنع حجز الأرقام القديمة من جديد
    const renumbered = (await renumOf(acc.nick)) || (await renumOf(remoteK));
    if (renumbered && renumbered !== known && await ownsNick(renumbered)) { known = renumbered; acc.nv = true; }
    if (known) {
      if (acc.nick !== known) { acc.nick = known; storage.setJSON(ACCOUNT_KEY, acc); pushedRev = -1; notify(); }
      if (remoteK !== known && remote !== null) writeNick(known);
      if (!acc.nv) {
        if (await takeNick(known)) { acc.nv = true; storage.setJSON(ACCOUNT_KEY, acc); }
        else errLog.add('nick check failed: ' + known);
      }
      return;
    }
    // حساب بلا رقم بعد: حجز رقم جديد
    const n = await claimNick();
    if (!n || !acc) { errLog.add('nick claim failed'); return; }
    acc.nick = n;
    acc.nv = true;
    storage.setJSON(ACCOUNT_KEY, acc);
    pushedRev = -1;
    notify();
  }

  // التأكد أن اتصال الحساب جاهز (مسجّل الدخول) قبل أي حفظ، وإلا يُسجَّل الدخول أولًا
  async function ready() {
    if (!acc) return false;
    const cur = acctAuth.currentUser;
    if (cur && cur.uid === acc.uid) return true;
    try {
      const r = await withTimeout(connect(acc.name, 'login'));
      if (!r || !r.uid) return false;
      acc.uid = r.uid;
      storage.setJSON(ACCOUNT_KEY, acc);
      return true;
    } catch (e) { errLog.add('auth: ' + (e && (e.code || e.message))); return false; }
  }

  async function push() {
    if (!acc || !navigator.onLine) return;
    if (!(await ready())) { setStatus('error'); return; }
    const rev = progress.rev, nrev = notes.rev;
    if (rev === pushedRev && nrev === pushedNotesRev) return;
    try {
      setStatus('syncing');
      const p = payload();
      const e = (await notes.encrypt(acc.name)) || remoteNotes;
      if (e) { p.e = e; remoteNotes = e; }
      await withTimeout(userRef(acc.uid).update(p));
      pushedRev = rev;
      pushedNotesRev = nrev;
      lastSync = Date.now();
      setStatus('synced');
    } catch (e) { setStatus('error'); }
  }

  // جلب التقدّم المحفوظ ودمجه مع هذا الجهاز ثم رفع النتيجة
  async function sync() {
    if (!acc) return;
    if (!navigator.onLine) { setStatus('error'); return; }
    try {
      setStatus('syncing');
      const r = await connect(acc.name, 'login');
      if (r.notFound) { setStatus('error'); return; }
      acc.uid = r.uid;
      storage.setJSON(ACCOUNT_KEY, acc);
      const v = (await userRef(acc.uid).once('value')).val();
      if (v && v.d) progress.merge(v.d);
      fetched = true;
      if (v && v.e) { remoteNotes = v.e; await notes.decryptMerge(acc.name, v.e); }
      await ensureNick(v);
      pushedRev = -1; pushedNotesRev = -1;
      await push();
    } catch (e) { setStatus('error'); }
  }

  function remember(name, uid) {
    acc = { name, uid };
    storage.setJSON(ACCOUNT_KEY, acc);
  }

  // إنشاء اسم جديد بشرط ألا يكون مستخدمًا
  async function create(raw) {
    const name = normalizeName(raw);
    const err = validateName(name);
    if (err) return { error: err };
    if (!navigator.onLine) return { error: 'needOnline' };
    try {
      let r;
      try { r = await connect(name, 'create'); }
      catch (e) { return { error: e && e.code === 'auth/email-already-in-use' ? 'nameTaken' : authError(e) }; }
      remember(name, r.uid);
      pushedRev = -1; pushedNotesRev = -1;
      await push();
      lastSync = Date.now();
      await ensureNick(null);
      await push();
      database.ref('/stats/subscribers').set(firebase.database.ServerValue.increment(1)).catch(() => {});
      logEvent('account_created');
      return { ok: true };
    } catch (e) { return { error: 'syncFailed' }; }
  }

  // الدخول باسم موجود من جهاز آخر
  async function login(raw) {
    const name = normalizeName(raw);
    if (!name) return { error: 'nameTooShort' };
    if (!navigator.onLine) return { error: 'needOnline' };
    try {
      let r;
      try { r = await connect(name, 'login'); } catch (e) { return { error: authError(e) }; }
      if (r.notFound) return { error: 'nameNotFound' };
      remember(name, r.uid);
      const v = (await userRef(acc.uid).once('value')).val();
      if (v && v.d) progress.merge(v.d);
      if (v && v.e) { remoteNotes = v.e; await notes.decryptMerge(name, v.e); }
      await ensureNick(v);
      pushedRev = -1; pushedNotesRev = -1;
      await push();
      logEvent('account_login');
      return { ok: true };
    } catch (e) { return { error: 'syncFailed' }; }
  }

  // الخروج من هذا الجهاز: يُرفع التقدّم أولًا ثم يُمسح من المتصفح
  async function logout() {
    progress.save();
    pushedRev = -1;
    await push();
    acc = null;
    storage.set(ACCOUNT_KEY, '');
    storage.set(NAME_SHOWN_KEY, '');
    progress.reset();
    notes.reset();
    remoteNotes = null;
    try { await acctAuth.signOut(); } catch (e) {}
    setStatus('none');
  }

  // إخفاء الاسم يستمر طوال اليوم فقط، ثم يظهر من جديد حتى لا يُنسى
  const isHidden = () => storage.get(NAME_SHOWN_KEY) !== dayKey();
  function setHidden(h) { storage.set(NAME_SHOWN_KEY, h ? '' : dayKey()); notify(); }

  function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  // رفع تلقائي في الخلفية
  setInterval(push, PUSH_EVERY_MS);
  window.addEventListener('pagehide', () => { progress.save(); push(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { progress.save(); push(); }
    else { fetched = false; sync(); }
  });
  window.addEventListener('online', () => sync());
  if (acc) sync();

  return {
    get name() { return acc && acc.name; },
    get nick() { return acc && acc.nick; },
    get title() { return (acc && titles.get(acc.nick)) || t('nickPrefix'); },
    get uid() { return (acc && acc.uid) || null; },
    // قاعدة البيانات المتصلة بحساب المستخدم (للكتابة باسمه)
    get db() { return acctDbNow(); },
    get loggedIn() { return !!acc; },
    get status() { return syncStatus; },
    get lastSync() { return lastSync; },
    get fetched() { return fetched; },
    create, login, logout, sync, pushNow: push, isHidden, setHidden, subscribe, setTitle, ready,
  };
})();

// =====================
// شارات المستمعين: /badges/{رقم} = { l: المرتبة، at: وقت آخر ترقية }
// -1 بدأ، 0 أكمل الأساسيات، 1 إلى 5 أكمل الكورس كله بعدد المرات (يُعرض حتى 3، وهي القمة)
// يقرؤها الجميع ليظهر بجانب الأسماء في التعليقات. لا يكتبها إلا صاحب الرقم، خطوة واحدة في كل مرة،
// والقواعد تشترط مرور وقت لا يقل عن مدة الاستماع بين كل خطوة وما بعدها، فلا يمكن القفز إلى مرتبة عالية
// =====================
const BADGE_WAIT_MS = { '-1': 16200000, 0: 57600000 };   // بعد البدء 4.5 ساعة، وبعد الأساسيات 16 ساعة
const BADGE_WAIT_NEXT_MS = 72000000;                        // بين مرات الإكمال 20 ساعة
const badges = (() => {
  let map = {};
  const listeners = new Set();
  try { map = JSON.parse(localStorage.getItem('badgesCache') || '{}') || {}; } catch (e) {}
  database.ref('/badges').on('value', snap => {
    map = asObject(snap.val());
    try { localStorage.setItem('badgesCache', JSON.stringify(map)); } catch (e) {}
    listeners.forEach(fn => fn());
    publishSoon();
  }, () => {});

  const levelOf = (n) => {
    const b = n != null && map[n];
    return b && typeof b.l === 'number' && b.l >= 0 ? Math.min(progress.MAX_LEVEL, b.l) : null;
  };

  // رفع المرتبة المحلية إلى /badges خطوة بخطوة، فقط حين يكون الانتظار المطلوب قد مضى
  let busy = false;
  let timer = null;
  function publishSoon() { clearTimeout(timer); timer = setTimeout(publish, 4000); }
  async function publish() {
    const n = account.nick;
    if (busy || !n) return;
    const cur = map[n];
    const want = progress.level();
    if (cur && (typeof cur.l !== 'number' || cur.l >= want)) return;
    if (cur) {
      const wait = cur.l in BADGE_WAIT_MS ? BADGE_WAIT_MS[cur.l] : BADGE_WAIT_NEXT_MS;
      if (serverNow() - (cur.at || 0) < wait + 60000) return;
    }
    busy = true;
    try {
      if (!(await account.ready())) return;
      await withTimeout(account.db.ref('/badges/' + n).set({
        l: cur ? cur.l + 1 : -1, at: firebase.database.ServerValue.TIMESTAMP,
      }));
    } catch (e) { /* يُعاد لاحقًا */ }
    finally { busy = false; }
  }
  progress.subscribe(publishSoon);
  account.subscribe(publishSoon);
  setInterval(publish, 10 * 60 * 1000);

  return {
    levelOf,
    all: () => map,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
})();

// =====================
// متابعة من يستمع بلا حساب: بعد 5 دقائق استماع يُنشأ له رقم خفي (Firebase Anonymous Auth)
// دون أن يرى شيئًا، ويُرفع ملخص تقدّمه إلى /anon/{الرقم} كل 10 دقائق. لا يقرؤه غير المالك.
// يبدو له أنه بلا حساب ولا يستطيع التعليق. تطبيق منفصل حتى لا يتعارض مع الحسابات ودخول المشرفين،
// واتصاله يُفتح لحظة الرفع فقط ثم يُغلق
// =====================
const anonTrack = (() => {
  const MIN_SEC = 300;
  const EVERY_MS = 10 * 60 * 1000;
  let app, auth, db;
  try { app = firebase.initializeApp(firebaseConfig, 'anon'); auth = app.auth(); db = app.database(); db.goOffline(); }
  catch (e) { return { uid: () => null }; }
  let lastRev = -1;
  let busy = false;
  async function send() {
    if (busy || account.loggedIn || !navigator.onLine || progress.rev === lastRev) return;
    if (progress.stats('0000', '9999').total < MIN_SEC) return;
    busy = true;
    try {
      if (!auth.currentUser) await withTimeout(auth.signInAnonymously());
      const rev = progress.rev;
      db.goOnline();
      await withTimeout(db.ref('/anon/' + auth.currentUser.uid).set({
        d: progress.exportSummary(), u: firebase.database.ServerValue.TIMESTAMP,
      }));
      lastRev = rev;
    } catch (e) { errLog.add('anon: ' + (e && (e.code || e.message))); }
    finally { try { db.goOffline(); } catch (e) {} busy = false; }
  }
  setTimeout(send, 30000);
  setInterval(send, EVERY_MS);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') send(); });
  return { uid: () => (auth.currentUser ? auth.currentUser.uid : null) };
})();

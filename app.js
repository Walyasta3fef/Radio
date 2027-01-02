const { useState, useEffect, useRef, useCallback, useMemo, useContext } = React;
const html = htm.bind(React.createElement);

const MODES = ['normal', 'fast'];
const MODE_LABEL = { normal: 'normalRadio', fast: 'fastRadio', lecture: 'course' };
const MODE_SHORT = { normal: 'speedNormal', fast: 'speedFast' };
const MODE_INFO = { normal: 'normalInfo', fast: 'fastInfo' };
const SKIP_SECONDS = 15;
const BEHIND_SECONDS = 20;
const RADIO_MODE_KEY = 'radio_mode';

const STATIONS = Object.fromEntries(MODES.map(mode => [mode, createStation(mode,
  LECTURES.map(l => ({ id: l.id, title: l.title, duration: l[mode], from: l.from || (l.radioFrom ? Date.parse(l.radioFrom + 'T00:00:00Z') : 0) })))]));

const fmtTime = (s) => {
  if (isNaN(s)) return '0:00';
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};
// الرقم يظهر كاملًا حتى 9999، ثم بالآلاف بلا «.0» زائدة: 12.5 ألف
const shortNum = (x) => String(Math.floor(x * 10) / 10).replace(/\.0$/, '');
const fmtCount = (n) => n >= 1000000 ? shortNum(n / 1000000) + ' ' + t('million')
  : n >= 10000 ? shortNum(n / 1000) + ' ' + t('thousand') : String(Math.floor(n));
// النسبة الكلية بكسر عشري عندما تكون صغيرة حتى يظهر أي تقدّم
const fmtPct = (n) => (n > 0 && n < 10 ? (Math.floor(n * 10) / 10) : Math.floor(n)) + '%';
const fmtHours = (sec) => {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return h ? t('hoursMinutes', { h, m }) : t('minutesOnly', { m });
};

// النسبة داخل نص عربي: تُعزل حتى تظهر "35%" لا "%35"
function Pct({ value }) {
  return html`<bdi dir="ltr" className="pct-num">${typeof value === 'number' ? fmtPct(value) : value}</bdi>`;
}

// =====================
// الحركة
// =====================
const REDUCED_MOTION = (() => { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; } })();
// رجّة خفيفة جدًا عند الأفعال المهمة فقط (أندرويد؛ متصفحات iPhone لا تدعمها)
function haptic(ms = 8) {
  if (REDUCED_MOTION) return;
  try { if (navigator.vibrate) navigator.vibrate(ms); } catch (e) {}
}
// مُدد الحركات في JavaScript (مثيلات --mo-* في style.css)
const MOTION = { count: 700, collapse: 260, list: 320, step: 35, maxList: 14, watch: 900, ease: 'cubic-bezier(.2, .8, .2, 1)' };

// الرقم يعدّ من الصفر حتى قيمته عند أول ظهور له، ثم يتبع القيمة مباشرة
function useCountUp(value) {
  const [shown, setShown] = useState(REDUCED_MOTION ? value : 0);
  const done = useRef(REDUCED_MOTION);
  useEffect(() => {
    if (done.current || !(value > 0)) { setShown(value); return; }
    let raf = 0;
    const start = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - start) / MOTION.count);
      setShown(value * (1 - Math.pow(1 - k, 3)));
      if (k < 1) raf = requestAnimationFrame(step); else done.current = true;
    };
    raf = requestAnimationFrame(step);
    return () => { cancelAnimationFrame(raf); done.current = true; };
  }, [value]);
  return shown;
}
// النسبة الكبيرة تعدّ من الصفر حتى قيمتها عند فتح الصفحة، ثم تتبع القيمة مباشرة
function CountPct({ value }) {
  return html`<${Pct} value=${useCountUp(value)} />`;
}

// أيقونة التشغيل والإيقاف: قطعتان تتحوّلان من مثلث إلى خطّين والعكس
function PlayIcon({ on, size = 18 }) {
  return html`<span className=${'pp' + (on ? ' on' : '')} style=${{ width: size, height: size }} aria-hidden="true"><i></i><i></i></span>`;
}

// ظهور عناصر القائمة واحدًا بعد الآخر عند فتح الصفحة (الظاهرة على الشاشة فقط)،
// ومعها ما يصل بعد الفتح بقليل (مثل التعليقات). الحركة لا تبقى على العنصر بعد انتهائها
const STAGGER_SEL = '.lesson, .c-item, .path-step, .post, .note-row, .reply';
function staggerIn(root, watchMs = MOTION.watch) {
  if (REDUCED_MOTION || !root || !root.animate) return () => {};
  const seen = new WeakSet();
  let n = 0;
  const run = (els) => {
    const vh = window.innerHeight;
    for (const el of els) {
      if (n >= MOTION.maxList) return;
      if (seen.has(el)) continue;
      seen.add(el);
      const r = el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > vh || !r.height) continue;
      el.animate([{ opacity: 0, translate: '0 10px' }, { opacity: 1, translate: '0 0' }],
        { duration: MOTION.list, delay: n * MOTION.step, easing: MOTION.ease, fill: 'backwards' });
      n++;
    }
  };
  run(root.querySelectorAll(STAGGER_SEL));
  if (!window.MutationObserver) return () => {};
  const mo = new MutationObserver((list) => {
    const found = [];
    list.forEach(m => m.addedNodes.forEach(node => {
      if (node.nodeType !== 1) return;
      if (node.matches(STAGGER_SEL)) found.push(node);
      node.querySelectorAll(STAGGER_SEL).forEach(el => found.push(el));
    }));
    if (found.length) run(found);
  });
  mo.observe(root, { childList: true, subtree: true });
  const timer = setTimeout(() => mo.disconnect(), watchMs);
  return () => { clearTimeout(timer); mo.disconnect(); };
}

// قسم قابل للطي: يُفتح ويُطوى بتغيّر ارتفاعه، ويبقى محتواه ظاهرًا أثناء الطي حتى تنتهي الحركة.
// لا يضيف أي عنصر حول المحتوى، فلا يتغيّر تنسيقه
class Collapse extends React.Component {
  constructor(props) {
    super(props);
    this.state = { shown: !!props.open };
    this.last = props.open ? props.children : null;
    this.anim = null;
    this.stopList = null;
  }
  static getDerivedStateFromProps(props, state) { return props.open && !state.shown ? { shown: true } : null; }
  componentDidUpdate(prev) {
    if (this.props.open && !prev.open) this.run(true);
    else if (!this.props.open && prev.open) this.run(false);
  }
  componentWillUnmount() { if (this.anim) this.anim.cancel(); if (this.stopList) this.stopList(); }
  run(opening) {
    if (this.anim) { this.anim.cancel(); this.anim = null; }
    let el = null;
    try { el = ReactDOM.findDOMNode(this); } catch (e) {}
    if (REDUCED_MOTION || !el || el.nodeType !== 1 || !el.animate) {
      if (!opening) this.setState({ shown: false });
      return;
    }
    const cs = getComputedStyle(el);
    const full = { height: cs.height, paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom,
      marginTop: cs.marginTop, marginBottom: cs.marginBottom, opacity: 1 };
    const zero = { height: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px', opacity: 0 };
    el.style.overflow = 'hidden';
    const a = el.animate(opening ? [zero, full] : [full, zero], { duration: MOTION.collapse, easing: MOTION.ease });
    this.anim = a;
    const clear = () => { el.style.overflow = ''; if (this.anim === a) this.anim = null; };
    a.onfinish = () => { clear(); if (!opening && !this.props.open) this.setState({ shown: false }); };
    a.oncancel = clear;
    if (opening) {
      if (this.stopList) this.stopList();
      this.stopList = staggerIn(el, 600);
    }
  }
  render() {
    if (this.props.open) this.last = this.props.children;
    if (!this.state.shown) return null;
    return this.props.open ? this.props.children : this.last;
  }
}

// النوافذ القابلة للإغلاق (data-swipe) تُسحب لأسفل على الجوال: تتبع الإصبع، وتُغلق إن سُحبت بما يكفي، وإلا عادت مكانها
(function sheetSwipe() {
  let st = null;
  const reset = (sheet, back) => {
    sheet.style.transition = ''; sheet.style.translate = ''; sheet.style.animation = '';
    back.style.transition = ''; back.style.opacity = '';
  };
  const onMove = (e) => {
    if (!st || e.touches.length !== 1) return;
    const dy = e.touches[0].clientY - st.y0, dx = e.touches[0].clientX - st.x0;
    if (!st.drag) {
      if (Math.abs(dy) < 8 && Math.abs(dx) < 8) return;
      if (dy <= 0 || Math.abs(dx) > Math.abs(dy) || st.sheet.scrollTop > 0) { finish(false); return; }
      st.drag = true;
      st.sheet.style.animation = 'none';
      st.sheet.style.transition = 'none';
    }
    e.preventDefault();
    const now = performance.now();
    st.v = (dy - st.dy) / Math.max(1, now - st.t);
    st.t = now;
    st.dy = Math.max(0, dy);
    st.sheet.style.translate = '0 ' + st.dy + 'px';
  };
  const finish = (released) => {
    if (!st) return;
    const { sheet, back, drag, dy, v } = st;
    back.removeEventListener('touchmove', onMove);
    st = null;
    if (!released || !drag) return;
    const close = dy > Math.min(120, sheet.offsetHeight * .3) || (dy > 30 && v > .45);
    if (close) {
      const ms = REDUCED_MOTION ? 0 : 200;
      sheet.style.transition = 'translate ' + ms + 'ms ' + MOTION.ease;
      sheet.style.translate = '0 calc(100% + 40px)';
      back.style.transition = 'opacity ' + ms + 'ms';
      back.style.opacity = '0';
      setTimeout(() => {
        back.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        setTimeout(() => { if (back.isConnected) reset(sheet, back); }, 60);
      }, ms);
    } else {
      sheet.style.transition = 'translate ' + (REDUCED_MOTION ? 0 : 240) + 'ms cubic-bezier(.2, .9, .3, 1.12)';
      sheet.style.translate = '0 0';
      setTimeout(() => { if (sheet.isConnected) reset(sheet, back); }, 260);
    }
  };
  document.addEventListener('touchstart', (e) => {
    if (st || e.touches.length !== 1 || !e.target.closest) return;
    const sheet = e.target.closest('.modal-back[data-swipe] > .modal');
    if (!sheet || window.innerWidth > 600) return;
    if (e.target.closest('input, textarea, select, iframe, [contenteditable="true"]')) return;
    const back = sheet.parentElement;
    st = { sheet, back, y0: e.touches[0].clientY, x0: e.touches[0].clientX, dy: 0, v: 0, t: performance.now(), drag: false };
    back.addEventListener('touchmove', onMove, { passive: false });
  }, { passive: true });
  document.addEventListener('touchend', () => finish(true), { passive: true });
  document.addEventListener('touchcancel', () => finish(false), { passive: true });
})();

// الضغط على المشغّل العائم: يتوسّع إلى المشغّل الكامل في صفحته.
// في المتصفحات التي تدعم انتقال العرض يتحوّل الشريط نفسه إلى المشغّل، وفي غيرها يكبر المشغّل عند ظهوره
function openFromMini(hash, mini) {
  if (REDUCED_MOTION || !mini) { go(hash); return; }
  const root = document.documentElement;
  if (!document.startViewTransition) {
    root.classList.add('from-mini');
    go(hash);
    setTimeout(() => root.classList.remove('from-mini'), 700);
    return;
  }
  let target = null;
  mini.style.viewTransitionName = 'player';
  try {
    const vt = document.startViewTransition(() => new Promise(resolve => {
      go(hash);
      const start = Date.now();
      const look = () => {
        const p = !document.querySelector('.mini') && document.querySelector('.page .panel-wrap > .panel');
        if (p) { target = p; p.style.viewTransitionName = 'player'; resolve(); }
        else if (Date.now() - start > 700) resolve();
        else setTimeout(look, 16);
      };
      look();
    }));
    const clean = () => { mini.style.viewTransitionName = ''; if (target) target.style.viewTransitionName = ''; };
    vt.finished.then(clean, clean);
    if (vt.ready) vt.ready.catch(() => {});
  } catch (e) {
    mini.style.viewTransitionName = '';
    go(hash);
  }
}

// =====================
// التنقل بين الصفحات دون إعادة تحميل، فلا يتوقف الصوت
// =====================
// رابط مشاركة ينتظر صفحة اللقاء لتطبيقه
const SHARE_OPEN = { id: null, sec: 0 };
// صفحة يُفتح عليها بدل عنوان لم يعد له صفحة: يُستبدل العنوان في السجل دون خطوة جديدة
function routeTo(hash, route) {
  history.replaceState(history.state, '', hash);
  if (typeof NAV !== 'undefined') NAV.hashes[NAV.cur] = location.hash;
  return route;
}
function parseRoute() {
  const h = location.hash;
  let m = /^#\/radio\/(normal|fast)$/.exec(h);
  // مع إيقاف الراديو تفتح روابطه القديمة صفحة الكورس
  if (m) return RADIO_ENABLED ? { page: 'radio', mode: m[1] } : routeTo('#/course', { page: 'course' });
  if (h === '#/course' || h === '#/course/fast') return { page: 'course' };
  if (h === '#/account') return { page: 'account' };
  if (h === '#/report') return { page: 'report' };
  if (h === '#/general' || h === '#/community') return { page: 'general' };
  if (h.startsWith('#/community?c=')) return { page: 'general', focus: h.slice('#/community?c='.length) };
  if (h === '#/staff') return { page: 'staff' };
  if (h === '#/path') return { page: 'path' };
  if (h === '#/feedback') return { page: 'feedback' };
  if (h === '#/search') { resultsLink.restore(); return { page: 'search' }; }
  // رابط نتائج بحث: يفتح صفحة البحث على المقاطع نفسها، ثم يُنظَّف العنوان فورًا، فلا يبقى البحث فيه
  if (h.startsWith('#/r/')) {
    const code = h.slice(4);
    return routeTo('#/search', resultsLink.open(code) ? { page: 'search', shared: code } : { page: 'search' });
  }
  if (h === '#/tz') return { page: 'tz' };
  // صفحة المشاهدة المنفصلة أُلغيت: روابطها القديمة تفتح القائمة على الكارت نفسه
  m = /^#\/tz\/v\/([\w-]+)$/.exec(h);
  if (m) return { page: 'tz', open: m[1] };
  m = /^#\/tz\/(n|a)\/([\w-]+)$/.exec(h);
  if (m) return { page: 'tzp', who: m[1], key: m[2] };
  m = /^#\/lecture\/(\w+)$/.exec(h);
  if (m && LECTURE_BY_ID[m[1]]) return { page: 'lecture', id: m[1], variant: 'normal' };
  // رابط مشاركة: يفتح اللقاء على الثانية المحددة، ثم يُنظَّف الرابط
  m = /^#\/lecture\/(\w+)\?t=(\d{1,6})$/.exec(h);
  if (m && LECTURE_BY_ID[m[1]]) {
    SHARE_OPEN.id = m[1]; SHARE_OPEN.sec = Number(m[2]);
    history.replaceState(history.state, '', '#/lecture/' + m[1]);
    if (typeof NAV !== 'undefined') NAV.hashes[NAV.cur] = location.hash;
    return { page: 'lecture', id: m[1], variant: 'normal' };
  }
  // النسخة السريعة من لقاءات الكورس أُلغيت: روابطها القديمة تفتح الصفحة العادية
  m = /^#\/fast\/(\w+)$/.exec(h);
  if (m && LECTURE_BY_ID[m[1]]) { history.replaceState(history.state, '', '#/lecture/' + m[1]); if (typeof NAV !== 'undefined') NAV.hashes[NAV.cur] = location.hash; return { page: 'lecture', id: m[1], variant: 'normal' }; }
  // الصفحة الرئيسية تعرض الراديو، فتُوقف معه: الموقع يفتح على صفحة الكورس
  if (!RADIO_ENABLED) return routeTo('#/course', { page: 'course' });
  return { page: 'home' };
}
// =====================
// موضع التمرير: الصفحة الجديدة تبدأ من أولها، والصفحة التي يُرجع إليها تعود إلى الموضع نفسه.
// كل خطوة في سجل المتصفح تحمل رقمها (nav)، فيُعرف الرجوع من الانتقال إلى صفحة جديدة
// =====================
const RESTORE_MS = 1000;   // صفحة الكورس تكمل تحميل محتواها، فتُعاد المحاولة خلال الثانية الأولى
const FLASH_MS = 1200;
const normHash = (h) => (!h || h === '#' ? '#/' : h);
// ep: رقم جلسة التنقل؛ الخطوات التي لم تُسجَّل في هذه الجلسة (قبل إعادة تحميل الصفحة مثلًا) لا يُعتمد على ترتيبها
const NAV = { ep: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), cur: 0, hashes: [], scroll: [],
  pushing: false, expect: null, lastLecture: null, prevPage: null };
try { history.scrollRestoration = 'manual'; } catch (e) {}
const stampEntry = () => {
  NAV.hashes[NAV.cur] = normHash(location.hash);
  try { history.replaceState(Object.assign({}, history.state, { nav: NAV.cur, ep: NAV.ep }), ''); } catch (e) {}
};
stampEntry();
window.addEventListener('scroll', () => { NAV.scroll[NAV.cur] = window.scrollY; }, { passive: true });

let restoreStop = null;
function restoreScroll(apply) {
  if (restoreStop) restoreStop();
  const start = Date.now();
  let timer = null;
  // لمس الشاشة أو التمرير من المستخدم يوقف المحاولات حتى لا تعارضه
  const stop = () => {
    clearInterval(timer);
    ['touchstart', 'wheel', 'keydown', 'mousedown'].forEach(ev => window.removeEventListener(ev, stop));
    if (restoreStop === stop) restoreStop = null;
  };
  ['touchstart', 'wheel', 'keydown', 'mousedown'].forEach(ev => window.addEventListener(ev, stop, { passive: true }));
  restoreStop = stop;
  const tick = () => { apply(); if (Date.now() - start >= RESTORE_MS) stop(); };
  setTimeout(tick, 0);
  timer = setInterval(tick, 100);
}

// يضع اللقاء في وسط الشاشة ويلوّنه تلوينًا خفيفًا مرة واحدة
function centerLesson(id) {
  let flashed = false;
  restoreScroll(() => {
    const el = document.getElementById('lesson-' + id);
    if (!el) return;
    el.scrollIntoView({ block: 'center' });
    if (!flashed) {
      flashed = true;
      el.classList.add('lesson-flash');
      setTimeout(() => el.classList.remove('lesson-flash'), FLASH_MS);
    }
  });
}

function onNavigate(route) {
  const st = history.state;
  const pushed = NAV.pushing;
  NAV.pushing = false;
  const back = !pushed && st && st.ep === NAV.ep && typeof st.nav === 'number';
  if (back) {
    NAV.cur = st.nav;
  } else if (pushed) {
    NAV.cur += 1;
    NAV.hashes.length = NAV.cur;
    NAV.scroll.length = NAV.cur;
    stampEntry();
  } else {
    // رجوع إلى خطوة من خارج هذه الجلسة: يُبدأ سجل جديد حتى لا يُرجع زر الموقع إلى خطوة خاطئة
    NAV.ep += '+';
    NAV.cur = 0; NAV.hashes = []; NAV.scroll = [];
    stampEntry();
  }
  NAV.hashes[NAV.cur] = normHash(location.hash);
  // احتياط: إن لم يصل زر «رجوع» إلى الصفحة المطلوبة فُتحت مباشرة
  if (NAV.expect) {
    const want = NAV.expect;
    NAV.expect = null;
    if (normHash(location.hash) !== want) { go(want); return; }
  }
  const fromLecture = NAV.prevPage === 'lecture';
  NAV.prevPage = route.page;
  // الصفحة الجديدة فقط تُظهر قوائمها بالتتابع؛ الرجوع يعيد الصفحة كما كانت
  NAV.enter = back || (route.page === 'course' && fromLecture && NAV.lastLecture) ? 'back' : 'push';
  if (route.page === 'lecture') NAV.lastLecture = route.id;
  // الرجوع إلى الكورس من لقاء: اللقاء نفسه في وسط الشاشة، حتى لو تنقّل المستمع بين اللقاءات
  if (route.page === 'course' && fromLecture && NAV.lastLecture) { centerLesson(NAV.lastLecture); return; }
  if (back) {
    const y = NAV.scroll[NAV.cur] || 0;
    restoreScroll(() => { if (Math.abs(window.scrollY - y) > 1) window.scrollTo(0, y); });
    return;
  }
  if (restoreStop) restoreStop();
  window.scrollTo(0, 0);
}

function useRoute() {
  const [route, setRoute] = useState(parseRoute);
  useEffect(() => {
    NAV.prevPage = route.page;
    if (route.page === 'lecture') NAV.lastLecture = route.id;
    const onHash = () => { const r = parseRoute(); setRoute(r); onNavigate(r); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return route;
}
const go = (hash) => {
  if (normHash(location.hash) === normHash(hash)) return;
  NAV.pushing = true;
  location.hash = hash;
};
// زر «رجوع» في الموقع: إن كانت الصفحة المطلوبة خطوة سابقة في السجل رجع إليها،
// فيعمل زر الرجوع في الجهاز بعدها كما هو متوقع؛ وإلا فتحها
// زر «رجوع» بلا وجهة محددة: يرجع إلى الصفحة السابقة في هذه الجلسة، وإلا فإلى الرئيسية
const goPrev = () => {
  if (NAV.cur > 0 && NAV.hashes[NAV.cur - 1]) { NAV.expect = NAV.hashes[NAV.cur - 1]; history.back(); return; }
  go('#/');
};
const goBack = (to) => {
  if (!to) return goPrev();
  const target = normHash(to);
  for (let i = NAV.cur - 1; i >= 0; i--) {
    if (NAV.hashes[i] === target) { NAV.expect = target; history.go(i - NAV.cur); return; }
  }
  go(to);
};

function useClock() {
  const [now, setNow] = useState(serverNow());
  useEffect(() => {
    const id = setInterval(() => setNow(serverNow()), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

function useProgressVersion() {
  const [v, setV] = useState(0);
  useEffect(() => progress.subscribe(() => setV(x => x + 1)), []);
  return v;
}

function useAccountVersion() {
  const [v, setV] = useState(0);
  useEffect(() => account.subscribe(() => setV(x => x + 1)), []);
  return v;
}

function useOfflineVersion() {
  const [v, setV] = useState(0);
  useEffect(() => offline.subscribe(() => setV(x => x + 1)), []);
  return v;
}

function useOnline() {
  const [on, setOn] = useState(navigator.onLine);
  useEffect(() => {
    const up = () => setOn(navigator.onLine);
    window.addEventListener('online', up);
    window.addEventListener('offline', up);
    return () => { window.removeEventListener('online', up); window.removeEventListener('offline', up); };
  }, []);
  return on;
}

// =====================
// الكورس عالسريع: النسخة السريعة من كل لقاء، وتُفتح بعد إكمال اللقاء على السرعة العادية
// =====================
// حذف السكتات: في اللقاءات التي رُفع لها ملف سكتات، ويُفتح في اللقاءات الأساسية بعد إكمالها بالسرعة العادية
const silenceLocked = (id) => SILENCE_AFTER_DONE.includes(id) && !progress.isDone(id);
// اختيار «حذف السكتات» يبقى على هذا الجهاز 24 ساعة من وقت تشغيله، ويُطبَّق في كل لقاء يُتاح فيه،
// وإيقافه يلغيه فورًا. يُحفظ وقت الانتهاء فقط
// لقاء فُتح من البحث أو من رابط مشاركة: يُشغَّل مرة واحدة مع «حذف السكتات» دون تغيير الاختيار المحفوظ
const SIL_ONCE = { id: null };
const SIL_PREF_KEY = 'skipSilUntil';
const SIL_PREF_MS = 24 * 3600000;
const silPref = {
  on: () => (Number(storage.get(SIL_PREF_KEY)) || 0) > Date.now(),
  set: (v) => storage.set(SIL_PREF_KEY, v ? String(Date.now() + SIL_PREF_MS) : '0'),
};
// بعد القفز فوق سكتة قد يرسل المتصفح إشارة انتظار قصيرة لا يُراد إظهارها،
// فإن طال الانتظار عن ثانية ظهرت «جاري التحميل»
const JUMP_QUIET_MS = 1500;
const JUMP_WAIT_SHOW_MS = 1000;
// الاتصال الضعيف أثناء الاستماع إلى لقاء من الإنترنت: وقفتان أطول من ثانيتين خلال دقيقة، أو وقفة أطول من 6 ثوانٍ
const SLOW_STALL_MS = 2000;
const SLOW_LONG_MS = 6000;
const SLOW_WINDOW_MS = 60000;
const SLOW_GRACE_MS = 10000;   // التحميل بعد ضغط التشغيل أو التقديم اليدوي طبيعي، فلا يُحتسب

const lectureHash = (id, variant) => (variant === 'fast' ? '#/fast/' : '#/lecture/') + id;
// اللقاء الذي له ملف سكتات لا نسخة «عالسريع» له، فلا يدخل في تنقّل الكورس عالسريع
const hasFast = (x) => progress.isDone(x) && !silences.available(x);
const fastNext = (id) => COURSE_ORDER.slice(courseIndex(id) + 1).find(hasFast) || null;
const fastPrev = (id) => COURSE_ORDER.slice(0, Math.max(0, courseIndex(id))).reverse().find(hasFast) || null;
const lectureNext = (id, variant) => (variant === 'fast' ? fastNext(id) : courseNext(id));
const lecturePrev = (id, variant) => (variant === 'fast' ? fastPrev(id) : coursePrev(id));

// =====================
// المشغّل: مشغّل واحد للموقع كله يبقى يعمل أثناء التنقل
// mode: normal أو fast (بث مباشر) أو lecture (لقاء من الكورس)
// variant: نسخة لقاء الكورس المشغّلة: normal (تُحتسب في التقدّم) أو fast (للمراجعة)
// shifted: أوقف المستمع البث فصار متأخرًا عنه، فيكمل من حيث توقف
// حتى ينتهي اللقاء ثم يعود إلى البث المباشر
// =====================
function usePlayer(volume) {
  const audioRef = useRef(null);
  const modeRef = useRef(null);
  const lectureRef = useRef(null);
  const variantRef = useRef('normal');
  // «حذف السكتات»: القفز فوق مواضع الصمت في الملف الأصلي للّقاء. الاختيار يبقى 24 ساعة (silPref)،
  // ويُطبَّق عند فتح أي لقاء بالسرعة العادية ما دام «حذف السكتات» مفتوحًا فيه
  const [skipSil, setSkipSilState] = useState(false);
  const skipSilRef = useRef(false);
  const lastJumpRef = useRef(0);
  // اكتشاف الاتصال الضعيف: اللقاء الذي ظهر فيه، واللقاءات التي ظهر فيها من قبل في هذه الجلسة
  const [slowNet, setSlowNet] = useState(null);
  const slowShownRef = useRef(new Set());
  const stallRef = useRef({ at: 0, list: [], user: 0, timer: null });
  const applySkipSil = useCallback((v) => { skipSilRef.current = !!v; setSkipSilState(!!v); }, []);
  // اختيار المستخدم: يُطبَّق الآن ويُحفظ على الجهاز
  const setSkipSil = useCallback((v) => { silPref.set(!!v); applySkipSil(v); }, [applySkipSil]);
  const wantPlayRef = useRef(false);     // هل يريد المستخدم الاستماع الآن
  const loadedKeyRef = useRef(null);     // المحمّل حاليًا، مثل normal:L05 أو lecture:c01 أو flecture:c01 (النسخة السريعة)
  const statusRef = useRef('idle');
  const endedRef = useRef(false);
  const pendingSeekRef = useRef(false);
  const resumeRef = useRef(null);
  const shiftedRef = useRef(false);
  const lastProgressRef = useRef(0);
  const lastAttemptRef = useRef(0);
  const lastSampleRef = useRef(null);    // آخر موضع مسجّل لحساب الجزء المسموع فعلًا
  const lastGoodRef = useRef(null);      // آخر موضع كان الصوت يعمل فيه فعلًا { key, t }، للرجوع إليه بعد الانقطاع
  const stallsRef = useRef(0);           // عدد محاولات إعادة التحميل المتتالية بسبب التعليق

  const [mode, setMode] = useState(null);
  const [lectureId, setLectureId] = useState(null);
  const [variant, setVariant] = useState('normal');
  const [isPlaying, setIsPlaying] = useState(false);
  const [status, setStatus] = useState('idle');
  const [live, setLive] = useState(null);
  const [shifted, setShiftedState] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);

  const updateStatus = useCallback((s) => { statusRef.current = s; setStatus(s); }, []);
  const setShifted = (v) => { shiftedRef.current = v; setShiftedState(v); };
  const isRadio = () => modeRef.current === 'normal' || modeRef.current === 'fast';
  const radioState = () => isRadio() ? STATIONS[modeRef.current].getState() : null;
  const radioKey = (s) => modeRef.current + ':' + s.track.id;
  const lecKey = (id, v) => (v === 'fast' ? 'flecture:' : 'lecture:') + id;
  const posOf = (id, v) => (v === 'fast' ? progress.fastPosition(id) : progress.position(id));
  const savePos = (id, v, sec) => (v === 'fast' ? progress.setFastPosition(id, sec) : progress.setPosition(id, sec));
  // هل يعمل اللقاء الحالي من ملف محمّل على الجهاز (فلا يتأثر بانقطاع الإنترنت)
  const isLocal = () => {
    const a = audioRef.current;
    return !!a && modeRef.current === 'lecture' && !!lectureRef.current
      && loadedKeyRef.current === lecKey(lectureRef.current, variantRef.current)
      && (a.getAttribute('src') || '').startsWith('blob:');
  };

  // اللقاء الذي يُحتسب الاستماع إليه الآن (النسخة العادية فقط)
  const trackedId = () => {
    const k = loadedKeyRef.current;
    if (!k || k.startsWith('fast:') || k.startsWith('flecture:')) return null;
    return k.split(':')[1];
  };

  const playAudio = useCallback(() => {
    const audio = audioRef.current;
    const p = audio.play();
    // عندما يكون الصوت يعمل أصلًا لا يصل حدث «بدأ التشغيل» مرة أخرى، فنحدّث الحالة هنا
    const markPlaying = () => {
      if (wantPlayRef.current && statusRef.current === 'loading' && !audio.paused && audio.readyState >= 3) updateStatus('playing');
    };
    if (p && p.then) p.then(markPlaying, () => {});
    if (p && p.catch) {
      p.catch(err => {
        if (!wantPlayRef.current) return;
        const name = err && err.name;
        if (name === 'AbortError') return; // تغيّر المصدر أثناء التحميل
        updateStatus(name === 'NotAllowedError' ? 'blocked' : 'error');
      });
    }
  }, [updateStatus]);

  const switchTo = (m, id = null, v = 'normal') => {
    if (modeRef.current === m && lectureRef.current === id && variantRef.current === v) return;
    lastAttemptRef.current = Date.now();
    if (audioRef.current) audioRef.current.pause();
    loadedKeyRef.current = null;
    lastSampleRef.current = null;
    modeRef.current = m;
    lectureRef.current = id;
    variantRef.current = v;
    // يعود «حذف السكتات» إن كان المستخدم قد شغّله خلال آخر 24 ساعة، في اللقاءات التي فُتح فيها
    const once = SIL_ONCE.id === id;
    if (once) SIL_ONCE.id = null;
    const sil = m === 'lecture' && v === 'normal' && !!id && (silPref.on() || once) && !silenceLocked(id);
    if (sil) silences.load(id);
    applySkipSil(sil);
    setSlowNet(null);
    setShifted(false);
    setMode(m);
    setLectureId(id);
    setVariant(v);
    setCurrentTime(id ? posOf(id, v) : 0);
  };

  // آخر موضع موثوق للملف المحمّل حاليًا
  const goodPosition = (fallback) => {
    const g = lastGoodRef.current;
    return g && g.key === loadedKeyRef.current ? g.t : fallback;
  };

  // إعادة تحميل الملف الحالي من الموضع نفسه (بعد خطأ أو انقطاع)
  const reloadInPlace = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !audio.getAttribute('src')) return;
    lastAttemptRef.current = Date.now();
    lastProgressRef.current = Date.now();
    if (!navigator.onLine) { updateStatus('offline'); return; }
    updateStatus('loading');
    // لا نأخذ موضع المشغّل بعد محاولة سابقة لأنه يعود إلى الصفر، بل آخر موضع كان يعمل فيه
    if (resumeRef.current == null) resumeRef.current = goodPosition(audio.currentTime);
    lastSampleRef.current = null;
    audio.src = audio.getAttribute('src');
    audio.load();
    playAudio();
  }, [updateStatus, playAudio]);

  // البث المباشر: ضبط المشغّل على موضع البث الحي ثم التشغيل
  const syncAndPlay = useCallback((forceReload = false) => {
    const audio = audioRef.current;
    const s = radioState();
    if (!audio || !s) return;
    setShifted(false);
    setLive(s);
    setMediaMeta(s.track.id);
    endedRef.current = false;
    lastAttemptRef.current = Date.now();
    lastProgressRef.current = Date.now();
    if (!navigator.onLine) { updateStatus('offline'); return; }
    updateStatus('loading');

    const key = radioKey(s);
    if (forceReload || loadedKeyRef.current !== key) {
      loadedKeyRef.current = key;
      pendingSeekRef.current = true;
      resumeRef.current = null;
      lastSampleRef.current = null;
      audio.src = mediaUrl(modeRef.current, s.track.id);
      audio.load();
    } else if (audio.readyState >= 1) {
      lastSampleRef.current = null;
      audio.currentTime = s.position;
    } else {
      pendingSeekRef.current = true;
    }
    playAudio();
  }, [updateStatus, playAudio]);

  // استئناف البث المتأخر من حيث توقف
  const resumeShifted = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    lastAttemptRef.current = Date.now();
    lastProgressRef.current = Date.now();
    if (!navigator.onLine) { updateStatus('offline'); return; }
    updateStatus('loading');
    playAudio();
  }, [updateStatus, playAudio]);

  // الكورس: تشغيل لقاء من موضع التوقف
  const loadLecture = useCallback((forceReload = false) => {
    const audio = audioRef.current;
    const id = lectureRef.current;
    const v = variantRef.current;
    if (!audio || !id) return;
    setMediaMeta(id, true);
    lastAttemptRef.current = Date.now();
    lastProgressRef.current = Date.now();

    // اللقاء المحمّل على الجهاز يُشغَّل منه مباشرة، مع الإنترنت أو دونه
    const local = offline.url(v, id);
    if (!local && offline.has(v, id)) {
      // محمّل لكن رابط تشغيله لم يُجهَّز بعد: يُجهَّز ثم تُعاد المحاولة
      // (بعدها إما يصير الرابط جاهزًا أو يُشطب الملف من القائمة، فلا تتكرر المحاولة بلا نهاية)
      updateStatus('loading');
      offline.prepare(v, id).then(() => {
        if (wantPlayRef.current && modeRef.current === 'lecture' && lectureRef.current === id && variantRef.current === v) {
          loadLecture(forceReload);
        }
      });
      return;
    }
    if (!local && !navigator.onLine) { updateStatus('offline'); return; }
    updateStatus('loading');

    const key = lecKey(id, v);
    if (forceReload || loadedKeyRef.current !== key) {
      // عند إعادة المحاولة: موضع لم يُطبّق بعد، أو آخر موضع كان يعمل فيه، أو الموضع المحفوظ
      resumeRef.current = forceReload && loadedKeyRef.current === key
        ? (resumeRef.current != null ? resumeRef.current : goodPosition(posOf(id, v)))
        : posOf(id, v);
      loadedKeyRef.current = key;
      lastSampleRef.current = null;
      audio.src = local || mediaUrl(v, id);
      audio.load();
      // تجهيز اللقاء التالي إن كان محمّلًا، حتى يبدأ فورًا عند الانتقال إليه
      const nx = lectureNext(id, v);
      if (nx) offline.prepare(v, nx);
    }
    playAudio();
  }, [updateStatus, playAudio]);

  const startPlaying = () => { wantPlayRef.current = true; setIsPlaying(true); };

  const playLecture = useCallback((id, v = 'normal') => {
    switchTo('lecture', id, v);
    startPlaying();
    loadLecture();
    logEvent('lecture_started');
  }, [loadLecture]);

  const stop = useCallback(() => {
    wantPlayRef.current = false;
    setIsPlaying(false);
    updateStatus('idle');
    if (audioRef.current) audioRef.current.pause();
    // إيقاف البث يجعله متأخرًا: يكمل من الموضع نفسه عند التشغيل
    if (isRadio() && loadedKeyRef.current) setShifted(true);
    progress.save();
  }, [updateStatus]);

  const resume = useCallback(() => {
    startPlaying();
    if (!isRadio()) return loadLecture();
    if (shiftedRef.current && loadedKeyRef.current) return resumeShifted();
    syncAndPlay();
  }, [syncAndPlay, loadLecture, resumeShifted]);

  const toggleRadio = useCallback((m) => {
    if (wantPlayRef.current && modeRef.current === m) {
      if (statusRef.current === 'blocked') return shiftedRef.current ? resumeShifted() : syncAndPlay();
      return stop();
    }
    if (modeRef.current === m && shiftedRef.current && loadedKeyRef.current) {
      startPlaying();
      return resumeShifted();
    }
    switchTo(m);
    startPlaying();
    syncAndPlay();
    logEvent('playback_started_' + m);
  }, [stop, syncAndPlay, resumeShifted]);

  // العودة إلى البث المباشر فورًا
  const goLive = useCallback(() => {
    if (!isRadio()) return;
    startPlaying();
    syncAndPlay();
  }, [syncAndPlay]);

  // تجهيز لقاء في المشغّل دون تشغيله: عند فتح الموقع يظهر الشريط واقفًا على آخر لقاء كان يُسمع
  const cueLecture = useCallback((id, v = 'normal') => {
    if (modeRef.current || wantPlayRef.current || !LECTURE_BY_ID[id]) return;
    switchTo('lecture', id, v);
    updateStatus('idle');
  }, [updateStatus]);

  const toggleLecture = useCallback((id, v = 'normal') => {
    if (wantPlayRef.current && modeRef.current === 'lecture' && lectureRef.current === id && variantRef.current === v) {
      if (statusRef.current === 'blocked') return loadLecture();
      return stop();
    }
    playLecture(id, v);
  }, [playLecture, stop, loadLecture]);

  // التقديم والتأخير داخل لقاء من الكورس فقط
  const seekLecture = useCallback((id, sec, v = 'normal') => {
    const dur = LECTURE_BY_ID[id][v];
    sec = Math.max(0, Math.min(dur - 1, sec));
    const audio = audioRef.current;
    const mine = modeRef.current === 'lecture' && lectureRef.current === id && variantRef.current === v;
    if (mine && loadedKeyRef.current === lecKey(id, v) && audio && audio.readyState >= 1) {
      lastSampleRef.current = null;
      audio.currentTime = sec;
    } else if (mine) {
      resumeRef.current = sec;
    }
    savePos(id, v, sec);
    setCurrentTime(sec);
  }, []);

  const skip = useCallback((delta) => {
    const id = lectureRef.current;
    if (modeRef.current !== 'lecture' || !id) return;
    const v = variantRef.current;
    const audio = audioRef.current;
    const base = audio && audio.readyState >= 1 ? audio.currentTime : posOf(id, v);
    // مع «حذف السكتات» تُحتسب الثواني من الكلام فقط، فلا يقع القفز داخل سكتة
    const target = skipSilRef.current && v === 'normal' && silences.ready(id) ? silences.shift(id, base, delta) : base + delta;
    seekLecture(id, target, v);
  }, [seekLecture]);

  const retry = useCallback(() => {
    if (!isRadio()) return loadLecture(true);
    if (shiftedRef.current) return reloadInPlace();
    syncAndPlay(true);
  }, [syncAndPlay, loadLecture, reloadInPlace]);

  useEffect(() => { if (audioRef.current) audioRef.current.volume = volume; }, [volume]);

  // أحداث المشغّل
  useEffect(() => {
    const audio = audioRef.current;

    const onTime = () => {
      lastProgressRef.current = Date.now();
      const ct = audio.currentTime;
      // حذف السكتات: إذا دخل التشغيل سكتة معلّمة يُقفز إلى نهايتها (في النسخة العادية من لقاء الكورس فقط)
      if (skipSilRef.current && !audio.paused && !audio.seeking && resumeRef.current == null
          && modeRef.current === 'lecture' && variantRef.current === 'normal') {
        const lid = lectureRef.current;
        if (lid && loadedKeyRef.current === lecKey(lid, 'normal') && silences.ready(lid)) {
          const end = silences.endAt(lid, ct);
          if (end != null && end < LECTURE_BY_ID[lid].normal - 1) {
            // السكتة التي دخلها التشغيل طبيعيًا (لا بتقديم يدوي) تُحتسب مسموعة، مع علامة أنها قُفز فوقها
            const prev = lastSampleRef.current;
            if (prev != null && ct - prev > 0 && ct - prev <= 3) {
              progress.record(lid, prev, ct, 'skipping');
              progress.record(lid, ct, end, 'skip');
            }
            lastSampleRef.current = null;
            lastJumpRef.current = Date.now();
            audio.currentTime = end;
            return;
          }
        }
      }
      // حماية إضافية: الوقت يتقدّم فالصوت يعمل، فلا داعي لعلامة التحميل
      if (wantPlayRef.current && statusRef.current === 'loading' && !audio.paused) updateStatus('playing');
      setCurrentTime(prev => (Math.floor(prev) === Math.floor(ct) ? prev : ct));
      const id = trackedId();
      if (!audio.paused && !audio.seeking) {
        const prev = lastSampleRef.current;
        if (prev != null) {
          const d = ct - prev;
          if (d > 0 && d <= 3) {
            // وقت الاستماع الفعلي من كل المصادر، والأجزاء المسموعة من العادي فقط
            const k = loadedKeyRef.current || '';
            const src = modeRef.current === 'lecture' ? 'c' : modeRef.current === 'fast' ? 'f' : 'n';
            progress.addTime(src, k.split(':')[1], d);
            listenStats.add(d);
            if (id) progress.record(id, prev, ct, skipSilRef.current ? 'skipping' : undefined);
          }
        }
        lastSampleRef.current = ct;
        // الصوت يعمل فعلًا من الموضع الصحيح: نحفظه مرجعًا لأي إعادة تحميل
        if (resumeRef.current == null && !pendingSeekRef.current && audio.readyState >= 3) {
          lastGoodRef.current = { key: loadedKeyRef.current, t: ct };
        }
      }
      // لا يُحفظ موضع اللقاء قبل الرجوع إلى مكانه بعد التحميل، حتى لا يُحفظ الصفر
      if (modeRef.current === 'lecture' && resumeRef.current == null) {
        const lid = lectureRef.current;
        if (id) progress.setPosition(id, ct);
        else if (lid && variantRef.current === 'fast' && loadedKeyRef.current === lecKey(lid, 'fast')) progress.setFastPosition(lid, ct);
      }
    };
    const onSeeking = () => {
      lastSampleRef.current = null;
      // تقديم يدوي (لا قفزة فوق سكتة): انتظار التحميل بعده طبيعي
      if (Date.now() - lastJumpRef.current > 100) stallRef.current.user = Date.now();
    };
    // ضغط التشغيل من المستمع (لا إعادة المحاولة التلقائية بعد تعليق)
    const onPlay = () => { if (!stallsRef.current) stallRef.current.user = Date.now(); };
    const onPlaying = () => {
      stallEnd();
      stallsRef.current = 0;
      if (!wantPlayRef.current) return;
      updateStatus('playing');
      const id = loadedKeyRef.current && loadedKeyRef.current.split(':')[1];
      if (id) setMediaMeta(id, modeRef.current === 'lecture');
    };
    const showLoading = () => {
      if (wantPlayRef.current && statusRef.current !== 'next' && statusRef.current !== 'offline') updateStatus('loading');
    };
    // هل يصلح ما يحدث الآن أن يُعدّ دليلًا على ضعف الاتصال؟
    const slowCandidate = () => {
      const lid = lectureRef.current;
      return modeRef.current === 'lecture' && lid && wantPlayRef.current && !audio.paused && !isLocal()
        && navigator.onLine && !document.hidden && offline.supported && !slowShownRef.current.has(lid)
        && Date.now() - stallRef.current.user > SLOW_GRACE_MS
        && ['none', 'error'].includes(offline.state('normal', lid).st);
    };
    const flagSlow = () => {
      const lid = lectureRef.current;
      if (!slowCandidate()) return;
      slowShownRef.current.add(lid);
      setSlowNet(lid);
    };
    const stallEnd = () => {
      const st = stallRef.current;
      clearTimeout(st.timer); st.timer = null;
      if (!st.at) return;
      const d = Date.now() - st.at;
      st.at = 0;
      if (d < SLOW_STALL_MS) return;
      const now = Date.now();
      st.list = st.list.filter(x => now - x < SLOW_WINDOW_MS).concat(now);
      if (st.list.length >= 2) flagSlow();
    };
    const onWaiting = () => {
      const st = stallRef.current;
      if (!st.at && slowCandidate()) {
        st.at = Date.now();
        clearTimeout(st.timer);
        st.timer = setTimeout(() => { if (st.at && audio.readyState < 3) flagSlow(); }, SLOW_LONG_MS);
      }
      if (Date.now() - lastJumpRef.current < JUMP_QUIET_MS) {
        // بعد قفزة: لا تظهر «جاري التحميل» إلا إن طال الانتظار
        setTimeout(() => { if (audio.readyState < 3 && !audio.paused) showLoading(); }, JUMP_WAIT_SHOW_MS);
        return;
      }
      showLoading();
    };
    const onMeta = () => {
      if (resumeRef.current != null) {
        audio.currentTime = resumeRef.current;
        resumeRef.current = null;
        return;
      }
      if (!pendingSeekRef.current) return;
      pendingSeekRef.current = false;
      const s = radioState();
      if (s && radioKey(s) === loadedKeyRef.current) audio.currentTime = s.position;
    };
    const onEnded = () => {
      // وصل إلى نهاية اللقاء: هنا يُحسب مكتملًا
      const heardId = trackedId();
      if (heardId) progress.reachedEnd(heardId);
      if (!wantPlayRef.current) return;
      if (modeRef.current === 'lecture') {
        // انتهى اللقاء: ننتقل تلقائيًا إلى اللقاء التالي في الكورس
        // (في الكورس عالسريع: التالي من اللقاءات المفتوحة فقط)
        const id = lectureRef.current;
        const v = variantRef.current;
        savePos(id, v, 0);
        progress.save();
        const next = lectureNext(id, v);
        if (next) {
          if (v === 'normal') progress.setPosition(next, progress.startAt(next));
          playLecture(next, v);
          if (location.hash === lectureHash(id, v)) go(lectureHash(next, v));
        } else {
          stop();
        }
        return;
      }
      // انتهى اللقاء المتأخر: العودة إلى البث المباشر
      if (shiftedRef.current) { syncAndPlay(); return; }
      const s = radioState();
      if (s && radioKey(s) !== loadedKeyRef.current) {
        syncAndPlay();
      } else {
        // انتهى الملف قبل موعده في البث؛ ننتظر بدء اللقاء التالي
        endedRef.current = true;
        updateStatus('next');
      }
    };
    // إيقاف من النظام (مكالمة، تطبيق آخر، شاشة القفل) يُحترم ولا يُستأنف تلقائيًا
    const onPause = () => {
      clearTimeout(stallRef.current.timer); stallRef.current.at = 0;
      // التوقف في آخر ثواني اللقاء يُعدّ وصولًا إلى نهايته
      const heardId = trackedId();
      if (heardId && !audio.ended && !audio.seeking) progress.stoppedAt(heardId, audio.currentTime);
      if (!wantPlayRef.current || audio.ended) return;
      if (Date.now() - lastAttemptRef.current < 1500) return;
      if (statusRef.current === 'offline') return;
      wantPlayRef.current = false;
      setIsPlaying(false);
      updateStatus('idle');
      if (isRadio() && loadedKeyRef.current) setShifted(true);
      progress.save();
    };
    const onError = () => {
      const local = isLocal();
      // يُسجَّل اللقاء والنسخة مع الخطأ، مثل lecture:L05 (flecture = النسخة السريعة من الكورس)
      if (audio.error) errLog.add('audio ' + (audio.error.code || '') + ' ' + (loadedKeyRef.current || modeRef.current) + (local ? ' local' : '') + (navigator.onLine ? '' : ' offline'));
      // تعذّر تشغيل الملف المحمّل: يُجهَّز رابطه من جديد في المحاولة التالية
      if (local) offline.invalidate(variantRef.current, lectureRef.current);
      if (wantPlayRef.current && audio.getAttribute('src')) updateStatus(navigator.onLine || local ? 'error' : 'offline');
    };
    const onOffline = () => { if (wantPlayRef.current && !isLocal()) updateStatus('offline'); };
    const onOnline = () => {
      if (!wantPlayRef.current) return;
      if (isLocal()) return;
      if (!isRadio()) return loadLecture(true);
      if (shiftedRef.current) return reloadInPlace();
      syncAndPlay(true);
    };

    const events = {
      timeupdate: onTime, seeking: onSeeking, playing: onPlaying, waiting: onWaiting, play: onPlay,
      loadedmetadata: onMeta, ended: onEnded, pause: onPause, error: onError,
    };
    Object.entries(events).forEach(([e, fn]) => audio.addEventListener(e, fn));
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      Object.entries(events).forEach(([e, fn]) => audio.removeEventListener(e, fn));
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, [syncAndPlay, loadLecture, playLecture, stop, updateStatus, reloadInPlace]);

  // المراقب: يعالج التوقف والتعليق، ويعيد البث المباشر إلى موضعه الحي
  useEffect(() => {
    const tick = () => {
      if (!wantPlayRef.current) return;
      const audio = audioRef.current;
      if (!audio) return;
      const sinceAttempt = Date.now() - lastAttemptRef.current;
      const st = statusRef.current;
      if (st === 'blocked' || st === 'offline') return;

      // المهلة قبل إعادة التحميل تزيد مع كل محاولة متتالية (15 ثم 25 ثم 40 ثانية)، حتى تكتمل المحاولة
      const stallWait = [15000, 25000, 40000][Math.min(stallsRef.current, 2)];
      const stalled = Date.now() - lastProgressRef.current > stallWait && sinceAttempt > stallWait;

      // الكورس والبث المتأخر: لا مزامنة مع البث، بل معالجة التعليق فقط
      if (modeRef.current === 'lecture' || shiftedRef.current) {
        const reload = () => { stallsRef.current++; modeRef.current === 'lecture' ? loadLecture(true) : reloadInPlace(); };
        if (st === 'error') { if (sinceAttempt > 8000) reload(); return; }
        if (audio.paused) { if (sinceAttempt > 6000) { lastAttemptRef.current = Date.now(); playAudio(); } return; }
        if (stalled) reload();
        return;
      }

      const s = radioState();
      if (!s) return;
      if (radioKey(s) !== loadedKeyRef.current) return syncAndPlay();
      if (endedRef.current) return;
      if (st === 'error') { if (sinceAttempt > 8000) syncAndPlay(true); return; }
      if (audio.paused) { if (sinceAttempt > 6000) syncAndPlay(); return; }
      if (stalled) { stallsRef.current++; return syncAndPlay(true); }
      if (audio.readyState >= 3 && Math.abs(audio.currentTime - s.position) > 15) {
        lastSampleRef.current = null;
        audio.currentTime = s.position;
      }
    };
    const id = setInterval(tick, 1000);
    const onVisible = () => { if (document.visibilityState === 'visible') tick(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVisible); };
  }, [syncAndPlay, loadLecture, playAudio, reloadInPlace]);

  // شاشة القفل والإشعارات
  const nowId = mode === 'lecture' ? lectureId : (live && live.track.id);
  useEffect(() => { if (nowId) setMediaMeta(nowId); }, [nowId]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    const set = (action, handler) => {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch (e) {}
    };
    set('play', () => { if (modeRef.current) resume(); });
    set('pause', () => stop());
    set('stop', () => stop());
    if (mode === 'lecture') {
      set('seekbackward', () => skip(-SKIP_SECONDS));
      set('seekforward', () => skip(SKIP_SECONDS));
      set('seekto', (d) => { if (d && lectureRef.current) seekLecture(lectureRef.current, d.seekTime, variantRef.current); });
      set('previoustrack', () => { const p = lecturePrev(lectureRef.current, variantRef.current); if (p) playLecture(p, variantRef.current); });
      set('nexttrack', () => { const n = lectureNext(lectureRef.current, variantRef.current); if (n) playLecture(n, variantRef.current); });
    } else {
      ['seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack'].forEach(a => set(a, null));
    }
  }, [mode, resume, stop, skip, seekLecture, playLecture]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    try { navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused'; } catch (e) {}
  }, [isPlaying]);

  return {
    audioRef, mode, lectureId, variant, isPlaying, status, live, shifted, currentTime, skipSil, setSkipSil, skipSilNow: applySkipSil,
    slowNet, hideSlowNet: () => setSlowNet(null),
    toggleRadio, goLive, toggleLecture, playLecture, cueLecture, seekLecture, skip, stop, retry,
  };
}

// بيانات شاشة القفل: اسم مختصر محايد مراعاةً للخصوصية
function setMediaMeta(id, course) {
  if (!('mediaSession' in navigator)) return;
  try {
    const label = t(course ? 'mediaCourse' : 'mediaArtist');
    navigator.mediaSession.metadata = new MediaMetadata({
      title: id ? shortTitle(id) : label, artist: label, album: '',
      artwork: [
        { src: 'icon-192-v2.png', sizes: '192x192', type: 'image/png' },
        { src: 'icon-512-v2.png', sizes: '512x512', type: 'image/png' },
      ],
    });
  } catch (e) {}
}
setMediaMeta(null);
// عنوان مؤقت على شاشة القفل (محايد أيضًا) يوضّح سبب توقف الصوت
function setMediaNote(text) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: text, artist: t('mediaCourse'), album: '',
      artwork: [{ src: 'icon-192-v2.png', sizes: '192x192', type: 'image/png' }, { src: 'icon-512-v2.png', sizes: '512x512', type: 'image/png' }],
    });
  } catch (e) {}
}

// حالة الراديو كما تُعرض: البث الحي، أو اللقاء المتأخر إذا أوقفه المستمع
function radioView(player, mode, now) {
  const own = player.mode === mode;
  const liveState = STATIONS[mode].getState(now);
  const shifted = own && player.shifted && player.live;
  const active = own && player.isPlaying;
  const s = (active || shifted) && player.live ? player.live : liveState;
  const time = active || shifted ? player.currentTime : s.position;
  const behind = !!shifted && (s.track.id !== liveState.track.id
    || Math.abs(time - liveState.position) > BEHIND_SECONDS);
  return { s, time, active, behind, status: active ? player.status : 'idle' };
}

// =====================
// تسجيل الحضور
// كل زائر يسجّل نفسه فقط، ويُحذف تلقائيًا من الخادم عند انقطاع اتصاله
// at: المكان الذي يوجد فيه الزائر (home أو normal أو fast أو course)
// =====================
// =====================
// توفير الاتصالات: للخطة المجانية حد أقصى من الاتصالات المتزامنة بقاعدة البيانات، وكل تبويب مفتوح يشغل اتصالًا
// التبويب الذي يبقى في الخلفية دون صوت خمس دقائق يُفصل، ويعود فور الرجوع إليه أو بدء الصوت فيه
// والصفحة الظاهرة المتروكة (لا صوت ولا لمس ولا كتابة ولا تمرير) عشر دقائق تُفصل كذلك، وتعود مع أول لمسة
// من يستمع والشاشة مقفلة يبقى متصلًا، فهو مستمع فعلي ويُسجَّل وقته
// الفصل لا يغيّر شيئًا على الشاشة: البيانات المعروضة تبقى، وعند العودة يُجلب ما تغيّر فقط
// =====================
const IDLE_DISCONNECT_MS = 5 * 60 * 1000;
const VISIBLE_IDLE_MS = 10 * 60 * 1000;
(() => {
  let timer = null;
  let off = false;
  let lastTouch = Date.now();
  const playing = () => Array.from(document.querySelectorAll('audio')).some(a => !a.paused && !a.ended);
  const goOn = () => { if (off) { off = false; database.goOnline(); } };
  const goOff = () => { off = true; database.goOffline(); };
  const wake = () => { clearTimeout(timer); timer = null; lastTouch = Date.now(); goOn(); };
  const arm = () => { clearTimeout(timer); timer = setTimeout(sleep, IDLE_DISCONNECT_MS); };
  const sleep = () => {
    timer = null;
    if (document.visibilityState !== 'hidden' || off) return;
    if (playing()) return arm();          // ما زال يستمع: يُعاد الفحص لاحقًا
    goOff();
  };
  document.addEventListener('visibilitychange', () => (document.visibilityState === 'hidden' ? arm() : wake()));
  // بدء الصوت من أزرار شاشة القفل والتبويب مفصول
  document.addEventListener('play', () => { lastTouch = Date.now(); goOn(); if (document.visibilityState === 'hidden') arm(); }, true);
  // أي تفاعل مع الصفحة الظاهرة يعيد الاتصال فورًا، قبل أن يصل الضغط إلى الزر نفسه
  const touched = () => { lastTouch = Date.now(); goOn(); };
  ['pointerdown', 'touchstart', 'keydown', 'wheel', 'scroll', 'focus'].forEach(ev =>
    window.addEventListener(ev, touched, { capture: true, passive: true }));
  window.addEventListener('mousemove', () => { if (off || Date.now() - lastTouch > 5000) touched(); }, { passive: true });
  setInterval(() => {
    if (off || document.visibilityState === 'hidden' || playing()) return;
    if (Date.now() - lastTouch >= VISIBLE_IDLE_MS) goOff();
  }, 30000);
})();


// السجل المتروك: سجل في /status لم يحذفه الخادم عند انقطاع صاحبه (تبويب جمّده الجهاز، أو انقطاع في لحظة التسجيل).
// كل زائر متصل يجدّد «آخر ظهور» في /seen كل 10 دقائق، ولا يتابع /seen أحد فلا يُوزَّع التجديد على الزوار.
// وكل زائر عند اتصاله يقرأ /seen مرة واحدة ويحذف السجلات التي لم تتجدد منذ أكثر من 25 دقيقة
const SEEN_EVERY_MS = 10 * 60 * 1000;
const SEEN_STALE_MS = 25 * 60 * 1000;

async function sweepStalePresence(myKey) {
  try {
    const [st, sn] = await Promise.all([database.ref('/status').once('value'), database.ref('/seen').once('value')]);
    const status = st.val() || {}, seen = sn.val() || {};
    const limit = serverNow() - SEEN_STALE_MS;
    const updates = {};
    Object.entries(status).forEach(([k, v]) => {
      if (k === myKey) return;
      const last = Math.max(Number(seen[k]) || 0, Number(v && v.since) || 0);
      if (last < limit) updates['/status/' + k] = null;
    });
    Object.entries(seen).forEach(([k, ts]) => {
      if (k !== myKey && !(Number(ts) >= limit) && !status[k]) updates['/seen/' + k] = null;
    });
    if (Object.keys(updates).length) await database.ref().update(updates);
  } catch (e) { /* التنظيف ليس ضروريًا لعمل الموقع */ }
}

function usePresence(at) {
  const [users, setUsers] = useState([]);
  const atRef = useRef(at);
  const myRefHolder = useRef(null);

  useEffect(() => {
    let code = null;
    let connected = false;
    let disposed = false;
    let swept = false;
    let written = null;   // آخر سجل كُتب فعلًا لهذا الاتصال
    let playingNow = false;   // p في السجل: هل الصوت شغّال عنده الآن (لا مجرد وقوفه في صفحة استماع)
    const key = 'd' + DEVICE_ID;
    const isPlaying = () => Array.from(document.querySelectorAll('audio')).some(a => !a.paused && !a.ended);
    // p يُكتب وحده، فلو رفضته القواعد (قبل نشرها) يبقى التسجيل نفسه سليمًا
    const writePlaying = (ref) => ref.update({ p: playingNow }).catch(() => {});
    const seenRef = database.ref('/seen/' + key);
    const touchSeen = () => seenRef.set(firebase.database.ServerValue.TIMESTAMP).catch(() => {});

    const register = () => {
      if (disposed || !connected || !code || myRefHolder.current) return;
      const ref = database.ref('/status/' + key);
      myRefHolder.current = ref;
      // /seen منفصل حتى لا يتعطل التسجيل في /status إن رُفض (قبل نشر القواعد مثلًا)
      seenRef.onDisconnect().remove().catch(() => {});
      ref.onDisconnect().remove()
        .then(() => {
          ref.set({ countryCode: code, at: atRef.current, since: firebase.database.ServerValue.TIMESTAMP })
            .then(() => { if (myRefHolder.current === ref) { written = ref; if (playingNow) writePlaying(ref); } }).catch(() => {});
          touchSeen();
          if (!swept) { swept = true; setTimeout(() => sweepStalePresence(key), 3000); }
        })
        .catch(console.error);
    };

    getCountryCode().then(c => { code = c; register(); });

    const connRef = database.ref('.info/connected');
    const onConn = connRef.on('value', snap => {
      connected = snap.val() === true;
      // عند انقطاع الاتصال يحذف الخادم السجل القديم، وعند العودة يُسجَّل من جديد
      if (!connected) { myRefHolder.current = null; written = null; return; }
      register();
    });

    const beat = setInterval(() => { if (connected && myRefHolder.current) touchSeen(); }, SEEN_EVERY_MS);

    // تشغيل وإيقاف الصوت: يُنتظر قليلًا حتى لا يُكتب الإيقاف اللحظي بين لقاء والذي بعده
    let playTimer = null;
    const onMedia = () => {
      clearTimeout(playTimer);
      playTimer = setTimeout(() => {
        const now = isPlaying();
        if (now === playingNow) return;
        playingNow = now;
        if (connected && written) writePlaying(written);
      }, 1500);
    };
    ['play', 'pause', 'ended'].forEach(ev => document.addEventListener(ev, onMedia, true));

    const statusRef = database.ref('/status');
    const onStatus = statusRef.on('value', snap => {
      const list = [];
      snap.forEach(child => { const v = child.val(); if (v) list.push(v); });
      setUsers(list);
      // إن حُذف سجلي وأنا متصل (حذفه زائر آخر ظنًّا أنه متروك بعد أن جمّد الجهاز التبويب) يُكتب من جديد
      if (connected && written && myRefHolder.current === written && !snap.hasChild(key)) {
        myRefHolder.current = null; written = null;
        register();
      }
    });

    return () => {
      disposed = true;
      clearInterval(beat);
      clearTimeout(playTimer);
      ['play', 'pause', 'ended'].forEach(ev => document.removeEventListener(ev, onMedia, true));
      connRef.off('value', onConn);
      statusRef.off('value', onStatus);
      if (myRefHolder.current) { myRefHolder.current.remove().catch(() => {}); seenRef.remove().catch(() => {}); }
    };
  }, []);

  useEffect(() => {
    atRef.current = at;
    if (myRefHolder.current) myRefHolder.current.update({ at }).catch(() => {});
  }, [at]);

  return users;
}

// =====================
// أيقونات خطية بسيطة
// =====================
const ICON_PATHS = {
  play: html`<path d="M7 4v16l13-8z" fill="currentColor" stroke="none"></path>`,
  pause: html`<g fill="currentColor" stroke="none"><rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect></g>`,
  eye: html`<g><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"></path><circle cx="12" cy="12" r="3"></circle></g>`,
  eyeOff: html`<g><path d="M17.94 17.94A10.07 10.07 0 0 1 12 19c-7 0-11-7-11-7a18.45 18.45 0 0 1 5.06-5.94"></path><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 7 11 7a18.5 18.5 0 0 1-2.16 3.19"></path><path d="M1 1l22 22"></path></g>`,
  key: html`<g><circle cx="7.5" cy="15.5" r="4.5"></circle><path d="M10.7 12.3L20 3"></path><path d="M16 7l3 3"></path><path d="M14 9l2 2"></path></g>`,
  scale: html`<g><path d="M12 4v16M7 20h10M5 7h14"></path><path d="M5 7l-3 6a3 3 0 0 0 6 0zM19 7l-3 6a3 3 0 0 0 6 0z"></path></g>`,
  x: html`<path d="M6 6l12 12M18 6L6 18"></path>`,
  link: html`<g><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"></path><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"></path></g>`,
  // «حذف السكتات» (السريعة): برق، لأن معناه أسرع
  bolt: html`<path d="M13 2L4.5 13.5H11L10 22l8.5-11.5H12z" fill="currentColor" stroke="none"></path>`,
  // رجوع 15 ثانية: السهم يدور مع عقارب الساعة، لأن خط التقدّم في الموقع يسير من اليمين إلى اليسار
  back15: html`<g><g transform="matrix(-1 0 0 1 24 0)"><path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"></path><path d="M4.5 3.5v3.7h3.7"></path></g><text x="12" y="15.2" font-size="7.2" font-weight="800" text-anchor="middle" fill="currentColor" stroke="none">15</text></g>`,
  cut: html`<g><circle cx="6" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><path d="M20 4L8.12 15.88M14.47 14.48L20 20M8.12 8.12L12 12"></path></g>`,
  crown: html`<path d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5z"></path>`,
  leaf: html`<g><path d="M6 18C6 10 11 5.5 19 5c.2 8-4.6 13-12 13z"></path><path d="M6 18c2.6-3.6 5.4-6.2 9-8.4"></path></g>`,
  user: html`<g><circle cx="12" cy="8" r="4"></circle><path d="M4 21c0-4 4-6 8-6s8 2 8 6"></path></g>`,
  check: html`<path d="M5 12l5 5L20 7"></path>`,
  search: html`<g><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.6-3.6"></path></g>`,
  clock: html`<g><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></g>`,
  copy: html`<g><rect x="9" y="9" width="11" height="11" rx="2.5"></rect><path d="M5.5 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v.5"></path></g>`,
  chevUp: html`<path d="M6 15l6-6 6 6"></path>`,
  chevDown: html`<path d="M6 9l6 6 6-6"></path>`,
  infoCircle: html`<g><circle cx="12" cy="12" r="9"></circle><path d="M12 11v5M12 8h.01"></path></g>`,
  wifiOff: html`<g><path d="M2 2l20 20"></path><path d="M8.5 16.5a5 5 0 0 1 7 0"></path><path d="M5 12.9a10 10 0 0 1 5.2-2.8"></path><path d="M14 10.2a10 10 0 0 1 5 2.7"></path><path d="M12 20h.01"></path></g>`,
  back: html`<path d="M9 6l6 6-6 6"></path>`,
  home: html`<g><path d="M4 10.5L12 4l8 6.5V20a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z"></path></g>`,
  book: html`<g><path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"></path><path d="M4 19V5"></path><path d="M9 7h6"></path></g>`,
  radio: html`<g><circle cx="12" cy="12" r="2"></circle><path d="M8.5 8.5a5 5 0 0 0 0 7"></path><path d="M15.5 8.5a5 5 0 0 1 0 7"></path><path d="M5.6 5.6a9 9 0 0 0 0 12.8"></path><path d="M18.4 5.6a9 9 0 0 1 0 12.8"></path></g>`,
  chart: html`<g><path d="M4 20V10"></path><path d="M10 20V4"></path><path d="M16 20v-7"></path><path d="M22 20H2"></path></g>`,
  download: html`<g><path d="M12 3v12"></path><path d="M7 10l5 5 5-5"></path><path d="M5 21h14"></path></g>`,
  list: html`<g><path d="M9 6h11"></path><path d="M9 12h11"></path><path d="M9 18h11"></path><circle cx="4.5" cy="6" r="1"></circle><circle cx="4.5" cy="12" r="1"></circle><circle cx="4.5" cy="18" r="1"></circle></g>`,
  chat: html`<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"></path>`,
  heart: html`<path d="M12 20s-7-4.3-9-8.6C1.8 8.4 3.8 5 7 5c1.9 0 3.2 1 4 2.2h2C13.8 6 15.1 5 17 5c3.2 0 5.2 3.4 4 6.4C19 15.7 12 20 12 20z"></path>`,
  heartFill: html`<path d="M12 20s-7-4.3-9-8.6C1.8 8.4 3.8 5 7 5c1.9 0 3.2 1 4 2.2h2C13.8 6 15.1 5 17 5c3.2 0 5.2 3.4 4 6.4C19 15.7 12 20 12 20z" fill="currentColor"></path>`,
  dots: html`<g fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.8"></circle><circle cx="12" cy="12" r="1.8"></circle><circle cx="19" cy="12" r="1.8"></circle></g>`,
  toRight: html`<g><path d="M6 5l10 7-10 7z" fill="currentColor"></path><path d="M19 5v14"></path></g>`,
  toLeft: html`<g><path d="M18 5L8 12l10 7z" fill="currentColor"></path><path d="M5 5v14"></path></g>`,
  lock: html`<g><rect x="5" y="11" width="14" height="9" rx="2"></rect><path d="M8 11V8a4 4 0 0 1 8 0v3"></path></g>`,
  plus: html`<g><path d="M12 5v14"></path><path d="M5 12h14"></path></g>`,
  trash: html`<g><path d="M4 7h16"></path><path d="M9 7V4h6v3"></path><path d="M6 7l1 13h10l1-13"></path></g>`,
  // اللقاء محفوظ على الجهاز: هاتف (السهم للتحميل، وعلامة الصح للقاء المكتمل)
  saved: html`<g><rect x="6.5" y="2.5" width="11" height="19" rx="2.6"></rect><path d="M10.5 18.2h3"></path><path d="M9.6 6.4h4.8" strokeOpacity=".55"></path></g>`,
  // رابط يفتح صفحة أخرى، مرسوم باتجاه القراءة العربية
  external: html`<g><path d="M10 3H3v7"></path><path d="M3 3l9 9"></path><path d="M5 14v5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-5"></path></g>`,
  note: html`<g><path d="M12 20h9"></path><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"></path></g>`,
};
function Icon({ name, size = 18 }) {
  return html`<svg width=${size} height=${size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">${ICON_PATHS[name]}</svg>`;
}

// =====================
// عناصر مشتركة
// =====================
function Stars() {
  const stars = useMemo(() => Array.from({ length: 40 }, (_, i) => ({
    id: i,
    size: Math.random() * 2.5 + 0.5,
    top: Math.random() * 100,
    left: Math.random() * 100,
    dur: (Math.random() * 4 + 2).toFixed(1),
    delay: (Math.random() * 5).toFixed(1),
    op: (Math.random() * 0.18 + 0.04).toFixed(2),
  })), []);
  return html`<div className="stars">
    ${stars.map(s => html`<div key=${s.id} className="star" style=${{
      width: s.size, height: s.size, top: `${s.top}%`, left: `${s.left}%`,
      '--dur': `${s.dur}s`, '--delay': `${s.delay}s`, '--op': s.op,
    }} />`)}
  </div>`;
}

function LiveDot() {
  return html`<span className="live-dot pulse-dot"></span>`;
}

// علم الدولة من رمزها (SA → 🇸🇦)، والكرة الأرضية لمن لا تُعرف دولته
const UNKNOWN_FLAG = '\u{1F30D}';
const flagOf = (code) => (/^[A-Za-z]{2}$/.test(code || '') && code.toUpperCase() !== 'XX'
  ? String.fromCodePoint(...[...code.toUpperCase()].map(ch => 0x1F1A5 + ch.charCodeAt(0)))
  : UNKNOWN_FLAG);

// عدد كل من يفتح الموقع الآن، والزائر نفسه منهم؛ لا يقل عن 1 لأن صاحب الصفحة متصل.
// الضغط عليه يظهر أعلام الدول وعدد كل دولة، من الأكثر إلى الأقل
function OnlineBadge({ users }) {
  const count = Math.max(1, users.length);
  const by = {};
  users.forEach(u => { const f = flagOf(u.countryCode); by[f] = (by[f] || 0) + 1; });
  if (!users.length) by[UNKNOWN_FLAG] = 1;
  const rows = Object.entries(by).sort((a, b) => b[1] - a[1] || (a[0] === UNKNOWN_FLAG) - (b[0] === UNKNOWN_FLAG));
  return html`<${Popover} label=${t('onlineNow', { n: count })} btnClass="chip online-chip" wrapClass="online-wrap" popWidth=${96}
    button=${html`<${LiveDot} />${count}`}>
    <span className="online-flags">${rows.map(([f, n]) => html`<span className="flag-row" key=${f}><span className="flag">${f}</span><b>${n}</b></span>`)}</span>
  <//>`;
}

function BackButton({ to }) {
  return html`<button className="back" onClick=${() => goBack(to)}>
    <${Icon} name="back" />${t('back')}
  </button>`;
}

// الاسم الخاص: يظهر صغيرًا في أعلى كل الصفحات
// badgeOnly: شارة المستوى وحدها (رأس صفحة الكورس)، فخانة الاسم وحفظ التقدّم في صفحة حسابي
function NameChip({ badgeOnly } = {}) {
  useAccountVersion();
  useProgressVersion();
  const lv = progress.level();
  const own = html`<button className=${lvlCls(lv) + ' own-badge'}
      onClick=${() => go('#/path')} aria-label=${t('pathTitle')}>${lvlFace(lv, 12)}</button>`;
  if (badgeOnly) return own;
  if (!account.loggedIn) {
    return html`<${React.Fragment}>${own}<button className="chip name-chip-cta" onClick=${() => go('#/account')}>
      <${Icon} name="user" size=${14} />${t('saveProgressShort')}
    </button><//>`;
  }
  const hidden = account.isHidden();
  const name = account.name;
  return html`<${React.Fragment}>${own}<div className="chip name-chip">
    <button className="name-chip-main" onClick=${() => go('#/account')} aria-label=${t('accountTitle')}>
      <span className=${'sync-dot sync-' + account.status}></span>
      <bdi dir="ltr" className="name-value">${hidden ? '•'.repeat(Math.min(8, name.length)) : name}</bdi>
    </button>
    <button className="eye" onClick=${() => account.setHidden(!hidden)}
      aria-label=${hidden ? t('showName') : t('hideName')} title=${hidden ? t('showName') : t('hideName')}>
      <${Icon} name=${hidden ? 'eye' : 'eyeOff'} size=${15} />
    </button>
  </div><//>`;
}

// =====================
// تذكير برمز الدخول كل 4 أيام: لا بريد ولا رقم هاتف، فالرمز هو المفتاح الوحيد للحساب.
// وقت آخر كتابة يُحفظ مع التقدّم في الحساب، فكتابته على أي جهاز تؤجل التذكير على كل الأجهزة.
// الرمز مخفي حتى يُضغط عليه (خصوصية من حوله)، والنافذة لا تُغلق إلا بكتابته صحيحًا لتثبيته في الذاكرة
// =====================
const CODE_REMIND_KEY = 'codeRemindAt';
const CODE_REMIND_MS = 4 * 86400000;
// يُكتب الوقت في الجهاز وفي الحساب، ثم يُرفع فورًا ليصل إلى بقية الأجهزة
function codeTypedNow() {
  storage.set(CODE_REMIND_KEY, String(Date.now()));
  progress.setCodeTyped();
  account.pushNow();
}
function CodeReminder({ route }) {
  useAccountVersion();
  useProgressVersion();
  const [, setTick] = useState(0);
  const [shown, setShown] = useState(false);
  const [typed, setTyped] = useState('');
  const [wrong, setWrong] = useState(false);
  const [shot, setShot] = useState(false);
  const wasOpen = useRef(false);
  const code = account.loggedIn ? account.name : null;
  // يُعاد الفحص كل دقيقة، فتظهر النافذة لمن يبقي الموقع مفتوحًا أيامًا
  useEffect(() => { const id = setInterval(() => setTick(x => x + 1), 60000); return () => clearInterval(id); }, []);
  if (!code) return null;
  const last = Math.max(Number(storage.get(CODE_REMIND_KEY)) || 0, progress.codeTypedAt());
  if (Date.now() - last < CODE_REMIND_MS) { wasOpen.current = false; return null; }
  // ينتظر وصول بيانات الحساب، فقد يكون الرمز كُتب على جهاز آخر. دون إنترنت يُعتمد وقت هذا الجهاز
  // وإن كانت النافذة ظاهرة تبقى، فلا تختفي عند الخروج إلى تطبيق آخر والعودة
  if (!wasOpen.current && !account.fetched && navigator.onLine && account.status !== 'error') return null;
  // لا تزاحم نوافذ أخرى: رسالة البداية في الرئيسية، والتهنئة، وصفحتا الحساب والإدارة
  if (route.page === 'account' || route.page === 'staff') return null;
  if (route.page === (RADIO_ENABLED ? 'home' : 'course') && storage.get(INTRO_NEVER_KEY) !== '1' && storage.get(INTRO_DAY_KEY) !== dayKey()) return null;
  if (progress.level() > progress.congratsSeen()) return null;
  wasOpen.current = true;
  const ok = normalizeName(typed) === normalizeName(code);
  const done = () => {
    if (!ok) { setWrong(true); setTimeout(() => setWrong(false), 600); return; }
    wasOpen.current = false;
    codeTypedNow();
    setTyped(''); setShown(false);
    setTick(x => x + 1);
  };
  return html`<div className="modal-back" role="presentation">
    <div className="modal code-remind" role="dialog" aria-modal="true" aria-labelledby="cr-title">
      <p className="intro-title" id="cr-title">${t('codeRemindTitle')}</p>
      <p>${t('codeRemindKey')}</p>
      <button className=${'code-box' + (shown ? ' open' : '')} onClick=${() => setShown(v => !v)} aria-label=${t('codeRemindShow')}>
        ${shown ? html`<bdi dir="ltr">${code}</bdi>` : html`<span>••••••••</span><small>${t('codeRemindShow')}</small>`}
      </button>
      <p>${t('codeRemindWhy')}</p>
      <p>${t('codeRemindType')}</p>
      <input className=${'name-input' + (wrong ? ' shake' : '')} dir="ltr" value=${typed} autoComplete="off" autoCapitalize="none" spellCheck="false"
        placeholder=${t('codeRemindPlaceholder')} aria-label=${t('codeRemindPlaceholder')}
        onInput=${e => setTyped(e.target.value)} onKeyDown=${e => { if (e.key === 'Enter') done(); }} />
      ${wrong && html`<p className="form-error">${t('codeRemindWrong')}</p>`}
      <div className="modal-actions">
        <button className="small-btn" disabled=${!typed.trim()} onClick=${done}>${t('codeRemindDone')}</button>
        <button className="link-btn" onClick=${() => setShot(true)}>${t('codeShotOpen')}</button>
      </div>
      <p className="hint">${t('codeRemindWarn')}</p>
      ${shot && html`<${CodeShot} code=${code} onClose=${() => setShot(false)} />`}
    </div>
  </div>`;
}

// تهنئة تظهر مرة واحدة عند كل مرتبة جديدة (على كل الأجهزة، لأن آخر ما عُرض يُحفظ مع التقدّم)
// قصاصات ذهبية تتساقط مرة واحدة عند بلوغ أعلى مرتبة، مع اهتزاز خفيف
function Confetti() {
  const bits = useMemo(() => Array.from({ length: 36 }, (_, i) => ({
    i, left: Math.random() * 100, delay: Math.random() * 1.4, dur: 2.4 + Math.random() * 1.8,
    rot: Math.random() * 360, w: 5 + Math.random() * 5, c: ['#FFE58A', '#F5B83D', '#FFF3B8', '#E0A126'][i % 4]
  })), []);
  useEffect(() => { try { navigator.vibrate && navigator.vibrate([40, 60, 40, 60, 120]); } catch (e) {} }, []);
  return html`<div className="confetti" aria-hidden="true">${bits.map(b => html`<i key=${b.i} style=${{
    left: b.left + '%', width: b.w + 'px', height: (b.w * 1.6) + 'px', background: b.c,
    animationDelay: b.delay + 's', animationDuration: b.dur + 's', transform: 'rotate(' + b.rot + 'deg)'
  }}></i>`)}</div>`;
}

function CongratsModal() {
  useProgressVersion();
  const l = progress.level();
  if (l < 0 || l <= progress.congratsSeen()) return null;
  const max = l >= LVL_MAX;
  const text = l === 0 ? t('congratsCoreText')
    : t(max ? 'congratsMaxText' : 'congratsLevelText', { times: timesText(l), n: l });
  return html`<div className=${'modal-back' + (max ? ' cg-max-back' : '')} role="presentation">
    ${max && html`<${Confetti} />`}
    <div className=${'modal congrats' + (max ? ' cg-max' : '')} role="dialog" aria-modal="true" aria-labelledby="cg-title">
      <div className="cg-badge-wrap">
        ${max && html`<span className="max-rays" aria-hidden="true"></span>`}
        <div className=${lvlCls(l) + ' cg-badge'}>${max ? html`<${MaxFace} />` : lvlFace(l, 26)}</div>
      </div>
      <p className="intro-title" id="cg-title">${t(l === 0 ? 'congratsCoreTitle' : max ? 'congratsMaxTitle' : 'congratsLevelTitle')}</p>
      <p>${text}</p>
      ${!account.loggedIn && html`<p className="hint">${t('congratsNeedAccount')}</p>`}
      <div className="modal-actions">
        <button className="small-btn" onClick=${() => progress.setCongratsSeen(l)}>${t('introOk')}</button>
      </div>
    </div>
  </div>`;
}

// العدادات الظاهرة: عدد المشتركين وساعات الاستماع من الجميع
// (الزيارات والمستمعون القدامى ما زالوا يُحسبون في القاعدة لكن لا يظهرون)
// آخر قراءة تُحفظ على الجهاز وتظهر فورًا، حتى دون اتصال، ثم تتحدّث عند وصول الجديد
const STATS_CACHE_KEY = 'statsCache';
const COMMUNITY_SORT_KEY = 'communitySort';
const INTRO_NEVER_KEY = 'introNever';
const INTRO_DAY_KEY = 'introClosedDay';
const NUDGE_KEY = 'nameNudgeClosedAt';
const NUDGE_AFTER_SEC = 20 * 60;
const NUDGE_AGAIN_MS = 7 * 24 * 3600 * 1000;
function TotalStats() {
  const [stats, setStats] = useState(() => {
    try {
      const c = JSON.parse(storage.get(STATS_CACHE_KEY) || 'null');
      if (c && typeof c.subscribers === 'number') return c;
    } catch (e) {}
    return { subscribers: 0, listen_seconds: 0 };
  });
  useEffect(() => {
    const ref = database.ref('/stats');
    const l = ref.on('value', snap => {
      const d = snap.val();
      if (!d) return;
      const next = { subscribers: d.subscribers || 0, listen_seconds: d.listen_seconds || 0 };
      setStats(next);
      storage.set(STATS_CACHE_KEY, JSON.stringify(next));
    });
    return () => ref.off('value', l);
  }, []);
  const subs = useCountUp(stats.subscribers);
  const secs = useCountUp(stats.listen_seconds);
  // كبسولة واحدة صغيرة: «17 مشتركًا · 38 ساعة»
  return html`<div className="chip stats">
    <span><b>${fmtCount(subs)}</b> <small>${t('subscribersStat')}</small></span>
    <span className="stats-dot" aria-hidden="true">·</span>
    ${stats.listen_seconds < 3600
      ? html`<span><b>${fmtCount(secs / 60)}</b> <small>${t('statMinutesShort')}</small></span>`
      : html`<span><b>${fmtCount(secs / 3600)}</b> <small>${t('statHoursShort')}</small></span>`}
  </div>`;
}

// ساعات الاستماع العامة: يُجمع الوقت ويُرسل كل دقيقة، وبحد أقصى 120 ثانية في المرة (حسب قواعد Firebase)
const listenStats = (() => {
  let pending = 0;
  const flush = () => {
    const sec = Math.min(120, Math.floor(pending));
    if (sec < 1 || !navigator.onLine) return;
    pending -= sec;
    database.ref('/stats/listen_seconds').set(firebase.database.ServerValue.increment(sec))
      .catch(() => { pending += sec; });
    database.ref('/wk/' + weekKey() + '/s').set(firebase.database.ServerValue.increment(sec)).catch(() => {});
  };
  setInterval(flush, 60000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  return { add(sec) { if (sec > 0) pending += sec; } };
})();

// =====================
// الأسبوع (يبدأ السبت): لكل مستمع شريحة استماع، وتُعدّ في /wk/{الأسبوع}/h بلا أي هوية، فيعرف كل جهاز
// نسبته بين المستمعين من 7 أرقام فقط. و/wk/{الأسبوع}/s ساعات المجتمع كله هذا الأسبوع
// =====================
const weekKey = (d = new Date()) => {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - ((x.getDay() + 1) % 7));
  return dayKey(x);
};
const WEEK_BUCKETS = [60, 900, 1800, 3600, 7200, 14400, 28800];   // بداية كل شريحة بالثواني
const bucketOf = (sec) => WEEK_BUCKETS.reduce((k, v, i) => (sec >= v ? i : k), -1);
const weekly = (() => {
  const KEY = 'weekBucket';
  const listeners = new Set();
  let hist = null;
  const notify = () => listeners.forEach(fn => fn());
  const mySec = () => progress.stats(weekKey(), dayKey()).total;
  let busy = false;
  async function sync() {
    if (busy || !navigator.onLine) return;
    const wk = weekKey();
    const b = bucketOf(mySec());
    let st = storage.getJSON(KEY);
    if (!st || st.wk !== wk) st = { wk, b: -1 };
    if (b < 0 || b === st.b) return;
    busy = true;
    const base = database.ref('/wk/' + wk + '/h/');
    try {
      await withTimeout(base.child('b' + b).transaction(v => (v || 0) + 1));
      if (st.b >= 0) base.child('b' + st.b).transaction(v => (v > 0 ? v - 1 : undefined)).catch(() => {});
      storage.setJSON(KEY, { wk, b });
      load();
    } catch (e) {}
    finally { busy = false; }
  }
  async function load() {
    try {
      hist = (await withTimeout(database.ref('/wk/' + weekKey() + '/h').once('value'))).val() || {};
      notify();
    } catch (e) {}
  }
  // نسبة من استمع أقل منك هذا الأسبوع؛ تظهر فقط إن كانت 50% فأكثر وفي الأسبوع 5 مستمعين على الأقل
  function better() {
    const b = bucketOf(mySec());
    if (!hist || b < 0) return null;
    const counts = WEEK_BUCKETS.map((_, i) => Math.max(0, Number(hist['b' + i]) || 0));
    const total = counts.reduce((a, c) => a + c, 0);
    if (total < 5) return null;
    const below = counts.slice(0, b).reduce((a, c) => a + c, 0);
    const pct = Math.floor(below / total * 10) * 10;
    return pct >= 50 ? pct : null;
  }
  let timer = null;
  progress.subscribe(() => { clearTimeout(timer); timer = setTimeout(sync, 30000); });
  setTimeout(() => { sync(); load(); }, 5000);
  setInterval(load, 10 * 60 * 1000);
  return { better, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
})();
function useWeeklyVersion() {
  const [, setV] = useState(0);
  useEffect(() => weekly.subscribe(() => setV(v => v + 1)), []);
}
// ساعات المجتمع هذا الأسبوع
function CommunityWeek() {
  const [sec, setSec] = useState(null);
  useEffect(() => {
    const ref = database.ref('/wk/' + weekKey() + '/s');
    const cb = ref.on('value', snap => setSec(snap.val() || 0), () => {});
    return () => ref.off('value', cb);
  }, []);
  const shown = useCountUp(sec >= 3600 ? sec : 0);
  if (!sec || sec < 3600) return null;
  return html`<p className="community-week"><${Icon} name="chat" size=${14} />${t('communityWeek', { n: fmtCount(Math.max(3600, shown) / 3600) })}</p>`;
}

function FacebookLink() {
  return html`<a className="icon-btn" href="https://www.facebook.com/groups/1594701261071238"
      target="_blank" rel="noopener noreferrer" aria-label=${t('facebook')} title=${t('facebook')}>
    <svg width="20" height="20" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path fillRule="evenodd" d="M22 12c0-5.523-4.477-10-10-10S2 6.477 2 12c0 4.991 3.657 9.128 8.438 9.878v-6.987h-2.54V12h2.54V9.797c0-2.506 1.492-3.89 3.777-3.89 1.094 0 2.238.195 2.238.195v2.46h-1.26c-1.243 0-1.63.771-1.63 1.562V12h2.773l-.443 2.89h-2.33v6.988C18.343 21.128 22 16.991 22 12z" clipRule="evenodd"/>
    </svg>
  </a>`;
}

// إغلاق نافذة أو قائمة مفتوحة بالضغط خارجها: الضغطة الأولى تغلقها فقط، ولا تصل إلى ما تحتها
// (تُلتقط قبل وصولها إلى أي زر في الصفحة، ويُمنع معها التركيز على حقول الكتابة)
function useDismiss(open, ref, close) {
  useEffect(() => {
    if (!open) return;
    const guard = (e) => {
      if (ref.current && ref.current.contains(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.type === 'click') close();
    };
    document.addEventListener('mousedown', guard, true);
    document.addEventListener('click', guard, true);
    return () => { document.removeEventListener('mousedown', guard, true); document.removeEventListener('click', guard, true); };
  }, [open]);
}

// نافذة صغيرة تظهر عند الضغط على زر، بدل أن يشغل محتواها مساحة في الصفحة
// يُحسب مكانها لتبقى دائمًا داخل الشاشة، وتُغلق بالضغط خارجها أو بالتمرير
// keepOpen: الضغط داخلها لا يغلقها (لمحتوى فيه أزرار تتغير حالتها)
function Popover({ label, btnClass, wrapClass, button, children, keepOpen, btnProps, popWidth }) {
  const [pos, setPos] = useState(null);
  const btnRef = useRef(null);
  const popRef = useRef(null);
  useEffect(() => {
    if (!pos) return;
    const close = () => setPos(null);
    // الضغط داخلها يغلقها بعد أن يعمل الزر المضغوط، إلا مع keepOpen
    const id = setTimeout(() => {
      if (!keepOpen) document.addEventListener('click', close);
      window.addEventListener('scroll', close, { passive: true });
    }, 0);
    return () => { clearTimeout(id); document.removeEventListener('click', close); window.removeEventListener('scroll', close); };
  }, [pos]);
  useDismiss(!!pos, popRef, () => setPos(null));
  const openTip = (e) => {
    e.stopPropagation();
    if (pos) return setPos(null);
    const r = btnRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const w = Math.min(popWidth || 260, vw - 32);
    const left = Math.max(16, Math.min(vw - 16 - w, r.left + r.width / 2 - w / 2));
    setPos({ top: r.bottom + 8, left, width: w });
  };
  return html`<span className=${'info' + (wrapClass ? ' ' + wrapClass : '')}>
    <button ref=${btnRef} className=${btnClass} aria-label=${label} aria-expanded=${!!pos} onClick=${openTip} ...${btnProps || {}}>${button}</button>
    ${pos && html`<span ref=${popRef} className="info-pop" role=${keepOpen ? 'dialog' : 'tooltip'} aria-label=${label} style=${pos}>${children}</span>`}
  </span>`;
}

function InfoTip({ label, text, children }) {
  return html`<${Popover} label=${label} btnClass="info-btn" button="i">${text}${children}<//>`;
}

function MiniBar({ value }) {
  return html`<div className="bar"><div className="fill" style=${{ width: Math.min(100, value) + '%' }}></div></div>`;
}

// شريط الأجزاء المسموعة في قائمة الكورس
function HeardBar({ id, round }) {
  const segs = round ? progress.roundSegments(id) : progress.segments(id);
  const style = round ? { '--lv': LVL_COLORS[Math.min(LVL_MAX, progress.rounds(id) + 1)] } : null;
  return html`<div className=${'bar heard-bar' + (round ? ' heard-round' : '')} style=${style}>
    ${segs.map(([a, b], i) => html`<span key=${i} className="heard-seg"
      style=${{ insetInlineStart: a + '%', width: Math.max(0.6, b - a) + '%' }}></span>`)}
  </div>`;
}

// شريط التشغيل في صفحة اللقاء: شريط واحد يجمع
// موضع الاستماع، والأجزاء المسموعة سابقًا، وأماكن التعليقات
// plain: للنسخة السريعة، بلا أجزاء مسموعة ولا علامات. noteMarks: أماكن ملاحظات المستخدم
function SeekBar({ id, value, duration, marks, noteMarks, searchMarks, plain, onInput, onCommit }) {
  // اللقاء المكتمل: تظهر أجزاء جولته الحالية بلون المرتبة التالية، لا السماع الأول الممتلئ كله
  const round = !plain && progress.isDone(id);
  const segs = plain ? [] : round ? progress.roundSegments(id) : progress.segments(id);
  const pos = Math.min(100, (value / duration) * 100 || 0);
  return html`<div className=${'seekbar' + (round ? ' sb-in-round' : '')}
      style=${round ? { '--lv': LVL_COLORS[Math.min(LVL_MAX, progress.rounds(id) + 1)] } : null}>
    <div className="sb-marks" aria-hidden="true">
      ${(marks || []).map((s, i) => html`<span key=${i} className="sb-mark"
        style=${{ insetInlineStart: Math.min(100, s / duration * 100) + '%' }}></span>`)}
      ${(noteMarks || []).map((s, i) => html`<span key=${'n' + i} className="sb-mark sb-mark-note"
        style=${{ insetInlineStart: Math.min(100, s / duration * 100) + '%' }}></span>`)}
      ${(searchMarks || []).map((s, i) => html`<span key=${'q' + i} className="sb-mark sb-mark-q"
        style=${{ insetInlineStart: Math.min(100, s / duration * 100) + '%' }}></span>`)}
    </div>
    <div className="sb-track" aria-hidden="true">
      ${segs.map(([a, b], i) => html`<span key=${i} className="sb-heard"
        style=${{ insetInlineStart: a + '%', width: Math.max(0.6, b - a) + '%' }}></span>`)}
      <span className="sb-played" style=${{ width: pos + '%' }}></span>
    </div>
    <span className="sb-thumb" style=${{ insetInlineStart: pos + '%' }} aria-hidden="true"></span>
    <input type="range" min="0" max=${duration} step="1" value=${Math.floor(value)} aria-label=${t('seek')}
      onInput=${e => onInput(parseFloat(e.target.value))}
      onChange=${e => onInput(parseFloat(e.target.value))}
      onMouseUp=${onCommit} onTouchEnd=${onCommit} onKeyUp=${onCommit} onBlur=${onCommit} />
  </div>`;
}

// =====================
// التعليقات
// =====================
// قائمة فارغة مميزة تعني «لم يصل شيء بعد»، فيظهر هيكل التحميل بدل «لا توجد تعليقات»
const LOADING_LIST = Object.freeze([]);
function Skeleton({ rows = 3 }) {
  return html`<ul className="skel-list" aria-busy="true" aria-label=${t('statusLoading')}>
    ${Array.from({ length: rows }, (_, i) => html`<li key=${i} className="skel-item">
      <span className="skel skel-name"></span><span className="skel skel-line"></span><span className="skel skel-line short"></span>
    </li>`)}
  </ul>`;
}
function useComments(lid) {
  const [list, setList] = useState(() => (lid ? LOADING_LIST : []));
  useEffect(() => {
    setList(lid ? LOADING_LIST : []);
    if (!lid) return;
    return commentsApi.subscribe(lid, setList);
  }, [lid]);
  return list;
}

// أحدث التعليقات من كل اللقاءات، لمعرفة الجديد منها
function useRecentFeed(limit) {
  const [list, setList] = useState(LOADING_LIST);
  useEffect(() => commentsApi.subscribeRecent(limit, setList), [limit]);
  return list;
}

function useCommentCounts() {
  const [counts, setCounts] = useState({});
  useEffect(() => commentsApi.subscribeCounts(setCounts), []);
  return counts;
}

// وقت التعليق كما في التطبيقات الكبيرة: «الآن»، «منذ 5 دقائق»، «منذ 3 ساعات» في اليوم نفسه،
// ثم «أمس 9:15 م»، ثم «12 نوفمبر، 9:15 م»، ومن سنة سابقة «12 نوفمبر 2025»
const relTime = (() => {
  const mk = (opts) => { try { return new Intl.DateTimeFormat('ar-u-nu-latn', opts); } catch (e) { return null; } };
  let rtf = null;
  try { rtf = new Intl.RelativeTimeFormat('ar-u-nu-latn', { numeric: 'auto' }); } catch (e) {}
  const fTime = mk({ hour: 'numeric', minute: '2-digit' });
  const fDay = mk({ day: 'numeric', month: 'long' });
  const fYear = mk({ day: 'numeric', month: 'long', year: 'numeric' });
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return (ts) => {
    if (!ts || !fTime) return '';
    const now = new Date(serverNow());
    const diff = Math.max(0, now.getTime() - ts);
    const d = new Date(ts);
    if (diff < 60000) return t('justNow');
    const today = startOfDay(now);
    if (ts >= today && rtf) {
      return diff < 3600000 ? rtf.format(-Math.floor(diff / 60000), 'minute') : rtf.format(-Math.floor(diff / 3600000), 'hour');
    }
    if (ts >= today - 86400000) return t('yesterdayAt', { t: fTime.format(d) });
    if (d.getFullYear() === now.getFullYear()) return t('dateAt', { d: fDay.format(d), t: fTime.format(d) });
    return fYear.format(d);
  };
})();

function useSilencesVersion() {
  const [v, setV] = useState(0);
  useEffect(() => silences.subscribe(() => setV(x => x + 1)), []);
  return v;
}

function useStaffVersion() {
  const [v, setV] = useState(0);
  useEffect(() => staff.subscribe(() => setV(x => x + 1)), []);
  return v;
}

// =====================
// شارة المرتبة بجانب الاسم: ورقة خضراء لمن أكمل الأساسيات، ودائرة ذهبية برقم مرات إكمال الكورس كله،
// وتمتلئ ذهبًا عند الخامسة. الضغط عليها يبيّن معناها
// =====================
// العدد مع «مرة»: مرة واحدة، مرتين، 3 إلى 10 مرات، 11 مرة فأكثر
const timesText = (n) => t(n === 1 ? 'timesOne' : n === 2 ? 'timesTwo' : n <= 10 ? 'timesMany' : 'timesLots', { n });
const badgeLabel = (l) => (l === 0 ? t('badgeCore') : t('badgeLevel', { times: timesText(l) }));
function useBadgesVersion() {
  const [, setV] = useState(0);
  useEffect(() => badges.subscribe(() => setV(v => v + 1)), []);
}
// لكل مرتبة لون معدني خاص يزداد دفئًا كلما ارتفعت، وأعلاها ذهبي يلمع؛ وبلا مرتبة: أبيض
// -1 بلا مرتبة، 0 الأساسيات، 1..3 عدد مرات إكمال الكورس (3 هي القمة، ومن سجّل 4 أو 5 قبلها يظهر 3)
const LVL_MAX = progress.MAX_LEVEL;
const LVL_COLORS = ['#A8C99B', '#5DCAA5', '#85B7EB', '#F5C94D'];
const lvlKey = (l) => (l == null || l < 0 ? 'x' : String(Math.min(LVL_MAX, l)));
const lvlCls = (l) => 'lvl-badge lvl-' + lvlKey(l);
const lvlFace = (l, size) => (l == null || l < 0 ? '' : l === 0 ? html`<${Icon} name="leaf" size=${size} />` : html`<bdi>${Math.min(LVL_MAX, l)}</bdi>`);
function MaxFace() {
  return html`<span className="max-face"><${Icon} name="crown" size=${14} /><bdi>${LVL_MAX}</bdi></span>`;
}

// =====================
// الجولات: كل لقاء يكتمل تبدأ جولته التالية فورًا، والكورس كله يدخل جولته الثانية بعد إكمال لقاءاته كلها
// لون الجولة هو معدن المرتبة التي تقرّب إليها
// =====================
const lapName = (n) => t('lapName', { o: t('ordinals').split('|')[n - 1] || String(n) });
// العنوان الكامل يبقى في صفحة اللقاء
const listTitle = (id) => LECTURE_BY_ID[id].title.replace(/^الكورس الأساسي لقاء\s*(\d+)\s*[,،]?\s*/, (m, n) => t('coreShort', { n }) + ' ');
function playContinue(player, id) {
  // اللقاء الموقوف في الشريط يكمل من مكانه، وغيره من موضع البدء (progress.startAt)
  const mine = player.mode === 'lecture' && player.lectureId === id && player.variant === 'normal';
  if (!mine) progress.setPosition(id, progress.startAt(id));
  else if (!progress.position(id)) player.seekLecture(id, progress.startAt(id));
  player.playLecture(id);
}
// حلقة اللقاء المكتمل: في وسطها علامة الإكمال أو عدد مراته بمعدن مرتبته،
// وحولها تمتلئ الجولة الحالية بلون المرتبة التالية
function LectureRing({ id, size = 30 }) {
  const k = progress.rounds(id);
  if (!k) return null;
  const rp = progress.roundPct(id);
  const R = 15.5, C = 2 * Math.PI * R;
  const label = (k === 1 ? t('lectureDone') : t('doneTimesLabel', { times: timesText(k) }))
    + (rp > 0 ? ' · ' + t('roundOf', { lap: lapName(k + 1) }) + ' ' + rp + '%' : '');
  return html`<span className="lec-ring" role="img" aria-label=${label} title=${label}
      style=${{ '--lv': LVL_COLORS[Math.min(LVL_MAX, k + 1)], width: size + 'px', height: size + 'px' }}>
    <svg viewBox="0 0 36 36" aria-hidden="true">
      <circle cx="18" cy="18" r=${R} className="lr-track" />
      ${rp > 0 && html`<circle cx="18" cy="18" r=${R} className="lr-fill" strokeDasharray=${C}
        strokeDashoffset=${C * (1 - rp / 100)} transform="rotate(-90 18 18)" />`}
    </svg>
    ${k === 1 ? html`<span className="lr-core lr-done"><${Icon} name="check" size=${Math.round(size * 0.4)} /></span>`
      : html`<span className=${'lr-core lvl-badge lvl-' + Math.min(LVL_MAX, k)}><bdi>${k}</bdi></span>`}
  </span>`;
}
function LevelBadge({ level }) {
  // توقيت لمعان مختلف لكل شارة ذهبية، فلا تلمع كلها معًا
  const sd = useMemo(() => ({ '--sd': (-Math.random() * 4).toFixed(2) + 's' }), []);
  if (level == null || level < 0) return null;
  return html`<${Popover} label=${badgeLabel(level)} wrapClass="lvl-wrap" btnClass=${lvlCls(level)}
    btnProps=${level >= LVL_MAX ? { style: sd } : null} button=${lvlFace(level, 11)}>${badgeLabel(level)}<//>`;
}

// اسم صاحب التعليق: الاسم المميز بعلامة، أو «أخ ...»
// الاسم الظاهر: اسم المشرف، أو اللقب (افتراضيًا «أخ») ثم الرقم
// الاسم من جدول الأسماء حسب الرقم، ثم الاسم القديم المكتوب في التعليق إن وُجد
const authorName = (n, a, pf) => (a && staff.nameOf(a)) || t('nickName', { p: titles.get(n) || pf || t('nickPrefix'), n });
function CommentAuthor({ c, toMe }) {
  const special = c.a && staff.nameOf(c.a);
  const gold = !special && typeof c.b === 'number' && c.b >= LVL_MAX;
  return html`<b className=${special ? 'staff-name' : gold ? 'name-gold' : ''}>
    ${special ? html`<span className="staff-check" aria-hidden="true"><${Icon} name="check" size=${11} /></span>` : ''}${authorName(c.n, c.a, c.pf)}
    ${!special && typeof c.b === 'number' && html`<${LevelBadge} level=${c.b} />`}
    ${toMe ? html`<span className="to-me">${t('repliedToYou')}</span>` : ''}
  </b>`;
}

// فتح لقاء مذكور في تعليق: مع وقت يبدأ منه، وبدونه تُفتح صفحته فقط
let mentionPlayer = null;
function openMention(lid, sec) {
  if (sec != null && mentionPlayer) {
    progress.setPosition(lid, sec);
    mentionPlayer.playLecture(lid);
  }
  go('#/lecture/' + lid);
}

// النص الطويل (أكثر من 5 أسطر) يُطوى ويظهر تحته «عرض المزيد»
function CommentText({ text, maxSec, onTime, replyTo, clamp = true }) {
  const parts = splitRich(text, maxSec);
  const ref = useRef(null);
  const [long, setLong] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!clamp || expanded || !el) return;
    const check = () => setLong(el.scrollHeight > el.clientHeight + 2);
    check();
    const id = setTimeout(check, 300);   // بعد تحميل الخط
    return () => clearTimeout(id);
  }, [text, clamp, expanded]);
  return html`<${React.Fragment}>
    ${replyTo && html`<div className="c-reply-to">${t('replyTo')} <bdi>${replyTo}</bdi></div>`}
    <p ref=${ref} className=${'c-text' + (clamp && !expanded ? ' clamped' : '')}>
      ${parts.map((p, i) => p.lid
        ? html`<button key=${i} className="time-chip mention-chip" onClick=${(e) => { e.stopPropagation(); openMention(p.lid, p.time); }}
            aria-label=${t('openMention', { t: p.text })}><${Icon} name="play" size=${10} /><span>${p.text}</span></button>`
        : p.time != null && onTime
        ? html`<button key=${i} className="time-chip" dir="ltr" onClick=${(e) => { e.stopPropagation(); onTime(p.time); }}
            aria-label=${t('jumpTo', { t: p.text })}>${p.text}</button>`
        : html`<span key=${i}>${p.text}</span>`)}
    </p>
    ${clamp && long && !expanded && html`<button className="more-btn" onClick=${(e) => { e.stopPropagation(); setExpanded(true); }}>${t('showMore')}</button>`}
  <//>`;
}

// اختيار لقاء ووقت اختياري، ثم إدراجه في التعليق كنص مقروء
// الحالة محفوظة في النموذج، حتى يُضاف الاختيار تلقائيًا عند الإرسال دون ضغط «إضافة»
// يعيد نص الذكر، أو null إذا كان الوقت غير صحيح
function mentionFromPick(pick) {
  let sec = null;
  if (pick.time.trim()) {
    sec = parseLooseTime(pick.time);
    if (sec == null || sec > LECTURE_BY_ID[pick.id].normal) return null;
  }
  return mentionText(pick.id, sec);
}

function MentionPicker({ pick, setPick, onInsert, onClose }) {
  const { id, time, bad } = pick;
  const setId = (v) => setPick(p => ({ ...p, id: v }));
  const setTime = (v) => setPick(p => ({ ...p, time: v }));
  const setBad = (v) => setPick(p => ({ ...p, bad: v }));
  const insert = () => {
    const s = mentionFromPick(pick);
    if (s == null) return setBad(true);
    onInsert(s);
  };
  return html`<div className="mention-pick">
    <label><small>${t('mentionPick')}</small>
      <select value=${id} onChange=${e => setId(e.target.value)}>
        ${LECTURES.map(l => html`<option key=${l.id} value=${l.id}>${l.title}</option>`)}
      </select>
    </label>
    <label><small>${t('mentionTime')}</small>
      <input value=${time} dir="ltr" inputMode="text" autoComplete="off" placeholder=${t('mentionTimeHint')}
        onInput=${e => { setTime(e.target.value); setBad(false); }} />
    </label>
    ${bad && html`<p className="form-error">${t('mentionBadTime')}</p>`}
    <div className="c-actions">
      <button type="button" className="small-btn" onClick=${insert}>${t('mentionInsert')}</button>
      <button type="button" className="link-btn muted" onClick=${onClose}>${t('cancel')}</button>
    </div>
  </div>`;
}

// نموذج كتابة تعليق أو رد
function CommentForm({ lid, parent, getTime, onDone, onCancel, compact, placeholder, submitLabel, autoFocus, learned }) {
  const [text, setText] = useState('');
  // «ما تعلّمتُه اليوم»: يُحدَّد مسبقًا عند الفتح من زر المشغّل، والضغط على ✕ يجعله تعليقًا عاديًا
  const [lt, setLt] = useState(!!learned && !parent);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [sent, setSent] = useState(false);
  // pick: اختيار «أضف لقاء» ما دامت القائمة مفتوحة
  const newPick = () => ({ id: LECTURE_BY_ID[lid] ? lid : LECTURES[0].id, time: '', bad: false });
  const [pick, setPick] = useState(null);
  const withTime = !!getTime && maxSecOf(lid) > 0;
  // نوع «ما تعلّمتُه اليوم» متاح لتعليقات اللقاءات الرئيسية فقط، لا للردود ولا للمجتمع
  const canLearn = !parent && lid !== GENERAL_ID;

  const joinText = (v, s) => ((v && !/\s$/.test(v) ? v + ' ' : v) + s + ' ').slice(0, COMMENT_MAX);
  const append = (s) => setText(v => joinText(v, s));
  const addTime = () => append(fmtTime(getTime()));

  const submit = async (e) => {
    e.preventDefault();
    // القائمة مفتوحة ولم يُضغط «إضافة»: يُضاف الاختيار إلى النص قبل الإرسال
    let body = text;
    if (pick) {
      const s = mentionFromPick(pick);
      if (s == null) return setPick(p => ({ ...p, bad: true }));
      body = joinText(text, s);
    }
    setBusy(true); setError(null); setSent(false);
    const res = await commentsApi.add(lid, body, parent, { learned: lt });
    setBusy(false);
    if (res.error) {
      setText(body); setPick(null);
      setError(t(res.error, { s: Math.ceil(commentsApi.cooldownLeft() / 1000) }));
    } else { setText(''); setPick(null); setSent(true); if (onDone) onDone(); }
  };

  return html`<form className=${'c-form' + (compact ? ' reply-form' : '')} onSubmit=${submit}>
    ${!compact && html`<div className="c-as">${t('commentAs')} <b>${staff.isStaff ? staff.name : authorName(account.nick, null, null)}</b></div>`}
    ${canLearn && (lt ? html`<span className="type-chip">${t('learnedTitle')}
      <button type="button" className="type-chip-x" onClick=${() => setLt(false)} aria-label=${t('cancel')}>✕</button>
    </span>` : html`<button type="button" className="type-chip type-chip-off" aria-pressed="false" onClick=${() => setLt(true)}>${t('learnedTitle')}</button>`)}
    <textarea value=${text} maxLength=${COMMENT_MAX} rows=${compact ? 2 : 3} className=${lt ? 'learn-ta' : ''}
      placeholder=${lt ? t('learnedPlaceholder') : placeholder || (compact ? t('replyPlaceholder', { name: authorName(parent.n, parent.a, parent.pf) }) : (withTime ? t('commentPlaceholder') : t('commentPlaceholderGeneral')))}
      autoFocus=${!!autoFocus}
      aria-label=${t('commentPlaceholderGeneral')}
      onInput=${e => { setText(e.target.value); setSent(false); }}></textarea>
    <div className="c-tools">
      <span className="hint">${text.length}/${COMMENT_MAX}</span>
      <span className="c-tool-links">
        ${withTime && html`<button type="button" className="link-btn" onClick=${addTime}>${t('addCurrentTime')}</button>`}
        <button type="button" className="link-btn" onClick=${() => setPick(p => (p ? null : newPick()))} aria-expanded=${!!pick}>${t('addLecture')}</button>
      </span>
    </div>
    ${pick && html`<${MentionPicker} pick=${pick} setPick=${setPick}
      onInsert=${(s) => { append(s); setPick(null); setSent(false); }} onClose=${() => setPick(null)} />`}
    ${error && html`<p className="form-error">${error}</p>`}
    ${sent && !compact && html`<p className="c-sent">${t('commentSent')}</p>`}
    <div className="c-actions">
      <button className=${'small-btn c-send' + (lt ? ' learn-send' : '')} type="submit" disabled=${busy || (!text.trim() && !pick)}>
        ${busy ? t('pleaseWait') : (submitLabel || (compact ? t('sendReply') : t('sendComment')))}
      </button>
      ${onCancel && html`<button type="button" className="link-btn muted" onClick=${onCancel}>${t('cancel')}</button>`}
    </div>
  </form>`;
}

// صندوق التعليقات بمستويين: تعليق ثم ردود عليه
// مطويّ افتراضيًا حتى تبقى الصفحة نظيفة
// قائمة ⋯ على التعليق، موحّدة في تعليقات اللقاءات والمجتمع:
// صاحب التعليق خلال المهلة: تعديل وحذف. غيره: إبلاغ. المشرف: تجاهل البلاغات وحذف
// replies: الردود على التعليق (تُحذف معه). reports: شجرة البلاغات
function CommentMenu({ c, lid, replies, reports, onEdit, onNotice }) {
  // pos: مكان القائمة على الشاشة نفسها (لا داخل صندوق التعليقات الذي يقصّ ما يخرج عن حوافه)، أو null وهي مغلقة
  const [pos, setPos] = useState(null);
  const open = !!pos;
  const setOpen = (v) => { if (!v) setPos(null); };
  const [busy, setBusy] = useState(false);
  const boxRef = useRef(null);
  const btnRef = useRef(null);
  useEffect(() => {
    if (!open) return;
    const away = () => setPos(null);
    window.addEventListener('scroll', away, { passive: true });
    window.addEventListener('resize', away);
    return () => { window.removeEventListener('scroll', away); window.removeEventListener('resize', away); };
  }, [open]);
  useDismiss(open, boxRef, () => setPos(null));
  // تُفتح تحت الزر، وإن لم تتسع المساحة أسفله (آخر تعليق في الصفحة) تُفتح فوقه
  const toggle = (count) => {
    if (open) return setPos(null);
    const r = btnRef.current.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    // قائمة صاحب التعليق أعرض قليلًا وتحمل ملاحظة المهلة أسفل الخيارين
    const width = own ? 176 : 150, height = count * 40 + 14 + (own ? 50 : 0);
    const left = Math.max(8, Math.min(r.left, vw - width - 8));
    const below = vh - r.bottom - 96;          // يُترك مكان المشغّل الصغير أسفل الشاشة
    setPos(below >= height || r.top < height + 8
      ? { left, top: r.bottom + 4, width }
      : { left, bottom: vh - r.top + 4, width });
  };

  const own = canModifyOwn(c);
  const me = reactions.mine();
  const node = reports[c.id];
  const reportCount = reactions.count(node);
  const reported = !!(me && node && node[me]);
  const rs = replies || [];

  const report = async () => {
    setOpen(false);
    if (!navigator.onLine) return onNotice(t('needOnline'));
    const ok = await reactions.report(c.id, lid);
    onNotice(ok ? t('reportSent') : t('saveFailed'));
  };
  const del = async () => {
    setOpen(false);
    if (busy) return;
    if (!window.confirm(rs.length ? t('deleteOwnWithReplies', { n: rs.length }) : t('deleteOwnConfirm'))) return;
    setBusy(true);
    // المشرف يحذف بصلاحيته في أي وقت، وصاحب التعليق بصلاحية المهلة
    const r = staff.isMod ? await commentsApi.remove(lid, c, rs) : await commentsApi.removeOwn(lid, c, rs);
    setBusy(false);
    if (r.error) onNotice(t(r.error === 'commentFailed' ? 'deleteFailed' : r.error));
  };

  const items = [];
  if (own) items.push(html`<button key="e" className="menu-item" onClick=${() => { setOpen(false); onEdit(c); }}>${t('edit')}</button>`);
  if (account.loggedIn && !isMine(c) && !c.a) items.push(reported
    ? html`<span key="r" className="menu-item muted">${t('reported')}</span>`
    : html`<button key="r" className="menu-item" onClick=${report}>${t('reportPost')}</button>`);
  if (staff.isMod && c.lt && !c.p) items.push(html`<button key="l" className="menu-item" onClick=${async () => {
    setOpen(false);
    const r = await commentsApi.removeLearned(lid, c);
    if (r.error) onNotice(t(r.error));
  }}>${t('learnedRemove')}</button>`);
  if (staff.isMod && reportCount > 0) items.push(html`<button key="s" className="menu-item" onClick=${() => { setOpen(false); reactions.clearReports(c.id); }}>${t('ignoreReports')}</button>`);
  if (own || staff.isMod) items.push(html`<button key="d" className="menu-item danger" onClick=${del}>${t('delete')}</button>`);
  if (!items.length) return null;
  return html`<span className="post-menu" ref=${boxRef}>
    <button ref=${btnRef} className="dots-btn" disabled=${busy} onClick=${() => toggle(items.length)} aria-label=${t('moreOptions')} aria-expanded=${open}>
      <${Icon} name="dots" size=${18} />
    </button>
    ${open && html`<span className="menu-pop menu-fixed" role="menu" style=${pos}>
      ${items}
      ${own && html`<span className="menu-note">${t('ownWindowNote')}</span>`}
    </span>`}
  </span>`;
}

// تعديل نص تعليق في مكانه
function CommentEdit({ lid, c, onDone }) {
  const [text, setText] = useState(c.t);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const save = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError(null);
    const r = await commentsApi.edit(lid, c, text);
    setBusy(false);
    if (r.error) return setError(r.error);
    onDone();
  };
  return html`<form className="c-form c-edit" onSubmit=${save}>
    <textarea value=${text} maxLength=${COMMENT_MAX} rows="3" autoFocus aria-label=${t('edit')}
      onInput=${e => { setText(e.target.value); setError(null); }}></textarea>
    ${error && html`<p className="form-error">${t(error)}</p>`}
    <div className="c-actions">
      <button className="small-btn c-send" type="submit" disabled=${busy || !text.trim()}>${busy ? t('pleaseWait') : t('save')}</button>
      <button type="button" className="link-btn muted" onClick=${onDone}>${t('cancel')}</button>
    </div>
  </form>`;
}

// وقت التعليق، ومعه «معدّل» إن عدّله صاحبه
const commentWhen = (c) => relTime(c.ts) + (c.ed ? ' · ' + t('edited') : '');

function CommentsBox({ lid, list, getTime, onTime, startOpen, title, embedded, learnReq }) {
  useAccountVersion();
  const focus = pendingFocus && pendingFocus.lid === lid ? pendingFocus.cid : null;
  const [openState, setOpen] = useState(!!startOpen || !!focus);
  const open = embedded || openState;
  const [sort, setSort] = useState('new');
  const [replyFor, setReplyFor] = useState(null);
  const [expanded, setExpanded] = useState(() => (focus ? { [focus]: true } : {}));
  const [highlight, setHighlight] = useState(focus);
  const maxSec = maxSecOf(lid);
  useStaffVersion();
  const canWrite = commentsApi.canWrite();
  useProgressVersion();

  // الجديد يُحسب مرة عند فتح الصندوق، ثم يُعلَّم كمقروء
  const [seenBase, setSeenBase] = useState(null);
  const unread = list.filter(c => isNewComment(c, lid)).length;
  useEffect(() => {
    if (!open || !list.length) return;
    if (seenBase == null) {
      setSeenBase(progress.seenAt(lid));
      // فتح الردود التي فيها رد جديد على المستخدم
      const ex = {};
      list.forEach(c => { if (c.p && isReplyToMe(c, lid)) ex[c.p] = true; });
      if (Object.keys(ex).length) setExpanded(x => ({ ...x, ...ex }));
    }
    progress.markSeen(lid, maxTs(list));
  }, [open, list, lid]);
  const wasNew = (c) => seenBase != null && (c.ts || 0) > seenBase && !isMine(c);
  const toMe = (c) => wasNew(c) && ((account.nick && c.r === account.nick) || (staff.uid && c.ra === staff.uid));

  // قائمة ⋯ : تعديل وحذف لصاحب التعليق خلال المهلة، وإبلاغ لغيره، وحذف للمشرف
  const reports = useReactionTree(reactions.watchReports);
  const [editing, setEditing] = useState(null);
  const [notice, setNotice] = useState(null);
  const flash = (msg) => { setNotice(msg); setTimeout(() => setNotice(null), 3500); };
  // القلوب: قلوب هذا اللقاء فقط، ولا يظهر من ضغطها
  const [hearts, setHearts] = useState({});
  useEffect(() => reactions.watchLectureHearts(lid, setHearts), [lid]);
  const me = reactions.mine();
  const myHeart = (id) => !!(me && hearts[id] && hearts[id][me]);
  const toggleHeart = async (id) => {
    if (!account.loggedIn) return go('#/account');
    if (!navigator.onLine) return flash(t('needOnline'));
    const ok = await reactions.setHeart(id, !myHeart(id), lid);
    if (ok === false) flash(t('saveFailed'));
  };
  // خانة الكتابة مطوية خلف زر «اكتب تعليقًا» حتى تظهر التعليقات مباشرة
  const [composing, setComposing] = useState(false);
  // زر «ما الذي تعلّمتَه اليوم؟» في المشغّل يفتح الخانة ونوع «ما تعلّمتُه اليوم» محدد
  const [learnPreset, setLearnPreset] = useState(!!learnReq);
  const formRef = useRef(null);
  useEffect(() => {
    if (!learnReq) return;
    setComposing(true); setLearnPreset(true);
    const id = setTimeout(() => { if (formRef.current) formRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 350);
    return () => clearTimeout(id);
  }, [learnReq]);
  const closeComposer = () => { setComposing(false); setLearnPreset(false); };
  const nLearned = list.filter(c => c.lt && !c.p).length;
  useEffect(() => { if (sort === 'learned' && !nLearned) setSort('new'); }, [nLearned, sort]);

  // فتح اللقاء من «أحدث التعليقات»: التمرير إلى التعليق وإبرازه
  useEffect(() => {
    if (!focus) return;
    pendingFocus = null;
    const id = setTimeout(() => {
      const el = document.getElementById('c-' + focus);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 400);
    const off = setTimeout(() => setHighlight(null), 3500);
    return () => { clearTimeout(id); clearTimeout(off); };
  }, [focus, list.length]);

  const { tops, replies } = useMemo(() => {
    const tops = [], replies = {};
    list.forEach(c => {
      if (c.p) (replies[c.p] = replies[c.p] || []).push(c);
      else tops.push(c);
    });
    Object.values(replies).forEach(r => r.sort((a, b) => (a.ts || 0) - (b.ts || 0)));
    if (sort === 'learned') { const l = tops.filter(c => c.lt); tops.length = 0; tops.push(...l); }
    if (sort === 'time') tops.sort((a, b) => (a.s ?? Infinity) - (b.s ?? Infinity) || (b.ts || 0) - (a.ts || 0));
    else tops.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return { tops, replies };
  }, [list, sort]);

  const replyButton = (top, target) => canWrite && html`<button onClick=${() => setReplyFor({ top: top.id, n: target.n, a: target.a, pf: target.pf })}>${t('reply')}</button>`;

  const item = (c, top, isReply) => html`<li key=${c.id} id=${'c-' + c.id} className=${'c-item' + (highlight === c.id ? ' focus' : '') + (wasNew(c) ? ' is-new' : '') + (c.lt && !isReply ? ' c-learned' : '')}>
    <div className="c-meta"><${CommentAuthor} c=${c} toMe=${toMe(c)} /><span>${commentWhen(c)}</span></div>
    ${c.lt && !isReply && html`<span className="learn-tag">${t('learnedTitle')}</span>`}
    ${editing === c.id
      ? html`<${CommentEdit} lid=${lid} c=${c} onDone=${() => setEditing(null)} />`
      : html`<${CommentText} text=${c.t} maxSec=${maxSec} onTime=${onTime} replyTo=${isReply && (c.r || c.ra) ? authorName(c.r, c.ra, c.rp) : null} />`}
    <div className="c-foot">
      <${HeartButton} small count=${reactions.count(hearts[c.id])} mine=${myHeart(c.id)} onToggle=${() => toggleHeart(c.id)} />
      ${replyButton(top, c)}
      ${!isReply && (replies[c.id] || []).length > 0 && html`<button onClick=${() => setExpanded(x => ({ ...x, [c.id]: !x[c.id] }))}>
        ${expanded[c.id] ? t('hideReplies') : t('showReplies', { n: replies[c.id].length })}
      </button>`}
      <${CommentMenu} c=${c} lid=${lid} replies=${isReply ? [] : (replies[c.id] || [])} reports=${reports}
        onEdit=${(x) => setEditing(x.id)} onNotice=${flash} />
    </div>
    ${!isReply && (expanded[c.id] || replyFor && replyFor.top === c.id) && html`<ul className="replies">
      ${expanded[c.id] && (replies[c.id] || []).map(r => item(r, c, true))}
      ${replyFor && replyFor.top === c.id && html`<li key="form">
        <${CommentForm} lid=${lid} compact parent=${{ id: c.id, n: replyFor.n, a: replyFor.a, pf: replyFor.pf }} getTime=${getTime}
          onDone=${() => { setReplyFor(null); setExpanded(x => ({ ...x, [c.id]: true })); }}
          onCancel=${() => setReplyFor(null)} />
      </li>`}
    </ul>`}
  </li>`;

  const body = html`<div className="c-body">
      ${notice && html`<p className="toast toast-float" role="status">${notice}</p>`}
      ${!composing
        ? html`<button className="composer-fake" onClick=${() => setComposing(true)}>${t('writeComment')}</button>`
        : canWrite
          ? html`<div ref=${formRef}><${CommentForm} key=${learnPreset ? 'l' + learnReq : 'n'} lid=${lid} getTime=${getTime} autoFocus learned=${learnPreset}
              onDone=${() => { closeComposer(); setSort('new'); flash(t('commentSent')); }} onCancel=${closeComposer} /></div>`
          : html`<div className="c-login" ref=${formRef}>
              <p>${account.loggedIn ? t('commentPreparing') : t('commentNeedName')}</p>
              ${!account.loggedIn && html`<button className="small-btn" onClick=${() => go('#/account')}>${t('createNameShort')}</button>`}
            </div>`}

      ${(maxSec > 0 && tops.length > 1 || nLearned > 0) && html`<div className="c-sort">
        <button className=${sort === 'new' ? 'on' : ''} onClick=${() => setSort('new')}>${t('sortNewest')}</button>
        ${maxSec > 0 && (tops.length > 1 || sort !== 'new') && html`<button className=${sort === 'time' ? 'on' : ''} onClick=${() => setSort('time')}>${t('sortByTime')}</button>`}
        ${nLearned > 0 && html`<button className=${'learn-f' + (sort === 'learned' ? ' on' : '')} onClick=${() => setSort('learned')}>${t('learnedFilter')}<i>${nLearned}</i></button>`}
      </div>`}

      ${list === LOADING_LIST ? html`<${Skeleton} />` : list.length === 0 && html`<p className="hint center-text">${t('noComments')}</p>`}
      <ul className="c-list">${tops.map(c => item(c, c, false))}</ul>
    </div>`;
  if (embedded) return body;
  return html`<section className="comments">
    <button className="c-toggle" onClick=${() => setOpen(o => !o)} aria-expanded=${open}>
      <span>${title || t('comments')}</span>
      <span className="c-count">${list.length}</span>
      ${!open && unread > 0 && html`<span className="c-new">${t('newCount', { n: unread })}</span>`}
      <span className=${'chev' + (open ? ' chev-open' : '')} aria-hidden="true">⌄</span>
    </button>
    <${Collapse} open=${open}>${body}<//>
  </section>`;
}

// «ملاحظاتي | التعليقات» في بطاقة واحدة بتبويبين تحت مشغّل اللقاء.
// تبدأ مطوية، والضغط على تبويب يفتحه، والضغط على المفتوح يطويه
function LectureTabs({ id, comments, getTime, onTime, online, learnReq }) {
  const [, force] = useState(0);
  useEffect(() => notes.subscribe(() => force(x => x + 1)), []);
  const focus = pendingFocus && pendingFocus.lid === id;
  const [tab, setTab] = useState(focus ? 'comments' : null);
  const nNotes = notes.list(id).length;
  const unread = comments.filter(c => isNewComment(c, id)).length;
  const pick = (k) => setTab(x => (x === k ? null : k));
  useEffect(() => { if (learnReq) setTab('comments'); }, [learnReq]);
  const tabBtn = (k, label, count, extra) => html`<button role="tab" aria-selected=${tab === k}
      className=${'lt-tab' + (tab === k ? ' on' : '')} onClick=${() => pick(k)}>
    ${label}${count > 0 && html`<span className="c-count">${count}</span>`}${extra}
  </button>`;
  return html`<section className=${'comments lec-tabs' + (tab ? ' open' : '')}>
    <div className="lt-head" role="tablist">
      ${tabBtn('notes', html`<${React.Fragment}><${Icon} name="note" size=${15} />${t('myNotes')}<//>`, nNotes)}
      ${tabBtn('comments', t('comments'), comments === LOADING_LIST ? 0 : comments.length,
        tab !== 'comments' && unread > 0 && html`<span className="lt-dot" aria-label=${t('newCount', { n: unread })}></span>`)}
      <span className=${'chev' + (tab ? ' chev-open' : '')} aria-hidden="true">⌄</span>
    </div>
    <${Collapse} open=${!!tab}>${tab === 'notes' ? html`<${NotesBox} key="n" id=${id} getTime=${getTime} onTime=${onTime} embedded />`
      : tab === 'comments' ? (online
        ? html`<${CommentsBox} key="c" lid=${id} list=${comments} getTime=${getTime} onTime=${onTime} embedded learnReq=${learnReq} />`
        : html`<p key="h" className="tab-hint">${t('commentsNeedNet')}</p>`) : null}<//>
  </section>`;
}

// كارت الكورس: دائرة صغيرة فيها النسبة
function SumRing({ value }) {
  const R = 24, C = 2 * Math.PI * R;
  const v = Math.max(0, Math.min(100, value || 0));
  return html`<span className="sum-ring">
    <svg viewBox="0 0 54 54" aria-hidden="true">
      <circle cx="27" cy="27" r=${R} className="sr-track" />
      <circle cx="27" cy="27" r=${R} className="sr-fill" strokeDasharray=${C} strokeDashoffset=${C * (1 - v / 100)} />
    </svg>
    <b><${CountPct} value=${value} /></b>
  </span>`;
}

// أحدث التعليقات من كل اللقاءات: أيقونة في أعلى صفحة الكورس عليها عدد الجديد، وتفتح لوحة. للمشرفين فقط
// (اللوحة تُرسم خارج الشريط العلوي، لأن تأثير الضبابية فيه يحبس النوافذ الثابتة داخله)
function RecentButton({ onOpen }) {
  useProgressVersion();
  const list = useRecentFeed(10);
  const unread = list === LOADING_LIST ? 0 : list.filter(c => isNewComment(c, c.l)).length;
  return html`<button className="top-cmt" onClick=${onOpen}
      aria-label=${t('recentComments') + (unread > 0 ? ' · ' + t('newCount', { n: unread }) : '')}>
    <${Icon} name="chat" size=${18} />
    ${unread > 0 && html`<i aria-hidden="true">${unread > 9 ? '9+' : unread}</i>`}
  </button>`;
}

function RecentSheet({ player, onClose }) {
  const [limit, setLimit] = useState(10);
  const list = useRecentFeed(limit);
  const [newIds, setNewIds] = useState(null);

  // عند الفتح: نحفظ الجديد لإبرازه، ثم نعلّمه كمقروء
  useEffect(() => {
    if (list === LOADING_LIST || !list.length) return;
    if (newIds == null) setNewIds(new Set(list.filter(c => isNewComment(c, c.l)).map(c => c.id)));
    const perLecture = {};
    list.forEach(c => { perLecture[c.l] = Math.max(perLecture[c.l] || 0, c.ts || 0); });
    Object.entries(perLecture).forEach(([l, ts]) => progress.markSeen(l, ts));
  }, [list]);

  const openComment = (c) => {
    pendingFocus = { lid: c.l, cid: c.c };
    go('#/lecture/' + c.l);
  };
  const openAt = (c, sec) => {
    progress.setPosition(c.l, sec);
    player.playLecture(c.l);
    go('#/lecture/' + c.l);
  };

  return html`<div className="modal-back" data-swipe="1" onClick=${onClose}>
    <div className="modal recent-sheet" role="dialog" aria-modal="true" aria-label=${t('recentComments')} onClick=${e => e.stopPropagation()}>
      <h2>${t('recentComments')}</h2>
      ${list === LOADING_LIST ? html`<${Skeleton} />` : list.length === 0 && html`<p className="hint center-text">${t('noComments')}</p>`}
      <ul className="c-list">
        ${list !== LOADING_LIST && list.map(c => {
          const isNew = newIds && newIds.has(c.id);
          return html`<li key=${c.id} className=${'c-item feed-item' + (isNew ? ' is-new' : '')} onClick=${() => openComment(c)}>
            <p className="feed-lecture">${LECTURE_BY_ID[c.l].title}</p>
            <div className="c-meta"><${CommentAuthor} c=${c} toMe=${isNew && ((account.nick && c.r === account.nick) || (staff.uid && c.ra === staff.uid))} /><span>${relTime(c.ts)}</span></div>
            <${CommentText} text=${c.t} maxSec=${maxSecOf(c.l)} onTime=${(sec) => openAt(c, sec)} />
          </li>`;
        })}
      </ul>
      ${list !== LOADING_LIST && list.length >= limit && html`<button className="small-btn feed-more" onClick=${() => setLimit(l => l + 10)}>${t('showMore')}</button>`}
    </div>
  </div>`;
}

const STATUS_KEY = {
  loading: 'statusLoading', next: 'statusNext', blocked: 'statusBlocked',
  error: 'statusError', offline: 'statusOffline',
};

function StatusLine({ active, status, idleText, onRetry }) {
  const isWarn = status === 'error' || status === 'blocked' || status === 'offline';
  return html`<div className="status">
    ${active && STATUS_KEY[status] && html`<p className=${isWarn ? 'warn' : ''}>${t(STATUS_KEY[status])}</p>`}
    ${!active && idleText && html`<p>${idleText}</p>`}
    ${active && status === 'error' && html`<button className="small-btn" onClick=${onRetry}>${t('retry')}</button>`}
    ${active && status === 'error' && html`<button className="link-btn muted" onClick=${() => go('#/feedback')}>${t('reportProblem')}</button>`}
  </div>`;
}

function PlayButton({ active, status, onClick, size = 72 }) {
  const busy = active && (status === 'loading' || status === 'next');
  const showPause = active && status !== 'blocked' && status !== 'offline';
  return html`<button className=${'play' + (showPause && !busy ? ' play-btn-glow' : '')}
      style=${{ width: size, height: size }}
      onClick=${(e) => { haptic(); onClick(e); }} aria-label=${showPause ? t('pause') : t('play')}>
    ${busy ? html`<span className="spinner"></span>`
      : html`<${PlayIcon} on=${showPause} size=${Math.round(size * 0.38)} />`}
  </button>`;
}

// شارة "بث مباشر" أو "متأخر عن البث" مع زر العودة
function LiveBadge({ behind, onGoLive, short }) {
  if (behind) {
    return html`<div className="live behind">
      <span>${t('behindLive')}</span>
      <button className="go-live" onClick=${onGoLive}><${LiveDot} />${t('goLive')}</button>
    </div>`;
  }
  return html`<div className="live"><${LiveDot} />${t(short ? 'liveShort' : 'live')}</div>`;
}

// =====================
// الصفحة الرئيسية
// =====================
// =====================
// «طريقك»: المراتب كلها على خط واحد، المكتسبة مضيئة، والتالية بتقدّمها وما بقي لها، وما بعدها باهت
// =====================
const lecturesLeft = (n) => t(n === 1 ? 'leftOne' : n === 2 ? 'leftTwo' : n <= 10 ? 'leftFew' : 'leftMany', { n });
// حالة الطريق: المراتب (الأساسيات ثم 1 إلى القمة)، والتالية منها، ونسبة التقدّم إليها
function pathInfo() {
  const level = progress.level();
  const total = COURSE_ORDER.length;
  const steps = Array.from({ length: LVL_MAX + 1 }, (_, l) => l).map(l => {
    const done = l === 0 ? COURSE_HEAD.filter(id => progress.isDone(id)).length
      : COURSE_ORDER.filter(id => progress.rounds(id) >= l).length;
    const count = l === 0 ? COURSE_HEAD.length : total;
    return { l, done, count, got: level >= l };
  });
  const next = steps.find(s => !s.got) || null;
  const pct = next ? next.done / next.count : 1;
  const left = next ? next.count - next.done : 0;
  return { level, steps, next, pct, left, times: progress.courseTimes() };
}
const stepTitle = (l) => (l === 0 ? t('pathCoreTitle') : t('pathLevelTitle', { times: timesText(l) }));
const cheerOf = (p) => (!p.next ? t('pathDoneTitle') : p.next.done === 0 ? t('pathCheerStart')
  : p.left <= 3 ? t('pathCheer3') : p.pct >= 0.5 ? t('pathCheer2') : p.pct >= 0.25 ? t('pathCheer1') : t('pathCheer0'));

function PathHero({ p }) {
  if (!p.next) {
    return html`<div className="path-hero is-max">
      <div className="ph-medal"><span className="max-rays" aria-hidden="true"></span>
        <span className=${lvlCls(LVL_MAX) + ' ph-badge'}><${MaxFace} /></span></div>
      <h1 className="ph-title gold-text">${t('pathDoneTitle')}</h1>
      <p className="ph-sub">${t('courseTimesLine', { times: timesText(p.times) })}</p>
    </div>`;
  }
  const R = 44, C = 2 * Math.PI * R;
  return html`<div className="path-hero" style=${{ '--lv': LVL_COLORS[p.next.l] }}>
    <div className="ph-medal">
      <svg className="ph-ring" viewBox="0 0 100 100" aria-hidden="true">
        <circle cx="50" cy="50" r=${R} className="ph-track" />
        <circle cx="50" cy="50" r=${R} className="ph-fill" strokeDasharray=${C} style=${{ '--c': C }}
          strokeDashoffset=${C * (1 - p.pct)} transform="rotate(-90 50 50)" />
      </svg>
      <span className=${lvlCls(p.level) + ' ph-badge'}>${lvlFace(p.level, 26)}</span>
    </div>
    <h1 className="ph-title">${cheerOf(p)}</h1>
    <p className="ph-sub">${t('pathLeftTo', { left: lecturesLeft(p.left), name: stepTitle(p.next.l) })}</p>
    ${p.times >= 1 && html`<p className="ph-times">${t('courseTimesLine', { times: timesText(p.times) })}</p>`}
  </div>`;
}

function PathPage() {
  useProgressVersion();
  const p = pathInfo();
  return html`<div className="page path">
    <div className="topbar"><${BackButton} /></div>
    <${PathHero} p=${p} />
    <ol className="path-list">
      ${p.steps.map((s, i) => {
        const state = s.got ? 'got' : s === p.next ? 'next' : 'later';
        const close = state === 'next' && s.count - s.done <= 3;
        const style = { '--lv': LVL_COLORS[s.l], '--lv2': LVL_COLORS[Math.min(LVL_MAX, s.l + 1)] };
        return html`<li key=${s.l} className=${'path-step ' + state + (s.got && p.steps[i + 1] && p.steps[i + 1].got ? ' link-got' : '')} style=${style}>
          <span className="pb-wrap">
            <span className=${lvlCls(s.l) + ' path-badge'}>${lvlFace(s.l, 16)}</span>
            ${state === 'got' && html`<span className="pb-check"><${Icon} name="check" size=${10} /></span>`}
            ${state === 'later' && html`<span className="pb-check pb-lock"><${Icon} name="lock" size=${9} /></span>`}
          </span>
          <div className="path-text">
            <b>${stepTitle(s.l)}</b>
            ${state === 'got' && html`<small className="path-got">${t('pathGot')}</small>`}
            ${state === 'next' && html`<${React.Fragment}>
              <small>${t('pathProgress', { done: s.done, count: s.count })}${close ? '' : ' · ' + lecturesLeft(s.count - s.done)}</small>
              ${close && html`<small className="path-close">${t('pathOnly', { left: lecturesLeft(s.count - s.done) })}</small>`}
              <span className="path-bar" aria-hidden="true"><span style=${{ width: (s.done / s.count * 100) + '%' }}></span></span>
            <//>`}
            ${state === 'later' && html`<small>${s.l === 0 ? t('pathCoreDesc') : s.l >= LVL_MAX ? t('pathMaxDesc', { times: timesText(LVL_MAX) }) : t('pathLevelDesc', { times: timesText(s.l) })}</small>`}
          </div>
        </li>`;
      })}
    </ol>
  </div>`;
}

// كارت «طريقك» في صفحة الحساب: المرتبة الحالية والتقدّم نحو التالية
function PathCard() {
  useProgressVersion();
  const p = pathInfo();
  return html`<button className="card path-card" style=${{ '--lv': LVL_COLORS[p.next ? p.next.l : LVL_MAX] }} onClick=${() => go('#/path')}>
    <span className=${lvlCls(p.level) + ' pc-badge'}>${lvlFace(p.level, 16)}</span>
    <span className="pc-text">
      <b>${t('pathTitle')}</b>
      <small className=${p.next ? '' : 'gold-text'}>${p.next ? t('pathNextIn', { left: lecturesLeft(p.left) }) : t('pathDoneTitle')}</small>
      ${p.next && html`<span className="path-bar" aria-hidden="true"><span style=${{ width: (p.pct * 100) + '%' }}></span></span>`}
    </span>
    <span className="row-arrow" aria-hidden="true">‹</span>
  </button>`;
}

// «تابع من حيث توقفت»: آخر لقاء لم يكتمل، والوقت الباقي منه، وزر يكمل من الثانية نفسها.
// الضغط على الكارت يفتح صفحة اللقاء، وقبل أي استماع يصير «ابدأ الكورس»
// نافذة النصيحة قبل تشغيل «حذف السكتات» (واحدة في صفحة اللقاء وكارت «تابع»)
function SilAskModal({ onStay, onGo }) {
  return html`<div className="modal-back" data-swipe="1" onClick=${onStay}>
    <div className="modal sil-ask" role="dialog" aria-modal="true" onClick=${e => e.stopPropagation()}>
      <p>${t('skipSilencesAdvice')}</p>
      <div className="modal-actions">
        <button className="cta" onClick=${onStay}>${t('skipSilencesStay')}</button>
        <button className="link-btn muted" onClick=${onGo}>${t('skipSilencesGo')}</button>
      </div>
    </div>
  </div>`;
}
// الوقت الباقي من اللقاء بالثواني: إن كان «حذف السكتات» يعمل تُطرح السكتات التي ستُقفز
const timeLeft = (player, id, pos, dur) => (player.mode === 'lecture' && player.lectureId === id && player.variant === 'normal'
  && player.skipSil && silences.ready(id) ? silences.speechLeft(id, pos, dur) : Math.max(0, dur - pos));
// الباقي من لقاء «تابع»: إن كان سيعمل بحذف السكتات (الاختيار محفوظ) يُحسب الكلام وحده ولو لم يبدأ بعد
const contTimeLeft = (player, id, pos, dur) => {
  const inPlayer = player.mode === 'lecture' && player.lectureId === id && player.variant === 'normal';
  return !inPlayer && silPref.on() && !silenceLocked(id) && silences.ready(id)
    ? silences.speechLeft(id, pos, dur) : timeLeft(player, id, pos, dur);
};
// حالة «حذف السكتات» للقاء: متاح (له ملف ولم يُقفل)، وجاهز، ويعمل الآن
function useSil(player, id) {
  useSilencesVersion();
  useEffect(() => { silences.load(id); }, [id]);
  const has = silences.available(id) && !silenceLocked(id);
  const ready = has && silences.ready(id);
  const on = player.mode === 'lecture' && player.lectureId === id && player.variant === 'normal' && player.skipSil;
  const mins = ready ? Math.round((LECTURE_BY_ID[id].normal - silences.total(id)) / 60) : 0;
  return { has, ready, on, mins };
}

function ContinueCard({ player }) {
  useProgressVersion();
  useWeeklyVersion();
  const better = weekly.better();
  // البطاقة تعرض دائمًا اللقاء الذي عليه الدور في ترتيب الكورس، ولا تتبع ما يعمل في المشغّل؛
  // أي لقاء آخر يُسمع يبقى في الشريط أسفل الشاشة
  const id = progress.continueId();
  if (!id) return null;
  const l = LECTURE_BY_ID[id];
  const started = progress.hasAny();
  const dur = l.normal || 0;
  // بعد إكمال الكورس: التقدّم والوقت الباقي من جولة اللقاء الحالية
  const lap = progress.isDone(id) && !progress.midListen(id) ? progress.lap() : null;
  const rp = lap ? progress.roundPct(id) : 0;
  const inBar = player.mode === 'lecture' && player.lectureId === id && player.variant === 'normal';
  const pos = Math.min(dur, inBar ? progress.position(id) : progress.startAt(id));
  const pct = lap ? rp : dur ? Math.round(pos / dur * 100) : 0;
  const left = Math.max(1, Math.round(contTimeLeft(player, id, pos, dur) / 60));
  const mine = player.mode === 'lecture' && player.lectureId === id;
  const active = mine && player.isPlaying;
  const sil = useSil(player, id);
  const [silAsk, setSilAsk] = useState(false);
  const silGo = () => {
    setSilAsk(false);
    if (!(mine && player.variant === 'normal')) playContinue(player, id);
    player.setSkipSil(true);
  };
  const silBtn = sil.ready && html`<button className=${'sil-mini' + (sil.on ? ' on' : '')} role="switch" aria-checked=${sil.on}
      aria-label=${t('skipSilences')} onClick=${() => (sil.on ? player.setSkipSil(false) : setSilAsk(true))}>
    <${Icon} name="bolt" size=${15} />
  </button>`;
  const silModal = silAsk && html`<${SilAskModal} onStay=${() => setSilAsk(false)} onGo=${silGo} />`;

  // «خطوتك التالية»: ما دامت الأساسيات لم تكتمل والبطاقة على أحدها، تظهر بطاقة كبيرة بزر واضح.
  // بعد إكمال الأساسيات يختار المستمع اللقاءات حسب أهمية العنوان له، فتعود البطاقة المعتادة «تابع من حيث توقفت»
  const coreDone = COURSE_HEAD.filter(c => progress.isDone(c)).length;
  if (!lap && coreDone < COURSE_HEAD.length && COURSE_HEAD.includes(id)) {
    const heard = pos > 0 || progress.percent(id) > 0;
    const busy = mine && (player.status === 'loading' || player.status === 'next');
    return html`<section className="section">
      <div className=${'card tint-course next-step' + (active ? ' card-active' : '')}>
        <div className="ns-top">
          <span className="ns-label">${active ? t('playingHere') : t('nextStep')}</span>
          <span className="ns-path" aria-label=${t('coreTitle') + ': ' + t('doneOf', { done: coreDone, count: lecturesText(COURSE_HEAD.length) })}>
            <span aria-hidden="true">${t('coreTitle')}</span>
            <span className="ns-dots" aria-hidden="true">${COURSE_HEAD.map(c => html`<i key=${c}
              className=${progress.isDone(c) ? 'd' : c === id ? 'c' : ''}></i>`)}</span>
          </span>
        </div>
        <button className="ns-title" onClick=${() => go(lectureHash(id, 'normal'))}>${l.title}</button>
        <div className="ns-prog">
          ${heard && pos > 0 && html`<span className="cc-bar" aria-hidden="true"><span style=${{ width: pct + '%' }}></span></span>`}
          <span>${t('minutesLeft', { n: left })}</span>
        </div>
        ${better != null && html`<span className="cc-better">${t('weekBetter', { p: better })}</span>`}
        <div className="ns-actions">
          <button className=${'cta ns-cta' + (active && !busy ? ' play-btn-glow' : '')}
              onClick=${() => { haptic(); active ? player.stop() : playContinue(player, id); }}>
            ${busy ? html`<span className="spinner"></span>` : html`<${PlayIcon} on=${active} size=${15} />`}
            <span>${active ? t('pause') : heard ? t('keepListening') : t('startNow')}</span>
          </button>
          ${silBtn}
        </div>
      </div>
      ${silModal}
    </section>`;
  }

  return html`<section className="section">
    <div className=${'card tint-course continue-card' + (active ? ' card-active' : '')}>
      <button className="cc-info" onClick=${() => go(lectureHash(id, 'normal'))}>
        <small>${active ? t('playingHere') : lap ? t('lapContinue', { lap: lapName(lap.n) }) : t(started ? 'continueTitle' : 'startCourse')}</small>
        <span className="cc-title">${l.title}</span>
        ${started && pos > 0 && html`<span className="cc-prog">
          <span className="cc-bar" aria-hidden="true"><span style=${{ width: pct + '%' }}></span></span>
          <span className="cc-left">${t('minutesLeft', { n: left })}</span>
        </span>`}
        ${better != null && html`<span className="cc-better">${t('weekBetter', { p: better })}</span>`}
      </button>
      <div className="cc-side">
        <${PlayButton} size=${44} active=${active || (mine && player.status === 'loading')} status=${mine ? player.status : null}
          onClick=${() => (active ? player.stop() : playContinue(player, id))} />
        ${silBtn}
      </div>
    </div>
    ${silModal}
  </section>`;
}

// «ابدأ من هنا» وتذكير حفظ التقدّم: في الصفحة التي يفتح عليها الموقع (الرئيسية، أو الكورس إن أُوقف الراديو)
function IntroNotes({ player }) {
  // «ابدأ من هنا»: رسالة للجميع؛ «حسنًا» تخفيها حتى الغد، و«لا تظهر مرة أخرى» نهائيًا
  const [introOff, setIntroOff] = useState(() =>
    storage.get(INTRO_NEVER_KEY) === '1' || storage.get(INTRO_DAY_KEY) === dayKey());
  const closeIntro = (never) => {
    storage.set(never ? INTRO_NEVER_KEY : INTRO_DAY_KEY, never ? '1' : dayKey());
    setIntroOff(true);
  };
  const showIntro = !introOff;
  // «ابدأ اللقاء الأول»: لمن لم يبدأ بعد؛ يغلق الرسالة حتى الغد ويشغّل أول لقاء في الكورس ويفتح صفحته
  const startFirst = () => {
    closeIntro(false);
    playContinue(player, COURSE_ORDER[0]);
    go('#/lecture/' + COURSE_ORDER[0]);
  };

  // تذكير بالاسم الخاص بعد 20 دقيقة استماع دون حساب، ويعود بعد أسبوع إن أُغلق
  const [nudgeOff, setNudgeOff] = useState(() => Date.now() - parseInt(storage.get(NUDGE_KEY) || '0', 10) < NUDGE_AGAIN_MS);
  const showNudge = !showIntro && !nudgeOff && !account.loggedIn && progress.stats('0000', '9999').total >= NUDGE_AFTER_SEC;
  const closeNudge = () => { storage.set(NUDGE_KEY, String(Date.now())); setNudgeOff(true); };
  return html`<${React.Fragment}>
    ${showIntro && html`<div className="modal-back" role="presentation">
      <div className="modal intro" role="dialog" aria-modal="true" aria-labelledby="intro-title">
        <p className="intro-title" id="intro-title">${t('introTitle')}</p>
        <ul>
          <li>${t('courseInfo')}</li>
          ${!account.loggedIn && html`<li>${t('intro3')}</li>`}
          <li>${t('introPrivacy')}</li>
        </ul>
        ${!progress.hasAny() && html`<button className="cta intro-start" onClick=${startFirst}>
          <${Icon} name="play" size=${14} /><span>${t('introStartFirst')}</span>
        </button>`}
        <div className="modal-actions">
          <button className="small-btn" onClick=${() => closeIntro(false)}>${t('introOk')}</button>
          <button className="link-btn muted" onClick=${() => closeIntro(true)}>${t('introNever')}</button>
        </div>
      </div>
    </div>`}

    ${showNudge && html`<div className="nudge">
      <p>${t('nudgeText')}</p>
      <div className="c-actions">
        <button className="small-btn" onClick=${() => go('#/account')}>${t('nudgeBtn')}</button>
        <button className="link-btn muted" onClick=${closeNudge}>${t('introGotIt')}</button>
      </div>
    </div>`}
  <//>`;
}

function HomePage({ player, users }) {
  const now = useClock();   // الساعة هنا فقط، لا في الموقع كله
  useProgressVersion();
  const [mode, setModeState] = useState(() => {
    if (player.mode === 'normal' || player.mode === 'fast') return player.mode;
    return storage.get(RADIO_MODE_KEY) === 'fast' ? 'fast' : 'normal';
  });
  // اختيار السرعة الأخرى أثناء التشغيل ينقل البث إليها فورًا، فيبقى الزر مطابقًا لما يُسمع
  // اختيار السرعة يغيّر العرض فقط ولا يلمس الصوت؛ التبديل يحدث عند الضغط على التشغيل
  const pickMode = (m) => { setModeState(m); storage.set(RADIO_MODE_KEY, m); };
  const radioPlaying = player.isPlaying && MODES.includes(player.mode) ? player.mode : null;
  const otherPlaying = radioPlaying && radioPlaying !== mode;
  // إذا تغيّرت السرعة المشغّلة من مكان آخر يتبعها الاختيار
  useEffect(() => {
    if (player.isPlaying && MODES.includes(player.mode) && player.mode !== mode) setModeState(player.mode);
  }, [player.isPlaying, player.mode]);
  const rv = radioView(player, mode, now);






  return html`<div className="page home">
    <div className="topbar">
      <${TotalStats} />
      <div className="top-left">
        <${NameChip} />
        <${OnlineBadge} users=${users} />
      </div>
    </div>

    <header className="hero">
      <h1>${t('appName')}</h1>
    </header>

    <${IntroNotes} player=${player} />

    <${ContinueCard} player=${player} />

    <section className="section">
      <div className=${'card tint-radio radio-row' + (mode === 'fast' ? ' mode-fast' : '') + (rv.active ? ' card-active' : '')}>
        <div className="rr-main">
          <${PlayButton} size=${36} active=${rv.active} status=${rv.status} onClick=${() => player.toggleRadio(mode)} />
          <div className="rr-mid">
            <div className="rr-head">
              <b>${t('radioSection')}</b><${LiveBadge} behind=${rv.behind} onGoLive=${player.goLive} short=${true} />
              <div className="seg rr-seg" role="tablist" aria-label=${t('radioSpeed')}>
                ${MODES.map(m => html`<button key=${m} role="tab" aria-selected=${mode === m}
                    className=${mode === m ? 'on' : ''} onClick=${() => pickMode(m)}>${t(MODE_SHORT[m])}</button>`)}
              </div>
            </div>
            <button className="rr-title" onClick=${() => go('#/radio/' + mode)} aria-label=${t('radioDetails')}>${rv.s.track.title}</button>
          </div>
        </div>
        ${otherPlaying && html`<small className="seg-hint seg-hint-playing">${t('otherModePlaying', { name: t(radioPlaying === 'fast' ? 'fastRadio' : 'normalRadio') })}</small>`}
        ${rv.active && STATUS_KEY[rv.status] && html`<${StatusLine} active=${rv.active} status=${rv.status} onRetry=${player.retry} />`}
      </div>
    </section>

    <footer className="foot">
      <${InstallButton} />
      <${FacebookLink} />
    </footer>
    <p className="foot-link"><button className="link-btn muted" onClick=${() => go('#/feedback')}>${t('reportProblem')}</button></p>
  </div>`;
}

// =====================
// صفحة الراديو
// =====================
function RadioPage({ mode, player, users }) {
  const now = useClock();
  const rv = radioView(player, mode, now);
  const { s, time } = rv;
  const pct = Math.min(100, (time / s.track.duration) * 100 || 0);
  const comments = useComments(mode === 'normal' ? s.track.id : null);

  // من الراديو: يُفتح اللقاء في الكورس على اللحظة المذكورة ويتوقف الراديو
  const openAt = (sec) => {
    progress.setPosition(s.track.id, sec);
    player.playLecture(s.track.id);
    go('#/lecture/' + s.track.id);
  };

  return html`<div className="page radio">
    <div className="topbar">
      <${BackButton} to="#/" />
      <div className="top-left">
        <${NameChip} />
        <${OnlineBadge} users=${users} />
      </div>
    </div>
    <div className="panel-wrap">
      <div className=${'panel tint-radio' + (mode === 'fast' ? ' mode-fast' : '')}>
        <div className="panel-head">
          <h1>
            ${t(MODE_LABEL[mode])}
            <${InfoTip} label=${t('infoLabel')} text=${t(MODE_INFO[mode])} />
          </h1>
          <${LiveBadge} behind=${rv.behind} onGoLive=${player.goLive} />
        </div>

        <div className="now">
          <p className="now-title">${s.track.title}</p>
          ${!rv.behind && html`<p className="now-next">${t('next', { title: s.next.title })}</p>`}
        </div>

        <${PlayButton} active=${rv.active} status=${rv.status} onClick=${() => player.toggleRadio(mode)} />
        <${StatusLine} active=${rv.active} status=${rv.status} onRetry=${player.retry} />

        <div className="progress">
          <div className="times"><span>${fmtTime(time)}</span><span>${fmtTime(s.track.duration)}</span></div>
          <${MiniBar} value=${pct} />
        </div>

        <div className="center"><${FacebookLink} /></div>
      </div>
    </div>
    ${mode === 'normal' && html`<${CommentsBox} key=${s.track.id} lid=${s.track.id} list=${comments}
      getTime=${() => time} onTime=${openAt} />`}
  </div>`;
}

// =====================
// صفحة الكورس
// =====================
// حجم الملف بالميجا، ومن 1024 ميجا فأكثر بالجيجا برقم عشري واحد
const fmtSize = (bytes) => {
  const mb = (bytes || 0) / 1048576;
  if (Math.round(mb) >= 1024) return t('sizeGB', { n: Math.round(mb / 102.4) / 10 });
  return t('sizeMB', { n: mb >= 10 ? Math.round(mb) : Math.max(0.1, Math.round(mb * 10) / 10) });
};

// تحميل لقاء للاستماع دون اتصال: أيقونة صغيرة تتغير بحسب الحالة،
// والضغط عليها يفتح نافذة فيها الحجم وزر التحميل أو الإلغاء أو الحذف
function OfflineControl({ id, variant }) {
  useOfflineVersion();
  useEffect(() => { offline.loadSizes(); }, []);
  if (!offline.supported) return null;
  const s = offline.state(variant, id);
  const pct = (s.st === 'loading' || s.st === 'partial') && s.total ? Math.min(100, s.loaded / s.total * 100) : 0;
  const R = 9, C = 2 * Math.PI * R;

  const button = s.st === 'loading' || s.st === 'partial'
    ? html`<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" className=${s.st === 'loading' && !s.total ? 'dl-spin' : ''}>
        <circle cx="12" cy="12" r=${R} fill="none" stroke="currentColor" strokeOpacity=".25" strokeWidth="2.5"></circle>
        <circle cx="12" cy="12" r=${R} fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"
          strokeDasharray=${C} strokeDashoffset=${C * (1 - (s.total ? pct / 100 : 0.25))} transform="rotate(-90 12 12)"></circle>
      </svg>`
    : html`<${Icon} name=${s.st === 'done' ? 'saved' : 'download'} size=${18} />`;

  // نسبة التحميل ظاهرة بجانب الأيقونة طوال التحميل، دون الحاجة إلى فتح النافذة
  return html`<span className="dl-wrap">
    ${s.st === 'loading' && s.total > 0 && html`<bdi className="dl-pct" dir="ltr">${Math.floor(pct)}%</bdi>`}
    <${Popover} label=${t('dlLabel')} btnClass=${'dl-icon dl-' + s.st} button=${button} keepOpen>
    ${s.st === 'loading' && html`<span className="dl-pop">
      <b>${t('dlLoading')} <bdi dir="ltr">${s.total ? Math.floor(pct) + '%' : ''}</bdi></b>
      <span>${s.total ? t('dlLoadedOf', { a: fmtSize(s.loaded), b: fmtSize(s.total) }) : fmtSize(s.loaded)}</span>
      ${s.waiting && html`<span className="warn">${t('dlWaitingNet')}</span>`}
      ${s.resumable === false && html`<span className="warn">${t('dlNoResume')}</span>`}
      <span>${t('dlKeepOpen')}</span>
      <button className="small-btn" onClick=${() => offline.cancel(variant, id)}>${s.resumable === true ? t('dlPause') : t('dlCancel')}</button>
    </span>`}
    ${s.st === 'partial' && html`<span className="dl-pop">
      <b>${t('dlPaused', { p: Math.floor(pct) })}</b>
      <span>${t('dlLoadedOf', { a: fmtSize(s.loaded), b: fmtSize(s.total) })}</span>
      <span>${t('dlResumeHint')}</span>
      ${s.error && html`<span className="warn">${t(s.error)}</span>`}
      <span className="dl-actions">
        <button className="small-btn dl-go" onClick=${() => offline.download(variant, id)}>${t('dlResume')}</button>
        <button className="small-btn danger" onClick=${() => offline.remove(variant, id)}>${t('delete')}</button>
      </span>
    </span>`}
    ${s.st === 'done' && html`<span className="dl-pop">
      <b>${t('dlDone')}</b>
      <span>${fmtSize(s.size)}</span>
      <button className="small-btn danger" onClick=${() => { if (window.confirm(t('dlRemoveConfirm'))) offline.remove(variant, id); }}>${t('dlRemove')}</button>
    </span>`}
    ${(s.st === 'none' || s.st === 'error') && html`<span className="dl-pop">
      <b>${t('dlButton')}</b>
      ${s.size > 0 && html`<span>${t('dlSize', { size: fmtSize(s.size) })}</span>`}
      ${s.st === 'error' && html`<span className="warn">${t(s.error)}</span>`}
      <button className="small-btn dl-go" onClick=${() => offline.download(variant, id)}>${s.st === 'error' ? t('dlRetry') : t('dlStart')}</button>
    </span>`}
  <//></span>`;
}

// =====================
// البحث في كلام اللقاءات (صفحة كاملة)
// يُحفظ النص المكتوب ونتائجه المفتوحة، فيرجع المستمع من اللقاء إلى النتائج نفسها
// =====================
// sq: آخر نص أُرسل للبحث، sem: نتائج البحث بالمعنى له، note: سبب عرض نتائج الكلمات بدل المعنى (offline | fail)
// full: الدقائق المفتوحة كاملة، focus: فتح الصفحة من شريط البحث فتظهر لوحة المفاتيح
const searchUi = { q: '', open: {}, active: null, sq: '', sem: null, note: null, full: {}, focus: false, kwOpen: false, shared: null, sharedCode: null };
const SEARCH_SHOWN = 2;    // نتائج كل لقاء الظاهرة قبل «عرض المزيد»

const placesText = (n) => t(n === 1 ? 'searchPlacesOne' : n === 2 ? 'searchPlacesTwo' : n <= 10 ? 'searchPlacesFew' : 'searchPlacesMany', { n });
const lecturesText = (n) => t(n === 1 ? 'searchLecturesOne' : n === 2 ? 'searchLecturesTwo' : n <= 10 ? 'searchLecturesFew' : 'searchLecturesMany', { n });
const repliesText = (n) => t(n === 1 ? 'repliesOne' : n === 2 ? 'repliesTwo' : n <= 10 ? 'repliesFew' : 'repliesMany', { n });

// هل سُمع هذا الموضع من قبل
const heardAt = (lid, sec) => {
  if (progress.isDone(lid)) return true;
  const pct = sec / LECTURE_BY_ID[lid].normal * 100;
  return progress.segments(lid).some(([a, b]) => pct >= a && pct <= b);
};

// المقتطف مع تلوين الكلمة المطابقة
function SearchSnippet({ snip }) {
  const parts = [];
  let at = 0;
  snip.marks.forEach(([a, b], i) => {
    if (a < at) return;
    if (a > at) parts.push(snip.text.slice(at, a));
    parts.push(html`<mark key=${i}>${snip.text.slice(a, b)}</mark>`);
    at = b;
  });
  parts.push(snip.text.slice(at));
  return html`<${React.Fragment}>${snip.pre ? '…' : ''}${parts}${snip.post ? '…' : ''}<//>`;
}

// تشغيل لقاء من ثانية معينة (من نتيجة بحث)
// نتائج البحث تُفتح دائمًا مع «حذف السكتات» إن كان متاحًا في اللقاء ولم يُقفل،
// دون تغيير اختيار المستخدم المحفوظ. الدقيقة لا تتغير لأن السكتات تُقفز في الملف نفسه
function playAtSec(player, lid, sec) {
  const sil = silences.available(lid) && !silenceLocked(lid);
  if (sil) silences.load(lid);
  const mine = player.mode === 'lecture' && player.lectureId === lid && player.variant === 'normal';
  if (sil && !mine) SIL_ONCE.id = lid;
  if (mine) {
    player.seekLecture(lid, sec);
    if (!player.isPlaying) player.playLecture(lid);
  } else {
    progress.setPosition(lid, sec);
    player.playLecture(lid);
  }
  if (sil && player.skipSilNow) player.skipSilNow(true);
}

// فتح لقاء على ثانية محددة دون تشغيل (المتصفح لا يسمح بالتشغيل قبل أن يضغط المستخدم)
function openAtSec(player, lid, sec) {
  sec = Math.max(0, Math.min(LECTURE_BY_ID[lid].normal - 1, Number(sec) || 0));
  const sil = silences.available(lid) && !silenceLocked(lid);
  if (sil) silences.load(lid);
  const mine = player.mode === 'lecture' && player.lectureId === lid && player.variant === 'normal';
  if (mine) { player.seekLecture(lid, sec); if (sil && player.skipSilNow) player.skipSilNow(true); }
  else { progress.setPosition(lid, sec); if (sil) SIL_ONCE.id = lid; }
}

// رابط مشاركة للقاء من ثانية محددة: مشاركة الجهاز على الهاتف، ونسخ الرابط على الكمبيوتر
function flashToast(msg) {
  const el = document.createElement('p');
  el.className = 'toast toast-float';
  el.setAttribute('role', 'status');
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2500);
}
function copyText(text) {
  // النسخ القديم عبر مربع نص مخفي، إن لم تتوفر الحافظة الحديثة أو رفضت
  const legacy = () => new Promise((ok, fail) => {
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy') ? ok() : fail(); } catch (e) { fail(e); } finally { ta.remove(); }
  });
  if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text).catch(legacy);
  return legacy();
}
// نسخ رابط اللقاء من لحظة محددة: الرابط وحده، بلا قائمة مشاركة ولا نص مرافق، لأن الموضوع خاص.
// الوقت بتوقيت اللقاء الأصلي، فهو صحيح ولو كان «حذف السكتات» يعمل (القفز يحدث في الملف نفسه)
function copyLectureLink(lid, sec) {
  if (!LECTURE_BY_ID[lid]) return;
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const url = location.origin + location.pathname + '#/lecture/' + lid + '?t=' + sec;
  copyText(url).then(() => flashToast(t('linkCopiedAt', { t: '\u2066' + fmtTime(sec) + '\u2069' })), () => {});
}

// رابط صفحة النتائج كما هي: #/r/<النص>.<مقطع>.<مقطع>…
// فيه أماكن المقاطع والجمل فقط، فلا يُعاد البحث عند فتحه. والنص مُرمَّز، فلا يُقرأ في الرابط مباشرة.
// المقطع: اللقاء-البداية-النهاية-أفضل دقيقة، ثم لكل جملة: الدقيقة_الموضع_الطول_البصمة.
// كلام الجملة يُؤخذ من تفريغ الموقع نفسه، والبصمة تتأكد منه وتجده إن تغيّر موضعه بعد تعديل التفريغ
const resultsLink = (() => {
  const b36 = (n) => n.toString(36);
  const num = (x) => (/^[0-9a-z]{1,5}$/.test(x || '') ? parseInt(x, 36) : NaN);
  const hash = (x) => { let h = 2166136261; for (let i = 0; i < x.length; i++) h = Math.imul(h ^ x.charCodeAt(i), 16777619); return b36(h >>> 0); };
  const enc = (x) => btoa(unescape(encodeURIComponent(x))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const dec = (x) => decodeURIComponent(escape(atob(x.replace(/-/g, '+').replace(/_/g, '/'))));

  function make(q, results) {
    const clips = results.map(r => {
      const mins = [r.best];
      for (let m = r.minute; m <= r.endMin; m++) if (m !== r.best) mins.push(m);
      const qs = r.quotes.map(x => {
        const m = x ? mins.find(n => search.minuteText(r.lid, n).includes(x)) : 0;
        return m ? [b36(m), b36(search.minuteText(r.lid, m).indexOf(x)), b36(x.length), hash(x)].join('_') : null;
      }).filter(Boolean);
      return [r.lid, b36(r.minute), b36(r.endMin), b36(r.best)].concat(qs).join('-');
    });
    return location.origin + location.pathname + '#/r/' + enc(q) + '.' + clips.join('.');
  }

  function parse(code) {
    try {
      const [qx, ...rest] = code.split('.');
      const q = dec(qx).trim().slice(0, 120);
      const clips = rest.slice(0, 10).map(c => {
        const [lid, a, b, d, ...qs] = c.split('-');
        const l = LECTURE_BY_ID[lid], minute = num(a), endMin = num(b), best = num(d);
        if (!l || !(minute >= 1) || !(endMin > minute) || endMin - minute > 60 || (minute - 1) * 60 >= l.normal || !(best >= 1)) return null;
        return { lid, minute, endMin, best, qs: qs.slice(0, 4).map(x => x.split('_')) };
      }).filter(Boolean);
      return q && clips.length ? { q, clips } : null;
    } catch (e) { return null; }
  }

  // يجهّز صفحة البحث للرابط. والرجوع إلى الرابط نفسه يُبقي الصفحة كما تركها المستخدم
  function open(code) {
    if (searchUi.sharedCode === code) return true;
    const p = parse(code);
    if (!p) return false;
    Object.assign(searchUi, { q: p.q, dq: p.q, sq: p.q, sem: null, note: null, open: {}, full: {}, kwOpen: false, focus: false, shared: p.clips, sharedCode: code });
    tab(code);
    return true;
  }
  // الرابط المفتوح يُحفظ في هذا التبويب وحده، فتبقى النتائج عند إعادة تحميل الصفحة، ويُمسح مع إغلاق التبويب أو عند بحث جديد
  const TAB_KEY = 'sharedResults';
  function tab(code) {
    try { if (code) sessionStorage.setItem(TAB_KEY, code); else sessionStorage.removeItem(TAB_KEY); } catch (e) {}
  }
  function restore() {
    if (searchUi.q || searchUi.sharedCode) return;
    try { const code = sessionStorage.getItem(TAB_KEY); if (code && !open(code)) tab(null); } catch (e) {}
  }

  // كلام الجملة من التفريغ: في موضعه، وإلا فحيث تطابق البصمة في الدقيقة نفسها، وإلا فلا تظهر
  function quote(lid, [m, at, len, h]) {
    const text = search.minuteText(lid, num(m)), a = num(at), n = num(len);
    if (!text || !(n > 0)) return null;
    if (hash(text.substr(a, n)) === h) return text.substr(a, n);
    for (let i = 0; i + n <= text.length; i++) if (hash(text.substr(i, n)) === h) return text.substr(i, n);
    return null;
  }
  const results = (clips) => clips.map(c => ({
    lid: c.lid, minute: c.minute, endMin: c.endMin, best: c.best, text: '',
    quotes: c.qs.map(x => quote(c.lid, x)).filter(Boolean),
    sec: Math.min(LECTURE_BY_ID[c.lid].normal - 1, (c.minute - 1) * 60),
    end: Math.min(LECTURE_BY_ID[c.lid].normal, c.endMin * 60),
  }));

  // نص التفريغ يُجهَّز مع فتح صفحة البحث، فالنسخ فوري في العادة
  function copy(q, list) {
    search.load().then(() => {
      if (search.state !== 'ready') return flashToast(t('searchNeedNet'));
      return copyText(make(q, list)).then(() => flashToast(t('resultsLinkCopied')), () => {});
    });
  }
  return { make, open, restore, forget: () => tab(null), results, copy };
})();

// =====================
// «استمع للكل»: تشغيل نتائج البحث بالمعنى واحدة بعد الأخرى في المشغل نفسه.
// كل مقطع من دقيقته إلى نهايته (2 إلى 5 دقائق)، مع خفوت قصير بين المقاطع.
// ينتهي إن غيّر المستخدم اللقاء أو موضعه، أو فتح صفحة اللقاء ليكمل الاستماع
// =====================
const SEM_FADE_MS = 600;
const semQueue = {
  clips: [], i: -1, on: false, src: null, busy: false, startedAt: 0, listeners: new Set(),
  notify() { this.listeners.forEach(fn => fn()); },
  start(player, clips, src) {
    if (!clips.length) return;
    Object.assign(this, { clips, i: -1, on: true, src, busy: false });
    this.go(player, 0, false);
  },
  stop() {
    if (!this.on) return;
    Object.assign(this, { on: false, busy: false, i: -1, clips: [], src: null });
    this.notify();
  },
  go(player, i, fade) {
    const play = () => {
      if (!this.on) return;
      if (i >= this.clips.length) { player.stop(); semFadeIn(player); this.stop(); return; }
      this.i = i; this.startedAt = Date.now(); this.busy = false;
      const c = this.clips[i];
      playAtSec(player, c.lid, c.start);
      semFadeIn(player);
      this.notify();
    };
    if (fade) { this.busy = true; semFadeOut(player, play); } else play();
  },
  next(player) { if (this.on && !this.busy) this.go(player, this.i + 1, true); },
};
function semFadeOut(player, done) {
  const a = player.audioRef && player.audioRef.current;
  if (!a || IS_IOS || a.paused) { done(); return; }
  const t0 = Date.now();
  const id = setInterval(() => {
    const k = Math.min(1, (Date.now() - t0) / SEM_FADE_MS);
    try { a.volume = Math.max(0, 1 - k); } catch (e) {}
    if (k >= 1) { clearInterval(id); done(); }
  }, 40);
}
function semFadeIn(player) {
  const a = player.audioRef && player.audioRef.current;
  if (!a) return;
  if (IS_IOS) return;
  const t0 = Date.now();
  try { a.volume = 0; } catch (e) {}
  const id = setInterval(() => {
    const k = Math.min(1, (Date.now() - t0) / SEM_FADE_MS);
    try { a.volume = k; } catch (e) {}
    if (k >= 1) clearInterval(id);
  }, 40);
}
// مدة الاستماع الفعلية للمقطع: في النسخة التي ستعمل، أي بعد حذف السكتات إن كان متاحًا لهذا المستخدم في هذا اللقاء.
// السكتات تُقفز في الملف نفسه، فبداية المقطع ونهايته بثواني اللقاء الأصلي لا تتغير
function clipListenSecs(r) {
  const len = Math.max(60, r.end - r.sec);
  if (silences.available(r.lid) && !silenceLocked(r.lid)) {
    silences.load(r.lid);
    if (silences.ready(r.lid)) return silences.speechLeft(r.lid, r.sec, r.end);
  }
  return len;
}
function clipDurText(sec) {
  const m = sec / 60;
  if (m < 1.5) return t('semDurOne');
  const n = Math.round(m);
  return n === 2 ? t('semDurTwo') : n <= 10 ? t('semDur', { n }) : t('semDurMany', { n });
}
function useSemQueueVersion() {
  const [, setV] = useState(0);
  useEffect(() => { const fn = () => setV(v => v + 1); semQueue.listeners.add(fn); return () => semQueue.listeners.delete(fn); }, []);
}
// يراقب موضع التشغيل: عند نهاية المقطع ينتقل للتالي، وإن تدخّل المستخدم ينتهي التشغيل المتتابع
function useSemQueueWatch(player, route) {
  useEffect(() => {
    if (!semQueue.on || semQueue.busy) return;
    const c = semQueue.clips[semQueue.i];
    if (!c) return;
    if (Date.now() - semQueue.startedAt < 3000) return;
    // مقطع ينتهي بنهاية اللقاء: المشغّل ينتقل وحده للقاء التالي، فيُعدّ ذلك نهاية المقطع لا تدخلًا من المستخدم
    const atLecEnd = c.end >= LECTURE_BY_ID[c.lid].normal - 3;
    if (player.mode !== 'lecture' || player.lectureId !== c.lid || player.variant !== 'normal') {
      if (atLecEnd && player.mode === 'lecture') semQueue.next(player); else semQueue.stop();
      return;
    }
    const t = player.currentTime;
    // حذف السكتات قد يقفز فوق نهاية المقطع مباشرة، فما بعد النهاية بقليل يُعدّ نهاية لا تدخلًا
    if (t >= c.end - 0.8 && t <= c.end + 180) { semQueue.next(player); return; }
    if (t < c.start - 5 || t > c.end) semQueue.stop();
  }, [player.currentTime, player.lectureId, player.mode, route.page]);
}

function useSearchVersion() {
  const [, setV] = useState(0);
  useEffect(() => search.subscribe(() => setV(v => v + 1)), []);
}

function SearchPage({ player }) {
  useSearchVersion();
  useProgressVersion();
  const online = useOnline();
  const [q, setQ] = useState(searchUi.q);
  const [dq, setDq] = useState(searchUi.q);
  const [sq, setSq] = useState(searchUi.sq);
  const [sem, setSem] = useState(searchUi.sem);
  const [note, setNote] = useState(searchUi.note);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(searchUi.open);
  const [full, setFull] = useState(searchUi.full);
  const [sheet, setSheet] = useState(null);     // المقطع المفتوح للقراءة
  const [kwOpen, setKwOpen] = useState(searchUi.kwOpen);
  const inputRef = useRef(null);
  const reqRef = useRef(0);
  const st = search.state;

  // فهرس الكلمات يُجهَّز دائمًا، فيكون جاهزًا عند انقطاع الإنترنت
  useEffect(() => { search.load(); }, []);
  // الكتابة لأول مرة أو الدخول من شريط البحث: لوحة المفاتيح تظهر مباشرة. والرجوع إلى نتائج سابقة: تبقى مخفية
  useEffect(() => {
    if ((!searchUi.q || searchUi.focus) && inputRef.current) inputRef.current.focus();
    searchUi.focus = false;
  }, []);
  // رابط نتائج: تُعرض مقاطعه نفسها بعد تجهيز نص التفريغ، بلا بحث جديد
  const [sharedBusy, setSharedBusy] = useState(!!searchUi.shared);
  const openShared = () => {
    const clips = searchUi.shared, id = ++reqRef.current;
    setSharedBusy(true); setNote(null); searchUi.note = null;
    search.load().then(() => {
      if (id !== reqRef.current) return;
      setSharedBusy(false);
      if (search.state !== 'ready') { setNote('fail'); searchUi.note = 'fail'; return; }
      const s2 = { q: searchUi.sq, results: resultsLink.results(clips), lg: null };
      searchUi.shared = null; searchUi.sem = s2; setSem(s2);
    });
  };
  useEffect(() => { if (searchUi.shared) openShared(); }, []);
  // بحث جديد أو مسح: لم تعد الصفحة صفحة الرابط
  const leaveShared = () => {
    searchUi.shared = null; searchUi.sharedCode = null; setSharedBusy(false);
    resultsLink.forget();
  };
  useEffect(() => {
    searchUi.q = q;
    const id = setTimeout(() => setDq(q), 200);
    return () => clearTimeout(id);
  }, [q]);

  // بلا إنترنت: البحث بالكلمات أثناء الكتابة. ومع الإنترنت: البحث بالمعنى عند الضغط على زر البحث
  const kwQuery = online ? (note === 'none' ? '' : note ? sq : '') : dq;
  const res = useMemo(() => (st === 'ready' && kwQuery ? search.run(kwQuery) : null), [kwQuery, st]);
  useEffect(() => { if (kwQuery !== searchUi.dq) { searchUi.dq = kwQuery; searchUi.open = {}; setOpen({}); } }, [kwQuery]);
  // تحت نتائج المعنى: نتائج الكلمات نفسها لنفس النص، مطويّة
  const semOn = online && !note && !!sem && sem.q === sq;
  useSemQueueVersion();
  useSilencesVersion();
  const qOn = semQueue.on && semOn && semQueue.src === sem;
  const extra = useMemo(() => (semOn && st === 'ready' ? search.run(sq) : null), [semOn, sq, st]);

  const remember = (patch) => Object.assign(searchUi, patch);
  const run = (text) => {
    text = String(text || '').trim();
    if (srNormalize(text).replace(/ /g, '').length < 2) return;
    const id = ++reqRef.current;
    leaveShared();
    setSq(text); setFull({}); setKwOpen(false); remember({ sq: text, full: {}, kwOpen: false });
    if (navigator.onLine === false) { setSem(null); setNote('offline'); remember({ sem: null, note: 'offline' }); return; }
    setBusy(true);
    semantic.query(text)
      .then(r => {
        if (id !== reqRef.current) return;
        // بحث نجح ولم يجد ما يناسب: رسالة، لا نتائج بعيدة
        if (r.none) { setSem(null); setNote('none'); remember({ sem: null, note: 'none' }); return; }
        if (!r.results.length) throw { kind: 'error' };
        const s2 = { q: text, results: r.results, lg: r.lg };
        setSem(s2); setNote(null); remember({ sem: s2, note: null });
      })
      .catch(e => {
        if (id !== reqRef.current) return;
        const n = e && e.kind === 'offline' ? 'offline' : 'fail';
        setSem(null); setNote(n); remember({ sem: null, note: n });
      })
      .finally(() => { if (id === reqRef.current) setBusy(false); });
  };
  const submit = (e) => {
    e.preventDefault();
    if (inputRef.current) inputRef.current.blur();
    if (online) run(q);
  };
  // زر X: يمسح النص والنتائج. والنتائج لا تُحفظ إلا في ذاكرة الصفحة، فتختفي بإغلاق الموقع أو إعادة تحميله
  const clear = () => {
    leaveShared();
    setQ(''); setDq(''); setSq(''); setSem(null); setNote(null); setFull({}); setOpen({}); setKwOpen(false);
    Object.assign(searchUi, { q: '', dq: '', sq: '', sem: null, note: null, open: {}, full: {}, kwOpen: false });
    ++reqRef.current;
    if (inputRef.current) inputRef.current.focus();
  };
  const expand = (lid) => { const o = Object.assign({}, open, { [lid]: true }); searchUi.open = o; setOpen(o); };
  const toggleFull = (key) => { if (!full[key] && sem) semantic.opened(sem.lg); const f = Object.assign({}, full, { [key]: !full[key] }); searchUi.full = f; setFull(f); };
  const openHit = (group, hit, hq) => {
    searchUi.active = { q: hq.trim(), lid: group.lid, hits: group.hits, i: group.hits.indexOf(hit) };
    playAtSec(player, group.lid, hit.sec);
    go('#/lecture/' + group.lid);
  };
  // التشغيل من نتيجة: يبقى المستخدم في صفحة البحث، ويعمل الصوت في المشغل الصغير
  // «استمع للمقطع»: يشغّل المقطع وحده ثم يتوقف عند نهايته، دون شريط «المقطع ١ من ٥»
  const openSem = (r) => {
    if (sem) semantic.opened(sem.lg);
    semQueue.start(player, [{ lid: r.lid, start: r.sec, end: r.end }], null);
  };
  const playAll = () => {
    if (!sem) return;
    semantic.opened(sem.lg);
    semQueue.start(player, sem.results.map(r => ({ lid: r.lid, start: r.sec, end: r.end })), sem);
  };

  const typed = q.trim();
  const shown = online ? sq : typed;                 // النص الذي تُعرض نتائجه الآن
  const waiting = online && typed !== sq && !busy;    // نص جديد لم يُرسل بعد
  const harm = !!typed && !waiting && srIsHarm(shown);

  const home = html`<div className="srch-home">
  </div>`;

  // نتائج الكلمات (بلا إنترنت أو عند تعذّر البحث بالمعنى)
  const keywordBody = (res, hq, nested) => {
    if (st !== 'ready') {
      return st === 'loading' || st === 'idle'
        ? html`<p className="srch-state"><span className="spinner small"></span>${!search.everReady && html`<span>${t('searchLoading')}</span>`}</p>`
        : html`<p className="srch-state">${t('searchNeedNet')}</p>`;
    }
    if (!res) return null;
    if (!res.places) return html`<p className="srch-state">${t('searchNone', { q: hq.trim() })}</p>`;
    return html`<div className="srch-res">
      ${!nested && html`<p className="srch-count">${t('searchCount', { places: placesText(res.places), lectures: lecturesText(res.lectures) })}</p>`}
      ${res.groups.map(g => {
        const all = open[g.lid] || g.hits.length <= SEARCH_SHOWN + 1;
        const list = all ? g.hits : g.hits.slice(0, SEARCH_SHOWN);
        return html`<div className="sr-group" key=${g.lid}>
          <div className="sr-head"><b>${LECTURE_BY_ID[g.lid].title}</b><i>${g.hits.length}</i></div>
          ${list.map(h => html`<button className="sr-row" key=${h.minute} onClick=${() => openHit(g, h, hq)}>
            <span className="sr-time"><${Icon} name="play" size=${10} /><bdi dir="ltr">${fmtTime(h.sec)}</bdi></span>
            <span className="sr-body">
              <span className="sr-txt"><${SearchSnippet} snip=${h.snip} /></span>
              ${heardAt(g.lid, h.sec) && html`<span className="sr-heard"><${Icon} name="check" size=${12} />${t('searchHeard')}</span>`}
            </span>
          </button>`)}
          ${!all && html`<button className="sr-more" onClick=${() => expand(g.lid)}>${t('searchMore', { n: g.hits.length - SEARCH_SHOWN })}</button>`}
        </div>`;
      })}
    </div>`;
  };

  // نتائج الكلمات نفسها مطويّة في سطر واحد، تحت نتائج المعنى أو تحت رسالة التعذّر
  const keywordFold = (kw) => kw && kw.places > 0 && html`<div className="sem-kw">
    <button className="sem-kw-row" onClick=${() => { setKwOpen(!kwOpen); searchUi.kwOpen = !kwOpen; }} aria-expanded=${kwOpen}>
      <span>${t('semWords', { n: kw.places })}</span><${Icon} name=${kwOpen ? 'chevUp' : 'chevDown'} size=${16} />
    </button>
    ${kwOpen && keywordBody(kw, sq, true)}
  </div>`;

  let body;
  if (!typed || waiting) {
    body = home;
  } else if (sharedBusy) {
    body = html`<p className="srch-state"><span className="spinner small"></span></p>`;
  } else if (busy) {
    body = html`<p className="srch-state"><span className="spinner small"></span><span>${t('semLoading')}</span></p>`;
  } else if (semOn) {
    body = html`<div className="srch-home">
      <h3 className="sem-h">${t('semHead')}</h3>
      <div className="sem-top">
      ${qOn
        ? html`<div className="sem-queue" role="status">
            <span className="sem-queue-at"><${Icon} name="play" size=${11} />${t('semClip', { n: semQueue.i + 1, total: semQueue.clips.length })}</span>
            <button className="sem-next" onClick=${() => semQueue.next(player)} aria-label=${t('semNext')} title=${t('semNext')}><${Icon} name="toLeft" size=${17} /></button>
          </div>`
        : html`<button className="sem-all" onClick=${playAll}><${Icon} name="play" size=${12} />${t('semAll')}</button>`}
        <button className="sem-link" onClick=${() => resultsLink.copy(sem.q, sem.results)} aria-label=${t('resultsLinkCopy')} title=${t('resultsLinkCopy')}><${Icon} name="link" size=${17} /></button>
      </div>
      <div className="sem-list">
        ${sem.results.map(r => {
          const key = r.lid + ':' + r.minute;
          const now = player.mode === 'lecture' && player.lectureId === r.lid && player.variant === 'normal'
            && player.currentTime >= r.sec - 1 && player.currentTime < r.end;
          return html`<div className=${'sem-card' + (now ? ' now' : '')} key=${key}>
            <div className="sem-lec">${LECTURE_BY_ID[r.lid].title}</div>
            <div className="sem-sub">${t('semStarts', { m: r.minute })} · ${clipDurText(clipListenSecs(r))}</div>
            <button className="sem-share" onClick=${() => { if (sem) semantic.opened(sem.lg); copyLectureLink(r.lid, r.sec); }} aria-label=${t('copyLinkAt')} title=${t('copyLinkAt')}><${Icon} name="link" size=${16} /></button>
            ${r.quotes.length > 0 && html`<p className="sem-q">«${r.quotes.join(' … ')}»</p>`}
            <div className="sem-act">
              <button className="sem-play" onClick=${() => openSem(r)}><${Icon} name="play" size=${11} />${t('semPlay')}</button>
              <button className="sem-more" onClick=${() => { if (sem) semantic.opened(sem.lg); setSheet(r); }}>
                ${t('semFullClip')}<${Icon} name="chevUp" size=${15} />
              </button>
            </div>
          </div>`;
        })}
      </div>
      ${keywordFold(extra)}
    </div>`;
  } else if (online && note === 'none') {
    body = html`<p className="sem-off" role="status"><${Icon} name="infoCircle" size=${15} /><span>${t('semNone')}</span></p>`;
  } else if (online && note !== 'offline') {
    // تعذّر البحث بعد الإعادة الصامتة: زر للإعادة، ونتائج الكلمات مطويّة تحته
    body = html`<div className="srch-home">
      <div className="sem-off sem-failed" role="status"><${Icon} name="infoCircle" size=${15} /><span>${t('semFail')}</span>
        <button className="sem-play" onClick=${() => (searchUi.shared ? openShared() : run(sq))}>${t('semRetry')}</button>
      </div>
      ${keywordFold(res)}
    </div>`;
  } else {
    body = html`<${React.Fragment}>
      <p className="sem-off"><${Icon} name="wifiOff" size=${15} /><span>${t('semOffline')}</span></p>
      ${keywordBody(res, kwQuery)}
    <//>`;
  }

  return html`<div className="page search-page">
    <div className="topbar srch-top">
      <button className="top-cmt" onClick=${() => goBack('#/course')} aria-label=${t('back')}><${Icon} name="back" size=${18} /></button>
      <form className="srch-field" role="search" onSubmit=${submit}>
        <${Icon} name="search" size=${18} />
        <input ref=${inputRef} type="search" value=${q} onChange=${e => setQ(e.target.value)}
          placeholder=${t('searchPlaceholder')} aria-label=${t('searchBtn')} enterKeyHint="search"
          name="q-noautofill" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck=${false} maxLength=${120} />
        ${q && html`<button type="button" className="srch-clear" onClick=${clear} aria-label=${t('searchClear')}><${Icon} name="x" size=${13} /></button>`}
      </form>
      <${InfoTip} label=${t('infoLabel')} text=${t('semNote')}><br /><br />${t('semLog')}<//>
    </div>
    ${harm && html`<div className="sem-help" role="note"><${Icon} name="heart" size=${18} /><span>${t('semHelp')}</span></div>`}
    ${body}
    ${sheet && html`<${ClipSheet} r=${sheet} player=${player} onClose=${() => setSheet(null)} />`}
  </div>`;
}

// «عرض المقطع كاملًا»: نافذة من أسفل للقراءة فقط، فيها كلام المقطع دقيقة دقيقة، والجملتان المختارتان ملوّنتان.
// إن كان المقطع يعمل الآن تُميَّز الدقيقة الحالية وتتبعها النافذة، ويتوقف التتبع بمجرد أن يلمس المستخدم النافذة،
// فيظهر زر للعودة إلى الجزء الحالي. الدقائق بتوقيت اللقاء نفسه، كما في المشغّل
function ClipSheet({ r, player, onClose }) {
  const [texts, setTexts] = useState(null);
  const [err, setErr] = useState(false);
  const [follow, setFollow] = useState(true);
  const boxRef = useRef(null);
  const minRefs = useRef({});
  const load = () => { setErr(false); setTexts(null); semantic.clip(r.lid, r.minute, r.endMin).then(setTexts, () => setErr(true)); };
  useEffect(load, [r.lid, r.minute, r.endMin]);
  const playing = player.mode === 'lecture' && player.lectureId === r.lid && player.variant === 'normal'
    && player.currentTime >= r.sec - 1 && player.currentTime < r.end + 1;
  const cur = playing ? Math.floor(player.currentTime / 60) + 1 : null;
  useEffect(() => {
    if (!follow || !cur || !texts || !boxRef.current) return;
    const el = minRefs.current[cur];
    if (!el) return;
    const box = boxRef.current;
    box.scrollTo({ top: Math.max(0, el.offsetTop - box.clientHeight / 4), behavior: 'smooth' });
  }, [cur, follow, !!texts]);
  const stopFollow = () => { if (follow) setFollow(false); };
  const mins = texts ? Object.keys(texts).map(Number).sort((a, b) => a - b) : [];
  return html`<div className="modal-back" data-swipe="1" onClick=${onClose}>
    <div ref=${boxRef} className="modal recent-sheet clip-sheet" role="dialog" aria-modal="true" aria-label=${LECTURE_BY_ID[r.lid].title}
      onClick=${e => e.stopPropagation()} onTouchStart=${stopFollow} onWheel=${stopFollow} onPointerDown=${stopFollow}>
      <h2>${LECTURE_BY_ID[r.lid].title}</h2>
      <p className="sem-sub">${t('semStarts', { m: r.minute })} · ${clipDurText(clipListenSecs(r))}</p>
      ${err ? html`<p className="form-error">${t('syncFailed')} <button className="link-btn" onClick=${load}>${t('retry')}</button></p>`
        : !texts ? html`<p className="srch-state"><span className="spinner small"></span></p>`
        : mins.map(n => html`<div key=${n} ref=${el => { minRefs.current[n] = el; }} className=${'clip-min' + (n === cur ? ' cur' : '')}>
            <p className="clip-min-h">${t('semMinute', { m: n })}</p>
            <p className="clip-min-t" dir="auto"><${SemMarked} text=${texts[n]} quotes=${n === r.best ? r.quotes : []} /></p>
          </div>`)}
      ${playing && !follow && html`<button className="clip-now" onClick=${e => { e.stopPropagation(); setFollow(true); }}>${t('semBackToNow')}</button>`}
    </div>
  </div>`;
}

// نص الدقيقة كاملًا مع تلوين الجملتين المختارتين
function SemMarked({ text, quotes }) {
  const spots = [];
  quotes.forEach(qt => { const a = text.indexOf(qt); if (a >= 0) spots.push([a, a + qt.length]); });
  spots.sort((x, y) => x[0] - y[0]);
  const parts = [];
  let at = 0;
  spots.forEach(([a, b], i) => {
    if (a < at) return;
    if (a > at) parts.push(text.slice(at, a));
    parts.push(html`<mark key=${i}>${text.slice(a, b)}</mark>`);
    at = b;
  });
  parts.push(text.slice(at));
  return html`<${React.Fragment}>${parts}<//>`;
}

// شريط البحث في الصفحة الرئيسية وصفحة الكورس: يفتح صفحة البحث ولوحة المفاتيح ظاهرة
function SearchBar() {
  return html`<button className="home-search" onClick=${() => { searchUi.focus = true; go('#/search'); }} aria-label=${t('searchBtn')}>
    <${Icon} name="search" size=${20} /><span>${t('searchPlaceholder')}</span>
  </button>`;
}

// بطاقة البحث في صفحة اللقاء: الكلمة، ورقم النتيجة، والتنقل بين مواضعها في هذا اللقاء
function SearchHitCard({ act, onJump, onClose }) {
  const n = act.hits.length;
  const i = act.i;
  return html`<div className="sq-card">
    <div className="sq-top">
      <${Icon} name="search" size=${15} /><span className="q">«${act.q}»</span><span className="sp"></span>
      ${n > 1 && html`<span className="sq-nav">
        <button disabled=${i <= 0} onClick=${() => onJump(i - 1)} aria-label=${t('searchPrev')}><${Icon} name="chevUp" size=${16} /></button>
        <span>${t('searchOf', { i: i + 1, n })}</span>
        <button disabled=${i >= n - 1} onClick=${() => onJump(i + 1)} aria-label=${t('searchNext')}><${Icon} name="chevDown" size=${16} /></button>
      </span>`}
      <button className="sq-x" onClick=${onClose} aria-label=${t('searchClose')}><${Icon} name="x" size=${16} /></button>
    </div>
    <p className="sq-txt"><${SearchSnippet} snip=${act.hits[i].snip} /></p>
  </div>`;
}

// إغلاق الشريط السفلي بـ×: حالة مشتركة، لأن زر الكورس الأخضر يتبعها أيضًا
const miniBar = {
  closed: false,
  subs: new Set(),
  set(v) { if (this.closed === v) return; this.closed = v; this.subs.forEach(f => f()); },
};
function useMiniClosed() {
  const [, force] = useState(0);
  useEffect(() => { const f = () => force(x => x + 1); miniBar.subs.add(f); return () => miniBar.subs.delete(f); }, []);
  return miniBar.closed;
}

function CoursePage({ player, users }) {
  useStaffVersion();
  useProgressVersion();
  useOfflineVersion();
  const online = useOnline();
  const sum = progress.summary();
  const lap = progress.lap();          // بعد إكمال الكورس: الجولة الحالية بدل الجولة الأولى
  const contId = progress.continueId();
  useSil(player, contId);             // مواضع السكتات للقاء الزر الأخضر، لحساب دقائقه الباقية
  const counts = useCommentCounts();
  const feed = useRecentFeed(100);
  const newBy = {};
  feed.forEach(c => { if (isNewComment(c, c.l)) newBy[c.l] = true; });
  const saved = offline.usage();

  const [recentOpen, setRecentOpen] = useState(false);
  const [doneOpen, setDoneOpen] = useState(false);
  // الزر الأخضر حسب ما في الشريط السفلي (المشغل فيه البرق والرجوع 15، فهو المكان الأفضل للاستماع):
  // - فيه اللقاء الذي عليه الدور: لا يظهر الزر، ويبقى الشريط
  // - فيه لقاء آخر: «عُد إلى ترتيب الكورس»، والضغط يشغّل لقاء الترتيب في الشريط دون مغادرة الصفحة
  // - الشريط فارغ أو مغلق: «أكمل من حيث توقفت» كما كان
  const miniClosed = useMiniClosed();
  const barLecture = !miniClosed && player.mode === 'lecture' ? player.lectureId : null;
  const barHasCont = !!contId && barLecture === contId && player.variant === 'normal';
  const barOther = !!barLecture && !barHasCont;
  const continueNow = () => {
    playContinue(player, contId);
    if (!barOther) go('#/lecture/' + contId);
  };
  const removeAll = () => { if (window.confirm(t('dlRemoveAllConfirm'))) offline.removeAll(); };

  // ما اكتمل في الجولة الحالية يجتمع في «اكتملت» مطويًّا في أول القائمة، والباقي تحته بترتيب الكورس.
  // بعد إكمال الكورس كله تبدأ جولة جديدة، فتخرج اللقاءات كلها ثم يمتلئ «اكتملت» من جديد
  const doneInLap = (id) => (lap ? progress.rounds(id) >= lap.n : progress.isDone(id));
  const ordered = COURSE_ORDER.filter(id => LECTURE_BY_ID[id]);
  const doneIds = ordered.filter(doneInLap);
  const headLeft = COURSE_HEAD.filter(id => LECTURE_BY_ID[id] && !doneInLap(id));
  const headDone = COURSE_HEAD.filter(id => LECTURE_BY_ID[id] && doneInLap(id));
  const restLeft = ordered.filter(id => !COURSE_HEAD.includes(id) && !doneInLap(id));
  // صف لقاء في القائمة. الأساسيات (COURSE_HEAD) داخل إطار أخضر، وعدّادها للجولة الحالية
  const lessonRow = (id) => {
    const pct = progress.percent(id);
    const done = progress.isDone(id);
    const k = progress.rounds(id);
    const rp = progress.roundPct(id);
    const n = counts[id] || 0;
    const playing = player.isPlaying && player.mode === 'lecture' && player.lectureId === id;
    const isSaved = offline.has('normal', id);
    const isPartial = !isSaved && offline.state('normal', id).st === 'partial';
    return html`<li key=${id}>
      <button id=${'lesson-' + id} className=${'lesson' + (playing ? ' lesson-playing' : '') + (done ? ' lesson-done' : '')}
          onClick=${() => go('#/lecture/' + id)}>
        <span className="lesson-body">
          <span className="lesson-title">${listTitle(id)}</span>
          <span className="lesson-meta">
            ${fmtTime(LECTURE_BY_ID[id].normal)}
            ${done ? (rp > 0 ? html`<span className="meta-round" style=${{ '--lv': LVL_COLORS[Math.min(LVL_MAX, k + 1)] }}> · ${lapName(k + 1)} <${Pct} value=${rp + '%'} /></span>`
              : k >= 2 ? html`<span> · ${t('doneTimesLabel', { times: timesText(k) })}</span>` : '')
              : pct ? html`<span> · ${t('heardLabel')} <${Pct} value=${pct + '%'} /></span>` : ''}
            ${playing ? html`<span> · ${t('playingHere')}</span>` : ''}
          </span>
          ${pct > 0 && !done && html`<${HeardBar} id=${id} />`}
        </span>
        ${(done || n > 0 || newBy[id] || notes.has(id) || isSaved || isPartial) && html`<span className="lesson-side">
          ${done && html`<${LectureRing} id=${id} size=${26} />`}
          ${isSaved && html`<span className="note-badge" aria-label=${t('dlDone')}><${Icon} name="saved" size=${14} /></span>`}
          ${isPartial && html`<span className="note-badge dl-partial-badge" aria-label=${t('dlPartialBadge')}><${Icon} name="download" size=${14} /></span>`}
          ${notes.has(id) && html`<span className="note-badge" aria-label=${t('lectureHasNotes')}><${Icon} name="note" size=${13} /></span>`}
          ${n > 0 && html`<span className=${'c-badge' + (newBy[id] ? ' new' : '')} aria-label=${t('commentsCount', { n })}><${Icon} name="chat" size=${13} />${n}</span>`}
        </span>`}
      </button>
    </li>`;
  };

  return html`<div className="page course">
    <div className="topbar">
      <div className="top-icons">
        ${staff.isStaff && html`<${RecentButton} onOpen=${() => setRecentOpen(true)} />`}
        <button className="top-cmt" onClick=${() => { searchUi.focus = true; go('#/search'); }} aria-label=${t('searchBtn')}>
          <${Icon} name="search" size=${18} />
        </button>
      </div>
      <div className="top-left"><${NameChip} badgeOnly /></div>
    </div>

    <div className="panel summary tint-course sum-compact">
      <div className="sum-row">
        <${SumRing} value=${lap ? lap.percent : sum.percent} />
        <div className="sum-txt">
          <h1>${t('coursePageTitle')}</h1>
          <span className="sum-sub">${lap ? t('lapDoneOf', { lap: lapName(lap.n), done: lap.done, count: lecturesText(lap.count) })
            : t('doneOf', { done: sum.done, count: lecturesText(sum.count) })}</span>
        </div>
        <${InfoTip} label=${t('infoLabel')} text=${t('courseInfo')}>
          <span className="pop-extra">
            ${!RADIO_ENABLED && html`<${TotalStats} />`}
            <span className="pop-online"><${LiveDot} />${t('onlineNow', { n: Math.max(1, users.length) })}</span>
            <button className="pop-report" onClick=${() => go('#/report')}><${Icon} name="chart" size=${15} />${t('report')}</button>
          </span>
          ${(saved.count > 0 || saved.partial > 0) && html`<span className="dl-pop dl-pop-extra">
            <span>${saved.count > 0 ? t('dlUsage', { n: saved.count, size: fmtSize(saved.bytes) }) : t('dlUsagePartialOnly', { n: saved.partial, size: fmtSize(saved.bytes) })}</span>
            ${saved.count > 0 && saved.partial > 0 && html`<span>${t('dlUsagePartial', { n: saved.partial })}</span>`}
            <button className="small-btn danger" onClick=${removeAll}>${t('dlRemoveAll')}</button>
          </span>`}
        <//>
      </div>
      ${contId && !barHasCont && (() => {
        // اسم اللقاء الذي عليه الدور، وتحته «أكمل من حيث توقفت» والدقائق الباقية منه
        const dur = LECTURE_BY_ID[contId].normal || 0;
        const inBar = player.mode === 'lecture' && player.lectureId === contId && player.variant === 'normal';
        const pos = Math.min(dur, inBar ? progress.position(contId) : progress.startAt(contId));
        const left = Math.max(1, Math.round(contTimeLeft(player, contId, pos, dur) / 60));
        const label = barOther ? t('backToOrder') : lap ? t('lapContinue', { lap: lapName(lap.n) }) : progress.hasAny() ? t('continueFrom') : t('startCourse');
        return html`<button className="cta cta-next" onClick=${continueNow}>
          <span className="cn-play" aria-hidden="true"><${Icon} name="play" size=${14} /></span>
          <span className="cn-txt">
            <b>${listTitle(contId)}</b>
            <small>${progress.hasAny() || lap ? label + ' · ' + t('minutesLeft', { n: left }) : label}</small>
          </span>
        </button>`;
      })()}
    </div>
    ${!RADIO_ENABLED && html`<${IntroNotes} player=${player} />`}

    ${!online && html`<p className="tab-hint warn">${t('offlineOnlySaved')}</p>`}

    ${recentOpen && staff.isStaff && html`<${RecentSheet} player=${player} onClose=${() => setRecentOpen(false)} />`}

    <ol className="lessons">
      ${doneIds.length > 0 && html`<li className=${'done-group' + (doneOpen ? ' open' : '')}>
        <button className="done-head" onClick=${() => setDoneOpen(!doneOpen)} aria-expanded=${doneOpen}>
          <span className="core-leaf"><${Icon} name="check" size=${15} /></span>
          <b>${t('doneGroup', { n: doneIds.length })}</b>
          <span className="done-chev"><${Icon} name="chevDown" size=${16} /></span>
        </button>
        ${doneOpen && html`<ol className="lessons done-list">
          ${headDone.length > 0 && html`<li className=${'core-group' + (headDone.length === COURSE_HEAD.length ? ' core-complete' : '')}>
            <div className="core-head">
              <span className="core-leaf"><${Icon} name="leaf" size=${15} /></span>
              <b>${t('coreTitle')}</b>
              <span className="core-count">${t('doneOf', { done: headDone.length, count: lecturesText(COURSE_HEAD.length) })}</span>
            </div>
            <div className="core-bar" aria-hidden="true"><span style=${{ width: (headDone.length / COURSE_HEAD.length * 100) + '%' }}></span></div>
            <ol className="lessons core-list">${headDone.map(lessonRow)}</ol>
          </li>`}
          ${doneIds.filter(id => !COURSE_HEAD.includes(id)).map(lessonRow)}
        </ol>`}
      </li>`}
      ${headLeft.length > 0 && html`<li className="core-group">
        <div className="core-head">
          <span className="core-leaf"><${Icon} name="leaf" size=${15} /></span>
          <b>${t('coreTitle')}</b>
          <span className="core-count">${t('doneOf', { done: headDone.length, count: lecturesText(COURSE_HEAD.length) })}</span>
        </div>
        <div className="core-bar" aria-hidden="true"><span style=${{ width: (headDone.length / COURSE_HEAD.length * 100) + '%' }}></span></div>
        <ol className="lessons core-list">${headLeft.map(lessonRow)}</ol>
      </li>`}
      ${restLeft.map(lessonRow)}
    </ol>
  </div>`;
}

// =====================
// ملاحظات المستخدم الخاصة على اللقاء
// كل ملاحظة صف مستقل: وقتها على اليمين ونصها على اليسار
// «أضف ملاحظة» يلتقط وقت الاستماع لحظة الضغط، ويبقى الصوت يعمل أثناء الكتابة
// =====================
const NOTE_JUMP_BACK = 5;   // الضغط على وقت الملاحظة يرجع قبله قليلًا، لتُسمع الجملة من أولها

// محرّر ملاحظة جديدة أو موجودة. إذا أُغلقت الصفحة قبل الحفظ يُحفظ المكتوب تلقائيًا
function NoteEditor({ lid, note, sec, maxSec, getTime, onClose, saveRef }) {
  const [text, setText] = useState(note ? note.x : '');
  const [time, setTime] = useState(sec != null ? fmtTime(sec) : '');
  const [error, setError] = useState(null);
  const max = notes.room(lid, note ? note.id : null);
  const draft = useRef({ text, time });
  draft.current = { text, time };
  const closed = useRef(false);

  // يعيد الثواني، أو null بلا وقت، أو undefined إذا كان الوقت المكتوب غير صحيح
  const readTime = (v) => {
    if (!String(v).trim()) return null;
    const s = parseLooseTime(v);
    return s == null || s > maxSec ? undefined : s;
  };
  const store = (x, s) => (note ? notes.update(lid, note.id, s, x) : notes.add(lid, s, x) != null);

  // closeIfEmpty: الحفظ من زر رأس القسم يغلق المحرّر إذا لم يُكتب شيء
  const save = (e, closeIfEmpty) => {
    if (e) e.preventDefault();
    if (closeIfEmpty && !note && !text.trim()) return cancel();
    const s = readTime(time);
    if (s === undefined) return setError('mentionBadTime');
    if (!text.trim()) { if (!note) return setError('noteEmpty'); }
    if (!store(text, s)) return setError('notesFull');
    closed.current = true;
    onClose();
  };
  const cancel = () => { closed.current = true; onClose(); };
  if (saveRef) saveRef.current = () => save(null, true);
  const del = () => {
    if (!window.confirm(t('noteDeleteConfirm'))) return;
    closed.current = true;
    notes.remove(lid, note.id);
    onClose();
  };

  useEffect(() => () => {
    if (closed.current) return;
    const d = draft.current;
    if (!d.text.trim() || (note && d.text === note.x)) return;
    const s = readTime(d.time);
    store(d.text, s === undefined ? (note ? note.s : null) : s);
  }, []);

  return html`<form className="note-edit" onSubmit=${save}>
    <div className="note-edit-time">
      <input value=${time} dir="ltr" inputMode="text" autoComplete="off" placeholder=${t('noteNoTime')}
        aria-label=${t('noteTimeLabel')} onInput=${e => { setTime(e.target.value); setError(null); }} />
      <button type="button" className="link-btn" onClick=${() => { setTime(fmtTime(getTime())); setError(null); }}>${t('noteNow')}</button>
      ${time && html`<button type="button" className="link-btn muted" onClick=${() => { setTime(''); setError(null); }}>${t('noteClearTime')}</button>`}
    </div>
    <textarea value=${text} maxLength=${max} rows="3" autoFocus placeholder=${t('notePlaceholder')}
      aria-label=${t('myNotes')} onInput=${e => { setText(e.target.value); setError(null); }}></textarea>
    ${error && html`<p className="form-error">${t(error)}</p>`}
    <div className="c-actions">
      <button className="small-btn c-send" type="submit" disabled=${!note && !text.trim()}>${t('save')}</button>
      <button type="button" className="link-btn muted" onClick=${cancel}>${t('cancel')}</button>
      <span className="hint note-len">${text.length}/${max}</span>
      ${note && html`<button type="button" className="note-del" onClick=${del} aria-label=${t('delete')}><${Icon} name="trash" size=${16} /></button>`}
    </div>
  </form>`;
}

// readOnly: في الكورس عالسريع تُعرض الملاحظات للقراءة فقط، لأن أوقاتها على السرعة العادية
function NotesBox({ id, getTime, onTime, readOnly, embedded }) {
  const [, force] = useState(0);
  useEffect(() => notes.subscribe(() => force(x => x + 1)), []);
  useAccountVersion();
  const [openState, setOpen] = useState(false);
  const open = embedded || openState;
  const [edit, setEdit] = useState(null);       // { id } لملاحظة موجودة، أو { sec } لملاحظة جديدة
  const [copied, setCopied] = useState(false);
  const list = notes.list(id);
  const maxSec = LECTURE_BY_ID[id].normal;
  const full = notes.room(id, null) < 1;

  const adding = !!(open && edit && !edit.id);
  const saveRef = useRef(null);
  // الزر نفسه: يفتح ملاحظة جديدة بوقت الاستماع الحالي، وإذا كانت مفتوحة يحفظها ويغلقها
  const addNew = () => {
    if (adding && saveRef.current) return saveRef.current();
    setOpen(true); setEdit({ sec: Math.floor(getTime()), k: Date.now() });
  };
  const copyAll = async () => {
    const body = list.map(n => (n.s != null ? fmtTime(n.s) + '  ' : '') + n.x).join('\n');
    try {
      await navigator.clipboard.writeText(shortTitle(id) + '\n' + body);
      setCopied(true); setTimeout(() => setCopied(false), 2000);
    } catch (e) {}
  };

  const addBtn = !readOnly && (!full || adding) && html`<button className="note-add" onClick=${addNew}>
    <${Icon} name=${adding ? 'check' : 'plus'} size=${14} />${adding ? t('save') : t('noteAdd')}
  </button>`;
  // داخل بطاقة «ملاحظاتي | التعليقات»: المحتوى فقط، وزر الإضافة أعلاه
  const body = html`<div className="c-body">
      ${embedded && addBtn && html`<div className="notes-add-row">${addBtn}</div>`}
      ${edit && !edit.id && html`<${NoteEditor} key=${'new' + edit.k} lid=${id} sec=${edit.sec} maxSec=${maxSec}
        getTime=${getTime} onClose=${() => setEdit(null)} saveRef=${saveRef} />`}

      ${list.length === 0 && !edit && html`<p className="hint center-text">${readOnly ? t('notesNone') : t('notesEmpty')}</p>`}

      ${list.length > 0 && html`<ul className="note-list">
        ${list.map(n => (edit && edit.id === n.id
          ? html`<li key=${n.id} className="note-row editing">
              <${NoteEditor} lid=${id} note=${n} sec=${n.s} maxSec=${maxSec} getTime=${getTime} onClose=${() => setEdit(null)} />
            </li>`
          : html`<li key=${n.id} className="note-row">
              ${n.s == null ? html`<span className="note-time none" aria-hidden="true">—</span>`
                : readOnly ? html`<span className="note-time" dir="ltr">${fmtTime(n.s)}</span>`
                : html`<button className="note-time time-chip" dir="ltr" onClick=${() => onTime(Math.max(0, n.s - NOTE_JUMP_BACK))}
                    aria-label=${t('jumpTo', { t: fmtTime(n.s) })}>${fmtTime(n.s)}</button>`}
              <div className="note-text"><${CommentText} clamp=${false} text=${n.x} maxSec=${readOnly ? 0 : maxSec} onTime=${onTime} /></div>
              ${!readOnly && html`<button className="note-edit-btn" onClick=${() => setEdit({ id: n.id })} aria-label=${t('notesEdit')}>
                <${Icon} name="note" size=${15} />
              </button>`}
            </li>`))}
      </ul>`}

      ${!readOnly && full && html`<p className="hint">${t('notesFull')}</p>`}
      <div className="c-tools">
        <span className="hint notes-foot">
          ${readOnly ? t('notesFastHint') : html`<${React.Fragment}>${t('notesPrivate')}
            <${InfoTip} label=${t('infoLabel')} text=${account.loggedIn ? t('notesPrivateAcc') : t('notesPrivateLocal')} /><//>`}
        </span>
        ${list.length > 0 && html`<button type="button" className="link-btn" onClick=${copyAll}>${copied ? t('copied') : t('notesCopyAll')}</button>`}
      </div>
    </div>`;
  if (embedded) return body;

  return html`<section className="comments notes">
    <div className="notes-head">
      <button className="c-toggle" onClick=${() => setOpen(o => !o)} aria-expanded=${open}>
        <${Icon} name="note" size=${16} />
        <span>${t('myNotes')}</span>
        ${list.length > 0 && html`<span className="c-count">${list.length}</span>`}
        <span className=${'chev' + (open ? ' chev-open' : '')} aria-hidden="true">⌄</span>
      </button>
      ${addBtn}
    </div>
    <${Collapse} open=${open}>${body}<//>
  </section>`;
}

// =====================
// صفحة اللقاء
// =====================
// تاريخ نشر اللقاء بصيغة مقروءة، مثل «12 مارس 2024»
function fmtPubDate(d) {
  try {
    const [y, m, day] = d.split('-').map(Number);
    return new Date(y, m - 1, day).toLocaleDateString('ar-EG-u-nu-latn', { day: 'numeric', month: 'long', year: 'numeric' });
  } catch (e) { return d; }
}
function usePublished() {
  const [, force] = useState(0);
  useEffect(() => published.subscribe(() => force(x => x + 1)), []);
}
// سطر صغير تحت عنوان اللقاء: «نُشر في ...»، والضغط عليه يفتح المنشور الأصلي إن وُضع رابطه
function PublishedLine({ lid }) {
  usePublished();
  const p = published.get(lid);
  if (!p) return null;
  const text = t('publishedOn', { d: fmtPubDate(p.d) });
  return html`<p className="pub-line">${p.u
    ? html`<a href=${p.u} target="_blank" rel="noopener noreferrer">${text}<span className="pub-arrow"><${Icon} name="external" size=${12} /></span></a>`
    : text}</p>`;
}

// تواريخ نشر اللقاءات في صفحة المميزين (للمالك): اختيار اللقاء ثم التاريخ والرابط
function PublishedAdmin() {
  usePublished();
  const all = published.all();
  const [lid, setLid] = useState(() => COURSE_ORDER.find(id => !all[id]) || COURSE_ORDER[0]);
  const cur = all[lid];
  const [date, setDate] = useState(cur ? cur.d : '');
  const [url, setUrl] = useState(cur && cur.u ? cur.u : '');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const pick = (id) => { const p = published.all()[id]; setLid(id); setDate(p ? p.d : ''); setUrl(p && p.u ? p.u : ''); setMsg(null); };

  const save = async (e) => {
    e.preventDefault();
    setMsg(null);
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)) return setMsg('pubBadDate');
    const u = url.trim();
    if (u && !validHttpsUrl(u)) return setMsg('pubBadUrl');
    setBusy(true);
    const r = await staff.savePublished(lid, date, u);
    setBusy(false);
    setMsg(r.error || 'pubSaved');
  };
  const remove = async (id) => {
    if (!window.confirm(t('pubDeleteConfirm', { title: shortTitle(id) }))) return;
    setBusy(true); setMsg(null);
    const r = await staff.removePublished(id);
    setBusy(false);
    if (r.error) return setMsg(r.error);
    if (id === lid) { setDate(''); setUrl(''); }
  };
  const saved = COURSE_ORDER.filter(id => all[id]);

  return html`<div className="lec-admin pub-admin">
    <form onSubmit=${save}>
      <select className="name-input" value=${lid} onChange=${e => pick(e.target.value)} aria-label=${t('pubLecture')}>
        ${COURSE_ORDER.map(id => html`<option key=${id} value=${id}>${(all[id] ? '✓ ' : '') + LECTURE_BY_ID[id].title}</option>`)}
      </select>
      <label className="pub-field"><small>${t('pubDate')}</small>
        <input type="date" dir="ltr" value=${date} max="2100-12-31" onInput=${e => { setDate(e.target.value); setMsg(null); }} />
      </label>
      <label className="pub-field"><small>${t('pubUrl')}</small>
        <input dir="ltr" className="lec-url" value=${url} placeholder="https://…" autoComplete="off" autoCapitalize="off" spellCheck="false"
          onInput=${e => { setUrl(e.target.value.trim()); setMsg(null); }} />
      </label>
      <button className="cta" type="submit" disabled=${busy || !date}>${busy ? t('pleaseWait') : cur ? t('lecSaveEdit') : t('save')}</button>
      ${msg && html`<p className=${msg === 'pubSaved' ? 'hint lec-ok' : 'form-error'}>${t(msg)}</p>`}
    </form>
    ${saved.length > 0 && html`<ul className="staff-list">
      ${saved.map(id => html`<li key=${id}>
        <span><b>${shortTitle(id)}</b><br /><span className="hint">${fmtPubDate(all[id].d)}${all[id].u ? '' : ' · ' + t('pubNoLink')}</span></span>
        <span className="lec-actions">
          <button className="link-btn" disabled=${busy} onClick=${() => pick(id)}>${t('edit')}</button>
          <button className="link-btn muted" disabled=${busy} onClick=${() => remove(id)}>${t('delete')}</button>
        </span>
      </li>`)}
    </ul>`}
  </div>`;
}

// ملفات السكتات في صفحة المميزين (للمالك): اختيار اللقاء ثم رفع ملف Audacity كما هو
function SilencesAdmin() {
  useSilencesVersion();
  const [lid, setLid] = useState(COURSE_ORDER[0]);
  const [pending, setPending] = useState(null);   // { str, count, removed } بعد قراءة الملف وقبل الحفظ
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [names, setNames] = useState({});
  const saved = COURSE_ORDER.filter(id => silences.available(id));
  useEffect(() => { let on = true; staff.loadSilenceNames().then(n => { if (on) setNames(n); }); return () => { on = false; }; }, [saved.join(',')]);

  const onFile = async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    setMsg(null); setPending(null);
    if (!f) return;
    if (f.size > 500000) return setMsg('silBadFile');
    const rows = parseAudacityLabels(await f.text());
    if (!rows) return setMsg('silBadFile');
    const str = encodeSilences(rows);
    const removed = skipRangesOf(rows).reduce((s, x) => s + (x[1] - x[0]), 0);
    if (str.length > 20000) return setMsg('silTooBig');
    setPending({ str, count: rows.length, removed, name: f.name });
  };
  const save = async () => {
    if (!pending) return;
    setBusy(true); setMsg(null);
    const r = await staff.saveSilences(lid, pending.str, pending.name);
    setBusy(false);
    if (r.error) return setMsg(r.error);
    setNames(n => ({ ...n, [lid]: pending.name }));
    setPending(null); setMsg('silSaved');
  };
  const remove = async (id) => {
    if (!window.confirm(t('silDeleteConfirm', { title: shortTitle(id) }))) return;
    setBusy(true); setMsg(null);
    const r = await staff.removeSilences(id);
    setBusy(false);
    if (r.error) setMsg(r.error);
  };
  const dur = LECTURE_BY_ID[lid].normal;
  const mins = (s) => Math.round(s / 60);

  return html`<div className="lec-admin sil-admin">
    <select className="name-input" value=${lid} onChange=${e => { setLid(e.target.value); setPending(null); setMsg(null); }} aria-label=${t('pubLecture')}>
      ${COURSE_ORDER.map(id => html`<option key=${id} value=${id}>${(silences.available(id) ? '✓ ' : '') + LECTURE_BY_ID[id].title}</option>`)}
    </select>
    <label className="pub-field"><small>${t('silFile')}</small>
      <input type="file" onChange=${onFile} />
    </label>
    ${pending && html`<div className="sil-preview">
      <p>${t('silCount', { n: pending.count })}</p>
      <p>${t('silBefore', { m: mins(dur) })}</p>
      <p>${t('silAfter', { m: mins(dur - pending.removed) })}</p>
      <button className="cta" type="button" disabled=${busy} onClick=${save}>${busy ? t('pleaseWait') : silences.available(lid) ? t('lecSaveEdit') : t('save')}</button>
    </div>`}
    ${msg && html`<p className=${msg === 'silSaved' ? 'hint lec-ok' : 'form-error'}>${t(msg)}</p>`}
    ${saved.length > 0 && html`<ul className="staff-list">
      ${saved.map(id => html`<li key=${id}>
        <span><b>${shortTitle(id)}</b><br /><span className="hint" dir="auto">${names[id] && names[id] !== '-' ? names[id] : t('silNoName')}</span>
          ${silences.stamp(id) && html`<br /><span className="hint">${t('silUploadedOn', { d: new Date(silences.stamp(id)).toLocaleDateString('ar-EG-u-nu-latn', { day: 'numeric', month: 'long', year: 'numeric' }) })}</span>`}</span>
        <span className="lec-actions">
          <button className="link-btn" disabled=${busy} onClick=${() => { setLid(id); setPending(null); setMsg(null); }}>${t('silReplace')}</button>
          <button className="link-btn muted" disabled=${busy} onClick=${() => remove(id)}>${t('delete')}</button>
        </span>
      </li>`)}
    </ul>`}
  </div>`;
}

// اقتراح تحميل اللقاء عند ضعف الاتصال، ثم متابعة نسبة التحميل في السطر نفسه
function SlowNetHint({ id, onClose }) {
  useOfflineVersion();
  const s = offline.state('normal', id);
  if (s.st === 'done') return null;
  const loading = s.st === 'loading' || s.st === 'partial';
  return html`<div className="slow-net" role="status">
    <span>${loading
      ? t('slowNetLoading', { p: s.total ? Math.floor(s.loaded / s.total * 100) : 0 })
      : t('slowNetHint')}</span>
    ${!loading && html`<button className="small-btn dl-go" onClick=${() => offline.download('normal', id)}>${t('slowNetDownload')}</button>`}
    <button className="inapp-x slow-net-x" onClick=${onClose} aria-label=${t('inAppClose')}>×</button>
  </div>`;
}

const FAST_TOLD_KEY = 'sil_unlock_told';
// =====================
// «ميزان القرار»: تمرين يكتب فيه المستمع مع الكوتش
// prompts: الأوقات التي يطلب فيها الكوتش الكتابة لكل قسم (بالثواني)، compare: وقت المقارنة بين الجانبين
// الجانب الأيمن = القسمان 0 و1، والأيسر = 2 و3
// يمشي التمرين بالترتيب حتى لا يعرف المستمع ما سيأتي: يظهر كل قسم إذا كُتب فيه أو بلغ التشغيل وقته،
// ولا يظهر الجانبان والميزان إلا بعد الكتابة في الأقسام الأربعة وبلوغ وقت المقارنة (أو رؤيته من قبل)
// =====================
const BALANCE = { L02: { prompts: [1739, 2921, 3654, 4329], compare: 4870 } };
const BAL_PROMPT_SPAN = 600;          // تبقى رسالة الكتابة ظاهرة هذه المدة أو حتى الرسالة التالية
const BAL_SEEN_KEY = 'afaf_bal_seen_v1';
// المرحلة الحالية: 0..3 قسم الكتابة، 4 المقارنة، -1 لا شيء
function balStage(cfg, time) {
  const marks = [...cfg.prompts, cfg.compare];
  for (let i = marks.length - 1; i >= 0; i--) {
    if (time >= marks[i]) return time < marks[i] + BAL_PROMPT_SPAN ? i : -1;
  }
  return -1;
}
const balSum = (lid, sec) => notes.balList(lid, sec).reduce((a, r) => a + r.w, 0);
const balHas = (lid, sec) => notes.balList(lid, sec).length > 0;
const balDone = (lid) => [0, 1, 2, 3].every(s => balHas(lid, s));
const balSeen = (lid) => !!(storage.getJSON(BAL_SEEN_KEY) || {})[lid];
function balMarkSeen(lid) {
  const m = storage.getJSON(BAL_SEEN_KEY) || {};
  if (!m[lid]) { m[lid] = 1; storage.setJSON(BAL_SEEN_KEY, m); }
}
// حالة التمرين عند موضع التشغيل: الأقسام الظاهرة، وهل يظهر الميزان
function balView(lid, cfg, pos) {
  const done = balDone(lid);
  const secs = [0, 1, 2, 3].filter(s => done || balHas(lid, s) || pos >= cfg.prompts[s]);
  const reveal = done && (pos >= cfg.compare || balSeen(lid));
  return { done, secs, reveal };
}

function BalancePrompt({ stage, onGo }) {
  const compare = stage === 4;
  return html`<div className=${'bal-prompt' + (compare ? ' is-compare' : '')} role="status">
    <button className="bal-prompt-main" onClick=${onGo}>
      <span className="bal-prompt-ico"><${Icon} name=${compare ? 'scale' : 'note'} size=${17} /></span>
      <span className="bal-prompt-text">
        <small>${t(compare ? 'balPromptCompare' : 'balPromptWrite')}</small>
        <b>${compare ? t('balCompare') : t('balS' + stage)}</b>
      </span>
    </button>
  </div>`;
}

function BalRow({ lid, row, n, picking, onPick }) {
  const [val, setVal] = useState(row.x);
  useEffect(() => setVal(row.x), [row.x]);
  const save = () => { if (val.trim() !== row.x) notes.balSet(lid, row.id, { x: val }); };
  const keep = (e) => e.preventDefault();     // لا يُغلق لوحة المفاتيح عند الضغط على الأزرار
  return html`<li className=${'bal-row' + (picking ? ' picking' : '')}>
    <div className="bal-line">
      <span className="bal-n">${n}</span>
      <input className="bal-text" value=${val} maxLength=${120} enterKeyHint="done"
        onInput=${e => setVal(e.target.value)} onBlur=${save}
        onKeyDown=${e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } }} />
      <button className="bal-del" onMouseDown=${keep} onClick=${() => notes.balRemove(lid, row.id)} aria-label=${t('delete')}><${Icon} name="x" size=${13} /></button>
      <button className=${'bal-w' + (row.w ? '' : ' unset')} onMouseDown=${keep} onClick=${onPick} aria-label=${t('balWeight')}>${row.w || '؟'}</button>
    </div>
    ${picking && html`<div className="bal-pick" role="group" aria-label=${t('balWeight')}>
      ${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(w => html`<button key=${w} className=${w === row.w ? 'on' : ''} onMouseDown=${keep}
        onClick=${() => { notes.balSet(lid, row.id, { w }); onPick(null); }}>${w}</button>`)}
    </div>`}
  </li>`;
}

function BalSection({ lid, sec, open, onToggle }) {
  const rows = notes.balList(lid, sec);
  const total = rows.reduce((a, r) => a + r.w, 0);
  const [text, setText] = useState('');
  const [picking, setPicking] = useState(null);
  const full = rows.length >= BAL_MAX_ROWS;
  const add = () => {
    const id = notes.balAdd(lid, sec, text);
    if (id) { setText(''); setPicking(id); }
  };
  return html`<div className=${'bal-sec' + (open ? ' open' : '')} id=${'bal-sec-' + sec}>
    <button className="bal-sec-head" onClick=${onToggle} aria-expanded=${open}>
      <b>${t('balS' + sec)}</b>
      <span className="bal-sec-meta">${rows.length ? t('balMeta', { n: rows.length, w: total }) : t('balEmpty')}</span>
      <span className=${'chev' + (open ? ' chev-open' : '')} aria-hidden="true">⌄</span>
    </button>
    <${Collapse} open=${open}>${html`<div className="bal-sec-body">
      ${rows.length > 0 && html`<ol className="bal-rows">
        ${rows.map((r, i) => html`<${BalRow} key=${r.id} lid=${lid} row=${r} n=${i + 1}
          picking=${picking === r.id} onPick=${(v) => setPicking(v === undefined || (v && v.nativeEvent) ? (picking === r.id ? null : r.id) : v)} />`)}
      </ol>`}
      ${full ? html`<p className="bal-full">${t('balFull')}</p>`
        : html`<form className="bal-add" onSubmit=${e => { e.preventDefault(); add(); }}>
          <span className="bal-n">${rows.length + 1}</span>
          <input value=${text} maxLength=${120} placeholder=${t('balQ' + sec)} enterKeyHint="enter"
            onInput=${e => setText(e.target.value)} />
          ${text.trim() && html`<button type="submit" className="bal-add-btn" onMouseDown=${e => e.preventDefault()} aria-label=${t('balAdd')}><${Icon} name="plus" size=${16} /></button>`}
        </form>`}
    </div>`}<//>
  </div>`;
}

function BalResult({ lid }) {
  const right = balSum(lid, 0) + balSum(lid, 1);
  const left = balSum(lid, 2) + balSum(lid, 3);
  const max = Math.max(right, left) || 1;
  const tilt = Math.max(-12, Math.min(12, ((right - left) / max) * 12));
  const win = right > left;
  return html`<div className="bal-result" id="bal-result">
    <svg className="bal-svg" viewBox="0 0 220 84" aria-hidden="true">
      <path d="M104 80h12l-6-62z" className="bal-post" />
      <g className="bal-beam" style=${{ transform: 'rotate(' + tilt + 'deg)' }}>
        <line x1="30" y1="18" x2="190" y2="18" />
        <line x1="40" y1="18" x2="40" y2="42" className="bal-str" /><line x1="180" y1="18" x2="180" y2="42" className="bal-str" />
        <path d="M18 42h44a22 10 0 0 1-44 0z" className="pan-l" />
        <path d="M158 42h44a22 10 0 0 1-44 0z" className="pan-r" />
      </g>
      <circle cx="110" cy="18" r="4" className="bal-pin" />
    </svg>
    <div className="bal-totals">
      <div className="bal-total r"><b>${right}</b><small>${t('balGain')}</small><span>${t('balS0')} + ${t('balS1')}</span></div>
      <div className="bal-total l"><b>${left}</b><small>${t('balPrice')}</small><span>${t('balS2')} + ${t('balS3')}</span></div>
    </div>
    <p className="bal-verdict"><b>${t(win ? 'balWinTitle' : 'balReviewTitle')}</b>${t(win ? 'balWinText' : 'balReviewText')}</p>
  </div>`;
}

function BalanceCard({ lid, stage, view }) {
  const [, force] = useState(0);
  useEffect(() => notes.subscribe(() => force(x => x + 1)), []);
  const [openSec, setOpenSec] = useState(null);
  // عند وصول الكوتش إلى قسم: يُفتح وحده
  useEffect(() => { if (stage >= 0 && stage <= 3) setOpenSec(stage); if (stage === 4) setOpenSec(null); }, [stage]);
  useEffect(() => { if (view.reveal) balMarkSeen(lid); }, [view.reveal]);
  if (!view.secs.length) return null;
  const sec = (s) => html`<${BalSection} key=${s} lid=${lid} sec=${s} open=${openSec === s}
    onToggle=${() => setOpenSec(o => (o === s ? null : s))} />`;
  const side = (k) => {
    const secs = k ? [2, 3] : [0, 1];
    const sum = secs.reduce((a, x) => a + balSum(lid, x), 0);
    return html`<div className=${'bal-side ' + (k ? 'side-l' : 'side-r')}>
      <div className="bal-side-head"><span>${t(k ? 'balLeft' : 'balRight')}</span><b>${sum}</b></div>
      ${secs.map(sec)}
    </div>`;
  };
  return html`<section className=${'bal' + (view.reveal ? ' revealed' : '')} id="bal">
    <div className="bal-head">
      <span className="bal-head-ico"><${Icon} name=${view.reveal ? 'scale' : 'note'} size=${18} /></span>
      <div><b>${t(view.reveal ? 'balTitle' : 'balTitleWrite')}</b><small>${t('balHint')}</small></div>
    </div>
    ${view.reveal
      ? html`<${React.Fragment}>${side(0)}${side(1)}<${BalResult} lid=${lid} /><//>`
      : html`<div className="bal-flat">${view.secs.map(sec)}</div>`}
    <p className="bal-private"><${Icon} name="lock" size=${12} />${t('balPrivate')}</p>
  </section>`;
}

// شرح اللقاء تحت المشغّل: سطران ثم «عرض المزيد»، ولا يأخذ مكانًا إذا لم يُكتب. المالك يكتبه ويعدّله هنا
function LectureInfoBox({ lid, maxSec, onTime }) {
  const [, force] = useState(0);
  useEffect(() => lectureInfo.subscribe(() => force(x => x + 1)), []);
  useStaffVersion();
  const text = lectureInfo.get(lid);
  const owner = !!staff.isOwner;
  const [edit, setEdit] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(false);
  if (!text && !owner) return null;
  const save = async () => {
    setBusy(true); setErr(false);
    try { await lectureInfo.save(lid, edit); setEdit(null); } catch (e) { setErr(true); }
    setBusy(false);
  };
  if (edit != null) {
    return html`<div className="lec-info editing">
      <textarea value=${edit} maxLength=${INFO_MAX} rows="5" placeholder=${t('infoPh')} onInput=${e => setEdit(e.target.value)}></textarea>
      <div className="lec-info-actions">
        <span className="hint">${edit.length}/${INFO_MAX}</span>
        ${err && html`<span className="err-text">${t('infoErr')}</span>`}
        <button className="link-btn muted" onClick=${() => setEdit(null)}>${t('cancel')}</button>
        <button className="cta small" disabled=${busy} onClick=${save}>${t('save')}</button>
      </div>
    </div>`;
  }
  if (!text) return html`<button className="link-btn muted lec-info-add" onClick=${() => setEdit('')}><${Icon} name="plus" size=${13} />${t('infoAdd')}</button>`;
  return html`<div className="lec-info">
    <${CommentText} text=${text} maxSec=${maxSec} onTime=${onTime} />
    ${owner && html`<button className="link-btn muted lec-info-edit" onClick=${() => setEdit(text)}>${t('infoEdit')}</button>`}
  </div>`;
}

function LecturePage({ id, variant, player }) {
  useProgressVersion();
  const online = useOnline();
  const fast = variant === 'fast';
  const lec = LECTURE_BY_ID[id];
  const duration = lec[variant];
  const savedPos = () => (fast ? progress.fastPosition(id) : progress.position(id));
  const current = player.mode === 'lecture' && player.lectureId === id && player.variant === variant;
  const active = current && player.isPlaying;
  const time = current ? player.currentTime : savedPos();
  const status = active ? player.status : 'idle';
  const heard = progress.percent(id);
  const done = progress.isDone(id);
  const k = progress.rounds(id);
  const rp = progress.roundPct(id);
  const prev = lecturePrev(id, variant), next = lectureNext(id, variant);
  const balCfg = !fast && BALANCE[id];
  const balV = balCfg ? balView(id, balCfg, time) : null;
  const balRaw = balCfg && current ? balStage(balCfg, time) : -1;
  // رسالة القسم تظهر في وقته ما دام التمرين لم يكتمل، ورسالة المقارنة عند ظهور الميزان
  const balAt = balRaw >= 0 && balRaw <= 3 && !balV.done ? balRaw : balRaw === 4 && balV.done ? 4 : -1;
  // يتوقف الصوت مرة عند بلوغ وقت قسم لم يُكتب فيه أثناء التشغيل العادي (لا عند القفز)، ليلتفت المستمع إلى الشاشة
  const balPrev = useRef(null);
  const balPausedRef = useRef(false);
  useEffect(() => {
    if (!balCfg) return;
    const prevT = balPrev.current;
    balPrev.current = active ? time : null;
    if (!active) return;
    if (balPausedRef.current) { balPausedRef.current = false; setMediaMeta(id, true); }
    if (prevT == null || time < prevT || time - prevT > 3) return;
    const crossed = (m) => prevT < m && time >= m;
    let note = null;
    balCfg.prompts.forEach((m, s) => { if (crossed(m) && !balV.done && !balHas(id, s)) note = t('balPromptWrite'); });
    if (crossed(balCfg.compare) && balV.done && !balSeen(id)) note = t('balPromptCompare');
    if (note) { player.toggleLecture(id, variant); balPausedRef.current = true; setTimeout(() => setMediaNote(note), 300); }
  }, [time, active]);
  const goBal = () => {
    const el = document.getElementById(balAt === 4 ? 'bal-result' : 'bal-sec-' + balAt);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const comments = useComments(fast ? null : id);
  const marks = useMemo(() => comments.filter(c => typeof c.s === 'number').map(c => c.s), [comments]);
  const [, bump] = useState(0);
  useEffect(() => notes.subscribe(() => bump(x => x + 1)), []);
  const noteMarks = fast ? [] : notes.list(id).filter(n => n.s != null).map(n => n.s);
  // «ما الذي تعلّمتَه اليوم؟»: يظهر قرب نهاية اللقاء بعد سماع 80% منه على الأقل، ويختفي بعد أن يكتب المستمع تعليقًا من هذا النوع
  const [learnReq, setLearnReq] = useState(0);
  const learnShow = !fast && online && duration > 0 && time / duration >= 0.8 && heard >= 80
    && !comments.some(c => c.lt && !c.p && isMine(c));
  const getTime = () => (current ? player.currentTime : savedPos());

  // نتائج البحث في هذا اللقاء إذا فُتح من صفحة البحث: علامات على الشريط وبطاقة للتنقل بينها
  const [sAct, setSAct] = useState(() => (!fast && searchUi.active && searchUi.active.lid === id ? searchUi.active : null));
  const closeSearch = () => { setSAct(null); searchUi.active = null; };
  // نتيجة البحث تُعرض في هذه الصفحة فقط ولا تبقى بعد الخروج منها
  useEffect(() => { searchUi.active = null; }, []);
  // رابط مشاركة: يُفتح اللقاء على الثانية المحددة، ويبدأ منها عند الضغط على التشغيل
  const [, bumpShare] = useState(0);
  useEffect(() => {
    if (fast || SHARE_OPEN.id !== id) return;
    const sec = SHARE_OPEN.sec;
    SHARE_OPEN.id = null;
    openAtSec(player, id, sec);
    bumpShare(x => x + 1);
  }, [id]);

  // الضغط على وقت في تعليق أو ملاحظة: الانتقال إلى تلك اللحظة وتشغيلها
  const jumpTo = (sec) => {
    player.seekLecture(id, sec, variant);
    if (!active) player.playLecture(id, variant);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // سحب الشريط: يُعرض الموضع أثناء السحب ثم يُطبّق عند الإفلات
  const [dragging, setDragging] = useState(null);
  const shown = dragging != null ? dragging : time;
  const commit = () => { if (dragging != null) { player.seekLecture(id, dragging, variant); setDragging(null); } };
  const skipBy = (d) => (current ? player.skip(d) : player.seekLecture(id, time + d, variant));

  // عند أول لقاء يكتمل أثناء الاستماع: تنبيه لمرة واحدة بأن نسخته «عالسريع» صارت متاحة
  const [unlocked, setUnlocked] = useState(false);
  const wasDone = useRef(done);
  useEffect(() => {
    if (done && !wasDone.current && !fast && silences.available(id) && !storage.get(FAST_TOLD_KEY)) {
      storage.set(FAST_TOLD_KEY, '1');
      setUnlocked(true);
      const id2 = setTimeout(() => setUnlocked(false), 9000);
      wasDone.current = done;
      return () => clearTimeout(id2);
    }
    wasDone.current = done;
  }, [done]);

  // «حذف السكتات»: يظهر في اللقاءات التي لها ملف سكتات، ويُفتح بعد إكمال اللقاء
  useSilencesVersion();
  useEffect(() => { silences.load(id); }, [id]);
  const silHas = !fast && silences.available(id);
  const silLocked = silenceLocked(id);
  const silOpen = !silLocked && silences.ready(id);
  const silOn = current && player.skipSil;
  // تذكير قبل كل تشغيل لحذف السكتات
  const [silAsk, setSilAsk] = useState(false);
  const silEnable = () => { setSilAsk(false); if (current) player.setSkipSil(true); else { player.playLecture(id, variant); player.setSkipSil(true); } };

  // «أكمل من»: إذا كان المستمع يعيد جزءًا سمعه، زر يقفز إلى أول جزء لم يسمعه بعد
  const resumeAt = fast || dragging != null ? null : progress.nextUnheard(id, time);

  // مفتاح السرعة: «عالسريع» مقفل حتى يكتمل اللقاء على السرعة العادية،
  // والضغط عليه وهو مقفل يفتح نافذة صغيرة فيها السبب
  const pick = (v) => {
    if (v === variant) return;
    if (active) player.stop();          // لا يبقى صوت نسخة يعمل والصفحة تعرض الأخرى
    go(lectureHash(id, v));
  };

  return html`<div className=${'page lecture' + (fast ? ' variant-fast' : '')}>
    <div className="topbar">
      <${BackButton} to=${NAV.hashes[NAV.cur - 1] === '#/search' ? '#/search' : '#/course'} />
      <div className="top-left"><${NameChip} badgeOnly /></div>
    </div>

    <div className="panel-wrap">
      <div className="panel tint-course">
        <p className="lecture-title">${lec.title}</p>
        <${PublishedLine} lid=${id} />

        ${silAsk && html`<${SilAskModal} onStay=${() => setSilAsk(false)} onGo=${silEnable} />`}

        <${SeekBar} id=${id} value=${shown} duration=${duration} marks=${fast ? [] : marks} noteMarks=${noteMarks} plain=${fast}
          searchMarks=${sAct ? sAct.hits.map(h => h.sec) : null}
          onInput=${setDragging} onCommit=${commit} />
        <div className="times">
          <span>${fmtTime(shown)}</span>
          ${resumeAt != null ? html`<button className="resume-chip" onClick=${() => { player.seekLecture(id, resumeAt, variant); if (!active) player.playLecture(id, variant); }}>
            ${t('resumeFrom')} <bdi dir="ltr">${fmtTime(resumeAt)}</bdi>
          </button>` : !fast && (done || heard > 0) && (done && rp > 0
            // في جولة جديدة: الحلقة الصغيرة واسم الجولة ونسبتها
            ? html`<span className="times-heard times-round" style=${{ '--lv': LVL_COLORS[Math.min(LVL_MAX, k + 1)] }}>
                <${LectureRing} id=${id} size=${20} /> ${lapName(k + 1)} · <${Pct} value=${rp + '%'} />
              </span>`
            : done ? html`<span className="times-heard heard-done">
              <${Icon} name="check" size=${12} /> ${k >= 2 ? t('doneTimesLabel', { times: timesText(k) }) : t('lectureDone')}
            </span>` : null)}
          <span className=${'times-left' + (silOn ? ' sil' : '')}>${t('leftShort', { t: fmtTime(fast ? Math.max(0, duration - shown) : timeLeft(player, id, shown, duration)) })}</span>
        </div>

        <div className="controls">
          <button className="skip" onClick=${() => skipBy(-SKIP_SECONDS)} aria-label=${t('back15')}>−15</button>
          <${PlayButton} active=${active} status=${status} onClick=${() => player.toggleLecture(id, variant)} />
          <button className="skip" onClick=${() => skipBy(SKIP_SECONDS)} aria-label=${t('forward15')}>+15</button>
        </div>

        <div className="tools-row">
          <button className="tool-btn" disabled=${!prev} onClick=${() => prev && go(lectureHash(prev, variant))} aria-label=${t('prevLecture')}>
            <${Icon} name="toRight" size=${17} />
          </button>
          ${silHas && !silLocked ? (silOpen
            ? html`<button className=${'tool-btn sil-chip' + (silOn ? ' on' : '')} role="switch" aria-checked=${silOn}
                aria-label=${t('skipSilences') + ' · ' + t('skipSilencesSaves', { m: Math.round((lec.normal - silences.total(id)) / 60) })}
                onClick=${() => { if (silOn) player.setSkipSil(false); else setSilAsk(true); }}>
                <${Icon} name="bolt" size=${15} /><span>${t('minShort', { n: Math.round((lec.normal - silences.total(id)) / 60) })}</span>
              </button>`
            : html`<span className="tool-btn sil-chip loading" aria-label=${t('pleaseWait')}><${Icon} name="bolt" size=${15} /><span className="spinner small"></span></span>`)
          : null}
          ${!fast && html`<button className="tool-btn" onClick=${() => copyLectureLink(id, time)} aria-label=${t('copyLinkAt')} title=${t('copyLinkAt')}>
            <${Icon} name="link" size=${17} />
          </button>`}
          <${OfflineControl} id=${id} variant=${variant} />
          <button className="tool-btn" disabled=${!next} onClick=${() => next && go(lectureHash(next, variant))} aria-label=${t('nextLecture')}>
            <${Icon} name="toLeft" size=${17} />
          </button>
        </div>

        <${StatusLine} active=${active} status=${status} onRetry=${player.retry} />
        ${current && player.slowNet === id && html`<${SlowNetHint} id=${id} onClose=${player.hideSlowNet} />`}
        ${balAt >= 0 && html`<${BalancePrompt} stage=${balAt} onGo=${goBal} />`}
        ${balAt < 0 && learnShow && html`<div className="bal-prompt learn-prompt">
          <button className="bal-prompt-main" onClick=${() => setLearnReq(n => n + 1)}>
            <span className="bal-prompt-ico" aria-hidden="true">💡</span>
            <span className="bal-prompt-text"><small>${t('learnedPromptSmall')}</small><b>${t('learnedPrompt')}</b></span>
            <span className="chev-go" aria-hidden="true">‹</span>
          </button>
        </div>`}
        ${!fast && html`<${LectureInfoBox} lid=${id} maxSec=${lec.normal} onTime=${jumpTo} />`}
      </div>
    </div>
    ${sAct && html`<${SearchHitCard} act=${sAct} onJump=${(i) => { const a2 = Object.assign({}, sAct, { i }); setSAct(a2); jumpTo(a2.hits[i].sec); }}
      onClose=${closeSearch} />`}
    ${balCfg && html`<${BalanceCard} lid=${id} stage=${balAt} view=${balV} />`}
    ${fast ? html`<${NotesBox} id=${id} getTime=${getTime} onTime=${jumpTo} readOnly=${true} />`
      : html`<${LectureTabs} id=${id} comments=${comments} getTime=${getTime} onTime=${jumpTo} online=${online} learnReq=${learnReq} />`}
    <p className="foot-link"><button className="link-btn muted" onClick=${() => go('#/feedback')}>${t('reportProblem')}</button></p>
    ${unlocked && html`<p className="toast toast-float" role="status" onClick=${() => setUnlocked(false)}>${t('silUnlocked')}</p>`}
  </div>`;
}

// =====================
// التعليقات العامة على الموقع
// =====================
// =====================
// المجتمع: منشورات وردود، وقلب أبيض يظهر عدده فقط، وإبلاغ يخفي المنشور عند 3 بلاغات
// المنشورات هي التعليقات العامة نفسها، فلا يضيع شيء مما كُتب سابقًا
// =====================
function useReactionTree(watchFn) {
  const [tree, setTree] = useState({});
  useEffect(() => watchFn(setTree), []);
  return tree;
}

// القلب ينبض عند الضغط ويهتز الهاتف اهتزازة خفيفة
function HeartButton({ count, mine, onToggle, small }) {
  const [pop, setPop] = useState(false);
  const press = () => {
    if (!mine) {
      setPop(true);
      setTimeout(() => setPop(false), 450);
      haptic(12);
    }
    onToggle();
  };
  return html`<button className=${'heart-btn' + (mine ? ' on' : '') + (small ? ' small' : '') + (pop ? ' pop' : '')} onClick=${press}
    aria-pressed=${mine} aria-label=${mine ? t('unheart') : t('heart')}>
    <${Icon} name=${mine ? 'heartFill' : 'heart'} size=${small ? 15 : 18} />
    ${count > 0 && html`<span>${count}</span>`}
  </button>`;
}

function CommunityPage({ focus }) {
  useAccountVersion();
  useStaffVersion();
  useProgressVersion();
  const list = useComments(GENERAL_ID);
  const hearts = useReactionTree(reactions.watchHearts);
  const reports = useReactionTree(reactions.watchReports);
  const [sort, setSortState] = useState(() => storage.get(COMMUNITY_SORT_KEY) || 'active');
  const setSort = (v) => { setSortState(v); storage.set(COMMUNITY_SORT_KEY, v); };
  const [composing, setComposing] = useState(false);
  const [expanded, setExpanded] = useState({});
  const [replyTo, setReplyTo] = useState({});     // لكل منشور: من يُرد عليه { n, a, pf }
  const [notice, setNotice] = useState(null);
  const canWrite = commentsApi.canWrite();

  // الجديد منذ آخر زيارة، ثم يُعلَّم كمقروء
  const [seenBase, setSeenBase] = useState(null);
  useEffect(() => {
    if (!list.length) return;
    if (seenBase == null) setSeenBase(progress.seenAt(GENERAL_ID));
    progress.markSeen(GENERAL_ID, maxTs(list));
  }, [list]);
  const isNew = (c) => seenBase != null && (c.ts || 0) > seenBase && !isMine(c);

  const me = reactions.mine();
  const heartCount = (id) => reactions.count(hearts[id]);
  const myHeart = (id) => !!(me && hearts[id] && hearts[id][me]);
  const reportCount = (id) => reactions.count(reports[id]);
  const myReport = (id) => !!(me && reports[id] && reports[id][me]);
  const visible = () => true;

  const { posts, replies } = useMemo(() => {
    const posts = [], replies = {};
    list.forEach(c => {
      if (c.p) (replies[c.p] = replies[c.p] || []).push(c);
      else posts.push(c);
    });
    Object.values(replies).forEach(r => r.sort((a, b) => (a.ts || 0) - (b.ts || 0)));
    // آخر نشاط: آخر رد أو وقت المنشور نفسه
    const activity = (p) => Math.max(p.ts || 0, ...(replies[p.id] || []).map(r => r.ts || 0));
    posts.sort((a, b) => sort === 'active' ? activity(b) - activity(a) : (b.ts || 0) - (a.ts || 0));
    return { posts, replies };
  }, [list, sort]);

  const flash = (msg) => { setNotice(msg); setTimeout(() => setNotice(null), 3000); };
  const toggleHeart = async (id) => {
    if (!account.loggedIn) return go('#/account');
    if (!navigator.onLine) return flash(t('needOnline'));
    const ok = await reactions.setHeart(id, !myHeart(id));
    if (ok === false) flash(t('saveFailed'));
  };
  // قائمة ⋯ : تعديل وحذف لصاحب المنشور خلال المهلة، وإبلاغ لغيره، وللمشرف تجاهل البلاغات والحذف
  const [editing, setEditing] = useState(null);
  const menu = (c, isReply) => html`<${CommentMenu} c=${c} lid=${GENERAL_ID} replies=${isReply ? [] : (replies[c.id] || [])} reports=${reports}
    onEdit=${(x) => setEditing(x.id)} onNotice=${flash} />`;
  const body = (c, replyName) => (editing === c.id
    ? html`<${CommentEdit} lid=${GENERAL_ID} c=${c} onDone=${() => setEditing(null)} />`
    : html`<${CommentText} text=${c.t} maxSec=${0} replyTo=${replyName} />`);

  // عدد البلاغات يظهر للمشرفين فقط، والقرار لهم
  const hiddenNote = (c) => staff.isMod && reportCount(c.id) > 0 && html`<p className="hidden-note">${t('reportsCount', { n: reportCount(c.id) })}</p>`;

  const replyItem = (c, post) => html`<li key=${c.id} className=${'reply' + (isNew(c) ? ' is-new' : '')}>
    <div className="c-meta"><${CommentAuthor} c=${c} toMe=${isNew(c) && ((account.nick && c.r === account.nick) || (staff.uid && c.ra === staff.uid))} /><span>${commentWhen(c)}</span></div>
    ${hiddenNote(c)}
    ${body(c, (c.r || c.ra) ? authorName(c.r, c.ra, c.rp) : null)}
    <div className="post-acts">
      <${HeartButton} small count=${heartCount(c.id)} mine=${myHeart(c.id)} onToggle=${() => toggleHeart(c.id)} />
      ${canWrite && html`<button className="act-btn" onClick=${() => setReplyTo(x => ({ ...x, [post.id]: { n: c.n, a: c.a, pf: c.pf } }))}>${t('reply')}</button>`}
      ${menu(c, true)}
    </div>
  </li>`;

  const postItem = (p) => {
    const rs = (replies[p.id] || []).filter(visible);
    const open = !!expanded[p.id];
    const target = replyTo[p.id] || { n: p.n, a: p.a, pf: p.pf };
    const newReplies = rs.filter(isNew).length;
    return html`<article key=${p.id} id=${'c-' + p.id} className=${'post' + (isNew(p) ? ' is-new' : '')}>
      <div className="c-meta">
        <${CommentAuthor} c=${p} />
        <span>${commentWhen(p)}${isNew(p) && html`<i className="new-dot" aria-label=${t('newComments')}></i>`}</span>
      </div>
      ${hiddenNote(p)}
      ${body(p, null)}
      <div className="post-acts">
        <${HeartButton} count=${heartCount(p.id)} mine=${myHeart(p.id)} onToggle=${() => toggleHeart(p.id)} />
        <button className=${'act-btn' + (open ? ' on' : '')} onClick=${() => setExpanded(x => ({ ...x, [p.id]: !open }))} aria-expanded=${open}>
          <${Icon} name="chat" size=${16} />
          <span>${open ? t('hideReplies') : rs.length ? repliesText(rs.length) : t('reply')}</span>
          ${!open && newReplies > 0 && html`<i className="new-dot"></i>`}
        </button>
        ${menu(p, false)}
      </div>
      <${Collapse} open=${open}>${html`<div className="post-replies">
        ${rs.length > 0 && html`<ul className="reply-list">${rs.map(r => replyItem(r, p))}</ul>`}
        ${canWrite
          ? html`<${CommentForm} key=${p.id + '-' + (target.n || target.a)} lid=${GENERAL_ID} compact parent=${{ id: p.id, ...target }}
              onDone=${() => setReplyTo(x => ({ ...x, [p.id]: null }))}
              onCancel=${replyTo[p.id] ? () => setReplyTo(x => ({ ...x, [p.id]: null })) : null} />`
          : html`<button className="link-btn" onClick=${() => go('#/account')}>${t('createNameShort')}</button>`}
      </div>`}<//>
    </article>`;
  };

  const shown = posts.filter(visible);

  // فتح منشور محدد (من قائمة البلاغات): يُفتح منشوره ويُمرَّر إليه
  useEffect(() => {
    if (!focus || !list.length) return;
    const c = list.find(x => x.id === focus);
    if (!c) return;
    const top = c.p || c.id;
    setExpanded(x => ({ ...x, [top]: true }));
    setTimeout(() => { const el = document.getElementById('c-' + top); if (el) el.scrollIntoView({ block: 'center' }); }, 100);
  }, [focus, list.length]);

  return html`<div className="page community">
    <div className="topbar">
      <h1 className="acc-title top-title">${t('community')}</h1>
      <div className="top-left"><${NameChip} badgeOnly /></div>
    </div>

    <div className="composer">
      ${!canWrite
        ? html`<div className="c-login">
            <p>${account.loggedIn ? t('commentPreparing') : t('commentNeedName')}</p>
            ${!account.loggedIn && html`<button className="small-btn" onClick=${() => go('#/account')}>${t('createNameShort')}</button>`}
          </div>`
        : composing
          ? html`<${CommentForm} lid=${GENERAL_ID} placeholder=${t('writePost')} submitLabel=${t('publish')} autoFocus
              onDone=${() => { setComposing(false); setSort('new'); }} onCancel=${() => setComposing(false)} />`
          : html`<button className="composer-fake" onClick=${() => setComposing(true)}>${t('writePost')}</button>`}
    </div>

    ${shown.length > 1 && html`<div className="pill-sort">
      <button className=${sort === 'active' ? 'on' : ''} onClick=${() => setSort('active')}>${t('sortActive')}</button>
      <button className=${sort === 'new' ? 'on' : ''} onClick=${() => setSort('new')}>${t('sortNewest')}</button>
    </div>`}

    ${notice && html`<p className="toast toast-float" role="status">${notice}</p>`}
    ${list === LOADING_LIST ? html`<${Skeleton} rows=${4} />` : shown.length === 0 && html`<p className="hint center-text">${t('noPosts')}</p>`}
    <div className="post-list">${shown.map(postItem)}</div>
  </div>`;
}

// =====================
// الإبلاغ عن مشكلة
// =====================
function FeedbackPage() {
  const [type, setType] = useState(null);
  const [text, setText] = useState('');
  const [tech, setTech] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [done, setDone] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setError(null);
    const r = await feedbackApi.send({ type, text, tech });
    setBusy(false);
    if (r.error) setError(t(r.error, { s: Math.ceil(feedbackApi.waitLeft() / 1000) }));
    else setDone(true);
  };
  if (done) return html`<div className="page account">
    <div className="topbar"><${BackButton} to="#/" /></div>
    <div className="panel center">
      <span className="success-icon"><${Icon} name="check" size=${28} /></span>
      <p className="success-text">${t('feedbackThanks')}</p>
      <button className="cta" onClick=${() => go('#/')}>${t('continueListening')}</button>
    </div>
  </div>`;
  return html`<div className="page account">
    <div className="topbar"><${BackButton} to="#/" /></div>
    <form className="panel feedback" onSubmit=${submit}>
      <h1 className="acc-title">${t('feedbackTitle')}</h1>
      <p className="acc-line">${t('feedbackIntro')}</p>
      <div className="fb-types" role="radiogroup" aria-label=${t('feedbackTypeLabel')}>
        ${FEEDBACK_TYPES.map(k => html`<button type="button" key=${k} role="radio" aria-checked=${type === k}
          className=${type === k ? 'on' : ''} onClick=${() => { setType(k); setError(null); }}>${t('fbType_' + k)}</button>`)}
      </div>
      <textarea className="fb-text" value=${text} maxLength=${FEEDBACK_MAX} rows="5" placeholder=${t('feedbackPlaceholder')}
        onInput=${e => setText(e.target.value)} aria-label=${t('feedbackPlaceholder')}></textarea>
      <label className="code-check fb-tech">
        <input type="checkbox" checked=${tech} onChange=${e => setTech(e.target.checked)} />
        <span>${t('feedbackTech')}</span>
      </label>
      <p className="hint">${t('feedbackTechHint')}</p>
      ${error && html`<p className="form-error">${error}</p>`}
      <button className="cta" type="submit" disabled=${busy || !type}>${busy ? t('pleaseWait') : t('feedbackSend')}</button>
    </form>
  </div>`;
}

// التعليقات التي عليها بلاغات (للمشرفين): منشورات المجتمع وتعليقات اللقاءات
// البلاغ لا يحذف شيئًا: الحذف من هنا أو من قائمة التعليق فقط
function ReportedPosts() {
  const general = useComments(GENERAL_ID);
  const reports = useReactionTree(reactions.watchReports);
  const [lectureRows, setLectureRows] = useState({});   // معرّف التعليق → { lid, c }، أو null إذا لم يعد موجودًا
  const [busy, setBusy] = useState(null);

  // بلاغات تعليقات اللقاءات تحمل معرّف اللقاء كقيمة
  const wanted = Object.entries(reports).map(([cid, node]) => {
    const lid = Object.values(node || {}).find(v => typeof v === 'string' && LECTURE_BY_ID[v]);
    return lid ? { cid, lid } : null;
  }).filter(Boolean);
  const wantedKey = wanted.map(w => w.cid).sort().join(',');
  useEffect(() => {
    let on = true;
    wanted.forEach(w => {
      if (lectureRows[w.cid] !== undefined) return;
      database.ref('/comments/' + w.lid + '/' + w.cid).once('value').then(snap => {
        if (!on) return;
        const v = snap.val();
        const row = v && typeof v.t === 'string' ? { lid: w.lid, c: { id: w.cid, ...v } } : null;
        setLectureRows(x => ({ ...x, [w.cid]: row }));
        if (!row && staff.isMod) reactions.clearReports(w.cid);      // تعليق حذفه صاحبه: تُزال بلاغاته
      }).catch(() => {});
    });
    return () => { on = false; };
  }, [wantedKey]);

  const rows = [
    ...general.map(c => ({ lid: GENERAL_ID, c })),
    ...wanted.map(w => lectureRows[w.cid]).filter(Boolean),
  ].map(r => ({ ...r, n: reactions.count(reports[r.c.id]) })).filter(r => r.n > 0).sort((a, b) => b.n - a.n);

  const open = (r) => {
    if (r.lid === GENERAL_ID) return go('#/community?c=' + r.c.id);
    pendingFocus = { lid: r.lid, cid: r.c.p || r.c.id };
    go('#/lecture/' + r.lid);
  };
  const del = async (r) => {
    if (!window.confirm(t('deleteConfirm'))) return;
    setBusy(r.c.id);
    let replies = [];
    try {
      if (r.c.p) replies = [];
      else if (r.lid === GENERAL_ID) replies = general.filter(x => x.p === r.c.id);
      else {
        const snap = await database.ref('/comments/' + r.lid).orderByChild('p').equalTo(r.c.id).once('value');
        snap.forEach(ch => { replies.push({ id: ch.key, ...ch.val() }); });
      }
    } catch (e) {}
    const res = await commentsApi.remove(r.lid, r.c, replies);
    setBusy(null);
    if (res.ok) {
      reactions.clearReports(r.c.id);
      if (r.lid !== GENERAL_ID) setLectureRows(x => ({ ...x, [r.c.id]: null }));
    }
  };

  if (!rows.length) return html`<p className="hint">${t('reportedNone')}</p>`;
  return html`<ul className="fb-list">${rows.map((r) => html`<li key=${r.c.id} className="fb-item">
    <div className="c-meta"><${CommentAuthor} c=${r.c} /><span>${t('reportsCount', { n: r.n })}</span></div>
    <p className="hint">${r.lid === GENERAL_ID ? t('community') : shortTitle(r.lid)}${r.c.p ? ' · ' + t('reply') : ''}</p>
    <p className="c-text">${r.c.t}</p>
    <div className="c-actions">
      <button className="small-btn" onClick=${() => open(r)}>${t('openPost')}</button>
      <button className="link-btn muted" onClick=${() => reactions.clearReports(r.c.id)}>${t('ignoreReports')}</button>
      ${staff.isMod && html`<button className="link-btn danger-link" disabled=${busy === r.c.id} onClick=${() => del(r)}>${t('delete')}</button>`}
    </div>
  </li>`)}</ul>`;
}

// قائمة البلاغات في صفحة المالك
function FeedbackList() {
  const [list, setList] = useState(null);
  const [openId, setOpenId] = useState(null);
  const [copiedId, setCopiedId] = useState(null);
  useEffect(() => feedbackApi.watch(setList), []);
  // نسخ البلاغ كاملًا: النوع والنص ورقم النسخة وتفاصيل الخطأ
  const copyOne = async (f, info) => {
    const text = [t('fbType_' + f.ty) + ' · v' + f.v + ' · ' + new Date(f.ts).toISOString(), f.t || '', info ? JSON.stringify(info, null, 1) : (f.i || '')]
      .filter(Boolean).join('\n');
    try { await navigator.clipboard.writeText(text); setCopiedId(f.id); setTimeout(() => setCopiedId(null), 2000); } catch (e) {}
  };
  if (!list) return html`<p className="hint">${t('pleaseWait')}</p>`;
  if (!list.length) return html`<p className="hint">${t('feedbackNone')}</p>`;
  return html`<ul className="fb-list">${list.map(f => {
    let info = null;
    try { info = f.i ? JSON.parse(f.i) : null; } catch (e) {}
    return html`<li key=${f.id} className="fb-item">
      <div className="c-meta"><b>${t('fbType_' + f.ty)}</b><span>${relTime(f.ts)} · v${f.v}</span></div>
      ${f.t && html`<p className="c-text">${f.t}</p>`}
      ${info && html`<button className="link-btn muted" onClick=${() => setOpenId(openId === f.id ? null : f.id)}>${t('feedbackDetails')}</button>`}
      ${info && openId === f.id && html`<pre className="fb-info" dir="ltr">${JSON.stringify(info, null, 1)}</pre>`}
      <div className="c-actions">
        <button className="small-btn" onClick=${() => feedbackApi.resolve(f.id)}>${t('feedbackResolved')}</button>
        <button className="small-btn" onClick=${() => copyOne(f, info)}>${copiedId === f.id ? t('copied') : t('copy')}</button>
      </div>
    </li>`;
  })}</ul>`;
}

// =====================
// صفحة المميزين (سرية، تُفتح من الرابط فقط)
// =====================
// =====================
// إضافة اللقاءات من صفحة المميزين (للمالك)
// =====================
// قياس مدة ملف صوتي من رابطه. يعيد الثواني، أو null إذا تعذّر فتح الرابط
function measureAudio(url) {
  return new Promise(resolve => {
    let done = false;
    const a = new Audio();
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); try { a.removeAttribute('src'); a.load(); } catch (e) {} resolve(v); };
    const timer = setTimeout(() => finish(null), 25000);
    a.preload = 'metadata';
    a.onloadedmetadata = () => finish(isFinite(a.duration) && a.duration > 0 ? Math.round(a.duration) : null);
    a.onerror = () => finish(null);
    a.src = url;
  });
}

// ملفات mp3 الموجودة في صفحتي الأرشيف المعتادتين، مع مددها إن ذكرها الأرشيف
async function loadArchiveFiles() {
  const out = { normal: [], fast: [] };
  const parseLen = (x) => {
    if (x == null) return null;
    const s = String(x);
    const v = s.includes(':') ? parseLooseTime(s) : parseFloat(s);
    return v > 0 && isFinite(v) ? Math.round(v) : null;
  };
  await Promise.all((FAST_MP3_ENABLED ? ['normal', 'fast'] : ['normal']).map(async mode => {
    try {
      const item = /\/download\/([^/]+)\//.exec(ARCHIVE_DIR[mode])[1];
      const res = await fetch('https://archive.org/metadata/' + item + '/files', { credentials: 'omit' });
      if (!res.ok) return;
      const j = await res.json();
      ((j && (j.result || j.files)) || []).forEach(f => {
        if (f && typeof f.name === 'string' && /\.mp3$/i.test(f.name)) out[mode].push({ name: f.name.replace(/\.mp3$/i, ''), sec: parseLen(f.length) });
      });
    } catch (e) {}
  }));
  return out;
}

const splitHMS = (sec) => (sec > 0 ? { h: String(Math.floor(sec / 3600)), m: String(Math.floor(sec % 3600 / 60)), s: String(sec % 60) } : { h: '', m: '', s: '' });
const joinHMS = (d) => (parseInt(d.h, 10) || 0) * 3600 + (parseInt(d.m, 10) || 0) * 60 + (parseInt(d.s, 10) || 0);
const fileOfUrl = (url) => { try { return decodeURIComponent(url.split('/').pop()).replace(/\.mp3$/i, ''); } catch (e) { return ''; } };
const lectureNameOnly = (title) => String(title || '').replace(/^\s*لقاء\s*[0-9٠-٩]+\s*[-–—:،,]*\s*/, '').trim();

// رابط نسخة واحدة ومدتها: من صفحة الأرشيف المعتادة (يُكتب اسم الملف فقط) أو رابط كامل آخر
function LectureSource({ mode, value, onChange, files }) {
  const set = (patch) => onChange(Object.assign({}, value, patch));
  const url = lectureSourceUrl(mode, value);
  const entered = joinHMS(value);
  const measure = async (v = value) => {
    const u = lectureSourceUrl(mode, v);
    if (!validMp3Url(u) || v.checking) return;
    if (v.measuredFor === u && v.measured != null) return;          // قيس هذا الرابط من قبل
    onChange(Object.assign({}, v, { checking: true }));
    const sec = await measureAudio(u);
    // الحالة قد تكون تغيّرت أثناء القياس: تُحدَّث من آخر قيمة، ولا تُمس مدة كتبها المالك
    onChange(prev => {
      const next = Object.assign({}, prev, { checking: false });
      if (lectureSourceUrl(mode, prev) !== u) return next;
      Object.assign(next, { measured: sec == null ? 'fail' : sec, measuredFor: u });
      if (sec != null && !joinHMS(prev)) Object.assign(next, splitHMS(sec));
      return next;
    });
  };
  const pickFile = (f) => {
    const next = Object.assign({}, value, { src: 'archive', file: f.name, measured: null });
    if (f.sec) { Object.assign(next, splitHMS(f.sec), { measured: f.sec, measuredFor: lectureSourceUrl(mode, next) }); onChange(next); }
    else measure(next);
  };
  const fresh = value.measuredFor === url;
  const differs = fresh && typeof value.measured === 'number' && entered > 0 && Math.abs(entered - value.measured) > 3;

  return html`<fieldset className="lec-src">
    <legend>${t(mode === 'normal' ? 'lecSrcNormal' : 'lecSrcFast')}</legend>
    <div className="seg lec-seg" role="tablist">
      <button type="button" role="tab" aria-selected=${value.src === 'archive'} className=${value.src === 'archive' ? 'on' : ''} onClick=${() => set({ src: 'archive' })}>${t('lecFromArchive')}</button>
      <button type="button" role="tab" aria-selected=${value.src === 'url'} className=${value.src === 'url' ? 'on' : ''} onClick=${() => set({ src: 'url' })}>${t('lecFromUrl')}</button>
    </div>
    ${value.src === 'archive'
      ? html`<${React.Fragment}>
          <div className="lec-file" dir="ltr">
            <span className="lec-fix" title=${ARCHIVE_DIR[mode]}>…/${ARCHIVE_DIR[mode].split('/').slice(-2, -1)[0]}/</span>
            <input value=${value.file} placeholder=${t('lecFilePh')} aria-label=${t('lecFilePh')} autoComplete="off" autoCapitalize="off" spellCheck="false"
              onInput=${e => set({ file: e.target.value.replace(/\.mp3$/i, '') })} onBlur=${() => measure()} />
            <span className="lec-fix">.mp3</span>
          </div>
          ${files.length > 0 && html`<div className="lec-files">
            ${files.map(f => html`<button type="button" key=${f.name} dir="ltr" className=${'lec-chip' + (value.file === f.name ? ' on' : '')} onClick=${() => pickFile(f)}>${f.name}</button>`)}
          </div>`}
        <//>`
      : html`<input className="name-input lec-url" dir="ltr" value=${value.url} placeholder="https://…/file.mp3" aria-label=${t('lecFromUrl')}
          autoComplete="off" autoCapitalize="off" spellCheck="false" onInput=${e => set({ url: e.target.value.trim().replace(/ /g, '%20') })} onBlur=${() => measure()} />`}
    <div className="lec-dur">
      <span className="hint">${t('lecDuration')}</span>
      ${[['h', 'lecHours'], ['m', 'lecMinutes'], ['s', 'lecSeconds']].map(([k, label]) => html`<label key=${k}>
        <input inputMode="numeric" maxLength="2" dir="ltr" value=${value[k]} aria-label=${t(label)}
          onInput=${e => set({ [k]: e.target.value.replace(/[^0-9]/g, '') })} />
        <small>${t(label)}</small>
      </label>`)}
    </div>
    ${value.checking && html`<p className="hint">${t('lecChecking')}</p>`}
    ${!value.checking && fresh && value.measured === 'fail' && html`<p className="form-error">${t('lecLinkFailed')}</p>`}
    ${!value.checking && fresh && typeof value.measured === 'number' && !differs && html`<p className="hint lec-ok"><${Icon} name="check" size=${12} /> ${t('lecLinkOk')}</p>`}
    ${!value.checking && differs && html`<p className="form-error">${t('lecDurDiffers', { t: fmtTime(value.measured) })}
      <button type="button" className="link-btn" onClick=${() => set(splitHMS(value.measured))}>${t('lecUseMeasured')}</button></p>`}
  </fieldset>`;
}
const emptySource = () => ({ src: 'archive', file: '', url: '', h: '', m: '', s: '', measured: null, measuredFor: null, checking: false });
function lectureSourceUrl(mode, v) {
  if (v.src === 'url') return v.url;
  const f = String(v.file || '').trim();
  return f ? ARCHIVE_DIR[mode] + encodeURIComponent(f) + '.mp3' : '';
}
const sourceFromUrl = (mode, url, sec) => Object.assign(emptySource(), splitHMS(sec),
  url.startsWith(ARCHIVE_DIR[mode]) ? { src: 'archive', file: fileOfUrl(url) } : { src: 'url', url });

function LectureAdmin() {
  const [, force] = useState(0);
  useEffect(() => extraLectures.subscribe(() => force(x => x + 1)), []);
  const added = extraLectures.raw ? cleanExtraLectures(extraLectures.raw) : EXTRA_LECTURES;
  const nextNum = () => {
    const nums = LECTURES.concat(added).filter(l => l.id[0] === 'L').map(l => parseInt(l.id.slice(1), 10));
    return String(Math.min(99, Math.max(0, ...nums) + 1));
  };
  const [editing, setEditing] = useState(null);       // معرّف اللقاء الجاري تعديله
  const [num, setNum] = useState(nextNum);
  const [name, setName] = useState('');
  const [normal, setNormal] = useState(emptySource);
  const [fast, setFast] = useState(emptySource);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  // تاريخ النشر ورابطه: اختياريان، ويُحفظان مع اللقاء في فرع published
  const [pubDate, setPubDate] = useState('');
  const [pubUrl, setPubUrl] = useState('');
  const [files, setFiles] = useState({ normal: [], fast: [] });
  useEffect(() => { let on = true; loadArchiveFiles().then(f => { if (on) setFiles(f); }); return () => { on = false; }; }, []);

  // ملفات الأرشيف التي لم تُستعمل في أي لقاء بعد
  const usedFiles = (mode) => new Set(LECTURES.concat(added).filter(l => l.id !== editing).map(l => fileOfUrl(l.extra ? l.url[mode] : mediaUrl(mode, l.id))));
  const freeFiles = (mode) => { const used = usedFiles(mode); return files[mode].filter(f => !used.has(f.name)); };

  const n = parseInt(num, 10);
  const id = n >= 1 && n <= 99 ? 'L' + String(n).padStart(2, '0') : null;
  const cleanName = lectureNameOnly(name);
  const title = id && cleanName ? t('lecTitleFmt', { n, name: cleanName }) : '';
  const taken = id && id !== editing && (STATIC_LECTURE_IDS.has(id) || added.some(l => l.id === id));
  const reset = () => { setEditing(null); setNum(nextNum()); setName(''); setNormal(emptySource()); setFast(emptySource()); setPubDate(''); setPubUrl(''); };

  const startEdit = (l) => {
    setMsg(null); setEditing(l.id); setNum(String(parseInt(l.id.slice(1), 10))); setName(lectureNameOnly(l.title));
    setNormal(sourceFromUrl('normal', l.url.normal, l.normal)); setFast(sourceFromUrl('fast', l.url.fast, l.fast));
    const p = published.get(l.id);
    setPubDate(p ? p.d : ''); setPubUrl(p && p.u ? p.u : '');
  };
  const save = async (e) => {
    e.preventDefault();
    setMsg(null);
    // مع إيقاف ملفات النسخة السريعة يُحفظ الملف العادي ومدته في خانتيها، فتبقى بيانات اللقاء صالحة كما يتوقعها باقي الكود
    const un = lectureSourceUrl('normal', normal), uf = FAST_MP3_ENABLED ? lectureSourceUrl('fast', fast) : un;
    const sn = joinHMS(normal), sf = FAST_MP3_ENABLED ? joinHMS(fast) : sn;
    if (!id) return setMsg('lecBadNumber');
    if (taken) return setMsg('lecNumberTaken');
    if (!cleanName) return setMsg('lecNoName');
    if (!validMp3Url(un) || !validMp3Url(uf)) return setMsg('lecBadUrl');
    if (!validSeconds(sn) || !validSeconds(sf)) return setMsg('lecBadDuration');
    if (pubUrl && !validHttpsUrl(pubUrl)) return setMsg('pubBadUrl');
    if (pubUrl && !pubDate) return setMsg('pubBadDate');
    const unchecked = (FAST_MP3_ENABLED ? [[normal, un], [fast, uf]] : [[normal, un]]).some(([v, u]) => v.measuredFor !== u || typeof v.measured !== 'number');
    const summary = (FAST_MP3_ENABLED ? t('lecConfirm', { title, normal: fmtTime(sn), fast: fmtTime(sf) }) : t('lecConfirmNormal', { title, normal: fmtTime(sn) }))
      + (unchecked ? '\n\n' + t('lecConfirmUnchecked') : '');
    if (!window.confirm(summary)) return;
    setBusy(true);
    const old = editing && added.find(l => l.id === editing);
    const r = await staff.saveLecture(id, { title: title.slice(0, 120), normal: sn, fast: sf, urlNormal: un, urlFast: uf }, old && old.from);
    if (!r.error && pubDate) await staff.savePublished(id, pubDate, pubUrl);
    setBusy(false);
    if (r.error) return setMsg(r.error);
    reset();
    setMsg('lecSaved');
    setTimeout(() => location.reload(), 1500);     // تُعاد الصفحة لتُبنى القوائم وجدول الراديو باللقاء الجديد
  };
  const remove = async (l) => {
    if (!window.confirm(t(RADIO_ENABLED ? 'lecDeleteConfirm' : 'lecDeleteConfirmNoRadio', { title: l.title }))) return;
    setBusy(true); setMsg(null);
    const r = await staff.removeLecture(l.id);
    setBusy(false);
    if (r.error) return setMsg(r.error);
    if (editing === l.id) reset();
    setMsg('lecDeleted');
    setTimeout(() => location.reload(), 1500);
  };

  return html`<div className="lec-admin">
    <form onSubmit=${save}>
      <div className="lec-head">
        <label className="lec-num"><small>${t('lecNumber')}</small>
          <input inputMode="numeric" maxLength="2" dir="ltr" value=${num} disabled=${!!editing} onInput=${e => setNum(e.target.value.replace(/[^0-9]/g, ''))} />
        </label>
        <label className="lec-name"><small>${t('lecName')}</small>
          <input value=${name} maxLength="100" placeholder=${t('lecNamePh')} onInput=${e => setName(e.target.value)} />
        </label>
      </div>
      ${title && html`<p className="hint">${t('lecPreview')} <b>${title}</b></p>`}
      ${taken && html`<p className="form-error">${t('lecNumberTaken')}</p>`}
      <${LectureSource} mode="normal" value=${normal} onChange=${setNormal} files=${freeFiles('normal')} />
      ${FAST_MP3_ENABLED && html`<${LectureSource} mode="fast" value=${fast} onChange=${setFast} files=${freeFiles('fast')} />`}
      <fieldset className="lec-src">
        <legend>${t('pubOptional')}</legend>
        <label className="pub-field"><small>${t('pubDate')}</small>
          <input type="date" dir="ltr" value=${pubDate} max="2100-12-31" onInput=${e => setPubDate(e.target.value)} />
        </label>
        <label className="pub-field"><small>${t('pubUrl')}</small>
          <input dir="ltr" className="lec-url" value=${pubUrl} placeholder="https://…" autoComplete="off" autoCapitalize="off" spellCheck="false"
            onInput=${e => setPubUrl(e.target.value.trim())} />
        </label>
      </fieldset>
      <button className="cta" type="submit" disabled=${busy}>${busy ? t('pleaseWait') : editing ? t('lecSaveEdit') : t('lecAdd')}</button>
      ${editing && html`<button type="button" className="link-btn muted center-text" onClick=${() => { reset(); setMsg(null); }}>${t('cancel')}</button>`}
      ${msg && html`<p className=${msg === 'lecSaved' || msg === 'lecDeleted' ? 'hint lec-ok' : 'form-error'}>${t(msg)}</p>`}
    </form>
    ${added.length > 0 && html`<ul className="staff-list">
      ${added.map(l => html`<li key=${l.id}>
        <span><b>${l.title}</b><br /><span className="hint">${FAST_MP3_ENABLED ? t('lecDurations', { normal: fmtTime(l.normal), fast: fmtTime(l.fast) }) : fmtTime(l.normal)}</span></span>
        <span className="lec-actions">
          <button className="link-btn" disabled=${busy} onClick=${() => startEdit(l)}>${t('edit')}</button>
          <button className="link-btn muted" disabled=${busy} onClick=${() => remove(l)}>${t('delete')}</button>
        </span>
      </li>`)}
    </ul>`}
  </div>`;
}

// من هم متصلون الآن وأين (للمالك): يوضّح الفرق بين من يستمع ومن فتح الموقع فقط
const PLACE_LABEL = { home: 'placeHome', course: 'sourceCourse', normal: 'sourceNormal', fast: 'sourceFast' };
function StaffOnline({ users }) {
  const by = {};
  users.forEach(u => { const k = PLACE_LABEL[u.at] ? u.at : 'home'; by[k] = (by[k] || 0) + 1; });
  const now = serverNow();
  const ago = (ts) => {
    const m = Math.max(0, Math.round((now - (ts || now)) / 60000));
    return m < 60 ? t('minutesOnly', { m }) : t('hoursMinutes', { h: Math.floor(m / 60), m: m % 60 });
  };
  // من يستمع الآن أولًا، ثم الأقدم اتصالًا
  const sorted = [...users].sort((a, b) => (b.p === true) - (a.p === true) || (a.since || 0) - (b.since || 0));
  return html`<div className="staff-online">
    <div className="rep-grid">
      <div><b>${users.filter(u => u.p === true).length}</b><small>${t('staffOnlineListening')}</small></div>
      <div><b>${users.length}</b><small>${t('staffOnlineAll')}</small></div>
    </div>
    <ul className="staff-list">
      ${sorted.map((u, i) => html`<li key=${i}>
        <span>${u.p === true && html`<span className="playing-mark" title=${t('staffOnlinePlaying')}>▶</span>`}<bdi dir="ltr">${u.countryCode || '—'}</bdi> · ${t(PLACE_LABEL[u.at] || 'placeHome')}</span>
        <span className="hint">${t('staffOnlineSince', { t: ago(u.since) })}</span>
      </li>`)}
    </ul>
  </div>`;
}

// عدد المستمعين في كل مرتبة، من /badges المقروءة للجميع
function StaffBadges() {
  const levels = Array.from({ length: LVL_MAX }, (_, i) => i + 1);
  const by = { core: 0 };
  levels.forEach(l => { by[l] = 0; });
  Object.keys(badges.all()).forEach(n => {
    const l = badges.levelOf(n);
    if (l === 0) by.core++; else if (l >= 1) by[l]++;
  });
  return html`<div className="rep-grid">
    <div><b>${by.core}</b><small>${t('badgeCore')}</small></div>
    ${levels.map(l => html`<div key=${l}><b>${by[l]}</b><small>${t('staffBadgeLevel', { n: l })}</small></div>`)}
  </div>`;
}

// تقرير الاستماع من بيانات الحسابات (للمالك). يُحمَّل بزر، لا تلقائيًا، حتى لا يستهلك التنزيل
const STAFF_PERIODS = [{ key: '7', days: 7 }, { key: '30', days: 30 }, { key: 'all', days: 0 }];
function StaffReport() {
  const [users, setUsers] = useState(null);
  const [anon, setAnon] = useState([]);
  const [who, setWho] = useState('all');   // all | members | anon
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [period, setPeriod] = useState('30');
  const [siteSec, setSiteSec] = useState(null);

  const load = async () => {
    setBusy(true); setError(null);
    const r = await staff.loadUsers();
    if (r.error) { setBusy(false); return setError(r.error); }
    const a = await staff.loadAnon(new Set(r.users.map(u => u.an).filter(Boolean)));
    setBusy(false);
    setUsers(r.users);
    setAnon(a.users || []);
    try { setSiteSec((await database.ref('/stats/listen_seconds').once('value')).val() || 0); } catch (e) {}
  };

  if (!users) {
    return html`<div>
      <p className="acc-line">${t('staffReportHint')}</p>
      <button className="small-btn" disabled=${busy} onClick=${load}>${busy ? t('pleaseWait') : t('staffReportLoad')}</button>
      ${error && html`<p className="form-error">${t(error)}</p>`}
    </div>`;
  }

  const p = STAFF_PERIODS.find(x => x.key === period);
  const today = new Date();
  const group = who === 'members' ? users : who === 'anon' ? anon : users.concat(anon);
  const r = withRadio(buildListenReport(group, p.days ? dayKey(addDays(today, -(p.days - 1))) : '00000000', dayKey(today), !p.days));
  const srcTotal = r.c + r.r;
  const coreDone = group.filter(u => u.d && u.d.core).length;
  const fullDone = group.filter(u => u.d && u.d.lvl >= 1).length;
  return html`<div className="staff-report">
    <div className="seg seg-3" role="tablist">
      ${[['all', 'staffWhoAll', users.length + anon.length], ['members', 'staffWhoMembers', users.length], ['anon', 'staffWhoAnon', anon.length]].map(([k, l, n]) =>
        html`<button key=${k} role="tab" aria-selected=${who === k} className=${who === k ? 'on' : ''} onClick=${() => setWho(k)}>${t(l)} <bdi>${n}</bdi></button>`)}
    </div>
    <div className="seg seg-3" role="tablist">
      ${STAFF_PERIODS.map(x => html`<button key=${x.key} role="tab" aria-selected=${period === x.key}
        className=${period === x.key ? 'on' : ''} onClick=${() => setPeriod(x.key)}>${t('staffPeriod' + x.key)}</button>`)}
    </div>

    <div className="rep-grid">
      <div><b>${r.listeners}</b><small>${t('staffRepListeners', { n: r.accounts })}</small></div>
      <div><b>${r.total > 0 ? fmtListen(r.total) : '—'}</b><small>${t('staffRepTotal')}</small></div>
      <div><b>${r.listeners ? fmtListen(r.total / r.listeners) : '—'}</b><small>${t('staffRepAverage')}</small></div>
      <div><b>${siteSec != null ? fmtHours(siteSec) : '—'}</b><small>${t('staffRepSite')}</small></div>
      <div><b>${coreDone}</b><small>${t('badgeCore')}</small></div>
      <div><b>${fullDone}</b><small>${t('staffRepFullDone')}</small></div>
    </div>

    ${!ONE_SOURCE && srcTotal > 0 && html`<${React.Fragment}>
      <h3>${t('staffRepSources')}</h3>
      <div className="src-bar">
        ${SOURCES.map(s => r[s.key] > 0 && html`<span key=${s.key} className=${s.cls} style=${{ width: (r[s.key] / srcTotal * 100) + '%' }}></span>`)}
      </div>
      <ul className="src-legend">
        ${[...SOURCES].sort((a, b) => r[b.key] - r[a.key]).map(s => html`<li key=${s.key}>
          <span className=${'dot ' + s.cls}></span>${t(s.label)}
          <b>${r[s.key] > 0 ? fmtListen(r[s.key]) : '—'} <${Pct} value=${Math.round(r[s.key] / srcTotal * 100) + '%'} /></b>
        </li>`)}
        ${r.legacy > 0 && html`<li><span className="dot"></span>${t('staffRepLegacy')}<b>${fmtListen(r.legacy)}</b></li>`}
      </ul>
    <//>`}

    ${r.lectures.length > 0 && html`<${React.Fragment}>
      <h3>${t('staffRepLectures')}</h3>
      <ul className="staff-list">
        ${r.lectures.slice(0, 10).map(e => html`<li key=${e.id}>
          <span><b>${shortTitle(e.id)}</b> · ${e.sec > 0 ? fmtListen(e.sec) : '—'}</span>
          <span className="hint">${t('staffRepLecMeta', { people: e.people, done: e.done })}</span>
        </li>`)}
      </ul>
    <//>`}

    ${r.top.length > 0 && html`<${React.Fragment}>
      <h3>${t('staffRepTop')}</h3>
      <ul className="staff-list">
        ${r.top.slice(0, 10).map((u, i) => html`<li key=${i}>
          <span className="top-who">${u.anon ? html`<span className="who-anon" aria-hidden="true"></span>${t('staffWhoAnonOne')}` : html`<${Icon} name="user" size=${14} />${t('staffWhoMemberOne')}`}</span>
          <span className="hint">${fmtListen(u.sec)}</span>
        </li>`)}
      </ul>
    <//>`}

    ${r.listeners === 0 && html`<p className="hint center-text">${t('staffRepEmpty')}</p>`}
    <button className="link-btn muted" disabled=${busy} onClick=${load}>${busy ? t('pleaseWait') : t('staffReportReload')}</button>
  </div>`;
}

// قسم مطوي في صفحة المميزين: يُفتح بالضغط على عنوانه، ولا يُحمَّل محتواه قبل فتحه
const StaffOpenCtx = React.createContext(null);
function StaffSection({ title, badge, children }) {
  const ctx = useContext(StaffOpenCtx);
  const ref = useRef(null);
  const open = ctx.open === title;
  useEffect(() => {
    if (open && ref.current) requestAnimationFrame(() => ref.current && ref.current.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  }, [open]);
  return html`<section ref=${ref} className=${'staff-sec' + (open ? ' open' : '')}>
    <button className="staff-sec-head" onClick=${() => ctx.setOpen(open ? null : title)} aria-expanded=${open}>
      <span>${title}</span>
      ${badge > 0 && html`<span className="c-count">${badge}</span>`}
      <span className=${'chev' + (open ? ' chev-open' : '')} aria-hidden="true">⌄</span>
    </button>
    <${Collapse} open=${open}>${html`<div className="staff-sec-body">${children}</div>`}<//>
  </section>`;
}

// عدد البلاغات المفتوحة، ليظهر بجانب عنوان القسم دون فتحه (للمالك فقط)
function useFeedbackCount(enabled) {
  const [n, setN] = useState(0);
  useEffect(() => (enabled ? feedbackApi.watch(list => setN(list.length)) : undefined), [enabled]);
  return enabled ? n : 0;
}

// أسئلة البحث (آخر 90 يومًا) بلا أي بيانات تعرّف أصحابها: للمالك فقط، تُحمّل عند فتح القسم.
// الإحصاءات والرسم من السجل نفسه. اليوم في السجل بتوقيت UTC، أي يبدأ الساعة 3 فجرًا بتوقيت السعودية، مثل حد الترتيب الذكي
const SLOG_DAYS = 90;
function slogDays(daily, today) {
  const by = new Map(daily.map(x => [x.d, x]));
  const end = new Date(today + 'T00:00:00Z');
  const first = daily.length ? new Date(daily[0].d + 'T00:00:00Z') : end;
  const out = [];
  for (let i = SLOG_DAYS - 1; i >= 0; i--) {
    const dt = new Date(end.getTime() - i * 86400000);
    if (dt < first) continue;
    const d = dt.toISOString().slice(0, 10);
    const x = by.get(d);
    out.push({ d, n: x ? x.n : 0, r: x ? x.r : 0 });
  }
  return out;
}
const slogMedian = (arr) => {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
const slogDate = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('ar-EG-u-nu-latn', { day: 'numeric', month: 'long', timeZone: 'UTC' });
function SearchLogChart({ days, cap }) {
  const W = 300, H = 90;
  const max = days.reduce((m, x) => Math.max(m, x.n), 0);
  // خط الحد يظهر حين تقترب الأيام منه، وإلا تضيع الأعمدة الصغيرة تحته
  const showCap = max >= cap / 2;
  const top = Math.max(showCap ? cap * 1.1 : 0, max * 1.1, 5);
  const bw = W / SLOG_DAYS;
  const x0 = W - days.length * bw;
  return html`<svg className="slog-chart" viewBox=${'0 0 ' + W + ' ' + (H + 2)} role="img" aria-label=${t('searchStatChart')}>
    ${days.map((x, i) => {
      const h = x.n ? Math.max(1.5, (x.n / top) * H) : 0;
      return html`<rect key=${x.d} x=${x0 + i * bw + 0.4} y=${H - h} width=${Math.max(0.6, bw - 0.8)} height=${h} rx="0.6"
        className=${x.r >= cap ? 'slog-bar cap' : 'slog-bar'}><title>${slogDate(x.d)}: ${x.n}</title></rect>`;
    })}
    ${showCap && html`<line x1="0" x2=${W} y1=${H - (cap / top) * H} y2=${H - (cap / top) * H} className="capline" />`}
    <line x1="0" x2=${W} y1=${H + 0.5} y2=${H + 0.5} className="base" />
  </svg>`;
}
// السؤال ونتائجه نصًّا للنسخ: ما ظهر للزائر وقتها كما هو في السجل
const slogRes = (r) => (r.res || []).filter(x => LECTURE_BY_ID[x[0]]);
const slogText = (r) => [
  '«' + r.q + '»',
  r.d + ' · ' + t(r.o ? 'searchLogOpened' : 'searchLogNotOpened'),
  ...(slogRes(r).length ? slogRes(r).map((x, i) => (i + 1) + '. ' + LECTURE_BY_ID[x[0]].title + ' · ' + t('semMinute', { m: x[1] })) : [t('searchLogNone')]),
].join('\n');
// نتائج السؤال المسجّلة، دون إعادة البحث: نص الدقيقة يُقرأ من الخادم بلا نموذج، والضغط يفتح اللقاء عندها
function SearchLogResults({ row }) {
  const list = slogRes(row);
  const [texts, setTexts] = useState({});
  useEffect(() => {
    let on = true;
    list.forEach(([lid, m], i) => semantic.clip(lid, m, m + 1)
      .then(x => { if (on) setTexts(o => Object.assign({}, o, { [i]: Object.keys(x).map(Number).sort((a, b) => a - b).map(k => x[k]).join(' ') })); })
      .catch(() => {}));
    return () => { on = false; };
  }, []);
  if (!list.length) return html`<p className="slog-res">${t('searchLogNone')}</p>`;
  return html`<div className="slog-open">
    ${list.map(([lid, m], i) => html`<button key=${i} className="slog-hit" onClick=${() => go('#/lecture/' + lid + '?t=' + (m - 1) * 60)}>
      <b>${LECTURE_BY_ID[lid].title}</b><span className="slog-min">${t('semMinute', { m })}</span>
      ${texts[i] && html`<span className="slog-say" dir="auto">${texts[i]}</span>`}
    </button>`)}
  </div>`;
}
function SearchLogAdmin() {
  const [openRow, setOpenRow] = useState(null);
  const copy = (text) => copyText(text).then(() => flashToast(t('copied')), () => {});
  const [data, setData] = useState(null);
  const [err, setErr] = useState(false);
  const load = () => { setErr(false); setData(null); semantic.list().then(setData, () => setErr(true)); };
  useEffect(load, []);
  if (err) return html`<p className="form-error">${t('syncFailed')} <button className="link-btn" onClick=${load}>${t('retry')}</button></p>`;
  if (!data) return html`<p className="srch-state"><span className="spinner small"></span></p>`;
  const rows = data.rows;
  if (!rows.length) return html`<p className="acc-line">${t('searchLogEmpty')}</p>`;
  const days = slogDays(data.daily, data.today);
  const todayN = (days.find(x => x.d === data.today) || { n: 0 }).n;
  const best = days.reduce((m, x) => (x.n > m.n ? x : m), { n: 0, d: data.today });
  const capDays = days.filter(x => x.r >= data.cap).length;
  return html`<div className="slog">
    <div className="slog-stats">
      <span>${t('searchStatToday', { n: todayN })}</span>
      <span>${t('searchStatMax', { n: best.n, d: slogDate(best.d) })}</span>
      <span>${t('searchStatMedian', { n: slogMedian(days.map(x => x.n)) })}</span>
      <span>${t('searchStatCapDays', { n: capDays })}</span>
    </div>
    <p className="slog-chart-title">${t('searchStatChart')}</p>
    <${SearchLogChart} days=${days} cap=${data.cap} />
    <p className="acc-line hint">${t('searchLog90')} · ${rows.length}</p>
    <button className="link-btn slog-copy-all" onClick=${() => copy(rows.map(slogText).join('\n\n'))}><${Icon} name="copy" size=${15} />${t('searchLogCopyAll')}</button>
    <ul className="slog-list">
      ${rows.map((r, i) => html`<li key=${i}>
        <button className="slog-row" onClick=${() => setOpenRow(openRow === i ? null : i)} aria-expanded=${openRow === i}>
          <span className="slog-q" dir="auto">${r.q}</span>
          <${Icon} name=${openRow === i ? 'chevUp' : 'chevDown'} size=${16} />
        </button>
        <div className="slog-meta"><span>${r.d}</span><span className=${r.o ? 'slog-yes' : 'slog-no'}>${r.o ? t('searchLogOpened') : t('searchLogNotOpened')}</span>
          <button className="slog-copy" onClick=${() => copy(slogText(r))} aria-label=${t('searchLogCopy')} title=${t('searchLogCopy')}><${Icon} name="copy" size=${16} /></button>
        </div>
        ${openRow === i && html`<${SearchLogResults} row=${r} />`}
      </li>`)}
    </ul>
  </div>`;
}

function StaffPage({ users }) {
  const feedbackCount = useFeedbackCount(!!staff.isOwner);
  const reportedCount = Object.keys(useReactionTree(reactions.watchReports)).length;
  const tzQueueCount = useTzQueue(!!staff.isOwner).length;
  useStaffVersion();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [uid, setUid] = useState('');
  const [name, setName] = useState('');
  const [mod, setMod] = useState(false);
  const [copied, setCopied] = useState(false);
  const [openSec, setOpenSec] = useState(null);   // قسم واحد مفتوح في كل مرة
  const secCtx = useMemo(() => ({ open: openSec, setOpen: setOpenSec }), [openSec]);

  const signIn = async () => {
    setBusy(true); setMsg(null);
    const r = await staff.signIn();
    setBusy(false);
    if (r.error) setMsg(t(r.error));
  };
  const copyUid = async () => {
    try { await navigator.clipboard.writeText(staff.uid); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch (e) {}
  };
  const countSubs = async () => {
    setBusy(true); setMsg(null);
    const r = await staff.countSubscribers();
    setBusy(false);
    setMsg(r.error ? t(r.error) : t('staffCountDone', { n: r.n }));
  };
  const addOne = async (e) => {
    e.preventDefault();
    setBusy(true); setMsg(null);
    const r = await staff.add(uid, name, mod);
    setBusy(false);
    if (r.error) setMsg(t(r.error));
    else { setUid(''); setName(''); setMod(false); }
  };

  return html`<div className="page staff">
    <div className="topbar"><${BackButton} to="#/" /></div>
    <div className="panel">
      <h1 className="acc-title">${t('staffTitle')}</h1>

      ${!staff.user
        ? html`<button className="cta" disabled=${busy} onClick=${signIn}>${busy ? t('pleaseWait') : t('staffSignIn')}</button>`
        : html`<div className="staff-box">
            <p className="acc-line">${staff.user.email || ''}</p>
            ${staff.isStaff
              ? html`<p className="acc-line"><b className="staff-name"><span className="staff-check"><${Icon} name="check" size=${11} /></span>${staff.name}</b>
                  · ${staff.isOwner ? t('staffOwner') : staff.isMod ? t('staffMod') : t('staffMember')}</p>`
              : html`<p className="acc-line">${t('staffNotYet')}</p>`}
            <div className="uid-row">
              <code dir="ltr">${staff.uid}</code>
              <button className="small-btn" onClick=${copyUid}>${copied ? t('copied') : t('copy')}</button>
            </div>
          </div>`}

      ${staff.isOwner && html`<${StaffOpenCtx.Provider} value=${secCtx}><div className="staff-admin">
        <${StaffSection} title=${t('feedbackListTitle')} badge=${feedbackCount}><${FeedbackList} /><//>
        <${StaffSection} title=${t('reportedPostsTitle')} badge=${reportedCount}><${ReportedPosts} /><//>
        <${StaffSection} title=${t('tzAdminTitle')} badge=${tzQueueCount}><${TzAdmin} /><//>
        <${StaffSection} title=${t('staffOnlineTitle')} badge=${users.length}><${StaffOnline} users=${users} /><//>
        <${StaffSection} title=${t('staffReportTitle')}><${StaffReport} /><//>
        <${StaffSection} title=${t('staffBadgesTitle')}><${StaffBadges} /><//>
        <${StaffSection} title=${t('lecAdminTitle')}><${LectureAdmin} /><//>
        <${StaffSection} title=${t('pubAdminTitle')} badge=${Object.keys(published.all()).length}><${PublishedAdmin} /><//>
        <${StaffSection} title=${t('silAdminTitle')} badge=${silences.list().length}><${SilencesAdmin} /><//>
        <${StaffSection} title=${t('searchLogTitle')}><${SearchLogAdmin} /><//>
        <${StaffSection} title=${t('staffMembersTitle')} badge=${Object.keys(staff.list).length}>
          <form onSubmit=${addOne}>
            <input className="name-input" dir="ltr" placeholder=${t('staffUidPh')} value=${uid} onInput=${e => setUid(e.target.value)} aria-label=${t('staffUidPh')} />
            <input className="name-input" placeholder=${t('staffNamePh')} value=${name} onInput=${e => setName(e.target.value)} aria-label=${t('staffNamePh')} />
            <label className="check-row"><input type="checkbox" checked=${mod} onChange=${e => setMod(e.target.checked)} />${t('staffCanDelete')}</label>
            <button className="cta" type="submit" disabled=${busy || !uid.trim() || !name.trim()}>${t('staffAdd')}</button>
          </form>
          <ul className="staff-list">
            ${Object.entries(staff.list).map(([id, s]) => html`<li key=${id}>
              <span><b>${s.name}</b> · ${s.owner ? t('staffOwner') : s.mod ? t('staffMod') : t('staffMember')}</span>
              ${!s.owner && html`<button className="link-btn muted" onClick=${() => window.confirm(t('staffRemoveConfirm', { name: s.name })) && staff.remove(id)}>${t('delete')}</button>`}
            </li>`)}
          </ul>
        <//>
        <${StaffSection} title=${t('staffCountTitle')}>
          <p className="acc-line">${t('staffCountHint')}</p>
          <button className="small-btn" disabled=${busy} onClick=${countSubs}>${busy ? t('pleaseWait') : t('staffCountBtn')}</button>
        <//>
      </div><//>`}

      ${msg && html`<p className="form-error">${msg}</p>`}
      ${staff.user && html`<button className="link-btn muted center-text" onClick=${() => staff.signOut()}>${t('staffSignOut')}</button>`}
    </div>
  </div>`;
}

// =====================
// التقرير
// =====================
const PERIODS = ['day', 'week', 'month', 'year'];
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const atMidnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

// حدود الفترة وأعمدتها: الأسبوع يبدأ يوم السبت، والسنة هي آخر 12 شهرًا
function periodRange(period, offset = 0) {
  const today = atMidnight(new Date());
  if (period === 'day') {
    const d = addDays(today, -offset);
    return { from: d, to: d, buckets: [] };
  }
  if (period === 'week') {
    const start = addDays(today, -((today.getDay() + 1) % 7) - 7 * offset);
    const buckets = Array.from({ length: 7 }, (_, i) => {
      const d = addDays(start, i);
      return { from: d, to: d, label: t('weekdays').split(',')[i], today: +d === +today };
    });
    return { from: start, to: addDays(start, 6), buckets };
  }
  if (period === 'month') {
    const start = new Date(today.getFullYear(), today.getMonth() - offset, 1);
    const end = new Date(start.getFullYear(), start.getMonth() + 1, 0);
    const buckets = Array.from({ length: end.getDate() }, (_, i) => {
      const d = addDays(start, i);
      return { from: d, to: d, label: String(i + 1), today: +d === +today };
    });
    return { from: start, to: end, buckets };
  }
  const first = new Date(today.getFullYear(), today.getMonth() - 11 - 12 * offset, 1);
  const buckets = Array.from({ length: 12 }, (_, i) => {
    const from = new Date(first.getFullYear(), first.getMonth() + i, 1);
    const to = new Date(from.getFullYear(), from.getMonth() + 1, 0);
    return { from, to, label: String(from.getMonth() + 1), today: offset === 0 && i === 11 };
  });
  return { from: first, to: buckets[11].to, buckets };
}

// وقت الاستماع: أقل من دقيقة يُكتب نصًا بدل الصفر
const fmtListen = (sec) => (sec > 0 && sec < 60 ? t('lessThanMinute') : fmtHours(sec));

// مصادر الاستماع في التقارير: الكورس والراديو (محطتا الراديو العادية والسريعة معًا)
const SOURCES = [
  { key: 'c', label: 'sourceCourse', cls: 'src-c' },
  { key: 'r', label: 'sourceRadio', cls: 'src-n' },
];
const withRadio = (o) => ({ ...o, r: (o.n || 0) + (o.f || 0) });
const ONE_SOURCE = !RADIO_ENABLED;

function ReportPage() {
  useProgressVersion();
  const [period, setPeriod] = useState('week');
  const r = periodRange(period);
  const st = withRadio(progress.stats(dayKey(r.from), dayKey(r.to)));
  const pr = periodRange(period, 1);
  const prev = progress.stats(dayKey(pr.from), dayKey(pr.to));
  const total = st.total;
  const totalShown = useCountUp(total);

  const bars = r.buckets.map(b => {
    const from = dayKey(b.from), to = dayKey(b.to);
    const src = { c: 0, n: 0, f: 0 };
    Object.entries(st.bySrc).forEach(([k, v]) => {
      if (k >= from && k <= to) { src.c += v.c; src.n += v.n; src.f += v.f; }
    });
    return { ...b, src: withRadio(src), s: src.c + src.n + src.f };
  });
  const maxBar = Math.max(60, ...bars.map(b => b.s));

  let compare = null;
  if (prev.total >= 60 && total >= 60) {
    const diff = Math.round((total - prev.total) / prev.total * 100);
    if (diff !== 0) compare = { up: diff > 0, text: t(diff > 0 ? 'moreThanPrev' : 'lessThanPrev', { n: Math.abs(diff), p: t('prev_' + period) }) };
  }

  return html`<div className="page report">
    <div className="topbar">
      <${BackButton} to="#/course" />
      <div className="top-left"><${NameChip} badgeOnly /></div>
    </div>

    <div className="panel tint-course">
      <h1 className="acc-title">${t('report')}</h1>
      <div className="seg seg-4" role="tablist">
        ${PERIODS.map(p => html`<button key=${p} role="tab" aria-selected=${period === p}
          className=${period === p ? 'on' : ''} onClick=${() => setPeriod(p)}>${t('period_' + p)}</button>`)}
      </div>

      ${total < 1
        ? html`<div className="empty-report">
            <span className="title-icon big"><${Icon} name="chart" size=${26} /></span>
            <p>${t('empty_' + period)}</p>
          </div>`
        : html`<div>
            <div className="rep-total">
              <small>${t('listenTime')}</small>
              <b>${fmtListen(total >= 60 ? Math.max(60, totalShown) : total)}</b>
              ${compare && html`<span className=${'rep-compare' + (compare.up ? ' up' : '')}>${compare.up ? '↑' : '↓'} ${compare.text}</span>`}
            </div>

            ${!ONE_SOURCE && html`<${React.Fragment}>
            <div className="src-bar" aria-hidden="true">
              ${SOURCES.map(s => st[s.key] > 0 && html`<span key=${s.key} className=${s.cls} style=${{ width: (st[s.key] / total * 100) + '%' }}></span>`)}
            </div>
            <ul className="src-legend">
              ${SOURCES.map(s => html`<li key=${s.key}><span className=${'dot ' + s.cls}></span>${t(s.label)}<b>${st[s.key] > 0 ? fmtListen(st[s.key]) : '—'}</b></li>`)}
            </ul>
            <//>`}

            ${bars.length > 0 && html`<div className=${'chart chart-' + period} role="img" aria-label=${t('chartLabel')}>
              ${bars.map((b, i) => html`<div key=${i} className=${'col' + (b.today ? ' col-today' : '')}>
                <div className="col-bar">
                  <div className="col-stack" style=${{ height: (b.s / maxBar * 100) + '%' }}>
                    ${ONE_SOURCE ? html`<span className="src-c" style=${{ flexGrow: 1 }}></span>`
                      : SOURCES.map(s => b.src[s.key] > 0 && html`<span key=${s.key} className=${s.cls} style=${{ flexGrow: b.src[s.key] }}></span>`)}
                  </div>
                </div>
                ${(period !== 'month' || i % 5 === 0 || b.today) && html`<small>${b.label}</small>`}
              </div>`)}
            </div>`}

            <div className="rep-grid">
              <div><b>${st.completed}</b><small>${t('completedInPeriod')}</small></div>
              <div><b>${st.activeDays}</b><small>${t('listenDays')}</small></div>
            </div>
            ${st.top && st.top.sec >= 60 && html`<div className="rep-top">
              <small>${t('mostListened')}</small>
              <b>${LECTURE_BY_ID[st.top.id].title}</b>
              <span className="hint">${fmtListen(st.top.sec)}</span>
            </div>`}
          </div>`}
    </div>
  </div>`;
}

// =====================
// تثبيت الموقع كتطبيق على الشاشة الرئيسية
// الزر ظاهر في كل المتصفحات: يثبّت مباشرة إن سمح المتصفح، وإلا يعرض الخطوات
// =====================
const IS_STANDALONE = (() => {
  try { return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; }
  catch (e) { return false; }
})();
let installPrompt = null;
const installListeners = new Set();
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  installListeners.forEach(fn => fn());
});
window.addEventListener('appinstalled', () => { installPrompt = null; installListeners.forEach(fn => fn()); });

// خطوات التثبيت حسب المتصفح
function installSteps() {
  const ua = navigator.userAgent;
  if (IS_IOS) return 'installStepsIos';
  if (/SamsungBrowser/i.test(ua)) return 'installStepsSamsung';
  if (/Firefox/i.test(ua)) return 'installStepsFirefox';
  if (/Android/i.test(ua)) return 'installStepsAndroid';
  return 'installStepsDesktop';
}

function InstallButton() {
  const [, setV] = useState(0);
  const [help, setHelp] = useState(false);
  useEffect(() => {
    const fn = () => setV(x => x + 1);
    installListeners.add(fn);
    return () => installListeners.delete(fn);
  }, []);
  if (IS_STANDALONE) return null;

  const onClick = async () => {
    if (installPrompt) {
      const p = installPrompt;
      installPrompt = null;
      try { p.prompt(); await p.userChoice; } catch (e) {}
      setV(x => x + 1);
      return;
    }
    setHelp(true);
  };

  return html`<span>
    <button className="foot-btn" onClick=${onClick}><${Icon} name="download" size=${16} />${t('installApp')}</button>
    ${help && html`<div className="modal-back" data-swipe="1" onClick=${() => setHelp(false)}>
      <div className="modal" role="dialog" aria-modal="true" onClick=${e => e.stopPropagation()}>
        <h2><${Icon} name="download" size=${18} />${t('installTitle')}</h2>
        <ol>${t(installSteps()).split('|').map((s, i) => html`<li key=${i}>${s}</li>`)}</ol>
        <button className="cta" onClick=${() => setHelp(false)}>${t('gotIt')}</button>
      </div>
    </div>`}
  </span>`;
}


// =====================
// صفحة الاسم
// =====================
function AccountPage({ returnTo }) {
  useAccountVersion();
  useProgressVersion();
  const [tab, setTab] = useState('login');
  const [codeExample] = useState(randomCodeExample);
  const [shotOpen, setShotOpen] = useState(false);   // مثال مختلف في كل زيارة للصفحة
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);
  const [confirmOut, setConfirmOut] = useState(false);
  // اسم التعليقات: ما دام معدّلًا ولم يُحفظ يصبح الزر الكبير «حفظ»
  const [titleValue, setTitleValue] = useState(() => account.title);
  const [titleMsg, setTitleMsg] = useState(null);
  // إذا وصل اسم محفوظ من جهاز آخر يُعرض بدل القديم
  useEffect(() => { setTitleValue(account.title); }, [account.title]);
  const titleDirty = account.loggedIn && titleValue.trim() !== account.title;
  const saveTitle = async () => {
    const r = await account.setTitle(titleValue);
    if (r.error) return setTitleMsg({ err: true, text: t(r.error) });
    setTitleValue(account.title);
    setTitleMsg({ text: t('titleSaved') });
    setTimeout(() => setTitleMsg(m => (m && !m.err ? null : m)), 3000);
  };

  // بعد النجاح: رسالة قصيرة ثم العودة إلى الصفحة السابقة
  useEffect(() => {
    if (!success || success === 'savedAs') return;   // بعد الإنشاء تبقى شاشة «احفظ رمزك» حتى يؤكد الحفظ
    const id = setTimeout(() => go(returnTo), 1800);
    return () => clearTimeout(id);
  }, [success, returnTo]);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setError(null);
    const res = tab === 'new' ? await account.create(value) : await account.login(value);
    setBusy(false);
    if (res.error) setError(res.error);
    else { codeTypedNow(); setValue(''); setSuccess(tab === 'new' ? 'savedAs' : 'restoredAs'); }
  };

  const warn = html`<p className="name-warn">${t('nameWarning')}</p>`;
  const continueBtn = html`<button className="cta" onClick=${() => go(returnTo)}>${t('continueListening')}</button>`;

  if (success === 'savedAs' && account.loggedIn) {
    return html`<div className="page account">
      <div className="topbar"></div>
      <${SaveCodeScreen} code=${account.name} onDone=${() => go(returnTo)} />
    </div>`;
  }

  if (success && account.loggedIn) {
    return html`<div className="page account">
      <div className="topbar"><${BackButton} to=${returnTo} /></div>
      <div className="panel center">
        <span className="success-icon"><${Icon} name="check" size=${28} /></span>
        <p className="success-text">${t(success)} <bdi dir="ltr">${account.name}</bdi></p>
        ${warn}
        ${continueBtn}
      </div>
    </div>`;
  }

  if (account.loggedIn) {
    const hidden = account.isHidden();
    const sum = progress.summary();
    return html`<div className="page account">
      <div className="topbar"></div>
      <${PathCard} />
      <div className="panel">
        <h1 className="acc-title">${t('accountTitle')}</h1>
        <div className="acc-name">
          <bdi dir="ltr">${hidden ? '•'.repeat(Math.min(10, account.name.length)) : account.name}</bdi>
          <button className="eye" onClick=${() => account.setHidden(!hidden)}
            aria-label=${hidden ? t('showName') : t('hideName')}><${Icon} name=${hidden ? 'eye' : 'eyeOff'} /></button>
        </div>
        ${warn}
        <button className="link-btn" onClick=${() => setShotOpen(true)}>${t('codeShotOpen')}</button>
        ${shotOpen && html`<${CodeShot} code=${account.name} onClose=${() => setShotOpen(false)} />`}
        <p className="acc-line">${t('accountHint')}</p>
        <p className="acc-line">
          <span className=${'sync-dot sync-' + account.status}></span>
          ${t(SYNC_KEY[account.status] || 'syncIdle')}
          <button className="link-btn" onClick=${() => account.sync()}>${t('syncNow')}</button>
        </p>
        <p className="acc-line">${t('doneOf', { done: sum.done, count: lecturesText(sum.count) })} · <${Pct} value=${sum.percent} /></p>
        ${account.nick && html`<${TitleEditor} value=${titleValue} msg=${titleMsg}
          setValue=${(v) => { setTitleValue(v); setTitleMsg(null); }} onSave=${saveTitle} />`}
        ${titleDirty
          ? html`<button className="cta" onClick=${saveTitle} disabled=${!titleValue.trim()}>${t('save')}</button>`
          : continueBtn}
        <div className="acc-out">
          ${confirmOut
            ? html`<div>
                <p className="acc-line">${t('logoutConfirm')}</p>
                <div className="nav">
                  <button className="small-btn danger" onClick=${async () => { await account.logout(); setConfirmOut(false); }}>${t('logoutYes')}</button>
                  <button className="small-btn" onClick=${() => setConfirmOut(false)}>${t('cancel')}</button>
                </div>
              </div>`
            : html`<button className="link-btn muted" onClick=${() => setConfirmOut(true)}>${t('logout')}</button>`}
        </div>
        <p className="foot-link"><button className="link-btn muted" onClick=${() => go('#/feedback')}>${t('reportProblem')}</button></p>
      </div>
      ${!RADIO_ENABLED && html`<footer className="foot"><${InstallButton} /><${FacebookLink} /></footer>`}
    </div>`;
  }

  return html`<div className="page account">
    <div className="topbar"></div>
    <div className="panel">
      <h1 className="acc-title">${t('accountTitle')}</h1>
      <p className="acc-line">${t('accountIntro')}</p>

      <div className="seg" role="tablist">
        <button role="tab" aria-selected=${tab === 'login'} className=${tab === 'login' ? 'on' : ''}
          onClick=${() => { setTab('login'); setError(null); }}>${t('tabLogin')}</button>
        <button role="tab" aria-selected=${tab === 'new'} className=${tab === 'new' ? 'on' : ''}
          onClick=${() => { setTab('new'); setError(null); }}>${t('tabNew')}</button>
      </div>

      <form onSubmit=${submit}>
        <input className="name-input" dir="ltr" lang="en" value=${value} autoComplete="off" autoCapitalize="none"
          autoCorrect="off" spellCheck="false" placeholder=${tab === 'new' ? t('namePlaceholderNew', { ex: codeExample }) : t('namePlaceholderLogin')}
          onInput=${e => setValue(e.target.value)} aria-label=${t('accountTitle')} />
        ${tab === 'new' && /[\u0600-\u06FF]/.test(value.replace(/[٠-٩۰-۹]/g, '')) && html`<p className="form-error">${t('nameLatinOnly')}</p>`}
        ${tab === 'new' && html`<div className="name-tools"><span className="hint">${t('nameRules')}</span></div>`}
        ${tab === 'new' && html`<p className="hint code-tip">${t('codeTip')}</p>`}
        ${tab === 'new' && codeStrength(value) && html`<div className=${'strength strength-' + codeStrength(value)} aria-live="polite">
          <span className="strength-bar"><i></i><i></i><i></i></span>
          <span className="strength-label">${t('strength_' + codeStrength(value))}</span>
        </div>`}
        ${error && html`<p className="form-error">${t(error)}</p>`}
        ${tab === 'new' && html`<ul className="code-notes">
          <li>${t('codeNote1')}</li><li>${t('codeNote2')}</li><li>${t('codeNote3')}</li><li>${t('codeNote4')}</li>
        </ul>`}
        <button className="cta" type="submit" disabled=${busy || !value.trim()}>
          ${busy ? t('pleaseWait') : (tab === 'new' ? t('createName') : t('loginName'))}
        </button>
        ${tab === 'new' && progress.hasAny() && html`<p className="hint center-text">${t('mergeNote')}</p>`}
        ${tab === 'login' && html`<p className="hint center-text">${t('loginNote')}</p>`}
      </form>
    </div>
    ${!RADIO_ENABLED && html`<footer className="foot"><${InstallButton} /><${FacebookLink} /></footer>
      <p className="foot-link"><button className="link-btn muted" onClick=${() => go('#/feedback')}>${t('reportProblem')}</button></p>`}
  </div>`;
}

// تغيير اللقب الذي يسبق الرقم في التعليقات؛ الحفظ من الزر الكبير أسفل الصفحة أو بزر الإدخال
function TitleEditor({ value, setValue, msg, onSave }) {
  return html`<form className="title-edit" onSubmit=${(e) => { e.preventDefault(); onSave(); }}>
    <label><small>${t('titleLabel')}</small>
      <div className="title-row">
        <input value=${value} maxLength=${TITLE_MAX} enterKeyHint="done"
          onInput=${e => setValue(e.target.value)} aria-label=${t('titleLabel')} />
        <bdi className="title-num">${account.nick}</bdi>
      </div>
    </label>
    ${msg ? html`<p className=${msg.err ? 'form-error' : 'hint title-ok'}>${msg.text}</p>` : html`<p className="hint">${t('titleHint')}</p>`}
  </form>`;
}

// شاشة «احفظ رمزك» بعد إنشاء رمز جديد: نسخ، وحفظه كصورة، وتأكيد قبل المتابعة
// =====================
// شاشة صفراء كاملة للقطة شاشة: لون لا يتكرر في معرض الصور فيسهل إيجادها بين آلاف الصور،
// والرمز وحده بلا أي كلام. بلا اسم الموقع ولا شعاره ولا أي كلمة عن الكورس،
// فمن يراها في المعرض لا يعرف أنها لهذا الموقع
// =====================
// صورة الرمز: صفراء والرمز وحده، تُرسم في الصفحة فلا يظهر فيها أي رابط
async function makeCodeImage(code) {
  try { await document.fonts.ready; } catch (e) {}
  const W = 1080, H = 1920;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d');
  x.fillStyle = '#FFD60A'; x.fillRect(0, 0, W, H);
  // الرمز وحده في المنتصف، يصغر الخط إن طال الرمز
  x.direction = 'ltr'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillStyle = '#111';
  let size = 130;
  do { x.font = '800 ' + size + 'px ui-monospace, Menlo, Consolas, monospace'; size -= 4; } while (x.measureText(code).width > W - 160 && size > 40);
  x.fillText(code, W / 2, H / 2);
  return new Promise(res => c.toBlob(res, 'image/png'));
}
// الآيفون: قائمة المشاركة وفيها «حفظ الصورة» إلى الصور. غيره: تنزيل مباشر يظهر في معرض الصور
async function saveCodeImage(code) {
  const blob = await makeCodeImage(code);
  if (!blob) return false;
  const file = new File([blob], 'code.png', { type: 'image/png' });
  if (IS_IOS && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return true; } catch (e) { if (e && e.name === 'AbortError') return false; }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'code.png';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return true;
}

function CodeShot({ code, onClose }) {
  const [saved, setSaved] = useState(false);
  const save = async () => { if (await saveCodeImage(code)) setSaved(true); };
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, []);
  return html`<div className="code-shot" role="dialog" aria-modal="true" aria-label=${t('codeShotTitle')}>
    <bdi className="code-shot-code" dir="ltr">${code}</bdi>
    <button className="code-shot-save" onClick=${save}>${saved ? t('codeShotSaved') : t('codeShotSave')}</button>
    <button className="code-shot-done" onClick=${onClose}>${t('codeShotDone')}</button>
  </div>`;
}

function SaveCodeScreen({ code, onDone }) {
  const [shot, setShot] = useState(true);   // تظهر مرة تلقائيًا بعد إنشاء الحساب
  const [copied, setCopied] = useState(false);
  const [checked, setChecked] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(code); }
    catch (e) {
      const ta = document.createElement('textarea'); ta.value = code; document.body.appendChild(ta);
      ta.select(); try { document.execCommand('copy'); } catch (e2) {} ta.remove();
    }
    setCopied(true); setTimeout(() => setCopied(false), 2000);
  };
  return html`<div className="panel center save-code">
    ${shot && html`<${CodeShot} code=${code} onClose=${() => setShot(false)} />`}
    <span className="success-icon"><${Icon} name="check" size=${28} /></span>
    <h1 className="acc-title">${t('saveCodeTitle')}</h1>
    <p className="acc-line">${t('saveCodeHint')}</p>
    <bdi className="code-big" dir="ltr">${code}</bdi>
    <div className="nav">
      <button className="small-btn" onClick=${copy}>${copied ? t('copied') : t('copyCode')}</button>
      <button className="small-btn" onClick=${() => setShot(true)}>${t('codeShotOpen')}</button>
    </div>
    <label className="code-check">
      <input type="checkbox" checked=${checked} onChange=${e => setChecked(e.target.checked)} />
      <span>${t('savedCodeCheck')}</span>
    </label>
    <button className="cta" disabled=${!checked} onClick=${onDone}>${t('continueListening')}</button>
  </div>`;
}

const SYNC_KEY = { syncing: 'syncSyncing', synced: 'syncSynced', error: 'syncError', idle: 'syncIdle' };

// =====================
// المشغّل المصغّر: يظهر أسفل الشاشة أثناء الاستماع في صفحة أخرى
// =====================
// تنبيه خفيف لمن يفتح الموقع من المتصفح الداخلي لتطبيق (فيسبوك، إنستغرام...)، حيث يتعطل الصوت أحيانًا
// سطر واحد أعلى الصفحة لا يغطي شيئًا، ويختفي نهائيًا على هذا الجهاز عند إغلاقه
const IN_APP_KEY = 'inapp_hint_off';
const isInAppBrowser = () => /FBAN|FBAV|FB_IAB|Instagram|Line\/|TikTok|musical_ly|Snapchat|Twitter/i.test(navigator.userAgent || '');
function InAppHint() {
  const [show, setShow] = useState(() => isInAppBrowser() && !storage.get(IN_APP_KEY));
  const [copied, setCopied] = useState(false);
  if (!show) return null;
  const close = () => { storage.set(IN_APP_KEY, '1'); setShow(false); };
  const page = location.href.split('#')[0];
  const android = /Android/i.test(navigator.userAgent || '');
  // على أندرويد: رابط يفتح الصفحة في كروم مباشرة. على غيره: نسخ الرابط للصقه في المتصفح
  const chrome = 'intent://' + page.replace(/^https?:\/\//, '') + '#Intent;scheme=https;package=com.android.chrome;end';
  const copy = async () => {
    try { await navigator.clipboard.writeText(page); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch (e) {}
  };
  return html`<div className="inapp" role="note">
    <span>${t('inAppHint')}</span>
    ${android
      ? html`<a className="inapp-go" href=${chrome}>${t('inAppOpen')}</a>`
      : html`<button className="inapp-go" onClick=${copy}>${copied ? t('copied') : t('inAppCopy')}</button>`}
    <button className="inapp-x" onClick=${close} aria-label=${t('inAppClose')}>×</button>
  </div>`;
}

// =====================
// شريط التنقّل السفلي: أربع خانات ثابتة كما في تطبيقات الهاتف. الخانة المفتوحة بلون الكورس
// وخلفها كبسولة خفيفة، والضغط عليها وهي مفتوحة يعيد الصفحة إلى أولها. يختفي مع لوحة المفاتيح
// وفي صفحة الإدارة. نقطة صغيرة على الكورس والمجتمع عند وجود تعليقات جديدة أو رد عليك
// =====================
// =====================
// تزكية: كروت نصية بشكل منشورات المجتمع، تُفتح وتعمل في مكانها، وكارت واحد مفتوح في كل مرة
// =====================
const TZ_SORT_KEY = 'tzSort';
const TZ_INTRO_NEVER_KEY = 'tzIntroNever';
const TZ_INTRO_DAY_KEY = 'tzIntroDay';
const TZ_NEXT_SEC = 5;

function useTzVersion() {
  const [, setV] = useState(0);
  useEffect(() => {
    const bump = () => setV(v => v + 1);
    const a = tazkiya.subscribe(bump), b = progress.subscribe(bump);
    return () => { a(); b(); };
  }, []);
}
// صاحب الاختيار: اسمه كما يظهر في التعليقات (اللقب ورقمه)، أو اسم المشرف
const tzWhoName = (it) => authorName(it.n, it.a);
const tzWhoHash = (it) => (it.a ? '#/tz/a/' + it.a : '#/tz/n/' + it.n);
// الأرقام المتقاربة تأخذ ألوانًا متباعدة (زاوية ذهبية)
const tzHue = (it) => { const s = String(it.a || it.n || ''); let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return Math.round(h * 137.508) % 360; };
// الدائرة: أول حرف من اللقب الذي اختاره صاحبه، وإلا رقمه (فاللقب الافتراضي «أخ» واحد للجميع)
function TzAvatar({ it, big }) {
  const own = it.a ? staff.nameOf(it.a) : titles.get(it.n);
  const txt = own ? own.trim().charAt(0) : String(it.n || '؟');
  return html`<span className=${'tz-avatar' + (big ? ' big' : '') + (own ? '' : ' num')} style=${{ '--h': tzHue(it) }} aria-hidden="true">${txt}</span>`;
}
const fmtDur = (sec) => {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
};
const tzSorted = (list, sort) => [...list].sort((a, b) => (sort === 'new'
  ? (b.ts || 0) - (a.ts || 0)
  : (tazkiya.heartCount(b.id) - tazkiya.heartCount(a.id)) || (b.ts || 0) - (a.ts || 0)));

function tzToggleHeart(id, flash) {
  if (!account.loggedIn) return go('#/account');
  if (!navigator.onLine) return flash && flash(t('needOnline'));
  tazkiya.setHeart(id, !tazkiya.myHeart(id)).then(ok => { if (!ok && flash) flash(t('saveFailed')); });
}

function TzWho({ it }) {
  return html`<button className="tz-who" onClick=${(e) => { e.stopPropagation(); go(tzWhoHash(it)); }}>
    <${TzAvatar} it=${it} /><span>${t('tzBy', { name: tzWhoName(it) })}</span>
  </button>`;
}
const TzSrc = ({ s }) => html`<span className=${'tz-src tz-src-' + s}>${t(s === 'yt' ? 'tzYoutube' : 'tzSoundcloud')}</span>`;

// تحميل مكتبتي التشغيل عند الحاجة فقط
const loadScriptOnce = (() => {
  const cache = {};
  return (src) => {
    if (!cache[src]) cache[src] = new Promise(res => {
      const s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = () => res(true);
      s.onerror = () => { delete cache[src]; res(false); };
      document.head.appendChild(s);
    });
    return cache[src];
  };
})();
function loadYT() {
  if (window.YT && window.YT.Player) return Promise.resolve(true);
  return new Promise(res => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => { if (prev) prev(); res(true); };
    loadScriptOnce('https://www.youtube.com/iframe_api').then(ok => { if (!ok) res(false); });
    setTimeout(() => res(!!(window.YT && window.YT.Player)), 15000);
  });
}
const loadSC = () => (window.SC && window.SC.Widget ? Promise.resolve(true) : loadScriptOnce('https://w.soundcloud.com/player/api.js'));

// فيديو يوتيوب داخل الكارت المفتوح (ظاهرًا كما تشترط يوتيوب): يحفظ الموضع، ويوقف صوت الموقع وساوند كلاود إذا بدأ،
// ويتوقف إذا بدأ صوت الموقع. ويتوقف عند إغلاق الكارت أو مغادرة الصفحة
function TzEmbed({ it, player, onEnded }) {
  const boxRef = useRef(null);
  const live = useRef({ player, onEnded });
  live.current = { player, onEnded };
  const [failed, setFailed] = useState(null);   // null | 'load' | 'blocked'
  useEffect(() => {
    let alive = true, yt = null, poll = null, lastSave = 0;
    // إن بدأ صوت ساوند كلاود (من الشريط السفلي) يتوقف الفيديو
    const unsubSC = tzSC.subscribe(() => { if (tzSC.state.playing) try { if (yt && yt.pauseVideo) yt.pauseVideo(); } catch (err) {} });
    const info = progress.tzInfo(it.id);
    const resume = info && !info.w && info.p > 10 && (!info.d || info.p < info.d - 15) ? info.p - 3 : 0;
    const save = (pos, dur, force) => {
      const now = Date.now();
      if (!force && now - lastSave < 5000) return;
      lastSave = now;
      progress.tzSave(it.id, pos, dur);
    };
    const stopSite = () => { const pl = live.current.player; if (pl.isPlaying) pl.stop(); };
    const onSiteAudio = (e) => {
      if (!(e.target instanceof HTMLMediaElement)) return;
      try { if (yt && yt.pauseVideo) yt.pauseVideo(); } catch (err) {}
    };
    document.addEventListener('play', onSiteAudio, true);

    if (it.s === 'yt') {
      loadYT().then(ok => {
        if (!alive) return;
        if (!ok) return setFailed('load');
        const el = document.createElement('div');
        boxRef.current.appendChild(el);
        yt = new window.YT.Player(el, {
          host: 'https://www.youtube-nocookie.com',
          videoId: it.v, width: '100%', height: '100%',
          playerVars: { playsinline: 1, rel: 0, start: Math.floor(resume), autoplay: 1 },
          events: {
            onStateChange: (e) => {
              const S = window.YT.PlayerState;
              if (e.data === S.PLAYING) {
                stopSite();
                if (tzSC.state.it) tzSC.close();
                clearInterval(poll);
                poll = setInterval(() => { try { save(yt.getCurrentTime(), yt.getDuration()); } catch (err) {} }, 1000);
              } else {
                clearInterval(poll);
                try { save(yt.getCurrentTime(), yt.getDuration(), true); } catch (err) {}
                if (e.data === S.ENDED) live.current.onEnded();
              }
            },
            // 101 و150: صاحب المقطع منع تشغيله خارج يوتيوب
            onError: (e) => { if (alive) setFailed(e.data === 101 || e.data === 150 ? 'blocked' : 'load'); },
          },
        });
      });
    }
    return () => {
      alive = false;
      clearInterval(poll);
      document.removeEventListener('play', onSiteAudio, true);
      try { if (yt) { save(yt.getCurrentTime(), yt.getDuration(), true); yt.destroy(); } } catch (err) {}
      unsubSC();
      if (boxRef.current) boxRef.current.innerHTML = '';
    };
  }, [it.id]);

  const fail = failed && html`<div className="tz-embed-fail">
    <p>${t(failed === 'blocked' ? 'tzBlocked' : 'tzLoadFail')}</p>
    <a className="small-btn" href=${it.u} target="_blank" rel="noopener noreferrer">${t(it.s === 'yt' ? 'tzOpenYoutube' : 'tzOpenSoundcloud')}</a>
  </div>`;
  return html`<div className="tz-video" onClick=${e => e.stopPropagation()}><div ref=${boxRef} className="tz-embed-box"></div>${fail}</div>`;
}

// أزرار ساوند كلاود داخل الكارت المفتوح: تتحكم في المشغّل العام نفسه، فيبقى الصوت إذا أُغلق الكارت أو تُركت الصفحة
function TzSCControls({ it, onEnded }) {
  const st = useTzSC();
  const [drag, setDrag] = useState(null);
  const ended = useRef(onEnded);
  ended.current = onEnded;
  useEffect(() => {
    tzSC.play(it);
    tzSC.setCard(it.id, () => ended.current && ended.current());
    return () => tzSC.setCard(null);
  }, [it.id]);
  const mine = st.it && st.it.id === it.id;
  const sc = mine ? st : { playing: false, pos: 0, dur: 0, ready: false, tap: false, failed: null };
  if (sc.failed) {
    return html`<div className="tz-audio" onClick=${e => e.stopPropagation()}><div className="tz-embed-fail">
      <p>${t('tzLoadFail')}</p>
      <a className="small-btn" href=${it.u} target="_blank" rel="noopener noreferrer">${t('tzOpenSoundcloud')}</a>
    </div></div>`;
  }
  const pos = drag != null ? drag : sc.pos;
  const pct = sc.dur ? Math.min(100, pos / sc.dur * 100) : 0;
  return html`<div className="tz-audio" onClick=${e => e.stopPropagation()}>
    <div className="tz-ctl">
      <div className="tz-btns" dir="ltr">
      ${sc.ready && html`<button className="skip tz-skip" onClick=${() => tzSC.skip(-SKIP_SECONDS)} aria-label=${t('back15')}>−15</button>`}
      <button className="tz-pbtn" disabled=${!sc.ready} onClick=${() => { haptic(); tzSC.toggle(); }}
          aria-label=${t(sc.playing ? 'pause' : 'play')}>
        ${!sc.ready ? html`<span className="spinner small"></span>`
          : html`<${PlayIcon} on=${sc.playing} size=${18} />`}
      </button>
      ${sc.ready && html`<button className="skip tz-skip" onClick=${() => tzSC.skip(SKIP_SECONDS)} aria-label=${t('forward15')}>+15</button>`}
      </div>
      <div className="tz-bar" dir="ltr">
        <div className="tz-bar-track"><span style=${{ width: pct + '%' }}></span></div>
        <span className="tz-bar-thumb" style=${{ left: pct + '%' }}></span>
        <input type="range" min="0" max=${Math.max(1, Math.floor(sc.dur))} step="1" value=${Math.floor(pos)} disabled=${!sc.ready}
          aria-label=${t('seek')}
          onInput=${e => setDrag(parseFloat(e.target.value))}
          onChange=${e => { const v = parseFloat(e.target.value); setDrag(null); tzSC.seek(v); }} />
      </div>
      <span className="tz-time"><bdi dir="ltr">${fmtDur(pos)} / ${sc.dur ? fmtDur(sc.dur) : '--:--'}</bdi></span>
    </div>
    ${sc.tap && html`<p className="tz-tap">${t('tzTapStrip')}</p>`}
  </div>`;
}

// =====================
// مشغّل ساوند كلاود العام لتزكية: يبقى يعمل أثناء التنقل في الموقع.
// إطاره يعيش في شريط ثابت أسفل الشاشة لا يُزال أبدًا (نقل الإطار يعيد تحميله)،
// ويُغلق إذا بدأ صوت الموقع (لقاء أو راديو) أو فيديو يوتيوب
// =====================
const tzSC = (() => {
  const listeners = new Set();
  const EMPTY = { it: null, playing: false, pos: 0, dur: 0, ready: false, tap: false, failed: null, card: null };
  let st = EMPTY;
  let host = null, getPlayer = null, w = null, lastSave = 0, tapTimer = null, onEnded = null;
  const set = (patch) => { st = Object.assign({}, st, patch); listeners.forEach(fn => fn()); };
  const save = (pos, dur, force) => {
    if (!st.it) return;
    const now = Date.now();
    if (!force && now - lastSave < 5000) return;
    lastSave = now;
    progress.tzSave(st.it.id, pos, dur);
  };
  function unload() {
    clearTimeout(tapTimer);
    if (w) {
      try { w.pause(); ['ready', 'play', 'playProgress', 'pause', 'finish', 'error'].forEach(ev => w.unbind(ev)); } catch (e) {}
      if (st.ready) save(st.pos, st.dur, true);
    }
    w = null;
    if (host) host.innerHTML = '';
  }
  function load(it) {
    loadSC().then(ok => {
      if (!st.it || st.it.id !== it.id || !host) return;
      if (!ok || !window.SC || !window.SC.Widget) return set({ failed: 'load' });
      const info = progress.tzInfo(it.id);
      const resume = info && !info.w && info.p > 10 && (!info.d || info.p < info.d - 15) ? info.p - 3 : 0;
      const f = document.createElement('iframe');
      f.allow = 'autoplay';
      f.title = it.t;
      f.scrolling = 'no';
      f.src = 'https://w.soundcloud.com/player/?url=' + encodeURIComponent(it.u)
        + '&auto_play=true&visual=false&show_artwork=false&hide_related=true&show_comments=false&show_reposts=false&show_teaser=false&show_user=false&download=false&sharing=false&buying=false&color=%239cd3c4';
      host.appendChild(f);
      const widget = window.SC.Widget(f);
      w = widget;
      const E = window.SC.Widget.Events;
      const mine = () => w === widget;
      widget.bind(E.READY, () => {
        if (!mine()) return;
        widget.getDuration(d => mine() && set({ dur: d / 1000, ready: true }));
        if (resume > 0) widget.seekTo(resume * 1000);
        widget.play();
        // بعض المتصفحات (iPhone) لا تسمح بالتشغيل من أزرارنا قبل أول لمسة داخل شريط ساوند كلاود
        tapTimer = setTimeout(() => widget.isPaused(p => { if (mine() && p) set({ tap: true }); }), 2500);
      });
      widget.bind(E.PLAY, () => {
        if (!mine()) return;
        const pl = getPlayer && getPlayer();
        if (pl && pl.isPlaying) pl.stop();
        set({ playing: true, tap: false });
      });
      widget.bind(E.PAUSE, (e) => { if (!mine()) return; set({ playing: false }); save(e.currentPosition / 1000, st.dur, true); });
      widget.bind(E.PLAY_PROGRESS, (e) => {
        if (!mine()) return;
        const pos = e.currentPosition / 1000;
        const d = st.dur || (e.relativePosition > 0 ? pos / e.relativePosition : 0);
        set({ pos, dur: st.dur || d });
        save(pos, d);
      });
      widget.bind(E.FINISH, () => {
        if (!mine()) return;
        save(st.dur, st.dur, true);
        const next = onEnded;
        // بعد الانتهاء: إن كان الكارت مفتوحًا تبدأ القائمة العدّ للمادة التالية، وإلا يُغلق الشريط
        if (next) { set({ playing: false }); next(); } else close();
      });
      widget.bind(E.ERROR, () => mine() && set({ failed: 'load' }));
    });
  }
  function play(it) {
    // المادة نفسها تعمل أصلًا (أو موقوفة بيد المستخدم): لا يُعاد تحميلها ولا تشغيلها
    if (st.it && st.it.id === it.id) return;
    unload();
    set(Object.assign({}, EMPTY, { it, card: st.card }));
    if (host) load(it);
  }
  function close() { unload(); onEnded = null; set(Object.assign({}, EMPTY, { card: st.card })); }
  // صوت الموقع (لقاء أو راديو) يوقف ساوند كلاود ويغلق شريطه
  document.addEventListener('play', (e) => { if (e.target instanceof HTMLMediaElement && st.it) close(); }, true);
  return {
    get state() { return st; },
    play, close,
    toggle() { try { if (w) w.toggle(); } catch (e) {} },
    // رجوع أو تقديم ثوانٍ من الموضع الحالي
    skip(sec) {
      try {
        if (!w) return;
        w.getPosition(ms => {
          const to = Math.max(0, Math.min((st.dur || Infinity) - 1, ms / 1000 + sec));
          w.seekTo(to * 1000);
          set({ pos: to });
        });
      } catch (e) {}
    },
    seek(sec) { try { if (w) { w.seekTo(sec * 1000); set({ pos: sec }); } } catch (e) {} },
    // الكارت المفتوح لمادة ساوند كلاود: يُخفي صف الأزرار في الشريط السفلي، ويستقبل نهاية المادة
    setCard(id, ended) { onEnded = id ? ended : null; if (st.card !== id) set({ card: id }); },
    attach(el, playerGetter) { host = el; getPlayer = playerGetter; if (st.it && !w) load(st.it); },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
})();
function useTzSC() {
  const [, force] = useState(0);
  useEffect(() => tzSC.subscribe(() => force(x => x + 1)), []);
  return tzSC.state;
}

// الشريط السفلي لساوند كلاود: سطر صغير فيه اسم المادة (يفتح كارتها) وزر الإغلاق، وتحته شريط ساوند كلاود الرسمي
// وهو المشغّل نفسه (تشغيل وتقدّم ووقت)، فلا يتكرر زر التشغيل. وعند فتح كارت المادة في «تزكية» يبقى شريطهم وحده
function TzDock({ player }) {
  const st = useTzSC();
  const box = useRef(null);
  const pl = useRef(player);
  pl.current = player;
  useEffect(() => { tzSC.attach(box.current, () => pl.current); }, []);
  const on = !!st.it;
  const slim = on && st.card === st.it.id;
  return html`<div className=${'tz-dock' + (on ? ' show' : '') + (slim ? ' slim' : '')}>
    ${on && !slim && html`<div className="tz-dock-row">
      <button className="tz-dock-title" onClick=${() => go('#/tz/v/' + st.it.id)}>
        <${Icon} name="leaf" size=${13} /><span>${st.it.t}</span>
      </button>
      <button className="tz-dock-x" onClick=${() => tzSC.close()} aria-label=${t('miniClose')}>×</button>
    </div>`}
    <div ref=${box} className="tz-strip"></div>
  </div>`;
}

function TzCard({ it, open, onToggle, player, onEnded, flash, nextIn, onCancelNext, nextTitle }) {
  const ref = useRef(null);
  const info = progress.tzInfo(it.id);
  const watched = progress.tzWatched(it.id);
  const pct = info && info.d && !watched ? Math.min(100, info.p / info.d * 100) : 0;
  // الكارت الذي يُفتح يُنزل إليه بلطف حتى يظهر كاملًا
  useEffect(() => {
    if (open && ref.current) setTimeout(() => ref.current && ref.current.scrollIntoView({ block: 'nearest', behavior: REDUCED_MOTION ? 'auto' : 'smooth' }), 60);
  }, [open]);
  return html`<article ref=${ref} id=${'tz-' + it.id} className=${'tz-card' + (open ? ' open' : '')}>
    <div className="c-meta tz-meta"><${TzWho} it=${it} /><span>${relTime(it.ts)}</span></div>
    <button className="tz-head-btn" onClick=${onToggle} aria-expanded=${open}>
      <span className=${'tz-pico' + (open ? ' on' : '')} aria-hidden="true">${open
        ? html`<span key="x" className="ico-swap tz-x">×</span>`
        : html`<span key="p" className="ico-swap"><${Icon} name="play" size=${14} /></span>`}</span>
      <span className="tz-title">${it.t}</span>
    </button>
    ${open && html`<div className="tz-body">${it.s === 'yt'
      ? html`<${TzEmbed} it=${it} player=${player} onEnded=${onEnded} />`
      : html`<${TzSCControls} it=${it} onEnded=${onEnded} />`}</div>`}
    ${nextIn != null && html`<div className="tz-next">
      <span>${t('tzNextIn', { n: nextIn })}</span><b>${nextTitle}</b>
      <button className="link-btn muted" onClick=${onCancelNext}>${t('cancel')}</button>
    </div>`}
    <div className="tz-foot">
      <span className="tz-foot-info">
        <${TzSrc} s=${it.s} />
        ${info && info.d ? html`<bdi dir="ltr" className="tz-dur">${fmtDur(info.d)}</bdi>` : null}
        ${watched && html`<span className="tz-watched"><${Icon} name="check" size=${12} />${t('tzWatched')}</span>`}
      </span>
      <${HeartButton} small count=${tazkiya.heartCount(it.id)} mine=${tazkiya.myHeart(it.id)} onToggle=${() => tzToggleHeart(it.id, flash)} />
    </div>
    ${pct > 0 && !open && html`<span className="tz-prog" aria-hidden="true"><span style=${{ width: pct + '%' }}></span></span>`}
  </article>`;
}

// قائمة الكروت: كارت واحد مفتوح، وعند انتهاء المادة يُفتح التالي بعد عدّ تنازلي يمكن إلغاؤه
function TzList({ list, player, flash, initialOpen }) {
  const [openId, setOpenId] = useState(initialOpen || null);
  const [count, setCount] = useState(null);   // { from, n }
  const next = count && list[list.findIndex(x => x.id === count.from) + 1];
  useEffect(() => {
    if (!count) return;
    if (!next) { setCount(null); return; }
    if (count.n <= 0) { setCount(null); setOpenId(next.id); return; }
    const tm = setTimeout(() => setCount(c => (c ? { from: c.from, n: c.n - 1 } : null)), 1000);
    return () => clearTimeout(tm);
  }, [count]);
  return html`<div className="tz-list">${list.map(it => html`<${TzCard} key=${it.id} it=${it} player=${player} flash=${flash}
    open=${openId === it.id}
    onToggle=${() => { setCount(null); setOpenId(id => (id === it.id ? null : it.id)); }}
    onEnded=${() => setCount({ from: it.id, n: TZ_NEXT_SEC })}
    nextIn=${count && count.from === it.id && next ? count.n : null} nextTitle=${next ? next.t : ''}
    onCancelNext=${() => setCount(null)} />`)}</div>`;
}

// نافذة الاقتراح: الصق الرابط، فيُجلب العنوان تلقائيًا
function TzSuggest({ onClose, owner }) {
  const [link, setLink] = useState('');
  const [title, setTitle] = useState('');
  const [th, setTh] = useState(null);
  const [fetching, setFetching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [sent, setSent] = useState(false);
  const parsed = useMemo(() => tazkiya.parse(link), [link]);
  const items = tazkiya.items || [];
  const dup = parsed && items.some(x => x.u === parsed.u || (parsed.v && x.v === parsed.v));
  useEffect(() => {
    if (!parsed) return;
    let alive = true;
    setFetching(true); setTh(null);
    tazkiya.meta(parsed).then(m => {
      if (!alive) return;
      setFetching(false);
      if (m) { setTitle(x => x.trim() ? x : m.t); if (m.th) setTh(m.th); }
    });
    return () => { alive = false; };
  }, [parsed && parsed.u]);
  // «لصق»: يضع المنسوخ بضغطة واحدة. إن رفض المتصفح يبقى الضغط المطوّل داخل الخانة متاحًا
  const canPaste = !!(navigator.clipboard && navigator.clipboard.readText);
  const pasteLink = async () => {
    try {
      const txt = ((await navigator.clipboard.readText()) || '').trim();
      if (txt) { setLink(txt); setMsg(null); haptic(6); } else setMsg(t('pasteEmpty'));
    } catch (err) { setMsg(t('pasteDenied')); }
  };
  const submit = async (e) => {
    e.preventDefault();
    if (!parsed || dup || !title.trim()) return;
    if (!navigator.onLine) return setMsg(t('needOnline'));
    setBusy(true); setMsg(null);
    const it = Object.assign({}, parsed, { t: title, th });
    const r = owner ? ((await tazkiya.add(it)) ? { ok: true } : { error: 'saveFailed' }) : await tazkiya.suggest(it);
    setBusy(false);
    if (r.error) return setMsg(t(r.error));
    haptic(10);
    setSent(true);
    setTimeout(onClose, 2200);
  };
  return html`<div className="modal-back" data-swipe="1" onClick=${onClose}>
    <form className="modal tz-sug" role="dialog" aria-modal="true" aria-labelledby="tz-sug-title" onClick=${e => e.stopPropagation()} onSubmit=${submit}>
      ${sent ? html`<div className="tz-sent">
          <span className="tz-sent-ico"><${Icon} name="check" size=${26} /></span>
          <p>${t(owner ? 'tzAdded' : 'tzSent')}</p>
        </div>`
      : html`<${React.Fragment}>
        <p className="intro-title" id="tz-sug-title">${t(owner ? 'tzAddTitle' : 'tzSuggestTitle')}</p>
        <div className="tz-link-row">
          <input className="name-input" dir="ltr" inputMode="url" autoFocus placeholder=${t('tzLinkPh')} value=${link}
            onInput=${e => { setLink(e.target.value); setMsg(null); }} aria-label=${t('tzLinkPh')} />
          ${canPaste && html`<button type="button" className="tz-paste" onClick=${pasteLink}>${t('paste')}</button>`}
        </div>
        <p className="tz-prefer">${t('tzPreferSc')}</p>
        ${link.trim() && !parsed && html`<p className="form-error">${t('tzBadLink')}</p>`}
        ${dup && html`<p className="form-error">${t('tzDuplicate')}</p>`}
        ${parsed && parsed.s === 'yt' && !dup && !owner && html`<p className="tz-yt-note">${t('tzYtNote')}</p>`}
        ${parsed && !dup && html`<div className="tz-preview">
          <${TzSrc} s=${parsed.s} />
          <input className="name-input" placeholder=${fetching ? t('pleaseWait') : t('tzTitlePh')} maxLength=${TZ_TITLE_MAX} value=${title}
            onInput=${e => setTitle(e.target.value)} aria-label=${t('tzTitlePh')} />
        </div>`}
        ${msg && html`<p className="form-error">${msg}</p>`}
        <div className="modal-actions">
          <button className="small-btn" type="submit" disabled=${busy || !parsed || dup || !title.trim()}>${busy ? t('pleaseWait') : t(owner ? 'tzAddBtn' : 'tzSendBtn')}</button>
          <button className="link-btn muted" type="button" onClick=${onClose}>${t('cancel')}</button>
        </div>
        ${!owner && html`<p className="hint">${t('tzReviewHint')}</p>`}
      <//>`}
    </form>
  </div>`;
}

function TzIntro({ onClose }) {
  return html`<div className="modal-back" role="presentation">
    <div className="modal intro" role="dialog" aria-modal="true" aria-labelledby="tz-intro-title">
      <p className="intro-title" id="tz-intro-title">${t('tzIntroTitle')}</p>
      <p className="tz-intro-p">${t('tzIntro1')}</p>
      <p className="tz-intro-p">${t('tzIntro2')}</p>
      <p className="intro-title small">${t('tzHowTitle')}</p>
      <p className="tz-intro-p">${t('tzHow')}</p>
      <div className="modal-actions">
        <button className="small-btn" onClick=${() => onClose(false)}>${t('introOk')}</button>
        <button className="link-btn muted" onClick=${() => onClose(true)}>${t('introNever')}</button>
      </div>
    </div>
  </div>`;
}

function useFlash() {
  const [notice, setNotice] = useState(null);
  const flash = (m) => { setNotice(m); setTimeout(() => setNotice(null), 3000); };
  return [notice, flash];
}

function TzPage({ player, open }) {
  useTzVersion();
  const [sort, setSortState] = useState(() => (storage.get(TZ_SORT_KEY) === 'new' ? 'new' : 'top'));
  const setSort = (s) => { storage.set(TZ_SORT_KEY, s); setSortState(s); };
  const [introOff, setIntroOff] = useState(() => !!open || storage.get(TZ_INTRO_NEVER_KEY) === '1' || storage.get(TZ_INTRO_DAY_KEY) === dayKey());
  const closeIntro = (never) => { storage.set(never ? TZ_INTRO_NEVER_KEY : TZ_INTRO_DAY_KEY, never ? '1' : dayKey()); setIntroOff(true); };
  const [suggesting, setSuggesting] = useState(false);
  const [notice, flash] = useFlash();
  const items = tazkiya.items;
  // ترتيب القائمة يثبت أثناء الاستماع؛ يُحسب عند فتح الصفحة وعند تغيير الترتيب أو وصول مواد جديدة، لا مع كل إعجاب
  const ids = (items || []).map(x => x.id).join(',');
  const order = useMemo(() => (items ? tzSorted(items, sort).map(x => x.id) : null), [ids, sort, !!items]);
  const byId = Object.fromEntries((items || []).map(x => [x.id, x]));
  const list = order ? order.map(id => byId[id]).filter(Boolean) : null;
  const watched = (items || []).filter(x => progress.tzWatched(x.id)).length;
  const openSuggest = () => { if (!account.loggedIn) return go('#/account'); setSuggesting(true); };
  return html`<div className="page tz">
    <header className="tz-head">
      <div className="tz-head-row">
        <h1 className="tz-h1"><span className="title-icon tz-ico"><${Icon} name="leaf" size=${15} /></span>${t('tzTitle')}</h1>
        <${InfoTip} label=${t('tzIntroTitle')} text=${t('tzIntro1') + ' ' + t('tzHow')} />
        <button className="tz-add" onClick=${openSuggest}><${Icon} name="plus" size=${14} />${t('tzSuggest')}</button>
      </div>
      ${items && items.length > 0 && html`<p className="tz-sub">${watched > 0 ? t('tzWatchedOf', { n: watched, total: items.length }) : t('tzCount', { n: items.length })}</p>`}
    </header>
    ${items && items.length > 1 && html`<div className="c-sort tz-sort" role="tablist">
      <button role="tab" aria-selected=${sort === 'top'} className=${sort === 'top' ? 'on' : ''} onClick=${() => setSort('top')}>${t('tzSortTop')}</button>
      <button role="tab" aria-selected=${sort === 'new'} className=${sort === 'new' ? 'on' : ''} onClick=${() => setSort('new')}>${t('tzSortNew')}</button>
    </div>`}
    ${notice && html`<p className="form-error">${notice}</p>`}
    ${!list ? html`<${Skeleton} rows=${3} />`
      : list.length === 0 ? html`<div className="tz-empty">
          <span className="tz-empty-ico"><${Icon} name="leaf" size=${30} /></span>
          <p>${t('tzEmpty')}</p>
          <button className="small-btn" onClick=${openSuggest}>${t('tzSuggest')}</button>
        </div>`
      : html`<${TzList} key=${sort} list=${list} player=${player} flash=${flash} initialOpen=${open} />`}
    ${!introOff && html`<${TzIntro} onClose=${closeIntro} />`}
    ${suggesting && html`<${TzSuggest} onClose=${() => setSuggesting(false)} />`}
  </div>`;
}

// صفحة صاحب الاختيارات: الكروت نفسها، وتعمل في مكانها
function TzPersonPage({ who, keyId, player }) {
  useTzVersion();
  const [notice, flash] = useFlash();
  const items = tazkiya.items;
  const mine = (items || []).filter(x => (who === 'a' ? x.a === keyId : !x.a && String(x.n) === keyId))
    .sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const first = mine[0] || (who === 'a' ? { a: keyId } : { n: parseInt(keyId, 10) });
  const watched = mine.filter(x => progress.tzWatched(x.id)).length;
  return html`<div className="page tz">
    <div className="topbar"><${BackButton} to="#/tz" /></div>
    <header className="tz-person">
      <${TzAvatar} it=${first} big />
      <h1>${t('tzBy', { name: tzWhoName(first) })}</h1>
      ${items && html`<p className="tz-sub">${t('tzCount', { n: mine.length })}${watched > 0 ? ' · ' + t('tzWatchedN', { n: watched }) : ''}</p>`}
    </header>
    ${notice && html`<p className="form-error">${notice}</p>`}
    ${!items ? html`<${Skeleton} rows=${2} />` : html`<${TzList} list=${mine} player=${player} flash=${flash} />`}
  </div>`;
}

// =====================
// تزكية في صفحة المشرف: مراجعة الاقتراحات، والإضافة، وحذف المنشور
// =====================
function useTzQueue(enabled) {
  const [q, setQ] = useState([]);
  useEffect(() => (enabled ? tazkiya.watchQueue(setQ) : undefined), [enabled]);
  return q;
}
function TzQueueItem({ q }) {
  const [link, setLink] = useState(q.u);
  const [title, setTitle] = useState(q.t);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const p = tazkiya.parse(link);
  const approve = async () => {
    if (!p || !title.trim()) return;
    setBusy(true); setErr(null);
    const ok = await tazkiya.approve(q, Object.assign({}, p, { t: title, th: null }));
    setBusy(false);
    if (!ok) setErr(t('saveFailed'));
  };
  return html`<li className="tz-q">
    <div className="tz-q-top">
      <${TzSrc} s=${(p || q).s} />
      <small>${t('tzBy', { name: authorName(q.n) })} · ${new Date(q.ts || 0).toLocaleDateString('ar-EG')}</small>
    </div>
    <input className="name-input" value=${title} maxLength=${TZ_TITLE_MAX} onInput=${e => setTitle(e.target.value)} aria-label=${t('tzTitlePh')} />
    <input className="name-input" dir="ltr" value=${link} onInput=${e => setLink(e.target.value)} aria-label=${t('tzLinkPh')} />
    ${!p && html`<p className="form-error">${t('tzBadLink')}</p>`}
    ${err && html`<p className="form-error">${err}</p>`}
    <div className="c-actions tz-q-actions">
      <button className="small-btn" disabled=${busy || !p || !title.trim()} onClick=${approve}>${t('tzApprove')}</button>
      ${p && p.s === 'yt' && html`<a className="small-btn" href=${'https://soundcloud.com/search?q=' + encodeURIComponent(title)} target="_blank" rel="noopener noreferrer">${t('tzSearchSc')}</a>`}
      <a className="link-btn" href=${p ? p.u : q.u} target="_blank" rel="noopener noreferrer">${t('tzOpenLink')}</a>
      <button className="link-btn muted" disabled=${busy} onClick=${() => window.confirm(t('tzRejectConfirm')) && tazkiya.reject(q.id)}>${t('tzReject')}</button>
    </div>
  </li>`;
}
function TzAdmin() {
  useTzVersion();
  const queue = useTzQueue(true);
  const [adding, setAdding] = useState(false);
  const items = tzSorted(tazkiya.items || [], 'new');
  return html`<div className="tz-admin">
    <button className="small-btn" onClick=${() => setAdding(true)}><${Icon} name="plus" size=${14} /> ${t('tzAddTitle')}</button>
    <h3 className="tz-admin-h">${t('tzQueueTitle')} (${queue.length})</h3>
    ${queue.length === 0 ? html`<p className="hint">${t('tzQueueEmpty')}</p>`
      : html`<ul className="tz-q-list">${queue.map(q => html`<${TzQueueItem} key=${q.id} q=${q} />`)}</ul>`}
    <h3 className="tz-admin-h">${t('tzPublishedTitle')} (${items.length})</h3>
    <ul className="staff-list">${items.map(x => html`<li key=${x.id}>
      <span><b>${x.t}</b> · ${tzWhoName(x)} · ♡ ${tazkiya.heartCount(x.id)}</span>
      <button className="link-btn muted" onClick=${() => window.confirm(t('tzDeleteConfirm')) && tazkiya.remove(x.id)}>${t('delete')}</button>
    </li>`)}</ul>
    ${adding && html`<${TzSuggest} owner onClose=${() => setAdding(false)} />`}
  </div>`;
}

// مع إيقاف الراديو تُخفى «الرئيسية»، فيبقى في الشريط أربعة أزرار
const NAV_TABS = [
  { key: 'home', hash: '#/', icon: 'home', label: 'navHome' },
  { key: 'course', hash: '#/course', icon: 'book', label: 'navCourse' },
  { key: 'general', hash: '#/general', icon: 'chat', label: 'navCommunity' },
  { key: 'tz', hash: '#/tz', icon: 'leaf', label: 'navTz' },
  { key: 'account', hash: '#/account', icon: 'user', label: 'navAccount' },
].filter(tab => RADIO_ENABLED || tab.key !== 'home');
const NAV_HIDDEN = ['staff', 'search'];
const tabOf = (route) => (route.page === 'radio' ? 'home'
  : ['course', 'lecture', 'report', 'search'].includes(route.page) ? 'course'
  : route.page === 'general' ? 'general'
  : ['tz', 'tzp'].includes(route.page) ? 'tz'
  : ['account', 'path'].includes(route.page) ? 'account'
  : route.page === 'home' ? 'home' : null);

// لوحة المفاتيح مفتوحة إذا قصُرت الشاشة المرئية كثيرًا وفيها خانة كتابة مختارة. يُقاس الارتفاع نفسه،
// لأن إغلاق اللوحة بزر الرجوع في أندرويد يُبقي الخانة مختارة
function useKeyboardOpen() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const vv = window.visualViewport;
    let full = Math.max(window.innerHeight, vv ? vv.height : 0);
    const isField = (el) => el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'range', 'button'].includes(el.type)));
    const check = () => {
      const h = vv ? vv.height : window.innerHeight;
      if (!isField(document.activeElement)) full = Math.max(full, h, window.innerHeight);
      setOpen(isField(document.activeElement) && h < full - 150);
    };
    const later = () => setTimeout(check, 60);
    if (vv) vv.addEventListener('resize', check);
    window.addEventListener('resize', check);
    document.addEventListener('focusin', later);
    document.addEventListener('focusout', later);
    return () => {
      if (vv) vv.removeEventListener('resize', check);
      window.removeEventListener('resize', check);
      document.removeEventListener('focusin', later);
      document.removeEventListener('focusout', later);
    };
  }, []);
  return open;
}

function BottomNav({ route }) {
  const feed = useRecentFeed(100);
  const general = useComments(GENERAL_ID);
  const kb = useKeyboardOpen();
  if (NAV_HIDDEN.includes(route.page) || kb) return null;
  const current = tabOf(route);
  const dot = {
    course: feed.some(c => isReplyToMe(c, c.l)) ? 'me' : feed.some(c => isNewComment(c, c.l)) ? 'new' : null,
    general: general.some(c => isReplyToMe(c, GENERAL_ID)) ? 'me' : general.some(c => isNewComment(c, GENERAL_ID)) ? 'new' : null,
  };
  const press = (tab) => {
    if (normHash(location.hash) === tab.hash) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    go(tab.hash);
  };
  const at = NAV_TABS.findIndex(tab => tab.key === current);
  return html`<nav className="bottom-nav" aria-label=${t('navLabel')}>
    <span className=${'nav-ind' + (at < 0 ? ' off' : '')} style=${{ '--i': Math.max(0, at), '--n': NAV_TABS.length }} aria-hidden="true"></span>
    ${NAV_TABS.map(tab => {
      const on = current === tab.key;
      return html`<button key=${tab.key} className=${'nav-item' + (on ? ' on' : '')} onClick=${() => press(tab)}
          aria-current=${on ? 'page' : undefined}>
        <span className="nav-pill">
          <${Icon} name=${tab.icon} size=${22} />
          ${dot[tab.key] && html`<span className=${'nav-dot' + (dot[tab.key] === 'me' ? ' me' : '')}
            aria-label=${t(dot[tab.key] === 'me' ? 'repliedToYou' : 'newComments')}></span>`}
        </span>
        <span className="nav-label">${t(tab.label)}</span>
      </button>`;
    })}
  </nav>`;
}

// المشغّل الصغير: يبقى ظاهرًا عند الإيقاف المؤقت، فيتحول زره إلى تشغيل يكمل من الموضع نفسه.
// وعند الإيقاف فقط يظهر × لإخفائه حتى التشغيل التالي
function MiniPlayer({ player, route }) {
  const closed = useMiniClosed();
  const setClosed = (v) => miniBar.set(v);
  useEffect(() => { if (player.isPlaying) setClosed(false); }, [player.isPlaying]);
  const tz = useTzSC();
  // لا يظهر شريطان معًا: إن كان صوت تزكية مفتوحًا يبقى شريطه وحده
  if (closed || !player.mode || tz.it) return null;
  const isLecture = player.mode === 'lecture';
  const fastCourse = isLecture && player.variant === 'fast';
  if (isLecture && route.page === 'lecture' && route.id === player.lectureId && route.variant === player.variant) return null;
  if (!isLecture && route.page === 'radio' && route.mode === player.mode) return null;
  // في الرئيسية لا يتكرر ما يظهر في كارتيها: الراديو دائمًا، ولقاء الكورس الذي يعرضه كارت «تابع»
  // (اللقاء الذي عليه الدور في الكورس يظهر في الكارت، فلا يتكرر في الشريط؛ أي لقاء غيره يبقى في الشريط، شغالًا أو موقوفًا)
  if (route.page === 'home' && (!isLecture || (player.variant === 'normal' && player.lectureId === progress.continueId()))) return null;
  const id = isLecture ? player.lectureId : (player.live && player.live.track.id);
  if (!id || !LECTURE_BY_ID[id]) return null;
  const paused = !player.isPlaying;
  // الراديو الموقوف دون موضع محفوظ لا معنى لإبقائه
  if (paused && !isLecture && !player.shifted) return null;
  const target = isLecture ? lectureHash(id, player.variant) : '#/radio/' + player.mode;
  const busy = !paused && (player.status === 'loading' || player.status === 'next');
  const toggle = () => {
    if (!paused) return player.stop();
    if (isLecture) player.playLecture(id, player.variant);
    else player.toggleRadio(player.mode);
  };
  // علامة الإغلاق ظاهرة دائمًا: توقف الصوت إن كان يعمل وتخفي الشريط حتى يبدأ تشغيل جديد
  const close = () => { haptic(); if (!paused) player.stop(); setClosed(true); };
  // خط التقدّم أعلى الشريط: موضع الاستماع في اللقاء أو في مادة الراديو الحالية
  const dur = isLecture ? (LECTURE_BY_ID[id][player.variant === 'fast' ? 'fast' : 'normal'] || 0)
    : (player.live && player.live.track.duration) || 0;
  const pct = dur ? Math.max(0, Math.min(100, (player.currentTime || 0) / dur * 100)) : 0;
  // اللقاء: عنوانه، وتحته الموضع الحالي والدقائق الباقية (من الكلام وحده إن كان «حذف السكتات» يعمل)
  const pos = player.currentTime || 0;
  const normalLec = isLecture && player.variant === 'normal';
  const left = isLecture ? Math.max(1, Math.round(timeLeft(player, id, pos, dur) / 60)) : 0;
  return html`<div className=${'mini' + (isLecture ? '' : ' mini-radio') + (player.mode === 'fast' ? ' mode-fast' : '') + (fastCourse ? ' variant-fast' : '') + (paused ? ' mini-paused' : '')}>
    <span className="mini-prog" aria-hidden="true"><i style=${{ width: pct + '%' }}></i></span>
    <button className="mini-x" onClick=${close} aria-label=${t('miniStop')}>×</button>
    <button className="mini-info" onClick=${(e) => openFromMini(target, e.currentTarget.closest('.mini'))}>
      ${isLecture
        ? html`<b>${LECTURE_BY_ID[id].title}</b><span><bdi dir="ltr">${fmtTime(pos)}</bdi> · ${t('minutesLeft', { n: left })}</span>`
        : html`<b>${t(MODE_LABEL[player.mode])}</b><span>${LECTURE_BY_ID[id].title}</span>`}
    </button>
    ${isLecture && html`<button className="m-ico" onClick=${() => { haptic(); player.skip(-SKIP_SECONDS); }} aria-label=${t('back15')}>
      <${Icon} name="back15" size=${30} />
    </button>`}
    ${normalLec && html`<${MiniSil} player=${player} id=${id} />`}
    <button className="mini-btn" onClick=${() => { haptic(); toggle(); }} aria-label=${t(paused ? 'play' : 'pause')}>
      ${busy ? html`<span className="spinner small"></span>` : html`<${PlayIcon} on=${!paused} size=${18} />`}
    </button>
  </div>`;
}

// زر «حذف السكتات» في الشريط: القواعد نفسها في صفحة اللقاء (لا يظهر للأساسيات قبل إكمالها، ولا للقاء بلا ملف سكتات)
function MiniSil({ player, id }) {
  const sil = useSil(player, id);
  const [ask, setAsk] = useState(false);
  if (!sil.ready) return null;
  const turnOn = () => { setAsk(false); player.setSkipSil(true); };
  return html`<${React.Fragment}>
    <button className=${'m-ico m-sil' + (sil.on ? ' on' : '')} role="switch" aria-checked=${sil.on} aria-label=${t('skipSilences')}
      onClick=${() => { haptic(); sil.on ? player.setSkipSil(false) : setAsk(true); }}>
      <${Icon} name="bolt" size=${17} />
    </button>
    ${ask && html`<${SilAskModal} onStay=${() => setAsk(false)} onGo=${turnOn} />`}
  <//>`;
}

// =====================
// شبكة أمان: إذا تعطلت صفحة يظهر تنبيه بدل شاشة متوقفة، ويُسجَّل الخطأ ليُرفق بالبلاغ
// =====================
class PageBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) {
    const where = ((info && info.componentStack) || '').trim().split('\n')[0] || '';
    try { errLog.add('page: ' + (error && error.message) + ' ' + where.trim()); } catch (e) {}
  }
  render() {
    if (!this.state.error) return this.props.children;
    const msg = String((this.state.error && this.state.error.message) || '');
    return html`<div className="page account">
      <div className="panel center">
        <h1 className="acc-title">${t('pageErrorTitle')}</h1>
        <p className="acc-line">${t('pageErrorHint')}</p>
        <p className="hint" dir="ltr">${msg.slice(0, 160)}</p>
        <button className="cta" onClick=${() => { this.setState({ error: null }); }}>${t('retry')}</button>
        <div className="nav">
          <button className="link-btn" onClick=${() => { this.setState({ error: null }); go('#/'); }}>${t('backHome')}</button>
          <button className="link-btn" onClick=${() => { this.setState({ error: null }); go('#/feedback'); }}>${t('reportProblem')}</button>
        </div>
      </div>
    </div>`;
  }
}

function useTitlesVersion() {
  const [, setV] = useState(0);
  useEffect(() => titles.subscribe(() => setV(v => v + 1)), []);
}

// =====================
// التطبيق الرئيسي
// =====================
function App() {
  const route = useRoute();
  useTitlesVersion();
  useBadgesVersion();
  // مستوى الصوت يُضبط من أزرار الجهاز
  const player = usePlayer(1);
  mentionPlayer = player;
  useSemQueueWatch(player, route);
  // عند فتح الموقع: يظهر المشغّل أسفل الشاشة واقفًا على آخر لقاء كان يسمعه، من موضعه، ولا يعمل وحده.
  // لا يُستعاد الراديو، ولا لقاء مكتمل إلا إن توقف قبل آخره
  useEffect(() => {
    const id = progress.lastId();
    if (id && progress.position(id) > 0 && (!progress.isDone(id) || progress.midListen(id))) player.cueLecture(id);
  }, []);
  feedbackContext = {
    page: route.page, mode: player.mode || null, st: player.status || null, playing: !!player.isPlaying,
    // اللقاء المشغّل أو المفتوح، ونسخته (normal أو fast)
    lec: player.mode === 'lecture' ? player.lectureId : (player.live && player.live.track ? player.live.track.id : (route.id || null)),
    ver: player.mode === 'lecture' ? player.variant : (player.mode || route.variant || null),
  };

  // آخر صفحة قبل صفحة الاسم، للعودة إليها بعد الحفظ
  const returnRef = useRef('#/');
  if (route.page !== 'account') returnRef.current = location.hash || '#/';

  const pageAt = route.page === 'radio' ? route.mode
    : ['course', 'lecture', 'report', 'search'].includes(route.page) ? 'course' : 'home';
  const at = player.isPlaying ? (player.mode === 'lecture' ? 'course' : player.mode) : pageAt;
  const users = usePresence(at);


  // عنوان التبويب محايد مراعاةً للخصوصية
  useEffect(() => {
    document.title = route.page === 'radio' ? t(MODE_LABEL[route.mode])
      : route.page === 'course' || route.page === 'search' ? t('coursePageTitle')
      : route.page === 'account' ? t('accountTitle')
      : route.page === 'report' ? t('report')
      : route.page === 'general' ? t('community')
      : route.page === 'staff' ? t('staffTitle')
      : route.page === 'feedback' ? t('feedbackTitle')
      : route.page === 'path' ? t('pathTitle')
      : ['tz', 'tzp'].includes(route.page) ? t('tzTitle')
      : route.page === 'lecture' ? shortTitle(route.id)
      : IS_STANDALONE ? t('appShortName') : t('appName');
  }, [route]);

  // قوائم الصفحة الجديدة تظهر بالتتابع (قبل أول رسم، فلا ترمش)
  React.useLayoutEffect(() => {
    if (NAV.enter === 'back') return undefined;
    return staggerIn(document.querySelector('#root .page'));
  }, [route]);

  let page;
  if (route.page === 'radio') {
    page = html`<${RadioPage} mode=${route.mode} player=${player} users=${users} />`;
  } else if (route.page === 'course') {
    page = html`<${CoursePage} player=${player} users=${users} />`;
  } else if (route.page === 'account') {
    page = html`<${AccountPage} returnTo=${returnRef.current} />`;
  } else if (route.page === 'report') {
    page = html`<${ReportPage} />`;
  } else if (route.page === 'general') {
    page = html`<${CommunityPage} focus=${route.focus} />`;
  } else if (route.page === 'staff') {
    page = html`<${StaffPage} users=${users} />`;
  } else if (route.page === 'feedback') {
    page = html`<${FeedbackPage} />`;
  } else if (route.page === 'path') {
    page = html`<${PathPage} />`;
  } else if (route.page === 'search') {
    page = html`<${SearchPage} player=${player} />`;
  } else if (route.page === 'tz') {
    page = html`<${TzPage} player=${player} open=${route.open} />`;
  } else if (route.page === 'tzp') {
    page = html`<${TzPersonPage} who=${route.who} keyId=${route.key} player=${player} />`;
  } else if (route.page === 'lecture') {
    // عنوان النسخة السريعة للقاء لم يكتمل بعد يفتح النسخة العادية
    const v = route.variant === 'fast' && !progress.isDone(route.id) ? 'normal' : route.variant;
    page = html`<${LecturePage} key=${v + ':' + route.id} id=${route.id} variant=${v} player=${player} />`;
  } else {
    page = html`<${HomePage} player=${player} users=${users} />`;
  }

  // قائمة الضغط المطوّل ممنوعة في الصفحة (لا نسخ ولا حفظ)، إلا في خانات الكتابة: فيها «لصق» و«تحديد الكل»
  const noMenu = (e) => { if (!(e.target.closest && e.target.closest('input, textarea, [contenteditable="true"]'))) e.preventDefault(); };
  return html`<div className="app" onContextMenu=${noMenu}>
    <${Stars} />
    <audio ref=${player.audioRef} preload="none" controlsList="nodownload" />
    <${InAppHint} />
    <${PageBoundary} key=${route.page === 'search' ? 'search:' + (route.shared || '') : location.hash}>${page}<//>
    <${MiniPlayer} player=${player} route=${route} />
    <${TzDock} player=${player} />
    <${BottomNav} route=${route} />
    <${CongratsModal} />
    <${CodeReminder} route=${route} />
  </div>`;
}

ReactDOM.createRoot(document.getElementById('root')).render(html`<${PageBoundary}><${App} /><//>`);

// تسجيل ملف التطبيق (يحفظ واجهة الموقع لتفتح أسرع)
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => {}); });
}

<script setup>
import { ref, onMounted, onUnmounted, computed, nextTick } from "vue";
import {
  fetchRounds, fetchCluesPage, markRead, clearAllReads, clearReadsSince,
  markFavorite, unmarkFavorite,
} from "./api.js";

const rounds = ref([]);
const clues = ref([]);
const loading = ref(false);
const error = ref("");

// ── 最后更新时间：采集器多久没送数据了 ──────────────────────
// last_update 来自 /api/clues 的 MAX(ingested_at)（毫秒），取全库最新，不受筛选影响。
// 每分钟走一次时钟，让"X 分钟前"自己走动；不用重新拉接口。
const lastUpdate = ref(0);
const nowTick = ref(Date.now());
let clockTimer = null;
const lastUpdateText = computed(() => {
  const t = lastUpdate.value;
  if (!t) return "更新时间未知";
  const min = Math.floor(Math.max(0, nowTick.value - t) / 60000);
  if (min < 1) return "刚刚更新";
  if (min < 60) return `${min} 分钟前更新`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前更新`;
  return `${Math.floor(hr / 24)} 天前更新`;
});
const lastUpdateTip = computed(() => {
  const t = lastUpdate.value;
  if (!t) return "服务端尚无入库时间";
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  const exact = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return `最后入库：${exact}\n采集脚本约每 2.5–4 小时一轮，23:00–07:00 静默；实际时间取决于浏览器是否开着。`;
});

// ── 已读进度（跨设备：状态存服务端 D1，按 clue_id 共享）──────────
// 阅读偏好存 localStorage；已读本身不存本地（状态存服务端 D1）。
const PREFS_KEY = "xr3_read_prefs";
const PREF_VER = 4; // v4：恢复「隐藏已读」，勾选时服务端按未读分页，自动已读不隐藏
function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch { return {}; }
}
const savedPrefs = loadPrefs();
// v3 曾移除「隐藏已读」；v4 恢复，默认不勾选（已读仅标记不隐藏），由用户显式勾选。
const hideRead = ref(savedPrefs.prefVer === PREF_VER ? savedPrefs.hideRead === true : false);
const autoMark = ref(savedPrefs.autoMark !== false);   // 默认滚动自动已读
const readTotal = ref(0);                              // 服务端已读总数
const favTotal = ref(0);                               // 服务端收藏总数
const favOnly = ref(false);                            // 只看收藏（收藏模式下已读也照常显示）
const showOptions = ref(false);                        // 头部「选项」：工具栏 + 高级筛选统一开关，默认收起
const CLEAR_DAYS = [1, 3, 5, 7];
const clearDays = ref(CLEAR_DAYS.includes(savedPrefs.clearDays) ? savedPrefs.clearDays : 3); // 清除范围（近 N 天资讯）

// ── 主题 + 休息提醒（本机偏好，存 localStorage）────────────
// theme: "auto"(跟随操作系统·默认) | "light"(护眼暖色) | "dark"(深色)
// 旧版本存的 "eye" 平滑迁移为 "light"。
const THEME_MODES = ["auto", "light", "dark"];
const _savedTheme = savedPrefs.theme === "eye" ? "light" : savedPrefs.theme;
const theme = ref(THEME_MODES.includes(_savedTheme) ? _savedTheme : "auto");
const restReminder = ref(savedPrefs.restReminder !== false); // 默认开启
const showRestBanner = ref(false);
let restTimer = null;
const REST_INTERVAL_MS = 20 * 60 * 1000; // 20 分钟

const THEME_META = {
  auto:  { icon: "◐", label: "跟随系统", tip: "当前跟随操作系统主题，点击切换护眼浅色" },
  light: { icon: "☀", label: "护眼浅色", tip: "当前护眼浅色主题，点击切换深色" },
  dark:  { icon: "☾", label: "深色", tip: "当前深色主题，点击切回跟随系统" },
};
const themeMeta = computed(() => THEME_META[theme.value]);

const darkMQ = (typeof window !== "undefined" && window.matchMedia)
  ? window.matchMedia("(prefers-color-scheme: dark)") : null;
// auto 时才读系统偏好；手动选 light/dark 后不再随系统变
function resolvedTheme() {
  return theme.value === "auto" ? (darkMQ && darkMQ.matches ? "dark" : "light") : theme.value;
}
function applyTheme() {
  if (typeof document !== "undefined") document.documentElement.dataset.theme = resolvedTheme();
}
function onSystemThemeChange() {
  if (theme.value === "auto") applyTheme();
}
if (darkMQ) {
  if (darkMQ.addEventListener) darkMQ.addEventListener("change", onSystemThemeChange);
  else if (darkMQ.addListener) darkMQ.addListener(onSystemThemeChange);
}
function toggleTheme() {
  theme.value = THEME_MODES[(THEME_MODES.indexOf(theme.value) + 1) % THEME_MODES.length];
  applyTheme();
  savePrefs();
}
function onRestPrefChange() {
  savePrefs();
  setupRestTimer();
  if (!restReminder.value) showRestBanner.value = false;
}
function setupRestTimer() {
  if (restTimer) { clearInterval(restTimer); restTimer = null; }
  if (!restReminder.value) return;
  // 页面不可见（切到别的标签 / 锁屏）时不计时，回到前台重新计时，避免后台空弹
  restTimer = setInterval(() => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      showRestBanner.value = true;
    }
  }, REST_INTERVAL_MS);
}
function dismissRest() {
  showRestBanner.value = false;
  setupRestTimer(); // 关掉后重新开始 20 分钟计时
}

// ── 字号缩放（本机偏好）─────────────────────────────────────
// 用 CSS 变量 --fs 统一缩放所有 font-size，避免 zoom 影响布局宽度和
// getBoundingClientRect（滚动已读的可见面积计算依赖它，zoom 会把它算错）。
const FONT_MIN = 0.85, FONT_MAX = 1.4, FONT_STEP = 0.1;
function normScale(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return Math.round(Math.min(FONT_MAX, Math.max(FONT_MIN, n)) * 100) / 100;
}
const fontScale = ref(normScale(savedPrefs.fontScale));
const fontPct = computed(() => Math.round(fontScale.value * 100) + "%");
const fontAtMin = computed(() => fontScale.value <= FONT_MIN + 0.001);
const fontAtMax = computed(() => fontScale.value >= FONT_MAX - 0.001);
function applyFontScale() {
  if (typeof document !== "undefined") {
    document.documentElement.style.setProperty("--fs", String(fontScale.value));
  }
}
function changeFont(delta) {
  const next = normScale(fontScale.value + delta);
  if (next === fontScale.value) return;
  fontScale.value = next;
  applyFontScale();
  savePrefs();
}
function resetFont() {
  fontScale.value = 1;
  applyFontScale();
  savePrefs();
}

// ── 阅读字体（本机偏好，存 localStorage）────────────────────
// sans   = 系统黑体（默认，零加载，最中性）
// serif  = 思源宋体（项目内 woff2，纸感长文阅读，行距更宽）
// wenkai = 霞鹜文楷（项目内 woff2，手写松弛感）
// 字体文件随项目部署，不走 CDN；按需加载，加载失败自动回退系统字体。
const FONT_MODES = ["sans", "serif", "wenkai"];
const FONT_META = {
  sans:   { label: "黑体", tip: "当前：系统黑体，点击切换思源宋体" },
  serif:  { label: "宋体", tip: "当前：思源宋体，点击切换霞鹜文楷" },
  wenkai: { label: "文楷", tip: "当前：霞鹜文楷，点击切回系统黑体" },
};
const fontMode = ref(FONT_MODES.includes(savedPrefs.fontMode) ? savedPrefs.fontMode : "sans");
const fontMeta = computed(() => FONT_META[fontMode.value]);
const loadedFonts = new Set(["sans"]);
function loadFontFace(mode) {
  if (loadedFonts.has(mode) || typeof document === "undefined") return;
  const family = "XR-" + mode;
  // 首屏 index.html 可能已加载过该字体，避免重复注册
  let registered = false;
  document.fonts.forEach((f) => { if (f.family === family) registered = true; });
  if (registered) { loadedFonts.add(mode); return; }
  const face = new FontFace(family, `url(/fonts/xr-${mode}.woff2) format("woff2")`, {
    weight: "400", display: "swap",
  });
  face.load().then((loaded) => {
    document.fonts.add(loaded);
    loadedFonts.add(mode);
  }).catch(() => {
    // 加载失败：保留 data-font，字体栈里该族不存在会自动回退系统字体
    console.warn("[字体] 加载失败，回退系统字体:", mode);
  });
}
function applyFontMode() {
  if (typeof document !== "undefined") document.documentElement.dataset.font = fontMode.value;
  if (fontMode.value !== "sans") loadFontFace(fontMode.value);
}
function toggleFont() {
  fontMode.value = FONT_MODES[(FONT_MODES.indexOf(fontMode.value) + 1) % FONT_MODES.length];
  applyFontMode();
  savePrefs();
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      prefVer: PREF_VER, hideRead: hideRead.value, autoMark: autoMark.value,
      clearDays: clearDays.value, theme: theme.value, restReminder: restReminder.value,
      fontScale: fontScale.value, fontMode: fontMode.value,
    }));
  } catch { /* 隐私模式下忽略 */ }
}

// 分页状态（整页替换模式：上一页/下一页 + 少量页码 + 跳页）
const total = ref(0);          // 当前筛选下的总条数（服务端返回）
const unreadTotal = ref(0);    // 未读条数（服务端返回，不受本地隐藏开关影响）
const page = ref(1);
const PAGE = 25;
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / PAGE)));
// 页码序列：以当前页为中心取 5 个连续页码（贴边时自动补齐，始终满 5 个），
// 首末页常驻，缺口用 … 省略；再配合「跳至 N 页」一步直达，按钮少但不丢失定位能力。
const PAGE_WINDOW = 5;
const pageList = computed(() => {
  const tp = totalPages.value;
  const cur = Math.min(Math.max(1, page.value), tp);
  const half = Math.floor(PAGE_WINDOW / 2);
  let end = Math.min(tp, Math.max(1, cur - half) + PAGE_WINDOW - 1);
  let start = Math.max(1, end - PAGE_WINDOW + 1);
  end = Math.min(tp, start + PAGE_WINDOW - 1);
  const out = [];
  if (start > 1) {
    out.push(1);
    if (start > 2) out.push("…");
  }
  for (let p = start; p <= end; p++) out.push(p);
  if (end < tp) {
    if (end < tp - 1) out.push("…");
    out.push(tp);
  }
  return out;
});
const jumpTo = ref("");

// 筛选（全部在服务端执行）
const stockFilter = ref("");
const minScore = ref(0);
const search = ref("");
const asc = ref(false); // false = 最新在前（倒序时间线）
const sort = ref("ts"); // "ts"=按时间(默认) | "jev"=按 Jev 价值分降序
// 板块筛选：""=全部 | "recommend"=推荐 | "hot"=热门 | "follow"=关注 | "topic"=热点话题
const sectionFilter = ref("");
const SECTION_TABS = [
  { key: "", label: "全部" },
  { key: "recommend", label: "推荐" },
  { key: "hot", label: "热门" },
  { key: "follow", label: "关注" },
  { key: "topic", label: "热点话题" },
];

// ── URL 状态（刷新/分享/前进后退都能定位到同一页）──────────────
// 所有视图状态写进 query string：?page=3&section=hot&q=xx&stock=xx&min=7&sort=jev&order=asc&fav=1
// 为什么不用「/p/3」这种伪静态路径：本站是 SPA + 静态资源，路径要靠 fallback 兜底，
// assets 路由一变就 404；query 参数零依赖，也不会被 CDN 当静态文件缓存。
const VALID_SECTIONS = ["", "recommend", "hot", "follow", "topic"];
const VALID_MINS = [0, 7, 12, 15];

function readUrlState() {
  const sp = new URLSearchParams(location.search);
  const sec = sp.get("section") || "";
  sectionFilter.value = VALID_SECTIONS.includes(sec) ? sec : "";
  search.value = sp.get("q") || "";
  stockFilter.value = sp.get("stock") || "";
  const min = parseInt(sp.get("min") || "", 10);
  minScore.value = VALID_MINS.includes(min) ? min : 0;
  sort.value = sp.get("sort") === "jev" ? "jev" : "ts";
  asc.value = sp.get("order") === "asc";
  favOnly.value = sp.get("fav") === "1";
  const p = parseInt(sp.get("page") || "", 10);
  page.value = Number.isFinite(p) && p > 0 ? p : 1;
}

function writeUrlState(mode = "replace") {
  const sp = new URLSearchParams();
  if (page.value > 1) sp.set("page", String(page.value));
  if (sectionFilter.value) sp.set("section", sectionFilter.value);
  if (search.value.trim()) sp.set("q", search.value.trim());
  if (stockFilter.value.trim()) sp.set("stock", stockFilter.value.trim());
  if (minScore.value) sp.set("min", String(minScore.value));
  if (sort.value !== "ts") sp.set("sort", sort.value);
  if (asc.value) sp.set("order", "asc");
  if (favOnly.value) sp.set("fav", "1");
  const qs = sp.toString();
  const next = location.pathname + (qs ? "?" + qs : "");
  if (next === location.pathname + location.search) return;
  // 翻页用 push（可后退），改筛选/输入用 replace（不刷屏历史记录）
  try { history[mode + "State"]({ page: page.value }, "", next); } catch (e) { /* file:// 等场景忽略 */ }
}

function onPopState() {
  readUrlState();
  consumedUnread = 0;
  loadPage(true);
}

onMounted(async () => {
  savePrefs();       // 落盘偏好版本（v4 恢复隐藏已读，老偏好自动迁移为不勾选）
  applyTheme();      // 应用主题偏好（auto 按系统解析；index.html 已预设防闪烁）
  applyFontScale();  // 应用字号倍率（index.html 已预设防闪烁）
  applyFontMode();   // 应用阅读字体偏好（按需要加载项目内字体）
  setupRestTimer();  // 启动 20 分钟休息提醒
  clockTimer = setInterval(() => { nowTick.value = Date.now(); }, 60000); // 让"X 分钟前"走动
  readUrlState();
  await loadPage(true);
  await clampPage();
  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("popstate", onPopState);
  onScroll();
});
onUnmounted(() => {
  window.removeEventListener("scroll", onScroll);
  window.removeEventListener("popstate", onPopState);
  clearTimeout(searchTimer);
  if (restTimer) { clearInterval(restTimer); restTimer = null; }
  if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
  if (darkMQ) {
    if (darkMQ.removeEventListener) darkMQ.removeEventListener("change", onSystemThemeChange);
    else if (darkMQ.removeListener) darkMQ.removeListener(onSystemThemeChange);
  }
  teardownObserver();
  flushPendingReads(); // 离开前把还没提交的已读补发掉
});

// 浮动导航按钮：返回顶部 / 跳到页底
const showToTop = ref(false);
const showToBottom = ref(false);
function onScroll() {
  const y = window.scrollY || window.pageYOffset || 0;
  showToTop.value = y > 400;
  // 页面足够长、且还没接近底部时才显示 ↓；到底后自动隐藏
  const doc = document.documentElement;
  const max = (doc.scrollHeight || document.body.scrollHeight || 0) - (window.innerHeight || 0);
  showToBottom.value = max > 200 && y < max - 200;
  scheduleScan(); // 滚动兜底：即使 IO 回调因浏览器差异没来，也能标已读
}
function scrollToTop() {
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function scrollToBottom() {
  const doc = document.documentElement;
  window.scrollTo({ top: doc.scrollHeight || document.body.scrollHeight || 0, behavior: "smooth" });
}

// 勾选「隐藏已读」且非收藏模式时，服务端按 reads 表只返回未读（分页数据集就是未读集）；
// 取消勾选则保持全集翻页，已读打 ✓ 标记留在原位。
const unreadMode = computed(() => hideRead.value && !favOnly.value);
// 未读分页的游标补偿：自动已读会把条目从服务端未读集移除，使其缩小；
// 记录本次浏览期间新标已读的条数，翻页时从 offset 中扣掉，避免跳过未读条目。
let consumedUnread = 0;

const currentParams = computed(() => ({
  stock: stockFilter.value.trim(),
  q: search.value.trim(),
  min: minScore.value || 0,
  order: asc.value ? "asc" : "desc",
  sort: sort.value,
  section: sectionFilter.value,
  unread: unreadMode.value,
  favorite: favOnly.value,
  limit: PAGE,
}));

// 拉取当前页（整页替换，不追加）
async function loadPage(withRounds = false) {
  loading.value = true;
  error.value = "";
  // 整页重载：旧的「看过」记录对应的卡片已不在，重置计时状态（唯一的清空时机）。
  resetReadScanState();
  try {
    const baseOffset = (page.value - 1) * PAGE;
    const offset = unreadMode.value ? Math.max(0, baseOffset - consumedUnread) : baseOffset;
    const params = { ...currentParams.value, offset };
    let pg;
    if (withRounds) {
      const [r, p] = await Promise.all([fetchRounds(), fetchCluesPage(params)]);
      rounds.value = r || [];
      pg = p;
    } else {
      pg = await fetchCluesPage(params);
    }
    clues.value = pg.clues || [];
    total.value = pg.total || 0;
    unreadTotal.value = pg.unread_total ?? unreadTotal.value;
    // 用 ?? 而非 ||：清空已读/收藏后服务端返回 0，旧写法会把 0 当 falsy 而保留旧计数
    readTotal.value = pg.read_total ?? readTotal.value;
    favTotal.value = pg.fav_total ?? favTotal.value;
    lastUpdate.value = pg.last_update ?? lastUpdate.value;
  } catch (e) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
  // 每次换页后重建滚动观察器：新卡片进入视野停留 2 秒即自动标记已读
  await nextTick();
  setupReadObserver();
}

// ── 滚动自动已读 ──────────────────────────────────────────────
// 关键点：标记只改前端样式 + 攒批发服务端，绝不重新拉列表 ——
// 否则滚动过程中列表突然缩短会让页面跳动、甚至找不到刚才看到的位置。
let readObserver = null;
let scanTimer = null;             // scroll 兜底扫描的节流计时
const readTimers = new Map();     // clue_id -> setTimeout（停留计时）
const readSeen = new Set();       // 停留够 DWELL_MS、确认看过的卡片（尚未滚出视野，先不标已读）
const pendingReads = new Set();   // 攒批待提交
let flushTimer = null;
const DWELL_MS = 2000;            // 停留 2 秒确认看过（快速划过不算）

// 卡片是否"真的看到了"：露出至少 40% 或 180px（取较小者）。
// 不再依赖单一 intersectionRatio>=0.55 —— Firefox 下长卡片可能永远到不了 0.55。
function enoughVisible(el) {
  const r = el.getBoundingClientRect();
  if (r.height <= 0) return false;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const visible = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
  return visible >= Math.min(180, r.height * 0.4);
}
// 停留够只记录"看过"，不立刻标已读 —— 正在读的卡片绝不出现已读样式。
function armRead(cid) {
  if (readTimers.has(cid) || readSeen.has(cid)) return;
  readTimers.set(cid, setTimeout(() => {
    readTimers.delete(cid);
    readSeen.add(cid);
  }, DWELL_MS));
}
function disarmRead(cid) {
  const t = readTimers.get(cid);
  if (t) { clearTimeout(t); readTimers.delete(cid); }
}
// 扫描：可见则起计时；已看过且整张卡片从顶部滚出视野（说明往下翻过去了）才标已读。
// IO 回调和 scroll 兜底都走这里，即使某些浏览器 IO 回调不触发也能完成标记。
function scanVisibleCards() {
  for (const el of document.querySelectorAll(".clue[data-cid]")) {
    if (el.dataset.read === "1") continue;
    const cid = el.getAttribute("data-cid");
    if (!cid) continue;
    if (enoughVisible(el)) {
      armRead(cid);
    } else {
      disarmRead(cid);
      // bottom < 0：整张卡片已在视口上方，用户是往下滚过去的 = 读完了
      if (el.getBoundingClientRect().bottom < 0 && readSeen.has(cid)) {
        readSeen.delete(cid);
        markOneLocally(cid);
      }
    }
  }
}
function scheduleScan() {
  if (scanTimer) return;
  scanTimer = setTimeout(() => { scanTimer = null; scanVisibleCards(); }, 180);
}

// 只清「看过 / 计时中」的临时状态。标已读的攒批提交由 flushPendingReads 负责，
// 不在这里动；整页重载（loadPage）与关闭自动已读时才调用。
function resetReadScanState() {
  for (const t of readTimers.values()) clearTimeout(t);
  readTimers.clear();
  readSeen.clear();
}
function setupReadObserver() {
  if (readObserver) { readObserver.disconnect(); readObserver = null; }
  if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
  // 关键：不清 readTimers/readSeen。切页之外的观察器重建（如自动已读开关、
  // 整页标记后）若清空，已停留够 2 秒、等待滚出视野标记的卡片会丢失「看过」记录。
  if (!autoMark.value) return;
  // 多阈值保证元素进出视口时都会回调；具体是否标记由 enoughVisible 自己算，
  // Safari / Firefox / Chrome 的 threshold 细节差异被抹平。
  if (typeof IntersectionObserver !== "undefined") {
    readObserver = new IntersectionObserver(() => scanVisibleCards(), {
      threshold: [0, 0.1, 0.25, 0.5, 0.75],
    });
    document.querySelectorAll(".clue[data-cid]").forEach((el) => readObserver.observe(el));
  }
  scanVisibleCards(); // 首屏已进入视野的卡片立即开始计时
}
function teardownObserver() {
  if (readObserver) { readObserver.disconnect(); readObserver = null; }
  if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
  resetReadScanState();
}

// 构建版本：Vite 在打包时注入 git commit 与构建时间，页面底部展示
const BUILD_HASH = typeof __BUILD_HASH__ !== "undefined" ? __BUILD_HASH__ : "dev";
const BUILD_TIME = typeof __BUILD_TIME__ !== "undefined" ? __BUILD_TIME__ : "-";
const BUILD_SHORT_TIME = BUILD_TIME.slice(5); // 2026-12-21 15:59 → 12-21 15:59

// 诊断入口：浏览器控制台执行 __xrReadDiag() 可看自动已读为何没生效
if (typeof window !== "undefined") {
  window.__xrReadDiag = () => ({
    autoMark: autoMark.value,
    intersectionObserver: typeof IntersectionObserver !== "undefined",
    cards: document.querySelectorAll(".clue[data-cid]").length,
    pending: [...readTimers.keys()],
    seen: [...readSeen],
    readTotal: readTotal.value,
  });
}

// 前端立即灰显 + 攒批，900ms 内的多次标记合并成一次请求
function markOneLocally(cid) {
  const c = clues.value.find((x) => String(x.clue_id) === cid);
  if (!c || c.is_read) return;
  c.is_read = 1;
  const el = document.querySelector(`.clue[data-cid="${cid}"]`);
  if (el) el.dataset.read = "1";
  pendingReads.add(cid);
  readTotal.value++;
  if (unreadMode.value) consumedUnread++;
  if (!flushTimer) flushTimer = setTimeout(flushPendingReads, 900);
}
async function flushPendingReads() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (!pendingReads.size) return;
  const ids = [...pendingReads];
  pendingReads.clear();
  try {
    await markRead(ids);
  } catch (e) {
    // 标记失败不打断阅读；下次加载会从服务端重新取回真实状态
    console.warn("[已读] 批量标记失败", e);
  }
}

// 单条收藏：点卡片右上角的 ☆ / ★（收藏状态跨设备共享，存服务端）
async function toggleFav(c) {
  const cid = String(c.clue_id);
  const toFav = !c.is_fav;
  c.is_fav = toFav ? 1 : 0;                 // 立即反馈，不重拉列表
  favTotal.value += toFav ? 1 : -1;
  if (favTotal.value < 0) favTotal.value = 0;
  try {
    if (toFav) await markFavorite([cid]);
    else await unmarkFavorite([cid]);
  } catch (e) {
    console.warn("[收藏] 单条切换失败", e);
    c.is_fav = toFav ? 0 : 1;               // 失败回滚
    favTotal.value += toFav ? -1 : 1;
    window.alert("收藏操作失败，请稍后重试");
  }
}

// 整页：把当前页全部标已读；勾选「隐藏已读」时随之刷新隐藏显示
async function markPageRead() {
  const ids = clues.value.filter((c) => !c.is_read).map((c) => String(c.clue_id));
  if (ids.length) {
    const fresh = ids.filter((id) => !pendingReads.has(id));
    for (const c of clues.value) c.is_read = 1;
    readSeen.clear();
    pendingReads.clear();
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    readTotal.value += fresh.length;
    try {
      await markRead(ids);
    } catch (e) {
      console.warn("[已读] 整页标记失败", e);
    }
  }
  // 勾选「隐藏已读」时，点已读按钮后重新拉取即显示下一批未读；取消勾选则留在原位只打标记
  if (hideRead.value) {
    page.value = 1;
    consumedUnread = 0;
    await loadPage();
  } else setupReadObserver();
}

// 清除已读：默认按「资讯日期」清近 N 天（只重读这几天的），全部清除作为次级选项。
// 先 flush 掉本机还没提交的标记，避免清完又被这些待提交项写回去。
async function clearReadRange() {
  const days = Number(clearDays.value);
  if (!window.confirm(
    `确定把「近 ${days} 天资讯」的已读标记清掉吗？\n` +
    `这些天读过的评论会重新出现在列表里（所有设备同步）。\n\n` +
    `只想清得更少/更多，可先在下拉框改天数。`
  )) return;
  await doClear(() => clearReadsSince(days), `近 ${days} 天`);
}
async function clearAllRead() {
  if (!window.confirm("确定清空【所有】已读吗？近 10 天的阅读进度会全部重置，量较大，建议优先用「近 N 天」。")) return;
  await doClear(clearAllReads, "全部");
}
async function doClear(fn, label) {
  try {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (pendingReads.size) await flushPendingReads();
    const r = await fn();
    const n = (r && r.cleared) || 0;
    // loadPage 会用服务端的 read_total 刷新计数（按范围清时不能简单归零）
    pendingReads.clear();
    page.value = 1;
    consumedUnread = 0;
    await loadPage();
    window.alert(`已清除${label}已读标记：${n} 条恢复为未读。`);
  } catch (e) {
    console.warn("[已读] 清除失败", e);
    window.alert("清除失败，请稍后重试：" + e.message);
  }
}

async function onReadPrefChange() {
  savePrefs();
  // 切换开关会改变服务端取数口径（未读集 ↔ 全集），必须清空旧列表重拉。
  // 先 flush 待提交的已读，避免刚标过的条目又出现在未读集里。
  await flushPendingReads();
  page.value = 1;
  consumedUnread = 0;
  await loadPage();
}
function onAutoMarkChange() {
  savePrefs();
  if (!autoMark.value) teardownObserver();  // 关闭时清掉「看过」记录，避免残留
  else setupReadObserver();
}

// 深链页码越界（比如数据被清理后 ?page=50 已不存在）→ 自动落到最后一页
async function clampPage() {
  if (total.value > 0 && page.value > totalPages.value) {
    page.value = totalPages.value;
    consumedUnread = 0;
    await loadPage();
    writeUrlState("replace");
  }
}

async function goPage(p) {
  const tp = totalPages.value;
  if (p < 1 || p > tp || p === page.value) return;
  page.value = p;
  jumpTo.value = "";
  writeUrlState("push");
  await loadPage();
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function prevPage() { goPage(page.value - 1); }
function nextPage() { goPage(page.value + 1); }
function doJump() {
  const n = parseInt(jumpTo.value, 10);
  if (!Number.isFinite(n)) { jumpTo.value = ""; return; }
  const p = Math.min(totalPages.value, Math.max(1, n));
  if (p === page.value) { jumpTo.value = ""; return; }
  goPage(p);
}

// 筛选条件变化时，回到第一页重新拉取
function onFilterChange() {
  page.value = 1;
  consumedUnread = 0;
  writeUrlState("replace");
  loadPage();
}

// 文本输入防抖：每敲一个字就发一次请求会把 D1 打爆
let searchTimer = null;
function onFilterInput() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(onFilterChange, 350);
}

// 刷新按钮：保留当前页与筛选，只重新拉数据
function reload() {
  consumedUnread = 0;
  writeUrlState("replace");
  loadPage(true);
}

// round_id -> { title, source }，用于每条评论标注来源
const roundMap = computed(() => {
  const m = {};
  for (const r of rounds.value) m[r.round_id] = r;
  return m;
});

function pad2(n) {
  return String(n).padStart(2, "0");
}
// 今天 / 昨天的 YYYY-MM-DD（按浏览器本地日期；用户为北京时间，与评论日期口径一致）
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function yesterdayStr() {
  const d = new Date(Date.now() - 86400000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// 评论真实日期：优先用服务端存的 c.date（北京时间，YYYY-MM-DD）；
// 旧行无 date 时从 time_str 解析（兼容 "YYYY-MM-DD ..." 与 "MM-DD ..." 两种格式）
function dateStr(c) {
  if (c.date) return c.date;
  const t = c.time_str || "";
  let m = t.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad2(+m[2])}-${pad2(+m[3])}`;
  m = t.match(/(\d{1,2})-(\d{1,2})/);
  if (m) return `${new Date().getFullYear()}-${pad2(+m[1])}-${pad2(+m[2])}`;
  return "";
}

// 日期分隔标题：今天 / 昨天 / YYYY-MM-DD（date 永远有值，理论上不再出现「未知日期」）
function dayLabel(d) {
  if (!d) return "未知日期";
  if (d === todayStr()) return "今天";
  if (d === yesterdayStr()) return "昨天";
  return d;
}

// 从 time_str 提取时刻 HH:MM（脚本上报格式 YYYY-MM-DD HH:MM，北京时间）
function clockOf(c) {
  const m = (c.time_str || "").match(/(\d{1,2}):(\d{2})/);
  return m ? `${pad2(+m[1])}:${m[2]}` : "";
}

// 卡片时间标签：一律带具体时刻，避免一屏「昨天」分不清先后。
// 刚刚 / X分钟前 保留相对显示；其余 → 今天 HH:MM / 昨天 HH:MM / MM-DD HH:MM
function relTime(c) {
  const d = dateStr(c);
  const clock = clockOf(c);
  if (c.ts) {
    const diff = Math.floor(Date.now() / 1000) - c.ts;
    if (diff < 60) return "刚刚";
    if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  }
  if (!d) return clock || "（时间未知）";
  const at = (label) => (clock ? `${label} ${clock}` : label);
  if (d === todayStr()) return at("今天");
  if (d === yesterdayStr()) return at("昨天");
  // 同年只显示 MM-DD，跨年补年份；都带时刻
  const sameYear = d.slice(0, 4) === String(new Date().getFullYear());
  return at(sameYear ? d.slice(5) : d);
}

// Jev 投资参考价值标签：仅当已由 Jev 评估(jev_ok)且分>0 时显示「价值 N%」
function jevLabel(c) {
  const v = c.jev_value;
  if (typeof v === "number" && v > 0 && c.jev_ok) return Math.round(v * 100) + "%";
  return "";
}

// 板块归属：推荐(section=recommend) / 热门(section=hot) / 关注(section=follow) / 热点话题(无 section，来自 hashtag 引擎)
function sectionOf(c) {
  if (c.section === "recommend") return "recommend";
  if (c.section === "hot") return "hot";
  if (c.section === "follow") return "follow";
  return "topic";
}
function sectionLabel(c) {
  const s = sectionOf(c);
  return s === "recommend" ? "推荐" : s === "follow" ? "关注" : s === "hot" ? "热门" : "话题";
}

// 重复命中标记：该线索被多轮抓取到（全局去重后只存一行，但可看出热度）
// hit_count > 1 表示它在热门帖里反复出现
function hitLabel(c) {
  const n = Number(c.hit_count) || 0;
  return n > 1 ? `×${n}` : "";
}

// 是否有任何生效中的筛选（用于区分「无数据」与「筛选后无数据」两种空态）
const hasActiveFilter = computed(() =>
  !!(favOnly.value || sectionFilter.value || search.value.trim() || stockFilter.value.trim() || minScore.value)
);
// 高级筛选（搜索/标的/分数/收藏）是否有值——收起时也要提示用户当前有筛选在生效
const hasAdvancedFilter = computed(() =>
  !!(favOnly.value || search.value.trim() || stockFilter.value.trim() || minScore.value)
);

// 按「日期」分段（时间线视觉分隔，不做任何关联推算）
// 勾选「隐藏已读」时服务端已只返回未读；取消勾选时已读卡片也照常渲染
const timeline = computed(() => {
  const map = {};
  for (const c of clues.value) {
    const day = dateStr(c) || "未知日期";
    (map[day] = map[day] || []).push(c);
  }
  return Object.entries(map).sort((a, b) =>
    asc.value ? a[0].localeCompare(b[0]) : b[0].localeCompare(a[0])
  );
});

function scoreClass(s) {
  if (s >= 12) return "score-hi";
  if (s >= 7) return "score-mid";
  return "score-lo";
}

// 标签区只留对阅读有用的事件词：标的已在 meta 里作为正式标签展示，
// density / combo / source / ops 等是打分调试信息，收进 title 保留可查，不再铺满卡片。
function displayTags(c) {
  const all = Array.isArray(c.tags) ? c.tags : [];
  const ev = all.find((t) => typeof t === "string" && t.startsWith("event:"));
  if (!ev) return [];
  return ev.slice("event:".length).split(",").filter(Boolean).slice(0, 4);
}
function allTagsTitle(c) {
  const all = Array.isArray(c.tags) ? c.tags : [];
  return all.length ? "原始打分标签：" + all.join(" · ") : "";
}
// v3.6.0 起，命中的一手线索会在 meta 行单独标记，不混进调试标签里
function isLead(c) {
  const all = Array.isArray(c.tags) ? c.tags : [];
  return all.some((t) => t === "insight:lead" || t === "insight:undisclosed" || t === "insight:rescue");
}
// 油猴脚本 v3.7.0 起，帖子作者自己发的原文正文也参与打分入库，带 src:post 标签
function isOriginal(c) {
  return (Array.isArray(c.tags) ? c.tags : []).includes("src:post");
}

// 点击用户名 → 来源站用户主页（便于关注）
function userUrl(c) {
  return c.user_id ? "https://xueqiu.com/u/" + encodeURIComponent(c.user_id) : "";
}
// 「原文」按钮 → 来源站帖子页（地址格式 /<帖子作者ID>/<帖子ID>）
// 注意：不能用「评论者ID + 评论ID(clue_id)」，该形式在来源站返回 404；
// 优先用帖子作者的数字 ID（post_author_id）；老数据/旧版油猴脚本没带该字段时，
// 退回评论者 user_id 兜底（评论者常就是发帖人），保证「原文」始终可点。
function origUrl(c) {
  if (!c.post_id) return "";
  const uid = c.post_author_id || c.user_id;
  if (!uid) return "";
  return "https://xueqiu.com/" + encodeURIComponent(uid) + "/" + encodeURIComponent(c.post_id);
}
</script>

<template>
  <div>
    <div class="topbar">
      <div>
        <h1>股票线索雷达</h1>
        <div class="sub" v-if="total">未读 {{ unreadTotal }} 条<span v-if="lastUpdate" class="last-update" :title="lastUpdateTip"> · {{ lastUpdateText }}</span></div>
      </div>
      <div class="topbar-actions" :class="{ expanded: showOptions }">
        <button
          class="topbar-refresh"
          @click="reload"
          :disabled="loading"
          title="重新拉取当前页（勾选「隐藏已读」时同步隐藏本页已读）"
        >↻ 刷新</button>
        <button
          class="panel-toggle"
          :class="{ on: showOptions, dirty: hasAdvancedFilter }"
          @click="showOptions = !showOptions"
          :title="showOptions ? '收起排序 / 主题 / 字号 / 筛选 / 阅读设置' : '展开排序 / 主题 / 字号 / 筛选 / 阅读设置'"
        >{{ showOptions ? "收起选项 ▲" : "选项 ▼" }}<span v-if="hasAdvancedFilter" class="dirty-dot"></span></button>
        <template v-if="showOptions">
          <button @click="sort = (sort === 'jev' ? 'ts' : 'jev'); onFilterChange()">
            {{ sort === "jev" ? "按时间 ↓" : "按价值 ↓" }}
          </button>
          <button
            @click="asc = !asc; onFilterChange()"
            :title="asc ? '当前旧在前（时间升序），点击改为新在前' : '当前新在前（时间倒序），点击改为旧在前'"
          >{{ asc ? "旧在前 ↑" : "新在前 ↓" }}</button>
          <button
            class="theme-toggle"
            @click="toggleTheme"
            :title="themeMeta.tip"
          ><span class="theme-icon">{{ themeMeta.icon }}</span><span class="theme-label">{{ themeMeta.label }}</span></button>
          <button
            class="font-toggle"
            @click="toggleFont"
            :title="fontMeta.tip + '；字体文件随本站加载，首次切换需下载约 1MB'"
          >字 {{ fontMeta.label }}</button>
          <span class="font-ctl" title="调整全站字号，偏好存本机；点中间百分比可重置为 100%">
            <button class="font-btn" @click="changeFont(-FONT_STEP)" :disabled="fontAtMin" aria-label="缩小字号">A−</button>
            <button class="font-btn font-val" @click="resetFont" :title="'当前 ' + fontPct + '，点击重置为 100%'">{{ fontPct }}</button>
            <button class="font-btn" @click="changeFont(FONT_STEP)" :disabled="fontAtMax" aria-label="放大字号">A+</button>
          </span>
        </template>
      </div>
    </div>

    <!-- 休息提醒横幅：每 20 分钟柔和提示一次，可关闭且立即重计时 -->
    <div v-if="showRestBanner" class="rest-banner" role="status">
      <span class="rest-icon">◕</span>
      <span class="rest-text">已经连续阅读 20 分钟了，<b>抬头看看远处 20 秒</b>，眨眨眼，让眼睛休息一下。</span>
      <button class="rest-close" @click="dismissRest">知道了</button>
    </div>

    <!-- 板块筛选：推荐/关注 · 热门 · 热点话题（服务端按 section 过滤） -->
    <div class="section-tabs">
      <button
        v-for="t in SECTION_TABS"
        :key="t.key"
        :class="['tab', { active: sectionFilter === t.key }]"
        @click="sectionFilter = t.key; onFilterChange()"
      >{{ t.label }}</button>
    </div>

    <!-- 高级筛选：与顶部工具栏共用「选项」开关，展开时一起出现 -->
    <div class="filters" v-if="showOptions">
      <input v-model="search" @input="onFilterInput" placeholder="搜索正文 / 作者" />
      <input v-model="stockFilter" @input="onFilterInput" placeholder="按标的筛选（如 澜起科技）" />
      <select v-model.number="minScore" @change="onFilterChange">
        <option :value="0">分数 ≥ 0</option>
        <option :value="7">分数 ≥ 7</option>
        <option :value="12">分数 ≥ 12</option>
        <option :value="15">分数 ≥ 15</option>
      </select>
      <button
        class="fav-filter"
        :class="{ active: favOnly }"
        @click="favOnly = !favOnly; onFilterChange()"
        :title="favOnly ? '当前只看收藏（已读的收藏也会显示），点击取消' : '只看收藏的资讯，已读的收藏也会显示'"
      >★ 只看收藏</button>
    </div>

    <!-- 阅读操作：并入头部「选项」，默认收起；原底部悬浮条取消 -->
    <div class="readbar readbar-options" v-if="showOptions">
      <label class="rchk" title="勾选后服务端只返回未读，翻页/刷新即隐藏已读；滚动自动已读仍只打 ✓ 标记、不自动刷新隐藏。取消勾选则保持全集翻页">
        <input type="checkbox" v-model="hideRead" @change="onReadPrefChange"> 隐藏已读
      </label>
      <label class="rchk" title="看过的卡片往下滚出视野后才标已读，正在读的不会变色；快速划过不算">
        <input type="checkbox" v-model="autoMark" @change="onAutoMarkChange"> 滚动自动已读
      </label>
      <label class="rchk" title="每 20 分钟弹出一次柔和的休息提醒（页面不可见时不计时），保护眼睛">
        <input type="checkbox" v-model="restReminder" @change="onRestPrefChange"> 休息提醒
      </label>
      <button class="rbtn pg-mark" @click="markPageRead" :disabled="loading || !clues.length" title="读完这一页，点一下把这页全部标为已读">本页全标已读</button>
      <span class="rstat">已读 <b>{{ readTotal }}</b> 条</span>
      <span class="rstat">收藏 <b>{{ favTotal }}</b> 条</span>
      <span class="rclear" title="按资讯日期恢复近 N 天的已读，方便重读这几天的评论">
        清除
        <select v-model.number="clearDays" @change="savePrefs">
          <option v-for="d in CLEAR_DAYS" :key="d" :value="d">近 {{ d }} 天</option>
        </select>
        <button class="rbtn" @click="clearReadRange" :disabled="loading || !readTotal">恢复未读</button>
        <button class="rbtn rbtn-minor" @click="clearAllRead" :disabled="loading || !readTotal" title="重置全部已读（量大，慎用）">全部</button>
      </span>
    </div>

    <div v-if="loading" class="loading">加载中…</div>
    <div v-else-if="error" class="error">错误：{{ error }}</div>
    <div v-else-if="!total" class="empty">
      <template v-if="favOnly">
        还没有收藏的资讯。点资讯右上角的 ☆ 收藏，之后即使已读也能在「只看收藏」里找到。
      </template>
      <template v-else-if="hasActiveFilter">当前筛选条件下暂无数据，试试切换板块或清空筛选条件。</template>
      <template v-else-if="unreadMode && readTotal">✓ 未读的都看完了（累计已读 {{ readTotal }} 条）· 关闭「隐藏已读」可回看全部。</template>
      <template v-else>暂无数据。请先让上传工具运行一轮并开启上传（--upload 指定 Worker 地址）。</template>
    </div>
    <div v-else-if="!clues.length" class="empty">本页暂无内容，点「刷新」重试。</div>
    <div v-else>
      <div v-for="[day, items] in timeline" :key="day">
        <div class="day-divider">{{ dayLabel(day) }}</div>
        <div
          v-for="c in items"
          :key="c.round_id + '_' + c.clue_id"
          class="clue"
          :class="{ read: !!c.is_read, fav: !!c.is_fav }"
          :data-cid="String(c.clue_id)"
          :data-read="c.is_read ? '1' : '0'"
        >
          <div class="head">
            <span class="time" :title="c.time_str">{{ relTime(c) }}</span>
            <span class="who">
              <a v-if="c.user_id" class="who-link" :href="userUrl(c)" target="_blank" rel="noopener noreferrer">{{ c.user_name || "（匿名）" }}</a>
              <template v-else>{{ c.user_name || "（匿名）" }}</template>
            </span>
            <span
              class="src"
              :class="sectionOf(c)"
              :title="'来源：' + ((roundMap[c.round_id] && roundMap[c.round_id].source) || '-')"
            >{{ sectionLabel(c) }}</span>
            <span
              v-if="hitLabel(c)"
              class="hit"
              :title="'该线索被 ' + c.hit_count + ' 轮抓取到（全局去重后仅存一份）'"
            >{{ hitLabel(c) }}</span>
            <span v-if="c.is_read" class="read-flag" title="读过并已滚过；正文保持原色，方便回看">✓ 已读</span>
            <button
              class="fav-toggle"
              :class="{ done: !!c.is_fav }"
              @click.stop="toggleFav(c)"
              :title="c.is_fav ? '取消收藏' : '收藏这条（跨设备保留，已读后也能在「只看收藏」找到）'"
            >{{ c.is_fav ? "★ 已收藏" : "☆ 收藏" }}</button>
          </div>

          <div class="text">{{ c.text }}</div>

          <div class="meta">
            <span :class="['score', scoreClass(c.score)]">分 {{ c.score || 0 }}</span>
            <span v-if="isOriginal(c)" class="post-flag" title="帖子作者自己发的原文正文（非评论）">原帖</span>
            <span v-if="isLead(c)" class="lead-flag" title="命中一手信源与未公开经营指标，可能是产业链一线信息">◆ 一线线索</span>
            <span v-if="jevLabel(c)" class="jev" :title="`Jev 投资参考价值 ${jevLabel(c)}`">价值 {{ jevLabel(c) }}</span>
            <span>赞 {{ c.like_count || 0 }}</span>
            <span v-if="c.reply_count">· 回 {{ c.reply_count }}</span>
            <span v-for="(s, i) in (c.stocks || [])" :key="i" class="stock">{{ s }}</span>
            <a v-if="origUrl(c)" class="orig" :href="origUrl(c)" target="_blank" rel="noopener noreferrer" title="在新标签打开原文（含上下文）">原文</a>
          </div>

          <div class="tags" v-if="displayTags(c).length" :title="allTagsTitle(c)">
            <span v-for="(t, i) in displayTags(c)" :key="i" class="tag">{{ t }}</span>
          </div>
        </div>
      </div>

      <div class="pager" v-if="total > 0">
        <button class="pg-btn nav" :disabled="page <= 1 || loading" @click="prevPage">‹ 上一页</button>
        <span class="pg-nums">
          <button
            v-for="(p, i) in pageList"
            :key="i"
            :class="['pg-btn', 'num', { active: p === page, ellipsis: p === '…' }]"
            :disabled="p === '…' || loading"
            @click="p !== '…' && goPage(p)"
          >{{ p }}</button>
        </span>
        <button class="pg-btn nav" :disabled="page >= totalPages || loading" @click="nextPage">下一页 ›</button>
        <span class="pg-jump">
          跳至
          <input
            type="number" min="1" :max="totalPages" inputmode="numeric"
            v-model="jumpTo" @keyup.enter="doJump" :disabled="loading"
            :placeholder="String(page)" aria-label="跳转到指定页码"
          >
          页
          <button class="pg-btn" :disabled="loading" @click="doJump">Go</button>
        </span>
      </div>
      <div class="pg-caption" v-if="total > 0">
        <span>第 {{ page }} / {{ totalPages }} 页 · 每页 {{ PAGE }} 条 · 共 {{ total }} 条</span>
        <button class="rbtn pg-mark-tail" @click="markPageRead" :disabled="loading || !clues.length" title="读完这一页，点一下把这页全部标为已读">本页全标已读</button>
      </div>
    </div>

    <div class="app-version" :title="'代码版本 ' + BUILD_HASH + ' · 构建于 ' + BUILD_TIME">
      <span class="v-dot"></span><code>{{ BUILD_HASH }}</code> · {{ BUILD_SHORT_TIME }}
    </div>

    <div class="float-nav" v-show="showToTop || showToBottom">
      <button class="nav-btn up" v-show="showToTop" @click="scrollToTop" aria-label="返回顶部" title="返回顶部"><span class="chev" aria-hidden="true"></span></button>
      <button class="nav-btn down" v-show="showToBottom" @click="scrollToBottom" aria-label="跳到页底" title="跳到页底"><span class="chev" aria-hidden="true"></span></button>
    </div>
  </div>
</template>

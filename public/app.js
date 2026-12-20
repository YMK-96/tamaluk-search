/* باحث إعلانات التملك: client-side search over the region files in ./data/ */
(() => {
  "use strict";

  const DATA_DIR = "data/";
  const PAGE_SIZE = 30;
  const MIN_QUERY = 2;
  const HIJRI_MONTHS = ["محرم", "صفر", "ربيع الأول", "ربيع الآخر", "جمادى الأولى", "جمادى الآخرة",
    "رجب", "شعبان", "رمضان", "شوال", "ذو القعدة", "ذو الحجة"];

  const $ = (id) => document.getElementById(id);
  const el = {
    q: $("q"), clearQ: $("clearQ"), region: $("region"), city: $("city"), estateType: $("estateType"),
    sort: $("sort"), activeOnly: $("activeOnly"), summary: $("summary"), results: $("results"),
    regionsGrid: $("regionsGrid"), loadMore: $("loadMore"), progress: $("progress"),
    progressBar: $("progressBar"), sync: $("sync"), syncText: $("syncText"), stats: $("stats"),
    tpl: $("cardTpl"), toast: $("toast"),
  };

  const state = {
    manifest: null,
    bySlug: new Map(),      // slug -> region meta
    cache: new Map(),       // slug -> Promise<records[]>
    filtered: [],
    shown: 0,
    tokens: [],
    renderSeq: 0,
  };

  // ------------------------------------------------------------ Arabic normalization
  // Must stay identical to normalize_ar() in scripts/fetch_ads.py
  const DIACRITICS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g;
  const LETTERS = { "أ": "ا", "إ": "ا", "آ": "ا", "ٱ": "ا", "ة": "ه", "ى": "ي", "ؤ": "و", "ئ": "ي" };
  const DIGITS = { "٠": "0", "١": "1", "٢": "2", "٣": "3", "٤": "4", "٥": "5", "٦": "6", "٧": "7", "٨": "8", "٩": "9",
    "۰": "0", "۱": "1", "۲": "2", "۳": "3", "۴": "4", "۵": "5", "۶": "6", "۷": "7", "۸": "8", "۹": "9" };
  const mapChar = (c) => LETTERS[c] || DIGITS[c] || c;

  function normalizeAr(s) {
    return String(s || "").replace(DIACRITICS, "").replace(/./gu, mapChar).toLowerCase().replace(/\s+/g, " ").trim();
  }

  /** Wrap the parts of `text` that match any normalized token in <mark>, preserving the original spelling. */
  function highlight(text, tokens) {
    if (!tokens.length) return escapeHtml(text);
    let norm = "";
    const map = [];               // normalized index -> original index
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/.test(c)) continue;
      norm += mapChar(c).toLowerCase();
      map.push(i);
    }
    const hits = new Array(text.length).fill(false);
    for (const t of tokens) {
      let from = 0, at;
      while (t && (at = norm.indexOf(t, from)) !== -1) {
        const start = map[at], end = map[at + t.length - 1];
        for (let k = start; k <= end; k++) hits[k] = true;
        from = at + 1;
      }
    }
    let out = "", open = false;
    for (let i = 0; i < text.length; i++) {
      if (hits[i] && !open) { out += "<mark>"; open = true; }
      if (!hits[i] && open) { out += "</mark>"; open = false; }
      out += escapeHtml(text[i]);
    }
    return open ? out + "</mark>" : out;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // ------------------------------------------------------------ formatting
  const nf = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  const fmtNum = (n) => nf.format(n);

  function fmtHijri(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || "");
    if (!m) return "—";
    return `${+m[3]} ${HIJRI_MONTHS[+m[2] - 1] || m[2]} ${m[1]} هـ`;
  }

  function fmtSync(iso) {
    const d = new Date(iso);
    const when = new Intl.DateTimeFormat("ar-SA-u-nu-latn", {
      dateStyle: "long", timeStyle: "short", timeZone: "Asia/Riyadh",
    }).format(d);
    const mins = Math.max(0, Math.round((Date.now() - d.getTime()) / 60000));
    const unit = (n, one, two, few, many) => (n === 1 ? one : n === 2 ? two : n <= 10 ? `${n} ${few}` : `${n} ${many}`);
    const ago = mins < 2 ? "قبل لحظات"
      : mins < 60 ? `قبل ${unit(mins, "دقيقة", "دقيقتين", "دقائق", "دقيقة")}`
      : mins < 1440 ? `قبل ${unit(Math.round(mins / 60), "ساعة", "ساعتين", "ساعات", "ساعة")}`
      : `قبل ${unit(Math.round(mins / 1440), "يوم", "يومين", "أيام", "يومًا")}`;
    return `آخر تحديث للبيانات: ${when} (${ago})`;
  }

  /** whole days left until the objection window closes (same rounding as the platform) */
  function daysLeft(endsAt) {
    const t = Date.parse(endsAt);
    return Number.isFinite(t) ? Math.max(0, Math.floor((t - Date.now()) / 86400000)) : 0;
  }

  function daysLabel(n) {
    if (n <= 0) return "منتهي";
    if (n === 1) return "يوم";
    if (n === 2) return "يومان";
    if (n <= 10) return "أيام";
    return "يومًا";
  }

  // ------------------------------------------------------------ data loading
  async function getJson(path) {
    const res = await fetch(DATA_DIR + path, { cache: "no-cache" });
    if (!res.ok) throw new Error(`HTTP ${res.status} (${path})`);
    return res.json();
  }

  function loadRegion(slug) {
    if (!state.cache.has(slug)) {
      const meta = state.bySlug.get(slug);
      const p = getJson(meta.file).then((data) => {
        const f = Object.fromEntries(data.fields.map((k, i) => [k, i]));
        return data.rows.map((r) => ({
          id: r[f.id], owner: r[f.owner], city: r[f.city], region: meta.name, slug,
          area: r[f.area], estateType: r[f.estateType], requestType: r[f.requestType],
          published: r[f.published], ends: r[f.ends],
          days: daysLeft(r[f.endsAt]),
          lat: r[f.lat], lng: r[f.lng], idx: r[f.search_index],
        }));
      });
      p.catch(() => state.cache.delete(slug));   // allow retry after a failure
      state.cache.set(slug, p);
    }
    return state.cache.get(slug);
  }

  async function loadRegions(slugs, seq) {
    const pending = slugs.filter((s) => !state.cache.has(s));
    if (pending.length > 1) {
      el.progress.hidden = false;
      el.progressBar.style.width = "4%";
    }
    let done = 0;
    const lists = await Promise.all(slugs.map((s) => {
      const wasCached = state.cache.has(s);
      return loadRegion(s).then((rows) => {
        if (!wasCached && seq === state.renderSeq) {
          done++;
          el.progressBar.style.width = `${Math.round((done / pending.length) * 100)}%`;
          if (pending.length > 1) el.summary.textContent = `جارٍ تحميل بيانات المناطق… (${done} من ${pending.length})`;
        }
        return rows;
      });
    }));
    el.progress.hidden = true;
    return lists.flat();
  }

  // ------------------------------------------------------------ rendering
  function readFilters() {
    const raw = el.q.value;
    const nq = normalizeAr(raw);
    return {
      raw, nq,
      tokens: nq ? nq.split(" ").filter(Boolean) : [],
      region: el.region.value,
      city: el.city.value,
      estateType: el.estateType.value,
      activeOnly: el.activeOnly.checked,
      sort: el.sort.value,
    };
  }

  function syncUrl(f) {
    const p = new URLSearchParams();
    if (f.raw.trim()) p.set("q", f.raw.trim());
    if (f.region) p.set("region", f.region);
    if (f.city) p.set("city", f.city);
    if (f.estateType) p.set("type", f.estateType);
    if (f.activeOnly) p.set("active", "1");
    if (f.sort !== "newest") p.set("sort", f.sort);
    const qs = p.toString();
    history.replaceState(null, "", qs ? `?${qs}` : location.pathname);
  }

  const SORTERS = {
    newest: (a, b) => (b.published > a.published ? 1 : b.published < a.published ? -1 : b.id - a.id),
    ending: (a, b) => (a.days <= 0) - (b.days <= 0) || a.days - b.days || b.id - a.id,
    areaDesc: (a, b) => b.area - a.area,
    areaAsc: (a, b) => a.area - b.area,
  };

  async function render() {
    const seq = ++state.renderSeq;
    const f = readFilters();
    syncUrl(f);
    el.clearQ.hidden = !f.raw;
    state.tokens = f.tokens;

    const searching = f.nq.length >= MIN_QUERY;
    if (!f.region && !searching) {
      el.results.innerHTML = "";
      el.loadMore.hidden = true;
      el.regionsGrid.hidden = false;
      el.summary.innerHTML = f.nq
        ? "اكتب حرفين على الأقل للبحث…"
        : "اختر منطقة لعرض إعلاناتها، أو ابدأ البحث مباشرة بالاسم أو رقم الطلب.";
      return;
    }
    el.regionsGrid.hidden = true;

    const slugs = f.region ? [f.region] : state.manifest.regions.map((r) => r.slug);
    let rows;
    try {
      rows = await loadRegions(slugs, seq);
    } catch (err) {
      if (seq !== state.renderSeq) return;
      el.progress.hidden = true;
      el.summary.innerHTML = `<span style="color:var(--danger)">تعذّر تحميل البيانات (${escapeHtml(err.message)}). حاول مرة أخرى.</span>`;
      return;
    }
    if (seq !== state.renderSeq) return;   // a newer render started while loading

    const et = f.estateType ? +f.estateType : 0;
    const exactId = /^\d+$/.test(f.nq) ? +f.nq : null;
    let out = rows.filter((r) =>
      (!f.city || r.city === f.city) &&
      (!et || r.estateType === et) &&
      (!f.activeOnly || r.days > 0) &&
      (!f.tokens.length || f.tokens.every((t) => r.idx.includes(t))));
    out.sort(SORTERS[f.sort] || SORTERS.newest);
    if (exactId !== null) {           // exact request-number match goes first
      const i = out.findIndex((r) => r.id === exactId);
      if (i > 0) out.unshift(out.splice(i, 1)[0]);
    }

    state.filtered = out;
    state.shown = 0;
    el.results.innerHTML = "";

    const scope = f.region ? `منطقة <b>${escapeHtml(state.bySlug.get(f.region).name)}</b>` : "<b>كل المناطق</b>";
    el.summary.innerHTML = out.length
      ? `عُثر على <b>${fmtNum(out.length)}</b> إعلان في ${scope}${f.city ? ` / <b>${escapeHtml(f.city)}</b>` : ""}`
      : "";
    if (!out.length) {
      el.results.innerHTML = `<div class="empty"><b>لا توجد نتائج مطابقة</b>جرّب كتابة جزء من الاسم فقط، أو أزل بعض عوامل التصفية.</div>`;
      el.loadMore.hidden = true;
      return;
    }
    showMore();
  }

  function showMore() {
    const frag = document.createDocumentFragment();
    const next = state.filtered.slice(state.shown, state.shown + PAGE_SIZE);
    for (const r of next) frag.appendChild(card(r));
    el.results.appendChild(frag);
    state.shown += next.length;
    const left = state.filtered.length - state.shown;
    el.loadMore.hidden = left <= 0;
    el.loadMore.textContent = `عرض المزيد (${fmtNum(left)} متبقية)`;
  }

  function card(r) {
    const node = el.tpl.content.firstElementChild.cloneNode(true);
    const labels = state.manifest.labels;
    node.querySelector(".js-id").textContent = r.id;
    node.querySelector(".copy").addEventListener("click", () => copy(String(r.id)));
    node.querySelector(".js-owner").innerHTML = highlight(r.owner || "—", state.tokens);
    node.querySelector(".js-place").textContent = r.city && r.city !== r.region ? `${r.region} · ${r.city}` : r.region;
    const type = labels.estateType[r.estateType] || "—";
    node.querySelector(".js-estate").textContent = `${type} · ${fmtNum(r.area)} م²`;
    node.querySelector(".js-pub").textContent = fmtHijri(r.published);
    node.querySelector(".js-end").textContent = fmtHijri(r.ends);

    const win = state.manifest.objectionWindowDays || 30;
    const days = node.querySelector(".days");
    days.classList.add(r.days <= 0 ? "is-ended" : r.days <= 5 ? "is-danger" : r.days <= 10 ? "is-warn" : "is-ok");
    days.title = r.days > 0 ? `متبقٍ ${r.days} من ${win} يومًا على انتهاء مهلة الاعتراض` : "انتهت مهلة الاعتراض";
    node.querySelector(".ring__fg").style.strokeDashoffset = 97.4 * (1 - Math.min(1, Math.max(0, r.days) / win));
    node.querySelector(".js-days").textContent = r.days > 0 ? r.days : "—";
    node.querySelector(".js-days-label").textContent = daysLabel(r.days);

    if (r.lat && r.lng) {
      const map = node.querySelector(".js-map");
      map.href = `https://www.google.com/maps?q=${r.lat},${r.lng}`;
      map.hidden = false;
    }
    return node;
  }

  function renderRegionsGrid() {
    const max = Math.max(...state.manifest.regions.map((r) => r.count));
    el.regionsGrid.innerHTML = "";
    for (const r of state.manifest.regions) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "region-tile";
      b.innerHTML = `<b>${escapeHtml(r.name)}</b>
        <span>${fmtNum(r.count)} إعلان · ${fmtNum(r.active)} نشط</span>
        <div class="bar"><i style="width:${Math.max(3, (r.count / max) * 100)}%"></i></div>`;
      b.addEventListener("click", () => {
        el.region.value = r.slug;
        fillCities();
        render();
        el.q.focus({ preventScroll: true });
      });
      el.regionsGrid.appendChild(b);
    }
  }

  function fillCities(selected = "") {
    const meta = state.bySlug.get(el.region.value);
    el.city.innerHTML = `<option value="">كل المدن</option>`;
    el.city.disabled = !meta;
    if (!meta) return;
    for (const c of meta.cities) {
      const o = new Option(`${c.name} (${fmtNum(c.count)})`, c.name);
      el.city.add(o);
    }
    el.city.value = meta.cities.some((c) => c.name === selected) ? selected : "";
  }

  function copy(text) {
    const done = () => toast(`تم نسخ رقم الطلب ${text}`);
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, () => {});
  }

  let toastTimer;
  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, 1800);
  }

  // ------------------------------------------------------------ init
  async function init() {
    try {
      state.manifest = await getJson("regions.json");
    } catch (err) {
      el.sync.classList.add("is-err");
      el.syncText.textContent = "تعذّر تحميل البيانات";
      el.summary.textContent = `حدث خطأ أثناء تحميل البيانات: ${err.message}`;
      return;
    }
    const m = state.manifest;
    m.regions.forEach((r) => state.bySlug.set(r.slug, r));

    el.sync.classList.add("is-ok");
    el.syncText.textContent = fmtSync(m.updated);
    $("statTotal").textContent = fmtNum(m.total);
    $("statActive").textContent = fmtNum(m.active);
    $("statRegions").textContent = fmtNum(m.regions.length);
    el.stats.hidden = false;

    for (const r of m.regions) el.region.add(new Option(`${r.name} (${fmtNum(r.count)})`, r.slug));
    for (const [k, v] of Object.entries(m.labels.estateType)) el.estateType.add(new Option(v, k));
    renderRegionsGrid();

    // restore state from a shared link
    const p = new URLSearchParams(location.search);
    el.q.value = p.get("q") || "";
    if (state.bySlug.has(p.get("region"))) el.region.value = p.get("region");
    fillCities(p.get("city") || "");
    if (p.get("type") && m.labels.estateType[p.get("type")]) el.estateType.value = p.get("type");
    el.activeOnly.checked = p.get("active") === "1";
    if (SORTERS[p.get("sort")]) el.sort.value = p.get("sort");

    let t;
    el.q.addEventListener("input", () => { clearTimeout(t); t = setTimeout(render, 220); });
    el.q.addEventListener("keydown", (e) => { if (e.key === "Enter") { clearTimeout(t); render(); } });
    el.clearQ.addEventListener("click", () => { el.q.value = ""; el.q.focus(); render(); });
    el.region.addEventListener("change", () => { fillCities(); render(); });
    for (const x of [el.city, el.estateType, el.sort, el.activeOnly]) x.addEventListener("change", render);
    el.loadMore.addEventListener("click", showMore);

    render();
  }

  init();
})();

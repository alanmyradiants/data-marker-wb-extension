// Документация WB API (dev.wildberries.ru) → сервис. Раз в неделю.
//
// Владелец 22.09.2026: «чтобы плагин скачивал все обновления, которые есть на
// сайте WB API, где он размещает все свои методы». С сервера сайт закрыт
// антиботом — замер `wb-docs-probe` тремя способами, — а живой браузер его
// проходит сам. Поэтому ходит плагин: открывает сайт фоновой вкладкой, ищет
// файлы описаний (Swagger/OpenAPI) и «Журнал изменений», забирает их ИЗНУТРИ
// страницы (с её куками, как ходит сам сайт) и отдаёт сервису. Хранит и
// сравнивает сервис (wb_api_docs.js).
//
// Адреса файлов описаний НЕ зашиты: сайт их переименует — и зашитый адрес
// молча начнёт отвечать 404. Плагин смотрит, что подтянула сама страница
// (performance), и что есть в её ссылках, а сервису отдаёт и сам разбор поиска
// — «не нашли» и «искали не там» иначе выглядят одинаково.
//
// Доступ к домену выдаётся КНОПКОЙ в попапе (optional_host_permissions): новое
// обязательное разрешение в обновлении выключило бы плагин у всех, кто его
// поставил, до ручного подтверждения.
//
// Только кабинет владельца сервиса: решает сервер (/api/ext/profile → home).

const APIDOCS_ORIGIN = "https://dev.wildberries.ru";
const APIDOCS_ALARM = "wbav-apidocs";
const APIDOCS_PERIOD_MIN = 7 * 24 * 60;          // раз в неделю
const APIDOCS_MIN_GAP_MS = 6.5 * 24 * 3600e3;    // таймер не повторяет заход чаще
const APIDOCS_READY_MS = 60000;                  // ждём прохождения антибота
const APIDOCS_MAX_PAGES = 30;
const APIDOCS_MAX_FILES = 60;

async function apiDocsNote(text, bad) {
  try { await chrome.storage.local.set({ apidocs_sync: { text, at: Date.now(), bad: !!bad } }); } catch (_) {}
}

// В странице (MAIN): готова ли она и не висит ли на проверке антибота.
function apiDocsReadyInPage() {
  const html = document.documentElement ? document.documentElement.outerHTML : "";
  return { challenge: /__wbaas\/challenges/i.test(html), state: document.readyState, url: location.href };
}

// В странице: ссылки и всё, что страница подтянула по сети.
function apiDocsScanInPage() {
  const links = [...document.querySelectorAll("a[href]")].map(a => ({ href: a.href, text: (a.textContent || "").trim().slice(0, 80) }));
  let res = [];
  try { res = performance.getEntriesByType("resource").map(e => e.name); } catch (_) {}
  const el = document.querySelector("main") || document.body;
  const text = el ? el.innerText.slice(0, 3 * 1024 * 1024) : "";
  return { links, res, title: document.title, url: location.href, text };
}

// В странице: забрать файлы тем же способом, каким их берёт сайт.
async function apiDocsFetchInPage(urls) {
  const out = [];
  for (const u of urls) {
    try {
      const r = await fetch(u, { credentials: "include" });
      const t = await r.text();
      const head = t.slice(0, 4000);
      const api = /^\s*["']?(openapi|swagger)["']?\s*:/m.test(head) || /"(openapi|swagger)"\s*:/.test(head);
      out.push({ url: u, status: r.status, type: r.headers.get("content-type") || "", bytes: t.length, api, text: api ? t : "" });
    } catch (e) { out.push({ url: u, error: String(e && e.message || e) }); }
  }
  return out;
}

// В странице: текст «Журнала изменений».
function apiDocsNotesInPage() {
  const el = document.querySelector("main") || document.body;
  return { text: el ? el.innerText : "", url: location.href };
}

async function apiDocsWait(tabId) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < APIDOCS_READY_MS) {
    await new Promise(r => setTimeout(r, 1500));
    try {
      const o = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: apiDocsReadyInPage });
      last = o && o[0] && o[0].result;
      if (last && !last.challenge && last.state === "complete") { await new Promise(r => setTimeout(r, 3500)); return { ok: true, ...last }; }
    } catch (_) {}
  }
  return { ok: false, ...(last || {}) };
}
async function apiDocsRun(tabId, func, args) {
  const o = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func, args: args || [] });
  return o && o[0] ? o[0].result : null;
}

// Счётчики посещений WB (a.wb.ru/e/page_view?…u=…/docs/openapi/…) несут адрес
// страницы в параметре и выглядели «файлами описаний» — первый живой сбор
// 23.09.2026 принял за файлы 13 таких счётчиков. Смотрим только на ПУТЬ адреса.
const apiDocsPath = u => { try { const x = new URL(u); return x.hostname === "a.wb.ru" ? "" : x.pathname; } catch (_) { return ""; } };
const apiDocsMaybeSpec = u => /swagger|openapi|spec/i.test(apiDocsPath(u)) && !/__wbaas|\.(js|mjs|css|png|svg|jpe?g|webp|gif|ico|woff2?|ttf|html?)(\?|$)/i.test(u);
const apiDocsIsFile = u => /\.(ya?ml|json)$/i.test(apiDocsPath(u)) && !/__wbaas|manifest\.json|\/locales?\/|i18n|\.map(\?|$)/i.test(u);

async function apiDocsPull(src) {
  const cfg = await chrome.storage.local.get(["backend", "key", "apidocs_last"]);
  const backend = (cfg.backend || DEFAULT_BACKEND).replace(/\/+$/, "");
  if (!cfg.key) { await apiDocsNote("не задан ключ приёма", true); return { ok: false, error: "нет ключа" }; }
  if (src === "таймер" && cfg.apidocs_last && Date.now() - cfg.apidocs_last < APIDOCS_MIN_GAP_MS) return { ok: true, skipped: "рано" };
  try {
    const p = await (await fetch(`${backend}/api/ext/profile`, { headers: { "X-Ingest-Key": cfg.key } })).json();
    if (!p || !p.home) return { ok: true, skipped: "не кабинет владельца" };
  } catch (e) { await apiDocsNote("сервис не ответил: " + e.message, true); return { ok: false, error: e.message }; }
  if (!(await chrome.permissions.contains({ origins: [APIDOCS_ORIGIN + "/*"] }))) {
    await apiDocsNote("нет доступа к dev.wildberries.ru — нажмите «Документация WB API» в Настройке", true);
    return { ok: false, error: "нет доступа к домену" };
  }
  await apiDocsNote("собираю документацию WB API…");
  let tab = null;
  const disc = { pages: [], files: [], notes: null };
  const specs = [];
  let notes = null;
  try {
    tab = await chrome.tabs.create({ url: APIDOCS_ORIGIN + "/", active: false });
    const w = await apiDocsWait(tab.id);
    disc.pages.push({ url: w.url, ok: w.ok, challenge: !!w.challenge });
    if (!w.ok) throw new Error(w.challenge ? "сайт не пропустил проверку антибота за минуту" : "страница не загрузилась");
    const home = await apiDocsRun(tab.id, apiDocsScanInPage);
    const links = new Map();
    const files = new Set();
    const addScan = sc => {
      for (const l of (sc && sc.links) || []) links.set(l.href, l.text);
      for (const u of ((sc && sc.links) || []).map(l => l.href)) if (apiDocsIsFile(u)) files.add(u);
      // Из того, что страница подтянула сама, берём шире: файл описаний может
      // отдаваться и без расширения (…/swagger?section=…). Лишнее отсеется
      // проверкой содержимого — в сервис уходит только настоящий OpenAPI.
      for (const u of (sc && sc.res) || []) if (apiDocsIsFile(u) || apiDocsMaybeSpec(u)) files.add(u);
    };
    addScan(home);
    const same = h => { try { return new URL(h).origin === APIDOCS_ORIGIN; } catch (_) { return false; } };
    const pages = [...links.keys()].filter(h => same(h) && /\/(docs|swagger|openapi)/i.test(h) && !/#/.test(h));
    const notesLink = [...links.entries()].find(([h, t]) => same(h) && /журнал изменений|release.?notes|changelog/i.test(t + " " + h));
    for (const u of [...new Set(pages)].slice(0, APIDOCS_MAX_PAGES)) {
      try {
        await chrome.tabs.update(tab.id, { url: u });
        const pw = await apiDocsWait(tab.id);
        const sc = pw.ok ? await apiDocsRun(tab.id, apiDocsScanInPage) : null;
        const before = files.size;
        addScan(sc);
        // Что ещё страница подтянула по сети (без картинок, шрифтов, стилей и
        // счётчиков) — по этому списку ищется файл описаний, если он есть.
        const net = ((sc && sc.res) || []).filter(x => apiDocsPath(x) && !/\.(png|svg|jpe?g|webp|gif|ico|woff2?|ttf|css)$/i.test(apiDocsPath(x))).slice(0, 25);
        let pg = null;
        // Сам текст раздела: методы вшиты в страницу, и сервис разбирает их из
        // текста. Шлём сразу — заход длинный, и на обрыве не пропадёт всё.
        if (sc && sc.text && /\/docs\/openapi\//.test(u)) {
          try {
            const r = await fetch(`${backend}/api/ingest-apidocs`, {
              method: "POST", headers: { "Content-Type": "application/json", "X-Ingest-Key": cfg.key },
              body: JSON.stringify({ part: "page", url: u, title: sc.title, text: sc.text })
            });
            pg = await r.json().catch(() => ({}));
            specs.push({ url: u, status: pg.status || (pg.error ? "error: " + pg.error : "HTTP " + r.status), ops: pg.ops, changes: pg.changes });
          } catch (e) { specs.push({ url: u, status: "error: " + e.message }); }
        }
        disc.pages.push({ url: u, ok: pw.ok, newFiles: files.size - before, chars: sc && sc.text ? sc.text.length : 0, ops: pg && pg.ops, net });
      } catch (e) { disc.pages.push({ url: u, error: String(e.message || e) }); }
    }
    const got = await apiDocsRun(tab.id, apiDocsFetchInPage, [[...files].slice(0, APIDOCS_MAX_FILES)]) || [];
    for (const f of got) {
      disc.files.push({ url: f.url, status: f.status, type: f.type, bytes: f.bytes, api: !!f.api, error: f.error });
      if (!f.api || !f.text) continue;
      try {
        const r = await fetch(`${backend}/api/ingest-apidocs`, {
          method: "POST", headers: { "Content-Type": "application/json", "X-Ingest-Key": cfg.key },
          body: JSON.stringify({ part: "spec", url: f.url, text: f.text })
        });
        const j = await r.json().catch(() => ({}));
        specs.push({ url: f.url, status: j.status || (j.error ? "error: " + j.error : "HTTP " + r.status), ops: j.ops, changes: j.changes });
      } catch (e) { specs.push({ url: f.url, status: "error: " + e.message }); }
    }
    if (notesLink) {
      try {
        await chrome.tabs.update(tab.id, { url: notesLink[0] });
        const nw = await apiDocsWait(tab.id);
        if (nw.ok) notes = await apiDocsRun(tab.id, apiDocsNotesInPage);
        disc.notes = { url: notesLink[0], ok: nw.ok, chars: notes ? notes.text.length : 0 };
      } catch (e) { disc.notes = { url: notesLink[0], error: String(e.message || e) }; }
    } else disc.notes = { error: "ссылку «Журнал изменений» на странице не нашли" };
  } catch (e) {
    disc.error = String(e.message || e);
  } finally {
    if (tab && tab.id != null) { try { await chrome.tabs.remove(tab.id); } catch (_) {} }
  }
  let fin = null;
  try {
    const r = await fetch(`${backend}/api/ingest-apidocs`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Ingest-Key": cfg.key },
      body: JSON.stringify({ part: "finish", specs, notes, discovery: disc })
    });
    fin = await r.json().catch(() => null);
  } catch (e) { fin = { ok: false, error: e.message }; }
  const okd = specs.filter(s => ["same", "changed", "baseline"].includes(s.status));
  const parsed = okd.length;
  const nOps = okd.reduce((a, s) => a + (Number(s.ops) || 0), 0);
  const bad = !!disc.error || !parsed;
  await chrome.storage.local.set({ apidocs_last: Date.now() });
  await apiDocsNote(disc.error ? "не собрано: " + disc.error
    : `разделов с методами ${parsed} · методов ${nOps} · изменений ${fin && fin.changes != null ? fin.changes : "?"}`
      + (notes ? " · журнал изменений снят" : ""), bad);
  return { ok: !bad, specs, discovery: disc, finish: fin };
}

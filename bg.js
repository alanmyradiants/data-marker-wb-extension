// Service worker: ФОНОВЫЙ повтор запроса воронки по таймеру, чтобы показы
// собирались без ручного открытия страницы. Берёт сохранённый content.js-ом
// «шаблон» запроса (url+метод+тело+заголовки), находит открытую вкладку кабинета
// WB и проигрывает запрос в ЕЁ контексте (живая сессия продавца → антифрод не
// мешает, авторизация настоящая), сдвигая период на «последние дни». Ответ шлёт в
// наш сервис. Требует: открытая вкладка seller.wildberries.ru + активная сессия WB.
// Бэкенд — собственный сервер data-marker (Санкт-Петербург). При смене
// адреса его можно вписать вручную в попапе расширения.
const DEFAULT_BACKEND = "https://app.data-marker.online";
// Отчёты Lamoda из ЛК — отдельным файлом: другой маркетплейс, другой домен и
// своё разрешение, которое запрашивается по кнопке, а не при установке.
try { importScripts("lamoda.js"); } catch (e) { console.warn("[lamoda] модуль не подключился:", e && e.message); }
// Документация WB API (dev.wildberries.ru) раз в неделю — только кабинет владельца.
try { importScripts("apidocs.js"); } catch (e) { console.warn("[apidocs] модуль не подключился:", e && e.message); }
const ALARM = "wbav-refresh";
const PERIOD_MIN = 30; // как часто пытаться обновлять показы
// Внутренние эндпоинты кабинета для воронки ПО РАЗМЕРАМ (детализация карточки).
const SIZES_URL = "https://seller-content.wildberries.ru/ns/analytics-api/content-analytics/api/v1/sales-funnel/report/product/sizes";
const SELLER_LK_URL = "https://seller.wildberries.ru/ns/suppliers-auth/suppliers-portal-core/auth/token";
// «Портрет покупателя» для «Кампании WB › Разбор» (07.10.2026): что спросить —
// решает сервер (/api/ext/audience-plan), плагин только проигрывает запросы в
// живой вкладке кабинета со свежим пропуском и несёт ответы в /api/ingest-audience.
const AUD_ALARM = "wbav-audience";
const AUD_PERIOD_MIN = 180;
const SIZES_DAYS = 2;      // сколько последних дней добираем за прогон (сегодня + вчера)
const SIZES_MAX_NM = 400;  // предохранитель от слишком длинного прогона

function schedule() {
  chrome.alarms.create(ALARM, { periodInMinutes: PERIOD_MIN, delayInMinutes: 1 });
  // Витрина и обход карточек покупателя УБРАНЫ (владелец 29.09.2026: «чтобы он
  // больше не ходил по витрине и не собирал остатки»). Их таймеры остались у
  // тех, кто ставил прежние версии, — снимаем явно, иначе Chrome будил бы
  // воркер впустую.
  chrome.alarms.clear("wbav-vitrina");
  chrome.alarms.clear("wbav-buyer");
  chrome.storage.local.remove(["vit_sync", "buy_last", "sel_last", "buy_queue", "buy_state"]).catch(() => {});
  chrome.alarms.create(AUD_ALARM, { periodInMinutes: AUD_PERIOD_MIN, delayInMinutes: 5 });
  if (typeof APIDOCS_ALARM !== "undefined") chrome.alarms.create(APIDOCS_ALARM, { periodInMinutes: APIDOCS_PERIOD_MIN, delayInMinutes: 20 });
}
chrome.runtime.onInstalled.addListener(schedule);
chrome.runtime.onStartup.addListener(schedule);
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === ALARM) refresh("таймер");
  if (a.name === AUD_ALARM) audiencePull("таймер").catch(e => audNote("сбой: " + ((e && e.message) || e), true));
  if (typeof APIDOCS_ALARM !== "undefined" && a.name === APIDOCS_ALARM) apiDocsPull("таймер").catch(e => console.warn("[apidocs]", e && e.message));
  if (a.name === (typeof LAM_ALARM !== "undefined" ? LAM_ALARM : "")) lamPull().catch(e => console.warn("[lamoda]", e && e.message));
});
chrome.runtime.onMessage.addListener((m, s, send) => {
  if (m && m.type === "refresh-now") { refresh("вручную").then(send); return true; }
  if (m && m.type === "run-all") { runAll("вручную").then(send); return true; }
  if (m && m.type === "apidocs-now") { apiDocsPull("вручную").then(send).catch(e => send({ ok: false, error: String(e && e.message || e) })); return true; }
  // Lamoda: разведка раздела и забор отчётов. Ошибку отдаём текстом, а не
  // молчанием — «ничего не пришло» и «нас увели на вход» это разные диагнозы.
  // Модуль Lamoda есть НЕ в каждой сборке: в пакет для Chrome Web Store он не
  // кладётся вовсе (там же снято и разрешение на домен). Попап обязан спросить,
  // а не гадать: ярлык вкладки без работающих кнопок хуже, чем его отсутствие.
  if (m && m.type === "lamoda-have") { send({ ok: true, have: typeof lamPull === "function" }); return; }
  if (typeof lamPull !== "function" && m && /^lamoda-/.test(m.type || "")) {
    send({ ok: false, error: "в этой сборке нет модуля Lamoda — поставьте полный архив из сервиса (значок 🧩 в шапке)" });
    return;
  }
  if (m && m.type === "lamoda-probe") { lamProbe().then(r => send({ ok: true, ...r })).catch(e => send({ ok: false, error: String(e && e.message || e) })); return true; }
  if (m && m.type === "lamoda-ask") { lamAskServices().then(r => send({ ok: true, ...r })).catch(e => send({ ok: false, error: String(e && e.message || e) })); return true; }
  if (m && m.type === "lamoda-pull") { lamPull().then(r => send({ ok: true, ...r })).catch(e => send({ ok: false, error: String(e && e.message || e) })); return true; }
});

// «Обновить всё сейчас». С 29.09.2026 шаг один — показы: витрину и обход
// карточек покупателя владелец убрал. Ответ остаётся разложенным по шагам —
// попап читает причину отказа по имени шага.
//
// Живёт в фоне, а не в попапе: обход длится минуты, а попап закрывается по
// первому щелчку мимо — и половина работы обрывалась бы на середине.
async function runAll(src) {
  const out = {};
  const step = async (name, fn) => {
    try { out[name] = await fn(); }
    catch (e) { out[name] = { ok: false, error: String((e && e.message) || e) }; }
  };
  await step("pokazy", () => refresh(src));
  await step("portret", () => audiencePull(src));
  return { ok: true, ...out };
}

// Состояние шага. `bad` — МАШИННЫЙ признак неудачи: попап красит строку по
// нему, а не угадывает по тексту. Раньше причина отказа была видна только на
// отдельной кнопке шага; кнопки убраны, значит признак обязан лежать в самом
// состоянии, иначе «не вышло» неотличимо от «всё хорошо».
async function note(text, bad) {
  try { await chrome.storage.local.set({ last_sync: { text, at: Date.now(), bad: !!bad } }); } catch (_) {}
}

// Проигрывается В КОНТЕКСТЕ СТРАНИЦЫ (MAIN world). Самодостаточна (без внешних
// ссылок). Сдвигает все даты запроса так, чтобы период заканчивался сегодня.
// Пропуск в шаблоне живёт недолго: WB отвечал 401 с пустым телом (07.10.2026),
// хотя сессия в браузере жива. Поэтому пропуск берётся СВЕЖИМ на странице — так
// же, как у размеров (collectSizesInPage): authorizev3 из localStorage и
// wb-seller-lk у кабинета. Не добыли — остаётся тот, что в шаблоне.
function replayInPage(tpl, lkUrl) {
  const RE = /^\d{4}-\d{2}-\d{2}/;
  function collect(o, acc) {
    if (typeof o === "string" && RE.test(o)) acc.push(o.slice(0, 10));
    else if (Array.isArray(o)) o.forEach(x => collect(x, acc));
    else if (o && typeof o === "object") Object.values(o).forEach(x => collect(x, acc));
    return acc;
  }
  function shiftStr(s, delta) {
    const d = new Date(s.slice(0, 10) + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + delta);
    return d.toISOString().slice(0, 10) + s.slice(10);
  }
  function bump(o, delta) {
    if (!delta) return o;
    if (typeof o === "string" && RE.test(o)) return shiftStr(o, delta);
    if (Array.isArray(o)) return o.map(x => bump(x, delta));
    if (o && typeof o === "object") { const r = {}; for (const k in o) r[k] = bump(o[k], delta); return r; }
    return o;
  }
  return (async () => {
    try {
      let body = tpl.body ? JSON.parse(JSON.stringify(tpl.body)) : null;
      let url = tpl.url;
      const dates = [];
      if (body) collect(body, dates);
      (url.match(/\d{4}-\d{2}-\d{2}/g) || []).forEach(d => dates.push(d));
      let delta = 0;
      if (dates.length) {
        const max = dates.sort().slice(-1)[0];
        const today = new Date().toISOString().slice(0, 10);
        delta = Math.round((Date.parse(today + "T00:00:00Z") - Date.parse(max + "T00:00:00Z")) / 86400000);
        if (delta < 0) delta = 0;
      }
      if (body) body = bump(body, delta);
      if (delta > 0) url = url.replace(/\d{4}-\d{2}-\d{2}/g, m => shiftStr(m, delta));
      const headers = Object.assign({}, tpl.headers || {});
      if (body && !Object.keys(headers).some(k => k.toLowerCase() === "content-type")) headers["Content-Type"] = "application/json";
      const put = (name, val) => {
        if (!val) return;
        Object.keys(headers).forEach(k => { if (k.toLowerCase() === name) delete headers[k]; });
        headers[name] = val;
      };
      let authorizev3 = null;
      try { authorizev3 = localStorage.getItem("wb-eu-passport-v2.access-token"); } catch (_) {}
      put("authorizev3", authorizev3);
      if (lkUrl) {
        try {
          const lr = await fetch(lkUrl, {
            method: "POST", credentials: "include",
            headers: Object.assign({ "content-type": "application/json" }, authorizev3 ? { authorizev3 } : {}),
            body: JSON.stringify({ params: {}, jsonrpc: "2.0", id: "json-rpc_" + Math.floor(Date.now() / 1000) })
          });
          const lj = await lr.json();
          put("wb-seller-lk", lj && lj.result && lj.result.data && lj.result.data.token);
        } catch (_) {}
      }
      const r = await fetch(url, { method: tpl.method || "POST", headers, body: body ? JSON.stringify(body) : undefined, credentials: "include" });
      // Код ответа — первым: пустое тело на 401/403 читалось как «Unexpected end
      // of JSON input», и по такой надписи не понять, что делать (07.10.2026).
      const txt = await r.text();
      if (!r.ok) return { ok: false, status: r.status, error: "HTTP " + r.status + (txt ? ": " + txt.slice(0, 120) : " — пустой ответ") };
      if (!txt) return { ok: false, status: r.status, error: "HTTP " + r.status + " — пустой ответ" };
      let j;
      try { j = JSON.parse(txt); } catch (_) { return { ok: false, status: r.status, error: "HTTP " + r.status + " — ответ не JSON: " + txt.slice(0, 80) }; }
      return { ok: true, report: j, usedBody: body };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  })();
}

// ── «Портрет покупателя» по плану сервиса ───────────────────────────────────
async function audNote(text, bad) {
  try { await chrome.storage.local.set({ aud_sync: { text, at: Date.now(), bad: !!bad } }); } catch (_) {}
}
// В КОНТЕКСТЕ СТРАНИЦЫ: свежий пропуск (как у replayInPage) и запросы по очереди.
// Ответ — по номеру задачи; отказ одной задачи не останавливает остальные.
function audienceInPage(tasks, lkUrl) {
  return (async () => {
    let authorizev3 = null;
    try { authorizev3 = localStorage.getItem("wb-eu-passport-v2.access-token"); } catch (_) {}
    let lk = null;
    try {
      const r = await fetch(lkUrl, { method: "POST", credentials: "include",
        headers: Object.assign({ "content-type": "application/json" }, authorizev3 ? { authorizev3 } : {}),
        body: JSON.stringify({ params: {}, jsonrpc: "2.0", id: "json-rpc_" + Math.floor(Date.now() / 1000) }) });
      const j = await r.json();
      lk = j && j.result && j.result.data && j.result.data.token;
    } catch (_) {}
    const headers = { "content-type": "application/json" };
    if (authorizev3) headers.authorizev3 = authorizev3;
    if (lk) headers["wb-seller-lk"] = lk;
    const items = [];
    for (let i = 0; i < tasks.length; i++) {
      try {
        const r = await fetch(tasks[i].url, { method: "POST", credentials: "include", headers, body: JSON.stringify(tasks[i].body) });
        const t = await r.text();
        let j = null; try { j = JSON.parse(t); } catch (_) {}
        items.push({ i, status: r.status, ok: r.ok && !!j && !j.error, res: j, err: r.ok ? (j ? (j.errorText || "") : "ответ не JSON") : ("HTTP " + r.status) });
      } catch (e) { items.push({ i, ok: false, err: String((e && e.message) || e) }); }
      await new Promise(res => setTimeout(res, 700));
    }
    return { ok: true, items };
  })();
}
async function audiencePull(src) {
  const cfg = await chrome.storage.local.get(["backend", "key", "cabinet"]);
  if (!cfg.key) { await audNote("нет ключа приёма — откройте «Настройку»", true); return { ok: false, reason: "no-key" }; }
  const backend = (cfg.backend || DEFAULT_BACKEND).replace(/\/+$/, "");
  let plan;
  try { plan = await (await fetch(backend + "/api/ext/audience-plan", { headers: { "X-Ingest-Key": cfg.key } })).json(); }
  catch (e) { await audNote("сервис не ответил: " + e.message, true); return { ok: false, reason: "plan", error: e.message }; }
  if (!plan || !plan.ok) { await audNote("сервис: " + ((plan && plan.error) || "?"), true); return { ok: false, reason: "plan" }; }
  const tasks = plan.tasks || [];
  if (!tasks.length) { await audNote(`всё собрано — ${src}`); return { ok: true, saved: 0 }; }
  const got = await execInWbTab(["https://seller.wildberries.ru/*", "https://seller-content.wildberries.ru/*"], audienceInPage, [tasks, SELLER_LK_URL]);
  if (!got.ok && got.noTab) { await audNote("нет открытой вкладки WB — фон ждёт", true); return { ok: false, reason: "no-tab" }; }
  if (!got.ok) { await audNote("не удалось выполнить " + got.error, true); return { ok: false, reason: "exec", error: got.error }; }
  let saved = 0; const errs = [];
  for (const it of (got.result && got.result.items) || []) {
    const t = tasks[it.i];
    if (!it.ok) { errs.push(it.err || "?"); continue; }
    try {
      const r = await fetch(backend + "/api/ingest-audience", { method: "POST", headers: { "Content-Type": "application/json", "X-Ingest-Key": cfg.key },
        body: JSON.stringify({ key: cfg.key, cabinet: cfg.cabinet || "", url: t.url, req: t.body, report: it.res }) });
      const j = await r.json();
      if (j && j.ok) saved++; else errs.push((j && j.error) || "сервис не принял");
    } catch (e) { errs.push(e.message); }
  }
  const bad = !saved && errs.length > 0;
  await audNote(`✓ ${saved} из ${tasks.length} — ${src}` + (errs.length ? ` · не вышло ${errs.length}: ${errs[0]}` : ""), bad);
  return { ok: !bad, saved, error: bad ? errs[0] : undefined };
}

// nmID из отчёта воронки (groups[].itemsGroup[])
function nmIdsFromReport(rep) {
  try {
    const g = (rep && rep.data && rep.data.groups) || [];
    const items = g.flatMap(x => x.itemsGroup || x.items || []);
    return [...new Set(items.map(it => Number(it.nmID || it.nmId)).filter(n => Number.isFinite(n) && n > 0))];
  } catch (_) { return []; }
}

// Проигрывается В КОНТЕКСТЕ СТРАНИЦЫ (MAIN world). Сам добывает СВЕЖИЙ wb-seller-lk
// (authorizev3 из localStorage + куки сессии), затем тянет размеры по каждому nmID
// за последние `days` дней (по одному дню на запрос). Возвращает { ok, items:[{nmID,dt,report}] }.
function collectSizesInPage(sizesUrl, lkUrl, nmIDs, days) {
  const fmt = d => d.toISOString().slice(0, 10);
  const shift = (s, delta) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + delta); return fmt(d); };
  return (async () => {
    let authorizev3 = null;
    try { authorizev3 = localStorage.getItem("wb-eu-passport-v2.access-token"); } catch (_) {}
    let lk = null;
    try {
      const r = await fetch(lkUrl, {
        method: "POST", credentials: "include",
        headers: Object.assign({ "content-type": "application/json" }, authorizev3 ? { authorizev3 } : {}),
        body: JSON.stringify({ params: {}, jsonrpc: "2.0", id: "json-rpc_" + Math.floor(Date.now() / 1000) })
      });
      const j = await r.json();
      lk = j && j.result && j.result.data && j.result.data.token;
    } catch (_) {}
    if (!lk) return { ok: false, error: "no-seller-lk" };
    const headers = { "content-type": "application/json", "wb-seller-lk": lk };
    if (authorizev3) headers.authorizev3 = authorizev3;

    const today = fmt(new Date(Date.now() + 3 * 3600 * 1000)); // МСК
    const dayList = [];
    for (let i = 0; i < days; i++) dayList.push(shift(today, -i)); // сегодня, вчера, …
    const out = [];
    for (const nm of nmIDs) {
      for (const dt of dayList) {
        try {
          const r = await fetch(sizesUrl, {
            method: "POST", credentials: "include", headers,
            body: JSON.stringify({ currentPeriod: { start: dt, end: dt }, pastPeriod: { start: shift(dt, -1), end: shift(dt, -1) }, nmID: nm, orderBy: { field: "orders", mode: "desc" } })
          });
          const j = await r.json();
          if (j && !j.error && Array.isArray(j.data)) out.push({ nmID: nm, dt, report: j });
        } catch (_) {}
        await new Promise(res => setTimeout(res, 180));
      }
    }
    return { ok: true, items: out, minted: !!lk };
  })();
}

// Выполнить код в подходящей вкладке Wildberries.
//
// Раньше бралась ПЕРВАЯ попавшаяся вкладка — и у человека с десятком открытых
// вкладок это оказывалась давно забытая или выгруженная из памяти: браузер не
// даёт в такую войти, и всё падало с «Cannot access contents of the page», хотя
// рядом была живая вкладка кабинета. Теперь перебираем: сначала активную и
// загруженные, потом остальные, и возвращаем первую, где получилось.
async function execInWbTab(patterns, func, args) {
  let tabs = [];
  try { tabs = await chrome.tabs.query({ url: patterns }); }
  catch (e) { return { ok: false, error: "вкладки не перебрать: " + e.message }; }
  const alive = tabs.filter(t => t.id != null);
  if (!alive.length) return { ok: false, error: "нет открытой вкладки Wildberries", noTab: true };
  const rank = t => (t.active ? 0 : 0) + (t.discarded ? 4 : 0) + (t.status === "complete" ? 0 : 2) + (t.active ? -3 : 0);
  const order = [...alive].sort((a, b) => rank(a) - rank(b));
  const tried = [];
  for (const t of order) {
    try {
      const out = await chrome.scripting.executeScript({ target: { tabId: t.id }, world: "MAIN", func, args });
      const res = out && out[0] && out[0].result;
      if (res) return { ok: true, result: res, tab: t };
      tried.push(`${(t.url || "").slice(0, 45)}: пустой ответ`);
    } catch (e) {
      tried.push(`${(t.url || "").slice(0, 45)}: ${e.message}`);
    }
  }
  return { ok: false, error: `ни в одной из ${alive.length} вкладок WB: ${tried.join(" | ")}`, tried };
}

// Систематический сбор размеров: nmID из отчёта воронки → повтор в странице → в наш сервис.
async function collectSizes(tab, backend, cfg, funnelReport) {
  const nmIDs = nmIdsFromReport(funnelReport).slice(0, SIZES_MAX_NM);
  if (!nmIDs.length) return { ok: false, reason: "no-nmids" };
  let out;
  try {
    const r = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: collectSizesInPage, args: [SIZES_URL, SELLER_LK_URL, nmIDs, SIZES_DAYS] });
    out = r && r[0] && r[0].result;
  } catch (e) { return { ok: false, reason: "exec", error: e.message }; }
  if (!out || !out.ok) return { ok: false, reason: (out && out.error) || "page" };
  let saved = 0;
  for (const item of out.items || []) {
    try {
      const rr = await fetch(backend + "/api/ingest-sizes", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Ingest-Key": cfg.key },
        body: JSON.stringify({ key: cfg.key, cabinet: cfg.cabinet || "", url: SIZES_URL, req: { nmID: item.nmID, currentPeriod: { start: item.dt, end: item.dt } }, report: item.report })
      });
      const jj = await rr.json();
      if (jj && jj.ok) saved += (jj.saved || 0);
    } catch (_) {}
  }
  return { ok: true, reqs: (out.items || []).length, saved, nmids: nmIDs.length };
}

async function refresh(src) {
  const cfg = await chrome.storage.local.get(["backend", "key", "cabinet", "template"]);
  if (!cfg.key) { await note("нет ключа приёма — открой попап", true); return { ok: false, reason: "no-key" }; }
  if (!cfg.template) { await note("нет шаблона — открой «Воронку» в кабинете один раз", true); return { ok: false, reason: "no-template" }; }

  const got = await execInWbTab(["https://seller.wildberries.ru/*", "https://seller-content.wildberries.ru/*"], replayInPage, [cfg.template, SELLER_LK_URL]);
  if (!got.ok && got.noTab) { await note("нет открытой вкладки WB — фон ждёт", true); return { ok: false, reason: "no-tab" }; }
  if (!got.ok) { await note("не удалось выполнить " + got.error, true); return { ok: false, reason: "exec", error: got.error }; }
  const tab = got.tab;
  const res = got.result;
  if (!res || !res.ok) {
    // Пропуск в шаблоне устарел (вход в кабинет обновился) — лечится одним
    // заходом в «Воронку продаж»: плагин запомнит запрос заново.
    const stale = res && (res.status === 401 || res.status === 403 || /пустой ответ/.test(res.error || ""));
    await note("WB не ответил: " + ((res && res.error) || "?") + (stale ? " — откройте в кабинете «Аналитика › Воронка продаж» один раз" : ""), true);
    return { ok: false, reason: "wb", error: res && res.error };
  }

  const backend = (cfg.backend || DEFAULT_BACKEND).replace(/\/+$/, "");
  try {
    const r = await fetch(backend + "/api/ingest-views", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Ingest-Key": cfg.key },
      body: JSON.stringify({ key: cfg.key, cabinet: cfg.cabinet || "", url: cfg.template.url, req: res.usedBody, report: res.report })
    });
    const j = await r.json();
    let sizesNote = "";
    // Систематический сбор размеров той же живой сессией (nmID берём из отчёта воронки).
    try {
      const sz = await collectSizes(tab, backend, cfg, res.report);
      if (sz.ok) sizesNote = `; размеры: ${sz.saved} строк / ${sz.reqs} запр.`;
      else sizesNote = `; размеры: ${sz.reason || "?"}`;
    } catch (e) { sizesNote = "; размеры: " + e.message; }
    if (j && j.ok) await note(`✓ ${j.saved} товаров (${j.period || "?"}) — ${src}${sizesNote}`);
    else await note("сервис: " + JSON.stringify(j).slice(0, 90) + sizesNote, true);
    return { ok: !!(j && j.ok), result: j, sizes: sizesNote };
  } catch (e) { await note("отправка: " + e.message, true); return { ok: false, error: e.message }; }
}

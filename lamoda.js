// Отчёты Lamoda из личного кабинета: скачать и отдать сервису.
//
// Зачем плагин. Отчёта комиссионера и расшифровки услуг нет НИ В ОДНОМ методе
// API Lamoda (B2B API отдаёт заказы, остатки, возвраты и акции). Они лежат
// только в личном кабинете, за сессией продавца. Сервер туда не ходит, а
// браузер продавца — ходит; тем же способом плагин уже снимает витрину WB.
//
// ⚠ Адрес раздела НЕ ЗАШИТ. В этом проекте зашитый чужой адрес ломался дважды:
// витрина WB переехала с v2 на v4 (404 и «плагин сломался»), а документированный
// адрес раздела поддержки WB молча уводил на главную. Поэтому здесь: владелец
// вставляет ссылку из своей адресной строки, она запоминается, и разведчик
// показывает, что он на этой странице увидел, — прежде чем что-то качать.
//
// ⚠ Разрешение на домен запрашивается ПО КНОПКЕ (optional_host_permissions), а
// не выдаётся при установке: пока Lamoda не включена, плагин к ней не ходит.
//
// ⚠ Файлы качаются ИЗНУТРИ страницы кабинета, а не из воркера: запрос выпускает
// её собственный скрипт, поэтому сессия и заголовки настоящие. На этом же
// принципе построен обход карточек WB (см. «Историю факапов» 27.08).

const LAM_ALARM = "wbav-lamoda";
const LAM_PERIOD_MIN = 12 * 60;          // документы появляются раз в месяц — чаще незачем
const LAM_ORIGIN_MASK = "https://*.lamoda.ru/*";
// Насколько глубоко идти по месяцам и когда остановиться. Зашитая глубина
// всегда оказывается не той: было шесть месяцев — и февраль уже не попадал.
// Поэтому идём назад, пока месяцы дают документы, и останавливаемся после
// нескольких пустых подряд.
const LAM_MONTHS_MAX = 24;
const LAM_EMPTY_STOP = 3;
// Что берём из кабинета. Имя документа больше НЕ решает: белый список по имени
// (commission_agent_report + billing_reports) стоил нам августа — за незакрытый
// месяц в ЛК лежат только «Расшифровки ПП» (payment_order_details), они под
// список не подходили и молча пропускались, а месяц без единого документа в
// ОПиУ не появляется вовсе.
//
// Отсекаем по ФОРМАТУ — читать нечем ровно PDF и прочее не-табличное; что это
// за документ, определяет СЕРВЕР по содержимому (lamoda_reports.sniff), там уже
// есть разбор отчёта комиссионера, услуг, платёжки и акта сверки.
const LAM_FORMATS = ["xlsx", "zip"];
// Расшифровка услуг в «Менеджере файлов» лежит под машинным именем ТИПА
// экспорта; месяца там нет вовсе, его определяет сервис по содержимому файла.
const LAM_ARCHIVE_TYPE = "billing_monthly_partner_archive";
const LAM_ARCH_TRIES = 4;         // сколько раз перечитать список готовых
const LAM_ARCH_WAIT_MS = 15000;   // пауза между перечитываниями
const LAM_ARCH_MAX = 12;          // сколько архивов забрать за заход

const lamCfg = () => chrome.storage.local.get(["backend", "key", "lamUrl", "lamOn", "lamLast"]);
const lamSet = o => chrome.storage.local.set(o);
const lamBackend = c => (c.backend || DEFAULT_BACKEND).replace(/\/+$/, "");

function lamOrigin(url) {
  try { return new URL(String(url)).origin; } catch (_) { return ""; }
}

// Разрешение на домен ЛК фоновый воркер только ПРОВЕРЯЕТ. Запросить его
// отсюда нельзя: chrome.permissions.request работает лишь во время
// пользовательского жеста, а у воркера жеста нет — Chrome отвечает «This
// function must be called during a user gesture». Поэтому спрашивает попап, в
// обработчике клика, а сюда мы приходим уже с выданным доступом.
async function lamHasGrant(url) {
  const origin = lamOrigin(url);
  if (!origin) throw new Error("это не похоже на ссылку: " + url);
  const has = await chrome.permissions.contains({ origins: [origin + "/*"] });
  if (!has) throw new Error("доступ к " + origin + " не выдан — нажмите «Сохранить адрес» и подтвердите запрос браузера");
  return { origin, granted: true };
}

// Одна фоновая вкладка на весь заход: открыли раздел — и дальше всё делаем
// ВНУТРИ неё. Переходить по ссылке на файл нельзя: браузер начнёт скачивание, а
// не покажет страницу, и скрипту негде выполниться. Поэтому и список, и сами
// файлы читает скрипт страницы, у которого сессия и заголовки настоящие.
async function lamSession(url, run) {
  const tab = await chrome.tabs.create({ url, active: false });
  const on = (id, fn, arg, opt) => chrome.scripting.executeScript(Object.assign(
    { target: { tabId: id }, func: fn, args: arg === undefined ? [] : [arg] }, opt || {}))
    .then(r => r && r[0] && r[0].result);
  try {
    // Слушателя запросов ставим СРАЗУ и в мире самой страницы: список документов
    // она тянет своим XHR, и его адрес — прямой путь к файлам, без кликов по
    // меню. Тем же приёмом читается воронка WB (interceptor.js).
    await on(tab.id, LAM_TAP_JS, undefined, { world: "MAIN", injectImmediately: true }).catch(() => {});
    // Кабинет — SPA: меню и кнопки есть сразу, а список документов подгружается
    // позже. Ждать «страница загрузилась» бесполезно — это условие выполняется
    // мгновенно за счёт навигации, и первый живой прогон 29.08 прочитал пустой
    // экран. Ждём ПОЯВЛЕНИЯ САМОГО СПИСКА: строк с датой вида 21.08.26.
    const t0 = Date.now();
    let waited = 0, appeared = false;
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 1000));
      waited = Date.now() - t0;
      appeared = await on(tab.id, () => {
        const t = (document.body.innerText || "");
        return (t.match(/\b\d{2}\.\d{2}\.\d{2,4}\b/g) || []).length >= 3;
      }).catch(() => false);
      if (appeared) break;
    }
    const xhr = await on(tab.id, LAM_TAP_READ, undefined, { world: "MAIN" }).catch(() => []);
    return await run(x => on(tab.id, x.fn, x.arg, x.opt), { waited, appeared, xhr });
  } finally {
    try { await chrome.tabs.remove(tab.id); } catch (_) {}
  }
}

// Слушатель запросов страницы. Ставится в мире MAIN до отрисовки списка: иначе
// патч ляжет на наш изолированный fetch, а не на тот, которым ходит сайт.
function LAM_TAP_JS() {
  if (window.__lamTap) return true;
  window.__lamTap = [];
  const WANT = /jsonrpc|document|export|file|download/i;
  const cut = (x, n) => String(x == null ? "" : x).slice(0, n);
  // Заголовки записываем БЕЗ значений секретов: этот разбор человек пересылает
  // в переписку, и токен из него утёк бы вместе со скриншотом.
  const heads = h => {
    const o = {};
    try { new Headers(h || {}).forEach((v, k) => { o[k] = /authorization|cookie|token|key/i.test(k) ? "<есть, не печатаем>" : cut(v, 80); }); } catch (_) {}
    return o;
  };
  const rec = e => { if (window.__lamTap.length < 40) window.__lamTap.push(e); return e; };
  // Настоящие заголовки держим ОТДЕЛЬНО от разбора: кабинет ходит в свой
  // JSON-RPC с токеном Keycloak, и без него повтор получает 50401 Unauthorized
  // (ровно тот же отказ, что ловится при ручном скачивании). В __lamTap идут
  // затёртые значения — этот текст человек пересылает в переписку; в __lamAuth
  // настоящие, и наружу они не выходят никогда.
  const keep = (url, method, h) => {
    try {
      const o = {};
      new Headers(h || {}).forEach((v, k) => { o[k] = v; });
      if (o.authorization || o.Authorization) window.__lamAuth = { url: String(url), method: method || "POST", headers: o };
    } catch (_) {}
  };

  const of = window.fetch;
  window.fetch = function (i, init) {
    const url = typeof i === "string" ? i : (i && i.url) || "";
    const p = of.apply(this, arguments);
    if (WANT.test(url)) {
      const e = rec({
        url: cut(url, 300),
        method: (init && init.method) || (i && i.method) || "GET",
        body: init && typeof init.body === "string" ? cut(init.body, 600) : "",
        headers: heads((init && init.headers) || (i && i.headers))
      });
      keep(url, e.method, (init && init.headers) || (i && i.headers));
      try { p.then(r => { e.status = r.status; return r.clone().text().then(t => { e.resp = cut(t, 2000); }); }).catch(() => {}); } catch (_) {}
    }
    return p;
  };

  const oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
  const oh = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    if (this.__lam) (this.__lam.hdr = this.__lam.hdr || {})[k] = v;
    return oh.apply(this, arguments);
  };
  XMLHttpRequest.prototype.open = function (m, u) { this.__lam = { url: cut(u, 300), method: m }; return oo.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (b) {
    if (this.__lam && WANT.test(this.__lam.url)) {
      const e = rec({ url: this.__lam.url, method: this.__lam.method, body: typeof b === "string" ? cut(b, 600) : "", headers: heads(this.__lam.hdr) });
      keep(this.__lam.url, this.__lam.method, this.__lam.hdr);
      this.addEventListener("load", () => { e.status = this.status; e.resp = cut(this.responseText, 2000); });
    }
    return os.apply(this, arguments);
  };
  return true;
}

function LAM_TAP_READ() { return (window.__lamTap || []).slice(0, 60); }

// Список документов за месяц — ЗАПРОСОМ, а не разбором таблицы. Кабинет ходит
// в свой JSON-RPC:
//   POST /jsonrpc/v1/documents.list
//   {"method":"v1.documents.list","params":{seller_id,year,month,page,page_size}}
// и отдаёт по документу: title, document_type, amount, generation_date, format
// и ГОТОВУЮ ссылку download_uri. Поэтому ни листать месяцы, ни жать «⋮ →
// Скачать» не нужно: в строке таблицы ссылок нет вовсе, а тут они есть.
//
// seller_id берём из ПОЙМАННОГО запроса страницы, а не из настроек: он у
// каждого кабинета свой, и зашивать его — значит сломаться на втором клиенте.
async function LAM_LIST_JS(arg) {
  const tap = window.__lamTap || [];
  const mine = tap.filter(e => /documents\.list/i.test(e.url));
  let url = mine.length ? mine[mine.length - 1].url : "/jsonrpc/v1/documents.list";
  let seller = 0;
  for (const e of mine.concat(tap)) {
    const m = String(e.body || "").match(/"seller_id"\s*:\s*(\d+)/)
      || String(e.resp || "").match(/"partner_id"\s*:\s*(\d+)/);
    if (m) { seller = Number(m[1]); break; }
  }
  if (!seller) return { error: "не удалось узнать seller_id: страница не сходила ни в один известный метод" };
  const auth = window.__lamAuth;
  if (!auth) return { error: "не поймали заголовки запроса кабинета — без токена кабинет отвечает 50401 Unauthorized. Обновите страницу раздела и повторите." };
  // Ключи заголовков приводим к НИЖНЕМУ регистру перед слиянием. Иначе
  // пойманный «content-type» и добавленный «Content-Type» попадают в Headers
  // как два разных ключа, браузер склеивает их через запятую, и кабинет
  // отвечает 50400 «parse media type: unexpected content after media subtype».
  const H = {};
  for (const k of Object.keys(auth.headers || {})) H[String(k).toLowerCase()] = auth.headers[k];
  H["content-type"] = "application/json";
  // Заголовки, которые браузер ставит сам; чужие значения тут только мешают.
  for (const k of ["content-length", "host", "origin", "referer", "accept-encoding"]) delete H[k];

  // Куда идти. Разведчик спрашивает один конкретный месяц (arg.months), а забор
  // идёт ВГЛУБЬ САМ: сколько месяцев в кабинете — знает только кабинет, и
  // зашитое число всегда оказывается не тем (было шесть, а февраль уже не
  // попадал). Останавливаемся после нескольких пустых месяцев подряд.
  const maxMonths = (arg && arg.maxMonths) || 24;
  const stopAfterEmpty = (arg && arg.stopAfterEmpty) || 3;
  const fixed = (arg && arg.months) || null;
  const now = new Date();
  const seq = [];
  if (fixed) seq.push(...fixed);
  else for (let i = 0; i < maxMonths; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    seq.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }

  const docs = [], errors = [], months = [];
  let empty = 0;
  for (const ym of seq) {
    if (!fixed && empty >= stopAfterEmpty) break;
    months.push(ym);
    const before = docs.length;
    const [y, mo] = String(ym).split("-").map(Number);
    let page = 1, pages = 1;
    while (page <= pages && page <= 10) {
      let j = null, st = 0;
      try {
        const r = await fetch(url, {
          method: "POST", credentials: "include", headers: H,
          body: JSON.stringify({
            // id обязан быть UUID: кабинет проверяет длину («id: string: len 15
            // less than minimum 36»), а «время-страница» короче.
            jsonrpc: "2.0", id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()).padEnd(36, "0")),
            method: "v1.documents.list",
            params: { seller_id: seller, year: y, month: mo, page, page_size: 50 }
          })
        });
        st = r.status;
        j = await r.json();
      } catch (e) { errors.push(`${ym}: ${String((e && e.message) || e)}`); break; }
      if (!j || !j.result) { errors.push(`${ym}: HTTP ${st} ${JSON.stringify((j && j.error) || "").slice(0, 200)}`); break; }
      for (const d of j.result.documents || []) docs.push({ ym, ...d });
      pages = Number((j.result.pagination || {}).total_pages) || 1;
      page++;
    }
    if (docs.length === before) empty++; else empty = 0;
  }
  return { seller, url, docs, errors, months };
}

// Файл по download_uri. Тоже изнутри страницы: адрес относительный и требует
// той же сессии.
async function LAM_GET_JS(uri) {
  try {
    // Файл лежит за тем же JSON-RPC и требует того же токена: без него в
    // ответ приезжает 50 байт {"error":{"code":50401}} под именем .xlsx —
    // ровно то, что владелец однажды скачал руками.
    const a = window.__lamAuth;
    const h = {};
    for (const k of Object.keys((a && a.headers) || {})) h[String(k).toLowerCase()] = a.headers[k];
    // У файла тела нет — content-type здесь только сбивает разбор на стороне ЛК.
    for (const k of ["content-type", "content-length", "host", "origin", "referer", "accept-encoding"]) delete h[k];
    const r = await fetch(uri, { credentials: "include", headers: h });
    if (!r.ok) return { ok: false, status: r.status, text: (await r.text().catch(() => "")).slice(0, 200) };
    const u = new Uint8Array(await r.arrayBuffer());
    let s = "";
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
    return { ok: true, size: u.length, b64: btoa(s) };
  } catch (e) {
    return { ok: false, status: 0, text: String((e && e.message) || e) };
  }
}

// Что в меню строки. Скачивание в этом ЛК висит НЕ на ссылке: у строк нет ни
// одного <a>, только кнопка «⋮» (mdi-dots-vertical). Открываем меню у первой
// строки и смотрим, что там — пункты, их теги и адреса.
async function LAM_MENU_JS() {
  const txt = el => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
  const rows = [...document.querySelectorAll("tbody tr")];
  if (!rows.length) return { error: "строк в таблице нет" };
  const btn = rows[0].querySelector("button,[role=button],.v-icon,[class*=dots]");
  if (!btn) return { error: "в строке нет кнопки меню" };
  btn.click();
  await new Promise(r => setTimeout(r, 1200));
  const items = [], seen = new Set();
  for (const el of document.querySelectorAll("[role=menuitem],[role=option],.v-list-item,[class*=menu] a,[class*=menu] button,[class*=overlay] a,[class*=overlay] button")) {
    const t = txt(el);
    if (!t || t.length > 80 || seen.has(t)) continue;
    seen.add(t);
    const a = el.tagName === "A" ? el : el.querySelector("a[href]");
    items.push({ text: t, tag: el.tagName, cls: String(el.className || "").slice(0, 60), href: a ? String(a.href).slice(0, 250) : "" });
    if (items.length >= 20) break;
  }
  return { items, overlays: document.querySelectorAll("[class*=overlay],[role=menu]").length };
}

// Чем управляется список: месяц, страницы, «Экспорт». Без этого до июля не
// добраться — список показывает ОДИН месяц (у нас «Август 2026», записей 3).
function LAM_CONTROLS_JS() {
  const txt = el => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
  const cut = (x, n) => String(x || "").slice(0, n);
  const MON = /(январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр)\w*\s+20\d\d/i;
  const out = { selects: [], inputs: [], monthish: [] };
  for (const el of document.querySelectorAll("select")) {
    out.selects.push({ name: el.name || el.id || cut(el.className, 40), value: cut(el.value, 40), options: [...el.options].slice(0, 14).map(o => cut(o.text, 30)) });
  }
  for (const el of document.querySelectorAll("input")) {
    out.inputs.push({ type: el.type, name: el.name || el.id || "", value: cut(el.value, 40), ph: cut(el.placeholder, 40), cls: cut(el.className, 50) });
    if (out.inputs.length >= 12) break;
  }
  for (const el of document.querySelectorAll("button,[role=button],[role=combobox],div,span")) {
    const t = txt(el);
    if (!MON.test(t) || t.length > 40 || el.children.length) continue;
    if (out.monthish.some(m => m.text === t)) continue;
    out.monthish.push({ text: t, tag: el.tagName, cls: cut(el.className, 60) });
    if (out.monthish.length >= 6) break;
  }
  return out;
}

// Список ГОТОВЫХ файлов — то, что кабинет показывает в «Менеджере файлов».
// Поймано нажатием «Скачать» в самой панели (30.08.2026): она ходит в
//   POST /jsonrpc/v2/exports.list   {seller_id, page, limit}
// и отдаёт по файлу: тип (у расшифровки услуг — billing_monthly_partner_archive),
// статус и ГОТОВУЮ ссылку /jsonrpc/v1/file/download?uuid=…
//
// ⚠ Это ВТОРАЯ версия метода. У v1 свой список — старые выгрузки заказов и
// номенклатуры, наших архивов в нём нет вовсе; перебор адресов по v1 поэтому и
// не находил ничего. Молча подставлять v1 нельзя: это другой список под тем же
// названием.
async function LAM_EXPORTS_JS(arg) {
  const auth = window.__lamAuth;
  if (!auth) return { error: "не поймали заголовки запроса кабинета" };
  const seller = arg && arg.seller;
  if (!seller) return { error: "не знаем seller_id" };
  const H = {};
  for (const k of Object.keys(auth.headers || {})) H[String(k).toLowerCase()] = auth.headers[k];
  H["content-type"] = "application/json";
  for (const k of ["content-length", "host", "origin", "referer", "accept-encoding"]) delete H[k];

  const want = (arg && arg.type) || "";
  const maxPages = (arg && arg.maxPages) || 3;
  const limit = (arg && arg.limit) || 50;
  const items = [], errors = [];
  let pages = 1;
  for (let page = 1; page <= pages && page <= maxPages; page++) {
    let j = null, st = 0;
    try {
      const r = await fetch("/jsonrpc/v2/exports.list", {
        method: "POST", credentials: "include", headers: H,
        body: JSON.stringify({
          jsonrpc: "2.0", id: crypto.randomUUID(), method: "v2.exports.list",
          params: { seller_id: seller, page, limit }
        })
      });
      st = r.status; j = await r.json();
    } catch (e) { errors.push(String((e && e.message) || e)); break; }
    if (!j || !j.result) { errors.push(`HTTP ${st} ${JSON.stringify((j && j.error) || "").slice(0, 200)}`); break; }
    pages = Number(j.result.pages) || 1;
    for (const x of j.result.exports || []) {
      const e = x.export || {}, pr = x.params || {};
      if (want && String(pr.type || "") !== want) continue;
      items.push({
        id: e.id, status: e.status, createdAt: e.createdAt,
        type: pr.type, format: pr.format,
        href: (((x.links || {}).download) || {}).href || ""
      });
    }
  }
  return { items, errors, pages };
}

// Заказать формирование архива расшифровки услуг. Вызов пойман на живом
// кабинете (29.08.2026), поэтому кликать по «⋮ → Скачать» больше не нужно:
//   POST /jsonrpc/v1/archive-requests/add
//   {"method":"v1.archive-requests.add","params":{seller_id,user_id,
//     report_period:{from:"2026-07-01",to:"2026-07-31"}}}
//   → {"id":"01a04efd-…","status":"pending"}
// Файл готовится не мгновенно: ответ приходит со статусом pending, поэтому
// после заказа ждём и перечитываем documents.list — там у billing_reports
// должен появиться download_uri.
async function LAM_ARCHIVE_JS(arg) {
  const tap = window.__lamTap || [];
  const auth = window.__lamAuth;
  if (!auth) return { error: "не поймали заголовки запроса кабинета — обновите страницу раздела и повторите" };
  const H = {};
  for (const k of Object.keys(auth.headers || {})) H[String(k).toLowerCase()] = auth.headers[k];
  H["content-type"] = "application/json";
  for (const k of ["content-length", "host", "origin", "referer", "accept-encoding"]) delete H[k];

  let seller = 0;
  for (const e of tap) {
    const m = String(e.body || "").match(/"seller_id"\s*:\s*(\d+)/) || String(e.resp || "").match(/"partner_id"\s*:\s*(\d+)/);
    if (m) { seller = Number(m[1]); break; }
  }
  if (!seller) return { error: "не удалось узнать seller_id" };

  const call = async (path, method, params) => {
    try {
      const r = await fetch(path, {
        method: "POST", credentials: "include", headers: H,
        body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params })
      });
      const t = await r.text();
      let j = null; try { j = JSON.parse(t); } catch (_) {}
      return { status: r.status, json: j, text: t.slice(0, 600) };
    } catch (e) { return { status: 0, text: String((e && e.message) || e) }; }
  };

  const asked = [];
  for (const ym of (arg && arg.months) || []) {
    const [y, mo] = String(ym).split("-").map(Number);
    const from = `${ym}-01`;
    const to = new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10);
    const r = await call("/jsonrpc/v1/archive-requests/add", "v1.archive-requests.add", {
      seller_id: seller, user_id: seller, report_period: { from, to }
    });
    const res = r.json && r.json.result;
    asked.push({
      ym, from, to, status: r.status,
      state: res ? res.status : "", id: res ? res.id : "",
      error: r.json && r.json.error ? JSON.stringify(r.json.error).slice(0, 200) : (res ? "" : r.text)
    });
  }
  return { seller, asked };
}

// ── Расшифровка услуг: файла нет, кабинет предлагает его сформировать ───────
// В documents.list у billing_reports нет download_uri, зато стоит
// can_request:true. Значит есть отдельный вызов «сформировать», и его надо не
// угадать, а ПОЙМАТЬ: нажимаем в кабинете ровно то, что нажал бы человек, и
// смотрим, каким запросом это обернулось.

// Шаг назад по месяцам. Первый заход искал кнопку «Previous Page» — оказалось,
// это ПАГИНАЦИЯ таблицы (в августе одна страница, поэтому кнопка недоступна).
// Месяц переключают стрелки рядом с подписью «Август 2026»: у них нет ни
// текста, ни aria-label, только иконки chevron-left/right, которые страница
// подгружает с iconify. Поэтому ищем их ГЕОМЕТРИЧЕСКИ — кликабельный сосед
// левее подписи.
async function LAM_PREV_JS(arg) {
  const txt = el => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
  const MON = ["январ", "феврал", "март", "апрел", "ма", "июн", "июл", "август", "сентябр", "октябр", "ноябр", "декабр"];
  const RE = /(январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр)\w*\s+(20\d\d)/i;
  const findLabel = () => [...document.querySelectorAll("span,div,h1,h2,h3,p")]
    .find(el => !el.children.length && RE.test(txt(el)) && txt(el).length <= 30);
  // Номер месяца из подписи — чтобы проверить, что шагнули НАЗАД, а не вперёд.
  const num = t => {
    const m = RE.exec(String(t || ""));
    if (!m) return null;
    const i = MON.findIndex(x => m[1].toLowerCase().startsWith(x));
    return i < 0 ? null : Number(m[2]) * 12 + i;
  };
  const cls = e => String(e.className && e.className.baseVal !== undefined ? e.className.baseVal : e.className || "");
  const off = e => e.disabled || /disabled/i.test(cls(e)) || e.getAttribute("aria-disabled") === "true";

  const steps = Math.max(1, Math.min(Number((arg && arg.steps) || 1), 12));
  const trail = [];
  let seen = [], how = "";
  for (let i = 0; i < steps; i++) {
    const label = findLabel();
    if (!label) return { error: "подпись месяца не нашлась", trail };
    const before = txt(label), nBefore = num(before);

    // Стрелки переключения месяца. В этом кабинете они СПРАВА от подписи и
    // нарисованы <img> с классом …month-year-filter__icon — ни текста, ни
    // aria-label, ни inline-svg. Поэтому ищем кнопки, внутри которых лежит
    // такая иконка, и берём ЛЕВУЮ из них: назад — всегда левая, а правая
    // (вперёд) у текущего месяца выключена.
    let arrows = [...document.querySelectorAll("button,[role=button]")]
      .filter(b => b.querySelector("[class*=month-year-filter__icon],[class*=chevron],[class*=arrow]"));
    how = "по иконке фильтра месяца";
    if (!arrows.length) {
      // Запасной путь: любые кнопки рядом с подписью.
      let box = label.parentElement;
      for (let up = 0; up < 5 && box && !arrows.length; up++) {
        arrows = [...box.querySelectorAll("button,[role=button]")].filter(b => !RE.test(txt(b)));
        box = box.parentElement;
      }
      how = "по соседству с подписью";
    }
    arrows = arrows.map(e => ({ e, r: e.getBoundingClientRect() })).filter(x => x.r.width > 0)
      .sort((a, b) => a.r.left - b.r.left);
    seen = arrows.slice(0, 8).map(x => ({ tag: x.e.tagName, cls: cls(x.e).slice(0, 50), x: Math.round(x.r.left), off: off(x.e) }));
    const back = arrows.find(x => !off(x.e));
    if (!back) return { error: "кнопок переключения месяца не нашлось (или все выключены)", candidates: seen, trail };

    back.e.click();
    await new Promise(r => setTimeout(r, 2500));
    const l2 = findLabel(), after = l2 ? txt(l2) : "?", nAfter = num(after);
    trail.push({ before, after, moved: before !== after, how });
    if (before === after) return { error: `месяц не сменился (остался «${before}»)`, candidates: seen, trail };
    // Ушли ВПЕРЁД — значит нажали правую стрелку: это надо увидеть, а не
    // молча разбирать чужой месяц.
    if (nBefore != null && nAfter != null && nAfter > nBefore) {
      return { error: `шагнули ВПЕРЁД (${before} → ${after}) — нажали не ту стрелку`, candidates: seen, trail };
    }
  }
  const l = findLabel();
  return {
    month: l ? txt(l) : "", candidates: seen, trail, how,
    rows: [...document.querySelectorAll("tbody tr")].map(tr => txt(tr).slice(0, 160))
  };
}

// Нажать «Скачать» у строки-архива и записать, каким запросом это обернулось.
// Строку ищем по формату ZIP: расшифровка услуг — единственный архив в списке,
// а её русское название нам пока неизвестно и угадывать его незачем.
async function LAM_ASK_JS() {
  const txt = el => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
  const rows = [...document.querySelectorAll("tbody tr")];
  const row = rows.find(tr => /\bZIP\b/i.test(txt(tr)));
  if (!row) return { error: "строки с архивом (ZIP) на этой странице нет", rows: rows.map(tr => txt(tr).slice(0, 120)) };
  const btn = row.querySelector("button,[role=button],.v-icon,[class*=dots]");
  if (!btn) return { error: "в строке нет кнопки меню", row: txt(row).slice(0, 160) };
  btn.click();
  await new Promise(r => setTimeout(r, 1200));
  const items = [...document.querySelectorAll("[role=menuitem],.v-list-item,[class*=overlay] *,[class*=menu] *")]
    .filter(e => !e.children.length && /скач|запрос|сформир|download/i.test(txt(e)));
  if (!items.length) return { error: "в меню нет пункта скачивания/запроса", row: txt(row).slice(0, 160) };
  const before = (window.__lamTap || []).length;
  items[0].click();
  await new Promise(r => setTimeout(r, 4000));
  return {
    row: txt(row).slice(0, 160), clicked: txt(items[0]),
    calls: (window.__lamTap || []).slice(before).map(e => ({
      url: e.url, method: e.method, body: e.body, status: e.status, resp: String(e.resp || "").slice(0, 800)
    }))
  };
}

// ── Разведчик: что вообще на этой странице ───────────────────────────────────
// Ничего не качает. Показывает СТРУКТУРУ: адрес, куда нас привело (если увело —
// увидим), заголовки таблицы, первые строки как есть, все ссылки и кнопки.
// Раньше он искал только знакомые названия документов и на чужих названиях
// печатал «не нашлось» — то есть отвечал «документов нет» там, где на самом
// деле «мы не знаем, как они называются». Это разные диагнозы.
function LAM_PROBE_JS() {
  const txt = el => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
  const cut = (x, n) => String(x || "").slice(0, n);
  const DATE = /\b\d{2}\.\d{2}\.\d{2,4}\b/;
  const sig = el => el.tagName + (typeof el.className === "string" && el.className
    ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "");

  // Список ищем НЕ по разметке (table/li — их может не быть вовсе), а по
  // повторяемости: контейнер, у которого много детей одного вида и в них даты.
  // Так находится любая вёрстка, а не только та, которую мы угадали.
  let best = null;
  for (const el of document.querySelectorAll("body *")) {
    const kids = [...el.children];
    if (kids.length < 3 || kids.length > 200) continue;
    const groups = {};
    for (const k of kids) groups[sig(k)] = (groups[sig(k)] || 0) + 1;
    const top = Object.entries(groups).sort((a, b) => b[1] - a[1])[0];
    if (!top || top[1] < 3) continue;
    const same = kids.filter(k => sig(k) === top[0]);
    const withDate = same.filter(k => DATE.test(txt(k))).length;
    if (!withDate) continue;
    const score = withDate * 100 + same.length;
    if (best && score <= best.score) continue;
    best = {
      score, container: sig(el), childSig: top[0], count: same.length, withDate,
      sample: same.slice(0, 6).map(k => ({
        text: cut(txt(k), 220),
        cells: [...k.children].map(c => cut(txt(c), 60)).filter(Boolean).slice(0, 12),
        links: [...k.querySelectorAll("a[href]")].map(a => ({ text: cut(txt(a), 40), href: cut(a.href, 220), download: a.hasAttribute("download") })),
        buttons: [...k.querySelectorAll("button,[role=button]")].map(b => cut(txt(b) || b.getAttribute("aria-label") || b.className, 50))
      }))
    };
  }

  let shadows = 0;
  for (const el of document.querySelectorAll("*")) if (el.shadowRoot) shadows++;

  const links = [...document.querySelectorAll("a[href]")].slice(0, 40)
    .map(a => ({ text: cut(txt(a), 60), href: cut(a.href, 220), download: a.hasAttribute("download") }));
  const buttons = [...document.querySelectorAll("button,[role=button]")].slice(0, 40)
    .map(b => cut(txt(b) || b.getAttribute("aria-label") || "", 60)).filter(Boolean);

  return {
    url: location.href, title: cut(document.title, 120),
    bodyHead: cut(txt(document.body), 2500),
    list: best, links, buttons,
    anchors: document.querySelectorAll("a[href]").length,
    buttonCount: document.querySelectorAll("button,[role=button]").length,
    iframes: document.querySelectorAll("iframe").length,
    shadows,
    dates: (txt(document.body).match(/\b\d{2}\.\d{2}\.\d{2,4}\b/g) || []).length
  };
}

async function lamProbe() {
  const c = await lamCfg();
  const url = String(c.lamUrl || "").trim();
  if (!url) throw new Error("не задан адрес раздела документов Lamoda");
  await lamHasGrant(url);
  const r = await lamSession(url, async (run, w) => {
    const base = await run({ fn: LAM_PROBE_JS });
    const controls = await run({ fn: LAM_CONTROLS_JS }).catch(() => null);
    // Меню открываем ПОСЛЕДНИМ: клик меняет состояние страницы, и разбор
    // структуры после него был бы уже про другое.
    // Пробный запрос делаем ТОЙ ЖЕ функцией, что и забор: отдельная копия
    // разъезжается — её вариант как раз остался без токена и отвечал 50401.
    const now = new Date();
    const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    const rpc = await run({ fn: LAM_LIST_JS, arg: { months: [ym] }, opt: { world: "MAIN" } })
      .catch(e => ({ error: String((e && e.message) || e) }));
    // Меню открываем ПОСЛЕДНИМ: клик меняет состояние страницы.
    const menu = await run({ fn: LAM_MENU_JS }).catch(e => ({ error: String((e && e.message) || e) }));
    return { ...base, controls, menu, rpc, waited: w.waited, appeared: w.appeared, xhr: w.xhr };
  });
  if (!r) throw new Error("страница не ответила — возможно, кабинет не открыт или требует входа");
  // Проверяем, ТУ ЛИ страницу показали: увели на вход или на главную — это не
  // «документов нет». То же правило, что в разделе «Поддержка WB».
  const looksAuth = /вход|log ?in|авториз/i.test(r.title + " " + r.bodyHead);
  return { ...r, wanted: url, sameUrl: lamOrigin(r.url) === lamOrigin(url), looksAuth };
}

// Разбор одного шага: перейти на предыдущий месяц и нажать «Скачать» у архива.
// Это ДЕЙСТВИЕ в кабинете — оно просит Lamoda сформировать вашу же расшифровку
// услуг. Ничего не удаляет и не отправляет наружу, но нажимает кнопку, поэтому
// живёт отдельной кнопкой с предупреждением, а не внутри обычного забора.
async function lamAskServices() {
  const c = await lamCfg();
  const url = String(c.lamUrl || "").trim();
  if (!url) throw new Error("не задан адрес раздела документов Lamoda");
  await lamHasGrant(url);
  return await lamSession(url, async (run, w) => {
    // Расшифровка услуг за июль лежит в июле, а открывается август: шагаем назад.
    const prev = await run({ fn: LAM_PREV_JS, arg: { steps: 1 } });
    const ask = await run({ fn: LAM_ASK_JS, opt: { world: "MAIN" } });
    return { waited: w.waited, appeared: w.appeared, prev, ask };
  });
}

// ── Скачивание ───────────────────────────────────────────────────────────────
// Ищем строки нужных документов и берём из них ссылку на файл. Что нашли и что
// не нашли — возвращаем целиком: молча скачать «что-то похожее» нельзя.
function LAM_GRAB_JS() {
  const txt = el => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
  const FILE = /\.(xlsx|xls|zip)(\?|$)/i;
  const RE = { commissioner: /отч[её]т комиссионера/i, services: /расшифровк\w* услуг/i };
  const out = { found: [], seen: [] };
  const rows = [];
  for (const el of document.querySelectorAll("tr,li,div")) {
    const t = txt(el);
    if (t.length < 8 || t.length > 300) continue;
    if (!RE.commissioner.test(t) && !RE.services.test(t)) continue;
    if (rows.some(r => r.t.includes(t) || t.includes(r.t))) continue;
    rows.push({ el, t });
  }
  for (const { el, t } of rows) {
    const kind = RE.commissioner.test(t) ? "commissioner" : "services";
    const a = [...el.querySelectorAll("a[href]")].find(x => FILE.test(x.getAttribute("href") || "")) ||
              [...el.querySelectorAll("a[href]")].find(x => /скач|загруз|download/i.test(txt(x)));
    out.seen.push({ kind, text: t.slice(0, 160), hasLink: !!a });
    if (!a) continue;
    out.found.push({ kind, text: t.slice(0, 160), href: a.href });
  }
  return out;
}

// Скачивание ФАЙЛА — запросом ИЗ страницы списка (тот же origin, живая сессия).
// Возвращает base64: через границу executeScript бинарь не пройдёт.
async function LAM_FETCH_JS(href) {
  try {
    const r = await fetch(href, { credentials: "include" });
    if (!r.ok) return { ok: false, status: r.status, text: (await r.text().catch(() => "")).slice(0, 200) };
    const u = new Uint8Array(await r.arrayBuffer());
    let s = "";
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
    return { ok: true, size: u.length, type: r.headers.get("content-type") || "", b64: btoa(s) };
  } catch (e) {
    return { ok: false, status: 0, text: String((e && e.message) || e) };
  }
}

// Забрать документы и отдать сервису. Месяцы, которые у сервиса уже есть,
// пропускаем: список документов в ЛК длинный, а качать одно и то же незачем.
async function lamPull() {
  const c = await lamCfg();
  const url = String(c.lamUrl || "").trim();
  if (!url) throw new Error("не задан адрес раздела документов Lamoda");
  if (!c.key) throw new Error("нет ключа приёма — откройте попап и вставьте ключ");
  await lamHasGrant(url);

  const store = await chrome.storage.local.get(["lamSent"]);
  const sentBefore = new Set(store.lamSent || []);

  const out = { months: [], docs: [], sent: [], skipped: [], errors: [], have: [] };
  try {
    const r = await fetch(`${lamBackend(c)}/api/ext/lamoda-months`, { headers: { "X-Ingest-Key": c.key } });
    const j = await r.json();
    if (j && j.ok) out.have = j.months || [];
  } catch (_) {}

  await lamSession(url, async (run, w) => {
    out.waited = w.waited; out.appeared = w.appeared;
    const list = await run({ fn: LAM_LIST_JS, arg: { maxMonths: LAM_MONTHS_MAX, stopAfterEmpty: LAM_EMPTY_STOP }, opt: { world: "MAIN" } });
    if (!list) throw new Error("страница не ответила");
    if (list.error) throw new Error(list.error);
    out.seller = list.seller;
    out.months = list.months || [];
    out.errors.push(...(list.errors || []));
    // Показываем ВСЁ, что кабинет отдал, а не только отправленное: иначе
    // «отправлено 0» неотличимо от «документов нет».
    out.docs = (list.docs || []).map(d => ({
      ym: d.ym, title: d.title, type: d.document_type, amount: d.amount,
      date: d.generation_date, format: d.format, uuid: lamUuid(d.download_uri),
      canRequest: d.can_request === true, hasFile: !!d.download_uri
    }));

    // Расшифровка услуг лежит в кабинете БЕЗ файла: его надо заказать. Делаем
    // это ДО скачивания, чтобы за один заход и заказать, и (если успеет)
    // забрать. Заказываем только те месяцы, где файла нет, — повторный заказ
    // уже готового архива кабинету незачем.
    const needArchive = (list.docs || [])
      .filter(d => d.title === "billing_reports" && !d.download_uri && d.can_request === true)
      .map(d => d.ym);
    if (needArchive.length) {
      const ar = await run({ fn: LAM_ARCHIVE_JS, arg: { months: needArchive }, opt: { world: "MAIN" } });
      out.archives = ar && ar.asked ? ar.asked : [];
      if (ar && ar.error) out.errors.push("заказ расшифровки услуг: " + ar.error);
      // Готовый архив в documents.list не появляется НИКОГДА: download_uri
      // там остаётся null, сколько ни жди. Он попадает в «Менеджер файлов»,
      // а тот читает список отдельным методом (LAM_EXPORTS_JS). Ждём его
      // там, а не в документах.
      if ((out.archives || []).some(a => a.state)) {
        for (let t = 0; t < LAM_ARCH_TRIES && !(out.archReady || []).length; t++) {
          await new Promise(r2 => setTimeout(r2, LAM_ARCH_WAIT_MS));
          const ex = await run({ fn: LAM_EXPORTS_JS, arg: { seller: out.seller, type: LAM_ARCHIVE_TYPE }, opt: { world: "MAIN" } });
          if (!ex || ex.error) { out.errors.push("список готовых файлов: " + ((ex && ex.error) || "страница не ответила")); break; }
          out.errors.push(...(ex.errors || []).map(e => "экспорты: " + e));
          out.archReady = (ex.items || []).filter(x => x.status === "done" && x.href);
        }
      }
    }

    // Готовые архивы забираем ВСЕГДА, а не только вслед за своим заказом: в
    // панели лежат и те, что заказаны прошлыми заходами, — месяцы, за которые
    // сегодня заказывать уже нечего.
    if (!out.archReady) {
      const ex = await run({ fn: LAM_EXPORTS_JS, arg: { seller: out.seller, type: LAM_ARCHIVE_TYPE }, opt: { world: "MAIN" } });
      if (ex && ex.error) out.errors.push("список готовых файлов: " + ex.error);
      else out.errors.push(...((ex && ex.errors) || []).map(e => "экспорты: " + e));
      out.archReady = ((ex && ex.items) || []).filter(x => x.status === "done" && x.href);
    }
    // Месяц архива кабинет НЕ называет (в params только формат и тип), его
    // определяет сервис по содержимому файла. Свой заказ узнаём по id и
    // говорим, сколько узнали: если id экспорта окажется другим, это будет
    // видно в отчёте, а не подменится молча ближайшим по времени.
    const askedIds = new Set((out.archives || []).map(a => a.id).filter(Boolean));
    out.archMatched = (out.archReady || []).filter(x => askedIds.has(x.id)).length;
    for (const x of (out.archReady || []).slice(0, LAM_ARCH_MAX)) {
      if (x.id && sentBefore.has(x.id)) { out.skipped.push({ title: "расшифровка услуг", date: x.createdAt, why: "уже отправляли" }); continue; }
      const got = await run({ fn: LAM_GET_JS, arg: x.href, opt: { world: "MAIN" } });
      if (!got || !got.ok) { out.errors.push(`архив ${x.createdAt}: не скачался (HTTP ${got && got.status}) ${(got && got.text) || ""}`.trim()); continue; }
      const name = `billing_reports_${String(x.createdAt || "").slice(0, 10)}_${String(x.id || "").slice(0, 8)}.zip`;
      try {
        const r = await fetch(`${lamBackend(c)}/api/ingest-lamoda-report`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: c.key, name, data: got.b64, title: "billing_reports", docType: "summary" })
        });
        const j2 = await r.json();
        if (!j2.ok) { out.errors.push(`${name}: сервис не принял — ${j2.error || r.status}`); continue; }
        out.sent.push({ name, kind: j2.kind, month: j2.month, no: j2.no || "", need: j2.need || "", head: j2.head || null });
        if (x.id && j2.kind && j2.kind !== "unknown" && !j2.need) sentBefore.add(x.id);
      } catch (e) { out.errors.push(`${name}: ${e.message}`); }
    }

    for (const d of list.docs || []) {
      const uuid = lamUuid(d.download_uri);
      // Качаем ВСЁ, что сервис в принципе может прочитать: xlsx и zip. Тип
      // документа определяет сервер по содержимому — здесь его не угадываем.
      // Отсекаем только формат, чтобы не таскать PDF, читать которые нечем:
      // ради этого белый список и заводился, но он отсекал не то.
      const fmt = String(d.format || "").toLowerCase();
      if (LAM_FORMATS.indexOf(fmt) < 0) {
        out.skipped.push({ title: d.title, date: d.generation_date,
                           why: `формат ${d.format || "не указан"} — читать нечем (нужен xlsx или zip)` });
        continue;
      }
      if (!d.download_uri) {
        out.skipped.push({
          title: d.title, date: d.generation_date,
          why: d.title === "billing_reports"
            ? "в списке документов файла не бывает — берём из «Менеджера файлов»"
            : (d.can_request ? "файл ещё не сформирован (кабинет предлагает запросить)" : "нет ссылки на файл")
        });
        continue;
      }
      if (uuid && sentBefore.has(uuid)) { out.skipped.push({ title: d.title, date: d.generation_date, why: "уже отправляли" }); continue; }
      const got = await run({ fn: LAM_GET_JS, arg: d.download_uri, opt: { world: "MAIN" } });
      if (!got || !got.ok) {
        out.errors.push(`${d.title} ${d.generation_date}: не скачался (HTTP ${got && got.status}) ${(got && got.text) || ""}`.trim());
        continue;
      }
      const name = `${d.title || "document"}_${d.generation_date || ""}.${d.format || "xlsx"}`;
      try {
        const r = await fetch(`${lamBackend(c)}/api/ingest-lamoda-report`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: c.key, name, data: got.b64, title: d.title, docType: d.document_type })
        });
        const j = await r.json();
        if (!j.ok) { out.errors.push(`${name}: сервис не принял — ${j.error || r.status}`); continue; }
        out.sent.push({ name, kind: j.kind, month: j.month, no: j.no || "", need: j.need || "", head: j.head || null });
        // Запоминаем только то, что сервис РАЗОБРАЛ. Непонятый документ пусть
        // приедет снова, когда мы научимся его читать.
        if (uuid && j.kind && j.kind !== "unknown" && !j.need) sentBefore.add(uuid);
      } catch (e) { out.errors.push(`${name}: ${e.message}`); }
    }
  });

  await chrome.storage.local.set({ lamSent: [...sentBefore].slice(-500) });
  await lamSet({ lamLast: { at: Date.now(), sent: out.sent.length, seen: out.docs.length, errors: out.errors.slice(0, 3) } });
  return out;
}

const lamUuid = uri => (String(uri || "").match(/uuid=([0-9a-f-]+)/i) || [])[1] || "";

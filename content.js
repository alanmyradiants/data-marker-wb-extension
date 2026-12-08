// ISOLATED-world: принимает перехваченный ответ от interceptor.js (через
// postMessage) и (1) отправляет его в наш сервис, (2) ЗАПОМИНАЕТ сам запрос как
// «шаблон» — чтобы фоновый воркер (bg.js) повторял его по таймеру без открытия
// страницы. Дедупит одинаковые ответы (WB часто шлёт один и тот же отчёт).
(function () {
    // Бэкенд — собственный сервер data-marker (Санкт-Петербург). При смене
  // адреса его можно вписать вручную в попапе расширения.
  const DEFAULT_BACKEND = "https://app.data-marker.online";
  let lastSig = "", lastAt = 0;
  const seenProbes = new Set();   // чтобы не дёргать хранилище на каждый запрос

  // Расширение обновили или выключили, а страница осталась открытой со СТАРЫМ
  // content-скриптом. Любой вызов chrome.* из него бросает «Extension context
  // invalidated», и браузер копит эти ошибки на карточке расширения. Проверяем
  // связь заранее и молча выходим: на уже открытых вкладках нам делать нечего,
  // они всё равно заработают после F5.
  function alive() {
    try { return !!(chrome && chrome.runtime && chrome.runtime.id); } catch (_) { return false; }
  }
  // Любое обращение к хранилищу — только через это: контекст может отвалиться
  // между проверкой и вызовом.
  function store(fn) {
    if (!alive()) return;
    try { fn(); } catch (_) { /* контекст умер между проверкой и вызовом */ }
  }
  // ОБРАТНЫЙ вызов приходит ПОЗЖЕ самого запроса, и к этому моменту контекст мог
  // умереть — тогда бросает уже само чтение chrome.runtime.lastError, причём
  // снаружи любого нашего try. Ошибка улетает в журнал браузера и зажигает
  // красную кнопку «Ошибки», хотя делать нам на этой вкладке всё равно нечего.
  function safeCb(fn) {
    return function () {
      if (!alive()) return;
      try { if (chrome.runtime.lastError) return; } catch (_) { return; }
      try { fn.apply(null, arguments); }
      catch (e) { try { console.warn("[wb-analytics]", (e && e.message) || e); } catch (_) {} }
    };
  }

  // «Портрет покупателя»: тот же список, что в interceptor.js, плюс страница
  // кабинета, на которой адреса-«разведка» уходят в сервис.
  const AUDIENCE = /buyer[-_]?portrait|portrait|audience|entry[-_]?points?|entrypoint|traffic[-_]?source|buyers?[-_]?activit|activit(y|ies)[-_/]?(by|region|time|hour|day|week)/i;
  const AUDIENCE_PAGE = /portrait|audience|buyer|customer/i;
  function sendAudience(payload, cfg0) {
    const go = cfg => {
      cfg = cfg || {};
      if (!cfg.key) return;
      const backend = (cfg.backend || DEFAULT_BACKEND).replace(/\/+$/, "");
      fetch(backend + "/api/ingest-audience", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.assign({ key: cfg.key, cabinet: cfg.cabinet || "" }, payload))
      }).then(r => r.json()).then(j => {
        if (j && j.ok && !payload.probe) console.log(`[wb-analytics] портрет покупателя: поймал ${j.kind} (${j.bytes} байт)`);
      }).catch(err => console.warn("[wb-analytics] портрет покупателя, ошибка:", err.message));
    };
    if (cfg0) return go(cfg0);
    store(() => chrome.storage.local.get(["backend", "key", "cabinet"], safeCb(go)));
  }

  // есть ли в ответе товары (значит это тот самый отчёт воронки, а не сводка)
  function hasItems(res) {
    try {
      const g = res && res.data && res.data.groups;
      const items = g && g[0] && (g[0].itemsGroup || g[0].items);
      return Array.isArray(items) && items.length > 0;
    } catch (_) { return false; }
  }

  // Последний рубеж. Content-скрипт не должен ронять НИ ОДНОЙ ошибки в журнал
  // браузера: любая из них зажигает красную кнопку «Ошибки» на карточке
  // расширения, и человек видит поломку там, где чинить нечего.
  window.addEventListener("message", function (e) {
    try { handle(e); }
    catch (err) { try { console.warn("[wb-analytics]", (err && err.message) || err); } catch (_) {} }
  });

  function handle(e) {
    // Только СВОЁ окно (аудит 11.09.2026, L1): сообщение мог прислать любой
    // iframe на странице WB и подсунуть поддельный «отчёт» или чужой template.
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.__wbav !== 1) return;
    // Разведка: запрос похож на отчёт, но под список не подошёл. Копим адреса,
    // чтобы было видно, куда WB переименовал внутренний отчёт.
    if (d.probe) {
      const path = String(d.probe).split("?")[0];
      if (seenProbes.has(path) || seenProbes.size > 40) return;   // один адрес — один заход
      seenProbes.add(path);
      store(() => chrome.storage.local.get(["seen_urls"], safeCb(function (c) {
        const seen = Array.isArray(c && c.seen_urls) ? c.seen_urls : [];
        if (seen.includes(path)) return;
        store(() => chrome.storage.local.set({ seen_urls: [path, ...seen].slice(0, 20) }));
      })));
      // На странице «Портрета покупателя» адрес уходит и в сервис (07.10.2026):
      // если WB назвал вкладку не так, как мы ждём, по нему видно, как именно.
      // Только путь, без query и без ответа.
      if (AUDIENCE_PAGE.test(location.pathname + location.hash)) sendAudience({ probe: path });
      return;
    }
    // Раздел поставок FBW (17.11.2026): журнал запросов — в сервис по порядку,
    // без склейки повторов (последовательность шагов и есть то, что нужно).
    if (d.supply) {
      store(() => chrome.storage.local.get(["backend", "key", "cabinet"], safeCb(function (cfg) {
        cfg = cfg || {};
        if (!cfg.key) return;
        const backend = (cfg.backend || DEFAULT_BACKEND).replace(/\/+$/, "");
        fetch(backend + "/api/ingest-supply-rec", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: cfg.key, cabinet: cfg.cabinet || "", url: d.url, method: d.method, req: d.req, res: d.res, status: d.status, seq: d.seq, page: d.page })
        }).then(r => r.json()).then(j => { if (j && j.ok) console.log(`[wb-analytics] поставки: записан ${d.method} ${String(d.url).split("?")[0]}`); })
          .catch(err => console.warn("[wb-analytics] поставки, ошибка:", err.message));
      })));
      return;
    }
    if (!d.res) return;
    // подпись для дедупа (url + число товаров + первый nm)
    // Тело запроса — тоже в подписи: «По часам» и «По дням» у «Портрета
    // покупателя» могут уходить одним адресом с разным телом.
    let sig = d.url + "|" + (() => { try { return JSON.stringify(d.req || null).slice(0, 300); } catch (_) { return ""; } })();
    try {
      const g = d.res.data && d.res.data.groups;
      const items = g && g[0] && g[0].itemsGroup;
      sig += "|" + (items ? items.length : 0) + "|" + (items && items[0] ? (items[0].nmID || items[0].nmId) : "");
    } catch (_) {}
    const now = Date.now();
    if (sig === lastSig && now - lastAt < 60000) return;   // тот же отчёт < 1 мин — пропускаем
    lastSig = sig; lastAt = now;

    // Через store()+safeCb, а не голым вызовом: alive() строкой выше не спасает,
    // контекст умирает и между проверкой и вызовом, и до прихода ответа.
    store(() => chrome.storage.local.get(["backend", "key", "cabinet"], safeCb(function (cfg) {
      cfg = cfg || {};
      const backend = (cfg.backend || DEFAULT_BACKEND).replace(/\/+$/, "");
      if (!cfg.key) { console.warn("[wb-analytics] не задан ключ приёма (открой попап расширения)"); return; }

      // «Портрет покупателя» (Активность, Точки входа) — свой приёмник, СЫРОЙ
      // ответ: устройство отчёта WB ещё не известно (шапка cabinet_audience.js).
      if (AUDIENCE.test(d.url.split("?")[0]) && !/sales-funnel/i.test(d.url)) {
        sendAudience({ url: d.url, req: d.req, report: d.res }, cfg);
        return;
      }

      // Финансы (история платежей / выплаты / взаиморасчёты) — отдельный приёмник.
      // Пока «разведка»: шлём сырой ответ, чтобы сервер увидел эндпоинт и структуру.
      if (/(payment|payout|balance|mutual|acquittanc|settlement|finance|vyplat)/i.test(d.url)
          && !/sales-funnel/i.test(d.url)) {
        fetch(backend + "/api/ingest-payments", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: cfg.key, cabinet: cfg.cabinet || "", url: d.url, req: d.req, report: d.res })
        }).then(r => r.json()).then(j => {
          if (j && j.ok) console.log(`[wb-analytics] финансы: поймал ${d.url}`);
        }).catch(err => console.warn("[wb-analytics] финансы, ошибка:", err.message));
        return;
      }

      // Воронка ПО РАЗМЕРАМ (детализация карточки) — отдельный приёмник. Пассивно
      // ловим то, что ты открываешь в кабинете; систематический сбор делает bg.js.
      if (/report\/product\/sizes/i.test(d.url)) {
        fetch(backend + "/api/ingest-sizes", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: cfg.key, cabinet: cfg.cabinet || "", url: d.url, req: d.req, report: d.res })
        }).then(r => r.json()).then(j => {
          if (j && j.ok) console.log(`[wb-analytics] размеры: ${j.saved} строк (${j.dt || "?"})`);
        }).catch(err => console.warn("[wb-analytics] размеры, ошибка:", err.message));
        return; // не слать в ingest-views и не сохранять как шаблон воронки
      }

      // ЗАПОМИНАЕМ ШАБЛОН запроса (только с товарами) — для фонового повтора.
      // Заголовки авторизации хранятся ЛОКАЛЬНО в браузере (chrome.storage.local),
      // на наш сервер НЕ уходят — там только сам отчёт с показами.
      if (d.meta && hasItems(d.res)) {
        store(() => chrome.storage.local.set({
          template: { url: d.url, method: (d.meta.method || "POST"), body: d.req, headers: d.meta.headers || {}, ts: Date.now() },
          template_cabinet: cfg.cabinet || ""
        }));
      }

      fetch(backend + "/api/ingest-views", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: cfg.key, cabinet: cfg.cabinet || "", url: d.url, req: d.req, report: d.res })
      }).then(r => r.json()).then(j => {
        if (j && j.ok) console.log(`[wb-analytics] отправлено: ${j.saved} товаров (${j.period || "?"})`);
        else console.warn("[wb-analytics] сервис ответил:", j);
      }).catch(err => console.warn("[wb-analytics] ошибка отправки:", err.message));
    })));
  }
})();

// MAIN-world: перехватывает ответы внутреннего API аналитики WB (воронка/портрет
// покупателя) прямо в странице кабинета — в твоей живой сессии (твой IP, антифрод
// не мешает). Поймав ответ sales-funnel/report, публикует его через postMessage,
// а изолированный content.js уже шлёт в наш сервис и запоминает САМ ЗАПРОС
// (url + метод + тело + заголовки авторизации) как «шаблон» — чтобы фоновый воркер
// мог повторять его по таймеру без открытия страницы. Работает как плагин MPSysteam.
(function () {
  // какие запросы ловим (внутренние отчёты кабинета, где есть viewCount = показы;
  // + финансовые: история платежей / выплаты / взаиморасчёты — для сбора факта выплат)
  // + «Портрет покупателя» (07.10.2026): Активность по часам/дням × регион и
  // Точки входа — открытого метода WB у них нет (тот же AUDIENCE в content.js).
  const WANT = [/sales-funnel\/report/i, /buyer[-_]?portrait/i,
                /portrait|audience|entry[-_]?points?|entrypoint|traffic[-_]?source|buyers?[-_]?activit|activit(y|ies)[-_/]?(by|region|time|hour|day|week)/i,
                /payment/i, /payout/i, /balance/i, /mutual/i, /acquittanc/i, /settlement/i, /finance/i, /vyplat/i];
  const match = url => { try { return WANT.some(re => re.test(String(url))); } catch (_) { return false; } };
  // Раздел поставок FBW (17.11.2026, сессия «Поставки»): каждый запрос — адрес,
  // метод, тело, ответ — ПО ПОРЯДКУ, чтобы сервис повторил создание поставки и
  // коробов сам. Открытого метода у WB для этого нет. Заголовки авторизации НЕ
  // публикуются вовсе. Статику (картинки, шрифты, скрипты) не трогаем.
  const SUPPLY = /seller-supply\.wildberries\.ru|supply-manager|sm-supply|supplies-management|\/supplies?\b|\/supply[-_/]|\/packages?\b|\/boxe?s?\b|\/barcodes?\b|acceptance|coefficient/i;
  const STATIC = /\.(js|css|png|jpe?g|svg|webp|woff2?|ico)(\?|$)/i;
  const isSupply = url => { try { const u = String(url); return SUPPLY.test(u) && !STATIC.test(u) && !match(u); } catch (_) { return false; } };
  let supplySeq = 0;
  function publishSupply(url, method, reqBody, status, resText) {
    let res = null;
    try { res = JSON.parse(resText); } catch (_) { res = resText ? { text: String(resText).slice(0, 4000) } : null; }
    try { window.postMessage({ __wbav: 1, supply: 1, url: String(url), method, req: reqBody, status, res, seq: ++supplySeq, page: location.pathname + location.hash }, "*"); } catch (_) {}
  }
  // WB переименовывает внутренние отчёты, и тогда шаблон перестаёт ловиться, а
  // снаружи это выглядит как «плагин не работает». Запоминаем запросы, похожие
  // на отчёт, но НЕ подошедшие под список: по ним видно, куда всё переехало.
  const MAYBE = /(report|analytic|funnel|voronka|seller-analytics|statistics)/i;
  const maybe = url => { try { return !match(url) && MAYBE.test(String(url)); } catch (_) { return false; } };
  function probe(url) {
    try { window.postMessage({ __wbav: 1, probe: String(url).slice(0, 300) }, "*"); } catch (_) {}
  }

  // Headers | [[k,v]] | {k:v} → простой объект (для повторного проигрывания запроса)
  function hdrsToObj(h) {
    const o = {};
    try {
      if (!h) return o;
      if (typeof Headers !== "undefined" && h instanceof Headers) h.forEach((v, k) => (o[k] = v));
      else if (Array.isArray(h)) h.forEach(([k, v]) => (o[k] = v));
      else if (typeof h === "object") Object.assign(o, h);
    } catch (_) {}
    return o;
  }

  function publish(url, reqBody, resBody, meta) {
    try { window.postMessage({ __wbav: 1, url: String(url), req: reqBody || null, res: resBody, meta: meta || null }, "*"); } catch (_) {}
  }

  // ── fetch ──
  const origFetch = window.fetch;
  window.fetch = function (...args) {
    const reqObj = args[0] && typeof args[0] === "object" ? args[0] : null;
    const url = (reqObj && reqObj.url) || String(args[0] || "");
    const opts = args[1] || {};
    let reqBody = null;
    try { if (typeof opts.body === "string") reqBody = JSON.parse(opts.body); } catch (_) {}
    const method = (opts.method || (reqObj && reqObj.method) || "GET").toUpperCase();
    const headers = Object.assign(hdrsToObj(reqObj && reqObj.headers), hdrsToObj(opts.headers));
    const p = origFetch.apply(this, args);
    if (maybe(url)) probe(url);
    if (isSupply(url)) {
      const raw = typeof opts.body === "string" && reqBody == null ? opts.body.slice(0, 4000) : null;
      p.then(res => { try { res.clone().text().then(t => publishSupply(url, method, reqBody != null ? reqBody : raw, res.status, t)).catch(() => {}); } catch (_) {} }).catch(() => {});
    }
    if (match(url)) {
      p.then(res => { try { res.clone().json().then(b => publish(url, reqBody, b, { method, headers })).catch(() => {}); } catch (_) {} }).catch(() => {});
    }
    return p;
  };

  // ── XMLHttpRequest ──
  const OrigXHR = window.XMLHttpRequest;
  function PatchedXHR() {
    const xhr = new OrigXHR();
    let _url = "", _method = "GET", _reqBody = null, _headers = {};
    const origOpen = xhr.open, origSend = xhr.send, origSetH = xhr.setRequestHeader;
    xhr.open = function (method, url, ...rest) { _url = url; _method = String(method || "GET").toUpperCase(); return origOpen.call(this, method, url, ...rest); };
    xhr.setRequestHeader = function (k, v) { try { _headers[k] = v; } catch (_) {} return origSetH.call(this, k, v); };
    xhr.send = function (body) {
      try { if (typeof body === "string") _reqBody = JSON.parse(body); } catch (_) {}
      if (maybe(_url)) probe(_url);
      if (isSupply(_url)) {
        const raw = typeof body === "string" && _reqBody == null ? body.slice(0, 4000) : null;
        xhr.addEventListener("load", function () { try { publishSupply(_url, _method, _reqBody != null ? _reqBody : raw, xhr.status, xhr.responseText); } catch (_) {} });
      }
      if (match(_url)) {
        xhr.addEventListener("load", function () {
          try { const b = JSON.parse(xhr.responseText); publish(_url, _reqBody, b, { method: _method, headers: _headers }); } catch (_) {}
        });
      }
      return origSend.call(this, body);
    };
    return xhr;
  }
  PatchedXHR.prototype = OrigXHR.prototype;
  window.XMLHttpRequest = PatchedXHR;

  console.log("[wb-analytics] перехватчик показов активен");
})();

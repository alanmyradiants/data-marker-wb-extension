// Бэкенд — собственный сервер data-marker (Санкт-Петербург). При смене
// адреса его можно вписать вручную в попапе расширения.
const DEFAULT_BACKEND = "https://app.data-marker.online";
const $ = id => document.getElementById(id);

// Коды причин фон отдаёт машине, а читает их человек: «no-template» не говорит
// ему ничего, а «открой Воронку продаж один раз» — говорит.
const WHY = {
  "no-template": "показы ещё не настроены — откройте в кабинете WB «Аналитика → Воронка продаж» один раз, расширение запомнит запрос",
  "no-key": "не задан ключ приёма — скопируйте его в сервисе (значок пазла в шапке) и вставьте на вкладке «Настройка»",
  "no-host-permission": "браузер не выдал расширению доступ к сайтам. Откройте страницу расширений, нажмите на это расширение и включите переключатели в разделе «Доступ к сайтам» — минимум seller.wildberries.ru и app.data-marker.online",
  "exec": "не удалось выполнить запрос ни в одной открытой вкладке Wildberries. Вкладки, открытые ДО выдачи доступа, расширению недоступны — обновите вкладку кабинета (F5) и повторите",
  "no-tab": "нет открытой вкладки кабинета Wildberries — откройте её, показы снимаются из неё",
};
const why = r => WHY[(r && (r.reason || r.error)) || ""] || (r && (r.reason || r.error)) || "?";

// ── Шаги: что показываем на вкладке «Обновить» ──────────────────────────────
// Отдельных кнопок у шагов больше нет — все четыре идут по таймерам плагина, и
// кнопки лишь повторяли то, что уже сделано. Взамен КАЖДЫЙ шаг обязан сам
// сказать, когда он был, как часто идёт и что делать, если не вышло: иначе,
// убрав кнопки, мы забрали бы единственное место, где видна причина отказа.
// `pro` — строка только для НАШЕГО кабинета: клиенту она про наши же обходы
// ничего не объясняет, а решает это сервер (см. showPro ниже).
const STEPS = [
  { key: "last_sync", step: "pokazy",  name: "Показы",             auto: "сами каждые 30 мин", pro: true },
  { key: "aud_sync", step: "portret", name: "Портрет покупателя", auto: "сам каждые 3 ч", pro: true },
  { key: "apidocs_sync", step: "apidocs", name: "Документация WB API", auto: "сама раз в неделю", pro: true }
];
// Наш ли это кабинет — ответ сервера. До ответа считаем, что нет.
let IS_PRO = false;
// Причина последнего отказа по шагу — из ответа «Обновить всё сейчас». Она
// подробнее короткой заметки, которую пишет фон, поэтому держим её отдельно.
const FAIL = {};

function ago(at) {
  if (!at) return "";
  const m = Math.max(0, Math.round((Date.now() - at) / 60000));
  if (m === 0) return "только что";
  if (m < 60) return `${m} мин назад`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} ч назад` : `${Math.round(h / 24)} дн. назад`;
}

// Строки состояния строятся узлами, а не innerHTML: в тексте лежит кусок чужой
// страницы WB.
function renderSteps(cfg) {
  const host = $("steps");
  if (!host) return;
  host.textContent = "";
  for (const s of STEPS) {
    const st = cfg[s.key] || null;
    const fail = FAIL[s.step] || null;
    const bad = !!(fail || (st && st.bad));

    const box = document.createElement("div");
    box.className = "st" + (bad ? " bad" : (st && st.text ? "" : " idle"));
    // Пересоздаём строки каждые 3 с, поэтому признак применяем на КАЖДОЙ
    // отрисовке, а не один раз при загрузке.
    box.hidden = !!s.pro && !IS_PRO;
    const led = document.createElement("i"); led.className = "led";
    const txt = document.createElement("div"); txt.className = "stt";

    const k = document.createElement("div"); k.className = "k"; k.textContent = s.name;
    const v = document.createElement("div"); v.className = "v";
    v.textContent = (st && st.text) ? st.text : "ещё не снимались";
    const w = document.createElement("div"); w.className = "when";
    w.textContent = (st && st.at ? ago(st.at) + " · " : "") + s.auto;

    txt.append(k, v, w);
    if (fail) {
      const f = document.createElement("div"); f.className = "fix"; f.textContent = fail;
      txt.appendChild(f);
    }
    box.append(led, txt);
    host.appendChild(box);
  }
}

const KEYS = ["backend", "key", "cabinet", "last_sync", "aud_sync", "apidocs_sync", "template", "ui_tab"];
function reload(after) {
  chrome.storage.local.get(KEYS, cfg => { renderSteps(cfg); if (after) after(cfg); });
}

// ── Вкладки ─────────────────────────────────────────────────────────────────
// Выбор запоминается: человек, который зашёл настраивать, при следующем
// открытии попадает туда же. Ключа нет вовсе — открываем «Настройку»: иначе
// новый человек видит кнопку обновления и не понимает, с чего начать.
// Вкладка Lamoda живёт в этом же списке, но ярлык у неё скрыт, пока сервер не
// подтвердил кабинет: перебор стрелками обязан её пропускать, иначе клавиатура
// уводила бы на панель, которой человек не видит.
const TABS = [["b-run", "t-run"], ["b-cfg", "t-cfg"], ["b-lam", "t-lam"]];
const shownTabs = () => TABS.filter(([b]) => !$(b).hidden);
function selectTab(id, remember) {
  for (const [b, p] of TABS) {
    const on = b === id;
    $(b).setAttribute("aria-selected", on ? "true" : "false");
    $(p).hidden = !on;
  }
  if (remember) chrome.storage.local.set({ ui_tab: id });
}
TABS.forEach(([b], i) => {
  $(b).onclick = () => selectTab(b, true);
  $(b).onkeydown = e => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const vis = shownTabs();
    const at = vis.findIndex(([b2]) => b2 === b);
    const n = vis[(at + d + vis.length) % vis.length][0];
    $(n).focus(); selectTab(n, true);
  };
});

// ── Наши инструменты открывает СЕРВЕР ───────────────────────────────────────
// Разборы, страница продавца и Lamoda видны только нашему кабинету. Решает это
// сервер по ключу приёма (/api/ext/profile), а не сам плагин: иначе владельцем
// объявлял бы себя любой, кто поправил настройки расширения у себя в браузере.
// Сервис не ответил — блок остаётся скрытым: показать клиенту наши кнопки хуже,
// чем не показать их себе.
async function showPro(cfg) {
  const backend = String(cfg.backend || DEFAULT_BACKEND).replace(/\/+$/, "");
  if (!cfg.key) return;
  try {
    const r = await fetch(`${backend}/api/ext/profile`, { headers: { "X-Ingest-Key": cfg.key } });
    const j = await r.json();
    IS_PRO = !!(j && j.ok && j.home);
    for (const el of document.querySelectorAll(".pro")) el.hidden = !IS_PRO;
    // Блок Lamoda — отдельным признаком: завтра доступ к отчётам может
    // понадобиться кому-то ещё, и менять придётся одно место.
    // Ярлык вкладки Lamoda — по отдельному признаку, не по «раз владелец, значит
    // всё»: завтра отчёты могут понадобиться кому-то ещё.
    // Ярлык требует ДВУХ условий: кабинет разрешил сервер И модуль есть в этой
    // сборке. В пакете из Chrome Web Store модуля нет намеренно — там ярлык с
    // мёртвыми кнопками был бы хуже, чем его отсутствие.
    const allowed = !!(j && j.ok && j.lamoda);
    const have = await new Promise(res =>
      chrome.runtime.sendMessage({ type: "lamoda-have" }, r => res(!!(r && r.have))));
    const lam = allowed && have;
    $("b-lam").hidden = !lam;
    // Кабинет наш, а модуля нет — молчать нельзя: человек ищет вкладку, которой
    // в его сборке не будет, сколько ни обновляй страницу.
    if (allowed && !have) say("Отчёты Lamoda: в этой сборке модуля нет — поставьте полный архив из сервиса (значок 🧩 в шапке).", false);
    // Человек мог уйти со вкладки Lamoda, а признак пропасть (сменили ключ):
    // оставлять открытой панель без ярлыка нельзя — с неё некуда вернуться.
    if (!lam && $("b-lam").getAttribute("aria-selected") === "true") selectTab("b-run", true);
    reload();   // строки шагов перерисовать с уже известным признаком
  } catch (_) { /* сервис не ответил — остаёмся с видом клиента */ }
}

// ── Первая отрисовка ────────────────────────────────────────────────────────
const ver = chrome.runtime.getManifest().version;
reload(cfg => {
  showPro(cfg);
  $("key").value = cfg.key || "";
  $("cabinet").value = cfg.cabinet || "";
  $("ver").textContent = (cfg.cabinet ? cfg.cabinet + " · " : "") + ver;
  // Сохранённую вкладку Lamoda не открываем сразу: ярлык ещё скрыт, пока не
  // ответил /api/ext/profile. Ответит — showPro покажет ярлык, и вкладка
  // откроется по следующему заходу; молча показать панель без ярлыка нельзя.
  const want = cfg.key ? (cfg.ui_tab || "b-run") : "b-cfg";
  selectTab(want === "b-lam" ? "b-run" : want, false);

  if (cfg.key && !cfg.template) {
    // Отчёт открывали, а шаблон не поймался — значит WB переименовал запрос.
    // Показываем, что расширение видело: по адресам понятно, что ловить.
    chrome.storage.local.get(["seen_urls"], c => {
      const seen = (c.seen_urls || []).slice(0, 3);
      if (!seen.length) return;
      say("Показы не настроены. Замечены запросы отчётов: "
        + seen.map(u => u.replace(/^https?:\/\//, "")).join(", "), false);
    });
  }
});

function say(text, ok) {
  const el = $("status");
  el.textContent = text || "";
  el.className = text ? (ok ? "ok" : "err") : "";
}

// ── Сохранение настроек ─────────────────────────────────────────────────────
$("save").onclick = () => {
  const key = $("key").value.trim();
  const cabinet = $("cabinet").value.trim();
  if (!key) { say("Вставьте ключ приёма", false); return; }
  // Адрес сервиса записываем САМИ, полем его больше не спрашиваем: он прибит
  // в host_permissions, и другой плагин открыть не может. Запись заодно чинит
  // тех, у кого от прежних версий остался в памяти нерабочий адрес.
  chrome.storage.local.set({ backend: DEFAULT_BACKEND, key, cabinet }, () => {
    $("ver").textContent = (cabinet ? cabinet + " · " : "") + ver;
    say("Сохранено ✓ Откройте «Воронка продаж» в кабинете.", true);
  });
};

// ── Одна кнопка вместо четырёх ──────────────────────────────────────────────
// Работа В ФОНЕ: попап закрывается по первому щелчку мимо. Витрину и обход
// карточек покупателя владелец убрал 29.09.2026 — остались показы.
$("runAll").onclick = () => {
  const b = $("runAll");
  b.disabled = true;
  const t0 = b.textContent;
  b.textContent = "Обновляю…";
  say("Идёт обновление. Попап можно закрыть — работа не прервётся.", true);
  chrome.runtime.sendMessage({ type: "run-all" }, resp => {
    b.disabled = false; b.textContent = t0;
    if (chrome.runtime.lastError) { say("Фон недоступен, перезагрузите расширение", false); return; }
    // Причина по КАЖДОМУ шагу, а не общее «Готово»: раньше её показывала
    // отдельная кнопка шага, и с её уходом причина пропала бы совсем.
    let bad = 0;
    for (const s of STEPS) {
      const r = resp && resp[s.step];
      if (r && r.ok === false) { FAIL[s.step] = why(r); bad++; }
      else delete FAIL[s.step];
    }
    reload();
    say(bad ? `Готово, но ${bad} ${bad === 1 ? "шаг не прошёл" : "шага не прошли"} — смотрите строки ниже.`
            : "Готово ✓", !bad);
  });
};

// Пока обход идёт, показываем, на какой он карточке.
setInterval(() => { if ($("steps")) reload(); }, 3000);

// ── Lamoda: отчёты из личного кабинета ──────────────────────────────────────
// Адрес раздела вставляет владелец: у Lamoda он может смениться, а зашитый
// адрес в этом проекте уже дважды ломался молча (витрина WB v2→v4, раздел
// поддержки WB уводил на главную). Поэтому сначала «Проверить раздел» —
// плагин показывает, ЧТО он там увидел, и только потом что-то качает.
chrome.storage.local.get(["lamUrl", "lamLast"], c => {
  if (c.lamUrl) $("lamUrl").value = c.lamUrl;
  const l = c.lamLast;
  if (l && l.at) {
    const when = new Date(l.at).toLocaleString("ru-RU");
    $("lamsync").textContent = `Отчёты Lamoda: ${when} · узнанных строк ${l.seen || 0}, отправлено ${l.sent || 0}`
      + ((l.seen || 0) === 0 ? " — это НЕ «документов нет»: плагин не узнал их названия, нажмите «Проверить раздел»" : "")
      + ((l.errors && l.errors.length) ? ` · ошибки: ${l.errors.join("; ")}` : "");
  }
});

// Разрешение на домен спрашиваем ЗДЕСЬ, в обработчике клика: у фонового
// воркера нет пользовательского жеста, и Chrome отказывает — «This function
// must be called during a user gesture». Первый живой запуск 29.08 упал ровно
// на этом.
async function lamAsk(url) {
  let origin;
  try { origin = new URL(String(url)).origin; }
  catch (_) { throw new Error("это не похоже на ссылку: " + url); }
  const pat = origin + "/*";
  if (await chrome.permissions.contains({ origins: [pat] })) return origin;
  const granted = await chrome.permissions.request({ origins: [pat] });
  if (!granted) throw new Error("доступ к " + origin + " не разрешён — без него плагин туда не пойдёт");
  return origin;
}

$("lamSave").onclick = () => {
  const url = ($("lamUrl").value || "").trim();
  chrome.storage.local.set({ lamUrl: url }, async () => {
    if (!url) { $("lamsync").textContent = "Адрес очищен."; return; }
    $("lamsync").textContent = "Адрес сохранён. Спрашиваю доступ к домену…";
    try {
      const origin = await lamAsk(url);
      $("lamsync").textContent = `Адрес сохранён, доступ к ${origin} есть. Нажмите «Проверить раздел».`;
    } catch (e) {
      $("lamsync").textContent = "Адрес сохранён, но " + (e.message || e);
    }
  });
};

// Печать структуры страницы: её показывает и «Проверить раздел», и «Забрать
// отчёты», когда ничего не узнало. Один текст на оба пути — иначе они разойдутся.
function lamStructure(resp) {
  const lines = [];
  lines.push(`открылось: ${resp.url}`);
  if (!resp.sameUrl) lines.push("⚠ адрес ДРУГОЙ, чем запрошенный — кабинет увёл на свою страницу");
  if (resp.looksAuth) lines.push("⚠ похоже на страницу входа — войдите в кабинет Lamoda и повторите");
  lines.push(`заголовок: ${resp.title || "—"}`);
  if (resp.waited != null) lines.push(`ждали список: ${Math.round(resp.waited / 1000)} с — ${resp.appeared ? "дождались" : "НЕ ДОЖДАЛИСЬ"}`);
  lines.push(`ссылок: ${resp.anchors} · кнопок: ${resp.buttonCount} · iframe: ${resp.iframes} · shadow DOM: ${resp.shadows} · дат на странице: ${resp.dates}`);
  lines.push("");
  if (resp.list) {
    const L = resp.list;
    lines.push(`СПИСОК: ${L.count} однотипных блоков (${L.withDate} с датой)`);
    lines.push(`контейнер: ${L.container} · строка: ${L.childSig}`);
    lines.push("");
    (L.sample || []).forEach((r, i) => {
      lines.push(`строка ${i + 1}: ${r.text}`);
      if ((r.cells || []).length) lines.push(`    ячейки: ${r.cells.join(" | ")}`);
      for (const a of r.links || []) lines.push(`    ссылка «${a.text}»${a.download ? " [download]" : ""} → ${a.href}`);
      for (const b of r.buttons || []) lines.push(`    кнопка «${b}»`);
      if (!(r.links || []).length && !(r.buttons || []).length) lines.push("    ни ссылок, ни кнопок внутри строки");
    });
  } else {
    lines.push("СПИСОК НЕ НАЙДЕН — ни одного набора однотипных блоков с датой.");
    lines.push(resp.dates ? "Даты на странице есть, значит список отрисован иначе — смотрите текст ниже."
                          : "Дат на странице нет вовсе: список ещё не подгрузился.");
  }
  lines.push("");
  lines.push(`ССЫЛКИ (${(resp.links || []).length}):`);
  for (const a of resp.links || []) lines.push(`  ${a.text || "(без текста)"}${a.download ? " [download]" : ""} → ${a.href}`);
  lines.push("");
  lines.push(`КНОПКИ (${(resp.buttons || []).length}): ${(resp.buttons || []).join(" · ")}`);
  if (resp.menu) {
    lines.push("");
    lines.push("МЕНЮ СТРОКИ (нажали «⋮» у первой):");
    if (resp.menu.error) lines.push("  " + resp.menu.error);
    for (const it of resp.menu.items || []) lines.push(`  «${it.text}» <${it.tag}> ${it.href || "(без ссылки)"}`);
    if (!(resp.menu.items || []).length && !resp.menu.error) lines.push("  пусто — меню не открылось или рисуется иначе");
  }
  if (resp.controls) {
    lines.push("");
    lines.push("УПРАВЛЕНИЕ СПИСКОМ:");
    for (const sl of resp.controls.selects || []) lines.push(`  select «${sl.name}» = ${sl.value} · варианты: ${sl.options.join(", ")}`);
    for (const it of resp.controls.inputs || []) lines.push(`  input ${it.type} «${it.name || it.ph}» = ${it.value} · ${it.cls}`);
    for (const m of resp.controls.monthish || []) lines.push(`  месяц «${m.text}» <${m.tag}> ${m.cls}`);
    if (!(resp.controls.selects || []).length && !(resp.controls.inputs || []).length && !(resp.controls.monthish || []).length) lines.push("  ничего не нашлось");
  }
  if (resp.rpc) {
    lines.push("");
    lines.push("ЗАПРОС СПИСКА ЗА ТЕКУЩИЙ МЕСЯЦ (documents.list):");
    if (resp.rpc.error) lines.push("  " + resp.rpc.error);
    else {
      lines.push(`  кабинет ${resp.rpc.seller} · ${resp.rpc.url}`);
      for (const d of resp.rpc.docs || []) lines.push(`  ${d.ym} · ${d.title} · ${d.document_type} · ${d.amount} · ${d.generation_date} · ${d.format} · ${d.download_uri || "нет ссылки"}`);
      if (!(resp.rpc.docs || []).length) lines.push("  документов нет");
      for (const e of resp.rpc.errors || []) lines.push("  ошибка: " + e);
    }
  }
  if (resp.xhr) {
    lines.push("");
    lines.push(`ЗАПРОСЫ СТРАНИЦЫ (${resp.xhr.length}):`);
    for (const e of resp.xhr) {
      if (typeof e === "string") { lines.push("  " + e); continue; }
      lines.push(`  ${e.method || "GET"} ${e.url}${e.status ? " → " + e.status : ""}`);
      if (e.body) lines.push(`      тело: ${e.body}`);
      const hk = Object.keys(e.headers || {});
      if (hk.length) lines.push(`      заголовки: ${hk.map(k => k + "=" + e.headers[k]).join(" · ")}`);
      if (e.resp) lines.push(`      ответ: ${e.resp}`);
    }
    if (!resp.xhr.length) lines.push("  ни одного — слушатель встал позже, чем страница сходила за списком");
  }
  lines.push("");
  lines.push(`ТЕКСТ СТРАНИЦЫ:\n${resp.bodyHead || "—"}`);
  return lines.join("\n");
}

$("lamProbe").onclick = async () => {
  const out = $("lamOut");
  out.style.display = "block";
  out.textContent = "Проверяю доступ к домену…";
  // Доступ мог быть ещё не выдан (или отозван) — просим здесь же, пока есть
  // жест: у фонового воркера его нет и Chrome откажет.
  try {
    const c = await chrome.storage.local.get(["lamUrl"]);
    if (!c.lamUrl) { out.textContent = "Сначала вставьте адрес раздела и нажмите «Сохранить адрес»."; return; }
    await lamAsk(c.lamUrl);
  } catch (e) { out.textContent = "Не вышло: " + (e.message || e); return; }
  out.textContent = "Открываю раздел в фоновой вкладке… Кабинет Lamoda должен быть открыт в этом браузере.";
  chrome.runtime.sendMessage({ type: "lamoda-probe" }, resp => {
    if (chrome.runtime.lastError) { out.textContent = "Фон недоступен, перезагрузи расширение"; return; }
    if (!resp || !resp.ok) { out.textContent = "Не вышло: " + why(resp); return; }
    // «Нас увели на вход» и «документов нет» — разные диагнозы, и путать их
    // нельзя: во втором случае чинить нечего, в первом надо просто войти.
    out.textContent = lamStructure(resp);
    out.textContent = lines.join("\n");
  });
};

$("lamPull").onclick = async () => {
  const out = $("lamOut");
  out.style.display = "block";
  out.textContent = "Проверяю доступ к домену…";
  // Доступ мог быть ещё не выдан (или отозван) — просим здесь же, пока есть
  // жест: у фонового воркера его нет и Chrome откажет.
  try {
    const c = await chrome.storage.local.get(["lamUrl"]);
    if (!c.lamUrl) { out.textContent = "Сначала вставьте адрес раздела и нажмите «Сохранить адрес»."; return; }
    await lamAsk(c.lamUrl);
  } catch (e) { out.textContent = "Не вышло: " + (e.message || e); return; }
  out.textContent = "Забираю отчёты… Это займёт до минуты.";
  chrome.runtime.sendMessage({ type: "lamoda-pull" }, resp => {
    if (chrome.runtime.lastError) { out.textContent = "Фон недоступен, перезагрузи расширение"; return; }
    if (!resp || !resp.ok) { out.textContent = "Не вышло: " + why(resp); return; }
    const lines = [];
    if (resp.seller) lines.push(`кабинет: ${resp.seller} · месяцы: ${(resp.months || []).join(", ")}`);
    lines.push("");
    lines.push(`ДОКУМЕНТЫ В КАБИНЕТЕ (${(resp.docs || []).length}):`);
    for (const d of resp.docs || []) {
      lines.push(`  ${d.ym} · ${d.title} · ${d.type || ""} · ${d.amount != null ? d.amount : "—"} · ${d.date} · ${d.format}`
        + (d.hasFile ? "" : (d.canRequest ? " · файла нет, можно запросить" : " · файла нет")));
    }
    if (!(resp.docs || []).length) lines.push("  ни одного — кабинет вернул пустой список за эти месяцы");
    lines.push("");
    lines.push(`ОТПРАВЛЕНО В СЕРВИС (${(resp.sent || []).length}):`);
    for (const s2 of resp.sent || []) {
      const kind = s2.kind === "commissioner" ? "отчёт комиссионера"
        : s2.kind === "services" ? "услуги" : "НЕ РАСПОЗНАН";
      lines.push(`  ${s2.name} → ${kind}${s2.month ? ` за ${s2.month}` : ""}${s2.no ? ` № ${s2.no}` : ""}`
        + (s2.need === "month" ? " ⚠ месяц не определился" : ""));
      // Первые строки непонятого файла — по ним и допишем разбор.
      for (const row of s2.head || []) lines.push(`      ${(row || []).join(" | ")}`);
    }
    if (!(resp.sent || []).length) lines.push("  ничего");
    if ((resp.archives || []).length) {
      lines.push("");
      lines.push(`ЗАКАЗАНО ФОРМИРОВАНИЕ РАСШИФРОВКИ УСЛУГ (${resp.archives.length}):`);
      for (const a of resp.archives) {
        lines.push(`  ${a.ym} (${a.from}…${a.to}) → ${a.state || "?"}${a.id ? " · " + a.id : ""}${a.error ? " · " + a.error : ""}`);
      }
      lines.push(resp.archMatched
        ? `  из них узнали в «Менеджере файлов»: ${resp.archMatched}`
        : "  ни один заказ пока не появился среди готовых файлов");
    }
    if (resp.archReady) {
      lines.push("");
      lines.push(`ГОТОВЫЕ РАСШИФРОВКИ В «МЕНЕДЖЕРЕ ФАЙЛОВ» (${resp.archReady.length}):`);
      for (const a of resp.archReady.slice(0, 15)) lines.push(`  ${a.createdAt} · ${a.status} · ${a.id || ""}`);
      if (!resp.archReady.length) lines.push("  ни одного");
    }
    if ((resp.skipped || []).length) {
      lines.push("");
      lines.push(`ПРОПУЩЕНО (${resp.skipped.length}):`);
      for (const s2 of resp.skipped) lines.push(`  ${s2.title} ${s2.date} — ${s2.why}`);
    }
    if ((resp.errors || []).length) {
      lines.push("");
      lines.push("ОШИБКИ:");
      for (const e of resp.errors) lines.push("  " + e);
    }
    lines.push("");
    lines.push(`У СЕРВИСА УЖЕ ЕСТЬ: ${(resp.have || []).map(m => `${m.ym}${m.report ? " отчёт" : ""}${m.services ? " услуги" : ""}`).join(", ") || "ничего"}`);
    if (resp.probe) { lines.push(""); lines.push("── ЧТО НА СТРАНИЦЕ ──"); lines.push(lamStructure(resp.probe)); }
    out.textContent = lines.join("\n");
  });
};


// Разбор шага «сформировать расшифровку услуг». Отдельно от забора, потому что
// это ДЕЙСТВИЕ в кабинете: нажимается «Скачать» у архива. Что именно нажали и
// каким запросом это обернулось — печатаем целиком, иначе «не сработало» и «мы
// нажали не туда» выглядят одинаково.
$("lamAskSvc").onclick = async () => {
  const out = $("lamOut");
  out.style.display = "block";
  out.textContent = "Проверяю доступ к домену…";
  try {
    const c = await chrome.storage.local.get(["lamUrl"]);
    if (!c.lamUrl) { out.textContent = "Сначала вставьте адрес раздела и нажмите «Сохранить адрес»."; return; }
    await lamAsk(c.lamUrl);
  } catch (e) { out.textContent = "Не вышло: " + (e.message || e); return; }
  out.textContent = "Открываю кабинет, листаю на месяц назад и нажимаю «Скачать» у архива…";
  chrome.runtime.sendMessage({ type: "lamoda-ask" }, resp => {
    if (chrome.runtime.lastError) { out.textContent = "Фон недоступен, перезагрузи расширение"; return; }
    if (!resp || !resp.ok) { out.textContent = "Не вышло: " + why(resp); return; }
    const L = [];
    L.push(`ждали список: ${Math.round((resp.waited || 0) / 1000)} с — ${resp.appeared ? "дождались" : "НЕ ДОЖДАЛИСЬ"}`);
    L.push("");
    L.push("ШАГ НАЗАД ПО МЕСЯЦАМ:");
    if (resp.prev && resp.prev.error) {
      L.push("  " + resp.prev.error);
      for (const c of resp.prev.candidates || []) L.push(`    кнопка: <${c.tag}> ${c.cls} · x=${c.x}${c.off ? " · ВЫКЛЮЧЕНА" : ""}`);
      if (resp.prev.around) L.push("    вокруг подписи: " + resp.prev.around);
      for (const t of resp.prev.trail || []) L.push(`    шаг: ${t.before} → ${t.after}`);
    }
    else {
      L.push(`  теперь показан: ${(resp.prev && resp.prev.month) || "?"}`);
      for (const t of (resp.prev && resp.prev.trail) || []) L.push(`    ${t.before} → ${t.after}${t.moved ? "" : "  (не сменился)"}${t.how ? "  · нашли " + t.how : ""}`);
      for (const r of (resp.prev && resp.prev.rows) || []) L.push("  " + r);
    }
    L.push("");
    L.push("НАЖАТИЕ «СКАЧАТЬ» У АРХИВА:");
    if (resp.ask && resp.ask.error) {
      L.push("  " + resp.ask.error);
      for (const r of (resp.ask.rows || [])) L.push("    строка: " + r);
    } else if (resp.ask) {
      L.push(`  строка: ${resp.ask.row}`);
      L.push(`  нажали пункт: «${resp.ask.clicked}»`);
      L.push("");
      L.push(`ЧТО УШЛО В КАБИНЕТ (${(resp.ask.calls || []).length}):`);
      for (const e of resp.ask.calls || []) {
        L.push(`  ${e.method || "GET"} ${e.url}${e.status ? " → " + e.status : ""}`);
        if (e.body) L.push(`      тело: ${e.body}`);
        if (e.resp) L.push(`      ответ: ${e.resp}`);
      }
      if (!(resp.ask.calls || []).length) L.push("  ни одного запроса — значит скачивание пошло мимо fetch/XHR");
    }
    out.textContent = L.join("\n");
  });
};

// Документация WB API. Доступ к dev.wildberries.ru спрашиваем ЗДЕСЬ, в щелчке:
// у фонового воркера нет жеста пользователя, и Chrome откажет. Разрешение
// необязательное (optional_host_permissions) — обязательное выключило бы
// плагин у всех после обновления до ручного подтверждения.
if ($("apiDocsBtn")) $("apiDocsBtn").onclick = async () => {
  const out = $("apiDocsOut");
  out.style.display = "block";
  try {
    const pat = "https://dev.wildberries.ru/*";
    if (!(await chrome.permissions.contains({ origins: [pat] }))) {
      const ok = await chrome.permissions.request({ origins: [pat] });
      if (!ok) { out.textContent = "Доступ к dev.wildberries.ru не разрешён — без него плагин туда не пойдёт."; return; }
    }
    out.textContent = "Собираю документацию — минуты две, работает в фоне, попап можно закрыть.";
    chrome.runtime.sendMessage({ type: "apidocs-now" }, r => {
      if (!r) { out.textContent = "Фон не ответил — посмотрите строку «Документация WB API» на вкладке «Обновить»."; return; }
      const d = r.discovery || {};
      const okd = (r.specs || []).filter(x => ["same", "changed", "baseline"].includes(x.status));
      const parsed = okd.length, nOps = okd.reduce((a, x) => a + (Number(x.ops) || 0), 0);
      out.textContent = r.ok
        ? `Готово: разделов с методами ${parsed}, методов ${nOps}, изменений ${r.finish && r.finish.changes != null ? r.finish.changes : "?"}${d.notes && d.notes.ok ? ", журнал изменений снят" : ""}.`
        : "Не вышло: " + (r.error || d.error || `найдено файлов ${(d.files || []).length}, методов не нашли — разбор ушёл в сервис`);
    });
  } catch (e) { out.textContent = "Ошибка: " + (e && e.message || e); }
};

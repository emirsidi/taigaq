/*
  Тайғақ — сервер на Google Apps Script: данные датчиков, отметки жителей, уборка, антиспам.

  Как подключить:
    1. Google Таблица → Расширения → Apps Script.
    2. Вставьте этот код в Код.gs, добавьте HTML-файл map (карта 2ГИС).
    3. Задайте API_TOKEN (тот же, что в прошивке) и CREW_PIN (PIN службы уборки).
    4. Настройки проекта → Свойства скрипта → TWOGIS_KEY = ключ 2ГИС (чтобы карта открывалась у всех).
    5. Развернуть → Новое развертывание → Веб-приложение. Выполнять от имени: Я. Доступ: Все.
    6. После изменений: Управление развертываниями → изменить → Новая версия.

  POST {token,...}                        — замер датчика → лист "data"
  POST {type:'report',lat,lon,comment,device,hp,t} — отметка жителя (с антиспам-проверками)
  POST {type:'vote',id,v:+1|-1,device}    — «ещё скользко» / «здесь не скользко»
  POST {type:'cleaned',pin,kind,id}       — служба уборки: «убрано»
  POST {type:'reject',pin,id}             — служба уборки: скрыть ложную отметку
  POST {type:'checkPin',pin}              — проверка PIN
  GET                                     — последние замеры, отметки, статусы (JSON)
  GET ?history=<device_id>                — замеры датчика за 24 ч
  GET ?page=map[&demo=1]                  — карта 2ГИС
*/

const API_TOKEN = 'ВАШ_ТОКЕН';  // тот же, что в прошивке
const CREW_PIN  = 'ВАШ_PIN';               // PIN службы уборки (сообщите только бригадам)
const SHEET_NAME = 'data';
const HEADERS = ['received_at', 'device_id', 'lat', 'lon', 'surface_c', 'air_c',
                 'humidity', 'dew_point_c', 'risk', 'rssi', 'uptime_s', 'errors'];
const REPORT_HEADERS = ['received_at', 'lat', 'lon', 'comment', 'id', 'confirms', 'cleaned_at',
                        'device', 'disputes', 'voters', 'hidden', 'photo'];
const PHOTO_FOLDER = 'Тайғақ — фото отметок';
const PHOTO_MAX_CHARS = 2500000;   // ~1,8 МБ JPEG в base64 (карта сжимает до ~200 КБ)
const CLEANED_HEADERS = ['cleaned_at', 'kind', 'ref'];
const DAY_MS = 24 * 3600 * 1000;

// ---------- Антиспам: настройки ----------
const CITY = { latMin: 50.95, latMax: 51.35, lonMin: 71.15, lonMax: 71.80 };  // границы Астаны
const LIMIT_10MIN = 3;        // отметок с одного устройства за 10 минут
const LIMIT_6H = 10;          // отметок с одного устройства за 6 часов
const LIMIT_ALL_MIN = 30;     // отметок от всех за минуту (защита от массовой атаки)
const MERGE_METERS = 50;      // отметка ближе этого к существующей = подтверждение, а не новая точка
const UNVERIFIED_HOURS = 6;   // неподтверждённая отметка живёт 6 часов, подтверждённая — 24
const MIN_FORM_MS = 700;      // быстрее 0,7 с форму заполняет только бот
const BAD_WORDS = /(ху[йеёияю]|пизд|(^|[^а-яё])[её]б(ат|ан|ну|ал|ут|ыр)|бля|муда[кч]|пид[оа]р|шлюх|қотақ)/i;
const LINKS = /(https?:|www\.|t\.me|\.(com|ru|kz|org|net|io)\b|@\w{3,})/i;
const VOWELS = 'аәеёиоөуұүыіэюяaeiouy';

// Комментарий должен быть о месте или о гололёде: хотя бы одно такое слово или адрес «Абая 10».
// Готовые варианты с карты и пустой комментарий проходят всегда.
const CHIPS = ['Тротуар','Ступени','Остановка','Двор','Переход','Вход в здание','Жаяу жол','Баспалдақ','Аялдама','Аула','Өткел','Ғимаратқа кіреберіс'];
const PLACE = /(тротуар|ступен|ступень|лестниц|остановк|двор|переход|вход|выход|подъезд|подьезд|крыльц|дорог|дорожк|улиц|ул\.|проспект|пр\.|просп|шоссе|бульвар|переул|мкр|микрорайон|дом|здани|школ|гимнази|лице|детсад|садик|сад|больниц|поликлиник|клиник|аптек|магазин|супермаркет|рын(ок|к)|базар|тц|трц|бц|жк|парк|сквер|аллея|набережн|мост|парковк|стоянк|гараж|площад|станц|вокзал|аэропорт|lrt|автобус|универ|колледж|офис|банк|кафе|ресторан|мечет|церк|акимат|цон|спуск|подъ[её]м|подъем|склон|горк|пандус|тропин|угол|углу|поворот|перекр[её]ст|светофор|зебр|арк|ворот|забор|подземн|надземн|мечеть|стадион|арен|театр|музей|библиотек|бассейн|спортзал|фитнес|почт|лед|лёд|льд|скольз|налед|гололед|гололёд|каток|катк|снег|сугроб|лужа|луж|сосул|мерзл|замерз|обледен|наледь|корк|жол|баспалдақ|аялдама|аула|өткел|кіреберіс|есік|көше|даңғыл|үй|мектеп|балабақша|аурухана|емхана|дәріхана|дүкен|базар|саябақ|көпір|алаң|бекет|мұз|тайғақ|көктайғақ|қар|сырғанақ|тайғанақ|ғимарат|бұрыш|жанында|қасында)/i;
const ADDRESS = /[A-ZА-ЯЁӘҒҚҢӨҰҮҺІ][a-zа-яёәғқңөұүһі\-]{2,}\s*,?\s*\d{1,4}/;   // «Абая 10», «Кенесары, 40»
function isRelevant_(comment) {
  const c = String(comment || '').trim();
  if (!c) return true;
  let extra = c;
  for (let i = 0; i < CHIPS.length; i++) {
    if (c === CHIPS[i]) return true;
    if (c.indexOf(CHIPS[i] + ': ') === 0) { extra = c.slice(CHIPS[i].length + 2).trim(); break; }
  }
  return !extra || PLACE.test(extra) || ADDRESS.test(extra);
}

// Бессмыслица: одни цифры/знаки, «аааа», слова без гласных («пкм»), 5+ согласных подряд.
// Аббревиатуры заглавными (ТРЦ, ЖК) и пустой комментарий допустимы.
function isNonsense_(c) {
  c = String(c || '').trim();
  if (!c) return false;
  const extra = c.replace(/^[^:]{1,25}:\s*/, '');
  if (!/[a-zа-яёәғқңөұүһі]/i.test(c)) return true;
  if (/(.)\1{3,}/i.test(c)) return true;
  if (/[бвгджзйклмнпрстфхцчшщғқңһbcdfghjklmnpqrstvwxz]{5,}/i.test(extra)) return true;
  const words = extra.match(/[a-zа-яёәғқңөұүһі]+/gi) || [];
  return words.some(function (w) {
    return w.length >= 3 && w === w.toLowerCase() && !w.split('').some(function (ch) { return VOWELS.indexOf(ch) >= 0; });
  });
}

function sheet_(name, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) sh.appendRow(headers);
  else if (sh.getLastColumn() < headers.length) sh.getRange(1, 1, 1, headers.length).setValues([headers]);
  return sh;
}
function getSheet_() { return sheet_(SHEET_NAME, HEADERS); }
function getReportsSheet_() { return sheet_('reports', REPORT_HEADERS); }
function getCleanedSheet_() { return sheet_('cleaned', CLEANED_HEADERS); }

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function inCity_(lat, lon) {
  return isFinite(lat) && isFinite(lon) && lat >= CITY.latMin && lat <= CITY.latMax && lon >= CITY.lonMin && lon <= CITY.lonMax;
}
function meters_(lat1, lon1, lat2, lon2) {
  const k = Math.PI / 180, x = (lon2 - lon1) * k * Math.cos((lat1 + lat2) / 2 * k), y = (lat2 - lat1) * k;
  return Math.sqrt(x * x + y * y) * 6371000;
}
function cleanDevice_(s) { return String(s || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 32) || 'anon'; }

// Счётчик в кэше: true, если лимит ещё не превышен
function allow_(key, limit, seconds) {
  const c = CacheService.getScriptCache(), n = Number(c.get(key)) || 0;
  if (n >= limit) return false;
  c.put(key, String(n + 1), seconds);
  return true;
}

// Активна ли отметка: не скрыта, не убрана, не протухла
function reportActive_(r, now) {
  if (String(r[10]) === '1' || r[6]) return false;
  const age = now - new Date(r[0]).getTime(), verified = Number(r[5]) > 0;
  return age >= 0 && age < (verified ? DAY_MS : UNVERIFIED_HOURS * 3600000);
}

// Папка для фото на Google Диске владельца (создаётся один раз)
function photoFolder_() {
  const props = PropertiesService.getScriptProperties(), id = props.getProperty('PHOTO_FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) {} }
  const f = DriveApp.createFolder(PHOTO_FOLDER);
  props.setProperty('PHOTO_FOLDER_ID', f.getId());
  return f;
}
// Сохраняет фото (data:image/jpeg;base64,...) и делает его доступным по ссылке. Возвращает id файла или ''.
function savePhoto_(dataUrl, reportId) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+\/=]+)$/.exec(String(dataUrl || ''));
  if (!m || m[2].length > PHOTO_MAX_CHARS) return '';
  const bytes = Utilities.base64Decode(m[2]);
  if (bytes.length < 4000) return '';                       // слишком маленький — не фото
  const blob = Utilities.newBlob(bytes, 'image/' + m[1], 'taigaq-' + reportId + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]));
  const file = photoFolder_().createFile(blob);
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
  return file.getId();
}
// Запустите один раз в редакторе: создаст папку и попросит доступ к Google Диску.
function setupPhotos() { Logger.log('Папка для фото: ' + photoFolder_().getUrl()); }

function findReportRow_(sh, id) {
  const ids = sh.getRange(2, 5, Math.max(sh.getLastRow() - 1, 1), 1).getValues();
  for (let i = ids.length - 1; i >= 0; i--) if (String(ids[i][0]) === String(id)) return i + 2;
  return -1;
}

// Голос: +1 «ещё скользко», −1 «не скользко». Одно устройство — один голос.
function vote_(sh, row, device, v) {
  const rng = sh.getRange(row, 1, 1, REPORT_HEADERS.length), r = rng.getValues()[0];
  const voters = String(r[9] || '').split(',').filter(String);
  if (voters.some(function (x) { return x.split(':')[0] === device; }) || String(r[7]) === device) return { ok: false, error: 'voted' };
  voters.push(device + ':' + (v > 0 ? '+' : '-'));
  r[9] = voters.slice(-200).join(',');
  if (v > 0) r[5] = (Number(r[5]) || 0) + 1; else r[8] = (Number(r[8]) || 0) + 1;
  const confirms = Number(r[5]) || 0, disputes = Number(r[8]) || 0;
  if (disputes >= 2 && disputes > confirms) r[10] = '1';   // сообщество сочло отметку ложной
  rng.setValues([r]);
  return { ok: true, confirms: confirms, disputes: disputes, hidden: r[10] === '1' };
}

function doPost(e) {
  let d;
  try { d = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'bad json' }); }

  if (d.type === 'report') {
    const lat = Number(d.lat), lon = Number(d.lon), device = cleanDevice_(d.device);
    const comment = String(d.comment || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (d.hp) return json_({ ok: false, error: 'bot' });                                   // заполнено скрытое поле
    if (d.t !== undefined && Number(d.t) < MIN_FORM_MS) return json_({ ok: false, error: 'bot' });
    if (!inCity_(lat, lon)) return json_({ ok: false, error: 'far' });
    if (LINKS.test(comment)) return json_({ ok: false, error: 'link' });
    if (BAD_WORDS.test(comment)) return json_({ ok: false, error: 'words' });
    if (isNonsense_(comment)) return json_({ ok: false, error: 'nonsense' });
    if (!isRelevant_(comment)) return json_({ ok: false, error: 'irrelevant' });
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(String(d.photo || ''))) return json_({ ok: false, error: 'photo' });
    if (String(d.photo).length > PHOTO_MAX_CHARS) return json_({ ok: false, error: 'photo_big' });
    if (!allow_('all', LIMIT_ALL_MIN, 60) || !allow_('d10:' + device, LIMIT_10MIN, 600) || !allow_('d6h:' + device, LIMIT_6H, 21600))
      return json_({ ok: false, error: 'rate' });

    const lock = LockService.getScriptLock(); lock.waitLock(8000);
    try {
      const sh = getReportsSheet_(), last = sh.getLastRow(), now = Date.now();
      if (last >= 2) {
        const start = Math.max(2, last - 499), rows = sh.getRange(start, 1, last - start + 1, REPORT_HEADERS.length).getValues();
        for (let i = rows.length - 1; i >= 0; i--) {
          const r = rows[i];
          if (!reportActive_(r, now)) continue;
          if (meters_(lat, lon, Number(r[1]), Number(r[2])) <= MERGE_METERS) {
            // Рядом уже есть отметка — засчитываем как подтверждение, новую точку не создаём
            const res = vote_(sh, start + i, device, +1);
            return json_({ ok: true, merged: true, id: r[4], confirms: res.confirms || Number(r[5]) || 0 });
          }
        }
      }
      const id = Utilities.getUuid().slice(0, 8);
      const photo = savePhoto_(d.photo, id);
      if (!photo) return json_({ ok: false, error: 'photo' });
      sh.appendRow([new Date(), lat, lon, comment, id, 0, '', device, 0, '', '', photo]);
      return json_({ ok: true, id: id, photo: photo });
    } finally { lock.releaseLock(); }
  }

  if (d.type === 'vote' || d.type === 'confirm') {
    const device = cleanDevice_(d.device), v = d.type === 'confirm' ? 1 : (Number(d.v) < 0 ? -1 : 1);
    if (!allow_('v10:' + device, 20, 600)) return json_({ ok: false, error: 'rate' });
    const lock = LockService.getScriptLock(); lock.waitLock(8000);
    try {
      const sh = getReportsSheet_(), row = findReportRow_(sh, d.id);
      if (row < 0) return json_({ ok: false, error: 'not found' });
      return json_(vote_(sh, row, device, v));
    } finally { lock.releaseLock(); }
  }

  if (d.type === 'checkPin') return json_({ ok: String(d.pin) === CREW_PIN });

  if (d.type === 'reject') {
    if (String(d.pin) !== CREW_PIN) return json_({ ok: false, error: 'bad pin' });
    const sh = getReportsSheet_(), row = findReportRow_(sh, d.id);
    if (row < 0) return json_({ ok: false, error: 'not found' });
    sh.getRange(row, 11).setValue('1');
    return json_({ ok: true });
  }

  if (d.type === 'cleaned') {
    if (String(d.pin) !== CREW_PIN) return json_({ ok: false, error: 'bad pin' });
    const now = new Date();
    if (d.kind === 'report') {
      const sh = getReportsSheet_(), row = findReportRow_(sh, d.id);
      if (row < 0) return json_({ ok: false, error: 'not found' });
      sh.getRange(row, 7).setValue(now);
    }
    getCleanedSheet_().appendRow([now, d.kind === 'report' ? 'report' : 'sensor', String(d.id).slice(0, 64)]);
    return json_({ ok: true, cleaned_at: now });
  }

  // Замер датчика
  if (d.token !== API_TOKEN) return json_({ ok: false, error: 'bad token' });
  getSheet_().appendRow([
    new Date(), d.device_id, d.lat, d.lon, d.surface_c, d.air_c,
    d.humidity, d.dew_point_c, d.risk, d.rssi, d.uptime_s, d.errors
  ]);
  return json_({ ok: true });
}

function lastRows_(sh, n) {
  const last = sh.getLastRow();
  if (last < 2) return [];
  const start = Math.max(2, last - n + 1);
  return sh.getRange(start, 1, last - start + 1, sh.getLastColumn()).getValues();
}

function doGet(e) {
  const p = (e && e.parameter) || {};

  if (p.page === 'map') {
    // Ключ 2ГИС берётся из свойств скрипта (Настройки проекта → Свойства скрипта → TWOGIS_KEY),
    // чтобы карта открывалась у всех без ввода ключа. ?demo=1 — сразу демо-режим.
    const key = String(PropertiesService.getScriptProperties().getProperty('TWOGIS_KEY') || '').replace(/[^A-Za-z0-9-]/g, '');
    const html = HtmlService.createHtmlOutputFromFile('map').getContent()
      .replace(/__SERVER_URL__/g, ScriptApp.getService().getUrl())
      .replace(/__MAP_KEY__/g, key)
      .replace(/__DEMO__/g, p.demo === '1' ? '1' : '0');
    return HtmlService.createHtmlOutput(html)
      .setTitle('Тайғақ — карта гололёда')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1');
  }

  const now = Date.now(), since = now - DAY_MS;

  if (p.history) {
    const pts = lastRows_(getSheet_(), 3000)
      .filter(function (r) { return String(r[1]) === String(p.history) && new Date(r[0]).getTime() >= since; })
      .map(function (r) { return { t: r[0], s: r[4], a: r[5], h: r[6], d: r[7], r: r[8] }; });
    return json_({ ok: true, device_id: p.history, points: pts.slice(-300) });
  }

  // Последний замер каждого датчика
  const latest = {};
  lastRows_(getSheet_(), 3000).forEach(function (row) {
    const rec = {};
    HEADERS.forEach(function (h, i) { rec[h] = row[i]; });
    latest[rec.device_id] = rec;
  });
  lastRows_(getCleanedSheet_(), 500).forEach(function (r) {
    if (r[1] === 'sensor' && latest[r[2]]) latest[r[2]].cleaned_at = r[0];
  });
  // Отметки жителей: без скрытых; неподтверждённые — 6 ч, подтверждённые — 24 ч, убранные — до суток
  const reports = lastRows_(getReportsSheet_(), 1000)
    .filter(function (r) {
      if (String(r[10]) === '1') return false;
      const age = now - new Date(r[0]).getTime();
      if (r[6]) return age < DAY_MS;
      return age >= 0 && age < (Number(r[5]) > 0 ? DAY_MS : UNVERIFIED_HOURS * 3600000);
    })
    .map(function (r) {
      return { received_at: r[0], lat: r[1], lon: r[2], comment: r[3], id: r[4], confirms: Number(r[5]) || 0,
               disputes: Number(r[8]) || 0, cleaned_at: r[6] || '', photo: String(r[11] || '') };
    });
  // Одно место — одна метка: отметки ближе MERGE_METERS к более ранней сливаются с ней
  const merged = [];
  reports.forEach(function (r) {
    const lat = Number(r.lat), lon = Number(r.lon);
    const host = merged.find(function (m) { return !m.cleaned_at === !r.cleaned_at && meters_(lat, lon, Number(m.lat), Number(m.lon)) <= MERGE_METERS; });
    if (!host) { merged.push(r); return; }
    host.confirms += 1 + r.confirms;
    host.disputes += r.disputes;
    if (!host.comment && r.comment) host.comment = r.comment;
    if (!host.photo && r.photo) host.photo = r.photo;
    if (new Date(r.received_at) > new Date(host.received_at)) host.last_at = r.received_at;
  });

  return json_({ ok: true, server_time: new Date(), devices: Object.values(latest), reports: merged });
}

// Проверка без датчика: запишет тестовую строку с device_id = "test".
function selfTest() {
  const fake = { postData: { contents: JSON.stringify({
    token: API_TOKEN, device_id: 'test', lat: 51.128, lon: 71.43,
    surface_c: -1.5, air_c: -2.0, humidity: 90, dew_point_c: -3.4,
    risk: 'yellow', rssi: -60, uptime_s: 0, errors: '' }) } };
  Logger.log(doPost(fake).getContent());
}

// Проверка антиспама: ссылка, мат, вне города, бот, слияние рядом.
function antispamTest() {
  const send = function (o) { return doPost({ postData: { contents: JSON.stringify(Object.assign({ type: 'report', device: 'selftest', t: 5000 }, o)) } }).getContent(); };
  Logger.log('ссылка:   ' + send({ lat: 51.128, lon: 71.43, comment: 'ТЕСТ www.spam.ru' }));
  Logger.log('мат:      ' + send({ lat: 51.128, lon: 71.43, comment: 'ТЕСТ бля' }));
  Logger.log('не город: ' + send({ lat: 43.24, lon: 76.89, comment: 'ТЕСТ Алматы' }));
  Logger.log('бот:      ' + send({ lat: 51.128, lon: 71.43, comment: 'ТЕСТ', hp: 'x' }));
  Logger.log('норм:     ' + send({ lat: 51.1281, lon: 71.4301, comment: 'ТЕСТ антиспам' }));
  Logger.log('рядом:    ' + doPost({ postData: { contents: JSON.stringify({ type: 'report', device: 'selftest2', t: 5000, lat: 51.12812, lon: 71.43015, comment: 'ТЕСТ рядом' }) } }).getContent());
  CacheService.getScriptCache().removeAll(['d10:selftest', 'd6h:selftest', 'd10:selftest2', 'd6h:selftest2']);
}

// Скрывает мусорные отметки (не удаляет: в таблице остаются, колонка hidden = 1):
// бессмыслица, мат, ссылки, пустые неподтверждённые, а также отметки из списка MANUAL.
function hideJunk() {
  const MANUAL = ['какашки валяются на полу', 'Тротуар: ТЕСТ — проверка отметки', 'Тротуар: голда братан коч'];
  const sh = getReportsSheet_(), last = sh.getLastRow();
  if (last < 2) return;
  const rows = sh.getRange(2, 1, last - 1, REPORT_HEADERS.length).getValues();
  let n = 0;
  rows.forEach(function (r, i) {
    if (String(r[10]) === '1') return;
    const c = String(r[3] || '').trim();
    const junk = isNonsense_(c) || !isRelevant_(c) || BAD_WORDS.test(c) || LINKS.test(c) || MANUAL.indexOf(c) >= 0 || (!c && !(Number(r[5]) > 0));
    if (junk) { sh.getRange(i + 2, 11).setValue('1'); n++; Logger.log('Скрыто: «' + c + '»'); }
  });
  Logger.log('Всего скрыто: ' + n);
}

// Удаляет тестовые данные: датчик "test" и отметки с комментарием, начинающимся на "ТЕСТ".
function clearTests() {
  const d = getSheet_(), dv = d.getDataRange().getValues();
  for (let i = dv.length - 1; i >= 1; i--) if (String(dv[i][1]) === 'test') d.deleteRow(i + 1);
  const r = getReportsSheet_(), rv = r.getDataRange().getValues();
  for (let i = rv.length - 1; i >= 1; i--) if (String(rv[i][3]).indexOf('ТЕСТ') === 0) r.deleteRow(i + 1);
  const c = getCleanedSheet_(), cv = c.getDataRange().getValues();
  for (let i = cv.length - 1; i >= 1; i--) if (String(cv[i][2]) === 'test') c.deleteRow(i + 1);
  Logger.log('Тестовые строки удалены');
}

/**
 * Тривоги для сайту розкладу (м. Олександрія).
 * Раз на хвилину питає alerts.in.ua і зберігає короткий підсумок.
 * Сайт читає підсумок через веб-застосунок (doGet). Токен лежить у Script properties → ALERTS_TOKEN.
 */

const OBLAST_UID = 15; // Кіровоградська область
const TYPES = {
  air_raid: 'Повітряна тривога',
  artillery_shelling: 'Загроза артобстрілу',
  urban_fights: 'Загроза вуличних боїв',
  chemical: 'Хімічна загроза',
  nuclear: 'Радіаційна загроза',
};

/** Запустіть ОДИН раз вручну: створює щохвилинний запуск і одразу оновлює дані. */
function setup() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'update')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('update').timeBased().everyMinutes(1).create();
  update();
}

/** Запитує alerts.in.ua і зберігає результат. Викликається автоматично щохвилини. */
function update() {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('ALERTS_TOKEN');
  if (!token) { console.error('Немає ALERTS_TOKEN у Script properties'); return; }

  const r = UrlFetchApp.fetch('https://api.alerts.in.ua/v1/alerts/active.json', {
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true,
  });
  const code = r.getResponseCode();
  if (code !== 200) { console.warn('alerts.in.ua відповів ' + code); return; } // старі дані лишаються

  const data = JSON.parse(r.getContentText());
  const alerts = Array.isArray(data) ? data : (data.alerts || []);
  const result = Object.assign(summarize(alerts), { checked: new Date().toISOString() });
  props.setProperty('STATE', JSON.stringify(result));
  console.log(JSON.stringify(result));
}

/** Місто Олександрія: уся область, Олександрійський район або саме місто/громада. Решта області = «поруч». */
function summarize(alerts) {
  // область визначаємо і за UID, і за назвою — на випадок, якщо якесь поле не прийде
  const inOblast = alerts.filter(a => +a.location_oblast_uid === OBLAST_UID || +a.location_uid === OBLAST_UID ||
    String(a.location_oblast || '').indexOf('Кіровоградськ') !== -1 || String(a.location_title || '').indexOf('Кіровоградськ') !== -1);
  const title = a => String(a.location_title || '');
  const ours = inOblast.filter(a =>
    (a.location_type === 'oblast' && +a.location_uid === OBLAST_UID) ||
    (a.location_type === 'raion' && title(a).indexOf('Олександрійськ') !== -1) ||
    (a.location_type !== 'raion' && /Олександрія|Олександрійська/.test(title(a)))
  );
  // спершу червоний рівень, потім найраніша за часом
  const rank = a => (a.alert_level === 'yellow' ? 1 : 0);
  const first = list => list.slice().sort((x, y) => rank(x) - rank(y) || String(x.started_at).localeCompare(String(y.started_at)))[0];
  const pack = (status, a) => {
    const level = a.alert_level === 'yellow' ? 'yellow' : 'red'; // якщо рівня немає — вважаємо червоним
    const title = level === 'yellow' && a.alert_type === 'air_raid' ? 'Попередня загроза' : (TYPES[a.alert_type] || 'Тривога');
    return { status, level, type: a.alert_type, title, place: a.location_title, since: a.started_at };
  };
  // для перевірки: які тривоги зараз є в області (без жодних персональних даних)
  const debug = { total: alerts.length, oblast: inOblast.map(a => `${a.location_title} [${a.location_type}, ${a.alert_level || '-'}]`).slice(0, 10) };
  if (ours.length) return Object.assign(pack('alert', first(ours)), { debug });
  if (inOblast.length) return Object.assign(pack('partial', first(inOblast)), { debug });
  return { status: 'clear', debug };
}

/** Веб-застосунок: віддає збережений підсумок сайту. */
function doGet() {
  let out = { status: 'unknown', error: 'ще немає даних' };
  const raw = PropertiesService.getScriptProperties().getProperty('STATE');
  if (raw) {
    const s = JSON.parse(raw);
    // дані старші 5 хвилин вважаємо застарілими — сайт тоді просто ховає банер
    out = (Date.now() - Date.parse(s.checked) < 5 * 60 * 1000) ? s : { status: 'unknown', error: 'дані застаріли', checked: s.checked };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

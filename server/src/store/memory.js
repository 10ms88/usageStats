// Хранилище в памяти: для тестов и локальной разработки без базы.
// Это эталон контракта хранилища — YDB-реализация (ydb.js) ведёт себя так же.
// Все времена — строки «ГГГГ-ММ-ДД ЧЧ:ММ:СС» в UTC, поэтому их можно сравнивать как строки.
//
//   device:      { id, name, token_hash, created_at, last_seen_at, last_snapshot_at, last_seq, agent_version,
//                  active_app, active_title, activity_at }  — active_* — окно на переднем плане в последнем снимке
//                — компьютер ребёнка (id — UUID; token_hash — SHA-256 токена агента) или айфон (kind: 'phone')
//   pair_code:   { code_hash, name, created_at, expires_at }  — одноразовый код подключения агента
//   snapshot:    { device_id, seq, collected_at, received_at, payload }  — сырой снимок (payload — JSON-строка)
//   app:         { id, product, category, path, first_seen_at }  — справочник программ (id — имя exe в нижнем регистре)
//   app_session: { device_id, app_id, started_at, last_seen_at, win_user, foreground_minutes, active_seconds, last_title }
//                — сессия работы программы; active_seconds — сколько окно было активным (по данным помощника)
//   rule:        { id, device_id, app_id, category, limit_minutes, allowed_from, allowed_to, created_at }
//                — лимит в минутах за день и/или разрешённое время «ЧЧ:ММ»; без app_id и category — на весь компьютер
//   alert:       { device_id, rule_id, day, kind, created_at, message }  — тревога (kind: limit | time), одна в день
//   phone_event: { device_id, id, event, app_id }  — событие «Быстрых команд» айфона (event: open | close; id — время в мкс)
//   page_time:   { device_id, day, app_id, title, seconds, first_at, last_at }  — активное время вкладки браузера
//                за местный день (title — заголовок без хвоста браузера)

export function createMemoryStore() {
  const devices = new Map();
  const pairCodes = new Map();
  const snapshots = new Map(); // `${device_id}:${seq}`
  const apps = new Map();
  const sessions = new Map(); // `${device_id}|${app_id}|${started_at}`
  const rules = new Map();
  const alerts = new Map(); // `${device_id}|${rule_id}|${day}|${kind}`
  const pageTimes = new Map(); // `${device_id}|${day}|${app_id}|${title}`

  const phoneEvents = new Map(); // `${device_id}|${id}`

  const copy = (x) => (x ? { ...x } : null);
  const all = (map, filter = () => true) => [...map.values()].filter(filter).map(copy);

  return {
    async ensureSchema() {},
    async close() {},

    // --- устройства ---
    async listDevices() {
      return all(devices);
    },
    async getDevice(id) {
      return copy(devices.get(id));
    },
    async getDeviceByTokenHash(hash) {
      return all(devices, (d) => d.token_hash === hash)[0] ?? null;
    },
    async upsertDevice(d) {
      devices.set(d.id, { ...d });
    },
    async deleteDevice(id) {
      devices.delete(id);
      for (const [k, s] of sessions) if (s.device_id === id) sessions.delete(k);
      for (const [k, s] of snapshots) if (s.device_id === id) snapshots.delete(k);
      for (const [k, r] of rules) if (r.device_id === id) rules.delete(k);
      for (const [k, a] of alerts) if (a.device_id === id) alerts.delete(k);
      for (const [k, e] of phoneEvents) if (e.device_id === id) phoneEvents.delete(k);
      for (const [k, p] of pageTimes) if (p.device_id === id) pageTimes.delete(k);
    },

    // --- коды подключения ---
    async insertPairCode(p) {
      pairCodes.set(p.code_hash, { ...p });
    },
    /** Забирает код (одноразовый): возвращает запись и удаляет её. */
    async takePairCode(hash) {
      const p = pairCodes.get(hash);
      pairCodes.delete(hash);
      return copy(p);
    },
    async deleteExpiredPairCodes(now) {
      for (const [k, p] of pairCodes) if (p.expires_at < now) pairCodes.delete(k);
    },

    // --- снимки ---
    async hasSnapshot(deviceId, seq) {
      return snapshots.has(`${deviceId}:${seq}`);
    },
    async insertSnapshot(s) {
      snapshots.set(`${s.device_id}:${s.seq}`, { ...s });
    },
    /** Время сбора снимков устройства в [from, to). */
    async listSnapshotTimes(deviceId, from, to) {
      return all(snapshots, (s) => s.device_id === deviceId && s.collected_at >= from && s.collected_at < to).map((s) => s.collected_at);
    },
    async deleteSnapshotsBefore(time) {
      let n = 0;
      for (const [k, s] of snapshots) if (s.received_at < time) snapshots.delete(k), n++;
      return n;
    },

    // --- программы ---
    async listApps() {
      return all(apps);
    },
    async upsertApp(a) {
      apps.set(a.id, { ...a });
    },

    // --- сессии программ ---
    /** Сессии устройства, пересекающиеся с [from, to): last_seen_at >= from и started_at < to. */
    async listSessions(deviceId, from, to) {
      return all(sessions, (s) => s.device_id === deviceId && s.last_seen_at >= from && s.started_at < to);
    },
    async upsertSessions(list) {
      for (const s of list) sessions.set(`${s.device_id}|${s.app_id}|${s.started_at}`, { ...s });
    },
    async listAllSessions() {
      return all(sessions);
    },

    // --- вкладки браузеров ---
    async listPageTimes(deviceId, day) {
      return all(pageTimes, (p) => p.device_id === deviceId && p.day === day);
    },
    async upsertPageTimes(list) {
      for (const p of list) pageTimes.set(`${p.device_id}|${p.day}|${p.app_id}|${p.title}`, { ...p });
    },
    /** Удаляет вкладки за дни раньше day («ГГГГ-ММ-ДД»). */
    async deletePageTimesBefore(day) {
      let n = 0;
      for (const [k, p] of pageTimes) if (p.day < day) pageTimes.delete(k), n++;
      return n;
    },

    // --- события айфонов ---
    async insertPhoneEvent(e) {
      phoneEvents.set(`${e.device_id}|${e.id}`, { ...e });
    },
    /** Последние limit событий устройства, новые первыми. */
    async listPhoneEvents(deviceId, limit) {
      return all(phoneEvents, (e) => e.device_id === deviceId).sort((a, b) => b.id - a.id).slice(0, limit);
    },
    async deletePhoneEventsBefore(id) {
      for (const [k, e] of phoneEvents) if (e.id < id) phoneEvents.delete(k);
    },

    // --- правила ---
    async listRules(deviceId) {
      return all(rules, (r) => deviceId === undefined || r.device_id === deviceId);
    },
    async upsertRule(r) {
      rules.set(r.id, { ...r });
    },
    async deleteRule(id) {
      const found = rules.delete(id);
      for (const [k, a] of alerts) if (a.rule_id === id) alerts.delete(k);
      return found;
    },

    // --- тревоги ---
    async listAlerts(deviceId, day) {
      return all(alerts, (a) => (deviceId === undefined || a.device_id === deviceId) && (day === undefined || a.day === day));
    },
    /** Записывает тревогу, если такой ещё нет. true — записана впервые. */
    async insertAlert(a) {
      const k = `${a.device_id}|${a.rule_id}|${a.day}|${a.kind}`;
      if (alerts.has(k)) return false;
      alerts.set(k, { ...a });
      return true;
    },
  };
}

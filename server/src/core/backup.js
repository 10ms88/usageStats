// Резервная копия всех данных одним JSON-файлом и восстановление из него (как в costs).
// Сырые снимки (snapshots) и коды подключения в копию не входят: снимки живут 30 дней,
// а сессии программ, построенные из них, сохраняются.

export const BACKUP_FORMAT = 'parents-control-backup';
export const TABLES = ['devices', 'apps', 'app_sessions', 'rules', 'alerts_sent'];

const nowUtc = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

export async function exportBackup(store) {
  const [devices, apps, app_sessions, rules, alerts_sent] = await Promise.all([
    store.listDevices(), store.listApps(), store.listAllSessions(), store.listRules(), store.listAlerts(),
  ]);
  return { format: BACKUP_FORMAT, version: 1, created_at: nowUtc(), tables: { devices, apps, app_sessions, rules, alerts_sent } };
}

export const backupCounts = (data) => Object.fromEntries(TABLES.map((t) => [t, data.tables[t]?.length ?? 0]));

export function validateBackup(data) {
  if (data?.format !== BACKUP_FORMAT || !data.tables) throw new Error('Это не файл резервной копии ParentsControl');
  for (const t of TABLES) if (!Array.isArray(data.tables[t])) throw new Error(`В копии нет таблицы ${t}`);
  return data;
}

/** Записывает копию в пустую базу. Отказывается, если данные уже есть. */
export async function importBackup(store, data) {
  validateBackup(data);
  if ((await store.listDevices()).length) throw new Error('В базе уже есть данные: восстановление выполняется только в пустую базу');
  const t = data.tables;
  for (const d of t.devices) await store.upsertDevice(d);
  for (const a of t.apps) await store.upsertApp(a);
  for (let i = 0; i < t.app_sessions.length; i += 500) await store.upsertSessions(t.app_sessions.slice(i, i + 500));
  for (const r of t.rules) await store.upsertRule(r);
  for (const a of t.alerts_sent) await store.insertAlert(a);
  return backupCounts(await exportBackup(store));
}

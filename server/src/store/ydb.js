// Хранилище на YDB (Yandex Database). Контракт тот же, что у memory.js.
// Подключение и приёмы — как в проекте costs (src/store/ydb.js).
//
// Типы: числа — Int64/Int32, время — Utf8 «ГГГГ-ММ-ДД ЧЧ:ММ:СС» в UTC (сравнивается как строка).
// Тяжёлый JSON снимка лежит в отдельной таблице snapshot_payloads, чтобы отчёты
// читали только лёгкие строки snapshots. Частые выборки идут по вторичным индексам.

import { Driver } from '@ydbjs/core';
import { query, unsafe } from '@ydbjs/query';
import { Int32, Int64, Text, TextType, Int32Type } from '@ydbjs/value/primitive';
import { Optional } from '@ydbjs/value/optional';
import { List } from '@ydbjs/value/list';
import { Struct } from '@ydbjs/value/struct';

// ---------- схема ----------

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS devices (
    id Utf8 NOT NULL,
    name Utf8 NOT NULL,
    token_hash Utf8 NOT NULL,
    created_at Utf8 NOT NULL,
    last_seen_at Utf8,
    last_snapshot_at Utf8,
    last_seq Int64 NOT NULL,
    agent_version Utf8,
    active_app Utf8,
    active_title Utf8,
    activity_at Utf8,
    health Utf8,
    kind Utf8,
    PRIMARY KEY (id),
    INDEX idx_token GLOBAL ON (token_hash)
  )`,
  `CREATE TABLE IF NOT EXISTS pair_codes (
    code_hash Utf8 NOT NULL,
    name Utf8 NOT NULL,
    created_at Utf8 NOT NULL,
    expires_at Utf8 NOT NULL,
    PRIMARY KEY (code_hash)
  )`,
  // лёгкая часть снимка: для дедупликации по seq и времени работы компьютера
  `CREATE TABLE IF NOT EXISTS snapshots (
    device_id Utf8 NOT NULL,
    seq Int64 NOT NULL,
    collected_at Utf8 NOT NULL,
    received_at Utf8 NOT NULL,
    PRIMARY KEY (device_id, seq),
    INDEX idx_collected GLOBAL ON (device_id, collected_at),
    INDEX idx_received GLOBAL ON (received_at)
  )`,
  // сырой JSON снимка, хранится 30 дней (чистит ночной таймер)
  `CREATE TABLE IF NOT EXISTS snapshot_payloads (
    device_id Utf8 NOT NULL,
    seq Int64 NOT NULL,
    received_at Utf8 NOT NULL,
    payload Utf8 NOT NULL,
    PRIMARY KEY (device_id, seq),
    INDEX idx_received GLOBAL ON (received_at)
  )`,
  `CREATE TABLE IF NOT EXISTS apps (
    id Utf8 NOT NULL,
    product Utf8,
    category Utf8 NOT NULL,
    path Utf8,
    first_seen_at Utf8 NOT NULL,
    PRIMARY KEY (id)
  )`,
  `CREATE TABLE IF NOT EXISTS app_sessions (
    device_id Utf8 NOT NULL,
    app_id Utf8 NOT NULL,
    started_at Utf8 NOT NULL,
    last_seen_at Utf8 NOT NULL,
    win_user Utf8,
    foreground_minutes Int32 NOT NULL,
    active_seconds Int32,
    last_title Utf8,
    PRIMARY KEY (device_id, app_id, started_at),
    INDEX idx_seen GLOBAL ON (device_id, last_seen_at)
  )`,
  `CREATE TABLE IF NOT EXISTS rules (
    id Int64 NOT NULL,
    device_id Utf8 NOT NULL,
    app_id Utf8,
    category Utf8,
    limit_minutes Int32,
    allowed_from Utf8,
    allowed_to Utf8,
    created_at Utf8 NOT NULL,
    PRIMARY KEY (id)
  )`,
  `CREATE TABLE IF NOT EXISTS alerts_sent (
    device_id Utf8 NOT NULL,
    rule_id Int64 NOT NULL,
    day Utf8 NOT NULL,
    kind Utf8 NOT NULL,
    created_at Utf8 NOT NULL,
    message Utf8 NOT NULL,
    PRIMARY KEY (device_id, rule_id, day, kind)
  )`,
  // активное время вкладок браузеров за местный день (агент 0.5.0; для старых агентов — по заголовку окна)
  `CREATE TABLE IF NOT EXISTS page_times (
    device_id Utf8 NOT NULL,
    day Utf8 NOT NULL,
    app_id Utf8 NOT NULL,
    title Utf8 NOT NULL,
    seconds Int32 NOT NULL,
    first_at Utf8 NOT NULL,
    last_at Utf8 NOT NULL,
    PRIMARY KEY (device_id, day, app_id, title),
    INDEX idx_day GLOBAL ON (day)
  )`,
  // события «Быстрых команд» айфона; id — время в микросекундах
  `CREATE TABLE IF NOT EXISTS phone_events (
    device_id Utf8 NOT NULL,
    id Int64 NOT NULL,
    event Utf8 NOT NULL,
    app_id Utf8,
    PRIMARY KEY (device_id, id)
  )`,
];

// Колонки, добавленные после первого выпуска: [таблица, колонка, ALTER TABLE ...]
export const MIGRATIONS = [
  // активное окно (помощник в сеансе пользователя, агент 0.2.0)
  ['devices', 'active_app', 'ALTER TABLE devices ADD COLUMN active_app Utf8'],
  ['devices', 'active_title', 'ALTER TABLE devices ADD COLUMN active_title Utf8'],
  ['devices', 'activity_at', 'ALTER TABLE devices ADD COLUMN activity_at Utf8'],
  ['app_sessions', 'active_seconds', 'ALTER TABLE app_sessions ADD COLUMN active_seconds Int32'],
  ['app_sessions', 'last_title', 'ALTER TABLE app_sessions ADD COLUMN last_title Utf8'],
  // здоровье агента: загрузка Windows, сон, прощание (агент 0.4.0)
  ['devices', 'health', 'ALTER TABLE devices ADD COLUMN health Utf8'],
  // вид устройства: NULL — компьютер, phone — айфон
  ['devices', 'kind', 'ALTER TABLE devices ADD COLUMN kind Utf8'],
];

// ---------- значения ----------

const i64 = (v) => new Int64(BigInt(v));
const i32 = (v) => new Int32(v);
const txt = (v) => new Text(v);
const optI32 = (v) => new Optional(v == null ? null : i32(v), new Int32Type());
const optTxt = (v) => new Optional(v == null ? null : txt(v), new TextType());

/** Строка результата → обычный объект: bigint → number. */
function plain(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = typeof v === 'bigint' ? Number(v) : v ?? null;
  return out;
}
const rows = (resultSets, i = 0) => (resultSets[i] || []).map(plain);

const sessionStruct = (s) =>
  new Struct({
    device_id: txt(s.device_id),
    app_id: txt(s.app_id),
    started_at: txt(s.started_at),
    last_seen_at: txt(s.last_seen_at),
    win_user: optTxt(s.win_user),
    foreground_minutes: i32(s.foreground_minutes ?? 0),
    active_seconds: optI32(s.active_seconds),
    last_title: optTxt(s.last_title),
  });

const pageStruct = (p) =>
  new Struct({
    device_id: txt(p.device_id),
    day: txt(p.day),
    app_id: txt(p.app_id),
    title: txt(p.title),
    seconds: i32(p.seconds),
    first_at: txt(p.first_at),
    last_at: txt(p.last_at),
  });

// ---------- хранилище ----------

/**
 * @param {object} opts
 * @param {string} opts.connectionString  например grpc://localhost:2136/local
 *   или grpcs://ydb.serverless.yandexcloud.net:2135/ru-central1/...
 * @param {import('@ydbjs/auth').CredentialsProvider} [opts.credentialsProvider]
 */
export async function createYdbStore({ connectionString, credentialsProvider }) {
  const driver = new Driver(connectionString, credentialsProvider ? { credentialsProvider } : {});
  await driver.ready();
  const sql = query(driver);

  return {
    driver,

    /** Создаёт таблицы, если их нет. */
    async ensureSchema() {
      for (const ddl of SCHEMA) await sql`${unsafe(ddl)}`;
      for (const [, column, ddl] of MIGRATIONS) {
        try {
          await sql`${unsafe(ddl)}`;
        } catch (e) {
          const msg = `${e?.message ?? e} ${JSON.stringify(e?.issues ?? '')}`;
          if (!msg.includes(column) && !/already exists|duplicate/i.test(msg)) throw e;
        }
      }
    },

    // --- устройства ---
    async listDevices() {
      return rows(await sql`SELECT * FROM devices`);
    },
    async getDevice(id) {
      return rows(await sql`SELECT * FROM devices WHERE id = ${txt(id)}`)[0] ?? null;
    },
    async getDeviceByTokenHash(hash) {
      return rows(await sql`SELECT * FROM devices VIEW idx_token WHERE token_hash = ${txt(hash)}`)[0] ?? null;
    },
    async upsertDevice(d) {
      await sql`UPSERT INTO devices (id, name, token_hash, created_at, last_seen_at, last_snapshot_at, last_seq, agent_version,
          active_app, active_title, activity_at, health, kind)
        VALUES (${txt(d.id)}, ${txt(d.name)}, ${txt(d.token_hash)}, ${txt(d.created_at)}, ${optTxt(d.last_seen_at)},
                ${optTxt(d.last_snapshot_at)}, ${i64(d.last_seq ?? 0)}, ${optTxt(d.agent_version)},
                ${optTxt(d.active_app)}, ${optTxt(d.active_title)}, ${optTxt(d.activity_at)}, ${optTxt(d.health)}, ${optTxt(d.kind)})`;
    },
    async deleteDevice(id) {
      const d = txt(id);
      await sql.begin(async (tx) => {
        await tx`DELETE FROM app_sessions WHERE device_id = ${d}`;
        await tx`DELETE FROM snapshots WHERE device_id = ${d}`;
        await tx`DELETE FROM snapshot_payloads WHERE device_id = ${d}`;
        await tx`DELETE FROM rules WHERE device_id = ${d}`;
        await tx`DELETE FROM alerts_sent WHERE device_id = ${d}`;
        await tx`DELETE FROM page_times WHERE device_id = ${d}`;
        await tx`DELETE FROM phone_events WHERE device_id = ${d}`;
        await tx`DELETE FROM devices WHERE id = ${d}`;
      });
    },

    // --- коды подключения ---
    async insertPairCode(p) {
      await sql`INSERT INTO pair_codes (code_hash, name, created_at, expires_at)
        VALUES (${txt(p.code_hash)}, ${txt(p.name)}, ${txt(p.created_at)}, ${txt(p.expires_at)})`;
    },
    async takePairCode(hash) {
      return sql.begin(async (tx) => {
        const found = rows(await tx`SELECT * FROM pair_codes WHERE code_hash = ${txt(hash)}`)[0] ?? null;
        if (found) await tx`DELETE FROM pair_codes WHERE code_hash = ${txt(hash)}`;
        return found;
      });
    },
    async deleteExpiredPairCodes(now) {
      await sql`DELETE FROM pair_codes WHERE expires_at < ${txt(now)}`;
    },

    // --- снимки ---
    async hasSnapshot(deviceId, seq) {
      return rows(await sql`SELECT seq FROM snapshots WHERE device_id = ${txt(deviceId)} AND seq = ${i64(seq)}`).length > 0;
    },
    async insertSnapshot(s) {
      await sql.begin(async (tx) => {
        await tx`UPSERT INTO snapshots (device_id, seq, collected_at, received_at)
          VALUES (${txt(s.device_id)}, ${i64(s.seq)}, ${txt(s.collected_at)}, ${txt(s.received_at)})`;
        await tx`UPSERT INTO snapshot_payloads (device_id, seq, received_at, payload)
          VALUES (${txt(s.device_id)}, ${i64(s.seq)}, ${txt(s.received_at)}, ${txt(s.payload)})`;
      });
    },
    async listSnapshotTimes(deviceId, from, to) {
      const list = rows(await sql`SELECT collected_at FROM snapshots VIEW idx_collected
        WHERE device_id = ${txt(deviceId)} AND collected_at >= ${txt(from)} AND collected_at < ${txt(to)}`);
      return list.map((r) => r.collected_at);
    },
    /** Удаляет снимки, полученные раньше time. Возвращает число удалённых. */
    async deleteSnapshotsBefore(time) {
      let total = 0;
      for (;;) {
        const old = rows(await sql`SELECT device_id, seq FROM snapshots VIEW idx_received WHERE received_at < ${txt(time)} LIMIT 500`);
        if (!old.length) break;
        const keys = new List(...old.map((r) => new Struct({ device_id: txt(r.device_id), seq: i64(r.seq) })));
        await sql`DELETE FROM snapshots ON SELECT * FROM AS_TABLE(${keys})`;
        await sql`DELETE FROM snapshot_payloads ON SELECT * FROM AS_TABLE(${keys})`;
        total += old.length;
      }
      // осиротевшие тела снимков (на случай сбоя между двумя DELETE выше)
      await sql`DELETE FROM snapshot_payloads WHERE received_at < ${txt(time)}`;
      return total;
    },

    // --- программы ---
    async listApps() {
      return rows(await sql`SELECT * FROM apps`);
    },
    async upsertApp(a) {
      await sql`UPSERT INTO apps (id, product, category, path, first_seen_at)
        VALUES (${txt(a.id)}, ${optTxt(a.product)}, ${txt(a.category)}, ${optTxt(a.path)}, ${txt(a.first_seen_at)})`;
    },

    // --- сессии программ ---
    async listSessions(deviceId, from, to) {
      return rows(await sql`SELECT * FROM app_sessions VIEW idx_seen
        WHERE device_id = ${txt(deviceId)} AND last_seen_at >= ${txt(from)} AND started_at < ${txt(to)}`);
    },
    async upsertSessions(list) {
      for (let i = 0; i < list.length; i += 200) {
        const batch = new List(...list.slice(i, i + 200).map(sessionStruct));
        await sql`UPSERT INTO app_sessions SELECT * FROM AS_TABLE(${batch})`;
      }
    },
    async listAllSessions() {
      return rows(await sql`SELECT * FROM app_sessions`);
    },

    // --- вкладки браузеров ---
    async listPageTimes(deviceId, day) {
      return rows(await sql`SELECT * FROM page_times WHERE device_id = ${txt(deviceId)} AND day = ${txt(day)}`);
    },
    async upsertPageTimes(list) {
      for (let i = 0; i < list.length; i += 200) {
        const batch = new List(...list.slice(i, i + 200).map(pageStruct));
        await sql`UPSERT INTO page_times SELECT * FROM AS_TABLE(${batch})`;
      }
    },
    async deletePageTimesBefore(day) {
      let total = 0;
      for (;;) {
        const old = rows(await sql`SELECT device_id, day, app_id, title FROM page_times VIEW idx_day WHERE day < ${txt(day)} LIMIT 500`);
        if (!old.length) break;
        const keys = new List(...old.map((r) => new Struct({ device_id: txt(r.device_id), day: txt(r.day), app_id: txt(r.app_id), title: txt(r.title) })));
        await sql`DELETE FROM page_times ON SELECT * FROM AS_TABLE(${keys})`;
        total += old.length;
      }
      return total;
    },

    // --- события айфонов ---
    async insertPhoneEvent(e) {
      await sql`UPSERT INTO phone_events (device_id, id, event, app_id)
        VALUES (${txt(e.device_id)}, ${i64(e.id)}, ${txt(e.event)}, ${optTxt(e.app_id)})`;
    },
    async listPhoneEvents(deviceId, limit) {
      return rows(await sql`SELECT * FROM phone_events WHERE device_id = ${txt(deviceId)} ORDER BY id DESC LIMIT ${unsafe(String(Number(limit)))}`);
    },
    async deletePhoneEventsBefore(id) {
      await sql`DELETE FROM phone_events WHERE id < ${i64(id)}`;
    },

    // --- правила ---
    async listRules(deviceId) {
      return rows(deviceId === undefined ? await sql`SELECT * FROM rules` : await sql`SELECT * FROM rules WHERE device_id = ${txt(deviceId)}`);
    },
    async upsertRule(r) {
      await sql`UPSERT INTO rules (id, device_id, app_id, category, limit_minutes, allowed_from, allowed_to, created_at)
        VALUES (${i64(r.id)}, ${txt(r.device_id)}, ${optTxt(r.app_id)}, ${optTxt(r.category)}, ${optI32(r.limit_minutes)},
                ${optTxt(r.allowed_from)}, ${optTxt(r.allowed_to)}, ${txt(r.created_at)})`;
    },
    async deleteRule(id) {
      return sql.begin(async (tx) => {
        const found = rows(await tx`SELECT id FROM rules WHERE id = ${i64(id)}`).length > 0;
        if (found) {
          await tx`DELETE FROM rules WHERE id = ${i64(id)}`;
          await tx`DELETE FROM alerts_sent WHERE rule_id = ${i64(id)}`;
        }
        return found;
      });
    },

    // --- тревоги ---
    async listAlerts(deviceId, day) {
      if (deviceId === undefined) return rows(await sql`SELECT * FROM alerts_sent`);
      if (day === undefined) return rows(await sql`SELECT * FROM alerts_sent WHERE device_id = ${txt(deviceId)}`);
      return rows(await sql`SELECT * FROM alerts_sent WHERE device_id = ${txt(deviceId)} AND day = ${txt(day)}`);
    },
    async insertAlert(a) {
      return sql.begin(async (tx) => {
        const exists =
          rows(await tx`SELECT kind FROM alerts_sent WHERE device_id = ${txt(a.device_id)} AND rule_id = ${i64(a.rule_id)}
            AND day = ${txt(a.day)} AND kind = ${txt(a.kind)}`).length > 0;
        if (exists) return false;
        await tx`INSERT INTO alerts_sent (device_id, rule_id, day, kind, created_at, message)
          VALUES (${txt(a.device_id)}, ${i64(a.rule_id)}, ${txt(a.day)}, ${txt(a.kind)}, ${txt(a.created_at)}, ${txt(a.message)})`;
        return true;
      });
    },

    async close() {
      driver.close();
    },
  };
}

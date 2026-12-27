import { createMemoryStore } from '../src/store/memory.js';
import { createApi } from '../src/core/api.js';

export const config = { PARENT_PASSWORD: 'parent-pass-1', SESSION_SECRET: 'test-secret-0123456789', REPORT_TZ: 'Europe/Moscow' };

export function setup({ extraConfig = {}, agentFile, sendToMax } = {}) {
  const store = createMemoryStore();
  const api = createApi({ store, config: { ...config, ...extraConfig }, agentFile, sendToMax });
  let cookie = '';
  const call = async (method, path, body, headers = {}) => {
    const res = await api(
      new Request(`http://localhost${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    if ((res.headers.get('content-type') || '').startsWith('application/octet-stream')) return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
    return { status: res.status, body: await res.json() };
  };
  return { store, api, call, logout: () => (cookie = '') };
}

/** Снимок протокола 1 в момент iso (с московским сдвигом) со списком программ. */
export function snapshot(deviceId, seq, iso, programs) {
  return {
    protocol: 1,
    device_id: deviceId,
    agent_version: '0.1.0',
    collected_at: iso,
    seq,
    sessions: [{ session_id: 1, user: 'DESKTOP\\Sasha', state: 'active', locked: false }],
    processes: programs.map(([name, startedAt, product], i) => ({
      pid: 1000 + i,
      name,
      path: `C:\\Games\\${name}`,
      session_id: 1,
      started_at: startedAt,
      ...(product ? { product } : {}),
    })),
  };
}

/** Последовательность снимков каждые 5 минут: from, to — «ЧЧ:ММ» по Москве 2026-12-16. */
export function msk(hhmm, day = '2026-12-16') {
  return `${day}T${hhmm}:00+03:00`;
}
export function* every5(from, to) {
  let [h, m] = from.split(':').map(Number);
  const [th, tm] = to.split(':').map(Number);
  while (h * 60 + m <= th * 60 + tm) {
    yield `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    m += 5;
    if (m >= 60) (h += 1), (m -= 60);
  }
}

// Автообновление агента. Деплой кладёт новую сборку в Object Storage и задаёт функции
// AGENT_VERSION, AGENT_SHA256, AGENT_SIZE. Агент старее этой версии получает в ответе на снимок
// { update: { version, sha256, size } } и скачивает файл кусками через /api/v1/agent/download:
// ответ Cloud Function ограничен 3,5 МБ, а сборка весит около 6,5 МБ.

export const CHUNK = 2 * 1024 * 1024;

/** Выпуск агента из настроек функции или null, если обновления не настроены. */
export function agentRelease(config) {
  const version = config.AGENT_VERSION;
  const sha256 = config.AGENT_SHA256;
  const size = Number(config.AGENT_SIZE);
  if (!/^\d+\.\d+\.\d+$/.test(version || '') || !/^[0-9a-f]{64}$/.test(sha256 || '') || !(size > 0)) return null;
  return { version, sha256, size, key: agentKey(version) };
}

export const agentKey = (version) => `agent/usagestats-${version}.exe`;

/** a новее b (версии вида 1.2.3; всё, что не разбирается, считается старым). */
export function newer(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b ?? '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0;
    const y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x !== y) return x > y;
  }
  return false;
}

/** Что сказать агенту версии current: { version, sha256, size } или null. */
export function updateFor(config, current) {
  const r = agentRelease(config);
  return r && newer(r.version, current) ? { version: r.version, sha256: r.sha256, size: r.size } : null;
}

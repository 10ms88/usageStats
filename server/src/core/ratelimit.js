// Ограничение частоты в памяти экземпляра функции. Экземпляров немного (их число ограничено
// политикой масштабирования при деплое), поэтому такой счётчик отсекает перебор паролей и кодов
// и не даёт мусорным токенам доходить до базы.

export const CLIENT_IP_HEADER = 'x-pc-client-ip'; // выставляет только handler.js / server.js, клиентский заголовок затирается

export class RateLimiter {
  /** @param {{ limit: number, windowMs: number, maxKeys?: number }} opts */
  constructor({ limit, windowMs, maxKeys = 10_000 }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this.hits = new Map(); // key -> [времена попаданий]
  }

  #recent(key, now) {
    const list = (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }

  /** true, если лимит для key уже исчерпан. */
  blocked(key, now = Date.now()) {
    return this.#recent(key, now).length >= this.limit;
  }

  /** Учитывает попадание (например, неудачную попытку). */
  hit(key, now = Date.now()) {
    const list = this.#recent(key, now);
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value); // самый старый ключ
  }

  /** Сколько секунд ждать до снятия блокировки. */
  retryAfter(key, now = Date.now()) {
    const list = this.#recent(key, now);
    return list.length ? Math.ceil((list[0] + this.windowMs - now) / 1000) : 0;
  }
}

export const clientIp = (request) => request.headers.get(CLIENT_IP_HEADER) || 'unknown';

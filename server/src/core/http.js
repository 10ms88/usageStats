// Общие помощники HTTP: ошибка с кодом, JSON-ответ, чтение тела.

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });

const MAX_BODY = 2 * 1024 * 1024; // снимок с тысячей процессов — около 300 КБ

export async function readBody(request) {
  const type = request.headers.get('Content-Type') || '';
  if (!type.includes('application/json')) throw new HttpError(415, 'Ожидается JSON');
  const raw = await request.text();
  if (raw.length > MAX_BODY) throw new HttpError(413, 'Слишком большой запрос');
  try {
    const body = JSON.parse(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new HttpError(400, 'Некорректный JSON');
  }
}

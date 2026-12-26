import { createHash, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { sendTelegramMessage } from '../notifier.js';
import { compareSheetRows, formatSheetNotifications } from './changes.js';
import { fetchSheetRows, parseSheetUrl } from './source.js';
import { SHEETS_ENV_KEYS } from './settings.js';
import { createSheetStore } from './store.js';

const hash = (input) => createHash('sha256').update(input).digest();
const errorCode = (error) => error.code ?? error.name;

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 4096) {
      request.resume();
      throw new Error('Request body exceeds 4096 bytes');
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createSheetWatcher(env = process.env, dependencies = {}) {
  const [databaseUrl, token, chatId, apiToken] = SHEETS_ENV_KEYS.map((name) => env[name]);
  if (!databaseUrl || !token || !chatId || !apiToken) {
    if (databaseUrl || token || apiToken) {
      console.warn('Google Sheets watcher disabled: set all of', SHEETS_ENV_KEYS.join(', '));
    }
    return null;
  }

  const {
    store = createSheetStore(databaseUrl),
    fetchRows = fetchSheetRows,
    sendMessage = sendTelegramMessage,
  } = dependencies;
  const apiHash = hash(`Bearer ${apiToken}`);
  let schemaReady;
  let running;
  let timer;
  let stopping = false;

  function prepare() {
    schemaReady ??= store.initialize().catch((error) => {
      schemaReady = undefined;
      throw error;
    });
    return schemaReady;
  }

  async function inspect(watch) {
    let snapshot;
    try {
      snapshot = await fetchRows(watch);
      if (watch.snapshot.length && !snapshot.length) throw new Error('CSV returned no data rows');
    } catch (error) {
      // Do not overwrite a baseline when the export is invalid or temporarily unavailable.
      const message = error instanceof TypeError ? 'Google Sheets request failed' : error.message;
      console.warn(`Sheet ${watch.id}: ${message}`);
      return { error: message.slice(0, 300) };
    }
    const changes = compareSheetRows(watch.snapshot, snapshot);
    return { snapshot, messages: formatSheetNotifications(watch.url, changes, watch.names) };
  }

  async function deliver(text) {
    try {
      await sendMessage({ token, chatId, text, timeoutMs: 10_000 });
      return true;
    } catch (error) {
      const status = /^Telegram returned HTTP \d+$/.test(error.message) ? error.message : errorCode(error);
      console.warn('Sheets Telegram delivery will retry:', status);
      return false;
    }
  }

  async function run() {
    await prepare();
    for (const { id } of await store.dueIds()) {
      if (stopping) return;
      await store.check(id, inspect);
    }
    // This watcher sends to one group. Pace deliveries to stay within its rate limit.
    for (let i = 0; i < 12 && !stopping; i += 1) {
      if (!(await store.deliverNext(deliver))) break;
      await delay(3100);
    }
  }

  function tick() {
    if (running || stopping) return running;
    running = run().catch((error) => {
      console.error('Google Sheets watcher error:', errorCode(error));
    }).finally(() => { running = undefined; });
    return running;
  }

  return {
    start() {
      timer = setInterval(tick, 15_000);
      timer.unref();
      tick();
    },
    async stop() {
      stopping = true;
      clearInterval(timer);
      await running;
      await store.close();
    },
    async handle(request, response, sendJson) {
      if (!timingSafeEqual(hash(request.headers.authorization ?? ''), apiHash)) {
        return sendJson(response, 401, { error: 'A valid bearer token is required' });
      }
      if (!['GET', 'POST'].includes(request.method)) {
        response.setHeader('Allow', 'GET, POST');
        return sendJson(response, 405, { error: 'Method not allowed' });
      }
      let sheet;
      if (request.method === 'POST') {
        try {
          const body = await readBody(request);
          sheet = { url: parseSheetUrl(body?.url).url, headerRow: body.headerRow ?? null };
          if (body.name !== undefined) {
            if (typeof body.name !== 'string' || !body.name.trim()
                || body.name.trim().length > 100 || /[\x00-\x1f\x7f]/.test(body.name)) {
              throw new Error('name must be a single line of 1 to 100 characters');
            }
            sheet.name = body.name.trim();
          }
          if (sheet.headerRow !== null && (!Number.isInteger(sheet.headerRow)
              || sheet.headerRow < 0 || sheet.headerRow > 1000)) {
            throw new Error('headerRow must be an integer between 0 and 1000');
          }
        } catch (error) {
          return sendJson(response, 400, { error: error instanceof SyntaxError ? 'Invalid JSON' : error.message });
        }
      }

      try {
        await prepare();
        if (!sheet) return sendJson(response, 200, { intervalMinutes: 15, sheets: await store.list() });
        let watch = await store.find(sheet.url);
        if (!watch) {
          let snapshot;
          try {
            snapshot = await fetchRows(sheet);
          } catch {
            return sendJson(response, 422, { error: 'Could not read public CSV for the selected tab and header row' });
          }
          watch = await store.register(sheet, snapshot);
          if (watch) return sendJson(response, 201, { sheet: watch });
          watch = await store.find(sheet.url);
        }
        if (sheet.headerRow !== null && watch.headerRow !== sheet.headerRow) {
          return sendJson(response, 409, { error: 'This tab already has a different headerRow', sheet: watch });
        }
        if (sheet.name) watch = await store.addName(watch.id, sheet.name);
        return sendJson(response, 200, { sheet: watch });
      } catch (error) {
        console.error('Google Sheets API database error:', errorCode(error));
        return sendJson(response, 503, { error: 'Google Sheets storage is unavailable' });
      }
    },
  };
}

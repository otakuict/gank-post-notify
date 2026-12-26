import { createHash, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { sendTelegramMessage } from '../notifier.js';
import { compareSheetRows, formatSheetNotifications } from './changes.js';
import { fetchSheetRows, parseSheetUrl } from './source.js';
import { SHEETS_ENV_KEYS } from './settings.js';
import { createSheetStore } from './store.js';
import { fetchZerionCards, parseZerionUrl, ZERION_SOURCE } from './zerion.js';

const hash = (input) => createHash('sha256').update(input).digest();
const errorCode = (error) => error.code ?? error.name;
const SHEET_SOURCE = 'google-sheet';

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
    fetchCatalog = fetchZerionCards,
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
    const cards = watch.source === ZERION_SOURCE;
    let snapshot;
    try {
      snapshot = await (cards ? fetchCatalog() : fetchRows(watch));
      if (watch.snapshot.length && !snapshot.length) throw new Error('Source returned no entries');
    } catch (error) {
      // Do not overwrite a baseline when the export is invalid or temporarily unavailable.
      const message = error instanceof TypeError ? 'Source request failed' : error.message;
      console.warn(`Watch ${watch.id}: ${message}`);
      return { error: message.slice(0, 300) };
    }
    const changes = compareSheetRows(watch.snapshot, snapshot);
    return { snapshot, messages: formatSheetNotifications(watch.url, changes, watch.names, { cards }) };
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
    async handle(request, response, sendJson, site = false) {
      if (!timingSafeEqual(hash(request.headers.authorization ?? ''), apiHash)) {
        return sendJson(response, 401, { error: 'A valid bearer token is required' });
      }
      if (!['GET', 'POST'].includes(request.method)) {
        response.setHeader('Allow', 'GET, POST');
        return sendJson(response, 405, { error: 'Method not allowed' });
      }
      const source = site ? ZERION_SOURCE : SHEET_SOURCE;
      const collection = site ? 'sites' : 'sheets';
      const resource = site ? 'site' : 'sheet';
      let watchConfig;
      if (request.method === 'POST') {
        try {
          const body = await readBody(request);
          watchConfig = {
            url: site ? parseZerionUrl(body?.url) : parseSheetUrl(body?.url).url,
            headerRow: site ? null : body.headerRow ?? null,
            source,
          };
          if (body.name !== undefined) {
            if (typeof body.name !== 'string' || !body.name.trim()
                || body.name.trim().length > 100 || /[\x00-\x1f\x7f]/.test(body.name)) {
              throw new Error('name must be a single line of 1 to 100 characters');
            }
            watchConfig.name = body.name.trim();
          }
          const { headerRow } = watchConfig;
          if (headerRow !== null && (!Number.isInteger(headerRow) || headerRow < 0 || headerRow > 1000)) {
            throw new Error('headerRow must be an integer between 0 and 1000');
          }
        } catch (error) {
          return sendJson(response, 400, { error: error instanceof SyntaxError ? 'Invalid JSON' : error.message });
        }
      }

      try {
        await prepare();
        if (!watchConfig) return sendJson(response, 200, { intervalMinutes: 15, [collection]: await store.list(source) });
        let watch = await store.find(watchConfig.url);
        if (!watch) {
          let snapshot;
          try {
            snapshot = await (site ? fetchCatalog() : fetchRows(watchConfig));
          } catch {
            return sendJson(response, 422, { error: site ? 'Could not read the public Zerion catalog'
              : 'Could not read public CSV for the selected tab and header row' });
          }
          watch = await store.register(watchConfig, snapshot);
          if (watch) return sendJson(response, 201, { [resource]: watch });
          watch = await store.find(watchConfig.url);
        }
        if (watchConfig.headerRow !== null && watch.headerRow !== watchConfig.headerRow) {
          return sendJson(response, 409, { error: 'This tab already has a different headerRow', sheet: watch });
        }
        if (watchConfig.name) watch = await store.addName(watch.id, watchConfig.name);
        return sendJson(response, 200, { [resource]: watch });
      } catch (error) {
        console.error('Google Sheets API database error:', errorCode(error));
        return sendJson(response, 503, { error: 'Google Sheets storage is unavailable' });
      }
    },
  };
}

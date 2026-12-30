export const ZERION_URL = 'https://zerion-kdata.netlify.app/';
export const ZERION_SOURCE = 'zerion-catalog';

const TRADE_LABELS = new Map([
  ['open', 'Open Trade'], ['cond', 'Conditional'], ['not', 'Not for Trade'], ['wish', 'Wish list'],
]);
const SOURCE_PREFIX = new Map([
  ['P', 'https://ganknow.com/post/'], ['S', 'https://ganknow.com/services/'], ['X', 'https://pbs.twimg.com/'],
]);

export function parseZerionUrl(value) {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
  if (!url || url.origin !== new URL(ZERION_URL).origin || url.pathname !== '/'
      || url.username || url.password) {
    throw new Error('url must be the public Zerion catalog homepage');
  }
  return ZERION_URL;
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clean = (value) => typeof value === 'string' ? value.trim() : '';

function templateLines(html, name) {
  const literal = new RegExp('\\bconst\\s+' + name + '\\s*=\\s*`((?:\\\\[\\s\\S]|[^`\\\\])*)`').exec(html)?.[1];
  if (!literal) throw new Error(`Zerion page is missing its ${name} catalog data`);
  return literal.replace(/\\([\\`$])/g, '$1').split(/\r?\n/);
}

function parseCard(id, base, override) {
  const card = { ...base, ...override };
  if (card.h || card.del) return null;
  const [group, ...variants] = clean(card.g).split('|').map((item) => item.trim());
  const photoCount = Number(card.q);
  const sourceLink = clean(card.sl);
  const values = {
    ID: id,
    Name: clean(card.n).split('|').map((name) => name.trim()).filter(Boolean).join(', '),
    Group: group,
    Variant: variants.filter(Boolean).join(' '),
    Date: clean(card.d),
    Title: clean(card.st),
    Photos: Number.isFinite(photoCount) && photoCount >= 0 ? String(photoCount) : '',
    Source: clean(card.s),
    Trade: TRADE_LABELS.get(card.tr || 'open') ?? '',
    'Source link': /^https:\/\/[^"<>\s]+$/.test(sourceLink) ? sourceLink : '',
  };
  return { values };
}

function parseEmbeddedBase(html) {
  const base = templateLines(html, 'RAW');
  const sources = templateLines(html, 'SRC');
  return base.map((line, index) => {
    const fields = line.split('|');
    if (fields.length < 6) throw new Error('Zerion page returned an invalid embedded card');
    const [d, n, g, s, q, st] = fields;
    const encoded = sources[index] ?? '';
    const prefix = SOURCE_PREFIX.get(encoded[0]);
    return { id: index + 1, d, n, g, s, q, st, sl: prefix ? prefix + encoded.slice(1) : '' };
  });
}

export function parseZerionCatalog(html, state) {
  const sets = state?.sets;
  if (!isRecord(sets) || !Object.keys(sets).length) throw new Error('Zerion API returned no catalog state');
  const base = Object.hasOwn(state, 'base') ? state.base : parseEmbeddedBase(html);
  if (!Array.isArray(base) || !base.length) throw new Error('Zerion API returned no base catalog');

  const ids = new Set();
  const cards = base.map((card) => {
    if (!isRecord(card) || !Number.isSafeInteger(card.id) || card.id < 1 || ids.has(card.id)) {
      throw new Error('Zerion API returned an invalid base card ID');
    }
    ids.add(card.id);
    const id = String(card.id);
    const override = sets[`b${id}`];
    if (override !== undefined && !isRecord(override)) throw new Error('Zerion API returned an invalid card');
    if (!override && Object.keys(card).length === 1) throw new Error('Zerion API returned an incomplete base card');
    return parseCard(id, card, override);
  });
  for (const [id, card] of Object.entries(sets)) {
    if (!/^n[\w-]+$/.test(id)) continue;
    if (!isRecord(card)) throw new Error('Zerion API returned an invalid card');
    cards.push(parseCard(id, { q: 0 }, card));
  }
  return cards.filter(Boolean).map((card, index) => ({ number: index + 1, ...card }));
}

async function getZerionText(path, mime, fetchImpl, signal) {
  const response = await fetchImpl(new URL(path, ZERION_URL), { redirect: 'error', signal });
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim();
  if (!response.ok || contentType !== mime || !response.body) {
    await response.body?.cancel();
    throw new Error(`Zerion catalog unavailable (HTTP ${response.status})`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 2 * 1024 * 1024) throw new Error('Zerion catalog exceeds 2 MiB');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

export async function fetchZerionCards({ fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  const payload = await getZerionText('/api/state', 'application/json', fetchImpl, signal);
  const state = JSON.parse(payload);
  const html = isRecord(state) && !Object.hasOwn(state, 'base')
    ? await getZerionText('/', 'text/html', fetchImpl, signal)
    : undefined;
  return parseZerionCatalog(html, state);
}

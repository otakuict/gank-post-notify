import { parse } from 'csv-parse/sync';

export function parseSheetUrl(value) {
  const error = new Error('url must be an HTTPS Google Sheets URL with a valid gid');
  if (typeof value !== 'string' || value.length > 2048) throw error;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw error;
  }
  const match = /^\/spreadsheets\/(?:u\/\d+\/)?d\/([\w-]+)(?:\/(?:edit|view|htmlview|export|copy|preview))?\/?$/.exec(url.pathname);
  const queryGid = url.searchParams.get('gid');
  const hashGid = new URLSearchParams(url.hash.slice(1)).get('gid');
  const gid = hashGid ?? queryGid ?? '0';
  if (url.origin !== 'https://docs.google.com' || url.username || url.password || !match
      || !/^\d{1,10}$/.test(gid) || Number(gid) > 2_147_483_647
      || (queryGid !== null && hashGid !== null && Number(queryGid) !== Number(hashGid))) {
    throw error;
  }
  const base = `https://docs.google.com/spreadsheets/d/${match[1]}`;
  const tabId = String(Number(gid));
  return { url: `${base}/edit#gid=${tabId}`, csvUrl: `${base}/export?format=csv&gid=${tabId}` };
}

function allowedCsvHost(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password
    && (url.hostname === 'docs.google.com' || url.hostname.endsWith('.googleusercontent.com'));
}

export function parseSheetCsv(csv, headerRow) {
  const records = parse(csv, { bom: true, relax_column_count: true });
  const tradeHeader = records.slice(0, 30).findIndex((row) => {
    const names = row.map((cell) => cell.trim().toLowerCase());
    return ['full name', 'group', 'date', 'link'].every((name) => names.includes(name));
  });
  const headerIndex = headerRow != null ? headerRow - 1 : tradeHeader >= 0 ? tradeHeader
    : records.findIndex((row) => row.some((cell) => cell.trim()));
  const header = headerRow === 0 ? [] : records[headerIndex];
  if (headerRow !== 0 && !header?.some((cell) => cell.trim())) throw new Error('No CSV header found');

  const data = records.slice(headerIndex + 1);
  const width = data.reduce((max, row) => Math.max(max, row.length), header.length);
  if (width > 500 || data.length > 50_000) throw new Error('Sheet exceeds 500 columns or 50,000 rows');
  const used = new Set();
  const columns = Array.from({ length: width }, (_, index) => {
    const label = header[index]?.trim() || `Column ${index + 1}`;
    let name = label;
    while (used.has(name.toLowerCase())) name += ` (${index + 1})`;
    used.add(name.toLowerCase());
    return name;
  });
  const fullNameIndex = tradeHeader >= 0 && headerIndex === tradeHeader
    ? columns.findIndex((name) => name.toLowerCase() === 'full name') : -1;
  return data.flatMap((record, index) => {
    if (fullNameIndex >= 0 ? !record[fullNameIndex]?.trim() : !record.some((cell) => cell.trim())) return [];
    const values = Object.fromEntries(columns.flatMap((column, i) => record[i] ? [[column, record[i]]] : []));
    return [{ number: headerIndex + index + 2, values }];
  });
}

export async function fetchSheetRows(sheet, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  let url = new URL(parseSheetUrl(sheet.url).csvUrl);
  const signal = AbortSignal.timeout(timeoutMs);
  for (let redirects = 0; redirects <= 4; redirects += 1) {
    const response = await fetchImpl(url, { redirect: 'manual', signal });
    if (response.status >= 300 && response.status < 400 && response.headers.has('location')) {
      await response.body?.cancel();
      url = new URL(response.headers.get('location'), url);
      if (!allowedCsvHost(url)) break;
      continue;
    }
    if (!response.ok || !/^text\/csv\b/i.test(response.headers.get('content-type') ?? '') || !response.body) {
      await response.body?.cancel();
      throw new Error(`Google Sheets CSV unavailable (HTTP ${response.status})`);
    }
    let size = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 8 * 1024 * 1024) throw new Error('Sheet CSV exceeds 8 MiB');
      chunks.push(decoder.decode(chunk, { stream: true }));
    }
    chunks.push(decoder.decode());
    return parseSheetCsv(chunks.join(''), sheet.headerRow);
  }
  throw new Error('Google Sheets CSV redirect was not accepted');
}

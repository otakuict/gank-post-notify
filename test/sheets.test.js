import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { compareSheetRows, formatSheetNotifications } from '../src/sheets/changes.js';
import { fetchSheetRows, parseSheetCsv, parseSheetUrl } from '../src/sheets/source.js';
import { createSheetWatcher } from '../src/sheets/watcher.js';
import { fetchZerionCards, parseZerionCatalog, ZERION_URL } from '../src/sheets/zerion.js';

const sheetUrl = 'https://docs.google.com/spreadsheets/d/example/edit#gid=123';
const trades = (csv) => parseSheetCsv(`Trade list\r\nDate,Group,Full Name,Link,Image Count\r\n${csv}`);

test('normalizes URLs for the same tab and refuses other hosts and conflicting gids', () => {
  assert.equal(parseSheetUrl('https://docs.google.com/spreadsheets/d/example/export?gid=123').url, sheetUrl);
  assert.equal(parseSheetUrl('https://docs.google.com/spreadsheets/u/0/d/example/htmlview#gid=123').url, sheetUrl);
  for (const url of [
    'https://docs.google.com.example.com/spreadsheets/d/example/edit',
    'https://docs.google.com@127.0.0.1/spreadsheets/d/example/edit',
    'https://docs.google.com/spreadsheets/d/example/edit?gid=2#gid=3',
  ]) assert.throws(() => parseSheetUrl(url));
});

test('CSV fetch refuses external redirects and preserves multiline Thai cells', async () => {
  const rows = await fetchSheetRows({ url: sheetUrl }, {
    fetchImpl: async () => new Response('ID,Name\r\n1,"ไทย,\nชื่อ"', { headers: { 'Content-Type': 'text/csv' } }),
  });
  assert.deepEqual(rows, [{ number: 2, values: { ID: '1', Name: 'ไทย,\nชื่อ' } }]);
  let calls = 0;
  await assert.rejects(fetchSheetRows({ url: sheetUrl }, {
    fetchImpl: async () => {
      calls += 1;
      return Response.redirect('https://127.0.0.1/internal');
    },
  }), /redirect/);
  assert.equal(calls, 1);
});

test('ignores reordering and separates insertions from field updates without unique links', () => {
  const previous = trades('1,A,Alice,same,3\r\n2,A,Bea,same,2\r\n3,A,Cleo,,9');
  const current = trades('3,A,Cleo,filled,9\r\n4,A,Dan,,2\r\n2,A,Bea,same,2\r\n1,A,Alice,same,5');
  const changes = compareSheetRows(previous, current);
  assert.deepEqual(changes.map(({ type, row, fields }) => [type, row.values['Full Name'], fields]), [
    ['updated', 'Cleo', [{ column: 'Link', before: '', after: 'filled' }]],
    ['updated', 'Alice', [{ column: 'Image Count', before: '3', after: '5' }]],
    ['added', 'Dan', undefined],
  ]);
  const [added, updated] = formatSheetNotifications(sheetUrl, changes);
  assert.match(added, /เพิ่มแถวใหม่.*\n.*\n.*Dan/);
  assert.match(updated, /Image Count: 3 → 5/);
  const named = formatSheetNotifications(sheetUrl, changes, ['json', 'pawmpawm']);
  assert.ok(named.every((message) => message.includes('เจ้าของชีต: json, pawmpawm')));
});

test('uses a stable ID for edits and leaves uncertain identity changes for review', () => {
  const previous = parseSheetCsv('ID,Name,Price\n1,Alice,20\n2,Bob,30');
  const current = parseSheetCsv('ID,Name,Price\n1,Alicia,25\n3,Chris,20');
  assert.deepEqual(compareSheetRows(previous, current).map(({ type }) => type), ['updated', 'added']);
  assert.equal(compareSheetRows(trades('1,A,Alice,,3'), trades('2,A,Alice,,3'))[0].type, 'ambiguous');
  const duplicate = trades('1,A,Alice,same,3\r\n1,A,Alice,same,4');
  assert.equal(compareSheetRows(duplicate, trades('1,A,Alice,same,3\r\n1,A,Alice,same,5'))[0].type, 'ambiguous');
});

test('matches newly filled sheet cells and reports an unrelated insertion separately from ambiguous replacements', () => {
  const table = (rows) => parseSheetCsv(`Date,Group,Artist,Event,Vendor,Rating\n${rows}`);
  const previous = table([
    '261224,A,,,Studio,',
    '261224,B,,Night Concert,Store,',
    ',C,Casey,,Studio,',
    '261224,D,Drew,Group Concert,Store,',
    '261224,D,Drew,Group Concert,Store,',
    '261224,D,Drew,Another Event,Store,',
    '261224,E,Everest,Seated fourth row,Studio,',
  ].join('\n'));
  const current = table([
    '261224,B,Blake,Night Concert,Store,',
    '261225,C,Casey,Casey stage,Studio,',
    '261224,D,Drew,Group Concert v2,Second Store,',
    '261224,D,Drew,Another Event,Store,',
    '261225,F,Finn,New concert,Studio,',
    '261224,E,Everest,Seated fourth row 526,Studio,',
  ].join('\n'));
  const changes = compareSheetRows(previous, current);
  assert.deepEqual(changes.map(({ type, row, fields }) => [type, row.values.Artist, fields?.map((f) => f.column)]), [
    ['updated', 'Blake', ['Artist']],
    ['updated', 'Everest', ['Event']],
    ['updated', 'Casey', ['Date', 'Event']],
    ['ambiguous', 'Drew', undefined],
    ['added', 'Finn', undefined],
  ]);
  const [added] = formatSheetNotifications(sheetUrl, changes, ['owner']);
  assert.match(added, /New concert · F · Finn · Studio · 261225/);
});

test('monitors embedded and public API cards and labels their new and updated entries', async () => {
  const page = '<script>const RAW=`261224|Artist A|Group A|Studio|20|First event\n'
    + '261225|Artist B|Group B|Studio|30|Second event`;\nconst SRC=`Pexample\nSexample`.split("\\n");</script>';
  const oldState = {
    sets: {
      b2: { del: true },
      n201: { n: 'Artist C', st: 'Third event', q: 8 },
      n202: { n: 'Hidden card', h: true },
    },
  };
  const newState = {
    sets: { ...oldState.sets, b1: { q: 21 }, n203: { n: 'Artist D', g: 'Group D', q: 9, st: 'Fourth event' } },
  };
  const paths = [];
  const cards = await fetchZerionCards({
    fetchImpl: async (url, options) => {
      paths.push(url.pathname);
      assert.equal(options.redirect, 'error');
      return url.pathname === '/'
        ? new Response(page, { headers: { 'Content-Type': 'text/html' } })
        : new Response(JSON.stringify(newState), { headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.deepEqual(paths, ['/api/state', '/']);
  assert.deepEqual(cards.map(({ values }) => values.ID), ['1', 'n201', 'n203']);
  const changes = compareSheetRows(parseZerionCatalog(page, oldState), cards);
  const [added, updated] = formatSheetNotifications(ZERION_URL, changes, ['zerion'], { cards: true });
  assert.match(added, /เพิ่มการ์ดใหม่.*\nเจ้าของเว็บ: zerion/);
  assert.match(added, /Fourth event · Group D · Artist D · 9 รูป\n.*#set=n203/);
  assert.match(updated, /Photos: 20 → 21/);
  assert.throws(() => parseZerionCatalog(page, { sets: {} }), /no catalog state/);
});

test('reads Zerion base cards from the public API without fetching the legacy page', async () => {
  const state = {
    base: [{ id: 7 }, { id: 19, n: 'Unchanged artist', q: 5 }, { id: 42 }],
    sets: {
      b7: { n: 'Edited artist', q: 17 },
      b42: { h: true },
      n123: { n: 'New artist', q: 11 },
    },
  };
  const cards = await fetchZerionCards({
    fetchImpl: async (url) => {
      assert.equal(url.pathname, '/api/state');
      return new Response(JSON.stringify(state), { headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.deepEqual(cards.map(({ values }) => [values.ID, values.Name]), [
    ['7', 'Edited artist'], ['19', 'Unchanged artist'], ['n123', 'New artist'],
  ]);
  assert.throws(() => parseZerionCatalog(undefined, { ...state, base: [{ id: 100 }] }), /incomplete base card/);
});

test('registers by URL, preserves the baseline on repeat registration, and gates the API', async (t) => {
  const watches = new Map();
  let reads = 0;
  const watcher = createSheetWatcher({
    SHEETS_DATABASE_URL: 'test',
    SHEETS_TELEGRAM_BOT_TOKEN: 'test',
    SHEETS_TELEGRAM_CHAT_ID: '-1',
    SHEETS_API_TOKEN: 'api-test',
  }, {
    store: {
      initialize: async () => {},
      find: async (url) => watches.get(url),
      register: async (sheet, rows) => {
        const watch = { ...sheet, id: 1, names: sheet.name ? [sheet.name] : [], rowCount: rows.length };
        watches.set(sheet.url, watch);
        return watch;
      },
      addName: async (id, name) => {
        const watch = [...watches.values()].find((item) => item.id === id);
        if (!watch.names.includes(name)) watch.names.push(name);
        return watch;
      },
      list: async (source) => [...watches.values()].filter((item) => item.source === source),
    },
    fetchRows: async () => {
      reads += 1;
      return [{ number: 2, values: { ID: '1' } }];
    },
    fetchCatalog: async () => [{ number: 1, values: { ID: 'n1' } }],
  });
  const server = createServer((req, res) => watcher.handle(req, res, (response, code, body) => {
    response.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }, req.url === '/api/sites')).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}/api/sheets`;
  const headers = { authorization: 'Bearer api-test', 'content-type': 'application/json' };
  const register = (url, name) => fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ url, name }) });
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await register('https://127.0.0.1/')).status, 400);
  assert.equal((await register(sheetUrl)).status, 201);
  assert.equal((await register(sheetUrl, '   ')).status, 400);
  assert.equal((await register(sheetUrl, 'json')).status, 200);
  assert.equal((await register(sheetUrl, 'pawmpawm')).status, 200);
  assert.equal((await register(sheetUrl, 'json')).status, 200);
  assert.equal(reads, 1);
  const report = await (await fetch(endpoint, { headers })).json();
  assert.equal(report.intervalMinutes, 15);
  assert.equal(report.sheets[0].rowCount, 1);
  assert.deepEqual(report.sheets[0].names, ['json', 'pawmpawm']);

  const sites = endpoint.replace('/api/sheets', '/api/sites');
  const addSite = (url) => fetch(sites, { method: 'POST', headers, body: JSON.stringify({ url, name: 'zerion' }) });
  assert.equal((await addSite('https://127.0.0.1/')).status, 400);
  assert.equal((await addSite(ZERION_URL)).status, 201);
  const siteReport = await (await fetch(sites, { headers })).json();
  assert.deepEqual(siteReport.sites.map((site) => site.names), [['zerion']]);
});

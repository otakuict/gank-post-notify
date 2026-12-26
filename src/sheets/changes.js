const normalized = (value) => value?.trim().replace(/\s+/g, ' ').toLowerCase() || '';

function identify(row) {
  const values = new Map(Object.entries(row.values).map(([name, value]) => [normalized(name), value]));
  const fullName = normalized(values.get('full name') || values.get('display name') || values.get('data name'));
  const group = normalized(values.get('group'));
  const date = normalized(values.get('date') || values.get('date (yy/mm/dd)'));
  const member = normalized(values.get('idol') || values.get('member') || values.get('member(s)')
    || values.get('name') || values.get('artist'));
  const event = normalized(values.get('event'));
  const vendor = normalized(values.get('vendor') || values.get('seller') || values.get('source'));
  return {
    ...row,
    id: values.get('id')?.trim() || values.get('record id')?.trim() || values.get('row id')?.trim() || '',
    link: (values.get('link') || values.get('listing url') || values.get('preview link'))?.trim() || '',
    fullName,
    date,
    member,
    event,
    eventKey: date && group && event ? JSON.stringify([date, group, event]) : '',
    groupEvent: group && event ? JSON.stringify([group, event]) : '',
    memberVendor: group && member && vendor ? JSON.stringify([group, member, vendor]) : '',
    composite: group && date && (fullName || member) ? JSON.stringify([fullName || member, group, date]) : '',
    exact: JSON.stringify([...values].sort(([a], [b]) => a.localeCompare(b))),
  };
}

function indexBy(rows, key) {
  const index = new Map();
  for (const row of rows) {
    if (!row[key]) continue;
    if (!index.has(row[key])) index.set(row[key], []);
    index.get(row[key]).push(row);
  }
  return index;
}

function changedCells(old, row) {
  const previous = new Map(Object.entries(old.values).map(([name, value]) => [normalized(name), [name, value]]));
  const current = new Map(Object.entries(row.values).map(([name, value]) => [normalized(name), [name, value]]));
  return [...new Set([...current.keys(), ...previous.keys()])].flatMap((key) => {
    const before = previous.get(key)?.[1] ?? '';
    const after = current.get(key)?.[1] ?? '';
    return before === after ? [] : [{ column: (current.get(key) ?? previous.get(key))[0], before, after }];
  });
}

function compatibleEventDetails(old, row) {
  if (old.date && row.date && old.date !== row.date) return false;
  if (!old.event || !row.event) return Boolean(old.event || row.event);
  return Boolean(old.date && row.date) && (old.event === row.event
    || old.event.startsWith(`${row.event} `) || row.event.startsWith(`${old.event} `));
}

export function compareSheetRows(previousRows, currentRows) {
  const previous = previousRows.map(identify);
  const current = currentRows.map(identify);
  const unmatchedPrevious = new Set(previous);
  const unmatchedCurrent = new Set(current);
  const changes = [];
  const sameRows = indexBy(previous, 'exact');
  for (const row of current) {
    const old = sameRows.get(row.exact)?.pop();
    if (!old) continue;
    unmatchedPrevious.delete(old);
    unmatchedCurrent.delete(row);
  }

  for (const key of ['id', 'link', 'eventKey', 'composite', 'memberVendor']) {
    const oldKeys = indexBy(key === 'memberVendor' ? unmatchedPrevious : previous, key);
    const newKeys = indexBy(key === 'memberVendor' ? unmatchedCurrent : current, key);
    const oldComposites = key === 'link' ? indexBy(previous, 'composite') : null;
    const newComposites = key === 'link' ? indexBy(current, 'composite') : null;
    for (const row of unmatchedCurrent) {
      const oldMatches = oldKeys.get(row[key]);
      if (oldMatches?.length !== 1 || newKeys.get(row[key])?.length !== 1) continue;
      const [old] = oldMatches;
      if (!unmatchedPrevious.has(old) || (old.id && row.id && old.id !== row.id)) continue;
      if (key === 'eventKey' && old.member && row.member && old.member !== row.member) continue;
      if (key === 'memberVendor' && !compatibleEventDetails(old, row)) continue;
      // Prefer the composite when an apparently reassigned link contradicts it.
      if (key === 'link' && old.composite !== row.composite
          && (oldComposites.has(row.composite) || newComposites.has(old.composite))) continue;
      unmatchedPrevious.delete(old);
      unmatchedCurrent.delete(row);
      const fields = changedCells(old, row);
      if (fields.length) changes.push({ type: 'updated', row, fields });
    }
  }

  const previousIds = indexBy(previous, 'id');
  const currentIds = indexBy(current, 'id');
  const allMissingRowsHaveId = [...unmatchedPrevious].every((old) => old.id);
  const evidence = ['eventKey', 'groupEvent', 'composite', 'memberVendor', 'link', 'id']
    .map((key) => [key, indexBy(unmatchedPrevious, key)]);
  for (const row of unmatchedCurrent) {
    const independentId = row.id && currentIds.get(row.id)?.length === 1 && !previousIds.has(row.id)
      && allMissingRowsHaveId;
    const possibleOld = row.eventKey
      ? evidence.some(([key, index]) => index.has(row[key]))
      : unmatchedPrevious.size > 0;
    changes.push({ type: possibleOld && !independentId ? 'ambiguous' : 'added', row });
  }
  return changes;
}

const HEADINGS = {
  added: '🆕 เพิ่มแถวใหม่',
  updated: '✏️ อัปเดตแถวเดิม',
  ambiguous: '⚠️ ตรวจสอบเพิ่มเติม (จับคู่แถวเดิมไม่ได้)',
};

const CARD_HEADINGS = {
  added: '🆕 เพิ่มการ์ดใหม่',
  updated: '✏️ อัปเดตการ์ดเดิม',
  ambiguous: '⚠️ ตรวจสอบเพิ่มเติม (จับคู่การ์ดเดิมไม่ได้)',
};

function preview(text, length = 250) {
  const value = text.replace(/\s+/g, ' ');
  return value.length > length ? `${Array.from(value.slice(0, length + 1)).slice(0, length - 1).join('')}…` : value;
}

export function formatSheetNotifications(url, changes, names = [], { cards = false } = {}) {
  const messages = [];
  const owner = names.length ? `\n${cards ? 'เจ้าของเว็บ' : 'เจ้าของชีต'}: ${preview(names.join(', '), 1000)}` : '';
  for (const [type, title] of Object.entries(cards ? CARD_HEADINGS : HEADINGS)) {
    const entries = changes.filter((change) => change.type === type).sort((a, b) => a.row.number - b.row.number);
    if (!entries.length) continue;
    const header = `${title} (${entries.length})${owner}\n${url}`;
    let message = header;
    for (const { row, fields } of entries) {
      const values = new Map(Object.entries(row.values).map(([name, value]) => [normalized(name), value]));
      const first = (keys) => keys.map((key) => values.get(key)?.trim()).find(Boolean);
      const label = first(['full name', 'display name', 'data name', 'event', 'data', 'title'])
        || first(['artist', 'name', 'idol', 'member', 'member(s)', 'id', 'record id', 'row id']);
      const details = [
        label, first(['group']), first(['artist', 'idol', 'member', 'member(s)', 'name']),
        first(['vendor', 'seller', 'source', 'shop']), first(['date', 'date (yy/mm/dd)']),
        ...(cards ? [first(['variant']), values.get('photos') ? `${values.get('photos')} รูป` : ''] : []),
      ].filter(Boolean);
      const parts = [];
      for (const detail of details) {
        if (!parts.some((part) => normalized(part).includes(normalized(detail)))) parts.push(detail);
      }
      const summary = parts.join(' · ') || Object.values(row.values)[0] || '';
      const lines = cards
        ? [preview(summary, 400), `${url}#set=${encodeURIComponent(row.values.ID)}`]
        : [`แถว ${row.number} · ${preview(summary, 400)}`];
      for (const { column, before, after } of fields ?? []) {
        lines.push(`• ${preview(column)}: ${preview(before) || '(ว่าง)'} → ${preview(after) || '(ว่าง)'}`);
      }
      for (const line of lines) {
        if (message.length + line.length + 1 > 4000) {
          messages.push(message);
          message = `${header}\n${cards ? preview(summary, 400) : `แถว ${row.number}`} (ต่อ)`;
        }
        message += `\n${line}`;
      }
    }
    messages.push(message);
  }
  return messages;
}

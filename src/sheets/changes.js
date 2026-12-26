const normalized = (value) => value?.trim().replace(/\s+/g, ' ').toLowerCase() || '';

function identify(row) {
  const values = new Map(Object.entries(row.values).map(([name, value]) => [normalized(name), value]));
  const fullName = normalized(values.get('full name') || values.get('display name') || values.get('data name'));
  const group = normalized(values.get('group'));
  const date = normalized(values.get('date') || values.get('date (yy/mm/dd)'));
  const member = normalized(values.get('idol') || values.get('member') || values.get('member(s)')
    || values.get('name') || values.get('artist'));
  return {
    ...row,
    id: values.get('id')?.trim() || values.get('record id')?.trim() || values.get('row id')?.trim() || '',
    link: (values.get('link') || values.get('listing url') || values.get('preview link'))?.trim() || '',
    fullName,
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

  for (const key of ['id', 'link', 'composite']) {
    const oldKeys = indexBy(previous, key);
    const newKeys = indexBy(current, key);
    const oldComposites = key === 'link' ? indexBy(previous, 'composite') : null;
    const newComposites = key === 'link' ? indexBy(current, 'composite') : null;
    for (const row of unmatchedCurrent) {
      const oldMatches = oldKeys.get(row[key]);
      if (oldMatches?.length !== 1 || newKeys.get(row[key])?.length !== 1) continue;
      const [old] = oldMatches;
      if (!unmatchedPrevious.has(old) || (old.id && row.id && old.id !== row.id)) continue;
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
  for (const row of unmatchedCurrent) {
    const independentId = row.id && currentIds.get(row.id)?.length === 1 && !previousIds.has(row.id)
      && allMissingRowsHaveId;
    changes.push({ type: unmatchedPrevious.size && !independentId ? 'ambiguous' : 'added', row });
  }
  return changes;
}

const HEADINGS = {
  added: '🆕 เพิ่มแถวใหม่',
  updated: '✏️ อัปเดตแถวเดิม',
  ambiguous: '⚠️ ตรวจสอบเพิ่มเติม (จับคู่แถวเดิมไม่ได้)',
};

function preview(text, length = 250) {
  const value = text.replace(/\s+/g, ' ');
  return value.length > length ? `${Array.from(value.slice(0, length + 1)).slice(0, length - 1).join('')}…` : value;
}

export function formatSheetNotifications(url, changes, names = []) {
  const messages = [];
  const owner = names.length ? `\nเจ้าของชีต: ${preview(names.join(', '), 1000)}` : '';
  for (const [type, title] of Object.entries(HEADINGS)) {
    const entries = changes.filter((change) => change.type === type).sort((a, b) => a.row.number - b.row.number);
    if (!entries.length) continue;
    const header = `${title} (${entries.length})${owner}\n${url}`;
    let message = header;
    for (const { row, fields } of entries) {
      const values = new Map(Object.entries(row.values).map(([name, value]) => [normalized(name), value]));
      const label = ['full name', 'display name', 'data name', 'name', 'idol', 'member', 'data', 'title', 'id', 'record id', 'row id']
        .map((key) => values.get(key)).find(Boolean) || Object.values(row.values)[0] || '';
      const lines = [`แถว ${row.number} · ${preview(label)}`];
      for (const { column, before, after } of fields ?? []) {
        lines.push(`• ${preview(column)}: ${preview(before) || '(ว่าง)'} → ${preview(after) || '(ว่าง)'}`);
      }
      for (const line of lines) {
        if (message.length + line.length + 1 > 4000) {
          messages.push(message);
          message = `${header}\nแถว ${row.number} (ต่อ)`;
        }
        message += `\n${line}`;
      }
    }
    messages.push(message);
  }
  return messages;
}

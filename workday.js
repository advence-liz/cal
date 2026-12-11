// Pure workday utilities. No DOM, no I/O. dataStore shape:
//   Map<year:number, Map<dateStr:'YYYY-MM-DD', {name, isOffDay}>>

export function parseDate(str, utc = false) {
  const [y, m, d] = str.split('-').map(Number);
  return utc ? new Date(Date.UTC(y, m - 1, d)) : new Date(y, m - 1, d);
}

export function formatDate(date, utc = false) {
  if (utc) return date.toISOString().slice(0, 10);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDays(dateStr, n) {
  // Civil-day arithmetic must not skip dates when the device timezone jumps.
  const d = parseDate(dateStr, true);
  d.setUTCDate(d.getUTCDate() + n);
  return formatDate(d, true);
}

function getMeta(dateStr, store) {
  const year = Number(dateStr.slice(0, 4));
  const yearMap = store.get(year);
  return yearMap ? yearMap.get(dateStr) : undefined;
}

export function isWeekend(dow, weekendDays = [0, 6]) {
  return weekendDays.includes(dow); // 0=Sun, 6=Sat
}

export function isWorkday(dateStr, store, weekendDays) {
  const meta = getMeta(dateStr, store);
  if (meta) return meta.isOffDay === false;
  return !isWeekend(parseDate(dateStr, true).getUTCDay(), weekendDays);
}

export function countWorkdays(startStr, endStr, store, weekendDays) {
  if (startStr > endStr) {
    throw new Error('起始日期不能晚于结束日期');
  }
  let count = 0;
  let cursor = startStr;
  while (cursor <= endStr) {
    if (isWorkday(cursor, store, weekendDays)) count++;
    cursor = addDays(cursor, 1);
  }
  return count;
}

export function addWorkdays(startStr, n, store, weekendDays) {
  if (n === 0) return startStr;
  const step = n > 0 ? 1 : -1;
  let remaining = Math.abs(n);
  let cursor = startStr;
  while (remaining > 0) {
    cursor = addDays(cursor, step);
    if (isWorkday(cursor, store, weekendDays)) remaining--;
  }
  return cursor;
}

// First future day of each holiday occurrence, with legacy CN data grouped by
// name (a 中秋 that bridges into 国庆 still yields two entries).
export function nextHolidays(fromStr, store, count = 2) {
  const firstByHoliday = new Map();
  for (const yearMap of store.values()) {
    for (const [date, meta] of yearMap) {
      if (!meta.isOffDay || date <= fromStr) continue;
      const key = meta.holidayId || meta.name;
      const prev = firstByHoliday.get(key);
      if (!prev || date < prev.date) firstByHoliday.set(key, { name: meta.name, date });
    }
  }
  const daysAway = (dateStr) =>
    Math.round((parseDate(dateStr, true) - parseDate(fromStr, true)) / 86400000);
  return [...firstByHoliday.values()]
    .map(({ name, date }) => ({ name, date, daysAway: daysAway(date) }))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, count);
}

// Returns the next distinct legal holiday (isOffDay=true) whose first day is strictly after `fromStr`.
// Distinct = grouped by name + earliest occurrence.
export function nextHoliday(fromStr, store) {
  return nextHolidays(fromStr, store, 1)[0] ?? null;
}

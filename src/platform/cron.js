// A small cron parser: "minute hour day-of-month month day-of-week", in the server's local time.
// Supports *, lists (1,15), ranges (1-5), steps (*/10, 0-30/5) and @hourly @daily @weekly @monthly.

const ALIASES = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
};

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 },
];

function parseField(text, { name, min, max }) {
  const values = new Set();
  for (const part of text.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`Cron: cannot read "${part}" in the ${name} field`);
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) throw new Error(`Cron: step must be at least 1 in the ${name} field`);
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-').map(Number);
      lo = a;
      hi = b === undefined ? (m[2] ? max : a) : b;
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`Cron: ${name} must be between ${min} and ${max}`);
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
}

export function parseCron(expression) {
  const expr = ALIASES[String(expression).trim().toLowerCase()] || String(expression).trim();
  const parts = expr.split(/\s+/);
  if (parts.length !== 5) throw new Error('Cron needs 5 parts: minute hour day-of-month month day-of-week (for example "0 6 * * *")');
  const [minute, hour, dom, month, dowRaw] = parts.map((p, i) => parseField(p, FIELDS[i]));
  const dow = new Set([...dowRaw].map((d) => (d === 7 ? 0 : d)));
  return { minute, hour, dom, month, dow, domAny: parts[2] === '*', dowAny: parts[4] === '*' };
}

export function cronMatches(cron, date) {
  if (!cron.minute.has(date.getMinutes()) || !cron.hour.has(date.getHours()) || !cron.month.has(date.getMonth() + 1)) return false;
  const domOk = cron.dom.has(date.getDate());
  const dowOk = cron.dow.has(date.getDay());
  // Standard cron rule: if both day fields are restricted, either one may match.
  if (!cron.domAny && !cron.dowAny) return domOk || dowOk;
  return domOk && dowOk;
}

/** Next time this schedule fires after `from`, or null if nothing matches within about a year. */
export function nextCronTime(cron, from = new Date()) {
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (cronMatches(cron, d)) return d;
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

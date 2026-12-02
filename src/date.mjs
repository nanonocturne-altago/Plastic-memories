const pad = value => String(value).padStart(2, '0');

export const systemTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export function localDate(timestamp) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) throw new RangeError('Invalid time value');
  return String(date.getFullYear()).padStart(4, '0') + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

export function utcOffset(timestamp) {
  const minutes = -new Date(timestamp).getTimezoneOffset();
  const absolute = Math.abs(minutes);
  return 'UTC' + (minutes < 0 ? '-' : '+') + pad(Math.floor(absolute / 60)) + ':' + pad(absolute % 60);
}

// A civil day can contain two offsets when the clocks change.
export function dayOffset(day) {
  if (!day) return null;
  const first = utcOffset(day + 'T00:00:00');
  const last = utcOffset(day + 'T23:59:59');
  return first === last ? first : first + ' / ' + last;
}

export function localTimestamp(timestamp) {
  const date = new Date(timestamp);
  const clock = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
  return localDate(date) + ' ' + clock + '.' + String(date.getMilliseconds()).padStart(3, '0') + ' ' + utcOffset(date);
}

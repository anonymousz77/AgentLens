/**
 * A time as the CLI prints it: local time, short month and day with hours
 * and minutes ("Dec 18, 10:05 AM" in an English locale). `--json` output keeps
 * ISO 8601 instead. Text that is not a time is returned unchanged.
 */
export function localTime(value: string | number): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

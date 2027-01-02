/** A time as people read it, in UTC because technicians and clients may not share a time zone. Anything that isn't a time stays as it was. */
export function readableTime(at: number | string): string {
  const time = new Date(at);
  if (Number.isNaN(time.getTime())) return String(at);
  return `${time.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC" })} UTC`;
}

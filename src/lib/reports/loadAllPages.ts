/** One page of a dated report list. Reports keep asking until the page comes back short. */
export const REPORT_PAGE_SIZE = 5000;
const REPORT_PAGE_CAP = 80;

export async function loadAllPages<T extends { id?: string }>(
  load: (offset: number, limit: number) => Promise<T[]>,
  pageSize = REPORT_PAGE_SIZE,
): Promise<{ rows: T[]; truncated: boolean }> {
  const rows: T[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < REPORT_PAGE_CAP; page++) {
    const batch = await load(page * pageSize, pageSize);
    let fresh = 0;
    for (const row of batch) {
      const id = String(row?.id || '');
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      rows.push(row);
      fresh++;
    }
    if (batch.length < pageSize || fresh === 0) return { rows, truncated: false };
  }
  return { rows, truncated: true };
}

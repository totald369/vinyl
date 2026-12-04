/** Keep the approval gate shared by publication, merging and activity tracking. */
export function isApprovedReport(row: { status?: string | null }): boolean {
  return typeof row.status === "string" && row.status.trim().toLowerCase() === "approved";
}

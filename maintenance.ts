// Pure maintenance helpers — extracted from the server so the bounding logic
// (which job records to drop, when to rotate the audit log) is unit-testable
// without standing up the SSE server or spawning real processes.

export interface JobLike {
  id: string;
  status: "running" | "exited" | "killed" | "error";
  startedAt: string;
  endedAt?: string;
}

/**
 * Decide which finished jobs to evict. A job is dropped if it finished longer
 * than `retentionMs` ago, OR if — after age eviction — more than `maxFinished`
 * finished jobs remain (oldest dropped first). Running jobs are never evicted.
 * Returns the ids to remove.
 */
export function selectEvictions(
  jobs: JobLike[],
  now: number,
  retentionMs: number,
  maxFinished: number
): string[] {
  const finished = jobs.filter((j) => j.status !== "running");
  const evict = new Set<string>();
  for (const j of finished) {
    if (j.endedAt && now - Date.parse(j.endedAt) > retentionMs) evict.add(j.id);
  }
  const survivors = finished
    .filter((j) => !evict.has(j.id))
    .sort((a, b) => Date.parse(a.endedAt ?? a.startedAt) - Date.parse(b.endedAt ?? b.startedAt));
  while (survivors.length > maxFinished) evict.add(survivors.shift()!.id);
  return [...evict];
}

/** Rotate the audit log once it exceeds `maxBytes`. */
export function shouldRotateAudit(sizeBytes: number, maxBytes: number): boolean {
  return sizeBytes > maxBytes;
}

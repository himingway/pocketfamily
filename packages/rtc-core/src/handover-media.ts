type Stat = Record<string, unknown>;
type Progress = { local: number | null; delivery: number | null };

export interface HandoverEvidence {
  pairId: string | null;
  audioExpected: boolean;
  rows: Map<string, Progress>;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Evidence for a path that already existed before the interface hint. */
export function readHandoverEvidence(report: RTCStatsReport, direction: "publish" | "subscribe"): HandoverEvidence {
  const stats = new Map<string, Stat>();
  report.forEach((stat, id) => stats.set(id, stat as Stat));
  const rows = new Map<string, Progress>();
  const video = new Map<string, Progress>();
  let audioExpected = false;
  let pairId: string | null = null;
  const isPublish = direction === "publish";

  for (const [id, stat] of stats) {
    if (stat.type === "transport" && typeof stat.selectedCandidatePairId === "string") {
      const pair = stats.get(stat.selectedCandidatePairId);
      if (pair?.state === "succeeded") pairId = stat.selectedCandidatePairId;
    }
    if (stat.type !== (isPublish ? "outbound-rtp" : "inbound-rtp")) continue;
    const kind = stat.kind ?? stat.mediaType;
    if (kind !== "audio" && kind !== "video") continue;
    const peer = typeof stat.remoteId === "string" ? stats.get(stat.remoteId) : undefined;
    const remote = peer?.type === "remote-inbound-rtp" ? peer :
      [...stats.values()].find((row) => row.type === "remote-inbound-rtp" && row.localId === id);
    const value = {
      local: finite(isPublish ? stat.bytesSent : stat.bytesReceived),
      // Local bytesSent can increase on a dead route. Require delivery/route evidence for WHIP.
      delivery: finite(isPublish ? remote?.packetsReceived : stat.packetsReceived),
    };
    if (kind === "audio") {
      audioExpected = true;
      rows.set(id, value);
    } else {
      video.set(id, value);
    }
  }
  return { pairId, audioExpected, rows: audioExpected ? rows : video };
}

function advanced(before: number | null, after: number | null): boolean {
  return before !== null && after !== null && after > before;
}

export function mediaSurvivedHandover(
  before: HandoverEvidence, after: HandoverEvidence, direction: "publish" | "subscribe",
): boolean {
  if (before.audioExpected !== after.audioExpected) return false;
  const migrated = before.pairId !== null && after.pairId !== null && before.pairId !== after.pairId;
  for (const [id, previous] of before.rows) {
    const next = after.rows.get(id);
    if (!next) continue;
    if (advanced(previous.delivery, next.delivery)) return true;
    if ((direction === "subscribe" || migrated) && advanced(previous.local, next.local)) return true;
  }
  return false;
}

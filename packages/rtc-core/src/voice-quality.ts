/** Browser-to-MediaMTX audio RTP metrics for one PeerConnection, not mouth-to-ear latency. */
type Stat = Record<string, unknown>;
export interface VoiceQualitySample {
  audioPacketLossPct: number | null;
  audioJitterMs: number | null;
  audioRttMs: number | null;
  audioConcealedPct: number | null;
  audioJitterBufferDelayMs: number | null;
}

function metric(stat: Stat | undefined, field: string): number | null {
  const value = stat?.[field];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function delta(current: Stat, previous: Stat | undefined, field: string): number | null {
  const next = metric(current, field);
  const prior = metric(previous, field);
  return next === null || prior === null || next < prior ? null : next - prior;
}

function max(current: number | null, next: number | null): number | null {
  return next === null ? current : Math.max(current ?? next, next);
}

function rounded(n: number): number {
  return Math.round(n * 10) / 10;
}

export class VoiceQualitySampler {
  private previous = new Map<string, Stat>();

  reset(): void {
    this.previous.clear();
  }

  sample(report: RTCStatsReport, direction: "publish" | "subscribe"): VoiceQualitySample {
    const rows = new Map<string, Stat>();
    report.forEach((value, key) => rows.set(key, value as Stat));
    const audio = new Map<string, Stat>();
    const result: VoiceQualitySample = {
      audioPacketLossPct: null,
      audioJitterMs: null,
      audioRttMs: null,
      audioConcealedPct: null,
      audioJitterBufferDelayMs: null,
    };

    for (const [id, stat] of rows) {
      const inbound = direction === "subscribe";
      if (stat.type !== (inbound ? "inbound-rtp" : "remote-inbound-rtp")) continue;
      const local = typeof stat.localId === "string" ? rows.get(stat.localId) : undefined;
      if ((stat.kind ?? stat.mediaType ?? local?.kind ?? local?.mediaType) !== "audio") continue;
      audio.set(id, stat);

      const jitter = metric(stat, "jitter");
      if (jitter !== null && jitter >= 0) result.audioJitterMs = max(result.audioJitterMs, rounded(jitter * 1000));
      if (!inbound) {
        const rtt = metric(stat, "roundTripTime");
        const loss = metric(stat, "fractionLost");
        if (rtt !== null && rtt >= 0) result.audioRttMs = max(result.audioRttMs, rounded(rtt * 1000));
        if (loss !== null && loss >= 0 && loss <= 1) {
          result.audioPacketLossPct = max(result.audioPacketLossPct, rounded(loss * 100));
        }
        continue;
      }

      const previous = this.previous.get(id);
      const received = delta(stat, previous, "packetsReceived");
      const lostNow = metric(stat, "packetsLost");
      const lostBefore = metric(previous, "packetsLost");
      // Late arrivals can reduce packetsLost. Treat that as zero new loss, not a negative percent.
      if (received !== null && lostNow !== null && lostBefore !== null) {
        const lost = Math.max(0, lostNow - lostBefore);
        if (received + lost > 0) {
          result.audioPacketLossPct = max(result.audioPacketLossPct, rounded(100 * lost / (received + lost)));
        }
      }
      const concealed = delta(stat, previous, "concealedSamples");
      const samples = delta(stat, previous, "totalSamplesReceived");
      if (concealed !== null && samples !== null && samples > 0 && concealed <= samples) {
        result.audioConcealedPct = max(result.audioConcealedPct, rounded(100 * concealed / samples));
      }
      const delay = delta(stat, previous, "jitterBufferDelay");
      const emitted = delta(stat, previous, "jitterBufferEmittedCount");
      if (delay !== null && emitted !== null && emitted > 0) {
        result.audioJitterBufferDelayMs = max(result.audioJitterBufferDelayMs, rounded(1000 * delay / emitted));
      }
    }
    this.previous = audio;
    return result;
  }
}

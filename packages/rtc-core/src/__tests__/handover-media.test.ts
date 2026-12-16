import { describe, expect, it } from "vitest";
import { mediaSurvivedHandover, readHandoverEvidence } from "../handover-media";

function report(rows: Array<[string, Record<string, unknown>]>): RTCStatsReport {
  return new Map(rows) as unknown as RTCStatsReport;
}

describe("network handover evidence", () => {
  it("does not let incoming video conceal stopped call audio", () => {
    const sample = (a: number, v: number) => readHandoverEvidence(report([
      ["a", { type: "inbound-rtp", kind: "audio", bytesReceived: a }],
      ["v", { type: "inbound-rtp", kind: "video", bytesReceived: v }],
    ]), "subscribe");
    expect(mediaSurvivedHandover(sample(5, 5), sample(5, 200), "subscribe")).toBe(false);
    expect(mediaSurvivedHandover(sample(5, 5), sample(10, 5), "subscribe")).toBe(true);
  });

  it("requires remote delivery or a newly selected successful pair for a progressing sender", () => {
    const sample = (sent: number, delivered: number, pair: string, state = "succeeded") =>
      readHandoverEvidence(report([
        ["tx", { type: "outbound-rtp", kind: "audio", bytesSent: sent }],
        ["rx", { type: "remote-inbound-rtp", localId: "tx", packetsReceived: delivered }],
        ["transport", { type: "transport", selectedCandidatePairId: pair }],
        [pair, { type: "candidate-pair", state }],
      ]), "publish");
    const before = sample(100, 20, "old");
    expect(mediaSurvivedHandover(before, sample(200, 20, "old"), "publish")).toBe(false);
    expect(mediaSurvivedHandover(before, sample(200, 22, "old"), "publish")).toBe(true);
    expect(mediaSurvivedHandover(before, sample(200, 20, "new", "in-progress"), "publish")).toBe(false);
    expect(mediaSurvivedHandover(before, sample(200, 20, "new"), "publish")).toBe(true);
  });
});

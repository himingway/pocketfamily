import { describe, expect, it } from "vitest";
import { VoiceQualitySampler } from "../voice-quality";

function report(rows: Array<Record<string, unknown>>): RTCStatsReport {
  return new Map(rows.map((row) => [String(row.id), row])) as unknown as RTCStatsReport;
}

describe("VoiceQualitySampler", () => {
  it("keeps inbound audio loss and playout metrics independent of healthy higher-volume video", () => {
    const sampler = new VoiceQualitySampler();
    const video = { id: "v", type: "inbound-rtp", kind: "video" };
    const audio = { id: "a", type: "inbound-rtp", kind: "audio", jitter: 0.026 };
    const start = { ...audio, packetsReceived: 100, packetsLost: 5, totalSamplesReceived: 8000,
      concealedSamples: 100, jitterBufferDelay: 3, jitterBufferEmittedCount: 100 };
    expect(sampler.sample(report([start, { ...video, packetsReceived: 1000 }]), "subscribe").audioPacketLossPct).toBeNull();
    const next = { ...audio, packetsReceived: 140, packetsLost: 15, totalSamplesReceived: 16000,
      concealedSamples: 500, jitterBufferDelay: 9.4, jitterBufferEmittedCount: 180 };
    expect(sampler.sample(report([next, { ...video, packetsReceived: 6000 }]), "subscribe")).toMatchObject({
      audioPacketLossPct: 20, audioJitterMs: 26, audioConcealedPct: 5, audioJitterBufferDelayMs: 80,
    });
    expect(sampler.sample(report([next]), "subscribe").audioPacketLossPct).toBeNull();
    expect(sampler.sample(report([{ ...next, id: "new" }]), "subscribe").audioPacketLossPct).toBeNull();
    expect(sampler.sample(report([{ ...next, id: "new", packetsReceived: 2 }]), "subscribe").audioPacketLossPct).toBeNull();
  });

  it("uses WHIP audio RTCP only and associates reports by localId when kind is absent", () => {
    const sampler = new VoiceQualitySampler();
    const local = { id: "audio-tx", type: "outbound-rtp", kind: "audio" };
    const audio = { id: "a", type: "remote-inbound-rtp", localId: "audio-tx",
      fractionLost: 0.12, jitter: 0.017, roundTripTime: 0.11 };
    const video = { id: "v", type: "remote-inbound-rtp", kind: "video", fractionLost: 0, jitter: 0.001 };
    const expected = { audioPacketLossPct: 12, audioJitterMs: 17, audioRttMs: 110 };
    expect(sampler.sample(report([audio, video, local]), "publish")).toMatchObject(expected);
    expect(sampler.sample(report([video, local, audio]), "publish")).toMatchObject(expected);
    expect(sampler.sample(report([video]), "publish").audioPacketLossPct).toBeNull();
  });
});

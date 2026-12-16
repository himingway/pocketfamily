export type NetworkAdaptationLevel =
  | "normal"
  | "conserve_video"
  | "pause_interactive_video"
  | "voice_only_emergency";

export interface NetworkMetricsSample {
  rttMs: number | null;
  packetLossPct: number | null;
  hasActiveStall: boolean;
  /** The local camera is the only interactive video this client can reduce on its own. */
  hasLocalCamera?: boolean;
}

export interface AdaptationDecision {
  level: NetworkAdaptationLevel;
  targetMobileVideoBitrateKbps: number;
  shouldPauseInteractiveVideo: boolean;
  shouldPauseExternalHd: boolean;
  notice: string | null;
}

/**
 * M3 Weak-Network Priority Controller:
 * Strictly enforces `Voice > Interactive Video > External HD Video`.
 * Never assumes clients can directly change DJI Pocket 4's encoder bitrate.
 */
export class WeakNetworkController {
  private level: NetworkAdaptationLevel = "normal";
  private badTicks = 0;
  private goodTicks = 0;

  private readonly degradeTicks: number;
  private readonly recoverTicks: number;

  constructor(options?: { degradeTicks?: number; recoverTicks?: number }) {
    this.degradeTicks = options?.degradeTicks ?? 6;
    this.recoverTicks = options?.recoverTicks ?? 4;
  }

  get currentLevel(): NetworkAdaptationLevel {
    return this.level;
  }

  reset(): AdaptationDecision {
    this.level = "normal";
    this.badTicks = 0;
    this.goodTicks = 0;
    return this.toDecision();
  }

  evaluate(sample: NetworkMetricsSample): AdaptationDecision {
    // Calibrated for real cellular 4G/5G + personal hotspot + home broadband NAT:
    // transient 200-400ms RTT or 1-4% burst loss is normal and MUST NOT trigger weak-network mode.
    const isSeverelyDegraded =
      sample.hasActiveStall ||
      (sample.packetLossPct !== null && sample.packetLossPct >= 12) ||
      (sample.rttMs !== null && sample.rttMs >= 800);

    const isMildlyDegraded =
      (sample.packetLossPct !== null && sample.packetLossPct >= 5) ||
      (sample.rttMs !== null && sample.rttMs >= 450);

    const isHealthy =
      !sample.hasActiveStall &&
      (sample.packetLossPct !== null || sample.rttMs !== null) &&
      (sample.packetLossPct === null || sample.packetLossPct < 3) &&
      (sample.rttMs === null || sample.rttMs < 350);

    if (isSeverelyDegraded || isMildlyDegraded) {
      this.badTicks += isSeverelyDegraded ? 2 : 1;
      this.goodTicks = 0;
      if (this.badTicks >= this.degradeTicks) {
        this.badTicks = 0;
        if (sample.hasLocalCamera !== false || this.level === "normal") this.stepDown();
      }
    } else if (isHealthy) {
      this.badTicks = 0;
      if (this.level !== "normal") {
        this.goodTicks += 1;
        if (this.goodTicks >= this.recoverTicks) {
          this.goodTicks = 0;
          if (sample.hasLocalCamera === false) this.level = "normal";
          else this.stepUp();
        }
      }
    } else {
      // Unknown or neutral data breaks a consecutive evidence window.
      this.badTicks = 0;
      this.goodTicks = 0;
    }

    return this.toDecision();
  }

  private stepDown(): void {
    if (this.level === "normal") {
      this.level = "conserve_video";
    } else if (this.level === "conserve_video") {
      this.level = "pause_interactive_video";
    } else if (this.level === "pause_interactive_video") {
      this.level = "voice_only_emergency";
    }
  }

  private stepUp(): void {
    if (this.level === "voice_only_emergency") {
      this.level = "pause_interactive_video";
    } else if (this.level === "pause_interactive_video") {
      this.level = "conserve_video";
    } else if (this.level === "conserve_video") {
      this.level = "normal";
    }
  }

  private toDecision(): AdaptationDecision {
    switch (this.level) {
      case "normal":
        return {
          level: "normal",
          targetMobileVideoBitrateKbps: 900,
          shouldPauseInteractiveVideo: false,
          shouldPauseExternalHd: false,
          notice: null,
        };
      case "conserve_video":
        return {
          level: "conserve_video",
          targetMobileVideoBitrateKbps: 350,
          shouldPauseInteractiveVideo: false,
          shouldPauseExternalHd: true,
          notice: "当前网络偏弱，已降低手机视频码率以优先保障语音",
        };
      case "pause_interactive_video":
        return {
          level: "pause_interactive_video",
          targetMobileVideoBitrateKbps: 200,
          shouldPauseInteractiveVideo: true,
          shouldPauseExternalHd: true,
          notice: "网络波动较大，已暂停手机视频发送，优先保障语音",
        };
      case "voice_only_emergency":
        return {
          level: "voice_only_emergency",
          targetMobileVideoBitrateKbps: 0,
          shouldPauseInteractiveVideo: true,
          shouldPauseExternalHd: true,
          notice: "当前处于弱网模式：已暂停高清视频播放，全力保障实时语音",
        };
    }
  }
}

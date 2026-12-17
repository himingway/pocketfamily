import { writeFileSync } from "node:fs";
import path from "node:path";
import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestResult } from "@playwright/test/reporter";

// Private runner output only. Never serialize test titles, errors, stdout/stderr,
// timings, paths, URLs, media metadata, attachments or trace content.
const cases: Record<string, string> = {
  "family-app.spec.ts\u0000Full family lifecycle: pairing, Pocket 4 live auto-preview, Voice -> Video -> External Call, camera flip, diagnostics sanitization, hangup cleanup": "family-lifecycle",
  "family-app.spec.ts\u0000Phone camera viewer retries warm-up and closes without ending voice": "phone-camera-warmup",
  "family-app.spec.ts\u0000Bilateral phone cameras relay both real streams without replacing voice or capturing a second mic": "bilateral-cameras",
  "family-app.spec.ts\u0000Call rejection, cancellation (zero pre-answer media), and immediate device revocation": "reject-cancel-revoke",
  "family-app.spec.ts\u0000Pocket 4 mid-call drop never breaks active call + same-role duplicate device gracefully preempts old tab": "pocket-drop-preemption",
  "family-app.spec.ts\u0000iOS background/lock-screen audio reliability: AudioSession play-and-record, zero DELETE on pagehide, WS drop preserves active call, video power-pause & unlock recovery, honest iOS Audio diagnostics": "ios-background",
  "family-app.spec.ts\u0000Offline call ending survives reconnect and reload; stale calls never restart the microphone": "offline-end-reload",
  "family-app.spec.ts\u0000Reports a failed receive leg and retries it without rebuilding the publisher": "one-way-voice-retry",
  "family-app.spec.ts\u0000Replacing a paired Web tab closes its phone-camera capture during an active call": "replacement-capture-cleanup",
  "family-app.spec.ts\u0000Re-pairing binds the previously approved browser push subscription to the new device": "push-repair-binding",
  "family-app.spec.ts\u0000Track-stop mute survives foreground recovery and camera upgrade until explicit unmute": "track-stop-mute",
  "webrtc-bench.spec.ts\u0000establishes real WHIP + WHEP H.264/Opus media, switches camera 3x without black screen, cleans up via DELETE, and leaks zero secrets": "bench-whip-whep",
  "webrtc-bench.spec.ts\u0000auto-recovers WHIP + WHEP cleanly on simulated Android cellular -> wifi handover (T12) in real Chromium": "bench-handover",
  "webrtc-bench.spec.ts\u0000handles 401 AUTH_FAILURE (zero retry) and 404 SOURCE_OFFLINE (bounded retry) accurately in real browser UI": "bench-auth-source-errors"
};

const testStatus = {
  passed: "passed", failed: "failed", timedOut: "timed-out",
  skipped: "skipped", interrupted: "interrupted",
} as const;
const suiteStatus = {
  passed: "passed", failed: "failed", timedout: "timed-out", interrupted: "interrupted",
} as const;

export default class PocketFamilyPublicReporter implements Reporter {
  private root = "";
  private readonly outcome = new Map<string, string>(
    Object.values(cases).map((label) => [label, "not-run"]),
  );
  private unexpected = false;

  printsToStdio(): boolean { return true; }

  onBegin(config: FullConfig, suite: Suite): void {
    this.root = config.rootDir;
    const ids = new Set<string>();
    for (const test of suite.allTests()) {
      const label = this.label(test);
      if (!label || ids.has(label)) this.unexpected = true;
      else ids.add(label);
    }
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const label = this.label(test);
    if (!label) this.unexpected = true;
    else this.outcome.set(label, testStatus[result.status]);
  }

  onEnd(result: FullResult): void {
    const output = process.env.PF_CI_PROGRESS_FILE;
    if (!output) return;
    writeFileSync(output, JSON.stringify({
      schema: 1,
      unexpected: this.unexpected,
      suite: suiteStatus[result.status],
      cases: Object.fromEntries(this.outcome),
    }));
  }

  private label(test: TestCase): string | undefined {
    const file = path.relative(this.root, test.location.file);
    return cases[file + "\0" + test.title];
  }
}

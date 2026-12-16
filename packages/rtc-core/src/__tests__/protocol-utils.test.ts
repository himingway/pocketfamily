import { describe, expect, it } from "vitest";
import {
  applyOpusVoiceSdpParams,
  applyVideoBitrateToAnswer,
  buildAuthHeaders,
  buildMediaEndpointUrl,
  classifyHttpFailure,
  generateTrickleIceFragment,
  parseLinkIceServers,
  parseOfferSdp,
  redactSensitiveText,
  resolveSessionUrl,
} from "../protocol-utils";

describe("protocol-utils", () => {
  it("parses MediaMTX STUN-only and multi-entry Link headers", () => {
    expect(parseLinkIceServers('<stun:192.0.2.123:3478>; rel="ice-server"')).toEqual([
      { urls: ["stun:192.0.2.123:3478"] },
    ]);

    expect(
      parseLinkIceServers(
        '<stun:192.0.2.123:3478>; rel="ice-server", <https://example.com>; rel="describedby", <turn:1.2.3.4:3478>; rel="ice-server"; username="u1"; credential="p1"; credential-type="password"',
      ),
    ).toEqual([
      { urls: ["stun:192.0.2.123:3478"] },
      { urls: ["turn:1.2.3.4:3478"], username: "u1", credential: "p1" },
    ]);
  });

  it("builds endpoint URLs and resolves root-relative MediaMTX Location headers", () => {
    const endpoint = buildMediaEndpointUrl("https://pf-m0.pocketfamily.example:9443/", "/test/dad/", "whip");
    expect(endpoint).toBe("https://pf-m0.pocketfamily.example:9443/test/dad/whip");
    expect(resolveSessionUrl("/test/dad/whip/sec-1", endpoint)).toBe(
      "https://pf-m0.pocketfamily.example:9443/test/dad/whip/sec-1",
    );
    // Relative same-origin proxy endpoint (used by apps/web -> /api/rtc/*)
    expect(resolveSessionUrl("/api/rtc/sessions/opaque-1", "/api/rtc/whep/live/pocket4")).toBe(
      "/api/rtc/sessions/opaque-1",
    );
  });

  it("parses SDP offer and builds trickle-ice-sdpfrag ignoring empty end-of-candidates", () => {
    const sdp = [
      "v=0",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "a=ice-ufrag:ufrag1",
      "a=ice-pwd:pwd1",
      "a=mid:0",
      "m=video 9 UDP/TLS/RTP/SAVPF 96",
      "a=mid:1",
    ].join("\r\n");

    const meta = parseOfferSdp(sdp);
    const frag = generateTrickleIceFragment(meta, [
      { candidate: "candidate:1 1 udp 100 10.0.0.2 5000 typ host", sdpMLineIndex: 0, sdpMid: "0" },
      { candidate: "", sdpMLineIndex: 0, sdpMid: "0" },
    ]);
    expect(frag).toContain("a=ice-ufrag:ufrag1\r\n");
    expect(frag).toContain("a=mid:0\r\n");
    expect(frag).not.toContain("a=\r\n");
  });

  it("tunes Opus voice fmtp and answer TIAS cap", () => {
    const offer = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10";
    expect(applyOpusVoiceSdpParams(offer, 32)).toContain("maxaveragebitrate=32000;useinbandfec=1");

    const ans = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\na=rtpmap:96 H264/90000";
    expect(applyVideoBitrateToAnswer(ans, 900)).toContain("b=TIAS:900000");
  });

  it("classifies HTTP failures including MediaMTX already-publishing conflict", () => {
    expect(classifyHttpFailure(401)).toMatchObject({ category: "AUTH_FAILURE", retryable: false });
    expect(classifyHttpFailure(404)).toMatchObject({ category: "SOURCE_OFFLINE", retryable: true });
    expect(
      classifyHttpFailure(400, '{"error":"someone is already publishing to path test/dad"}'),
    ).toMatchObject({
      category: "SIGNALING_FAILURE",
      retryable: true,
      publisherConflict: true,
    });
    expect(
      classifyHttpFailure(400, '{"error":"codecs not supported by client"}'),
    ).toMatchObject({ category: "UNSUPPORTED_CODEC", retryable: false });
  });

  it("builds auth headers and redacts sensitive secrets", () => {
    expect(buildAuthHeaders({ user: "m0_dad", pass: "pw" })).toEqual({
      Authorization: "Basic bTBfZGFkOnB3",
    });
    const clean = redactSensitiveText(
      "Authorization: Bearer tok123456 https://u:p@h/a?token=sec a=ice-pwd:hideme a=fingerprint:sha-256 11:22",
    );
    expect(clean).not.toContain("tok123456");
    expect(clean).not.toContain("u:p");
    expect(clean).not.toContain("hideme");
    expect(clean).not.toContain("11:22");
  });
});

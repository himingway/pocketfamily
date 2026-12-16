import type { AuthCredentials, FaultCategory, OfferSdpMeta } from "@pocketfamily/shared";

/**
 * Build WHIP/WHEP HTTP Authorization header.
 * Credentials are kept in memory only and never logged.
 */
export function buildAuthHeaders(auth?: AuthCredentials): Record<string, string> {
  if (!auth) {
    return {};
  }
  if (auth.user && auth.user.length > 0) {
    const raw = `${auth.user}:${auth.pass ?? ""}`;
    const bytes = new TextEncoder().encode(raw);
    let binary = "";
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }
    return { Authorization: `Basic ${btoa(binary)}` };
  }
  if (auth.token && auth.token.length > 0) {
    return { Authorization: `Bearer ${auth.token}` };
  }
  return {};
}

/**
 * Build a MediaMTX WHIP or WHEP endpoint URL cleanly without double slashes.
 */
export function buildMediaEndpointUrl(
  baseUrl: string,
  streamPath: string,
  protocol: "whip" | "whep",
): string {
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  const cleanPath = streamPath.trim().replace(/^\/+|\/+$/g, "");
  if (!cleanBase || !cleanPath) {
    throw new Error("Base URL and stream path are required");
  }
  return `${cleanBase}/${cleanPath}/${protocol}`;
}

/**
 * Resolve MediaMTX Location response header against the WHIP/WHEP endpoint URL.
 */
export function resolveSessionUrl(
  locationHeader: string | null,
  endpointUrl: string,
): string {
  if (!locationHeader || !locationHeader.trim()) {
    throw new Error("Missing Location header in WHIP/WHEP 201 response");
  }
  const loc = locationHeader.trim();
  if (/^https?:\/\//i.test(loc)) {
    return loc;
  }

  let base = endpointUrl.trim();
  if (!/^https?:\/\//i.test(base)) {
    const originHref =
      typeof globalThis !== "undefined" &&
      "location" in globalThis &&
      typeof (globalThis as { location?: { href?: string } }).location?.href === "string"
        ? (globalThis as { location: { href: string } }).location.href
        : null;
    if (originHref) {
      base = new URL(base, originHref).toString();
    } else if (loc.startsWith("/")) {
      return loc;
    }
  }
  return new URL(loc, base).toString();
}

function unquoteLinkValue(value: string): string {
  try {
    return JSON.parse(`"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
  } catch {
    return value;
  }
}

/**
 * Parse RFC 9725 / MediaMTX Link response headers into RTCIceServer objects.
 */
export function parseLinkIceServers(linkHeader: string | null): RTCIceServer[] {
  if (!linkHeader || !linkHeader.trim()) {
    return [];
  }

  const servers: RTCIceServer[] = [];
  const entries = linkHeader.split(/,\s*(?=<)/);

  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    const urlMatch = entry.match(/^<([^>]+)>/);
    if (!urlMatch) {
      continue;
    }

    const relMatch = entry.match(/;\s*rel="?([^";\s]+)"?/i);
    if (!relMatch || relMatch[1].toLowerCase() !== "ice-server") {
      continue;
    }

    const server: RTCIceServer = { urls: [urlMatch[1]] };
    const userMatch = entry.match(/;\s*username="([^"]*)"/i);
    const credMatch = entry.match(/;\s*credential="([^"]*)"/i);

    if (userMatch && credMatch) {
      server.username = unquoteLinkValue(userMatch[1]);
      server.credential = unquoteLinkValue(credMatch[1]);
    }

    servers.push(server);
  }

  return servers;
}

/**
 * Parse ICE ufrag, pwd, and media sections (with a=mid) from an SDP offer.
 */
export function parseOfferSdp(sdp: string): OfferSdpMeta {
  const normalized = sdp.replace(/\r?\n/g, "\r\n");
  const lines = normalized.split("\r\n");

  let iceUfrag = "";
  let icePwd = "";
  const medias: Array<{ mLine: string; mid: string }> = [];

  for (const line of lines) {
    if (line.startsWith("m=")) {
      medias.push({
        mLine: line.slice("m=".length),
        mid: String(medias.length),
      });
    } else if (line.startsWith("a=mid:") && medias.length > 0) {
      medias[medias.length - 1].mid = line.slice("a=mid:".length).trim();
    } else if (iceUfrag === "" && line.startsWith("a=ice-ufrag:")) {
      iceUfrag = line.slice("a=ice-ufrag:".length).trim();
    } else if (icePwd === "" && line.startsWith("a=ice-pwd:")) {
      icePwd = line.slice("a=ice-pwd:".length).trim();
    }
  }

  return { iceUfrag, icePwd, medias };
}

export interface TrickleCandidateLike {
  candidate: string;
  sdpMLineIndex: number | null;
  sdpMid?: string | null;
}

/**
 * Generate an RFC 8840 application/trickle-ice-sdpfrag payload compatible with MediaMTX.
 */
export function generateTrickleIceFragment(
  offerMeta: OfferSdpMeta,
  candidates: TrickleCandidateLike[],
): string | null {
  const grouped = new Map<number, TrickleCandidateLike[]>();

  for (const candidate of candidates) {
    if (!candidate.candidate || candidate.candidate.trim() === "") {
      continue;
    }

    let index = candidate.sdpMLineIndex;
    if (index === null || index === undefined || index < 0) {
      if (candidate.sdpMid) {
        const found = offerMeta.medias.findIndex((m) => m.mid === candidate.sdpMid);
        index = found >= 0 ? found : 0;
      } else {
        index = 0;
      }
    }

    const list = grouped.get(index) ?? [];
    list.push(candidate);
    grouped.set(index, list);
  }

  if (grouped.size === 0) {
    return null;
  }

  let frag = `a=ice-ufrag:${offerMeta.iceUfrag}\r\na=ice-pwd:${offerMeta.icePwd}\r\n`;

  offerMeta.medias.forEach((media, index) => {
    const list = grouped.get(index);
    if (!list || list.length === 0) {
      return;
    }

    frag += `m=${media.mLine}\r\na=mid:${media.mid}\r\n`;
    for (const candidate of list) {
      frag += `a=${candidate.candidate}\r\n`;
    }
  });

  return frag;
}

/**
 * Reorder codec preferences on a transceiver so preferredMimeType comes first
 * without stripping fallback or RTX codecs.
 */
export function preferTransceiverCodec(
  transceiver: RTCRtpTransceiver,
  kind: "video" | "audio",
  direction: "send" | "receive",
  preferredMimeType: string,
): boolean {
  if (typeof transceiver.setCodecPreferences !== "function") {
    return false;
  }

  const caps =
    direction === "send"
      ? RTCRtpSender.getCapabilities?.(kind)
      : RTCRtpReceiver.getCapabilities?.(kind);

  if (!caps || !caps.codecs || caps.codecs.length === 0) {
    return false;
  }

  const target = preferredMimeType.toLowerCase();
  const preferred = caps.codecs.filter((c) => c.mimeType.toLowerCase() === target);
  if (preferred.length === 0) {
    return false;
  }

  const others = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== target);
  try {
    transceiver.setCodecPreferences([...preferred, ...others]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Tune Opus fmtp parameters for real-time voice (FEC enabled, bitrate cap).
 */
export function applyOpusVoiceSdpParams(sdp: string, bitrateKbps = 32): string {
  const normalized = sdp.replace(/\r?\n/g, "\r\n");
  const lines = normalized.split("\r\n");

  let opusPt: string | null = null;
  for (const line of lines) {
    const match = line.match(/^a=rtpmap:(\d+)\s+opus\/48000/i);
    if (match) {
      opusPt = match[1];
      break;
    }
  }
  if (!opusPt) {
    return sdp;
  }

  const targetBitrate = Math.max(16, Math.min(128, Math.round(bitrateKbps))) * 1000;
  const fmtpPrefix = `a=fmtp:${opusPt} `;
  let foundFmtp = false;

  const updated = lines.map((line) => {
    if (!line.startsWith(fmtpPrefix)) {
      return line;
    }
    foundFmtp = true;
    let params = line.slice(fmtpPrefix.length).trim();

    if (/maxaveragebitrate=\d+/i.test(params)) {
      params = params.replace(/maxaveragebitrate=\d+/i, `maxaveragebitrate=${targetBitrate}`);
    } else {
      params = params
        ? `${params};maxaveragebitrate=${targetBitrate}`
        : `maxaveragebitrate=${targetBitrate}`;
    }

    if (!/useinbandfec=/i.test(params)) {
      params += ";useinbandfec=1";
    }
    return `${fmtpPrefix}${params}`;
  });

  if (!foundFmtp) {
    const rtpmapIndex = updated.findIndex((l) => l.startsWith(`a=rtpmap:${opusPt} `));
    if (rtpmapIndex >= 0) {
      updated.splice(
        rtpmapIndex + 1,
        0,
        `${fmtpPrefix}minptime=10;useinbandfec=1;maxaveragebitrate=${targetBitrate}`,
      );
    }
  }

  return updated.join("\r\n");
}

/**
 * Insert b=TIAS cap into the video section of an SDP answer (matching MediaMTX publisher.js).
 */
export function applyVideoBitrateToAnswer(sdp: string, maxBitrateKbps: number): string {
  if (!Number.isFinite(maxBitrateKbps) || maxBitrateKbps <= 0) {
    return sdp;
  }

  const normalized = sdp.replace(/\r?\n/g, "\r\n");
  const sections = normalized.split("m=");
  const tiasBps = Math.round(maxBitrateKbps * 1000);

  for (let i = 1; i < sections.length; i++) {
    if (!sections[i].startsWith("video")) {
      continue;
    }
    const lines = sections[i].split("\r\n").filter((l) => !l.startsWith("b=TIAS:"));
    const cIndex = lines.findIndex((l) => l.startsWith("c="));
    if (cIndex >= 0) {
      lines.splice(cIndex + 1, 0, `b=TIAS:${tiasBps}`);
    } else {
      lines.splice(1, 0, `b=TIAS:${tiasBps}`);
    }
    sections[i] = lines.join("\r\n");
  }

  return sections.join("m=");
}

export interface ClassifiedHttpFailure {
  category: FaultCategory;
  message: string;
  retryable: boolean;
  /** True when MediaMTX rejects WHIP due to overridePublisher:false stale slot */
  publisherConflict: boolean;
}

/**
 * Map MediaMTX WHIP/WHEP HTTP failure responses into deterministic fault categories.
 */
export function classifyHttpFailure(
  status: number,
  bodyText = "",
): ClassifiedHttpFailure {
  let detail = bodyText.trim();
  if (detail.startsWith("{")) {
    try {
      const parsed = JSON.parse(detail) as { error?: string };
      if (parsed.error) {
        detail = parsed.error;
      }
    } catch {
      // Keep raw trimmed text
    }
  }

  if (status === 401 || status === 403) {
    return {
      category: "AUTH_FAILURE",
      message: detail || `Authentication failed (HTTP ${status})`,
      retryable: false,
      publisherConflict: false,
    };
  }

  if (status === 404) {
    return {
      category: "SOURCE_OFFLINE",
      message: detail || "Stream not found or offline (HTTP 404)",
      retryable: true,
      publisherConflict: false,
    };
  }

  if (status === 400) {
    if (/already publishing|source already/i.test(detail)) {
      return {
        category: "SIGNALING_FAILURE",
        message: detail || "Publisher slot still occupied on MediaMTX (HTTP 400)",
        retryable: true,
        publisherConflict: true,
      };
    }
    if (/codec|h265|hevc|unsupported|no tracks/i.test(detail)) {
      return {
        category: "UNSUPPORTED_CODEC",
        message: detail || "Codec negotiation rejected (HTTP 400)",
        retryable: false,
        publisherConflict: false,
      };
    }
    return {
      category: "SIGNALING_FAILURE",
      message: detail || "Signaling rejected (HTTP 400)",
      retryable: true,
      publisherConflict: false,
    };
  }

  return {
    category: "SIGNALING_FAILURE",
    message: detail || `HTTP signaling error (${status})`,
    retryable: status >= 500 || status === 408 || status === 429,
    publisherConflict: false,
  };
}

/**
 * Redact credentials, tokens, URL userinfo, and sensitive SDP fields before logging or exporting.
 */
export function redactSensitiveText(input: string): string {
  return input
    .replace(/(Authorization:\s*)(Basic|Bearer)\s+[^\s\r\n]+/gi, "$1$2 [REDACTED]")
    .replace(/(\bBasic\s+)[A-Za-z0-9+/=]{6,}/g, "$1[REDACTED]")
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/-]{6,}/g, "$1[REDACTED]")
    .replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, "$1[REDACTED]:[REDACTED]@")
    .replace(/([?&](?:token|pass|password|jwt|secret|auth)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/(a=ice-pwd:)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(/(a=fingerprint:[^\s]+\s+)[^\r\n]+/gi, "$1[REDACTED]");
}

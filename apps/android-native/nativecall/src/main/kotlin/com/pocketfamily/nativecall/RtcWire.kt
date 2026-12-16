package com.pocketfamily.nativecall

import java.net.URI
import java.util.Locale
import java.util.regex.Pattern

/** PocketFamily same-origin media signaling contract. Transport must not follow redirects. */
class RtcWire(private val origin: URI) {
    enum class Role(internal val path: String) {
        DAD("dad"), HOME("home");

        fun peer(): Role = if (this == DAD) HOME else DAD
    }

    /** Keep raw SDP only for setRemoteDescription. Never log it or wrap in exceptions. */
    class Created internal constructor(
        @JvmField val url: URI,
        @JvmField val ifMatch: String,
        @JvmField val answerSdp: String,
    )

    init {
        require(https(origin) && origin.rawQuery == null && origin.rawFragment == null &&
            (origin.rawPath.isEmpty() || origin.rawPath == "/")) { "HTTPS server root required" }
    }

    fun endpoint(role: Role, leg: CallMediaController.Leg): URI = origin.resolve(
        when (leg) {
            CallMediaController.Leg.WHIP_SEND -> "/api/rtc/whip/call/" + role.path
            CallMediaController.Leg.WHEP_PEER -> "/api/rtc/whep/call/" + role.peer().path
            CallMediaController.Leg.WHEP_POCKET -> "/api/rtc/whep/live/pocket4"
            CallMediaController.Leg.WHIP_CAMERA -> "/api/rtc/whip/camera/" + role.path
            CallMediaController.Leg.WHEP_CAMERA -> "/api/rtc/whep/camera/" + role.peer().path
        },
    )

    fun sessionLocation(header: String?): URI {
        require(!header.isNullOrEmpty()) { "Missing session URL" }
        val url = try {
            val ref = URI.create(header)
            require(ref.isAbsolute || header.startsWith("/") && !header.startsWith("//"))
            val path = ref.rawPath
            require(path != null && path.startsWith(PREFIX) && opaqueId.matcher(path.substring(PREFIX.length)).matches())
            origin.resolve(ref)
        } catch (_: IllegalArgumentException) {
            throw IllegalArgumentException("Invalid session URL")
        }
        require(https(url) && origin.host.equals(url.host, ignoreCase = true) &&
            port(origin) == port(url) && url.rawQuery == null && url.rawFragment == null
        ) { "Invalid session origin" }
        return url
    }

    fun parseCreated(status: Int, contentType: String?, location: String?, eTag: String?, body: String?): Created {
        require(status == 201 && contentType != null &&
            contentType.substringBefore(';').trim { it <= ' ' }.lowercase(Locale.ROOT) == SDP &&
            body != null && body.length <= 1048576 &&
            (body.startsWith("v=0\r\n") || body.startsWith("v=0\n"))
        ) { "Invalid SDP answer response" }
        val match = if (eTag == null || eTag.trim { it <= ' ' }.isEmpty()) "*" else eTag
        require(match.length <= 512 && '\r' !in match && '\n' !in match) { "Invalid session ETag" }
        return Created(sessionLocation(location), match, body)
    }

    companion object {
        const val CAMERA_CALL_ID = "x-pf-camera-call-id"
        const val SDP = "application/sdp"
        const val ICE_FRAGMENT = "application/trickle-ice-sdpfrag"
        private const val PREFIX = "/api/rtc/sessions/"
        private val opaqueId = Pattern.compile("[A-Za-z0-9_-]{1,128}")

        @JvmStatic
        fun openHeaders(leg: CallMediaController.Leg, callId: String?): Map<String, String> {
            if (leg != CallMediaController.Leg.WHIP_CAMERA && leg != CallMediaController.Leg.WHEP_CAMERA) {
                return emptyMap()
            }
            require(callId != null && opaqueId.matcher(callId).matches()) {
                "Camera stream requires a valid current call ID"
            }
            return mapOf(CAMERA_CALL_ID to callId)
        }

        private fun https(uri: URI): Boolean =
            "https".equals(uri.scheme, ignoreCase = true) && uri.host != null &&
                !uri.host.endsWith(".") && uri.rawUserInfo == null && uri.rawAuthority != null &&
                '%' !in uri.rawAuthority && !uri.rawAuthority.endsWith(":") &&
                uri.port != 0 && uri.port <= 65535

        private fun port(uri: URI): Int = if (uri.port == -1) 443 else uri.port
    }
}

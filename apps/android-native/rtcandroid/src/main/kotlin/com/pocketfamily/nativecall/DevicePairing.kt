package com.pocketfamily.nativecall

import java.net.URI

/** No generated value-style toString: it must not expose credentials. */
class DevicePairing(
    @JvmField val origin: URI,
    @JvmField val role: RtcWire.Role,
    @JvmField val tokens: AuthSession.Tokens,
) {
    init { RtcWire(origin) }

    companion object {
        @JvmStatic fun roleFromWire(role: String?): RtcWire.Role = when (role) {
            "dad" -> RtcWire.Role.DAD
            "home" -> RtcWire.Role.HOME
            else -> throw IllegalArgumentException("Unsupported device role")
        }
    }
}

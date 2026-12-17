package com.pocketfamily.nativecall

import java.util.UUID

/** Confined to the signaling actor. Only a matching attempt can approve or cancel an unbound call. */
class OutboundCallAttempt {
    val id: String = UUID.randomUUID().toString()
    var cancelled = false
        private set
    private var cancelledOn: Long? = null

    fun cancel() { cancelled = true }

    fun matches(serverAttemptId: String?): Boolean = id == serverAttemptId

    fun approves(serverAttemptId: String?, allowLegacyRing: Boolean): Boolean =
        !cancelled && (matches(serverAttemptId) || (serverAttemptId == null && allowLegacyRing))

    /** Request cancellation at most once per authoritative socket. */
    fun cancelIfDue(socketEpoch: Long): Boolean {
        if (!cancelled || cancelledOn == socketEpoch) return false
        cancelledOn = socketEpoch
        return true
    }

    companion object {
        private val pattern = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
        fun validId(value: String) = pattern.matches(value)
    }
}

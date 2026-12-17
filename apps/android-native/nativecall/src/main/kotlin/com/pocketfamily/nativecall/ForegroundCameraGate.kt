package com.pocketfamily.nativecall

/** One foreground owner's camera consent. The caller serializes UI and camera callbacks. */
class ForegroundCameraGate : AutoCloseable {
    /** Consent belongs to exactly one explicit action in one locally authorized call. */
    class Ticket private constructor() {
        companion object {
            @JvmSynthetic internal fun issue(): Ticket = Ticket()
        }
    }

    /** Must synchronously prevent outgoing frames before releasing hardware. */
    fun interface Capture : AutoCloseable {
        override fun close()
    }

    private var callId: String? = null
    private var foreground = false
    private var closed = false
    private var permitted = false
    private var opening = false
    private var stopping = false
    private var ticket: Ticket? = null
    private var capture: Capture? = null

    fun update(activeCallId: String?, activityForeground: Boolean) {
        if (closed) return
        val revoke = !activityForeground || activeCallId != callId
        callId = activeCallId
        foreground = activityForeground
        if (revoke) stop()
    }

    /** Only call from the explicit local camera button action. */
    fun request(): Ticket? {
        if (closed || stopping || !foreground || ticket != null ||
            callId?.codePoints()?.anyMatch { ch -> !Character.isWhitespace(ch) } != true
        ) return null
        return Ticket.issue().also { ticket = it }
    }

    fun permissionResult(requested: Ticket?, granted: Boolean): Boolean {
        if (!current(requested) || opening || capture != null) return false
        if (!granted) {
            stop()
            return false
        }
        permitted = true
        return true
    }

    fun begin(requested: Ticket?): Boolean {
        if (!current(requested) || !permitted || opening || capture != null) return false
        opening = true
        return true
    }

    /** Confirms permission again at handoff; stale capture must always be retired. */
    fun attach(requested: Ticket?, stillGranted: Boolean, started: Capture): Boolean {
        if (started === capture) {
            if (current(requested) && stillGranted) return true
            if (current(requested)) stop()
            return false
        }
        if (!current(requested) || !opening || capture != null) {
            started.close()
            return false
        }
        if (!stillGranted) {
            stop()
            started.close()
            return false
        }
        opening = false
        capture = started
        return true
    }

    /** Retire failed hardware but preserve the same explicit consent for a bounded foreground retry. */
    fun retry(requested: Ticket?): Boolean {
        if (!current(requested) || !permitted || opening) return false
        val previous = capture ?: return false
        capture = null
        stopping = true
        try {
            previous.close()
        } finally {
            stopping = false
        }
        return current(requested) && permitted
    }

    fun failed(requested: Ticket?) {
        if (current(requested)) stop()
    }

    fun stop() {
        ticket = null
        permitted = false
        opening = false
        val previous = capture
        capture = null
        if (previous != null) {
            stopping = true
            try {
                previous.close()
            } finally {
                stopping = false
            }
        }
    }

    override fun close() {
        if (closed) return
        closed = true
        foreground = false
        callId = null
        stop()
    }

    private fun current(requested: Ticket?): Boolean =
        !closed && !stopping && foreground && callId != null && requested != null && requested === ticket
}

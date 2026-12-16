package com.pocketfamily.nativecall

/** One explicit foreground viewing request. Times come from the same monotonic clock. */
class PocketPreviewRecovery {
    private var ordinary = 0
    private var notFound = 0
    private var waitingSince: Long? = null

    val retrying: Boolean get() = ordinary != 0 || notFound != 0

    fun reset() {
        ordinary = 0
        notFound = 0
        waitingSince = null
    }

    fun nextDelay(status: Int?, nowMs: Long): Long? {
        // Only a missing live path gets extra time. An auth or decoder error is not
        // evidence that a publisher is about to appear.
        if (status != 404) {
            if (ordinary >= 2) return null
            ordinary++
            return ordinary * 1500L
        }
        val start = waitingSince ?: nowMs.also { waitingSince = it }
        val delay = (notFound + 1).coerceAtMost(3) * 1500L
        if (notFound >= 8 || nowMs < start || nowMs - start > 30000L - delay) return null
        notFound++
        return delay
    }

    fun playback(firstFrameMs: Long, lastFrameMs: Long) {
        // A single keyframe then another stall must not re-arm endless retries.
        if (lastFrameMs - firstFrameMs >= 6500L) reset()
    }
}

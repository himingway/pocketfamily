package com.pocketfamily.nativecall

/** A local Camera2 frame or a connected ICE peer alone cannot establish video publishing. */
class VideoRtpWatch(private val startedAt: Long, private val timeoutMs: Long) {
    data class Sample(val id: String, val frames: Long, val packets: Long)
    enum class State { WAITING, FLOWING, STALLED }

    private var confirmed: Sample? = null
    private var latestProgress = startedAt

    fun update(now: Long, sample: Sample?): State {
        val previous = confirmed?.takeIf { it.id == sample?.id }
        if (sample != null && sample.frames > (previous?.frames ?: 0) && sample.packets > (previous?.packets ?: 0)) {
            confirmed = sample
            latestProgress = now
        }
        if (now - latestProgress >= timeoutMs) return State.STALLED
        return if (confirmed == null) State.WAITING else State.FLOWING
    }
}

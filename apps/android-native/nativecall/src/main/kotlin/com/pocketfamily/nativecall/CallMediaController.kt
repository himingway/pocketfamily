package com.pocketfamily.nativecall

import java.util.EnumMap
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException
import java.util.concurrent.CompletionStage
import java.util.concurrent.Executor

/** Native voice-first call lifetime. Callbacks may arrive late or on arbitrary threads. */
class CallMediaController(private val transport: Transport) {
    enum class Leg { WHIP_SEND, WHEP_PEER, WHEP_POCKET, WHIP_CAMERA, WHEP_CAMERA }
    enum class State { IDLE, OPENING, LIVE, FAILED }
    enum class Health { CONNECTED, DISCONNECTED, FAILED }

    interface Session {
        fun health(): Health = Health.CONNECTED
        fun receivedAudioBytes(): CompletionStage<Long> = CompletableFuture.completedFuture(0L)
        /** WHIP must disable the native audio track immediately when muted. */
        fun setMuted(muted: Boolean)
        /** Idempotently stop local capture and release transport resources. */
        fun close()
    }

    fun interface Transport {
        /** Returns ownership immediately; WHIP must honor initial mute before publishing. */
        fun open(callId: String, leg: Leg, muted: Boolean): Opening
    }

    class Opening(@JvmField val session: Session, @JvmField val ready: CompletionStage<Void>)

    private class Slot {
        var state = State.IDLE
        var generation = 0L
        var session: Session? = null
        var disconnectedSince: Long? = null
        var receiveProbe: ReceiveProbe? = null
        var failureStatus: Int? = null
    }

    private class ReceiveProbe(val armedAt: Long) {
        var baseline: Long? = null
        var baselineAt = 0L
        var samples = 0
        var pending = false
    }

    private val legs = EnumMap<Leg, Slot>(Leg::class.java).apply {
        for (leg in Leg.entries) put(leg, Slot())
    }
    private var callId: String? = null
    private var muted = false
    private var peerReceivedBefore = false
    private var nextPeerStartupAttemptAt = 0L

    @Synchronized
    fun start(id: String?): Unit = start(id, false)

    /** Only call after authoritative accept/connect state, not while ringing. */
    @Synchronized
    fun start(id: String?, initiallyMuted: Boolean) {
        require(!id.isNullOrEmpty()) { "Missing call ID" }
        if (id == callId) return
        callId?.let(::hangup)
        callId = id
        muted = initiallyMuted
        peerReceivedBefore = false
        nextPeerStartupAttemptAt = 0L
        // One leg cannot gate the other.
        startLeg(Leg.WHEP_PEER)
        startLeg(Leg.WHIP_SEND)
    }

    @Synchronized
    fun setPocketEnabled(id: String?, enabled: Boolean) {
        if (!current(id)) return
        if (!enabled) stopLeg(Leg.WHEP_POCKET)
        else if (slot(Leg.WHEP_POCKET).state == State.IDLE) startLeg(Leg.WHEP_POCKET)
    }

    @Synchronized
    fun setMuted(id: String?, nextMuted: Boolean) {
        if (!current(id)) return
        muted = nextMuted
        val sender = slot(Leg.WHIP_SEND)
        val session = sender.session ?: return
        try {
            session.setMuted(nextMuted)
        } catch (_: RuntimeException) {
            // Fail closed if the local track cannot be muted.
            stopLeg(Leg.WHIP_SEND)
            sender.state = State.FAILED
        }
    }

    @Synchronized
    fun retry(id: String?, leg: Leg) {
        if (current(id) && slot(leg).state == State.FAILED) startLeg(leg)
    }

    /**
     * Initial WHEP can return 404 while the remote, independent WHIP leg is starting.
     * Return true while handling this case, without spending the normal recovery budget.
     */
    @Synchronized
    fun retryInitialPeerNotFound(id: String?, startedAtMillis: Long, nowMillis: Long): Boolean {
        val receiver = slot(Leg.WHEP_PEER)
        val elapsed = nowMillis - startedAtMillis
        if (!current(id) || peerReceivedBefore || receiver.state != State.FAILED ||
            receiver.failureStatus != 404 || elapsed !in 0L until 15_000L
        ) return false
        if (nowMillis >= nextPeerStartupAttemptAt) {
            nextPeerStartupAttemptAt = nowMillis + 2400L
            startLeg(Leg.WHEP_PEER)
        }
        return true
    }

    @Synchronized
    fun checkHealth(id: String?, leg: Leg, nowMillis: Long) {
        if (!current(id)) return
        val state = slot(leg)
        val session = state.session ?: return
        if (state.state != State.LIVE) return
        val health = session.health()
        if (health == Health.CONNECTED) {
            state.disconnectedSince = null
        } else {
            val since = state.disconnectedSince ?: nowMillis.also { state.disconnectedSince = it }
            if (health == Health.FAILED || nowMillis - since >= 4500) reportLost(id, leg, session)
        }
    }

    @Synchronized
    fun watchReceiveAfterHandoff(id: String?, nowMillis: Long) {
        val state = slot(Leg.WHEP_PEER)
        if (current(id) && state.state == State.LIVE && state.session != null) {
            state.receiveProbe = ReceiveProbe(nowMillis)
        }
    }

    /** ICE may still say CONNECTED on a stale route where RTP no longer advances. */
    @Synchronized
    fun checkReceiveAfterHandoff(id: String?, nowMillis: Long, actor: Executor) {
        val receive = slot(Leg.WHEP_PEER)
        val probe = receive.receiveProbe ?: return
        val session = receive.session ?: return
        if (!current(id) || receive.state != State.LIVE) return
        if (nowMillis - probe.armedAt > 14000) {
            receive.receiveProbe = null
            return
        }
        if (probe.pending || session.health() != Health.CONNECTED) return
        probe.pending = true
        try {
            session.receivedAudioBytes().whenCompleteAsync({ bytes, error ->
                synchronized(this) {
                    if (!current(id) || receive.session !== session || receive.receiveProbe !== probe) return@synchronized
                    probe.pending = false
                    if (error != null || bytes == null || bytes <= 0) return@synchronized
                    val baseline = probe.baseline
                    if (baseline == null || bytes < baseline) {
                        probe.baseline = bytes
                        probe.baselineAt = nowMillis
                        probe.samples = 1
                    } else if (bytes > baseline) {
                        receive.receiveProbe = null
                    } else if (++probe.samples >= 3 && nowMillis - probe.baselineAt >= 6500) {
                        // One bounded receive-only recovery, without disturbing the mic.
                        reportLost(id, Leg.WHEP_PEER, session)
                    }
                }
            }, actor)
        } catch (_: RuntimeException) {
            probe.pending = false
        }
    }

    @Synchronized
    fun reportLost(id: String?, leg: Leg, session: Session?) {
        val state = slot(leg)
        if (!current(id) || session == null || state.session !== session) return
        stopLeg(leg)
        state.state = State.FAILED
    }

    @Synchronized
    fun hangup(id: String?) {
        if (!current(id)) return
        callId = null
        muted = false
        stopLeg(Leg.WHIP_SEND)
        stopLeg(Leg.WHEP_PEER)
        stopLeg(Leg.WHEP_POCKET)
    }

    @Synchronized
    fun receivedAudioBytes(id: String?): CompletionStage<Long> {
        val state = slot(Leg.WHEP_PEER)
        return if (current(id) && state.state == State.LIVE) {
            state.session?.receivedAudioBytes() ?: CompletableFuture.completedFuture(0L)
        } else CompletableFuture.completedFuture(0L)
    }

    @Synchronized fun state(leg: Leg): State = slot(leg).state
    @Synchronized fun activeCallId(): String? = callId
    @Synchronized fun isMuted(): Boolean = muted

    private fun slot(leg: Leg): Slot = legs.getValue(leg)
    private fun current(id: String?): Boolean = callId != null && callId == id

    private fun startLeg(leg: Leg) {
        val state = slot(leg)
        val generation = ++state.generation
        state.state = State.OPENING
        state.failureStatus = null
        try {
            val opening = transport.open(checkNotNull(callId), leg, leg == Leg.WHIP_SEND && muted)
            state.session = opening.session
            opening.ready.whenComplete { _, error -> settle(leg, generation, error) }
        } catch (_: RuntimeException) {
            stopLeg(leg)
            state.state = State.FAILED
        }
    }

    @Synchronized
    private fun settle(leg: Leg, generation: Long, error: Throwable?) {
        val state = slot(leg)
        if (state.generation != generation) return
        if (error == null) {
            state.state = State.LIVE
            if (leg == Leg.WHEP_PEER) peerReceivedBefore = true
        } else {
            var cause = error
            while (cause is CompletionException) cause = cause.cause ?: break
            stopLeg(leg)
            state.failureStatus = (cause as? RtcHttpTransport.Failure)?.status
            state.state = State.FAILED
        }
    }

    private fun stopLeg(leg: Leg) {
        val state = slot(leg)
        ++state.generation
        val old = state.session
        state.session = null
        state.disconnectedSince = null
        state.receiveProbe = null
        state.failureStatus = null
        state.state = State.IDLE
        try {
            old?.close()
        } catch (_: RuntimeException) {
            // One failing leg must not prevent stopping the rest.
        }
    }
}

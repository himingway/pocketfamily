package com.pocketfamily.nativecall

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.SystemClock
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.webrtc.PeerConnectionFactory

/** Foreground voice lifecycle. The app asks for microphone permission before initiate or accept. */
class VoiceCallSession(
    context: Context,
    private val pairing: DevicePairing,
    binding: AuthSession.Binding,
    private val actor: ScheduledExecutorService,
    private val listener: Listener,
) : AutoCloseable {
    enum class Screen {
        OFFLINE, IDLE, DIALING, INCOMING, INCOMING_AUDIO_ONLY, INCOMING_OFFLINE, OUTGOING, RECOVERABLE, RECOVERABLE_OFFLINE,
        CONNECTING, IN_CALL, RECONNECTING, RECEIVE_FAILED, SEND_FAILED, MEDIA_FAILED, ENDING, AUTH_UNAVAILABLE, CLOSED;

        // A failed receiver does not stop the independent microphone sender.
        fun canMute(): Boolean = this == CONNECTING || this == IN_CALL || this == RECONNECTING ||
            this == RECEIVE_FAILED || this == SEND_FAILED || this == MEDIA_FAILED

        fun isIncoming(): Boolean = this == INCOMING || this == INCOMING_AUDIO_ONLY

        fun canConsent(): Boolean = isIncoming() || this == RECOVERABLE

        fun canEnd(): Boolean = canMute() || canConsent() || this == RECOVERABLE_OFFLINE ||
            this == INCOMING_OFFLINE || this == OUTGOING || this == DIALING

        fun hasVoiceOutput(): Boolean = this == IN_CALL || this == SEND_FAILED || this == RECONNECTING

        companion object {
            @JvmStatic fun forMedia(send: CallMediaController.State, receive: CallMediaController.State,
                                    sendRetries: Int, recvRetries: Int): Screen {
                val sending = send == CallMediaController.State.LIVE
                val receiving = receive == CallMediaController.State.LIVE
                val sendFailed = send == CallMediaController.State.FAILED && sendRetries >= RETRY_LIMIT
                val receiveFailed = receive == CallMediaController.State.FAILED && recvRetries >= RETRY_LIMIT
                return when {
                    sending && receiving -> IN_CALL
                    sending && receiveFailed -> RECEIVE_FAILED
                    receiving && sendFailed -> SEND_FAILED
                    sendFailed || receiveFailed -> MEDIA_FAILED
                    else -> CONNECTING
                }
            }
        }
    }
    fun interface Listener { fun changed(screen: Screen, muted: Boolean, actionCallId: String?) }

    private val connectivity = context.applicationContext.getSystemService(ConnectivityManager::class.java)
    private val journal = VoiceEndJournal(context.applicationContext.noBackupFilesDir,
        pairing.origin, pairing.role, pairing.tokens.deviceId())
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var lastNetwork: Network? = null
    private var defaultLost = false
    private var started = false
    private var networkDebounce: ScheduledFuture<*>? = null
    private val media: CallMediaController
    private val socket: SignalingSocket
    private var factory: PeerConnectionFactory? = null
    private var online = false
    private var authorityReady = false
    private var attemptCapability = false
    private var closed = false
    private var terminal = false
    @Volatile private var closing = false
    private var ringId: String? = null
    private var approvedId: String? = null
    private var pendingEnd: PendingCallEnd? = null
    private var serverCallId: String? = null
    private var pendingEndSend: CompletableFuture<Boolean>? = null
    private var ringIncoming = false
    private var activePhase = false
    private var nonVoiceMode = false
    private var outbound: OutboundCallAttempt? = null
    private var outboundOn = 0L
    private var mediaSequence = 0L
    private var sendRetries = 0
    private var recvRetries = 0
    private var sendStable = 0
    private var recvStable = 0
    private var signalingSequence = 0L
    private var approvedMuted = false

    init {
        val owner = NativeAudioPeer.createFactory(context)
        factory = owner
        try {
            val wire = RtcWire(pairing.origin)
            media = CallMediaController(RtcHttpTransport(wire, pairing.role,
                OkHttpRtcClient(pairing.origin, binding), NativeAudioPeerFactory(owner), actor))
            socket = SignalingSocket(pairing.origin, binding, actor, object : SignalingSocket.Listener {
                override fun state(state: SignalingSocket.State) = connection(state)
                override fun message(event: JSONObject) = fromServer(event)
            })
        } catch (failure: RuntimeException) {
            owner.dispose()
            factory = null
            throw failure
        }
    }

    fun connect() {
        if (closing) return
        actor.execute {
            if (!active() || started) return@execute
            started = true
            watchDefaultNetwork()
            socket.start()
        }
    }

    private fun watchDefaultNetwork() {
        val manager = connectivity ?: return
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                networkEvent {
                    if (!active() || networkCallback !== this || (network == lastNetwork && !defaultLost))
                        return@networkEvent
                    val previous = lastNetwork
                    lastNetwork = network
                    defaultLost = false
                    if (previous == null) return@networkEvent
                    networkDebounce?.cancel(false)
                    networkDebounce = actor.schedule(Runnable {
                        if (active() && !defaultLost && network == lastNetwork) {
                            media.watchReceiveAfterHandoff(media.activeCallId(), SystemClock.elapsedRealtime())
                            socket.reconnectAfterNetworkChange()
                        }
                    }, 650, TimeUnit.MILLISECONDS)
                }
            }

            override fun onLost(network: Network) {
                networkEvent {
                    if (!active() || networkCallback !== this || network != lastNetwork) return@networkEvent
                    defaultLost = true
                    networkDebounce?.cancel(false)
                }
            }
        }
        try {
            lastNetwork = manager.activeNetwork
            manager.registerDefaultNetworkCallback(callback)
            networkCallback = callback
        } catch (_: RuntimeException) { /* normal socket retries and native ICE still work */ }
    }

    private fun networkEvent(action: Runnable) {
        try { actor.execute(action) } catch (_: RejectedExecutionException) { /* retired session */ }
    }

    private fun stopWatchingNetwork() {
        networkDebounce?.cancel(false)
        networkDebounce = null
        networkCallback?.let {
            try { connectivity?.unregisterNetworkCallback(it) }
            catch (_: RuntimeException) { /* already retired */ }
            networkCallback = null
        }
    }

    fun startVoice() {
        actor.execute {
            if (!active() || !authorityReady || outbound != null || serverCallId != null) return@execute
            val attempt = OutboundCallAttempt()
            outbound = attempt
            outboundOn = signalingSequence
            emit(Screen.DIALING)
            socket.send(SignalingSocket.Command.INITIATE_VOICE, null, false, attempt.id).thenAccept { sent ->
                if (active() && outbound === attempt && !sent) {
                    outbound = null
                    if (attempt.cancelled) journal.confirmed()
                    render()
                }
            }
            actor.schedule(Runnable {
                if (active() && outbound === attempt && !attempt.cancelled) cancelUnbound(attempt)
            }, 12, TimeUnit.SECONDS)
        }
    }

    fun accept(expectedCallId: String) {
        actor.execute {
            val id = serverCallId
            if (!active() || !authorityReady || id == null || id != expectedCallId || id == pendingEnd?.id) return@execute
            if (activePhase && media.activeCallId() == null && id != approvedId) {
                // A process restart is not consent. Only an explicit resume can re-open media.
                approvedId = id
                // The previous process may have muted locally while disconnected. A new process
                // can't assume the server knows that, so require a second gesture to unmute.
                approvedMuted = true
                startMedia(id)
                socket.send(SignalingSocket.Command.SET_MUTED, id, true)
                render()
            } else if (id == ringId && ringIncoming) {
                approvedId = id
                approvedMuted = false
                socket.send(SignalingSocket.Command.ACCEPT, id, false).thenAccept { sent ->
                    if (!sent && id == approvedId) {
                        approvedId = null
                        render()
                    }
                }
            }
        }
    }

    @JvmOverloads
    fun end(expectedCallId: String? = null) {
        actor.execute {
            if (closed || terminal) return@execute
            val id = serverCallId
            if (expectedCallId != null && expectedCallId != id) return@execute
            if (id == null) outbound?.let(::cancelUnbound)
            else {
                endKnown(id)
                render()
            }
        }
    }

    private fun endKnown(id: String) {
        if (pendingEnd?.id == id) return
        pendingEnd = PendingCallEnd(id, endCommand())
        approvedId = null
        stopMedia()
        journal.remember(id, System.currentTimeMillis())
        sendEndIfDue(id, ringId != null)
    }

    private fun cancelUnbound(attempt: OutboundCallAttempt) {
        if (outbound !== attempt || attempt.cancelled) return
        attempt.cancel()
        if (attemptCapability) {
            journal.rememberAttempt(attempt.id, System.currentTimeMillis())
            sendCancelIfDue()
        } else {
            // Legacy server cannot correlate attempts. Withhold approval and show a late ring
            // with a normal end action, never assume it's safe to end an unrelated call.
            outbound = null
        }
        render()
    }

    private fun sendCancelIfDue() {
        val attempt = outbound ?: return
        if (authorityReady && attemptCapability && attempt.cancelIfDue(signalingSequence))
            socket.send(SignalingSocket.Command.CANCEL_ATTEMPT, null, false, attempt.id)
    }

    private fun sendEndIfDue(id: String, ringing: Boolean) {
        val command = pendingEnd?.takeIfDue(id, ringing, authorityReady, signalingSequence) ?: return
        pendingEndSend = socket.send(command, id, false).toCompletableFuture()
    }

    /** Read-only local binding for the separately owned foreground camera. */
    fun activeCallId(): String? = media.activeCallId()

    fun receivedAudioBytes(): CompletionStage<Long> = media.receivedAudioBytes(media.activeCallId())

    fun toggleMute() {
        actor.execute {
            if (!active()) return@execute
            val id = media.activeCallId() ?: return@execute
            val muted = !media.isMuted()
            approvedMuted = muted
            media.setMuted(id, muted)
            socket.send(SignalingSocket.Command.SET_MUTED, id, muted)
            render()
        }
    }

    private fun connection(state: SignalingSocket.State) {
        if (closed) return
        val wasOnline = online
        online = state == SignalingSocket.State.ONLINE
        if (!online) authorityReady = false
        if (online) signalingSequence++
        when (state) {
            SignalingSocket.State.AUTH_UNAVAILABLE, SignalingSocket.State.REPLACED, SignalingSocket.State.REVOKED -> {
                terminal = true
                stopWatchingNetwork()
                stopMedia()
                render()
                return
            }
            else -> Unit
        }
        val lost = media.activeCallId()
        if (wasOnline && !online && lost != null) {
            val sequence = ++signalingSequence
            actor.schedule(Runnable {
                if (active() && !online && sequence == signalingSequence && lost == media.activeCallId()) {
                    // Signaling can disappear while RTP still flows. Bound capture when an
                    // authoritative connection really cannot be reestablished.
                    endKnown(lost)
                    render()
                }
            }, CONTROL_GRACE_SECONDS, TimeUnit.SECONDS)
        }
        if (!online) render() // Do not reenable controls before the authoritative snapshot.
    }

    private fun fromServer(event: JSONObject) {
        if (!active()) return
        when (event.optString("type")) {
            "presence:sync" -> {
                val snapshot = event.optJSONObject("presence") ?: return
                if (!snapshot.has("activeCall")) return
                val firstOnSocket = !authorityReady
                authorityReady = true
                attemptCapability = snapshot.optJSONObject("capabilities")?.optBoolean("callAttemptId") == true
                update(snapshot.optJSONObject("activeCall"))
                if (firstOnSocket) {
                    val id = media.activeCallId()
                    if (id != null && id == approvedId)
                        socket.send(SignalingSocket.Command.SET_MUTED, id, approvedMuted)
                }
                sendCancelIfDue()
            }
            "call:state" -> if (authorityReady && event.has("call")) update(event.optJSONObject("call"))
            "call:ended" -> {
                val ended = event.optJSONObject("call") ?: return
                val matched = outbound?.matches(wireAttempt(ended)) == true
                if (matched) outbound = null
                if (ended.optString("id") == serverCallId) update(null)
                else if (matched) {
                    if (pendingEnd == null) journal.confirmed()
                    render()
                }
            }
            "call:attempt_cancelled" -> {
                val attempt = outbound
                if (attempt?.cancelled == true && attempt.matches(wireAttempt(event))) {
                    outbound = null
                    if (pendingEnd == null) journal.confirmed()
                    render()
                }
            }
            "error" -> if (outbound?.cancelled == false) {
                outbound = null
                render()
            }
        }
    }

    private fun wireAttempt(value: JSONObject): String? =
        value.optString("attemptId").takeIf { OutboundCallAttempt.validId(it) }

    private fun update(call: JSONObject?) {
        if (call == null || call.optString("status") == "ended") {
            if (call != null && call.optString("id") != serverCallId) return
            journal.restore(null, System.currentTimeMillis())
            if (outbound?.cancelled != true) journal.confirmed()
            serverCallId = null
            ringId = null
            activePhase = false
            nonVoiceMode = false
            approvedId = null
            pendingEnd = null
            pendingEndSend = null
            stopMedia()
            render()
            return
        }
        val id = call.optString("id")
        val phase = call.optString("status")
        val isActive = phase == "active" || phase == "connecting" || phase == "reconnecting"
        if (!idPattern.matches(id) || (!isActive && phase != "ringing")) return
        val isDad = pairing.role == RtcWire.Role.DAD
        val mine = if (isDad) "dad" else "home"
        val other = if (isDad) "home" else "dad"
        val isCaller = mine == call.optString("callerRole") && other == call.optString("calleeRole")
        val inbound = mine == call.optString("calleeRole") && other == call.optString("callerRole")
        if (!inbound && !isCaller) return
        if (serverCallId != null && id != serverCallId) {
            stopMedia()
            journal.confirmed()
            approvedId = null
            pendingEnd = null
            pendingEndSend = null
        }
        serverCallId = id
        activePhase = isActive
        nonVoiceMode = call.optString("mode") != "voice"
        ringId = id.takeIf { phase == "ringing" }
        ringIncoming = inbound
        val serverAttempt = if (isCaller) wireAttempt(call) else null
        val attempt = outbound
        val restored = journal.restore(id, System.currentTimeMillis(), serverAttempt)
        val cancelled = attempt?.cancelled == true && attempt.matches(serverAttempt)
        if ((restored || cancelled) && pendingEnd?.id != id) {
            pendingEnd = PendingCallEnd(id, endCommand())
        }
        if (id == pendingEnd?.id) {
            // Only reconcile against the authoritative call in this authenticated socket.
            sendEndIfDue(id, ringId != null)
            render()
            return
        }
        if (isCaller && attempt?.approves(serverAttempt, !attemptCapability && !nonVoiceMode &&
                phase == "ringing" && outboundOn == signalingSequence) == true) {
            outbound = null
            approvedId = id
            approvedMuted = false
        }
        // Audio transport is shared across modes. Even a legacy non-voice invite can
        // be answered for audio; all use of a camera still needs a separate gesture.
        if (isActive && id == approvedId && id != media.activeCallId()) startMedia(id)
        render()
    }

    private fun startMedia(id: String) {
        media.start(id, approvedMuted)
        sendRetries = 0
        recvRetries = 0
        sendStable = 0
        recvStable = 0
        tick(id, ++mediaSequence, SystemClock.elapsedRealtime())
    }

    private fun tick(id: String, sequence: Long, startedAt: Long) {
        actor.schedule(Runnable {
            if (!active() || sequence != mediaSequence || id != media.activeCallId()) return@Runnable
            val send = CallMediaController.Leg.WHIP_SEND
            val receive = CallMediaController.Leg.WHEP_PEER
            val now = SystemClock.elapsedRealtime()
            media.checkHealth(id, send, now)
            media.checkHealth(id, receive, now)
            if (online && !defaultLost) media.checkReceiveAfterHandoff(id, now, actor)
            if (media.state(send) == CallMediaController.State.LIVE) {
                if (++sendStable >= 8) {
                    sendStable = 8
                    sendRetries = 0
                }
            } else sendStable = 0
            if (media.state(receive) == CallMediaController.State.LIVE) {
                if (++recvStable >= 8) {
                    recvStable = 8
                    recvRetries = 0
                }
            } else recvStable = 0
            if (online && media.state(send) == CallMediaController.State.FAILED && sendRetries < RETRY_LIMIT) {
                sendRetries++
                media.retry(id, send)
            }
            if (online && media.state(receive) == CallMediaController.State.FAILED && recvRetries < RETRY_LIMIT &&
                !media.retryInitialPeerNotFound(id, startedAt, now)) {
                recvRetries++
                media.retry(id, receive)
            }
            render()
            tick(id, sequence, startedAt)
        }, 1200, TimeUnit.MILLISECONDS)
    }

    private fun stopMedia() {
        media.activeCallId()?.let { media.hangup(it) }
        mediaSequence++
    }

    private fun active() = !closed && !terminal && !closing
    private fun emit(screen: Screen) = listener.changed(
        screen, media.isMuted(),
        if (screen.canConsent() || screen == Screen.INCOMING_OFFLINE) serverCallId else null,
    )

    private fun render() {
        if (closed) {
            emit(Screen.CLOSED)
            return
        }
        if (terminal) {
            emit(Screen.AUTH_UNAVAILABLE)
            return
        }
        if (media.activeCallId() != null) {
            val send = media.state(CallMediaController.Leg.WHIP_SEND)
            val receive = media.state(CallMediaController.Leg.WHEP_PEER)
            emit(if (authorityReady) Screen.forMedia(send, receive, sendRetries, recvRetries)
                else Screen.RECONNECTING)
        } else when {
            pendingEnd != null -> emit(Screen.ENDING)
            // The cached exact ring may be declined locally, but never answered or sounded
            // until an authoritative snapshot confirms that it is still the current ring.
            ringId != null && ringIncoming && !authorityReady -> emit(Screen.INCOMING_OFFLINE)
            ringId != null -> emit(when {
                !ringIncoming -> Screen.OUTGOING
                nonVoiceMode -> Screen.INCOMING_AUDIO_ONLY
                else -> Screen.INCOMING
            })
            serverCallId != null && activePhase -> emit(if (authorityReady) Screen.RECOVERABLE else Screen.RECOVERABLE_OFFLINE)
            outbound?.cancelled == true -> emit(Screen.ENDING)
            outbound != null -> emit(Screen.DIALING)
            else -> emit(if (authorityReady) Screen.IDLE else Screen.OFFLINE)
        }
    }

    private fun endCommand(): SignalingSocket.Command = when {
        ringId == null -> SignalingSocket.Command.HANGUP
        ringIncoming -> SignalingSocket.Command.REJECT
        else -> SignalingSocket.Command.CANCEL
    }

    override fun close() {
        closing = true
        actor.execute {
            if (closed) return@execute
            closed = true
            stopWatchingNetwork()
            stopMedia()
            val id = serverCallId
            val ending = pendingEnd
            val pending = pendingEndSend
            when {
                terminal -> socket.close()
                id != null && id == approvedId && ending == null -> {
                    journal.remember(id, System.currentTimeMillis())
                    socket.closeWithFinalCommand(endCommand(), id)
                }
                ending != null && ending.id == id && pending != null && !pending.getNow(false) ->
                    // A queued end() may not have reached the socket actor before close().
                    socket.closeWithFinalCommand(ending.command, id)
                pending != null -> socket.closeAfterQueuedMessages()
                outbound != null && attemptCapability -> {
                    val attempt = requireNotNull(outbound)
                    if (!attempt.cancelled) {
                        attempt.cancel()
                        journal.rememberAttempt(attempt.id, System.currentTimeMillis())
                    }
                    socket.closeWithFinalCommand(SignalingSocket.Command.CANCEL_ATTEMPT, null, attempt.id)
                }
                else -> socket.close()
            }
            factory?.dispose()
            factory = null
            render()
        }
    }

    private companion object {
        const val RETRY_LIMIT = 3
        const val CONTROL_GRACE_SECONDS = 90L
        val idPattern = Regex("[A-Za-z0-9_-]{1,128}")
    }
}

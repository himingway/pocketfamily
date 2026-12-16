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
        OFFLINE, IDLE, DIALING, INCOMING, OUTGOING, CONNECTING, IN_CALL,
        RECEIVE_FAILED, SEND_FAILED, MEDIA_FAILED, ENDING, AUTH_UNAVAILABLE, CLOSED;

        // A failed receiver does not stop the independent microphone sender.
        fun canMute(): Boolean = this == CONNECTING || this == IN_CALL ||
            this == RECEIVE_FAILED || this == SEND_FAILED || this == MEDIA_FAILED

        fun hasVoiceOutput(): Boolean = this == IN_CALL || this == SEND_FAILED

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
    fun interface Listener { fun changed(screen: Screen, muted: Boolean, incomingCallId: String?) }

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
    private var closed = false
    private var terminal = false
    @Volatile private var closing = false
    private var ringId: String? = null
    private var approvedId: String? = null
    private var pendingEnd: PendingCallEnd? = null
    private var serverCallId: String? = null
    private var pendingEndSend: CompletableFuture<Boolean>? = null
    private var ringIncoming = false
    private var outboundPending = false
    private var outboundSequence = 0L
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
            if (closed || terminal || !online || outboundPending || serverCallId != null) return@execute
            outboundPending = true
            val sequence = ++outboundSequence
            emit(Screen.DIALING)
            socket.send(SignalingSocket.Command.INITIATE_VOICE, null, false).thenAccept { sent ->
                if (active() && sequence == outboundSequence && !sent) {
                    outboundPending = false
                    render()
                }
            }
            actor.schedule(Runnable {
                if (active() && sequence == outboundSequence && outboundPending) {
                    outboundPending = false
                    render()
                }
            }, 12, TimeUnit.SECONDS)
        }
    }

    fun accept(expectedCallId: String) {
        actor.execute {
            val id = ringId
            if (!active() || !online || id != expectedCallId || !ringIncoming || id == pendingEnd?.id) {
                if (active()) render()
                return@execute
            }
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

    @JvmOverloads
    fun end(expectedCallId: String? = null) {
        actor.execute {
            if (closed || terminal) return@execute
            val id = serverCallId
            if (expectedCallId != null && expectedCallId != id) return@execute
            if (id == null) {
                outboundPending = false
                outboundSequence++
                render()
                return@execute
            }
            if (pendingEnd?.id == id) return@execute
            pendingEnd = PendingCallEnd(id, endCommand())
            stopMedia()
            journal.remember(id, System.currentTimeMillis())
            outboundPending = false
            approvedId = null
            sendEndIfDue(id, ringId != null)
            render()
        }
    }

    private fun sendEndIfDue(id: String, ringing: Boolean) {
        val command = pendingEnd?.takeIfDue(id, ringing, online, signalingSequence) ?: return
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
                    stopMedia()
                    render()
                }
            }, 15, TimeUnit.SECONDS)
        }
        render()
    }

    private fun fromServer(event: JSONObject) {
        if (!active()) return
        when (event.optString("type")) {
            "presence:sync" -> {
                val snapshot = event.optJSONObject("presence")
                if (snapshot != null && snapshot.has("activeCall")) update(snapshot.optJSONObject("activeCall"))
            }
            "call:state" -> if (event.has("call")) update(event.optJSONObject("call"))
            "call:ended" -> {
                val ended = event.optJSONObject("call")
                if (ended != null && ended.optString("id") == serverCallId) update(null)
            }
            "error" -> if (outboundPending) {
                outboundPending = false
                render()
            }
        }
    }

    private fun update(call: JSONObject?) {
        if (call == null || call.optString("status") == "ended") {
            if (call != null && call.optString("id") != serverCallId) return
            journal.restore(null, System.currentTimeMillis())
            journal.confirmed()
            serverCallId = null
            ringId = null
            approvedId = null
            pendingEnd = null
            pendingEndSend = null
            stopMedia()
            render()
            return
        }
        val id = call.optString("id")
        val phase = call.optString("status")
        if (!idPattern.matches(id)) return
        val isDad = pairing.role == RtcWire.Role.DAD
        val mine = if (isDad) "dad" else "home"
        val other = if (isDad) "home" else "dad"
        val outbound = mine == call.optString("callerRole") && other == call.optString("calleeRole")
        val inbound = mine == call.optString("calleeRole") && other == call.optString("callerRole")
        if (!inbound && !outbound) return
        if (serverCallId != null && id != serverCallId) {
            stopMedia()
            journal.confirmed()
            approvedId = null
            pendingEnd = null
            pendingEndSend = null
        }
        serverCallId = id
        ringId = null
        if (journal.restore(id, System.currentTimeMillis())) {
            pendingEnd = PendingCallEnd(id, when {
                phase != "ringing" -> SignalingSocket.Command.HANGUP
                inbound -> SignalingSocket.Command.REJECT
                else -> SignalingSocket.Command.CANCEL
            })
        }
        if (id == pendingEnd?.id) {
            // Only reconcile against the authoritative call in this authenticated socket.
            // Never restart capture for a locally ended call, even if the old send was queued.
            when (phase) {
                "ringing" -> sendEndIfDue(id, true)
                "active", "connecting", "reconnecting" -> sendEndIfDue(id, false)
            }
            render()
            return
        }
        if (call.optString("mode") != "voice") {
            stopMedia()
            approvedId = null
            render()
            return
        }

        if (outbound && outboundPending) {
            outboundPending = false
            approvedId = id
            approvedMuted = false
        }
        if (phase == "ringing") {
            ringId = id
            ringIncoming = inbound
        } else if (id == approvedId && (phase == "active" || phase == "connecting" || phase == "reconnecting") &&
            id != media.activeCallId()) {
            media.start(id, approvedMuted)
            sendRetries = 0
            recvRetries = 0
            sendStable = 0
            recvStable = 0
            tick(id, ++mediaSequence, SystemClock.elapsedRealtime())
        }
        render()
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
        screen, media.isMuted(), if (screen == Screen.INCOMING) ringId else null,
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
            emit(Screen.forMedia(send, receive, sendRetries, recvRetries))
        } else when {
            pendingEnd != null -> emit(Screen.ENDING)
            ringId != null -> emit(if (ringIncoming) Screen.INCOMING else Screen.OUTGOING)
            outboundPending -> emit(Screen.DIALING)
            else -> emit(if (online) Screen.IDLE else Screen.OFFLINE)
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
                id != null && id == approvedId && ending == null -> socket.closeWithFinalCommand(endCommand(), id)
                ending != null && ending.id == id && pending != null && !pending.getNow(false) ->
                    // A queued end() may not have reached the socket actor before close().
                    socket.closeWithFinalCommand(ending.command, id)
                pending != null -> socket.closeAfterQueuedMessages()
                else -> socket.close()
            }
            factory?.dispose()
            factory = null
            render()
        }
    }

    private companion object {
        const val RETRY_LIMIT = 3
        val idPattern = Regex("[A-Za-z0-9_-]{1,128}")
    }
}

package com.pocketfamily.nativecall

import java.net.URI
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException
import java.util.concurrent.CompletionStage
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONException
import org.json.JSONObject

/** Authenticated foreground signaling socket; call commands are never queued for replay. */
class SignalingSocket @JvmOverloads constructor(
    origin: URI,
    private val binding: AuthSession.Binding,
    private val actor: ScheduledExecutorService,
    private val listener: Listener,
    builder: OkHttpClient.Builder = SharedOkHttp.newBuilder(),
) : AutoCloseable {
    enum class State { CONNECTING, ONLINE, OFFLINE, REPLACED, REVOKED, AUTH_UNAVAILABLE, CLOSED }
    enum class Command(@JvmField val wire: String) {
        INITIATE_VOICE("call:initiate"), ACCEPT("call:accept"), REJECT("call:reject"),
        CANCEL("call:cancel"), CANCEL_ATTEMPT("call:cancel_attempt"), HANGUP("call:hangup"), SET_MUTED("call:media_state"),
    }

    interface Listener {
        fun state(state: State)
        /** Runs on the supplied serial worker. Hop to the UI thread in the app layer. */
        fun message(event: JSONObject)
    }

    private val endpoint: URI
    private val client: OkHttpClient
    // All callbacks and commands are marshalled to the caller-owned serial actor.
    private var closed = false
    private var ready = false
    private var refreshUsed = false
    private val closeRequested = AtomicBoolean()
    @Volatile private var active: WebSocket? = null
    private var reconnect: ScheduledFuture<*>? = null
    private var heartbeat: ScheduledFuture<*>? = null
    private var backoffMillis = 500L

    init {
        RtcWire(origin)
        client = builder.followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
            .connectTimeout(10, TimeUnit.SECONDS).pingInterval(20, TimeUnit.SECONDS).build()
        endpoint = origin.resolve("/ws?callModes=voice")
    }

    fun start() { postIfOpen(::connect) }

    /** Refresh obsolete signaling without disturbing existing media sessions. */
    fun reconnectAfterNetworkChange() {
        postIfOpen {
            if (closed) return@postIfOpen
            val obsolete = active ?: return@postIfOpen
            active = null
            ready = false
            stopHeartbeat()
            obsolete.cancel()
            retry()
        }
    }

    private fun post(work: Runnable): Boolean = try {
        actor.execute(work)
        true
    } catch (_: RejectedExecutionException) {
        // OkHttp can deliver a terminal callback after the actor shuts down.
        false
    }

    private fun postIfOpen(work: Runnable): Boolean =
        !closeRequested.get() && post { if (!closeRequested.get()) work.run() }

    @JvmOverloads
    fun send(command: Command, callId: String?, muted: Boolean, attemptId: String? = null): CompletionStage<Boolean> {
        val result = CompletableFuture<Boolean>()
        val requestedOn = active
        if (closeRequested.get() || !post {
            val socket = active
            if (closeRequested.get() || closed || !ready || socket == null || socket !== requestedOn) result.complete(false)
            else {
                try { result.complete(socket.send(encode(command, callId, muted, attemptId).toString())) }
                catch (_: Exception) { result.complete(false) }
            }
        }) result.complete(false)
        return result
    }

    private fun connect() {
        if (closeRequested.get() || closed || active != null) return
        reconnect?.cancel(false)
        reconnect = null
        val sent = try { binding.snapshot() } catch (_: RuntimeException) {
            terminal(State.AUTH_UNAVAILABLE)
            return
        }
        state(State.CONNECTING)
        val request = Request.Builder().url(endpoint.toASCIIString())
            .header("Authorization", "Bearer " + sent.bearer()).build()
        try {
            val socket = client.newWebSocket(request, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (!postIfOpen {
                        if (active !== webSocket || closed) {
                            webSocket.cancel()
                            return@postIfOpen
                        }
                        try {
                            heartbeat = actor.scheduleWithFixedDelay({ ping(webSocket) }, 15, 15, TimeUnit.SECONDS)
                        } catch (_: RejectedExecutionException) {
                            webSocket.cancel()
                        }
                    }) webSocket.cancel()
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    postIfOpen { receive(webSocket, text) }
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    if (!postIfOpen {
                        if (active !== webSocket || closed) return@postIfOpen
                        webSocket.close(1000, null)
                        ended(webSocket, sent, code, reason)
                    }) webSocket.cancel()
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    postIfOpen { ended(webSocket, sent, code, reason) }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    val code = response?.code ?: 0
                    if (response?.body != null) response.close()
                    postIfOpen { ended(webSocket, sent, code, null) }
                }
            })
            active = socket
            if (closeRequested.get()) socket.cancel()
        } catch (_: RuntimeException) {
            retry()
        }
    }

    private fun receive(ws: WebSocket, text: String) {
        if (closed || active !== ws) return
        if (text.length > 65536) {
            ws.close(1009, "frame too large")
            return
        }
        val event = try { JSONObject(text) } catch (_: JSONException) { return }
        val type = event.optString("type")
        if (type == "session:replaced") {
            terminal(State.REPLACED)
            return
        }
        if (type == "presence:sync") {
            if (event.optJSONObject("presence") == null) return
            if (!ready) {
                ready = true
                refreshUsed = false
                backoffMillis = 500
                state(State.ONLINE)
            }
        }
        // Registration may broadcast a call update before the initial presence snapshot.
        // Do not admit media or reconcile an end until this socket is authoritative.
        if (!ready) return
        when (type) {
            "presence:sync", "call:state", "call:ended", "call:attempt_cancelled", "error" ->
                try { listener.message(event) } catch (_: RuntimeException) { /* app callback */ }
        }
    }

    private fun ended(ws: WebSocket, sent: AuthSession.Snapshot, code: Int, reason: String?) {
        if (active !== ws || closed) return
        active = null
        ready = false
        stopHeartbeat()
        when {
            code == 4003 -> terminal(State.REVOKED)
            code == 4001 && reason == "session replaced" -> terminal(State.REPLACED)
            code == 401 || code == 4001 -> {
                if (refreshUsed) {
                    terminal(State.AUTH_UNAVAILABLE)
                    return
                }
                refreshUsed = true
                state(State.OFFLINE)
                refreshForReconnect(sent)
            }
            else -> retry()
        }
    }

    private fun refreshForReconnect(sent: AuthSession.Snapshot) {
        if (closed || closeRequested.get()) return
        binding.refreshAfter401(sent).whenComplete { _, failure ->
            postIfOpen {
                if (closed) return@postIfOpen
                if (failure == null) {
                    retry()
                    return@postIfOpen
                }
                var problem: Throwable = failure
                while (problem is CompletionException) problem = problem.cause ?: break
                when ((problem as? AuthSession.Unavailable)?.failure()) {
                    AuthSession.Failure.TEMPORARY -> retry { refreshForReconnect(sent) }
                    AuthSession.Failure.REVOKED -> terminal(State.REVOKED)
                    else -> terminal(State.AUTH_UNAVAILABLE)
                }
            }
        }
    }

    private fun retry(next: Runnable = Runnable(::connect)) {
        if (closeRequested.get() || closed || reconnect != null) return
        state(State.OFFLINE)
        val delay = backoffMillis
        backoffMillis = (backoffMillis * 2).coerceAtMost(15000)
        try {
            reconnect = actor.schedule(Runnable {
                reconnect = null
                next.run()
            }, delay, TimeUnit.MILLISECONDS)
        } catch (_: RejectedExecutionException) {
            terminal(State.CLOSED)
        }
    }

    private fun ping(ws: WebSocket) {
        if (closeRequested.get() || active !== ws || closed) return
        try { ws.send(JSONObject().put("type", "ping").put("ts", System.currentTimeMillis()).toString()) }
        catch (_: JSONException) { /* finite timestamp */ }
    }

    private fun stopHeartbeat() {
        heartbeat?.cancel(false)
        heartbeat = null
    }

    private fun terminal(ending: State) {
        if (closed) return
        closed = true
        ready = false
        reconnect?.cancel(false)
        reconnect = null
        stopHeartbeat()
        active?.cancel()
        active = null
        state(ending)
    }

    private fun state(value: State) {
        try { listener.state(value) } catch (_: RuntimeException) { /* app callback */ }
    }

    /** A normal close lets OkHttp flush the final command; cancel only when queueing fails. */
    @JvmOverloads
    fun closeWithFinalCommand(command: Command?, callId: String?, attemptId: String? = null) {
        if (!closeRequested.compareAndSet(false, true)) return
        if (!post {
            val socket = active
            if (!closed && ready && socket != null) {
                try {
                    if ((command == null || socket.send(encode(command, callId, false, attemptId).toString())) &&
                        socket.close(1000, null)) {
                        active = null // Terminal cleanup must not abort the queued frame.
                    }
                } catch (_: Exception) { /* closing takes precedence over an invalid command */ }
            }
            terminal(State.CLOSED)
        }) active?.cancel()
    }

    fun closeAfterQueuedMessages() = closeWithFinalCommand(null, null)

    override fun close() {
        if (!closeRequested.compareAndSet(false, true)) return
        active?.cancel()
        post { terminal(State.CLOSED) }
    }

    companion object {
        private val idPattern = Regex("[A-Za-z0-9_-]{1,128}")

        @JvmStatic @JvmOverloads @Throws(JSONException::class)
        fun encode(command: Command, callId: String?, muted: Boolean, attemptId: String? = null): JSONObject {
            val data = JSONObject().put("type", command.wire)
            if (attemptId != null) {
                require(OutboundCallAttempt.validId(attemptId)) { "Invalid call attempt ID" }
                data.put("attemptId", attemptId)
            }
            if (command == Command.INITIATE_VOICE) {
                require(callId == null) { "New call cannot reuse an ID" }
                return data.put("mode", "voice")
            }
            if (command == Command.CANCEL_ATTEMPT) {
                require(callId == null && attemptId != null) { "Cancellation must identify only the attempt" }
                return data
            }
            require(attemptId == null && callId != null && idPattern.matches(callId)) { "Invalid call ID" }
            data.put("callId", callId)
            if (command == Command.SET_MUTED) data.put("audioMuted", muted)
            return data
        }
    }
}

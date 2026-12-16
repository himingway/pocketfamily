package com.pocketfamily.nativecall

import java.net.URI
import java.util.Collections
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/** Same-origin authenticated WHIP/WHEP signaling. The HTTP client must not follow redirects. */
class RtcHttpTransport(
    private val wire: RtcWire,
    private val role: RtcWire.Role,
    private val http: Http,
    private val factory: PeerFactory,
    private val scheduler: ScheduledExecutorService,
) : CallMediaController.Transport {
    fun interface Http {
        fun send(method: String, url: URI, headers: Map<String, String>, body: String?): CompletionStage<Reply>
    }

    interface Peer {
        fun offer(): CompletionStage<String>
        fun applyAnswer(sdp: String?): CompletionStage<Void>
        fun setMuted(muted: Boolean)
        fun receivedAudioBytes(): CompletionStage<Long> = CompletableFuture.completedFuture(0L)
        fun health(): CallMediaController.Health = CallMediaController.Health.CONNECTED
        fun close()
    }

    fun interface PeerFactory {
        fun create(leg: CallMediaController.Leg, links: List<String>, muted: Boolean): Peer
    }

    class Reply @JvmOverloads constructor(
        @JvmField val status: Int,
        @JvmField val type: String?,
        @JvmField val location: String?,
        @JvmField val etag: String?,
        links: List<String>?,
        @JvmField val body: String?,
        @JvmField val cameraNotConfigured: Boolean = false,
    ) {
        @JvmField val links: List<String> =
            if (links == null) emptyList() else Collections.unmodifiableList(ArrayList(links))
    }

    class Failure @JvmOverloads constructor(
        @JvmField val status: Int,
        @JvmField val phase: String = "signaling",
        @JvmField val cameraNotConfigured: Boolean = false,
    ) : RuntimeException("RTC $phase failed ($status)")

    override fun open(callId: String, leg: CallMediaController.Leg, muted: Boolean): CallMediaController.Opening {
        val handle = Handle(leg, muted)
        val endpoint = wire.endpoint(role, leg)
        val openHeaders = RtcWire.openHeaders(leg, callId)
        val ready = send("OPTIONS", endpoint, openHeaders, null).thenCompose { reply ->
            if (reply.status !in 200..299) throw Failure(reply.status, "options", reply.cameraNotConfigured)
            handle.offer(reply.links)
        }.thenCompose { offer ->
            synchronized(handle) {
                handle.checkOpen()
                if (offer == null || offer.length > 1048576 ||
                    !(offer.startsWith("v=0\n") || offer.startsWith("v=0\r\n"))
                ) throw Failure(0)
                val headers = HashMap(openHeaders)
                headers["Content-Type"] = RtcWire.SDP
                headers["Accept"] = RtcWire.SDP
                send("POST", endpoint, headers, offer)
            }
        }.thenCompose(handle::created)
        return CallMediaController.Opening(handle, ready.whenComplete { _, error ->
            if (error != null) handle.close()
        })
    }

    private fun <T> bounded(stage: CompletionStage<T>?, phase: String): CompletionStage<T> {
        if (stage == null) return failed()
        val result = CompletableFuture<T>()
        val timeout = scheduler.schedule(
            Runnable { result.completeExceptionally(Failure(0, phase)) }, 15, TimeUnit.SECONDS,
        )
        stage.whenComplete { value, error ->
            timeout.cancel(false)
            if (error == null) result.complete(value)
            else result.completeExceptionally(Failure(0))
        }
        return result
    }

    private fun <T> failed(phase: String = "signaling"): CompletionStage<T> =
        CompletableFuture<T>().also { it.completeExceptionally(Failure(0, phase)) }

    private fun send(method: String, url: URI, headers: Map<String, String>, body: String?): CompletionStage<Reply> =
        try {
            http.send(method, url, headers, body).handle { reply, error ->
                if (error != null || reply == null) throw Failure(0)
                reply
            }
        } catch (_: RuntimeException) {
            failed()
        }

    inner class Handle internal constructor(
        private val leg: CallMediaController.Leg,
        private var muted: Boolean,
    ) : CallMediaController.Session {
        private var closed = false
        private var answerReady = false
        private var peer: Peer? = null
        private var session: URI? = null
        private var etag: String? = null
        private var tail: CompletionStage<Void> = CompletableFuture.completedFuture(null)

        @JvmSynthetic
        internal fun checkOpen() {
            if (closed) throw Failure(0)
        }

        @Synchronized
        override fun receivedAudioBytes(): CompletionStage<Long> =
            if (closed) CompletableFuture.completedFuture(0L)
            else peer?.receivedAudioBytes() ?: CompletableFuture.completedFuture(0L)

        @Synchronized
        override fun health(): CallMediaController.Health =
            if (closed) CallMediaController.Health.FAILED
            else peer?.health() ?: CallMediaController.Health.FAILED

        @Synchronized
        @JvmSynthetic
        internal fun offer(links: List<String>): CompletionStage<String> {
            checkOpen()
            return try {
                val createdPeer = factory.create(leg, links, muted)
                peer = createdPeer
                bounded(createdPeer.offer(), "local SDP/ICE gathering timeout")
            } catch (_: RuntimeException) {
                failed("local peer initialization")
            }
        }

        @Synchronized
        @JvmSynthetic
        internal fun created(reply: Reply): CompletionStage<Void> {
            if (reply.status != 201) throw Failure(reply.status, "post", reply.cameraNotConfigured)
            val url = wire.sessionLocation(reply.location)
            if (closed) {
                delete(url)
                throw Failure(0)
            }
            // Capture before validating SDP so failure still deletes upstream.
            session = url
            val result = wire.parseCreated(reply.status, reply.type, reply.location, reply.etag, reply.body)
            etag = result.ifMatch
            val applied = try {
                bounded(checkNotNull(peer).applyAnswer(result.answerSdp), "remote SDP/DTLS readiness timeout")
            } catch (_: RuntimeException) {
                return failed()
            }
            return applied.thenRun {
                synchronized(this) {
                    checkOpen()
                    answerReady = true
                }
            }
        }

        @Synchronized
        fun trickle(fragment: String?): CompletionStage<Void> {
            val url = session
            if (closed || !answerReady || url == null || fragment.isNullOrEmpty() || fragment.length > 65536) {
                return failed()
            }
            tail = tail.thenCompose {
                synchronized(this) {
                    checkOpen()
                    send("PATCH", url, mapOf(
                        "Content-Type" to RtcWire.ICE_FRAGMENT,
                        "If-Match" to checkNotNull(etag),
                    ), fragment)
                }
            }.thenAccept { reply ->
                synchronized(this) {
                    if (reply.status != 204) throw Failure(reply.status)
                    val newTag = reply.etag
                    if (newTag != null && newTag.trim { it <= ' ' }.isNotEmpty() &&
                        newTag.length <= 512 && '\r' !in newTag && '\n' !in newTag) {
                        etag = newTag
                    }
                }
            }
            return tail
        }

        @Synchronized
        override fun setMuted(muted: Boolean) {
            this.muted = muted
            if (!closed && leg == CallMediaController.Leg.WHIP_SEND) peer?.setMuted(muted)
        }

        override fun close() {
            val old: Peer?
            val url: URI?
            val pending: CompletionStage<Void>
            synchronized(this) {
                if (closed) return
                closed = true
                old = peer
                peer = null
                url = session
                session = null
                pending = tail
            }
            try {
                old?.close()
            } finally {
                if (url != null) pending.whenComplete { _, _ -> delete(url) }
            }
        }

        private fun delete(url: URI) {
            send("DELETE", url, emptyMap(), null)
        }
    }
}

package com.pocketfamily.nativecall

import android.content.Context
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.PeerConnectionFactory
import org.webrtc.VideoSink

/** Independent, video-only WHEP connection. No call, Pocket source or microphone ownership. */
private class VideoOnlyReceiver(
    context: Context,
    pairing: DevicePairing,
    authenticated: RtcHttpTransport.Http,
    sink: VideoSink,
    kind: CallMediaController.Leg,
    callId: String,
) : AutoCloseable {
    private val closing = AtomicBoolean()
    private val worker = Executors.newSingleThreadScheduledExecutor()
    private val codecs = CompletableFuture<List<String>>()
    private val firstFrame = CompletableFuture<Void>()
    private val ready = CompletableFuture<Void>()
    private val frameGuard = Any()
    private var factory: PeerConnectionFactory? = null
    private var leg: CallMediaController.Session? = null

    init {
        val app = context.applicationContext
        worker.execute {
            if (closing.get()) return@execute
            try {
                PeerConnectionFactory.initialize(
                    PeerConnectionFactory.InitializationOptions.builder(app).createInitializationOptions(),
                )
                // Byte-buffer decoding is separate from both voice and the view's EGL lifetime.
                val decoders = DefaultVideoDecoderFactory(null)
                codecs.complete(decoders.supportedCodecs.map { it.name }.distinct())
                val ownFactory = PeerConnectionFactory.builder().setVideoDecoderFactory(decoders)
                    .createPeerConnectionFactory()
                factory = ownFactory
                val nativeFactory = NativeAudioPeerFactory(ownFactory)
                val adapter = RtcHttpTransport.PeerFactory { kind, links, muted ->
                    nativeFactory.create(kind, links, muted, VideoSink { frame ->
                        synchronized(frameGuard) {
                            if (closing.get()) return@VideoSink
                            sink.onFrame(frame)
                        }
                        firstFrame.complete(null)
                    })
                }
                val transport = RtcHttpTransport(RtcWire(pairing.origin), pairing.role, authenticated, adapter, worker)
                val start = transport.open(callId, kind, false)
                leg = start.session
                val expiry = worker.schedule({
                    if (ready.completeExceptionally(IllegalStateException("No decoded video frame"))) close()
                }, 36, TimeUnit.SECONDS)
                start.ready.thenCompose { firstFrame }.whenComplete { _, error ->
                    if (!closing.get()) {
                        if (error == null) ready.complete(null)
                        else {
                            ready.completeExceptionally(error)
                            close()
                        }
                    }
                }
                ready.whenComplete { _, _ -> expiry.cancel(false) }
            } catch (unavailable: RuntimeException) {
                unavailable(unavailable)
            } catch (unavailable: LinkageError) {
                unavailable(unavailable)
            }
        }
    }

    private fun unavailable(error: Throwable) {
        codecs.completeExceptionally(error)
        ready.completeExceptionally(error)
        close()
    }

    fun supportedCodecs(): CompletionStage<List<String>> = codecs
    /** DTLS and at least one decoded frame handed to the view. */
    fun ready(): CompletionStage<Void> = ready

    override fun close() {
        if (!closing.compareAndSet(false, true)) return
        synchronized(frameGuard) { /* Wait for any callback before the view releases its surface. */ }
        ready.cancel(false)
        firstFrame.cancel(false)
        codecs.cancel(false)
        worker.execute {
            try {
                leg?.close()
            } finally {
                try { factory?.dispose() }
                finally { worker.shutdown() }
            }
        }
    }
}

/** Independent read-only Pocket 4 view; unaffected by either phone camera. */
class PocketVideoStream(
    context: Context,
    pairing: DevicePairing,
    authenticated: RtcHttpTransport.Http,
    sink: VideoSink,
) : AutoCloseable {
    private val receiver = VideoOnlyReceiver(
        context, pairing, authenticated, sink, CallMediaController.Leg.WHEP_POCKET, "pocket-preview",
    )

    constructor(context: Context, pairing: DevicePairing, binding: AuthSession.Binding, sink: VideoSink) :
        this(context, pairing, OkHttpRtcClient(pairing.origin, binding), sink)

    fun supportedCodecs(): CompletionStage<List<String>> = receiver.supportedCodecs()
    fun ready(): CompletionStage<Void> = receiver.ready()
    override fun close() = receiver.close()
}

/** Only the paired opposite role's video, authorized by the exact foreground call ID. */
class PeerPhoneCameraStream(
    context: Context,
    pairing: DevicePairing,
    authenticated: RtcHttpTransport.Http,
    callId: String,
    sink: VideoSink,
) : AutoCloseable {
    private val receiver = VideoOnlyReceiver(
        context, pairing, authenticated, sink, CallMediaController.Leg.WHEP_CAMERA, callId,
    )

    constructor(context: Context, pairing: DevicePairing, binding: AuthSession.Binding, callId: String, sink: VideoSink) :
        this(context, pairing, OkHttpRtcClient(pairing.origin, binding), callId, sink)

    fun ready(): CompletionStage<Void> = receiver.ready()
    override fun close() = receiver.close()
}

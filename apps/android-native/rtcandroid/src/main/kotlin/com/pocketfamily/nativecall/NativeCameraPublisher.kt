package com.pocketfamily.nativecall

import android.Manifest
import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.SystemClock
import android.util.Log
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraVideoCapturer
import org.webrtc.CapturerObserver
import org.webrtc.EglBase
import org.webrtc.PeerConnectionFactory
import org.webrtc.SoftwareVideoEncoderFactory
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoFrame
import org.webrtc.VideoSource
import org.webrtc.VideoTrack

/** Owns the camera sidecar, never the microphone, voice peer or Pocket renderer. */
class NativeCameraPublisher(context: Context, pairing: DevicePairing, binding: AuthSession.Binding, callId: String) : AutoCloseable {
    private val worker = Executors.newSingleThreadScheduledExecutor()
    private val ready = CompletableFuture<Void>()
    private val stopped = CompletableFuture<Void>()
    private val firstFrame = CompletableFuture<Void>()
    private val closing = AtomicBoolean()
    private val stopCause = AtomicReference<Throwable>()

    class StreamInterrupted internal constructor() : IllegalStateException("Camera RTP is not advancing")
    private val frameGuard = Any()
    private var leg: CallMediaController.Session? = null
    private var factory: PeerConnectionFactory? = null
    private var egl: EglBase? = null
    private var texture: SurfaceTextureHelper? = null
    private var capturer: CameraVideoCapturer? = null
    private var source: VideoSource? = null
    private var track: VideoTrack? = null
    private var captureStarted = false
    @Volatile private var forwarding = false
    private val captured = AtomicInteger()
    private val sender = AtomicReference<NativeAudioPeer>()

    init {
        val app = context.applicationContext
        val wire = RtcWire(pairing.origin)
        val camera = CallMediaController.Leg.WHIP_CAMERA
        val headers = RtcWire.openHeaders(camera, callId)
        val http = OkHttpRtcClient(pairing.origin, binding)
        // Authorize and verify path configuration before opening Camera2.
        http.send("OPTIONS", wire.endpoint(pairing.role, camera), headers, null).whenComplete { reply, error ->
            work {
                if (closing.get()) return@work
                if (error != null || reply == null) {
                    fail(IllegalStateException("Camera service unavailable"))
                    return@work
                }
                if (reply.status !in 200..299) {
                    fail(RtcHttpTransport.Failure(reply.status, "camera preflight", reply.cameraNotConfigured))
                    return@work
                }
                try {
                    startHardware(app)
                    if (closing.get()) return@work
                    val peers = NativeAudioPeerFactory(checkNotNull(factory))
                    val transport = RtcHttpTransport(wire, pairing.role, http, { kind, links, _ ->
                        synchronized(frameGuard) {
                            val video = track
                            if (closing.get() || kind != camera || video == null)
                                throw IllegalStateException("Camera session retired")
                            peers.publishCamera(links, video).also(sender::set)
                        }
                    }, worker)
                    val opened = transport.open(callId, camera, false)
                    leg = opened.session
                    val deadline = worker.schedule(Runnable { fail(IllegalStateException("Camera connection timed out")) },
                        40, TimeUnit.SECONDS)
                    ready.whenComplete { _, _ -> deadline.cancel(false) }
                    opened.ready.thenCompose {
                        synchronized(frameGuard) {
                            // Warm the camera during signaling, but start encoding only after DTLS.
                            if (!closing.get()) forwarding = true
                        }
                        firstFrame
                    }.whenComplete completion@{ _, failure ->
                        if (closing.get()) return@completion
                        if (failure != null) fail(failure)
                        else work {
                            if (!closing.get()) {
                                watchProgress(opened.session, VideoRtpWatch(SystemClock.elapsedRealtime(), 12_000),
                                    AtomicReference())
                                if ((app.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0)
                                    scheduleDiagnostics()
                            }
                        }
                    }
                } catch (_: RuntimeException) {
                    fail(IllegalStateException("Could not start the camera"))
                }
            }
        }
    }

    private fun watchProgress(session: CallMediaController.Session, watch: VideoRtpWatch,
                              sample: AtomicReference<VideoRtpWatch.Sample>) {
        if (closing.get()) return
        if (session.health() == CallMediaController.Health.FAILED) {
            fail(StreamInterrupted())
            return
        }
        when (watch.update(SystemClock.elapsedRealtime(), sample.getAndSet(null))) {
            VideoRtpWatch.State.FLOWING -> ready.complete(null)
            VideoRtpWatch.State.STALLED -> {
                fail(StreamInterrupted())
                return
            }
            VideoRtpWatch.State.WAITING -> Unit
        }
        sender.get()?.videoProgress(sample::set)
        schedule(1, TimeUnit.SECONDS) { watchProgress(session, watch, sample) }
    }

    private fun scheduleDiagnostics() {
        for (delay in longArrayOf(2, 8)) {
            schedule(delay, TimeUnit.SECONDS) diagnostic@{
                val peer = sender.get()
                if (closing.get() || peer == null) return@diagnostic
                peer.inspectVideoSend { stats -> Log.i("PocketFamilyCamera", "captured=${captured.get()} $stats") }
            }
        }
    }

    private fun startHardware(app: Context) {
        if (closing.get()) return
        if (app.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED ||
            !Camera2Enumerator.isSupported(app)) {
            throw IllegalStateException("Native Camera2 permission or device unavailable")
        }
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(app).createInitializationOptions())
        val base = EglBase.create().also { egl = it }
        val peerFactory = PeerConnectionFactory.builder()
            // Keep this voice-priority sidecar independent of vendor surface encoders.
            .setVideoEncoderFactory(SoftwareVideoEncoderFactory())
            .createPeerConnectionFactory().also { factory = it }
        val videoSource = peerFactory.createVideoSource(false).also { source = it }
        videoSource.adaptOutputFormat(WIDTH, HEIGHT, FPS)
        synchronized(frameGuard) {
            if (closing.get()) return
            track = peerFactory.createVideoTrack("pocketfamily-camera", videoSource)
        }
        val events = object : CameraVideoCapturer.CameraEventsHandler {
            override fun onCameraError(description: String?) = stopForHardware()
            override fun onCameraDisconnected() = stopForHardware()
            override fun onCameraFreezed(description: String?) = stopForHardware()
            override fun onCameraOpening(name: String?) = Unit
            override fun onFirstFrameAvailable() = Unit
            override fun onCameraClosed() = Unit
        }
        val enumerator = Camera2Enumerator(app)
        val devices = enumerator.deviceNames
        findCamera@ for (frontFirst in booleanArrayOf(true, false)) {
            for (name in devices) {
                if (enumerator.isFrontFacing(name) != frontFirst) continue
                capturer = enumerator.createCapturer(name, events)
                if (capturer != null) break@findCamera
            }
        }
        val camera = capturer ?: throw IllegalStateException("No camera available")
        val helper = checkNotNull(SurfaceTextureHelper.create("PocketFamilyCameraFrames", base.eglBaseContext))
            .also { texture = it }
        val observer = videoSource.capturerObserver
        camera.initialize(helper, app, object : CapturerObserver {
            override fun onCapturerStarted(ok: Boolean) {
                synchronized(frameGuard) { if (!closing.get()) observer.onCapturerStarted(ok) }
                if (!ok) stopForHardware()
            }

            override fun onCapturerStopped() {
                synchronized(frameGuard) { if (!closing.get()) observer.onCapturerStopped() }
            }

            override fun onFrameCaptured(frame: VideoFrame) {
                if (closing.get() || !forwarding) return
                // Hand off owned CPU pixels, not the camera's recyclable GL texture.
                val pixels = frame.buffer.toI420() ?: return
                val planar = VideoFrame(pixels, frame.rotation, frame.timestampNs)
                try {
                    synchronized(frameGuard) {
                        if (closing.get() || !forwarding) return
                        observer.onFrameCaptured(planar)
                        if (sender.get() != null) captured.incrementAndGet()
                    }
                    firstFrame.complete(null)
                } finally {
                    planar.release()
                }
            }
        })
        synchronized(frameGuard) {
            if (closing.get()) return
            if (app.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED)
                throw IllegalStateException("Camera permission revoked")
            captureStarted = true
            camera.startCapture(WIDTH, HEIGHT, FPS)
        }
    }

    private fun stopForHardware() = fail(IllegalStateException("Camera capture stopped"))

    private fun fail(error: Throwable) {
        stopCause.compareAndSet(null, error)
        ready.completeExceptionally(error)
        close()
    }

    fun failure(): Throwable? = stopCause.get()
    fun ready(): CompletionStage<Void> = ready
    /** Finishes only after Camera2 and the WHIP sidecar have been released. */
    fun stopped(): CompletionStage<Void> = stopped

    private fun work(action: Runnable) {
        try {
            worker.execute(action)
        } catch (_: RejectedExecutionException) { /* no stale reopen */ }
    }

    private fun schedule(delay: Long, unit: TimeUnit, action: Runnable) {
        if (closing.get()) return
        try {
            worker.schedule(action, delay, unit)
        } catch (_: RejectedExecutionException) { /* no stale reschedule */ }
    }

    override fun close() {
        if (!closing.compareAndSet(false, true)) return
        synchronized(frameGuard) {
            forwarding = false
            // Drop late frames before queueing potentially slow hardware disposal.
            release { track?.setEnabled(false) }
        }
        ready.cancel(false)
        firstFrame.cancel(false)
        sender.set(null)
        work {
            try {
                try { leg?.close() }
                finally { if (captureStarted) capturer?.stopCapture() }
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            } finally {
                release { capturer?.dispose() }
                release { track?.dispose() }
                release { source?.dispose() }
                release { texture?.dispose() }
                release { factory?.dispose() }
                release { egl?.release() }
                worker.shutdown()
                stopped.complete(null)
            }
        }
    }

    private inline fun release(cleanup: () -> Unit) {
        try { cleanup() } catch (_: RuntimeException) { /* retire the remaining resources */ }
    }

    private companion object {
        const val WIDTH = 480
        const val HEIGHT = 360
        const val FPS = 15
    }
}

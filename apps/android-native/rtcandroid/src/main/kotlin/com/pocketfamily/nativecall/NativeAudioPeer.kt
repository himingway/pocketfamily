package com.pocketfamily.nativecall

import android.content.Context
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.function.Consumer
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.VideoSink
import org.webrtc.VideoTrack

/** One native WHIP or WHEP peer. Each media leg owns a distinct connection. */
class NativeAudioPeer private constructor(
    factory: PeerConnectionFactory,
    ice: List<PeerConnection.IceServer>,
    publish: Boolean,
    initiallyMuted: Boolean,
    private val videoSink: VideoSink?,
    private val localVideo: VideoTrack?,
) : RtcHttpTransport.Peer, AutoCloseable {
    private val peer: PeerConnection
    private val source: AudioSource?
    private val track: AudioTrack?
    private val remoteVideo: VideoTrack?
    @Volatile private var health = CallMediaController.Health.CONNECTED
    private val offer = CompletableFuture<String>()
    private val answer = CompletableFuture<Void>()
    private var offerStarted = false
    private var localApplied = false
    private var answerStarted = false
    private var remoteApplied = false
    private var closed = false

    @JvmOverloads constructor(
        factory: PeerConnectionFactory,
        ice: List<PeerConnection.IceServer>,
        publish: Boolean,
        initiallyMuted: Boolean,
        sink: VideoSink? = null,
    ) : this(factory, ice, publish, initiallyMuted, sink, null)

    init {
        require(!publish || videoSink == null) { "A sender cannot have a video sink" }
        val config = PeerConnection.RTCConfiguration(ice).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
        }
        peer = checkNotNull(factory.createPeerConnection(config, object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState?) = Unit
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) = Unit
            override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
            override fun onConnectionChange(state: PeerConnection.PeerConnectionState?) {
                health = when (state) {
                    PeerConnection.PeerConnectionState.CONNECTED -> CallMediaController.Health.CONNECTED
                    PeerConnection.PeerConnectionState.FAILED, PeerConnection.PeerConnectionState.CLOSED ->
                        CallMediaController.Health.FAILED
                    else -> CallMediaController.Health.DISCONNECTED
                }
                CompletableFuture.runAsync { settleConnection() }
            }

            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {
                if (state == PeerConnection.IceGatheringState.COMPLETE) CompletableFuture.runAsync { finishOffer() }
            }

            override fun onIceCandidate(candidate: IceCandidate?) = Unit
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) = Unit
            override fun onAddStream(stream: MediaStream?) = Unit
            override fun onRemoveStream(stream: MediaStream?) = Unit
            override fun onDataChannel(channel: DataChannel?) = Unit
            override fun onRenegotiationNeeded() = Unit
        })) { "Could not create native audio peer" }
        var localSource: AudioSource? = null
        var localTrack: AudioTrack? = null
        var incoming: VideoTrack? = null
        try {
            val recvOnly = RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY)
            val sendOnly = RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY)
            when {
                videoSink != null -> {
                    val transceiver = peer.addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO, recvOnly)
                    incoming = transceiver?.receiver?.track() as? VideoTrack
                        ?: throw IllegalStateException("Could not add video receiver")
                    incoming.addSink(videoSink)
                }
                localVideo != null -> {
                    checkNotNull(peer.addTransceiver(localVideo, sendOnly)) { "Could not add video sender" }
                }
                publish -> {
                    localSource = factory.createAudioSource(MediaConstraints())
                    val microphone = factory.createAudioTrack("pocketfamily-mic", localSource)
                    localTrack = microphone
                    applyMute(microphone, initiallyMuted)
                    checkNotNull(peer.addTransceiver(microphone, sendOnly)) { "Could not add audio sender" }
                }
                else -> {
                    checkNotNull(peer.addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO, recvOnly)) {
                        "Could not add audio receiver"
                    }
                }
            }
        } catch (failure: RuntimeException) {
            peer.dispose()
            localTrack?.dispose()
            localSource?.dispose()
            throw failure
        }
        source = localSource
        track = localTrack
        remoteVideo = incoming
    }

    /** Includes all gathered candidates; no PATCH or SDP munging needed. */
    @Synchronized override fun offer(): CompletionStage<String> {
        if (closed || offerStarted) return offer
        offerStarted = true
        peer.createOffer(object : SdpCallback(offer) {
            override fun onCreateSuccess(description: SessionDescription) {
                synchronized(this@NativeAudioPeer) {
                    if (closed) return
                    peer.setLocalDescription(object : SdpCallback(offer) {
                        override fun onSetSuccess() {
                            synchronized(this@NativeAudioPeer) {
                                if (closed) return
                                localApplied = true
                                if (peer.iceGatheringState() == PeerConnection.IceGatheringState.COMPLETE)
                                    CompletableFuture.runAsync { finishOffer() }
                            }
                        }
                    }, description)
                }
            }
        }, MediaConstraints())
        return offer
    }

    private fun finishOffer() {
        val local = synchronized(this) {
            if (closed || !localApplied || offer.isDone) return
            peer.localDescription
        }
        if (local != null) offer.complete(local.description)
    }

    private fun settleConnection() {
        val current = synchronized(this) {
            if (closed || !remoteApplied || answer.isDone) return
            // Dispatched callbacks may arrive out of order; inspect current native state.
            peer.connectionState()
        }
        when (current) {
            PeerConnection.PeerConnectionState.CONNECTED -> answer.complete(null)
            PeerConnection.PeerConnectionState.FAILED ->
                answer.completeExceptionally(IllegalStateException("Native ICE/DTLS failed"))
            else -> Unit
        }
    }

    private fun markRemoteApplied() {
        synchronized(this) {
            if (closed) return
            remoteApplied = true
        }
        settleConnection()
    }

    @Synchronized override fun applyAnswer(sdp: String?): CompletionStage<Void> {
        if (closed) return answer
        if (!offer.isDone || offer.isCompletedExceptionally || answerStarted || sdp.isNullOrEmpty()) {
            return CompletableFuture<Void>().apply {
                completeExceptionally(IllegalStateException("No valid pending offer"))
            }
        }
        answerStarted = true
        peer.setRemoteDescription(object : SdpCallback(answer) {
            override fun onSetSuccess() { CompletableFuture.runAsync { markRemoteApplied() } }
        }, SessionDescription(SessionDescription.Type.ANSWER, sdp))
        return answer
    }

    override fun health(): CallMediaController.Health = health

    @Synchronized override fun setMuted(muted: Boolean) {
        if (!closed && track != null) applyMute(track, muted)
    }

    /** Only the numeric outbound primary video RTP counters; never SDP, endpoints or credentials. */
    @Synchronized fun videoProgress(consume: Consumer<VideoRtpWatch.Sample>) {
        if (closed) return
        peer.getStats { report ->
            for (row in report.statsMap.values) {
                val values = row.members
                if (row.type != "outbound-rtp" || (values["kind"] ?: values["mediaType"]) != "video") continue
                val frames = (values["framesEncoded"] as? Number)?.toLong() ?: continue
                val packets = (values["packetsSent"] as? Number)?.toLong() ?: continue
                // Skip rows without primary-video counters (e.g., RTX).
                if (frames > 0 && packets > 0) {
                    consume.accept(VideoRtpWatch.Sample(row.id, frames, packets))
                    break
                }
            }
        }
    }

    // Log only codec metadata and numeric RTP counters, never SDP or credentials.
    @Synchronized fun inspectVideoSend(consume: Consumer<String>) {
        if (closed) return
        peer.getStats { report ->
            for (row in report.statsMap.values) {
                val values = row.members
                if (row.type != "outbound-rtp" || values["kind"] != "video") continue
                val codec = (values["codecId"] as? String)?.let(report.statsMap::get)
                val mime = if (codec == null) "unknown" else codec.members["mimeType"]
                consume.accept("encoder=$mime framesEncoded=${values["framesEncoded"]}" +
                    " packetsSent=${values["packetsSent"]} bytesSent=${values["bytesSent"]}")
                return@getStats
            }
            consume.accept("no outbound video RTP stats")
        }
    }

    override fun receivedAudioBytes(): CompletionStage<Long> = inboundAudioBytes()

    @Synchronized fun inboundAudioBytes(): CompletionStage<Long> {
        val stats = CompletableFuture<Long>()
        if (closed) {
            stats.completeExceptionally(IllegalStateException("Peer is closed"))
            return stats
        }
        peer.getStats { report ->
            var total = 0L
            for (row in report.statsMap.values) {
                val values = row.members
                if (row.type != "inbound-rtp" || values["kind"] != "audio") continue
                total += (values["bytesReceived"] as? Number)?.toLong() ?: 0L
            }
            stats.complete(total)
        }
        return stats
    }

    override fun close() {
        synchronized(this) {
            if (closed) return
            closed = true
        }
        offer.cancel(false)
        answer.cancel(false)
        try {
            remoteVideo?.removeSink(videoSink)
            track?.setEnabled(false)
            localVideo?.setEnabled(false)
        } finally {
            try { peer.dispose() }
            finally {
                try { track?.dispose() }
                finally { source?.dispose() }
            }
        }
    }

    private open class SdpCallback(private val future: CompletableFuture<*>) : SdpObserver {
        override fun onCreateSuccess(description: SessionDescription) = Unit
        override fun onSetSuccess() = Unit
        override fun onCreateFailure(error: String?) = fail()
        override fun onSetFailure(error: String?) = fail()

        private fun fail() {
            CompletableFuture.runAsync { future.completeExceptionally(IllegalStateException("SDP failed")) }
        }
    }

    companion object {
        const val WEBRTC_ARTIFACT = "io.github.webrtc-sdk:android:150.7871.10"

        /** The service owns the factory and closes all peers before disposing it. */
        @JvmStatic fun createFactory(context: Context): PeerConnectionFactory {
            PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions
                .builder(context.applicationContext).createInitializationOptions())
            return PeerConnectionFactory.builder().createPeerConnectionFactory()
        }

        /** The caller owns and closes the video track and source after the peer. */
        @JvmStatic fun videoSender(factory: PeerConnectionFactory, ice: List<PeerConnection.IceServer>,
                                   track: VideoTrack): NativeAudioPeer =
            NativeAudioPeer(factory, ice, true, false, null, track)

        private fun applyMute(track: AudioTrack, muted: Boolean) {
            val enabled = !muted
            // A no-op can return false; verify the actual track state.
            if (track.enabled() != enabled) track.setEnabled(enabled)
            check(track.enabled() == enabled) { "Could not change microphone state" }
        }
    }
}

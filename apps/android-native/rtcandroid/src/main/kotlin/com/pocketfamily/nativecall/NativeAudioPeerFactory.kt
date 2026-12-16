package com.pocketfamily.nativecall

import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.VideoSink
import org.webrtc.VideoTrack

/** Connects authenticated signaling to native libwebrtc peers. */
class NativeAudioPeerFactory(private val factory: PeerConnectionFactory) : RtcHttpTransport.PeerFactory {
    override fun create(leg: CallMediaController.Leg, links: List<String>, muted: Boolean): RtcHttpTransport.Peer =
        create(leg, links, muted, null)

    fun create(leg: CallMediaController.Leg, links: List<String>, muted: Boolean, sink: VideoSink?): NativeAudioPeer {
        require(leg != CallMediaController.Leg.WHIP_CAMERA) { "Camera publishing requires an explicit video track" }
        val videoReceive = leg == CallMediaController.Leg.WHEP_POCKET || leg == CallMediaController.Leg.WHEP_CAMERA
        require(videoReceive == (sink != null)) { "Video playback requires an independent video sink" }
        return NativeAudioPeer(factory, iceServers(links), leg == CallMediaController.Leg.WHIP_SEND, muted, sink)
    }

    fun publishCamera(links: List<String>, ownTrack: VideoTrack): NativeAudioPeer =
        NativeAudioPeer.videoSender(factory, iceServers(links), ownTrack)

    private fun iceServers(links: List<String>): List<PeerConnection.IceServer> =
        IceServerHints.parse(links).map { hint ->
            val server = PeerConnection.IceServer.builder(hint.uri)
            hint.username?.let(server::setUsername)
            hint.credential?.let(server::setPassword)
            server.createIceServer()
        }
}

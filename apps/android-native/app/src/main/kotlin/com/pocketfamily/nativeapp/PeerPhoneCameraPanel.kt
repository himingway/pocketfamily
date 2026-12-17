package com.pocketfamily.nativeapp

import android.content.Context
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import com.pocketfamily.nativecall.PeerPhoneCameraStream
import com.pocketfamily.nativecall.PocketPreviewRecovery
import com.pocketfamily.nativecall.RtcHttpTransport
import java.util.concurrent.CompletionException
import java.util.concurrent.atomic.AtomicLong
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer

/** UI-only, opt-in reading of the other phone. The local camera remains under its own consent gate. */
internal class PeerPhoneCameraPanel(
    context: Context,
    private val observer: VoiceCallService.Observer,
    private val onWatchChanged: () -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private val recovery = PocketPreviewRecovery()
    private val surface = SurfaceViewRenderer(context).apply {
        tag = "native_peer_camera_video"
        visibility = View.GONE
    }
    private val stage = FrameLayout(context).apply {
        visibility = View.GONE
        // AT_MOST measurements allow aspect-fit for a portrait phone camera too.
        addView(surface, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER))
    }
    private val label = TextView(context).apply {
        tag = "native_peer_camera_status"
        visibility = View.GONE
    }
    private val button = Button(context).apply {
        text = "只看对方"
        setOnClickListener { if (requested) stop() else start() }
    }
    val view = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        visibility = View.GONE
        addView(button)
        addView(label)
        addView(stage, LinearLayout.LayoutParams(-1, (220 * resources.displayMetrics.density).toInt()))
    }
    private var owner: VoiceCallService.LocalBinder? = null
    private var callId: String? = null
    private var stream: PeerPhoneCameraStream? = null
    private var requested = false
    private var initialized = false
    private var generation = 0L
    val isWatching: Boolean get() = requested
    private var timer: Runnable? = null

    fun bind(nextOwner: VoiceCallService.LocalBinder?, id: String?) {
        if (owner !== nextOwner || callId != id) stop()
        owner = nextOwner
        callId = id
        view.visibility = if (nextOwner != null && id != null) View.VISIBLE else View.GONE
    }

    fun start() {
        if (requested || owner == null || callId == null) return
        requested = true
        recovery.reset()
        button.text = "关闭对方画面"
        onWatchChanged()
        begin()
    }

    fun stop() {
        val wasRequested = requested
        requested = false
        endAttempt()
        button.text = "只看对方"
        label.text = ""
        label.visibility = View.GONE
        if (wasRequested) onWatchChanged()
    }

    private fun begin() {
        val source = owner ?: return
        val id = callId ?: return
        if (!requested) return
        val attempt = ++generation
        val lastFrame = AtomicLong()
        try {
            surface.init(null, object : RendererCommon.RendererEvents {
                override fun onFirstFrameRendered() {
                    main.post { if (current(attempt)) show("正在播放对方手机画面") }
                }
                override fun onFrameResolutionChanged(width: Int, height: Int, rotation: Int) = Unit
            })
            initialized = true
            surface.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
            stage.visibility = View.VISIBLE
            surface.visibility = View.VISIBLE
            // The display can be below the fold, especially with the Pocket preview open.
            surface.post {
                if (current(attempt)) surface.requestRectangleOnScreen(Rect(0, 0, surface.width, surface.height), true)
            }
            show("正在连接对方画面，请对方开启视频…")
            val opened = source.openPeerCamera(observer, id) {
                lastFrame.set(SystemClock.elapsedRealtime())
                surface.onFrame(it)
            }
            if (opened == null) {
                fail(attempt, "本次通话已不可用，未连接对方画面。")
                return
            }
            stream = opened
            opened.ready().whenComplete { _, error ->
                main.post {
                    if (!current(attempt)) return@post
                    if (error == null) watch(attempt, lastFrame, lastFrame.get())
                    else {
                        val cause = if (error is CompletionException) error.cause else error
                        val result = cause as? RtcHttpTransport.Failure
                        when {
                            result?.cameraNotConfigured == true ->
                                fail(attempt, "服务器尚未开启对方摄像头，语音仍可使用。")
                            result?.status in setOf(401, 403, 409) ->
                                fail(attempt, "当前通话无法访问对方画面，语音仍可使用。")
                            result?.status == 404 && result.phase == "options" ->
                                fail(attempt, "服务器没有提供可用的对方摄像头接口，请检查版本或视频配置。")
                            else -> retry(attempt, result?.status)
                        }
                    }
                }
            }
        } catch (_: RuntimeException) {
            fail(attempt, "无法显示对方画面，语音仍可使用。")
        } catch (_: LinkageError) {
            fail(attempt, "这台设备无法初始化视频播放，语音仍可使用。")
        }
    }

    private fun watch(attempt: Long, lastFrame: AtomicLong, first: Long) {
        val check = Runnable {
            if (!current(attempt)) return@Runnable
            val last = lastFrame.get()
            if (SystemClock.elapsedRealtime() - last >= 6500) retry(attempt)
            else {
                recovery.playback(first, last)
                watch(attempt, lastFrame, first)
            }
        }
        timer = check
        main.postDelayed(check, 2000)
    }

    private fun retry(attempt: Long, status: Int? = null) {
        if (!current(attempt)) return
        val delay = recovery.nextDelay(status, SystemClock.elapsedRealtime())
        if (delay == null) {
            fail(attempt, "暂时看不到对方画面。请对方开启视频，再试一次。")
            return
        }
        endAttempt()
        show(if (status == 404) "等对方开启视频…" else "对方画面中断，正在重试…")
        val token = generation
        timer = Runnable { if (current(token)) begin() }.also { main.postDelayed(it, delay) }
    }

    private fun fail(attempt: Long, message: String) {
        if (!current(attempt)) return
        stop()
        show(message)
    }

    private fun endAttempt() {
        ++generation
        timer?.let(main::removeCallbacks)
        timer = null
        stream?.let { previous -> owner?.closePeerCamera(previous) ?: previous.close() }
        stream = null
        if (initialized) {
            surface.release()
            initialized = false
        }
        surface.visibility = View.GONE
        stage.visibility = View.GONE
    }

    private fun show(message: String) {
        label.text = message
        label.visibility = View.VISIBLE
    }

    private fun current(generation: Long) = requested && generation == this.generation
}

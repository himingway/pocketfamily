package com.pocketfamily.nativeapp

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.View
import android.widget.Button
import android.widget.TextView
import com.pocketfamily.nativecall.PocketPreviewRecovery
import com.pocketfamily.nativecall.PocketVideoStream
import com.pocketfamily.nativecall.RtcHttpTransport
import java.util.concurrent.CompletionException
import java.util.concurrent.atomic.AtomicLong
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer

/** Explicit foreground-only preview. Its retries never touch the voice session. */
internal class PocketPreviewPanel(
    private val surface: SurfaceViewRenderer,
    private val label: TextView,
    private val button: Button,
    private val onWatchChanged: (Boolean) -> Unit,
    private val onVideoOrientationChanged: (Boolean) -> Unit = {},
) {
    private val main = Handler(Looper.getMainLooper())
    private var binder: VoiceCallService.LocalBinder? = null
    private var stream: PocketVideoStream? = null
    private var requested = false
    private var surfaceInitialized = false
    private val recovery = PocketPreviewRecovery()
    private var generation = 0L
    private var timer: Runnable? = null

    val isWatching: Boolean get() = requested
    var isLandscapeVideo: Boolean = false
        private set

    fun toggle(source: VoiceCallService.LocalBinder?) {
        if (requested) stop()
        else if (source != null) {
            binder = source
            requested = true
            recovery.reset()
            button.text = "关闭 Pocket 4"
            onWatchChanged(true)
            begin()
        }
    }

    fun stop() {
        requested = false
        endAttempt()
        binder = null
        button.text = "观看 Pocket 4"
        label.text = ""
        label.visibility = View.GONE
        onWatchChanged(false)
    }

    private fun begin() {
        if (!requested) return
        val source = binder ?: return
        val attempt = ++generation
        val lastFrame = AtomicLong()
        try {
            surface.init(null, object : RendererCommon.RendererEvents {
                override fun onFirstFrameRendered() {
                    main.post { if (requested && attempt == generation) show("正在播放 Pocket 4") }
                }

                override fun onFrameResolutionChanged(width: Int, height: Int, rotation: Int) {
                    val rotatedWidth = if (rotation % 180 == 0) width else height
                    val rotatedHeight = if (rotation % 180 == 0) height else width
                    val landscape = rotatedWidth > rotatedHeight
                    main.post {
                        if (requested && attempt == generation) {
                            isLandscapeVideo = landscape
                            onVideoOrientationChanged(landscape)
                        }
                    }
                }
            })
            surfaceInitialized = true
            surface.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
            surface.visibility = View.VISIBLE
            show(if (!recovery.retrying) "正在连接 Pocket 4…" else "正在重连 Pocket 4…")
            val opened = source.openPocket {
                lastFrame.set(SystemClock.elapsedRealtime())
                surface.onFrame(it)
            }
            stream = opened
            if (opened == null) {
                failed(attempt)
                return
            }
            opened.ready().whenComplete { _, error ->
                main.post {
                    if (!requested || attempt != generation) return@post
                    if (error != null) {
                        val cause = if (error is CompletionException) error.cause else error
                        failed(attempt, (cause as? RtcHttpTransport.Failure)?.status)
                    } else watch(attempt, lastFrame, lastFrame.get())
                }
            }
        } catch (_: RuntimeException) {
            failed(attempt)
        } catch (_: LinkageError) {
            failed(attempt)
        }
    }

    private fun watch(attempt: Long, lastFrame: AtomicLong, first: Long) {
        val check = Runnable {
            if (!requested || generation != attempt) return@Runnable
            val last = lastFrame.get()
            if (SystemClock.elapsedRealtime() - last >= 6500) failed(attempt)
            else {
                recovery.playback(first, last)
                watch(attempt, lastFrame, first)
            }
        }
        timer = check
        main.postDelayed(check, 2000)
    }

    private fun failed(attempt: Long, status: Int? = null) {
        if (!requested || generation != attempt) return
        endAttempt()
        val delay = recovery.nextDelay(status, SystemClock.elapsedRealtime())
        if (delay == null) {
            requested = false
            binder = null
            button.text = "观看 Pocket 4"
            show("暂时没有画面。请确认 Pocket 4 正在推流，或检查视频格式。")
            onWatchChanged(false)
            return
        }
        show(if (status == 404) "正在等待 Pocket 4 推流…" else "画面中断，正在重试…")
        val retry = generation
        val callback = Runnable { if (requested && retry == generation) begin() }
        timer = callback
        main.postDelayed(callback, delay)
    }

    private fun endAttempt() {
        ++generation
        isLandscapeVideo = false
        timer?.let(main::removeCallbacks)
        timer = null
        stream?.let { active ->
            val source = binder
            if (source != null) source.closePocket(active)
            else active.close()
            stream = null
        }
        if (surfaceInitialized) {
            surface.release()
            surfaceInitialized = false
        }
        surface.visibility = View.GONE
    }

    private fun show(text: String) {
        label.text = text
        label.visibility = View.VISIBLE
    }
}

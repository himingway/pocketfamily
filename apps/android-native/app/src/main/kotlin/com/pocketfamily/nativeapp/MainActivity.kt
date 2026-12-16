package com.pocketfamily.nativeapp

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.text.InputType
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import com.pocketfamily.nativecall.ForegroundCameraGate
import com.pocketfamily.nativecall.NativeCameraPublisher
import com.pocketfamily.nativecall.RtcHttpTransport
import com.pocketfamily.nativecall.VoiceCallSession
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException
import java.util.concurrent.CompletionStage
import org.webrtc.SurfaceViewRenderer

class MainActivity : Activity() {
    private lateinit var origin: EditText
    private lateinit var invite: EditText
    private lateinit var label: TextView
    private lateinit var activeRoute: TextView
    private lateinit var setup: View
    private lateinit var accounts: View
    private lateinit var pair: Button
    private lateinit var call: Button
    private lateinit var accept: Button
    private lateinit var hangup: Button
    private lateinit var mute: Button
    private lateinit var route: Button
    private lateinit var forget: Button
    private var session: VoiceCallService.LocalBinder? = null
    private lateinit var preview: PocketPreviewPanel
    private var visible = false
    private var bound = false
    private var notificationAsked = false
    private class VoiceRequest(val owner: VoiceCallService.LocalBinder, val incomingId: String?)
    private var permissionWork: VoiceRequest? = null
    private var incomingCallId: String? = null
    private val cameraGate = ForegroundCameraGate()
    private var cameraTicket: ForegroundCameraGate.Ticket? = null
    private var cameraStream: NativeCameraPublisher? = null
    private var cameraCallId: String? = null
    private var cameraPermissionPending = false
    private lateinit var cameraButton: Button
    private lateinit var peerCamera: PeerPhoneCameraPanel
    private var routePicker: AlertDialog? = null
    private lateinit var cameraStatus: TextView

    private val observer = VoiceCallService.Observer(::render)
    private val connection = object : ServiceConnection {
        override fun onServiceConnected(component: ComponentName, binder: IBinder) {
            if (!visible) return
            val owner = binder as VoiceCallService.LocalBinder
            session = owner
            owner.attach(observer)
        }

        override fun onServiceDisconnected(component: ComponentName) {
            updateCamera(null)
            session = null
            label.text = "通话服务未连接。"
        }
    }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        build()
    }

    private fun build() {
        val scroll = ScrollView(this)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val pad = (20 * resources.displayMetrics.density).toInt()
        root.setPadding(pad, pad, pad, pad)
        scroll.addView(root)
        root.addView(TextView(this).apply {
            text = "PocketFamily · 原生语音"
            textSize = 24f
        })
        label = TextView(this).apply {
            tag = "native_pairing_status"
            text = "正在读取本地配对…"
            setPadding(0, pad, 0, pad)
        }.also(root::addView)

        val fields = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }.also(root::addView)
        setup = fields
        origin = EditText(this).apply {
            tag = "native_pairing_origin"
            setSingleLine(true)
            hint = "https://家庭服务器域名"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        }.also(fields::addView)
        invite = EditText(this).apply {
            setSingleLine(true)
            hint = "一次性配对码"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        }.also(fields::addView)
        pair = button(fields, "配对并连接", ::pair)

        val actions = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }.also(root::addView)
        accounts = actions
        call = button(actions, "发起语音通话") { withMic(null) }
        accept = button(actions, "接听语音") { incomingCallId?.let(::withMic) }
        hangup = button(actions, "结束 / 拒接") { session?.hangup() }
        mute = button(actions, "静音") { session?.mute() }
        route = button(actions, "音频输出", ::chooseRoute)
        activeRoute = TextView(this).apply { tag = "native_active_route" }.also(actions::addView)
        val pocket = button(actions, "观看 Pocket 4") { preview.toggle(session) }
        val pocketStatus = TextView(this).apply {
            tag = "native_pocket_status"
            visibility = View.GONE
        }.also(actions::addView)
        val pocketSurface = SurfaceViewRenderer(this).apply { visibility = View.GONE }
        val previewHeight = (220 * resources.displayMetrics.density).toInt()
        actions.addView(pocketSurface, LinearLayout.LayoutParams(-1, previewHeight))
        preview = PocketPreviewPanel(pocketSurface, pocketStatus, pocket)
        cameraButton = button(actions, "开启视频", ::toggleCamera).apply { visibility = View.GONE }
        cameraStatus = TextView(this).apply {
            tag = "native_camera_status"
            visibility = View.GONE
        }.also(actions::addView)
        peerCamera = PeerPhoneCameraPanel(this, observer).also { actions.addView(it.view) }
        forget = button(actions, "清除此机配对", ::confirmForget)
        setup.visibility = View.GONE
        accounts.visibility = View.GONE
        setContentView(scroll)
    }

    private fun button(parent: LinearLayout, caption: String, action: Runnable): Button =
        Button(this).apply {
            text = caption
            setOnClickListener { action.run() }
        }.also(parent::addView)

    override fun onStart() {
        super.onStart()
        visible = true
        bound = bindService(Intent(this, VoiceCallService::class.java), connection, Context.BIND_AUTO_CREATE)
        if (!bound) label.text = "无法连接原生通话服务。"
    }

    private fun pair() {
        val owner = session ?: return
        val server = origin.text.toString().trim()
        val code = invite.text.toString()
        invite.setText("")
        owner.pair(server, code)
    }

    private fun render(state: VoiceCallService.State) {
        if (!visible) return
        val paired = state.host != null
        incomingCallId = state.incomingCallId
        updateCamera(if (paired) state.cameraCallId else null)
        setup.visibility = if (!state.loading && !paired) View.VISIBLE else View.GONE
        accounts.visibility = if (!state.loading && paired) View.VISIBLE else View.GONE
        pair.isEnabled = !state.loading && !state.pairing && session != null
        if (!paired) {
            preview.stop()
            label.text = state.notice ?: when {
                state.loading -> "正在读取本地配对…"
                state.pairing -> "正在配对…"
                else -> "输入现有 PocketFamily HTTPS 地址和配对码。"
            }
            return
        }
        val screen = state.call
        if (screen == VoiceCallSession.Screen.AUTH_UNAVAILABLE) preview.stop()
        val status = screen.voiceFailureText(state.muted) ?: when (screen) {
            VoiceCallSession.Screen.IDLE -> "已连接 · 可发起语音"
            VoiceCallSession.Screen.DIALING, VoiceCallSession.Screen.OUTGOING -> "等待家人接听"
            VoiceCallSession.Screen.INCOMING -> "收到家人的语音来电"
            VoiceCallSession.Screen.CONNECTING -> "语音连接中"
            VoiceCallSession.Screen.IN_CALL -> "语音通话中"
            VoiceCallSession.Screen.ENDING -> "已在本机挂断，等待同步"
            VoiceCallSession.Screen.AUTH_UNAVAILABLE -> "配对不可用或设备已被替换"
            else -> "信令未连接"
        }
        label.text = buildString {
            append(status).append('\n').append(state.host)
            if (state.backgroundEnabled) append("\n后台语音保护已开启")
            state.notice?.let { append('\n').append(it) }
        }
        call.isEnabled = screen == VoiceCallSession.Screen.IDLE
        accept.isEnabled = screen == VoiceCallSession.Screen.INCOMING
        mute.isEnabled = screen.canMute()
        hangup.isEnabled = screen.canMute() || screen == VoiceCallSession.Screen.INCOMING ||
            screen == VoiceCallSession.Screen.DIALING || screen == VoiceCallSession.Screen.OUTGOING
        val canRoute = screen.hasVoiceOutput() && state.route != null
        route.visibility = if (canRoute) View.VISIBLE else View.GONE
        activeRoute.visibility = route.visibility
        if (canRoute) activeRoute.text = "当前输出：" + state.route
        mute.text = if (state.muted) "取消静音" else "静音"
        forget.isEnabled = !hangup.isEnabled && !state.backgroundEnabled
    }

    fun receivedAudioBytes(): CompletionStage<Long> =
        session?.receivedAudioBytes() ?: CompletableFuture.completedFuture(0L)

    private fun chooseRoute() {
        if (!visible) return
        val choices = session?.routes() ?: return
        if (choices.isEmpty()) return
        routePicker?.dismiss()
        val picker = AlertDialog.Builder(this).setTitle("选择通话音频输出")
            .setItems(choices.map { it.title() }.toTypedArray()) { _, index ->
                if (visible) session?.route(choices[index])
            }.setNegativeButton("取消", null).create()
        routePicker = picker
        picker.setOnDismissListener { if (routePicker === picker) routePicker = null }
        picker.show()
    }

    fun activeRoutePicker(): AlertDialog? = routePicker

    private fun updateCamera(currentCall: String?) {
        if (currentCall != cameraCallId || !visible) {
            cameraTicket = null
            cameraStatus.text = ""
        }
        cameraCallId = currentCall
        cameraGate.update(currentCall, visible)
        peerCamera.bind(if (visible) session else null, if (visible) currentCall else null)
        val showCamera = visible && currentCall != null
        cameraButton.visibility = if (showCamera) View.VISIBLE else View.GONE
        cameraStatus.visibility = if (showCamera && cameraStatus.text.isNotEmpty()) View.VISIBLE else View.GONE
        cameraButton.text = if (cameraStream == null) "开启视频" else "关闭视频"
        cameraButton.isEnabled = !cameraPermissionPending
    }

    private fun cameraText(text: String) {
        cameraStatus.text = text
        updateCamera(cameraCallId)
    }

    private fun toggleCamera() {
        if (!visible || cameraCallId == null || session == null || cameraPermissionPending) return
        if (cameraStream != null) {
            cameraTicket = null
            cameraGate.stop()
            peerCamera.stop()
            cameraText("")
            return
        }
        if (permissionWork != null) return
        cameraTicket = cameraGate.request() ?: return
        peerCamera.start()
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            cameraPermissionPending = true
            cameraButton.isEnabled = false
            requestPermissions(arrayOf(Manifest.permission.CAMERA), 23)
        } else cameraPermissionResult(true)
    }

    private fun cameraPermissionResult(granted: Boolean) {
        cameraPermissionPending = false
        val ticket = cameraTicket
        cameraTicket = null
        val owner = session
        if (!visible || owner == null || ticket == null) {
            updateCamera(cameraCallId)
            return
        }
        if (!cameraGate.permissionResult(ticket, granted) || !cameraGate.begin(ticket)) {
            cameraText(if (granted) "" else "未取得摄像头权限，仍可看对方，语音不受影响。")
            return
        }
        val started = owner.openCamera(observer, cameraCallId)
        if (started == null) {
            cameraGate.failed(ticket)
            cameraText("本次通话无法开启摄像头。")
            return
        }
        cameraStream = started
        if (!cameraGate.attach(ticket, granted) {
            if (cameraStream === started) cameraStream = null
            owner.closeCamera(started)
        }) {
            cameraStream = null
            updateCamera(cameraCallId)
            return
        }
        cameraText("正在连接手机摄像头…")
        started.ready().whenComplete { _, error ->
            runOnUiThread {
                if (!visible || cameraStream !== started) return@runOnUiThread
                if (error == null) {
                    cameraText("正在发送手机画面")
                    return@runOnUiThread
                }
                cameraGate.failed(ticket)
                val cause = if (error is CompletionException) error.cause else error
                val failure = cause as? RtcHttpTransport.Failure
                cameraText(when {
                    failure?.cameraNotConfigured == true -> "服务器尚未开启本机摄像头，语音仍可使用。"
                    failure?.status == 404 -> "服务器没有提供可用的本机摄像头接口，请检查版本或视频配置。"
                    else -> "未能开启本机摄像头，语音仍可使用。"
                })
            }
        }
        started.stopped().whenComplete { _, _ ->
            runOnUiThread {
                if (!visible || cameraStream !== started) return@runOnUiThread
                cameraGate.failed(ticket)
                cameraText("摄像头已停止；语音不受影响。")
            }
        }
    }

    private fun withMic(expectedId: String?) {
        if (!visible || permissionWork != null) return
        // Permission dialogs may outlive the ring (or even its service binding).
        val event = VoiceRequest(session ?: return, expectedId)
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            permissionWork = event
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 21)
        } else withNotification(event)
    }

    private fun current(event: VoiceRequest) = visible && session === event.owner &&
        if (event.incomingId != null) accept.isEnabled && incomingCallId == event.incomingId else call.isEnabled

    private fun submit(event: VoiceRequest) {
        if (current(event)) event.owner.begin(event.incomingId != null, event.incomingId)
    }

    private fun withNotification(event: VoiceRequest) {
        if (!current(event)) return
        if (Build.VERSION.SDK_INT >= 33 && !notificationAsked &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
            !shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) {
            // Declining optional notifications still permits a call on the bound foreground screen.
            notificationAsked = true
            permissionWork = event
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 22)
        } else submit(event)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, result: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, result)
        val granted = result.firstOrNull() == PackageManager.PERMISSION_GRANTED
        if (requestCode == 23) {
            cameraPermissionResult(granted)
            return
        }
        if (requestCode != 21 && requestCode != 22) return
        val event = permissionWork
        permissionWork = null
        if (event == null || !current(event)) return
        if (requestCode == 22) submit(event)
        else if (granted) withNotification(event)
        else label.text = "未取得麦克风权限，未发起或接听通话。"
    }

    private fun confirmForget() {
        AlertDialog.Builder(this).setMessage("只清除此机的配对。不会从服务端撤销其他设备。")
            .setNegativeButton("取消", null).setPositiveButton("清除") { _, _ ->
                preview.stop()
                session?.forget()
            }.show()
    }

    override fun onStop() {
        routePicker?.dismiss()
        visible = false
        updateCamera(null)
        preview.stop()
        permissionWork = null
        incomingCallId = null
        session?.detach(observer)
        session = null
        if (bound) unbindService(connection)
        bound = false
        super.onStop()
    }

    override fun onDestroy() {
        cameraGate.close()
        super.onDestroy()
    }
}

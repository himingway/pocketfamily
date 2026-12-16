package com.pocketfamily.nativeapp

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.text.InputType
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import com.pocketfamily.nativecall.ForegroundCameraGate
import com.pocketfamily.nativecall.NativeCameraPublisher
import com.pocketfamily.nativecall.RtcHttpTransport
import com.pocketfamily.nativecall.VoiceCallSession
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException
import java.util.concurrent.CompletionStage

class MainActivity : Activity() {
    private lateinit var home: FamilyHomeView
    private lateinit var settings: LinearLayout
    private lateinit var settingsToggle: Button
    private lateinit var pairedHost: TextView
    private var removeFullscreenBack: (() -> Unit)? = null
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
            preview.stop()
            home.watchButton.isEnabled = false
            session = null
            label.text = "通话服务未连接。"
        }
    }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        build()
    }

    private fun build() {
        home = FamilyHomeView(this, watch = { preview.toggle(session) },
            expand = { setPocketFullscreen(true) }, collapse = { setPocketFullscreen(false) })
        preview = PocketPreviewPanel(home.surface, home.status, home.watchButton) { requested ->
            home.updateWatching(requested)
            if (!requested) setPocketFullscreen(false)
        }
        home.watchButton.isEnabled = false
        label = home.copy("正在读取本地配对…").apply {
            tag = "native_pairing_status"
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }

        val fields = home.card("连接家庭设备")
        setup = fields
        home.space(fields, home.copy("输入家庭服务器地址和一次性配对码。"), 5)
        origin = home.field().apply {
            tag = "native_pairing_origin"
            setSingleLine(true)
            hint = "https://家庭服务器域名"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        }.also { home.space(fields, it, 14) }
        invite = home.field().apply {
            setSingleLine(true)
            hint = "一次性配对码"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        }.also { home.space(fields, it) }
        pair = button(fields, "配对并连接", ::pair, FamilyHomeView.Tone.PRIMARY)

        val actions = home.card("语音通话")
        accounts = actions
        call = button(actions, "发起语音通话", { withMic(null) }, FamilyHomeView.Tone.PRIMARY)
        accept = button(actions, "接听语音", { incomingCallId?.let(::withMic) }, FamilyHomeView.Tone.PRIMARY)
        hangup = button(actions, "结束 / 拒接", { session?.hangup() }, FamilyHomeView.Tone.DANGER)
        mute = button(actions, "静音", { session?.mute() })
        route = button(actions, "音频输出", ::chooseRoute)
        activeRoute = home.copy("").apply { tag = "native_active_route" }
        home.space(actions, activeRoute, 5)
        cameraButton = button(actions, "开启手机摄像头", ::toggleCamera).apply { visibility = View.GONE }
        cameraStatus = home.copy("").apply {
            tag = "native_camera_status"
            visibility = View.GONE
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            setPadding(0, home.dp(5), 0, home.dp(2))
        }.also(actions::addView)
        val manage = home.vertical().apply { visibility = View.GONE }
        settings = manage
        settingsToggle = home.makeButton("本机设置", FamilyHomeView.Tone.SECONDARY) {
            val opened = manage.visibility != View.VISIBLE
            manage.visibility = if (opened) View.VISIBLE else View.GONE
            settingsToggle.text = if (opened) "收起本机设置" else "本机设置"
        }
        pairedHost = home.copy("")
        home.space(manage, pairedHost)
        forget = button(manage, "清除此机配对", ::confirmForget, FamilyHomeView.Tone.DANGER)

        val voiceContent = home.vertical()
        voiceContent.addView(label)
        home.space(voiceContent, actions)
        home.space(voiceContent, settingsToggle, 13)
        home.space(voiceContent, manage)
        // The one status view stays in the hierarchy during pairing and voice transitions.
        settingsToggle.visibility = View.GONE
        home.details.addView(voiceContent)
        home.space(home.details, fields, 10)
        setup.visibility = View.GONE
        accounts.visibility = View.GONE
        home.root.isFocusableInTouchMode = true
        home.root.requestFocus()
        home.root.setOnApplyWindowInsetsListener { _, insets ->
            home.applyInsets(insets)
            insets
        }
        configureWindow()
        setContentView(home.root)
        // PhoneWindow only installs its decor when content is attached.
        updateSystemBars()
        home.root.requestApplyInsets()
    }

    private fun button(
        parent: LinearLayout,
        caption: String,
        action: () -> Unit,
        tone: FamilyHomeView.Tone = FamilyHomeView.Tone.SECONDARY,
    ): Button = home.makeButton(caption, tone, action).also { home.space(parent, it) }

    private fun configureWindow() {
        window.attributes = window.attributes.apply {
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        }
        if (Build.VERSION.SDK_INT >= 29) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
        if (Build.VERSION.SDK_INT >= 30) window.setDecorFitsSystemWindows(false)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
    }

    @Suppress("DEPRECATION")
    private fun updateSystemBars() {
        if (Build.VERSION.SDK_INT >= 30) {
            window.decorView.windowInsetsController?.let { controller ->
                val light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
                    WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
                controller.setSystemBarsAppearance(if (home.expanded) 0 else light, light)
                if (home.expanded) {
                    controller.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                    controller.hide(WindowInsets.Type.systemBars())
                } else controller.show(WindowInsets.Type.systemBars())
            }
        } else {
            val layout = View.SYSTEM_UI_FLAG_LAYOUT_STABLE or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
            val bars = if (home.expanded) {
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or View.SYSTEM_UI_FLAG_FULLSCREEN or
                    View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
            } else View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
            window.decorView.systemUiVisibility = layout or bars
        }
    }

    private fun setPocketFullscreen(expanded: Boolean) {
        if (home.expanded == expanded || (expanded && (!visible || !preview.isWatching))) return
        home.setExpanded(expanded)
        updateSystemBars()
        removeFullscreenBack?.invoke()
        removeFullscreenBack = null
        if (expanded && Build.VERSION.SDK_INT >= 33) {
            val dispatcher = onBackInvokedDispatcher
            val callback = android.window.OnBackInvokedCallback { setPocketFullscreen(false) }
            dispatcher.registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback)
            removeFullscreenBack = { dispatcher.unregisterOnBackInvokedCallback(callback) }
        }
    }

    @Deprecated("Called on Android 12L and older")
    override fun onBackPressed() {
        if (home.expanded) setPocketFullscreen(false)
        else super.onBackPressed()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && ::home.isInitialized) updateSystemBars()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        home.reflow()
        home.root.requestApplyInsets()
        if (home.expanded) updateSystemBars()
    }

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
        getSystemService(InputMethodManager::class.java)?.hideSoftInputFromWindow(invite.windowToken, 0)
        home.root.requestFocus()
        owner.pair(server, code)
    }

    private fun render(state: VoiceCallService.State) {
        if (!visible) return
        val paired = state.host != null
        if (state.incomingCallId != null && state.incomingCallId != incomingCallId) setPocketFullscreen(false)
        incomingCallId = state.incomingCallId
        home.updatePairing(!state.loading && paired)
        home.watchButton.isEnabled = paired && !state.loading && state.call != VoiceCallSession.Screen.AUTH_UNAVAILABLE
        settingsToggle.visibility = if (!state.loading && paired) View.VISIBLE else View.GONE
        updateCamera(if (paired) state.cameraCallId else null)
        setup.visibility = if (!state.loading && !paired) View.VISIBLE else View.GONE
        accounts.visibility = if (!state.loading && paired) View.VISIBLE else View.GONE
        pair.isEnabled = !state.loading && !state.pairing && session != null
        if (!paired) {
            preview.stop()
            settings.visibility = View.GONE
            settingsToggle.text = "本机设置"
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
        pairedHost.text = state.host
        label.text = buildString {
            append(status)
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
        mute.isSelected = state.muted
        call.visibility = if (hangup.isEnabled || accept.isEnabled) View.GONE else View.VISIBLE
        accept.visibility = if (accept.isEnabled) View.VISIBLE else View.GONE
        hangup.visibility = if (hangup.isEnabled) View.VISIBLE else View.GONE
        mute.visibility = if (mute.isEnabled) View.VISIBLE else View.GONE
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
        val showCamera = visible && currentCall != null
        cameraButton.visibility = if (showCamera) View.VISIBLE else View.GONE
        cameraStatus.visibility = if (showCamera && cameraStatus.text.isNotEmpty()) View.VISIBLE else View.GONE
        cameraButton.text = if (cameraStream == null) "开启手机摄像头" else "关闭手机摄像头"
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
            cameraText("")
            return
        }
        if (permissionWork != null) return
        cameraTicket = cameraGate.request() ?: return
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
            cameraText(if (granted) "" else "未取得摄像头权限，语音不受影响。")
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
                val unconfigured = cause is RtcHttpTransport.Failure && cause.status == 404
                cameraText(if (unconfigured) "服务器尚未开启手机摄像头回传；语音不受影响。"
                    else "未能开启摄像头；语音不受影响。")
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

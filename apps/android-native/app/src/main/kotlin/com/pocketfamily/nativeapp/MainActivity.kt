package com.pocketfamily.nativeapp

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.text.InputType
import android.view.View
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
    private var fullscreenOrientationManual = false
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
    private var callActionId: String? = null
    private var ringingCallId: String? = null
    private var silencedCallId: String? = null
    private var resumed = false
    private lateinit var ringer: ForegroundCallRinger
    private val cameraGate = ForegroundCameraGate()
    private var cameraTicket: ForegroundCameraGate.Ticket? = null
    private var cameraConsent: ForegroundCameraGate.Ticket? = null
    private var cameraRetry: Runnable? = null
    private var cameraRetried = false
    private var cameraStream: NativeCameraPublisher? = null
    private var cameraCallId: String? = null
    private var cameraPermissionPending = false
    private lateinit var cameraButton: Button
    private lateinit var peerCamera: PeerPhoneCameraPanel
    private var routePicker: AlertDialog? = null
    private var forgetDialog: AlertDialog? = null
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
            ringingCallId = null
            ringer.stop()
            label.text = "通话服务未连接。"
        }
    }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        ringer = ForegroundCallRinger(this)
        build()
    }

    private fun build() {
        home = FamilyHomeView(this, watch = { preview.toggle(session) },
            expand = { setPocketFullscreen(true) }, collapse = { setPocketFullscreen(false) },
            rotate = { toggleFullscreenOrientation() })
        preview = PocketPreviewPanel(home.surface, home.status, home.watchButton,
            onWatchChanged = { requested ->
                home.updateWatching(requested)
                if (!requested) setPocketFullscreen(false)
                updateKeepScreenOn()
            },
            onVideoOrientationChanged = ::followPocketOrientation)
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
            tag = "native_pairing_invite"
            setSingleLine(true)
            hint = "一次性配对码"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        }.also { home.space(fields, it) }
        pair = button(fields, "配对并连接", ::pair, FamilyHomeView.Tone.PRIMARY)

        val actions = home.card("语音通话")
        accounts = actions
        call = button(actions, "发起语音通话", { withMic(null) }, FamilyHomeView.Tone.PRIMARY)
        accept = button(actions, "接听语音", { callActionId?.let(::withMic) }, FamilyHomeView.Tone.PRIMARY)
        hangup = button(actions, "结束 / 拒接", {
            silenceRing()
            session?.hangup(callActionId)
        }, FamilyHomeView.Tone.DANGER)
        mute = button(actions, "静音", { session?.mute() })
        route = button(actions, "音频输出", ::chooseRoute)
        activeRoute = home.copy("").apply { tag = "native_active_route" }
        home.space(actions, activeRoute, 5)
        cameraButton = button(actions, "开启视频", ::toggleCamera).apply { visibility = View.GONE }
        cameraStatus = home.copy("").apply {
            tag = "native_camera_status"
            visibility = View.GONE
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            setPadding(0, home.dp(5), 0, home.dp(2))
        }.also(actions::addView)
        peerCamera = PeerPhoneCameraPanel(this, observer, ::updateKeepScreenOn).also { actions.addView(it.view) }
        val manage = home.vertical().apply { visibility = View.GONE }
        settings = manage
        settingsToggle = home.makeButton("本机设置", FamilyHomeView.Tone.SECONDARY) {
            val opened = manage.visibility != View.VISIBLE
            manage.visibility = if (opened) View.VISIBLE else View.GONE
            settingsToggle.text = if (opened) "收起本机设置" else "本机设置"
        }
        pairedHost = home.copy("")
        home.space(manage, pairedHost)
        home.space(manage, home.copy("请保持 PocketFamily 打开以接收来电。已接通的语音可以在锁屏后继续。"))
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
        styleSystemBars()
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

    // Expanded video keeps status/navigation visible so system Back and first-use navigation
    // work normally. Only icon contrast changes; never request immersive mode or new focus.
    @Suppress("DEPRECATION")
    private fun styleSystemBars() {
        if (Build.VERSION.SDK_INT >= 30) {
            window.decorView.windowInsetsController?.let { controller ->
                val light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
                    WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
                controller.setSystemBarsAppearance(if (home.expanded) 0 else light, light)
            }
        } else {
            val layout = View.SYSTEM_UI_FLAG_LAYOUT_STABLE or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
            val bars = if (home.expanded) 0 else
                View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
            window.decorView.systemUiVisibility = layout or bars
        }
    }

    private fun setPocketFullscreen(expanded: Boolean) {
        if (home.expanded == expanded || (expanded && (!visible || !preview.isWatching))) return
        home.setExpanded(expanded)
        fullscreenOrientationManual = false
        if (expanded) followPocketOrientation(preview.isLandscapeVideo)
        else requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        styleSystemBars()
        removeFullscreenBack?.invoke()
        removeFullscreenBack = null
        if (expanded && Build.VERSION.SDK_INT >= 33) {
            val dispatcher = onBackInvokedDispatcher
            val callback = android.window.OnBackInvokedCallback { setPocketFullscreen(false) }
            dispatcher.registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback)
            removeFullscreenBack = { dispatcher.unregisterOnBackInvokedCallback(callback) }
        }
    }

    private fun followPocketOrientation(landscapeVideo: Boolean) {
        if (!home.expanded || fullscreenOrientationManual) return
        // Only wide video needs our lock. On a tall/square frame restore the user's rotation
        // policy, even if Android hasn't applied the preceding landscape request yet.
        val target = if (landscapeVideo) ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            else ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        if (requestedOrientation != target) requestedOrientation = target
    }

    private fun toggleFullscreenOrientation() {
        if (!home.expanded) return
        fullscreenOrientationManual = true
        val wide = resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
        requestedOrientation = if (wide) ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        else ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
    }

    @Deprecated("Called on Android 12L and older")
    override fun onBackPressed() {
        if (home.expanded) setPocketFullscreen(false)
        else super.onBackPressed()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        home.reflow(newConfig)
        styleSystemBars()
        home.root.requestApplyInsets()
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
        if (state.incomingCallId != null && state.incomingCallId != callActionId) setPocketFullscreen(false)
        callActionId = state.incomingCallId
        ringingCallId = state.incomingCallId.takeIf { state.call.isIncoming() }
        if (silencedCallId != ringingCallId) silencedCallId = null
        syncRing()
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
            VoiceCallSession.Screen.INCOMING_AUDIO_ONLY -> "收到视频来电，可先接听语音；摄像头默认关闭"
            VoiceCallSession.Screen.INCOMING_OFFLINE -> "信令重连中 · 可先拒接来电"
            VoiceCallSession.Screen.RECOVERABLE -> "上一通话未结束，恢复语音时麦克风默认静音"
            VoiceCallSession.Screen.RECOVERABLE_OFFLINE -> "上一通话未结束 · 可先挂断，联网后同步"
            VoiceCallSession.Screen.RECONNECTING -> "信令重连中 · 可静音或挂断"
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
        accept.isEnabled = screen.canConsent()
        accept.text = when (screen) {
            VoiceCallSession.Screen.RECOVERABLE -> "恢复语音"
            VoiceCallSession.Screen.INCOMING_AUDIO_ONLY -> "仅接听语音"
            else -> "接听语音"
        }
        mute.isEnabled = screen.canMute()
        hangup.isEnabled = screen.canEnd()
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
            cancelCamera()
            cameraStatus.text = ""
        }
        cameraCallId = currentCall
        cameraGate.update(currentCall, visible)
        peerCamera.bind(if (visible) session else null, if (visible) currentCall else null)
        val showCamera = visible && currentCall != null
        cameraButton.visibility = if (showCamera) View.VISIBLE else View.GONE
        cameraStatus.visibility = if (showCamera && cameraStatus.text.isNotEmpty()) View.VISIBLE else View.GONE
        cameraButton.text = if (cameraConsent == null) "开启视频" else "关闭视频"
        cameraButton.isEnabled = !cameraPermissionPending
        updateKeepScreenOn()
    }

    private fun cameraText(text: String) {
        cameraStatus.text = text
        updateCamera(cameraCallId)
    }

    private fun cancelCamera() {
        cameraConsent = null
        cameraTicket = null
        cameraRetry?.let(window.decorView::removeCallbacks)
        cameraRetry = null
        cameraGate.stop()
    }

    private fun toggleCamera() {
        if (!visible || cameraCallId == null || session == null || cameraPermissionPending) return
        if (cameraConsent != null) {
            cancelCamera()
            peerCamera.stop()
            cameraText("")
            return
        }
        if (permissionWork != null) return
        val ticket = cameraGate.request() ?: return
        cameraTicket = ticket
        cameraConsent = ticket
        cameraRetried = false
        peerCamera.start()
        updateKeepScreenOn()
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
        if (!visible || session == null || ticket == null || cameraConsent !== ticket) {
            updateCamera(cameraCallId)
            return
        }
        if (!cameraGate.permissionResult(ticket, granted)) {
            cancelCamera()
            cameraText(if (granted) "" else "未取得摄像头权限，仍可看对方，语音不受影响。")
            return
        }
        startCamera(ticket)
    }

    private fun startCamera(ticket: ForegroundCameraGate.Ticket) {
        val owner = session
        if (!visible || cameraConsent !== ticket || owner == null) return
        val granted = checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        if (!granted || !cameraGate.begin(ticket)) {
            cancelCamera()
            cameraText("本次通话无法开启摄像头。")
            return
        }
        val started = owner.openCamera(observer, cameraCallId)
        if (started == null) {
            cancelCamera()
            cameraText("本次通话无法开启摄像头。")
            return
        }
        cameraStream = started
        if (!cameraGate.attach(ticket, granted) {
            if (cameraStream === started) cameraStream = null
            owner.closeCamera(started)
        }) {
            cameraStream = null
            cancelCamera()
            updateCamera(cameraCallId)
            return
        }
        cameraText("正在连接手机摄像头…")
        started.ready().whenComplete { _, error ->
            runOnUiThread {
                if (error == null && visible && cameraConsent === ticket && cameraStream === started)
                    cameraText("正在发送手机画面 · 对方接收尚未确认")
            }
        }
        started.stopped().whenComplete { _, _ ->
            runOnUiThread {
                if (!visible || cameraConsent !== ticket || cameraStream !== started) return@runOnUiThread
                val error = started.failure()
                val cause = if (error is CompletionException) error.cause else error
                if (cause is NativeCameraPublisher.StreamInterrupted && !cameraRetried && cameraGate.retry(ticket)) {
                    cameraRetried = true
                    cameraText("视频发送中断，正在重连；语音不受影响。")
                    val action = Runnable {
                        cameraRetry = null
                        if (visible && cameraConsent === ticket && cameraCallId != null) startCamera(ticket)
                    }
                    cameraRetry = action
                    window.decorView.postDelayed(action, 1000)
                } else {
                    cancelCamera()
                    val failure = cause as? RtcHttpTransport.Failure
                    cameraText(when {
                        failure?.cameraNotConfigured == true -> "服务器尚未开启本机摄像头，语音仍可使用。"
                        failure?.status == 404 -> "服务器没有提供可用的本机摄像头接口，请检查版本或视频配置。"
                        cause is NativeCameraPublisher.StreamInterrupted -> "视频发送中断，请重新开启；语音仍可使用。"
                        error == null -> "摄像头已停止；语音不受影响。"
                        else -> "未能开启本机摄像头，语音仍可使用。"
                    })
                }
            }
        }
    }

    private fun updateKeepScreenOn() {
        val videoRequested = visible && (cameraConsent != null ||
            (::peerCamera.isInitialized && peerCamera.isWatching) ||
            (::preview.isInitialized && preview.isWatching))
        if (videoRequested) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    private fun syncRing() {
        ringer.update(ringingCallId.takeIf { resumed && it != silencedCallId })
    }

    private fun silenceRing() {
        silencedCallId = ringingCallId
        ringer.stop()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        syncRing()
    }

    override fun onPause() {
        resumed = false
        ringer.stop()
        super.onPause()
    }

    private fun withMic(expectedId: String?) {
        if (!visible || permissionWork != null) return
        if (expectedId != null) silenceRing()
        // Permission dialogs may outlive the ring (or even its service binding).
        val event = VoiceRequest(session ?: return, expectedId)
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            permissionWork = event
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 21)
        } else withNotification(event)
    }

    private fun current(event: VoiceRequest) = visible && session === event.owner &&
        if (event.incomingId != null) accept.isEnabled && callActionId == event.incomingId else call.isEnabled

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
        if (!visible) return
        forgetDialog?.dismiss()
        val dialog = AlertDialog.Builder(this).setMessage("只清除此机的配对。不会从服务端撤销其他设备。")
            .setNegativeButton("取消", null).setPositiveButton("清除") { _, _ ->
                preview.stop()
                session?.forget()
            }.create()
        forgetDialog = dialog
        dialog.setOnDismissListener { if (forgetDialog === dialog) forgetDialog = null }
        dialog.show()
    }

    override fun onStop() {
        routePicker?.dismiss()
        forgetDialog?.dismiss()
        visible = false
        updateCamera(null)
        preview.stop()
        permissionWork = null
        callActionId = null
        ringingCallId = null
        ringer.stop()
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

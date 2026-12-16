package com.pocketfamily.nativeapp

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.os.Binder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import com.pocketfamily.nativecall.AuthSession
import com.pocketfamily.nativecall.DevicePairing
import com.pocketfamily.nativecall.NativeCameraPublisher
import com.pocketfamily.nativecall.PairingHttpGateway
import com.pocketfamily.nativecall.PairingVault
import com.pocketfamily.nativecall.PeerPhoneCameraStream
import com.pocketfamily.nativecall.PocketVideoStream
import com.pocketfamily.nativecall.RefreshHttpGateway
import com.pocketfamily.nativecall.VoiceCallSession
import com.pocketfamily.nativecall.VoiceEndJournal
import java.io.IOException
import java.net.URI
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import org.webrtc.VideoSink

/** Bound for the visible UI; promoted to a microphone FGS only for a locally requested voice call. */
class VoiceCallService : Service() {
    class State(
        @JvmField val loading: Boolean,
        @JvmField val pairing: Boolean,
        @JvmField val backgroundEnabled: Boolean,
        @JvmField val host: String?,
        @JvmField val notice: String?,
        @JvmField val call: VoiceCallSession.Screen,
        @JvmField val muted: Boolean,
        @JvmField val route: String?,
        @JvmField val cameraCallId: String?,
        @JvmField val incomingCallId: String?,
    )

    fun interface Observer { fun changed(state: State) }

    inner class LocalBinder : Binder() {
        fun openPocket(sink: VideoSink): PocketVideoStream? {
            if (destroyed || observer == null || screen == VoiceCallSession.Screen.AUTH_UNAVAILABLE) return null
            val device = profile ?: return null
            val current = binding ?: return null
            releasePocket()
            return PocketVideoStream(this@VoiceCallService, device, current, sink).also { pocket = it }
        }

        fun closePocket(value: PocketVideoStream) {
            if (pocket === value) releasePocket()
            else value.close()
        }

        fun openCamera(owner: Observer, callId: String?): NativeCameraPublisher? {
            if (destroyed || observer !== owner || voice == null ||
                callId == null || callId != cameraCallId() ||
                checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) return null
            val device = profile ?: return null
            val current = binding ?: return null
            releaseCamera()
            return try {
                NativeCameraPublisher(this@VoiceCallService, device, current, callId).also {
                    camera = it
                    activeCameraCall = callId
                }
            } catch (_: RuntimeException) { null }
        }

        fun closeCamera(value: NativeCameraPublisher) {
            if (camera === value) releaseCamera()
            else value.close()
        }

        fun openPeerCamera(owner: Observer, callId: String, sink: VideoSink): PeerPhoneCameraStream? {
            if (destroyed || observer !== owner || callId != cameraCallId()) return null
            val device = profile ?: return null
            val current = binding ?: return null
            releasePeerCamera()
            return PeerPhoneCameraStream(this@VoiceCallService, device, current, callId, sink).also {
                peerCamera = it
                peerCameraCall = callId
            }
        }

        fun closePeerCamera(value: PeerPhoneCameraStream) {
            if (peerCamera === value) releasePeerCamera()
            else value.close()
        }

        fun attach(next: Observer) {
            if (observer !== next) {
                releaseCamera()
                releasePeerCamera()
            }
            observer = next
            publish()
        }

        fun detach(previous: Observer) {
            if (observer !== previous) return
            observer = null
            releaseCamera()
            releasePeerCamera()
        }

        fun pair(origin: String, invite: String) = pairDevice(origin, invite)
        fun forget() = forgetDevice()
        @JvmOverloads
        fun begin(accept: Boolean, expectedCallId: String? = null) {
            if (accept == (expectedCallId != null)) requestCall(expectedCallId)
        }
        fun hangup() = endCall()

        fun receivedAudioBytes(): CompletionStage<Long> =
            if (observer == null) CompletableFuture.completedFuture(0L)
            else voice?.receivedAudioBytes() ?: CompletableFuture.completedFuture(0L)

        fun mute() { voice?.toggleMute() }

        fun routes(): List<CallAudioRoute.Choice> =
            if (observer == null) emptyList() else routes?.choices() ?: emptyList()

        fun route(choice: CallAudioRoute.Choice) {
            val available = routes ?: return
            if (observer == null || !screen.hasVoiceOutput()) return
            notice = if (available.select(choice)) null else "音频设备已断开或暂时不可用。"
            publish()
        }
    }

    private val binder = LocalBinder()
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadScheduledExecutor()
    private val pairingGateway = PairingHttpGateway()
    private val credentialGuard = Any()
    private var credentialEpoch = 0L
    private lateinit var vault: PairingVault
    private var profile: DevicePairing? = null
    private var auth: AuthSession? = null
    private var binding: AuthSession.Binding? = null
    private var voice: VoiceCallSession? = null
    private var pocket: PocketVideoStream? = null
    private var camera: NativeCameraPublisher? = null
    private var activeCameraCall: String? = null
    private var peerCamera: PeerPhoneCameraStream? = null
    private var peerCameraCall: String? = null
    private var cameraHangupFence: String? = null
    private var observer: Observer? = null
    private var audio: AudioManager? = null
    private var routes: CallAudioRoute? = null
    private var priorAudioMode = -1
    private var loading = true
    private var pairing = false
    private var foreground = false
    private var destroyed = false
    private var pending = false
    private var pendingAcceptId: String? = null
    private var incomingCallId: String? = null
    private var progressed = false
    private var generation = 0
    private var muted = false
    private var screen = VoiceCallSession.Screen.OFFLINE
    private var notice: String? = null

    override fun onCreate() {
        super.onCreate()
        vault = PairingVault(this)
        audio = getSystemService(AudioManager::class.java)
        routes = CallAudioRoute(audio, mainExecutor, ::publish)
        val manager = getSystemService(NotificationManager::class.java)
        if (manager != null) {
            val channel = NotificationChannel(CHANNEL, "语音通话", NotificationManager.IMPORTANCE_LOW).apply {
                description = "只显示你已发起或接听的 PocketFamily 语音通话"
            }
            manager.createNotificationChannel(channel)
        }
        work {
            var bad = false
            val saved = try { vault.load() } catch (_: IOException) {
                bad = true
                null
            }
            main.post {
                if (destroyed) return@post
                loading = false
                if (bad) notice = "无法读取本地配对。可用新配对码重新配对。"
                setProfile(saved)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onUnbind(intent: Intent?): Boolean {
        observer = null
        releasePocket()
        releaseCamera()
        releasePeerCamera()
        return false
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) {
            if (!foreground) stopSelf(startId)
            return START_NOT_STICKY
        }
        val action = intent.action
        val command = intent.getIntExtra(EXTRA_GENERATION, -1)
        if (action == ACTION_BEGIN) {
            if (command != generation) {
                if (!foreground && !pending) stopSelf(startId)
                return START_NOT_STICKY
            }
            val expectedId = pendingAcceptId
            if (!pending || voice == null || observer == null ||
                !micPermission() || !eligible(expectedId)) {
                pending = false
                if (!foreground) stopSelf(startId)
                return START_NOT_STICKY
            }
            try {
                val n = notification()
                if (Build.VERSION.SDK_INT >= 29) {
                    startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
                } else startForeground(NOTIFICATION_ID, n)
                foreground = true
                progressed = false
                pending = false
                runCall(expectedId)
                main.postDelayed({
                    if (!destroyed && foreground && command == generation && !progressed) {
                        endCall(expectedId)
                        notice = "通话未能建立，已停止后台语音。"
                        publish()
                    }
                }, 50000)
                publish()
            } catch (_: RuntimeException) {
                pending = false
                stopSelf(startId)
                notice = "无法开启后台语音。本次通话尚未发起或接听。"
                publish()
            }
        } else if (foreground && command == generation) {
            when (action) {
                ACTION_END -> endCall()
                ACTION_MUTE -> voice?.toggleMute()
            }
        } else if (!foreground) stopSelf(startId)
        return START_NOT_STICKY
    }

    private fun requestCall(expectedId: String?) {
        if (destroyed || observer == null || foreground || pending || !micPermission() || !eligible(expectedId)) return
        notice = null
        // No visible ongoing notification: keep this call bound to the visible screen.
        val notifications = getSystemService(NotificationManager::class.java)
        val channel = notifications?.getNotificationChannel(CHANNEL)
        if ((Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
                PackageManager.PERMISSION_GRANTED) || notifications == null || !notifications.areNotificationsEnabled() ||
            channel == null || channel.importance == NotificationManager.IMPORTANCE_NONE) {
            notice = "通知未开启：离开语音界面将结束本次通话。"
            runCall(expectedId)
            publish()
            return
        }
        val requested = ++generation
        pending = true
        pendingAcceptId = expectedId
        try {
            startForegroundService(Intent(this, VoiceCallService::class.java).setAction(ACTION_BEGIN)
                .putExtra(EXTRA_GENERATION, requested))
        } catch (_: RuntimeException) {
            pending = false
            notice = "无法启动后台语音，请回到通话界面重试。"
            publish()
        }
    }

    private fun eligible(expectedId: String?): Boolean =
        voice != null && if (expectedId == null) screen == VoiceCallSession.Screen.IDLE
        else screen == VoiceCallSession.Screen.INCOMING && incomingCallId == expectedId

    private fun micPermission(): Boolean =
        checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun runCall(expectedId: String?) {
        val current = voice ?: return
        if (expectedId != null) current.accept(expectedId) else current.startVoice()
    }

    private fun endCall(expectedId: String? = null) {
        cameraHangupFence = voice?.activeCallId()
        releaseCamera()
        releasePeerCamera()
        pending = false
        generation++
        voice?.end(expectedId)
        dropForeground()
        publish()
    }

    private fun dropForeground() {
        if (!foreground) return
        foreground = false
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf() // The bound UI still owns its signaling connection.
    }

    private fun handleCallState(epoch: Long, call: VoiceCallSession.Screen, nextMuted: Boolean, ring: String?) {
        if (destroyed || epoch != credentialEpoch) return
        screen = call
        incomingCallId = ring
        val videoCall = cameraCallId()
        if (camera != null && activeCameraCall != videoCall) releaseCamera()
        if (peerCamera != null && peerCameraCall != videoCall) releasePeerCamera()
        muted = nextMuted
        if (call == VoiceCallSession.Screen.AUTH_UNAVAILABLE) releasePocket()
        val audioActive = call == VoiceCallSession.Screen.CONNECTING || call.hasVoiceOutput() ||
            call == VoiceCallSession.Screen.RECEIVE_FAILED
        val manager = audio
        if (audioActive && manager != null && priorAudioMode < 0) {
            val systemMode = manager.mode
            if (systemMode == AudioManager.MODE_NORMAL || systemMode == AudioManager.MODE_IN_COMMUNICATION) {
                try {
                    manager.mode = AudioManager.MODE_IN_COMMUNICATION
                    priorAudioMode = systemMode
                    routes?.enter()
                } catch (_: RuntimeException) { priorAudioMode = -1 }
            }
        } else if (!audioActive) resetAudioMode()

        if (foreground) {
            when (call) {
                VoiceCallSession.Screen.DIALING, VoiceCallSession.Screen.OUTGOING,
                VoiceCallSession.Screen.CONNECTING, VoiceCallSession.Screen.IN_CALL -> progressed = true
                else -> Unit
            }
            if (call == VoiceCallSession.Screen.AUTH_UNAVAILABLE || call == VoiceCallSession.Screen.CLOSED ||
                (call == VoiceCallSession.Screen.INCOMING && ring != pendingAcceptId) ||
                ((progressed || pendingAcceptId != null) &&
                    (call == VoiceCallSession.Screen.IDLE || call == VoiceCallSession.Screen.OFFLINE))) {
                dropForeground()
            } else getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, notification())
        }
        publish()
    }

    private fun notification(): Notification {
        val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        val open = PendingIntent.getActivity(this, 12, Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), flags)
        val end = PendingIntent.getService(this, generation, Intent(this, VoiceCallService::class.java)
            .setAction(ACTION_END).putExtra(EXTRA_GENERATION, generation), flags)
        val mute = PendingIntent.getService(this, generation, Intent(this, VoiceCallService::class.java)
            .setAction(ACTION_MUTE).putExtra(EXTRA_GENERATION, generation), flags)
        val detail = screen.voiceFailureText(muted)
            ?: if (screen == VoiceCallSession.Screen.IN_CALL) "语音通话中" else "正在建立语音通话"
        return Notification.Builder(this, CHANNEL).setSmallIcon(android.R.drawable.sym_action_call)
            .setContentTitle("PocketFamily 语音").setContentText(detail)
            .setCategory(Notification.CATEGORY_CALL).setOngoing(true).setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE).setContentIntent(open)
            .addAction(Notification.Action.Builder(null, if (muted) "取消静音" else "静音", mute).build())
            .addAction(Notification.Action.Builder(null, "挂断", end).build()).build()
    }

    private fun pairDevice(address: String, invite: String) {
        if (destroyed || loading || pairing || profile != null) return
        val origin = try { URI.create(address) } catch (_: RuntimeException) {
            notice = "请输入完整的 HTTPS 服务器地址。"
            publish()
            return
        }
        pairing = true
        notice = null
        publish()
        val epoch = credentialEpoch
        pairingGateway.pair(origin, invite, "PocketFamily Android").whenComplete { created, error ->
            work {
                val stored = if (error == null && created != null) synchronized(credentialGuard) {
                    if (credentialEpoch != epoch) return@work
                    try {
                        vault.store(created)
                        VoiceEndJournal.clear(noBackupFilesDir) // A new pairing, not a token refresh.
                        true
                    } catch (_: IOException) { false }
                } else false
                main.post {
                    if (destroyed || credentialEpoch != epoch) return@post
                    pairing = false
                    if (stored) setProfile(created)
                    else {
                        notice = if (error == null) "无法安全保存配对。" else "配对未完成。请检查 HTTPS 地址和配对码。"
                        publish()
                    }
                }
            }
        }
    }

    private fun setProfile(saved: DevicePairing?) {
        profile = saved
        screen = VoiceCallSession.Screen.OFFLINE
        if (saved == null) {
            publish()
            return
        }
        val epoch = synchronized(credentialGuard) { ++credentialEpoch }
        val authSession = AuthSession(RefreshHttpGateway(saved.origin), object : AuthSession.Persistence {
            override fun save(tokens: AuthSession.Tokens) {
                synchronized(credentialGuard) {
                    if (credentialEpoch != epoch) throw IOException("Pairing binding retired")
                    vault.store(DevicePairing(saved.origin, saved.role, tokens))
                }
            }

            override fun clear() {
                synchronized(credentialGuard) {
                    if (credentialEpoch == epoch) vault.clear()
                }
            }
        })
        auth = authSession
        val current = authSession.replace(saved.tokens)
        binding = current
        try {
            val owner = VoiceCallSession(this, saved, current, worker) { call, quiet, ring ->
                main.post { handleCallState(epoch, call, quiet, ring) }
            }
            voice = owner
            owner.connect()
        } catch (_: RuntimeException) { notice = "原生音频组件未能初始化。" }
        publish()
    }

    private fun forgetDevice() {
        if (loading || pairing || profile == null || foreground || pending) return
        releaseVoice()
        profile = null
        loading = true
        screen = VoiceCallSession.Screen.OFFLINE
        publish()
        work {
            val removed = synchronized(credentialGuard) {
                try { vault.clear(); true } catch (_: IOException) { false }
            }
            main.post {
                if (destroyed) return@post
                loading = false
                notice = if (removed) "已清除此机配对。" else "无法清除本地配对。"
                publish()
            }
        }
    }

    private fun publish() {
        if (!destroyed) observer?.changed(State(loading, pairing, foreground, profile?.origin?.host,
            notice, screen, muted, routes?.current(), cameraCallId(), incomingCallId))
    }

    private fun resetAudioMode() {
        routes?.leave()
        val manager = audio ?: return
        if (priorAudioMode < 0) return
        priorAudioMode = -1
        try { manager.mode = AudioManager.MODE_NORMAL } catch (_: RuntimeException) { /* already moved away */ }
    }

    private fun work(task: Runnable) {
        try { worker.execute(task) }
        catch (_: RejectedExecutionException) { /* retired service */ }
    }

    private fun releasePocket() {
        val retired = pocket ?: return
        pocket = null
        retired.close()
    }

    private fun cameraCallId(): String? {
        val id = if (screen.canMute()) voice?.activeCallId() else null
        return if (id == cameraHangupFence) null else id
    }

    private fun releaseCamera() {
        val retired = camera
        camera = null
        activeCameraCall = null
        retired?.close()
    }

    private fun releasePeerCamera() {
        val retired = peerCamera
        peerCamera = null
        peerCameraCall = null
        retired?.close()
    }

    private fun releaseVoice() {
        incomingCallId = null
        pendingAcceptId = null
        releaseCamera()
        releasePeerCamera()
        cameraHangupFence = null
        releasePocket()
        synchronized(credentialGuard) { credentialEpoch++ }
        voice?.close()
        voice = null
        val previous = auth
        val old = binding
        if (previous != null && old != null) {
            auth = null
            binding = null
            work { previous.retire(old) }
        }
        resetAudioMode()
    }

    override fun onDestroy() {
        destroyed = true
        pending = false
        observer = null
        main.removeCallbacksAndMessages(null)
        if (foreground) stopForeground(STOP_FOREGROUND_REMOVE)
        foreground = false
        releaseVoice()
        worker.schedule(Runnable(worker::shutdown), 1, TimeUnit.SECONDS)
        super.onDestroy()
    }

    private companion object {
        const val ACTION_BEGIN = "pocketfamily.native.VOICE_BEGIN"
        const val ACTION_END = "pocketfamily.native.VOICE_END"
        const val ACTION_MUTE = "pocketfamily.native.VOICE_MUTE"
        const val EXTRA_GENERATION = "generation"
        const val CHANNEL = "ongoing_voice"
        const val NOTIFICATION_ID = 1492
    }
}

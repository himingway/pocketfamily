package com.pocketfamily.nativeapp

import android.app.NotificationManager
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.Ringtone
import android.media.RingtoneManager
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager

/** Rings only while the app's visible invitation is valid; this is not a background push listener. */
internal class ForegroundCallRinger(private val context: Context) {
    private var playingFor: String? = null
    private var tone: Ringtone? = null
    private var motor: Vibrator? = null

    fun update(callId: String?) {
        if (callId == playingFor) return
        stop()
        if (callId == null) return
        playingFor = callId
        val audio = context.getSystemService(AudioManager::class.java) ?: return
        val policy = context.getSystemService(NotificationManager::class.java)?.currentInterruptionFilter
        // Do not attempt to bypass silent mode or the user's Do Not Disturb policy.
        if (policy != null && policy != NotificationManager.INTERRUPTION_FILTER_ALL &&
            policy != NotificationManager.INTERRUPTION_FILTER_UNKNOWN) return
        val attributes = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build()
        try {
            when (audio.ringerMode) {
                AudioManager.RINGER_MODE_NORMAL -> {
                    val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
                    tone = RingtoneManager.getRingtone(context, uri)?.apply {
                        audioAttributes = attributes
                        isLooping = true
                        play()
                    }
                }
                AudioManager.RINGER_MODE_VIBRATE -> {
                    val device = if (Build.VERSION.SDK_INT >= 31)
                        context.getSystemService(VibratorManager::class.java)?.defaultVibrator
                    else context.getSystemService(Vibrator::class.java)
                    motor = device?.takeIf { it.hasVibrator() }
                    @Suppress("DEPRECATION")
                    motor?.vibrate(VibrationEffect.createWaveform(longArrayOf(0, 300, 900, 300, 1700), 0),
                        attributes)
                }
            }
        } catch (_: RuntimeException) { /* The visible incoming controls remain usable. */ }
    }

    fun stop() {
        playingFor = null
        try { tone?.stop() } catch (_: RuntimeException) { }
        try { motor?.cancel() } catch (_: RuntimeException) { }
        tone = null
        motor = null
    }
}

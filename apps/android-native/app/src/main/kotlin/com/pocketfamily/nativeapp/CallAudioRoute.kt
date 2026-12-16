package com.pocketfamily.nativeapp

import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import java.util.Collections
import java.util.concurrent.Executor

/** Communication routing belongs to the active call, never to a kept Activity. */
@Suppress("DEPRECATION")
class CallAudioRoute(manager: AudioManager?, private val main: Executor, private val changed: Runnable) {
    private val manager = manager
    private var active = false
    private var overridden = false
    private var initialSpeaker = false
    private var listener: AudioManager.OnCommunicationDeviceChangedListener? = null

    data class Choice(private val deviceId: Int, private val deviceType: Int, private val label: String) {
        fun id(): Int = deviceId
        fun type(): Int = deviceType
        fun title(): String = label
    }

    fun enter() {
        val audio = manager ?: return
        if (active) return
        active = true
        if (Build.VERSION.SDK_INT >= 31) {
            val callback = AudioManager.OnCommunicationDeviceChangedListener { if (active) changed.run() }
            listener = callback
            try { audio.addOnCommunicationDeviceChangedListener(main, callback) }
            catch (_: RuntimeException) { listener = null }
        } else {
            try { initialSpeaker = audio.isSpeakerphoneOn }
            catch (_: RuntimeException) { initialSpeaker = false }
        }
    }

    fun choices(): List<Choice> {
        val audio = manager ?: return emptyList()
        if (!active) return emptyList()
        val options = arrayListOf(Choice(AUTO, 0, "系统自动"))
        if (Build.VERSION.SDK_INT >= 31) {
            try {
                for (device in audio.availableCommunicationDevices) {
                    val name = knownRoute(device.type)
                    if (device.isSink && name != null) options.add(Choice(device.id, device.type, name))
                }
            } catch (_: RuntimeException) { /* system routing still works */ }
        } else {
            options.add(Choice(LEGACY_SPEAKER, AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, "扬声器"))
        }
        return Collections.unmodifiableList(options)
    }

    fun current(): String? {
        val audio = manager ?: return null
        if (!active) return null
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                audio.communicationDevice?.let { return knownRoute(it.type) ?: "系统音频设备" }
            } else if (audio.isSpeakerphoneOn) return "扬声器"
        } catch (_: RuntimeException) { /* no usable route reported */ }
        return "系统自动"
    }

    fun select(choice: Choice): Boolean {
        val audio = manager ?: return false
        if (!active) return false
        try {
            if (choice.id() == AUTO) {
                releaseOverride(audio)
                return true
            }
            if (Build.VERSION.SDK_INT >= 31) {
                for (device in audio.availableCommunicationDevices) {
                    if (device.isSink && device.id == choice.id() && device.type == choice.type() &&
                        knownRoute(choice.type()) != null) {
                        if (!audio.setCommunicationDevice(device)) return false
                        overridden = true
                        return true
                    }
                }
            } else if (choice.id() == LEGACY_SPEAKER) {
                audio.isSpeakerphoneOn = true
                overridden = true
                return audio.isSpeakerphoneOn
            }
        } catch (_: RuntimeException) { /* route disappeared or system call took precedence */ }
        return false
    }

    fun leave() {
        val audio = manager ?: return
        if (!active) return
        active = false
        if (Build.VERSION.SDK_INT >= 31) {
            listener?.let {
                try { audio.removeOnCommunicationDeviceChangedListener(it) }
                catch (_: RuntimeException) { /* platform already removed it */ }
            }
            listener = null
        }
        try { releaseOverride(audio) }
        catch (_: RuntimeException) { overridden = false }
    }

    private fun releaseOverride(audio: AudioManager) {
        if (!overridden) return
        if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice()
        else audio.isSpeakerphoneOn = initialSpeaker
        overridden = false
    }

    companion object {
        const val AUTO = -1
        private const val LEGACY_SPEAKER = -2

        private fun knownRoute(type: Int): String? = when (type) {
            AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "听筒"
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BUILTIN_SPEAKER_SAFE -> "扬声器"
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "有线耳机"
            AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE -> "USB 音频"
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET -> "蓝牙通话耳机"
            AudioDeviceInfo.TYPE_HEARING_AID -> "助听设备"
            else -> null
        }
    }
}

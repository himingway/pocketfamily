package com.pocketfamily.nativeapp

import com.pocketfamily.nativecall.VoiceCallSession.Screen

/** Keep the visible screen and the ongoing notification consistent about one-way audio. */
internal fun Screen.voiceFailureText(muted: Boolean): String? = when (this) {
    Screen.RECEIVE_FAILED -> if (muted) "收不到对方声音，麦克风已静音"
        else "收不到对方声音，对方可能仍能听见你"
    Screen.SEND_FAILED -> "语音发送失败，接收仍连接"
    Screen.MEDIA_FAILED -> if (muted) "语音连接异常，麦克风已静音" else "语音连接异常，请静音或挂断后重试"
    else -> null
}

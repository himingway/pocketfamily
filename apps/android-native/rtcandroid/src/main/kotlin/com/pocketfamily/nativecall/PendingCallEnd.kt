package com.pocketfamily.nativecall

import com.pocketfamily.nativecall.SignalingSocket.Command

/**
 * Actor-confined: a successful OkHttp queue operation is not a server acknowledgement.
 * Retry only on a fresh authenticated socket that still describes this exact call.
 */
internal class PendingCallEnd(val id: String, initial: Command) {
    var command = initial
        private set
    private var sentOn: Long? = null

    init { require(initial == Command.HANGUP || initial == Command.CANCEL || initial == Command.REJECT) }

    fun takeIfDue(currentId: String?, ringing: Boolean, online: Boolean, socketEpoch: Long): Command? {
        if (!online || currentId != id) return null
        // A peer may have answered before receiving our cancel; the server then
        // accepts HANGUP, not CANCEL/REJECT. Never downgrade on an old ring echo.
        if (!ringing && command != Command.HANGUP) {
            command = Command.HANGUP
            sentOn = null
        }
        if (sentOn == socketEpoch) return null
        sentOn = socketEpoch
        return command
    }
}

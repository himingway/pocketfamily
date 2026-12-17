package com.pocketfamily.nativecall

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.URI
import java.nio.ByteBuffer
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

/**
 * One local end intent, never a queue or a background worker. The record contains
 * only a timestamp and digest. A fresh authenticated snapshot supplies the actual
 * call ID and phase; no credential, raw identifier or command is stored here.
 */
class VoiceEndJournal(directory: File, origin: URI, role: RtcWire.Role, deviceId: String) {
    private val file = File(directory, NAME)
    private val tmp = File(directory, "$NAME.tmp")
    private val scope = digest((origin.toASCIIString() + "\n" + role.name + "\n" + deviceId).toByteArray())
    private val pairingEpoch = synchronized(lock) { epoch }
    private var checked = false
    private var owned: ByteArray? = null

    /** Called on the signaling actor after capture stops, not on the UI thread. */
    fun remember(id: String, now: Long) = synchronized(lock) {
        if (pairingEpoch != epoch) return@synchronized
        checked = true
        val bytes = encode(id, now)
        owned = bytes
        try {
            FileOutputStream(tmp).use { it.write(bytes); it.fd.sync() }
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } catch (_: IOException) {
            tmp.delete() // Keep the in-memory intent if storage is unavailable.
        }
        Unit
    }

    /** Check only the first authoritative snapshot; never apply a tombstone to a later ring.
     * An outgoing cancellation may have been recorded before a server call ID existed. */
    @JvmOverloads
    fun restore(id: String?, now: Long, attemptId: String? = null): Boolean = synchronized(lock) {
        if (pairingEpoch != epoch || checked) return false
        checked = true
        val bytes = read() ?: return false
        val issued = ByteBuffer.wrap(bytes).long
        if (issued <= 0 || issued > now || now - issued >= TTL ||
            !(matches(id, issued, bytes) || matches(attemptId?.let(::attemptKey), issued, bytes))) {
            file.delete()
            return false
        }
        owned = bytes
        true
    }

    /** A late acknowledgement from a retired service must not delete a newer call's record. */
    fun confirmed() = synchronized(lock) {
        if (pairingEpoch != epoch) return@synchronized
        val expected = owned ?: return@synchronized
        owned = null
        if (read()?.contentEquals(expected) == true) file.delete()
    }

    fun rememberAttempt(id: String, now: Long) = remember(attemptKey(id), now)

    private fun matches(id: String?, now: Long, bytes: ByteArray) =
        id != null && MessageDigest.isEqual(encode(id, now), bytes)

    private fun encode(id: String, now: Long): ByteArray {
        val timestamp = ByteBuffer.allocate(8).putLong(now).array()
        return timestamp + digest(scope + timestamp + id.toByteArray())
    }

    private fun read(): ByteArray? = try {
        if (file.length() == 40L) Files.readAllBytes(file.toPath()).takeIf { it.size == 40 }
        else { file.delete(); null }
    } catch (_: IOException) { null }

    companion object {
        private const val NAME = "pocketfamily-ended.v1"
        private const val TTL = 2 * 60 * 60 * 1000L // Default single-peer room grace.
        private val lock = Any()
        private var epoch = 0L
        private fun digest(input: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(input)
        private fun attemptKey(id: String) = "attempt:$id"

        @JvmStatic fun clear(directory: File) = synchronized(lock) {
            epoch++ // Retire queued writes from the pairing being forgotten.
            File(directory, NAME).delete()
            File(directory, "$NAME.tmp").delete()
            Unit
        }
    }
}

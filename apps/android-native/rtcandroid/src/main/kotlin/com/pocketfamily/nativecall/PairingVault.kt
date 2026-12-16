package com.pocketfamily.nativecall

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.net.URI
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

/** Same v1 Keystore alias, byte layout and atomically stored no-backup file as the Java app. */
class PairingVault(context: Context) {
    private val app = context.applicationContext
    private val file = AtomicFile(File(app.noBackupFilesDir, "pocketfamily-device.v1"))
    private val domain = (app.packageName + ":device-pairing:v1").toByteArray(Charsets.UTF_8)

    @Throws(IOException::class)
    fun load(): DevicePairing? = synchronized(lock) {
        val box = ByteArray(LIMIT)
        try {
            file.openRead().use { input ->
                var n = 0
                while (n < box.size) {
                    val read = input.read(box, n, box.size - n)
                    if (read == -1) break
                    n += read
                }
                if (n < 1 + IV_BYTES + 16 || n == LIMIT || box[0] != VERSION) throw unavailable()
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE, key(false), GCMParameterSpec(128, box, 1, IV_BYTES))
                cipher.updateAAD(domain)
                val plain = cipher.doFinal(box, 1 + IV_BYTES, n - 1 - IV_BYTES)
                try {
                    val data = JSONObject(plain.toString(Charsets.UTF_8))
                    DevicePairing(URI.create(data.getString("origin")),
                        DevicePairing.roleFromWire(data.getString("role")),
                        AuthSession.Tokens(data.getString("device"), data.getString("access"), data.getString("refresh")))
                } finally {
                    plain.fill(0)
                }
            }
        } catch (_: FileNotFoundException) {
            null
        } catch (_: Exception) {
            throw unavailable()
        }
    }

    @Throws(IOException::class)
    fun store(profile: DevicePairing) {
        synchronized(lock) {
            var plain: ByteArray? = null
            var pending: FileOutputStream? = null
            try {
                val role = if (profile.role == RtcWire.Role.DAD) "dad" else "home"
                plain = JSONObject().put("origin", profile.origin.toString()).put("role", role)
                    .put("device", profile.tokens.deviceId()).put("access", profile.tokens.access())
                    .put("refresh", profile.tokens.refresh()).toString().toByteArray(Charsets.UTF_8)
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, key(true))
                cipher.updateAAD(domain)
                val iv = cipher.iv
                val encrypted = cipher.doFinal(plain)
                if (iv.size != IV_BYTES || 1 + iv.size + encrypted.size >= LIMIT) throw unavailable()
                val stream = file.startWrite()
                pending = stream
                stream.write(VERSION.toInt())
                stream.write(iv)
                stream.write(encrypted)
                file.finishWrite(stream)
                pending = null
            } catch (_: Exception) {
                pending?.let { file.failWrite(it) }
                throw unavailable()
            } finally {
                plain?.fill(0)
            }
        }
    }

    /** Local deletion only; server revocation is a separate operation. */
    @Throws(IOException::class)
    fun clear() {
        synchronized(lock) {
            VoiceEndJournal.clear(app.noBackupFilesDir)
            try {
                val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
                if (keyStore.containsAlias(ALIAS)) keyStore.deleteEntry(ALIAS)
                file.delete()
                if (file.baseFile.exists()) throw unavailable()
            } catch (_: Exception) {
                throw unavailable()
            }
        }
    }

    companion object {
        private val lock = Any()
        private const val ALIAS = "PocketFamily.DevicePairing.v1"
        private const val IV_BYTES = 12
        private const val LIMIT = 49152
        private const val VERSION: Byte = 1
        private fun unavailable() = IOException("Local pairing is unavailable")

        private fun key(create: Boolean): SecretKey {
            val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            if (keyStore.containsAlias(ALIAS)) return keyStore.getKey(ALIAS, null) as SecretKey
            if (!create) throw unavailable()
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            generator.init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true).setKeySize(256).build())
            return generator.generateKey()
        }
    }
}

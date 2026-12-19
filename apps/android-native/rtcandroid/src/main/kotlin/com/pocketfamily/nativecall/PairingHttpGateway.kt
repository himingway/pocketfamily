package com.pocketfamily.nativecall

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.URI
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody
import org.json.JSONObject

/** One invite-code POST to the caller-approved HTTPS origin. No redirected or repeated exchange. */
class PairingHttpGateway @JvmOverloads constructor(builder: OkHttpClient.Builder = SharedOkHttp.newBuilder()) {
    private val http = builder.followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).addNetworkInterceptor(OneShotHttp::intercept)
        .callTimeout(10, TimeUnit.SECONDS).build()

    class Rejected internal constructor(@JvmField val status: Int) :
        IOException("Pairing request did not complete ($status)")

    fun pair(origin: URI, code: String?, displayName: String?): CompletionStage<DevicePairing> {
        val result = CompletableFuture<DevicePairing>()
        try {
            RtcWire(origin)
            val invite = code?.trim { it <= ' ' }.orEmpty()
            val name = displayName?.trim { it <= ' ' }.orEmpty().ifEmpty { "PocketFamily Android" }
            if (invite.length !in 4..128 || name.length > 64) throw Rejected(400)
            val payload = JSONObject().put("code", invite).put("displayName", name).toString()
            val request = Request.Builder().url(origin.resolve("/api/auth/pair").toString())
                .header("Accept", "application/json").tag(OneShotHttp::class.java, OneShotHttp())
                .post(payload.toRequestBody(JSON)).build()
            http.newCall(request).enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) { result.completeExceptionally(Rejected(0)) }

                override fun onResponse(call: Call, response: Response) {
                    val pairing = try {
                        response.use { owned ->
                            if (owned.code != 201) throw Rejected(owned.code)
                            val body = owned.body
                            val type = body?.contentType()
                            if (type == null || !type.type.equals("application", true) || !type.subtype.equals("json", true)) {
                                throw Rejected(0)
                            }
                            decode(origin, bounded(body))
                        }
                    } catch (failure: Exception) {
                        result.completeExceptionally(failure as? Rejected ?: Rejected(0))
                        return
                    }
                    result.complete(pairing)
                }
            })
        } catch (failure: Exception) {
            result.completeExceptionally(failure as? Rejected ?: Rejected(0))
        }
        return result
    }

    companion object {
        private const val MAX_FRAME = 32768
        private val JSON = "application/json; charset=utf-8".toMediaType()

        @JvmStatic @Throws(Exception::class)
        fun decode(origin: URI, body: String): DevicePairing {
            val data = JSONObject(body)
            val device = data.getJSONObject("device")
            return DevicePairing(origin, DevicePairing.roleFromWire(device.getString("role")),
                AuthSession.Tokens(device.getString("id"), data.getString("accessToken"), data.getString("refreshToken")))
        }

        private fun bounded(body: ResponseBody?): String {
            if (body == null || body.contentLength() > MAX_FRAME) throw Rejected(0)
            val data = ByteArrayOutputStream()
            val input = body.byteStream()
            val chunk = ByteArray(2048)
            while (true) {
                val n = input.read(chunk)
                if (n == -1) break
                if (n > MAX_FRAME - data.size()) throw Rejected(0)
                data.write(chunk, 0, n)
            }
            return data.toByteArray().toString(Charsets.UTF_8)
        }
    }
}

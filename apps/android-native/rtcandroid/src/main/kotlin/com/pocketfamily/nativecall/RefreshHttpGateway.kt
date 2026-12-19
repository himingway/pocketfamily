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

/** Exactly one refresh POST to the provisioned HTTPS origin. */
class RefreshHttpGateway(origin: URI) : AuthSession.Gateway {
    private val endpoint: URI
    private val http = SharedOkHttp.newBuilder().followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).addNetworkInterceptor(OneShotHttp::intercept)
        .callTimeout(10, TimeUnit.SECONDS).build()

    init {
        RtcWire(origin)
        endpoint = origin.resolve("/api/auth/refresh")
    }

    override fun refresh(refreshToken: String): CompletionStage<AuthSession.Reply> {
        val result = CompletableFuture<AuthSession.Reply>()
        try {
            val payload = JSONObject().put("refreshToken", refreshToken).toString()
            val request = Request.Builder().url(endpoint.toASCIIString())
                .header("Accept", "application/json").tag(OneShotHttp::class.java, OneShotHttp())
                .post(payload.toRequestBody(JSON)).build()
            http.newCall(request).enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) { result.completeExceptionally(unavailable()) }

                override fun onResponse(call: Call, response: Response) {
                    val reply = try {
                        response.use { owned ->
                            if (owned.code != 200) AuthSession.Reply(owned.code, null)
                            else {
                                val data = JSONObject(read(owned.body))
                                AuthSession.Reply(200, AuthSession.Tokens(
                                    data.getJSONObject("device").getString("id"),
                                    data.getString("accessToken"), data.getString("refreshToken")))
                            }
                        }
                    } catch (_: Exception) {
                        result.completeExceptionally(unavailable())
                        return
                    }
                    result.complete(reply)
                }
            })
        } catch (_: Exception) {
            result.completeExceptionally(unavailable())
        }
        return result
    }

    companion object {
        private const val MAX_REPLY = 32768
        private val JSON = "application/json; charset=utf-8".toMediaType()
        private fun unavailable() = IOException("Device refresh unavailable")

        private fun read(body: ResponseBody?): String {
            if (body == null || body.contentLength() > MAX_REPLY) throw unavailable()
            val output = ByteArrayOutputStream()
            val input = body.byteStream()
            val chunk = ByteArray(2048)
            while (true) {
                val n = input.read(chunk)
                if (n == -1) break
                if (n > MAX_REPLY - output.size()) throw unavailable()
                output.write(chunk, 0, n)
            }
            return output.toByteArray().toString(Charsets.UTF_8)
        }
    }
}

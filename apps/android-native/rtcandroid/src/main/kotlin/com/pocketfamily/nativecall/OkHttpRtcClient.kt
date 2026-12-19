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

/** Same-origin, bounded HTTPS dispatcher. No credentials or wire payloads in exceptions. */
class OkHttpRtcClient @JvmOverloads constructor(
    private val origin: URI,
    private val binding: AuthSession.Binding,
    builder: OkHttpClient.Builder = SharedOkHttp.newBuilder(),
) : RtcHttpTransport.Http {
    private val client: OkHttpClient

    init {
        RtcWire(origin)
        client = builder.followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
            .addNetworkInterceptor(OneShotHttp::intercept).callTimeout(10, TimeUnit.SECONDS).build()
    }

    override fun send(method: String, url: URI, headers: Map<String, String>, body: String?): CompletionStage<RtcHttpTransport.Reply> =
        try {
            if (!allowed(method, url)) {
                unavailable()
            } else {
                val snapshot = binding.snapshot()
                dispatch(method, url, headers, body, snapshot).thenCompose { response ->
                    if (response.status != 401) CompletableFuture.completedFuture(response)
                    else binding.refreshAfter401(snapshot).thenCompose {
                        // Never replay mutations; the current controller alone may open a new leg.
                        if (method == "OPTIONS" || method == "DELETE")
                            dispatch(method, url, headers, body, binding.snapshot())
                        else CompletableFuture.completedFuture(response)
                    }
                }
            }
        } catch (_: RuntimeException) {
            unavailable()
        }

    private fun allowed(method: String, url: URI): Boolean {
        val auth = url.rawAuthority ?: return false
        val path = url.rawPath ?: return false
        if (!"https".equals(url.scheme, ignoreCase = true) || !origin.host.equals(url.host, ignoreCase = true) ||
            port(origin) != port(url) || url.rawUserInfo != null || url.rawQuery != null ||
            url.rawFragment != null || '%' in auth || auth.endsWith(":")
        ) return false
        return when (method) {
            "OPTIONS", "POST" -> endpointPattern.matches(path)
            "PATCH", "DELETE" -> sessionPattern.matches(path)
            else -> false
        }
    }

    private fun dispatch(
        method: String,
        url: URI,
        headers: Map<String, String>,
        body: String?,
        snapshot: AuthSession.Snapshot,
    ): CompletionStage<RtcHttpTransport.Reply> {
        val result = CompletableFuture<RtcHttpTransport.Reply>()
        try {
            val request = Request.Builder().url(url.toASCIIString())
                .header("Authorization", "Bearer " + snapshot.bearer())
                .tag(OneShotHttp::class.java, OneShotHttp())
            for ((name, value) in headers) {
                if ("Content-Type".equals(name, true) || "Accept".equals(name, true) || "If-Match".equals(name, true) ||
                    (RtcWire.CAMERA_CALL_ID.equals(name, true) && (method == "OPTIONS" || method == "POST") &&
                        cameraPattern.matches(url.rawPath) && opaqueId.matches(value))
                ) request.header(name, value)
            }
            val payload = body?.toRequestBody(headers["Content-Type"]?.toMediaType())
            client.newCall(request.method(method, payload).build()).enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    result.completeExceptionally(IOException("RTC HTTP unavailable"))
                }

                override fun onResponse(call: Call, response: Response) {
                    val reply = try {
                        response.use { owned ->
                            // Preserve the session Location even when SDP body cannot be read.
                            val text = if (owned.code == 201) {
                                try { readAnswer(owned.body) } catch (_: IOException) { null }
                            } else null
                            RtcHttpTransport.Reply(owned.code, owned.header("Content-Type"), owned.header("Location"),
                                owned.header("ETag"), owned.headers("Link"), text,
                                owned.code == 404 && cameraPattern.matches(url.rawPath) && isUnconfigured(owned))
                        }
                    } catch (_: RuntimeException) {
                        result.completeExceptionally(IOException("RTC HTTP response unavailable"))
                        return
                    }
                    result.complete(reply)
                }
            })
        } catch (_: RuntimeException) {
            result.completeExceptionally(IOException("RTC HTTP unavailable"))
        }
        return result
    }

    companion object {
        private const val MAX_ANSWER_BYTES = 1024 * 1024
        private val endpointPattern = Regex("/api/rtc/(whip/(call|camera)/(dad|home)|whep/((call|camera)/(dad|home)|live/pocket4))")
        private val sessionPattern = Regex("/api/rtc/sessions/[A-Za-z0-9_-]{1,128}")
        private val cameraPattern = Regex("/api/rtc/(whip|whep)/camera/(dad|home)")
        private val opaqueId = Regex("[A-Za-z0-9_-]{1,128}")

        private fun readAnswer(body: ResponseBody?): String? = readBounded(body, MAX_ANSWER_BYTES)

        private fun isUnconfigured(response: Response): Boolean {
            if (response.body?.contentType()?.subtype != "json") return false
            return try {
                val text = readBounded(response.body, 512) ?: return false
                JSONObject(text).optString("error") == "Camera stream is not configured"
            } catch (_: Exception) { false }
        }

        private fun readBounded(body: ResponseBody?, maxBytes: Int): String? {
            if (body == null || body.contentLength() > maxBytes) return null
            val input = body.byteStream()
            val chunk = ByteArray(8192)
            val buffer = ByteArrayOutputStream()
            while (true) {
                val n = input.read(chunk)
                if (n == -1) break
                if (n > maxBytes - buffer.size()) return null
                buffer.write(chunk, 0, n)
            }
            return buffer.toByteArray().toString(Charsets.UTF_8)
        }

        private fun port(uri: URI): Int = if (uri.port == -1) 443 else uri.port
        private fun <T> unavailable(): CompletionStage<T> =
            CompletableFuture<T>().also { it.completeExceptionally(IOException("RTC HTTP unavailable")) }
    }
}

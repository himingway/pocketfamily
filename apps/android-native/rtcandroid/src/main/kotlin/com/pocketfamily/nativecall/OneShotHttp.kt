package com.pocketfamily.nativecall

import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import okhttp3.Interceptor
import okhttp3.Response

/** Blocks an attempted second network exchange, even when the HTTP stack initiates it. */
internal class OneShotHttp {
    private val used = AtomicBoolean()

    companion object {
        @JvmStatic
        @Throws(IOException::class)
        fun intercept(chain: Interceptor.Chain): Response {
            val request = chain.request()
            val guard = request.tag(OneShotHttp::class.java)
            if (guard == null || !guard.used.compareAndSet(false, true)) {
                throw IOException("HTTP exchange not replayed")
            }
            return chain.proceed(request)
        }
    }
}

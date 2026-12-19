package com.pocketfamily.nativecall

import okhttp3.OkHttpClient

/** Process-shared OkHttp connection pool & dispatcher base for derived clients. */
internal object SharedOkHttp {
    private val base = OkHttpClient()

    fun newBuilder(): OkHttpClient.Builder = base.newBuilder()
}

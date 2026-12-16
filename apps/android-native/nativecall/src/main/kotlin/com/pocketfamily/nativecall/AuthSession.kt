package com.pocketfamily.nativecall

import java.io.IOException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage

/** Process-local immutable device binding and single-flight token refresh. */
class AuthSession @JvmOverloads constructor(
    private val gateway: Gateway,
    private val persistence: Persistence? = null,
) {
    enum class Failure { SIGNED_OUT, REVOKED, TEMPORARY }

    class Unavailable internal constructor(private val failure: Failure) :
        RuntimeException("Auth unavailable: $failure") {
        fun failure(): Failure = failure
    }

    class Tokens(deviceId: String?, access: String?, refresh: String?) {
        private val device = validate(deviceId)
        private val bearer = validate(access)
        private val rotation = validate(refresh)

        fun deviceId(): String = device
        fun access(): String = bearer
        fun refresh(): String = rotation

        private fun validate(token: String?): String {
            require(token != null && token.isNotEmpty() && token.length <= 8192 &&
                token.none { it.code <= 32 || it.code >= 127 }
            ) { "Invalid credential field" }
            return token
        }
    }

    fun interface Gateway {
        /** Call the HTTPS refresh endpoint without following redirects or logging secrets. */
        fun refresh(refreshToken: String): CompletionStage<Reply>
    }

    class Reply(@get:JvmSynthetic internal val status: Int, @get:JvmSynthetic internal val tokens: Tokens?)

    inner class Binding internal constructor() {
        fun snapshot(): Snapshot = read(this)
        fun refreshAfter401(rejected: Snapshot?): CompletionStage<Snapshot> = refreshCurrent(this, rejected)
    }

    class Snapshot internal constructor(
        @get:JvmSynthetic internal val owner: Binding,
        @get:JvmSynthetic internal val tokens: Tokens,
    ) {
        fun deviceId(): String = tokens.deviceId()
        fun bearer(): String = tokens.access()
    }

    private class Refresh(val started: Snapshot) {
        val result = CompletableFuture<Snapshot>()
    }

    interface Persistence {
        @Throws(IOException::class)
        fun save(tokens: Tokens)

        @Throws(IOException::class)
        fun clear()
    }

    private var active: Snapshot? = null
    private var inflight: Refresh? = null

    fun replace(tokens: Tokens): Binding {
        val binding = Binding()
        val obsolete = synchronized(this) {
            val previous = inflight
            inflight = null
            active = Snapshot(binding, tokens)
            previous
        }
        obsolete?.result?.completeExceptionally(Unavailable(Failure.SIGNED_OUT))
        return binding
    }

    /** A stale handle must not sign out a more recent pairing. */
    fun retire(binding: Binding?) {
        val obsolete = synchronized(this) {
            val current = active ?: return
            if (current.owner !== binding) return
            active = null
            val previous = inflight
            inflight = null
            previous
        }
        obsolete?.result?.completeExceptionally(Unavailable(Failure.SIGNED_OUT))
    }

    @Synchronized
    private fun read(binding: Binding): Snapshot {
        val current = active
        if (current == null || current.owner !== binding) throw Unavailable(Failure.SIGNED_OUT)
        return current
    }

    private fun refreshCurrent(binding: Binding, rejected: Snapshot?): CompletionStage<Snapshot> {
        val operation = synchronized(this) {
            val current = active
            if (current == null || current.owner !== binding || rejected == null || rejected.owner !== binding) {
                return exceptional(Failure.SIGNED_OUT)
            }
            if (current !== rejected) return CompletableFuture.completedFuture(current)
            inflight?.let { return view(it) }
            Refresh(current).also { inflight = it }
        }

        // Network invocation stays outside the lock. Only its own binding can accept a late answer.
        try {
            gateway.refresh(operation.started.tokens.refresh())
                .whenComplete { reply, failure -> settle(operation, reply, failure != null) }
        } catch (_: RuntimeException) {
            settle(operation, null, true)
        }
        return view(operation)
    }

    private fun settle(operation: Refresh, reply: Reply?, networkError: Boolean) {
        val (next, error) = synchronized(this) {
            if (inflight !== operation || active !== operation.started) return
            inflight = null
            val current = operation.started
            when {
                !networkError && reply != null && (reply.status == 401 || reply.status == 403) -> {
                    active = null
                    clearPersisted()
                    null to Failure.REVOKED
                }
                !networkError && reply != null && reply.status == 200 && reply.tokens != null &&
                    current.tokens.deviceId() == reply.tokens.deviceId() -> {
                    val stored = try {
                        persistence?.save(reply.tokens)
                        Snapshot(current.owner, reply.tokens)
                    } catch (_: IOException) {
                        clearPersisted()
                        null
                    } catch (_: RuntimeException) {
                        clearPersisted()
                        null
                    }
                    active = stored
                    stored to if (stored == null) Failure.SIGNED_OUT else null
                }
                else -> null to Failure.TEMPORARY
            }
        }
        if (error == null) operation.result.complete(requireNotNull(next))
        else operation.result.completeExceptionally(Unavailable(error))
    }

    private fun clearPersisted() {
        try {
            persistence?.clear()
        } catch (_: IOException) {
            // In-memory authorization is already retired.
        } catch (_: RuntimeException) {
            // In-memory authorization is already retired.
        }
    }

    private fun view(operation: Refresh): CompletionStage<Snapshot> =
        operation.result.thenApply { snapshot -> snapshot }

    private fun exceptional(failure: Failure): CompletionStage<Snapshot> =
        CompletableFuture<Snapshot>().also { it.completeExceptionally(Unavailable(failure)) }
}

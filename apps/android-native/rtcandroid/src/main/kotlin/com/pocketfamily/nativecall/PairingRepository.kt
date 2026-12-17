package com.pocketfamily.nativecall

import android.content.Context
import java.io.IOException
import java.net.URI
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.Executor
import java.util.concurrent.Executors

/**
 * Ownership of one device pairing follows the app process, not the life of a screen or bound
 * service. In particular, the server may have already consumed an invite or rotated a token
 * when the user presses Home. The response must still reach the vault.
 */
class PairingRepository internal constructor(
    private val store: Store,
    private val pair: Exchange,
    private val refresh: Refresh,
    private val io: Executor,
) {
    internal interface Store {
        fun load(): DevicePairing?
        fun save(device: DevicePairing, newPairing: Boolean)
        fun clear()
    }

    internal fun interface Exchange {
        fun start(origin: URI, invite: String): CompletionStage<DevicePairing>
    }

    internal fun interface Refresh {
        fun at(origin: URI): AuthSession.Gateway
    }

    class Credentials internal constructor(
        val device: DevicePairing,
        val binding: AuthSession.Binding,
        internal val session: AuthSession,
    )

    private val lock = Any()
    private var loaded = false
    private var active: Credentials? = null
    private var operation: CompletableFuture<Credentials?>? = null
    private var epoch = 0L

    fun current(): CompletionStage<Credentials?> = synchronized(lock) {
        operation?.let { return view(it) }
        if (loaded) return CompletableFuture.completedFuture(active)
        val result = begin()
        io.execute {
            val loadedDevice = runCatching { store.load() }
            val saved = synchronized(lock) {
                loaded = true
                runCatching { loadedDevice.getOrThrow()?.let { bind(it, ++epoch) } }.also { active = it.getOrNull() }
            }
            complete(result, saved)
        }
        view(result)
    }

    fun pair(origin: URI, invite: String): CompletionStage<Credentials?> {
        val result = synchronized(lock) {
            if (!loaded || operation != null || active != null) return busy()
            begin()
        }
        try {
            pair.start(origin, invite).whenComplete { created, failure ->
                io.execute {
                    val saved = synchronized(lock) {
                        runCatching {
                            if (failure != null) throw failure
                            val device = requireNotNull(created)
                            store.save(device, true)
                            bind(device, ++epoch)
                        }.also { active = it.getOrNull() }
                    }
                    complete(result, saved)
                }
            }
        } catch (failure: RuntimeException) {
            complete(result, Result.failure(failure))
        }
        return view(result)
    }

    /** Only forgetting or explicitly replacing a pairing retires its authorization. */
    fun forget(expected: Credentials): CompletionStage<Credentials?> {
        val result = synchronized(lock) {
            if (operation != null) return busy()
            // A revocation may have already cleared this exact credential.
            if (active == null) return CompletableFuture.completedFuture(null)
            if (active !== expected) return busy()
            epoch++
            active = null
            begin()
        }
        io.execute {
            // AuthSession may call back into the repository. Don't hold the repository lock here.
            expected.session.retire(expected.binding)
            complete(result, runCatching { store.clear(); null })
        }
        return view(result)
    }

    private fun bind(device: DevicePairing, owner: Long): Credentials {
        val auth = AuthSession(refresh.at(device.origin), object : AuthSession.Persistence {
            override fun save(tokens: AuthSession.Tokens) {
                synchronized(lock) {
                    if (epoch != owner) throw IOException("Pairing changed")
                    store.save(DevicePairing(device.origin, device.role, tokens), false)
                }
            }

            override fun clear() {
                synchronized(lock) {
                    if (epoch == owner) {
                        store.clear()
                        active = null
                        epoch++
                    }
                }
            }
        })
        return Credentials(device, auth.replace(device.tokens), auth)
    }

    private fun begin() = CompletableFuture<Credentials?>().also { operation = it }

    private fun complete(result: CompletableFuture<Credentials?>, value: Result<Credentials?>) {
        synchronized(lock) { if (operation === result) operation = null }
        value.fold(result::complete, result::completeExceptionally)
    }

    // A departing caller can't cancel the shared operation.
    private fun view(result: CompletableFuture<Credentials?>): CompletionStage<Credentials?> =
        result.thenApply { it }

    private fun busy(): CompletionStage<Credentials?> =
        CompletableFuture<Credentials?>().also {
            it.completeExceptionally(IllegalStateException("Pairing operation no longer applies"))
        }

    companion object {
        @Volatile private var instance: PairingRepository? = null

        fun process(context: Context): PairingRepository = instance ?: synchronized(this) {
            instance ?: run {
                val app = context.applicationContext
                val vault = PairingVault(app)
                val gateway = PairingHttpGateway()
                PairingRepository(object : Store {
                    override fun load() = vault.load()
                    override fun save(device: DevicePairing, newPairing: Boolean) {
                        vault.store(device)
                        if (newPairing) VoiceEndJournal.clear(app.noBackupFilesDir)
                    }
                    override fun clear() = vault.clear()
                }, Exchange { origin, invite -> gateway.pair(origin, invite, "PocketFamily Android") },
                    Refresh { origin -> RefreshHttpGateway(origin) },
                    Executors.newSingleThreadExecutor()).also { instance = it }
            }
        }
    }
}

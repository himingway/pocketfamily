package com.pocketfamily.nativecall;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Disposable emulator only. Interrupt the app's TCP paths (HTTPS and WSS) without
 * decrypting traffic, pausing the remote fixture or changing MediaMTX UDP.
 */
final class AppSignalGate implements AutoCloseable {
    private final ServerSocket listener = new ServerSocket();
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private final Set<Socket> sockets = new HashSet<>();
    private boolean paused;

    AppSignalGate() throws IOException {
        listener.bind(new InetSocketAddress("127.0.0.1", 0));
        workers.execute(this::accept);
    }

    URI origin() { return URI.create("https://127.0.0.1:" + listener.getLocalPort()); }

    synchronized void pause() {
        paused = true;
        sockets.forEach(AppSignalGate::closeSocket);
        sockets.clear();
    }

    synchronized void resume() { paused = false; }

    private void accept() {
        while (!listener.isClosed()) {
            Socket local;
            try { local = listener.accept(); }
            catch (IOException stop) { return; }
            var peer = new Socket();
            try {
                synchronized (this) {
                    if (paused || listener.isClosed()) {
                        closeSocket(local);
                        closeSocket(peer);
                        continue;
                    }
                    sockets.add(local);
                    sockets.add(peer);
                }
                peer.connect(new InetSocketAddress("127.0.0.1", 18443), 2000);
                workers.execute(() -> relay(local, peer));
                workers.execute(() -> relay(peer, local));
            } catch (IOException | java.util.concurrent.RejectedExecutionException ignored) {
                release(local, peer);
            }
        }
    }

    private void relay(Socket from, Socket to) {
        try { from.getInputStream().transferTo(to.getOutputStream()); }
        catch (IOException ignored) { /* Expected when the gate or either peer closes. */ }
        finally { release(from, to); }
    }

    private synchronized void release(Socket a, Socket b) {
        sockets.remove(a);
        sockets.remove(b);
        closeSocket(a);
        closeSocket(b);
    }

    private static void closeSocket(Socket socket) {
        try { socket.close(); } catch (IOException ignored) { }
    }

    @Override public void close() throws IOException {
        listener.close();
        pause();
        workers.shutdownNow();
    }
}

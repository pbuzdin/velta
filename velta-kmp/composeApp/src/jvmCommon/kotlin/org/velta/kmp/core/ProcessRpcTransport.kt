package org.velta.kmp.core

import kotlin.concurrent.thread

/** stdio transport over a spawned `deltachat-rpc-server` process (JVM targets). */
class ProcessRpcTransport(private val process: Process) : RpcTransport {

    private val stdin = process.outputStream

    override fun start(onLine: (String) -> Unit, onExit: () -> Unit) {
        // Never let stderr sit unread: the OS pipe buffer (~4 KB on Windows)
        // fills with shim eprintln! output and blocks the sidecar mid-RPC.
        thread(name = "rpc-stderr", isDaemon = true) {
            try {
                val reader = process.errorStream.bufferedReader()
                while (true) {
                    val line = reader.readLine() ?: break
                    println("velta-kmp: sidecar stderr: $line")
                }
            } catch (_: Throwable) {
            }
        }
        thread(name = "rpc-stdout", isDaemon = true) {
            try {
                val reader = process.inputStream.bufferedReader()
                while (true) {
                    val line = reader.readLine() ?: break
                    onLine(line)
                }
                onExit()
            } catch (t: Throwable) {
                onExit()
            }
        }
    }

    override fun send(line: String) {
        synchronized(stdin) {
            stdin.write((line + "\n").toByteArray(Charsets.UTF_8))
            stdin.flush()
        }
    }

    override fun close() {
        try {
            stdin.close()
        } catch (_: Throwable) {
        }
        process.destroy()
    }
}

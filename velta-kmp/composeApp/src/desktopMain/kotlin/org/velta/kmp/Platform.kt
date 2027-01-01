package org.velta.kmp

import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.ProcessRpcTransport
import org.velta.kmp.core.RpcTransport
import java.io.File

/**
 * Desktop platform: accounts under `~/.velta-kmp/accounts`; the sidecar binary
 * is resolved by [rpcServerCommand].
 */
class DesktopCorePlatform : CorePlatform {

    private val prefs = java.util.prefs.Preferences.userNodeForPackage(DesktopCorePlatform::class.java)

    override fun accountsDir(): String =
        File(System.getProperty("user.home"), ".velta-kmp/accounts")
            .apply { mkdirs() }
            .absolutePath

    override fun poolNetworkAvailableHint(): Boolean? = try {
        val ifs = java.net.NetworkInterface.getNetworkInterfaces()
        if (ifs == null) {
            null
        } else {
            var anyUp = false
            while (!anyUp && ifs.hasMoreElements()) {
                val ni = ifs.nextElement()
                if (ni.isUp && !ni.isLoopback && ni.inetAddresses.hasMoreElements()) anyUp = true
            }
            anyUp
        }
    } catch (_: Exception) {
        null
    }

    // App-level settings (#321 step 5): java.util.prefs mirrors the web's
    // localStorage keys (dw-theme, velta-amoled, velta-accent, velta-lang).
    override fun pref(key: String): String? = prefs.get(key, null)

    override fun setPref(key: String, value: String?) {
        if (value == null) prefs.remove(key) else prefs.put(key, value)
    }

    override fun setPrefs(updates: Map<String, String?>): Boolean = try {
        for ((key, value) in updates) {
            if (value == null) prefs.remove(key) else prefs.put(key, value)
        }
        prefs.flush()
        true
    } catch (_: Exception) {
        false
    }

    override fun spawnRpcServer(accountsDir: String): RpcTransport? {
        val windows = System.getProperty("os.name").lowercase().contains("windows")
        val command = rpcServerCommand(
            System.getenv("VELTA_KMP_RPC_SERVER"),
            System.getProperty("compose.application.resources.dir"),
            windows,
            File("bin"),
        )

        return try {
            val process = ProcessBuilder(command)
                .apply {
                    environment()["VELTA_ACCOUNTS_DIR"] = accountsDir
                    environment()["DC_ACCOUNTS_PATH"] = accountsDir
                    redirectErrorStream(false)
                }
                .start()
            ProcessRpcTransport(process)
        } catch (t: Throwable) {
            println("velta-kmp: failed to spawn '$command': $t")
            null
        }
    }

    override fun connectHint(): String =
        "no velta-rpc-server binary found (set VELTA_KMP_RPC_SERVER)"
}

/** First existing file wins: env path, Compose app resources, `bin/`, then
 *  the `velta-rpc-server` name on PATH. The old `deltachat-rpc-server` name
 *  is still accepted in each directory. */
internal fun rpcServerCommand(
    envPath: String?,
    resourcesDir: String?,
    windows: Boolean,
    binDir: File,
): String {
    val names = if (windows) {
        listOf("velta-rpc-server.exe", "deltachat-rpc-server.exe")
    } else {
        listOf("velta-rpc-server", "deltachat-rpc-server")
    }
    val files = ArrayList<File>()
    if (!envPath.isNullOrBlank()) files.add(File(envPath))
    if (!resourcesDir.isNullOrBlank()) names.forEach { files.add(File(resourcesDir, it)) }
    names.forEach { files.add(File(binDir, it)) }
    return files.firstOrNull { it.isFile }?.absolutePath ?: names.first()
}

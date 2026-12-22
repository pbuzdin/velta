package org.velta.kmp

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals

/** Packaged previews carry velta-rpc-server; a dev tree may still point at the old name. */
class RpcServerLookupTest {

    @Test
    fun veltaBinaryInResourcesBeatsTheOldNameAndEnvBeatsBoth() {
        val root = File("build/rpc-lookup-test").apply { deleteRecursively(); mkdirs() }
        val resources = File(root, "resources").apply { mkdirs() }
        val bin = File(root, "bin").apply { mkdirs() }
        File(resources, "deltachat-rpc-server").writeText("old")
        File(resources, "velta-rpc-server").writeText("new")
        File(bin, "velta-rpc-server").writeText("bin")
        assertEquals(
            File(resources, "velta-rpc-server").absolutePath,
            rpcServerCommand(null, resources.absolutePath, windows = false, binDir = bin),
        )
        val env = File(root, "from-env").apply { writeText("env") }
        assertEquals(
            env.absolutePath,
            rpcServerCommand(env.absolutePath, resources.absolutePath, windows = false, binDir = bin),
        )
        val empty = File(root, "empty-bin").apply { mkdirs() }
        assertEquals("velta-rpc-server", rpcServerCommand(null, null, windows = false, binDir = empty))
        assertEquals("velta-rpc-server.exe", rpcServerCommand(null, null, windows = true, binDir = empty))
    }
}

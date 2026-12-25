package org.velta.kmp

import java.io.File
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Core 2.73.0 removed get_chat_securejoin_qr_code_svg (and get_backup_qr_svg).
 * VeltaCore still called the SVG invite method, so "Your QR code" failed with
 * Method not found. Guard the method names VeltaCore sends against api.rs.
 */
class RpcMethodsExistTest {
    private fun repoRoot(): File {
        var dir = File(System.getProperty("user.dir")).absoluteFile
        repeat(6) {
            if (File(dir, "core/deltachat-jsonrpc/src/api.rs").isFile) return dir
            dir = dir.parentFile ?: return@repeat
        }
        error("core/deltachat-jsonrpc/src/api.rs not found from ${System.getProperty("user.dir")}")
    }

    private fun coreMethods(api: String): Set<String> =
        Regex("""\n\s+(?:pub )?(?:async )?fn (\w+)\s*\(""")
            .findAll(api)
            .map { it.groupValues[1] }
            .filterNot { it.startsWith("inner_") }
            .toSet()

    @Test
    fun inviteQrUsesSecurejoinTextMethod() {
        val root = repoRoot()
        val api = File(root, "core/deltachat-jsonrpc/src/api.rs").readText()
        val core = File(root, "velta-kmp/composeApp/src/commonMain/kotlin/org/velta/kmp/core/VeltaCore.kt").readText()
        val methods = coreMethods(api)
        assertTrue("get_chat_securejoin_qr_code" in methods)
        assertFalse("get_chat_securejoin_qr_code_svg" in methods)
        assertTrue(core.contains("\"get_chat_securejoin_qr_code\""))
        assertFalse(Regex("""client\.call\(\s*"get_chat_securejoin_qr_code_svg"""").containsMatchIn(core))

        val called = Regex("""client\.call\(\s*"([a-z][a-z0-9_]*)"""")
            .findAll(core)
            .map { it.groupValues[1] }
            .toSet()
        assertTrue(called.size > 20, "parsed too few calls: ${called.size}")
        // Archived admin-group RPC, only reached when ADMIN_GROUPS_ENABLED.
        val disabled = setOf("create_group_with_admin")
        val missing = called.filter { it !in methods && it !in disabled }.sorted()
        assertTrue(missing.isEmpty(), "VeltaCore calls methods the core does not have: $missing")
    }
}

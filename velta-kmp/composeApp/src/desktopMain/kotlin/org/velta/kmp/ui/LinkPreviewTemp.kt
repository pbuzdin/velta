package org.velta.kmp.ui

/** The user's temp dir, as before; null when the JVM has none. */
internal actual fun previewTempDir(): java.io.File? =
    System.getProperty("java.io.tmpdir")?.let { java.io.File(it, "velta-link-preview") }

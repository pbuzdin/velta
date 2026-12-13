package org.velta.kmp.ui

import java.io.File

/** App-private scratch for baked link-preview cards; set by VeltaApplication
 *  (cacheDir/link-preview). `java.io.tmpdir` is not a place an app can write. */
internal object LinkPreviewScratch {
    @Volatile var dir: File? = null
}

internal actual fun previewTempDir(): File? = LinkPreviewScratch.dir

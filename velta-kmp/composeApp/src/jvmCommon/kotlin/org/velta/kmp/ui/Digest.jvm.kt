package org.velta.kmp.ui

import java.security.MessageDigest

internal actual fun digestBytes(algorithm: String, data: ByteArray): ByteArray =
    MessageDigest.getInstance(algorithm).digest(data)

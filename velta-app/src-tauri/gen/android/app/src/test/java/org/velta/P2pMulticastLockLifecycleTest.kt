package org.velta

import org.junit.Assert.assertEquals
import org.junit.Test

class P2pMulticastLockLifecycleTest {
    @Test
    fun `acquire and release are idempotent`() {
        var acquired = 0
        var released = 0
        val lifecycle = P2pMulticastLockLifecycle()

        lifecycle.acquire {
            acquired++
            { released++ }
        }
        lifecycle.acquire {
            acquired++
            { released++ }
        }
        lifecycle.release()
        lifecycle.release()

        assertEquals(1, acquired)
        assertEquals(1, released)
    }

    @Test
    fun `lock can be reacquired after release`() {
        var acquired = 0
        val lifecycle = P2pMulticastLockLifecycle()

        lifecycle.acquire {
            acquired++
            {}
        }
        lifecycle.release()
        lifecycle.acquire {
            acquired++
            {}
        }

        assertEquals(2, acquired)
    }

    @Test
    fun `missing lock can be retried`() {
        var attempts = 0
        val lifecycle = P2pMulticastLockLifecycle()

        lifecycle.acquire {
            attempts++
            null
        }
        lifecycle.acquire {
            attempts++
            {}
        }

        assertEquals(2, attempts)
    }
}

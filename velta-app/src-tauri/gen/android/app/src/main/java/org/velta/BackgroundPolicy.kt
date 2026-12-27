package org.velta

object BackgroundPolicy {
    const val PUSH_FRESH_MS = 6 * 60 * 60 * 1000L

    fun fallbackEnabled(
        backgroundConnection: Boolean,
        selectedDistributor: String?,
        optedOut: Boolean,
        lastEndpoint: Long,
        lastPush: Long,
        registrationFailed: Boolean,
        now: Long = System.currentTimeMillis(),
    ): Boolean = backgroundConnection && !pushHealthy(
        selectedDistributor,
        optedOut,
        lastEndpoint,
        lastPush,
        registrationFailed,
        now,
    )

    fun pushWakeEnabled(
        selectedDistributor: String?,
        optedOut: Boolean,
    ): Boolean = !optedOut && !selectedDistributor.isNullOrEmpty()

    fun pushHealthy(
        selectedDistributor: String?,
        optedOut: Boolean,
        lastEndpoint: Long,
        lastPush: Long,
        registrationFailed: Boolean,
        now: Long,
    ): Boolean {
        if (optedOut || selectedDistributor.isNullOrEmpty() || registrationFailed || lastEndpoint <= 0 || lastPush <= 0) {
            return false
        }
        // Freshness is last completed push fetch: an endpoint receipt alone
        // never disarms the fallback when no push has actually fetched.
        val age = now - lastPush
        return age in 0 until PUSH_FRESH_MS
    }
}

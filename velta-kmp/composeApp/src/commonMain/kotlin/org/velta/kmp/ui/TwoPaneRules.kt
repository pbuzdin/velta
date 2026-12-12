package org.velta.kmp.ui

import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.coerceIn
import androidx.compose.ui.unit.dp

/**
 * Two-pane chat layout (persistent chat list sidebar + chat pane) — the
 * tablet port of Velta stable's breakpoint move (#801, web 821 → 721):
 * at ≥721dp the chat list sits beside the open chat like desktop, below
 * it the phone overlay (full-screen list, chat slides over) stays.
 */
fun isTwoPane(maxWidth: Dp): Boolean = maxWidth >= 721.dp

/**
 * The sidebar width in two-pane mode: the web sidebar clamp
 * (app/css/main.css .sidebar — clamp(300px, 33vw, 420px)); the same
 * formula the AppMenu drawer panel already uses.
 */
fun chatSidebarWidth(maxWidth: Dp): Dp = (maxWidth * 0.33f).coerceIn(300.dp, 420.dp)

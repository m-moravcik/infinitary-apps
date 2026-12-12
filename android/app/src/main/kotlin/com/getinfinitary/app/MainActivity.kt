package com.getinfinitary.app

import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Bundle
import android.graphics.Color as AndroidColor
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId

/** The one window: joining, Home or the removed screen, as PhoneHome says. */
class MainActivity : ComponentActivity() {
    private val home get() = (application as PhoneApp).home
    private val network = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) { runOnUiThread { home.networkChanged() } }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) intent?.let(::read)
        setContent {
            val appearance = (application as PhoneApp).appearance
            PhoneLook(appearance = appearance) {
                // The system bars' icons follow the look on screen, not only the system's own setting.
                val dark = LocalDark.current
                LaunchedEffect(dark) {
                    val bars = if (dark) SystemBarStyle.dark(AndroidColor.TRANSPARENT)
                        else SystemBarStyle.light(AndroidColor.TRANSPARENT, AndroidColor.TRANSPARENT)
                    enableEdgeToEdge(bars, bars)
                }
                // Tailscale's sign-in opens in a Custom Tab over this window, so returning from it shows the app again.
                LaunchedEffect(home) {
                    home.signIn.collect { url ->
                        runCatching { CustomTabsIntent.Builder().build().launchUrl(this@MainActivity, Uri.parse(url)) }
                    }
                }
                val screen by home.screen.collectAsState()
                val kept by home.kept.collectAsState()
                val pins = kept.all.map { it.pin }.toSet()
                // Own themes from a computer that was left or forgotten leave Yours with it.
                LaunchedEffect(pins) { appearance.kept(pins) }
                // Each kept computer keeps its own place: its tab, open record, sheet and message draft wait while
                // another shows, and go with it once it is left or forgotten.
                val places = rememberSaveableStateHolder()
                var before by remember { mutableStateOf(pins) }
                LaunchedEffect(pins) {
                    (before - pins).forEach(places::removeState)
                    before = pins
                }
                // The tags are the names the emulator journeys find the screens' parts by (UiAutomator reads them as resource ids).
                Box(Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }) {
                    when (val shown = screen) {
                        PhoneHome.Screen.Join -> JoinScreen(home)
                        is PhoneHome.Screen.Joined -> if (shown.session.isSample) {
                            PhoneWorkspace(home, shown.session, appearance)
                        } else {
                            val pin = shown.session.mac.value.pin
                            key(pin) { places.SaveableStateProvider(pin) { PhoneWorkspace(home, shown.session, appearance) } }
                        }
                        PhoneHome.Screen.Removed -> RemovedScreen(home)
                    }
                }
            }
        }
    }

    @Deprecated("The card file viewer is started by request code so a card that goes can finish it")
    @Suppress("DEPRECATION")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == CardFileViewer.REQUEST) CardFileViewer.returned()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        read(intent)
    }

    /** An infinitary://join link opened from outside the app waits for the person's Join like a scanned one. */
    private fun read(intent: Intent) {
        val link = intent.data ?: return
        if (intent.action == Intent.ACTION_VIEW && link.scheme == "infinitary") home.offer(link.toString())
    }

    override fun onStart() {
        super.onStart()
        home.front()
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network)
    }

    override fun onStop() {
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network)
        home.back()
        super.onStop()
    }
}

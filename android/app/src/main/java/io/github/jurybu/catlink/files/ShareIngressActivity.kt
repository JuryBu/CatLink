package io.github.jurybu.catlink.files

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.MainActivity

/**
 * Lightweight translucent trampolining Activity that receives Android system Share intents
 * (`ACTION_SEND` / `ACTION_SEND_MULTIPLE`).
 *
 * Why a dedicated trampoline instead of putting share intent-filters on `MainActivity`:
 * 1. Third-party apps (gallery, browsers, CatCloud, file managers) usually launch `ACTION_SEND`
 *    inside their own task stack without `FLAG_ACTIVITY_NEW_TASK`. A `singleTop` `MainActivity`
 *    would spawn a duplicate WebView instance inside the caller's task.
 * 2. Opening `ParcelFileDescriptor` handles synchronously here captures the temporary
 *    `FLAG_GRANT_READ_URI_PERMISSION` grant immediately, then hands control to the single
 *    `MainActivity` task via `FLAG_ACTIVITY_NEW_TASK | FLAG_ACTIVITY_SINGLE_TOP | FLAG_ACTIVITY_CLEAR_TOP`
 *    and finishes immediately (`noHistory=true`, `excludeFromRecents=true`).
 * 3. `MainActivity`'s own `Intent` never retains a sticky `ACTION_SEND`, preventing duplicate
 *    share popups across configuration changes or process recreation.
 */
class ShareIngressActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        CatLinkDiagLogger.init(this)
        val accepted = IncomingShareManager.handleIncomingIntent(this, intent)
        val launchMain = Intent(this, MainActivity::class.java).apply {
            addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP
            )
            if (accepted) {
                putExtra(MainActivity.EXTRA_FROM_SHARE_INGRESS, true)
            }
        }
        try {
            startActivity(launchMain)
        } catch (t: Throwable) {
            CatLinkDiagLogger.log(
                "WARN",
                "ShareIn",
                "Failed to launch MainActivity from ShareIngressActivity: ${t.javaClass.simpleName}: ${t.message}"
            )
        }
        finish()
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
    }
}

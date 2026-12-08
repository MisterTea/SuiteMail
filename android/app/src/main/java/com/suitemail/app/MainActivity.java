package com.suitemail.app;

import android.os.Bundle;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

public class MainActivity extends BridgeActivity {
    @Override public void onCreate(Bundle savedInstanceState) {
        BackgroundMailScheduler.foreground = true;
        BackgroundMailScheduler.cancelBackgroundWorkForForeground(this);
        CrashReporter.install(this);
        registerPlugin(SuiteMailPlugin.class);
        registerPlugin(AndroidUpdaterPlugin.class);
        registerPlugin(GoogleAccountsPlugin.class);
        registerPlugin(BackgroundMailPlugin.class);
        super.onCreate(savedInstanceState);
        MailSummaryModelWorker.schedule(this);
        if (this.bridge != null && this.bridge.getWebView() != null) {
            this.bridge.setWebViewClient(new BridgeWebViewClient(this.bridge) {
                @Override
                public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                    boolean didCrash = detail != null && detail.didCrash();
                    int priority = detail != null ? detail.rendererPriorityAtExit() : -1;
                    CrashReporter.recordWebViewRenderGone(MainActivity.this, didCrash, priority);
                    return super.onRenderProcessGone(view, detail);
                }
            });
        }
    }
    @Override public void onResume() {
        super.onResume();
        BackgroundMailScheduler.foreground = true;
        BackgroundMailScheduler.cancelBackgroundWorkForForeground(this);
    }
    @Override public void onPause() {
        BackgroundMailScheduler.foreground = false;
        SuiteMailPlugin.stopIdleWatchers();
        BackgroundMailScheduler.scheduleBackfill(this);
        if (MailNotifications.hasPendingActions(this)) {
            BackgroundMailScheduler.scheduleNotificationActions(this);
        }
        super.onPause();
    }
}

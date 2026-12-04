package com.suitemail.app;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "AndroidUpdater")
public class AndroidUpdaterPlugin extends Plugin {
    private final PlayStoreUpdater playUpdater = new PlayStoreUpdater();

    @Override
    public void load() {
        playUpdater.registerLauncher(getActivity());
    }

    @Override
    protected void handleOnResume() {
        playUpdater.onResume(getContext(), getActivity());
    }

    @PluginMethod
    public void check(PluginCall call) {
        playUpdater.check(getContext(), call);
    }

    @PluginMethod
    public void install(PluginCall call) {
        playUpdater.install(getContext(), getActivity(), call);
    }
}

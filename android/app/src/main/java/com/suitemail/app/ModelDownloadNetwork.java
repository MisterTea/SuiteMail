package com.suitemail.app;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import androidx.work.Constraints;
import androidx.work.NetworkType;

final class ModelDownloadNetwork {
    static Constraints.Builder constraints() {
        NetworkRequest wifi = new NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            .build();
        return new Constraints.Builder().setRequiredNetworkRequest(wifi, NetworkType.UNMETERED);
    }

    static Network activeWifi(Context context) {
        ConnectivityManager manager = context.getSystemService(ConnectivityManager.class);
        Network network = manager == null ? null : manager.getActiveNetwork();
        NetworkCapabilities capabilities = network == null ? null : manager.getNetworkCapabilities(network);
        return capabilities != null
            && capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
            && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) ? network : null;
    }
}

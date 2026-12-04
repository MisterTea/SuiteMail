package com.suitemail.app;

import org.junit.Test;
import static org.junit.Assert.*;

public class InstallSourceTest {
    @Test public void recognizesGooglePlayStoreInstaller() {
        assertTrue(InstallSource.isPlayStoreInstaller("com.android.vending"));
    }

    @Test public void rejectsSideloadedAndOtherInstallers() {
        assertFalse(InstallSource.isPlayStoreInstaller(null));
        assertFalse(InstallSource.isPlayStoreInstaller(""));
        assertFalse(InstallSource.isPlayStoreInstaller("com.google.android.packageinstaller"));
        assertFalse(InstallSource.isPlayStoreInstaller("com.android.shell"));
        assertFalse(InstallSource.isPlayStoreInstaller("com.amazon.venezia"));
    }
}

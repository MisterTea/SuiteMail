package com.suitemail.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class MailSummaryModelWorkerTest {
    private static final byte[] MODEL = "abc".getBytes(StandardCharsets.UTF_8);
    private static final String HASH = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    @Rule public final TemporaryFolder files = new TemporaryFolder();

    @Test public void installsVerifiedModelAndReplacesPartialDownload() throws IOException {
        File target = new File(files.getRoot(), "model");
        File staging = new File(files.getRoot(), "model.download");
        Files.write(staging.toPath(), new byte[] {1, 2, 3, 4});

        List<Long> downloaded = new ArrayList<>();
        MailSummaryModelWorker.install(new ByteArrayInputStream(MODEL), target, MODEL.length, HASH,
            () -> false, downloaded::add);

        assertArrayEquals(MODEL, Files.readAllBytes(target.toPath()));
        assertEquals(Collections.singletonList((long) MODEL.length), downloaded);
        assertFalse(staging.exists());
    }

    @Test public void rejectedDownloadsKeepAnInstalledModelIntact() throws IOException {
        File target = files.newFile("model");
        Files.write(target.toPath(), MODEL);

        assertThrows(IOException.class, () -> MailSummaryModelWorker.install(
            new ByteArrayInputStream(new byte[] {1}), target, MODEL.length, HASH, () -> false, bytes -> {}));
        assertThrows(IOException.class, () -> MailSummaryModelWorker.install(
            new ByteArrayInputStream(new byte[] {1, 2, 3}), target, MODEL.length, HASH, () -> false, bytes -> {}));
        assertThrows(IOException.class, () -> MailSummaryModelWorker.install(
            new ByteArrayInputStream(MODEL), target, MODEL.length, HASH, () -> true, bytes -> {}));

        assertArrayEquals(MODEL, Files.readAllBytes(target.toPath()));
        assertFalse(new File(files.getRoot(), "model.download").exists());
    }

    @Test public void removingWifiDuringDownloadKeepsTheInstalledModelIntact() throws IOException {
        File target = files.newFile("model");
        byte[] existing = {4, 5, 6};
        Files.write(target.toPath(), existing);
        List<Long> downloaded = new ArrayList<>();

        assertThrows(IOException.class, () -> MailSummaryModelWorker.install(
            new ByteArrayInputStream(MODEL), target, MODEL.length, HASH, () -> !downloaded.isEmpty(), downloaded::add));

        assertArrayEquals(existing, Files.readAllBytes(target.toPath()));
        assertFalse(new File(files.getRoot(), "model.download").exists());
    }
}

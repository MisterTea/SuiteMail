package com.suitemail.app;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.pdf.PdfRenderer;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.util.Base64;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;

final class PdfPreviewRenderer {
    static final int DEFAULT_MAX_WIDTH = 1080;
    static final int MIN_WIDTH = 320;
    static final int MAX_WIDTH = 1600;
    static final int MAX_HEIGHT = 2400;
    static final int DEFAULT_MAX_PAGES = 10;
    static final int MAX_PAGES_PER_BATCH = 20;
    private static final int WEBP_QUALITY = 90;

    private PdfPreviewRenderer() {}

    static int clampWidth(int requested) {
        if (requested <= 0) return DEFAULT_MAX_WIDTH;
        return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, requested));
    }

    static int clampBatchSize(int requested) {
        if (requested <= 0) return DEFAULT_MAX_PAGES;
        return Math.max(1, Math.min(MAX_PAGES_PER_BATCH, requested));
    }

    static int[] computeTargetSize(int pageWidth, int pageHeight, int maxWidth, int maxHeight) {
        int safeW = Math.max(1, pageWidth);
        int safeH = Math.max(1, pageHeight);
        int clampedW = clampWidth(maxWidth);
        int clampedH = maxHeight > 0 ? maxHeight : MAX_HEIGHT;
        double scale = (double) clampedW / (double) safeW;
        int bmpW = Math.max(1, (int) Math.round(safeW * scale));
        int bmpH = Math.max(1, (int) Math.round(safeH * scale));
        if (bmpH > clampedH) {
            double hScale = (double) clampedH / (double) bmpH;
            bmpW = Math.max(1, (int) Math.round(bmpW * hScale));
            bmpH = clampedH;
        }
        return new int[] { bmpW, bmpH };
    }

    static JSObject renderPages(Context context, String base64Pdf, int startPage, int maxPages, int maxWidth)
        throws IOException {
        if (base64Pdf == null || base64Pdf.isEmpty()) {
            throw new IOException("PDF data is empty.");
        }
        byte[] pdfBytes;
        try {
            pdfBytes = Base64.decode(base64Pdf, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            throw new IOException("Invalid PDF data.", e);
        }
        if (pdfBytes.length == 0) {
            throw new IOException("PDF data is empty.");
        }

        File cacheDir = new File(context.getCacheDir(), "pdf-preview");
        if (!cacheDir.exists() && !cacheDir.mkdirs()) {
            throw new IOException("Could not create PDF preview cache directory.");
        }
        File tempFile = File.createTempFile("preview-", ".pdf", cacheDir);
        try (FileOutputStream fos = new FileOutputStream(tempFile)) {
            fos.write(pdfBytes);
        } catch (IOException e) {
            //noinspection ResultOfMethodCallIgnored
            tempFile.delete();
            throw e;
        }

        int targetWidth = clampWidth(maxWidth);
        int batchSize = clampBatchSize(maxPages);
        int safeStart = Math.max(0, startPage);

        try (
            ParcelFileDescriptor pfd = ParcelFileDescriptor.open(tempFile, ParcelFileDescriptor.MODE_READ_ONLY);
            PdfRenderer renderer = new PdfRenderer(pfd)
        ) {
            int pageCount = renderer.getPageCount();
            int endExclusive = Math.min(pageCount, safeStart + batchSize);
            JSArray pages = new JSArray();

            for (int index = safeStart; index < endExclusive; index++) {
                PdfRenderer.Page page = renderer.openPage(index);
                Bitmap bitmap = null;
                try {
                    int[] dims = computeTargetSize(page.getWidth(), page.getHeight(), targetWidth, MAX_HEIGHT);
                    bitmap = Bitmap.createBitmap(dims[0], dims[1], Bitmap.Config.ARGB_8888);
                    bitmap.eraseColor(Color.WHITE);
                    page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);

                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    if (!bitmap.compress(webpFormat(), WEBP_QUALITY, out)) {
                        throw new IOException("Could not encode PDF page " + (index + 1));
                    }
                    String encoded = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);

                    JSObject pageObj = new JSObject();
                    pageObj.put("pageNumber", index + 1);
                    pageObj.put("width", dims[0]);
                    pageObj.put("height", dims[1]);
                    pageObj.put("dataUrl", "data:image/webp;base64," + encoded);
                    pages.put(pageObj);
                } finally {
                    if (bitmap != null) {
                        bitmap.recycle();
                    }
                    page.close();
                }
            }

            JSObject result = new JSObject();
            result.put("pageCount", pageCount);
            result.put("pages", pages);
            return result;
        } finally {
            //noinspection ResultOfMethodCallIgnored
            tempFile.delete();
        }
    }

    private static Bitmap.CompressFormat webpFormat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            return Bitmap.CompressFormat.WEBP_LOSSY;
        }
        @SuppressWarnings("deprecation")
        Bitmap.CompressFormat legacy = Bitmap.CompressFormat.WEBP;
        return legacy;
    }
}

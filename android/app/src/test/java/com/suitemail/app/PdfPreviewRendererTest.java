package com.suitemail.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class PdfPreviewRendererTest {
    @Test
    public void clampWidthUsesBoundsAndDefault() {
        assertEquals(PdfPreviewRenderer.DEFAULT_MAX_WIDTH, PdfPreviewRenderer.clampWidth(0));
        assertEquals(PdfPreviewRenderer.DEFAULT_MAX_WIDTH, PdfPreviewRenderer.clampWidth(-100));
        assertEquals(PdfPreviewRenderer.MIN_WIDTH, PdfPreviewRenderer.clampWidth(100));
        assertEquals(PdfPreviewRenderer.MAX_WIDTH, PdfPreviewRenderer.clampWidth(4000));
        assertEquals(1080, PdfPreviewRenderer.clampWidth(1080));
    }

    @Test
    public void clampBatchSizeUsesBoundsAndDefault() {
        assertEquals(PdfPreviewRenderer.DEFAULT_MAX_PAGES, PdfPreviewRenderer.clampBatchSize(0));
        assertEquals(PdfPreviewRenderer.MAX_PAGES_PER_BATCH, PdfPreviewRenderer.clampBatchSize(50));
        assertEquals(5, PdfPreviewRenderer.clampBatchSize(5));
    }

    @Test
    public void computeTargetSizeScalesStandardLetterPage() {
        int[] dims = PdfPreviewRenderer.computeTargetSize(612, 792, 1080, 2400);
        assertArrayEquals(new int[] { 1080, 1398 }, dims);
    }

    @Test
    public void computeTargetSizeCapsVeryTallPagesAtMaxHeight() {
        int[] dims = PdfPreviewRenderer.computeTargetSize(200, 1200, 1000, 2400);
        assertArrayEquals(new int[] { 400, 2400 }, dims);
    }
}

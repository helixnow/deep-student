package com.deepstudent.app;

import static org.junit.Assert.*;

import com.deepstudent.app.DeepStudentNativePlugin.ImageExport;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.Files;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.junit.Test;

/** JVM tests for the Android cache and SAF handoff, with an in-memory document provider. */
public class ImageExportTest {
    private final Map<String, Closeable> documents = new ConcurrentHashMap<>();
    private final Map<String, String> picked = new ConcurrentHashMap<>();
    private Destination target;

    private static class Destination extends OutputStream {
        final ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        int largestWrite;
        boolean closed;
        boolean fail;

        @Override public void write(int b) { bytes.write(b); }
        @Override public void write(byte[] data, int off, int len) throws IOException {
            if (fail) throw new IOException("provider unavailable");
            largestWrite = Math.max(largestWrite, len);
            bytes.write(data, off, len);
        }
        @Override public void close() { closed = true; }
    }

    private File stage(byte[] data) throws IOException {
        File cache = Files.createTempDirectory("image-export-test-").toFile();
        ImageExport stream = new ImageExport(cache);
        target = new Destination();
        documents.put("stage", stream);
        documents.put("target", target);
        picked.put("target", "content://test/output");
        stream.write(data);
        File[] staged = cache.listFiles();
        assertNotNull(staged);
        assertEquals(1, staged.length);
        assertEquals(data.length, staged[0].length());
        return staged[0];
    }

    @Test public void streamsInBoundedChunksAndConsumesBothHandles() throws IOException {
        byte[] bytes = new byte[256 * 1024 * 3 + 19];
        for (int i = 0; i < bytes.length; i++) bytes[i] = (byte) i;
        File staged = stage(bytes);
        ImageExport.publish(documents, picked, "stage", "target", (long) bytes.length);
        assertTrue(target.largestWrite <= 256 * 1024);
        assertArrayEquals(bytes, target.bytes.toByteArray());
        assertTrue(target.closed);
        assertTrue(documents.isEmpty());
        assertTrue(picked.isEmpty());
        assertEquals(0, staged.length());
        assertThrows(IOException.class, () -> ImageExport.publish(documents, picked, "stage", "target", bytes.length));
    }

    @Test public void rejectsInvalidSizeBeforeWritingAnyBytes() throws IOException {
        for (Object size : new Object[] { null, "3", -1, 0, 2, 3.5, 4, 0xffffffffL }) {
            File staged = stage(new byte[] { 1, 2, 3 });
            assertThrows(IOException.class, () -> ImageExport.publish(documents, picked, "stage", "target", size));
            assertTrue(documents.isEmpty());
            assertTrue(picked.isEmpty());
            assertTrue(target.closed);
            assertEquals(0, staged.length());
            assertEquals(0, target.bytes.size());
        }
    }

    @Test public void refusesAnUnpickedOutputWithoutClosingIt() throws IOException {
        File staged = stage(new byte[] { 12 });
        picked.clear();
        assertThrows(IOException.class, () -> ImageExport.publish(documents, picked, "stage", "target", 1));
        assertSame(target, documents.get("target"));
        assertFalse(target.closed);
        assertEquals(0, target.bytes.size());
        assertEquals(0, staged.length());
    }

    @Test public void leavesAnAlreadyClosedOrdinarySafLinkIntact() throws IOException {
        File staged = stage(new byte[] { 7 });
        documents.remove("target").close();
        assertThrows(IOException.class, () -> ImageExport.publish(documents, picked, "stage", "target", 1));
        assertEquals("content://test/output", picked.get("target"));
        assertEquals(0, staged.length());
    }

    @Test public void abortIsIdempotentAndCannotCloseAnOrdinaryDocument() throws IOException {
        File staged = stage(new byte[] { 7 });
        ImageExport.abort(documents, "target");
        assertSame(target, documents.get("target"));
        assertFalse(target.closed);
        ImageExport.abort(documents, "stage");
        ImageExport.abort(documents, "stage");
        assertEquals(0, staged.length());
        assertThrows(IOException.class, () -> ImageExport.publish(documents, picked, "stage", "target", 1));
        assertTrue(target.closed);
        assertTrue(picked.isEmpty());
        assertEquals(0, target.bytes.size());
    }

    @Test public void providerErrorsReachTheCallerAndReleaseBothStreams() throws IOException {
        File staged = stage(new byte[] { 12 });
        target.fail = true;
        IOException error = assertThrows(IOException.class,
            () -> ImageExport.publish(documents, picked, "stage", "target", 1));
        assertEquals("provider unavailable", error.getMessage());
        assertTrue(target.closed);
        assertTrue(documents.isEmpty());
        assertTrue(picked.isEmpty());
        assertEquals(0, staged.length());
    }
}

package com.deepstudent.app;

import static org.junit.Assert.*;

import java.io.ByteArrayInputStream;
import java.io.EOFException;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.util.Random;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class IncomingFileCopyTest {
    @Rule public TemporaryFolder cache = new TemporaryFolder();

    @Test public void prematureEofLeavesNoReceiptAndRetryPublishesCompleteBytes() throws IOException {
        File target = new File(cache.getRoot(), "incoming-document");
        byte[] data = new byte[64 * 1024 + 9];
        new Random(42).nextBytes(data);
        assertThrows(EOFException.class, () -> IncomingFileCopy.publish(
            new ByteArrayInputStream(data, 0, data.length - 1), target, data.length));
        assertFalse(target.exists());
        assertFalse(new File(target.getPath() + ".part").exists());

        IncomingFileCopy.publish(new ByteArrayInputStream(data), target, data.length);
        assertArrayEquals(data, Files.readAllBytes(target.toPath()));
    }

    @Test public void acceptsShortReadsAndStreamsOfUnknownLength() throws IOException {
        byte[] data = { 1, 2, 3, 4, 5 };
        for (long size : new long[] { data.length, -1, 0 }) {
            File target = new File(cache.getRoot(), "incoming-" + size);
            ByteArrayInputStream chunks = new ByteArrayInputStream(data) {
                @Override public int read(byte[] bytes, int offset, int length) {
                    return super.read(bytes, offset, Math.min(length, 2));
                }
            };
            IncomingFileCopy.publish(chunks, target, size);
            assertArrayEquals(data, Files.readAllBytes(target.toPath()));
        }
    }

    @Test public void providerErrorOnClosePreventsPublication() {
        File target = new File(cache.getRoot(), "incoming-document");
        ByteArrayInputStream source = new ByteArrayInputStream(new byte[] { 1, 2 }) {
            @Override public void close() throws IOException { throw new IOException("provider disconnected"); }
        };
        assertThrows(IOException.class, () -> IncomingFileCopy.publish(source, target, 2));
        assertFalse(target.exists());
        assertFalse(new File(target.getPath() + ".part").exists());
    }
}

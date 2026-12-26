package com.deepstudent.app;

import static org.junit.Assert.*;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.util.ArrayDeque;
import java.util.UUID;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class LegacyDataPluginTest {
    @Rule public TemporaryFolder cache = new TemporaryFolder();

    private static final class QueuedPlugin extends LegacyDataPlugin {
        final ArrayDeque<Runnable> tasks = new ArrayDeque<>();
        @Override public void execute(Runnable task) { tasks.addLast(task); }
        void drain() { while (!tasks.isEmpty()) tasks.removeFirst().run(); }
    }

    private File snapshot(QueuedPlugin plugin, UUID token) throws IOException {
        plugin.createSnapshot(cache.getRoot(), token);
        File directory = new File(cache.getRoot(), "legacy-upgrade-" + token);
        Files.write(new File(directory, "0.db").toPath(), new byte[] { 1, 2 });
        return directory;
    }

    @Test public void teardownDrainsPendingWorkAndRetiresOnlyItsOwnCopy() throws IOException {
        QueuedPlugin old = new QueuedPlugin();
        QueuedPlugin replacement = new QueuedPlugin();
        File first = snapshot(old, UUID.randomUUID());
        File second = snapshot(replacement, UUID.randomUUID());
        old.execute(() -> assertTrue(new File(first, "0.db").isFile()));

        old.handleOnDestroy();
        old.drain();

        assertFalse(first.exists());
        assertArrayEquals(new byte[] { 1, 2 }, Files.readAllBytes(new File(second, "0.db").toPath()));
        assertThrows(IOException.class, () -> old.createSnapshot(cache.getRoot(), UUID.randomUUID()));
    }

    @Test public void failedCreationNeverTakesOwnershipOfAnExistingDirectory() throws IOException {
        QueuedPlugin other = new QueuedPlugin();
        UUID id = UUID.randomUUID();
        File existing = snapshot(other, id);
        QueuedPlugin failed = new QueuedPlugin();
        assertThrows(IOException.class, () -> failed.createSnapshot(cache.getRoot(), id));

        failed.handleOnDestroy();
        failed.drain();

        assertArrayEquals(new byte[] { 1, 2 }, Files.readAllBytes(new File(existing, "0.db").toPath()));
    }
}

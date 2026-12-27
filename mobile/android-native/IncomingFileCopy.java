package com.deepstudent.app;

import java.io.EOFException;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;

final class IncomingFileCopy {
    private IncomingFileCopy() {}

    // A final file is the receipt used to skip this source after an interrupted multi-file share.
    static void publish(InputStream source, File target, long expectedSize) throws IOException {
        File part = new File(target.getPath() + ".part");
        try {
            try (InputStream in = source; FileOutputStream out = new FileOutputStream(part)) {
                byte[] buffer = new byte[64 * 1024];
                long copied = 0;
                int count;
                while ((count = in.read(buffer)) != -1) {
                    out.write(buffer, 0, count);
                    copied += count;
                }
                if (copied < expectedSize) throw new EOFException("Incomplete shared file");
                out.getFD().sync();
            }
            if (!part.renameTo(target)) throw new IOException("Cannot finish incoming file");
        } catch (IOException | RuntimeException error) {
            part.delete();
            throw error;
        }
    }
}

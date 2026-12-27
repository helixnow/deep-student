package com.deepstudent.app;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.ClipData;
import android.content.pm.ProviderInfo;
import android.content.pm.PackageManager;
import android.content.res.AssetFileDescriptor;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.ImageDecoder;
import android.media.AudioAttributes;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

@CapacitorPlugin(name = "DeepStudentNative", permissions = {
    @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
})
public class DeepStudentNativePlugin extends Plugin {
    private static final int CHUNK_SIZE = 256 * 1024;
    private static final int MAX_CHUNK_TEXT = (CHUNK_SIZE + 2) / 3 * 4;
    private static final int MAX_HEIC_BYTES = 24 * 1024 * 1024;
    private static final long MAX_JPEG_PIXELS = 16_000_000;
    private static final String CHANNEL = "study-reminders";
    private static final String NOTIFICATION_ACTION = "com.deepstudent.app.NOTIFICATION_OPEN";
    private static final String NOTIFICATION_TARGET = "target";
    private static final AtomicInteger NEXT_NOTIFICATION = new AtomicInteger((int) (System.currentTimeMillis() & 0x3fffffff));
    private final Map<String, Closeable> documents = new ConcurrentHashMap<>();
    private volatile boolean documentsDestroyed;
    private final Map<String, Uri> pickedOutputs = new ConcurrentHashMap<>();
    private final Map<String, File> sharedOutputs = new ConcurrentHashMap<>();
    private android.content.SharedPreferences pendingShares() {
        return getContext().getSharedPreferences("pending-incoming-shares", Context.MODE_PRIVATE);
    }

    private File incomingFile(String id) {
        UUID.fromString(id);
        return new File(getContext().getNoBackupFilesDir(), "incoming-" + id);
    }

    private final AtomicBoolean pickerInProgress = new AtomicBoolean();
    private static final long TTS_INIT_TIMEOUT_MS = 5_000L;
    private final Object ttsLock = new Object();
    private TextToSpeech ttsEngine;
    private boolean ttsReady;
    private boolean ttsInitializing;
    private int ttsInitGeneration;
    private final ArrayList<Runnable> ttsInitWaiters = new ArrayList<>();
    private final Map<String, TtsPlayback> activeTtsPlaybacks = new ConcurrentHashMap<>();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private static final class TtsPlayback {
        final PluginCall call;
        final String finalChunkId;
        final ArrayList<String> chunkIds;
        final AtomicBoolean settled = new AtomicBoolean();

        TtsPlayback(PluginCall call, String finalChunkId, ArrayList<String> chunkIds) {
            this.call = call;
            this.finalChunkId = finalChunkId;
            this.chunkIds = chunkIds;
        }
    }

    @PluginMethod
    public void setImmersiveMode(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("enabled is required");
            return;
        }
        getActivity().runOnUiThread(() -> {
            ((MainActivity) getActivity()).setImmersiveMode(enabled);
            call.resolve();
        });
    }

    private String notificationPermission() {
        if (Build.VERSION.SDK_INT >= 33) {
            PermissionState state = getPermissionState("notifications");
            if (state == PermissionState.PROMPT || state == PermissionState.PROMPT_WITH_RATIONALE) return "prompt";
            if (state != PermissionState.GRANTED) return "denied";
        }
        return notificationsEnabled(getContext()) ? "granted" : "denied";
    }

    private static boolean notificationsEnabled(Context context) {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel channel = context.getSystemService(NotificationManager.class).getNotificationChannel(CHANNEL);
            if (channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE) return false;
        }
        return true;
    }

    @PluginMethod
    public void getNotificationPermission(PluginCall call) {
        call.resolve(new JSObject().put("state", notificationPermission()));
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && "prompt".equals(notificationPermission())) {
            requestPermissionForAlias("notifications", call, "notificationPermissionResult");
        } else {
            getNotificationPermission(call);
        }
    }

    @PermissionCallback
    private void notificationPermissionResult(PluginCall call) {
        String result = notificationPermission();
        // The current request was refused if Android permits prompting again.
        call.resolve(new JSObject().put("state", "prompt".equals(result) ? "denied" : result));
    }

    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        Intent intent = new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            android.net.Uri.parse("package:" + getContext().getPackageName()));
        if (Build.VERSION.SDK_INT >= 26) {
            Intent notifications = new Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
            if (notifications.resolveActivity(getContext().getPackageManager()) != null) intent = notifications;
        }
        try {
            getActivity().startActivity(intent);
            call.resolve();
        } catch (android.content.ActivityNotFoundException error) {
            call.reject("Notification settings unavailable", error);
        }
    }

    @PluginMethod
    public void dismissTodoNotification(PluginCall call) {
        String target = call.getString("target");
        if (!isNotificationTarget(target) || !target.startsWith("todo:")) {
            call.reject("A todo target is required");
            return;
        }
        getContext().getSystemService(NotificationManager.class).cancel(target, 0);
        call.resolve();
    }

    @PluginMethod
    public void postNotification(PluginCall call) {
        String title = call.getString("title");
        if (title == null || title.isEmpty()) {
            call.reject("Notification title is required");
            return;
        }
        String body = call.getString("body", "");
        String target = call.getString("target");
        long deadline = call.getLong("pomodoroDeadline", 0L);
        try {
            boolean posted = deadline > 0
                ? PomodoroAlarmReceiver.postOnce(getContext(), deadline, title, body)
                : sendNativeNotification(getContext(), title, body, target);
            call.resolve(new JSObject().put("posted", posted));
        } catch (SecurityException error) {
            call.reject("Android refused the notification", error);
        }
    }

    @PluginMethod
    public void setNotificationPolicy(PluginCall call) {
        String policy = call.getString("policy", "");
        if (!policy.equals("background") && !policy.equals("always") && !policy.equals("never")) {
            call.reject("Unknown notification policy");
            return;
        }
        PomodoroAlarmReceiver.setPolicy(getContext(), policy);
        call.resolve();
    }

    @PluginMethod
    public void setPomodoroAlarm(PluginCall call) {
        long deadline = call.getLong("deadline", 0L);
        String title = call.getString("title", "");
        String body = call.getString("body", "");
        if (deadline != 0 && (deadline < 0 || deadline > System.currentTimeMillis() + 86_400_000L ||
            title.isEmpty() || title.length() > 256 || body.length() > 1_024)) {
            call.reject("Invalid Pomodoro alarm");
            return;
        }
        try {
            PomodoroAlarmReceiver.schedule(getContext(), deadline, title, body);
            call.resolve();
        } catch (RuntimeException error) {
            call.reject("Android could not schedule the Pomodoro notification", error);
        }
    }

    static boolean sendNativeNotification(Context context, String title, String body, String target) {
        if (!notificationsEnabled(context)) return false;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        int id = NEXT_NOTIFICATION.incrementAndGet();
        Intent open = new Intent(context, MainActivity.class).setAction(NOTIFICATION_ACTION)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (isNotificationTarget(target)) open.putExtra(NOTIFICATION_TARGET, target);
        PendingIntent openApp = PendingIntent.getActivity(context, id, open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        if (Build.VERSION.SDK_INT >= 26) {
            String channelName = "zh".equals(java.util.Locale.getDefault().getLanguage()) ? "学习提醒" : "Study reminders";
            manager.createNotificationChannel(new NotificationChannel(CHANNEL, channelName, NotificationManager.IMPORTANCE_DEFAULT));
        }
        // One visible notification per task, even after a change of deadline.
        boolean task = isNotificationTarget(target) && target.startsWith("todo:");
        manager.notify(task ? target : null, task ? 0 : id, new NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setCategory(NotificationCompat.CATEGORY_REMINDER)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setContentIntent(openApp)
                .setAutoCancel(true)
                .build());
        return true;
    }

    // The exported launcher accepts only the app's two existing notification navigation routes.
    private static boolean isNotificationTarget(String target) {
        return target != null && target.length() <= 256 &&
            (target.startsWith("todo:") || target.startsWith("review:"));
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        if (intent == null) return;
        if (receiveShare(intent)) return;
        if (!NOTIFICATION_ACTION.equals(intent.getAction())) return;
        String target = intent.getStringExtra(NOTIFICATION_TARGET);
        intent.removeExtra(NOTIFICATION_TARGET);
        if (isNotificationTarget(target)) notifyListeners("notificationAction", new JSObject().put("target", target), true);
    }

    // Activity instances can overlap while Android recreates the WebView.
    private static final Object SHARE_IO = new Object();
    private static final Object SHARE_GRANTS = new Object();

    @PluginMethod
    public void startShareListener(PluginCall call) {
        JSArray pending = new JSArray();
        synchronized (SHARE_IO) {
            try {
                java.util.Set<String> owned = new java.util.HashSet<>();
                for (Object raw : pendingShares().getAll().values()) {
                    JSObject share = new JSObject((String) raw);
                    if (share.optBoolean("finishing")) {
                        clearIncoming(share);
                        continue;
                    }
                    org.json.JSONArray files = share.optJSONArray("files");
                    if (files != null) for (int i = 0; i < files.length(); i++) {
                        String name = incomingFile(files.getJSONObject(i).getString("id")).getName();
                        owned.add(name);
                        owned.add(name + ".part");
                    }
                    pending.put(resumeIncoming(share));
                }
                File[] leftovers = getContext().getNoBackupFilesDir().listFiles();
                if (leftovers != null) for (File file : leftovers) {
                    if (file.getName().startsWith("incoming-") && !owned.contains(file.getName())) file.delete();
                }
                call.resolve(new JSObject().put("shares", pending));
            } catch (org.json.JSONException | IOException e) { call.reject("Unreadable pending share", e); }
        }
    }

    private void releaseShareGrants(JSObject share) throws org.json.JSONException {
        // A second share of the same URI may still need its package grant.
        org.json.JSONArray mine = share.optJSONArray("files");
        if (mine == null || !share.optBoolean("receiving")) return;
        java.util.Set<String> otherSources = new java.util.HashSet<>();
        for (Map.Entry<String, ?> entry : pendingShares().getAll().entrySet()) {
            if (entry.getKey().equals(share.getString("id"))) continue;
            org.json.JSONArray others = new JSObject((String) entry.getValue()).optJSONArray("files");
            if (others != null) for (int i = 0; i < others.length(); i++) {
                otherSources.add(others.getJSONObject(i).optString("uri"));
            }
        }
        for (int i = 0; i < mine.length(); i++) {
            String source = mine.getJSONObject(i).optString("uri");
            if (source.isEmpty() || otherSources.contains(source)) continue;
            Uri uri = Uri.parse(source);
            if (Build.VERSION.SDK_INT >= 26) {
                getContext().revokeUriPermission(getContext().getPackageName(), uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } else {
                getContext().revokeUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            }
        }
    }

    private boolean receiveShare(Intent intent) {
        if (intent == null) return false;
        boolean multi = Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction());
        if (!multi && !Intent.ACTION_SEND.equals(intent.getAction())) return false;
        String id = ((MainActivity) getActivity()).shareIdFor(intent);
        JSObject share = new JSObject().put("id", id).put("receivedAt", System.currentTimeMillis());
        CharSequence text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        share.put("text", text == null ? "" : text.toString());
        java.util.LinkedHashSet<Uri> uris = new java.util.LinkedHashSet<>();
        if (multi) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        } else uris.add(intent.getParcelableExtra(Intent.EXTRA_STREAM));
        ClipData clips = intent.getClipData();
        if (clips != null) for (int i = 0; i < clips.getItemCount(); i++) uris.add(clips.getItemAt(i).getUri());
        JSArray files = new JSArray();
        ArrayList<Uri> granted = new ArrayList<>();
        for (Uri uri : uris) {
            if (uri == null || !"content".equals(uri.getScheme()) || uri.getAuthority() == null) continue;
            ProviderInfo provider = getContext().getPackageManager().resolveContentProvider(uri.getAuthority(), 0);
            if (provider == null || provider.applicationInfo.uid == android.os.Process.myUid()) continue;
            if (getContext().checkUriPermission(uri, android.os.Process.myPid(), android.os.Process.myUid(),
                    Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED) continue;
            granted.add(uri);
            files.put(new JSObject().put("id", UUID.randomUUID().toString()).put("uri", uri.toString()));
        }
        share.put("files", files).put("receiving", true);
        // An Activity grant can expire when the user reopens the launcher after process death.
        // Hold an explicit, read-only package grant for the duration of this import.
        synchronized (SHARE_GRANTS) {
            if (!pendingShares().contains(id)) {
                if (!pendingShares().edit().putString(id, share.toString()).commit()) {
                    notifyListeners("receivedShare", new JSObject().put("id", id).put("error", "storage"), true);
                    return true;
                }
                for (Uri uri : granted) {
                    try {
                        getContext().grantUriPermission(getContext().getPackageName(), uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    } catch (SecurityException e) {
                        android.util.Log.w("DeepStudent", "Share source did not allow retaining the read grant");
                    }
                }
            }
        }
        intent.setAction(null);
        bridge.execute(() -> {
            synchronized (SHARE_IO) {
                String raw = pendingShares().getString(id, null);
                if (raw == null) return;
                try { notifyListeners("receivedShare", resumeIncoming(new JSObject(raw)), true); }
                catch (org.json.JSONException e) { android.util.Log.e("DeepStudent", "Invalid pending share", e); }
            }
        });
        return true;
    }

    private static String normalizeIncomingMimeType(String rawMime) {
        if (rawMime == null) return null;
        int semicolon = rawMime.indexOf(';');
        String stripped = semicolon >= 0 ? rawMime.substring(0, semicolon) : rawMime;
        String normalized = stripped.trim().toLowerCase(Locale.ROOT);
        return normalized.isEmpty() ? null : normalized;
    }

    private static boolean isSupportedIncomingMimeType(String mime) {
        if (mime == null) return false;
        if (mime.startsWith("image/") || mime.startsWith("audio/") || mime.startsWith("video/")) {
            return true;
        }
        switch (mime) {
            case "application/pdf":
            case "text/plain":
            case "text/markdown":
            case "text/x-markdown":
            case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
            case "application/epub+zip":
                return true;
            default:
                return false;
        }
    }

    // A pipe has no stat size, but its provider may still know the length of the document.
    private long incomingSize(Uri uri) {
        try (Cursor cursor = getContext().getContentResolver().query(uri, new String[] { OpenableColumns.SIZE }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int column = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (column >= 0 && !cursor.isNull(column)) return cursor.getLong(column);
            }
        } catch (RuntimeException ignored) {
            // Size is optional even when the provider can stream the document.
        }
        return AssetFileDescriptor.UNKNOWN_LENGTH;
    }

    private JSObject resumeIncoming(JSObject share) throws org.json.JSONException {
        if (!share.optBoolean("receiving")) return share;
        String id = share.getString("id");
        JSArray ready = new JSArray();
        try {
            org.json.JSONArray sources = share.getJSONArray("files");
            for (int i = 0; i < sources.length(); i++) {
                org.json.JSONObject item = sources.getJSONObject(i);
                String fileId = item.getString("id");
                Uri uri = Uri.parse(item.getString("uri"));
                File target = incomingFile(fileId);
                String mime = normalizeIncomingMimeType(item.optString("mime", null));
                if (mime == null) mime = normalizeIncomingMimeType(getContext().getContentResolver().getType(uri));
                if (mime == null) throw new IOException("Missing shared file type");
                if (!isSupportedIncomingMimeType(mime)) continue;
                if (!item.has("name")) {
                    item.put("name", documentName(uri)).put("mime", mime);
                    if (!pendingShares().edit().putString(id, share.toString()).commit()) throw new IOException("Cannot journal incoming file");
                }
                if (!target.isFile()) {
                    try (AssetFileDescriptor asset = getContext().getContentResolver().openAssetFileDescriptor(uri, "r")) {
                        if (asset == null) throw new IOException("Unreadable shared file");
                        long size = asset.getLength();
                        if (size < 0) size = incomingSize(uri);
                        IncomingFileCopy.publish(asset.createInputStream(), target, size);
                    }
                }
                ready.put(new JSObject().put("id", fileId).put("name", item.getString("name")).put("mime", mime));
            }
            JSObject result = new JSObject().put("id", id).put("receivedAt", share.getLong("receivedAt"))
                .put("text", share.optString("text")).put("files", ready);
            synchronized (SHARE_GRANTS) {
                releaseShareGrants(share);
                if (!pendingShares().edit().putString(id, result.toString()).commit()) throw new IOException("Cannot save share");
            }
            return result;
        } catch (IOException | RuntimeException e) {
            android.util.Log.w("DeepStudent", "Cannot resume pending share: " + e.getClass().getSimpleName());
            return new JSObject().put("id", id).put("receivedAt", share.getLong("receivedAt"))
                .put("error", "unreadable").put("canRetry", true);
        }
    }

    @PluginMethod
    public void retryIncomingShare(PluginCall call) {
        synchronized (SHARE_IO) {
            String raw = pendingShares().getString(call.getString("id", ""), null);
            if (raw == null) { call.reject("Unknown share"); return; }
            try { call.resolve(resumeIncoming(new JSObject(raw))); }
            catch (org.json.JSONException e) { call.reject("Invalid share", e); }
        }
    }

    @PluginMethod
    public void openIncomingFile(PluginCall call) {
        try {
            File local = incomingFile(call.getString("id", ""));
            String handle = UUID.randomUUID().toString();
            registerDocument(handle, new java.io.FileInputStream(local));
            call.resolve(new JSObject().put("id", handle).put("size", local.length()));
        } catch (IOException | RuntimeException e) { call.reject("Unreadable shared file", e); }
    }

    @PluginMethod
    public void finishIncomingShare(PluginCall call) {
        String id = call.getString("id", "");
        synchronized (SHARE_IO) {
            String raw = pendingShares().getString(id, null);
            if (raw == null) { call.resolve(); return; }
            try {
                JSObject share = new JSObject(raw).put("finishing", true);
                if (!pendingShares().edit().putString(id, share.toString()).commit()) throw new IOException("Cannot acknowledge share");
                clearIncoming(share);
                call.resolve();
            } catch (Exception e) { call.reject("Unable to finish share", e); }
        }
    }

    private void clearIncoming(JSObject share) throws IOException, org.json.JSONException {
        org.json.JSONArray files = share.optJSONArray("files");
        if (files != null) for (int i = 0; i < files.length(); i++) {
            File file = incomingFile(files.getJSONObject(i).getString("id"));
            File part = new File(file.getPath() + ".part");
            if ((file.exists() && !file.delete()) || (part.exists() && !part.delete())) throw new IOException("Cannot clear incoming file");
        }
        synchronized (SHARE_GRANTS) {
            releaseShareGrants(share);
            if (!pendingShares().edit().remove(share.getString("id")).commit()) throw new IOException("Unable to dismiss share");
        }
    }

    @PluginMethod
    public void prepareExternalFile(PluginCall call) {
        String name = call.getString("name", "");
        if (name.isEmpty() || !new File(name).getName().equals(name) || name.equals(".") || name.equals("..")) { call.reject("Invalid file name"); return; }
        String id = UUID.randomUUID().toString();
        File folder = new File(getContext().getCacheDir(), "shared/" + id);
        if (!folder.mkdirs()) { call.reject("无法准备分享文件"); return; }
        File file = new File(folder, name);
        try {
            registerDocument(id, new FileOutputStream(file));
            sharedOutputs.put(id, file);
            call.resolve(new JSObject().put("id", id));
        } catch (IOException e) { call.reject("无法准备分享文件", e); }
    }

    @PluginMethod
    public void openExternal(PluginCall call) {
        String id = call.getString("id", ""), mode = call.getString("mode", "");
        if (!(mode.equals("view") || mode.equals("share"))) { call.reject("Invalid action"); return; }
        try {
            Uri uri = pickedOutputs.get(id);
            if (uri == null) {
                File file = sharedOutputs.remove(id);
                if (file == null) { call.reject("文件已失效"); return; }
                uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
            }
            String mime = getContext().getContentResolver().getType(uri);
            if (mime == null) mime = "application/octet-stream";
            if (mode.equals("view")) {
                try {
                    getActivity().startActivity(new Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
                    call.resolve(new JSObject().put("action", "view")); return;
                } catch (android.content.ActivityNotFoundException ignored) { /* offer the system share sheet */ }
            }
            Intent share = new Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, uri);
            share.setClipData(ClipData.newRawUri("Deep Student", uri));
            share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getActivity().startActivity(Intent.createChooser(share, null));
            call.resolve(new JSObject().put("action", "share"));
        } catch (RuntimeException e) { call.reject("无法用其他应用打开文件", e); }
    }

    @PluginMethod
    public void createDocument(PluginCall call) {
        String title = call.getString("fileName");
        String mime = call.getString("mimeType");
        if (title == null || title.isEmpty() || mime == null || !mime.matches("[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+")) {
            call.reject("A file name and MIME type are required");
            return;
        }
        launchPicker(call, new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mime)
            .putExtra(Intent.EXTRA_TITLE, title), "createdDocument");
    }

    @PluginMethod
    public void openDocument(PluginCall call) {
        // Some document providers label valid backups as application/octet-stream or give them no MIME type.
        launchPicker(call, new Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*"), "openedDocument");
    }

    private void launchPicker(PluginCall call, Intent intent, String callbackName) {
        if (!pickerInProgress.compareAndSet(false, true)) {
            call.reject("Another Android file picker is open");
            return;
        }
        try {
            startActivityForResult(call, intent, callbackName);
        } catch (RuntimeException error) {
            pickerInProgress.set(false);
            call.reject("Unable to open the Android file picker", error);
        }
    }

    @ActivityCallback
    private void createdDocument(PluginCall call, ActivityResult result) {
        recordDocument(call, result, true);
    }

    @ActivityCallback
    private void openedDocument(PluginCall call, ActivityResult result) {
        recordDocument(call, result, false);
    }

    private void recordDocument(PluginCall call, ActivityResult result, boolean writing) {
        pickerInProgress.set(false);
        if (call == null) return;
        Uri uri = result.getData() == null ? null : result.getData().getData();
        if (result.getResultCode() != Activity.RESULT_OK || uri == null) {
            call.resolve(new JSObject().put("cancelled", true));
            return;
        }
        if (!"content".equals(uri.getScheme())) {
            call.reject("The file picker did not return a document URI");
            return;
        }
        // Opening a cloud-backed document may block. Capacitor serializes plugin calls on its plugin thread.
        getBridge().execute(() -> {
            try {
                String name = writing ? call.getString("fileName") : documentName(uri);
                Closeable stream = writing ? getContext().getContentResolver().openOutputStream(uri, "wt")
                    : getContext().getContentResolver().openInputStream(uri);
                if (stream == null) throw new IOException("Missing document stream");
                String id = UUID.randomUUID().toString();
                registerDocument(id, stream);
                JSObject selected = new JSObject().put("id", id).put("name", name);
                if (writing) {
                    pickedOutputs.put(id, uri);
                    selected.put("path", "android-saf:" + id);
                }
                call.resolve(selected);
            } catch (IOException | RuntimeException error) {
                call.reject("Unable to open the selected document", error);
            }
        });
    }

    private String documentName(Uri uri) {
        try (Cursor cursor = getContext().getContentResolver().query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) return cursor.getString(0);
        } catch (RuntimeException ignored) {
            // The display name is optional; the document stream may still be readable.
        }
        return "deep-student-backup.zip";
    }

    private void registerDocument(String id, Closeable stream) throws IOException {
        documents.put(id, stream);
        // The picker callback can still be queued on Capacitor's plugin thread during teardown.
        if (documentsDestroyed) {
            if (documents.remove(id, stream)) stream.close();
            throw new IOException("Document session closed");
        }
    }

    /** An opaque, single-use cache handle. The renderer never supplies or receives a path. */
    static final class ImageExport extends OutputStream {
        private final RandomAccessFile file;

        ImageExport(File cache) throws IOException {
            if (cache == null) throw new IOException("Missing application cache");
            file = new RandomAccessFile(File.createTempFile("image-export-", ".part", cache), "rw");
        }

        @Override public void write(int value) throws IOException {
            file.write(value);
        }

        @Override public void write(byte[] bytes, int offset, int length) throws IOException {
            file.write(bytes, offset, length);
        }

        @Override public void close() throws IOException {
            // Reclaim the cache space on publication, cancellation, errors and activity teardown.
            try (RandomAccessFile owned = file) {
                owned.setLength(0);
            }
        }

        static void abort(Map<String, Closeable> documents, String id) throws IOException {
            Closeable stream = documents.get(id);
            if (stream instanceof ImageExport && documents.remove(id, stream)) stream.close();
        }

        static void publish(Map<String, Closeable> documents, Map<String, ?> pickedOutputs,
                            String id, String targetId, Object expectedSize) throws IOException {
            Closeable source = documents.get(id);
            Closeable target = documents.get(targetId);
            // Claim both handles before copying. closeDocument/teardown can no longer close them mid-copy.
            try (ImageExport staged = source instanceof ImageExport && documents.remove(id, source)
                        ? (ImageExport) source : null;
                 OutputStream out = target instanceof OutputStream && pickedOutputs.remove(targetId) != null
                        && documents.remove(targetId, target) ? (OutputStream) target : null) {
                if (staged == null || out == null) throw new IOException("Invalid export handles");
                long remaining = staged.file.length();
                // Capacitor may decode a JS integer as Integer, Long or Double.
                if (remaining <= 0 || !(expectedSize instanceof Number)
                        || ((Number) expectedSize).doubleValue() != remaining) {
                    throw new IOException("Incomplete image export");
                }
                staged.file.seek(0);
                byte[] buffer = new byte[CHUNK_SIZE];
                while (remaining > 0) {
                    int count = (int) Math.min(remaining, buffer.length);
                    staged.file.readFully(buffer, 0, count);
                    out.write(buffer, 0, count);
                    remaining -= count;
                }
                out.flush();
            }
        }
    }

    @PluginMethod
    public void beginImageExport(PluginCall call) {
        if (call.getData().length() != 0) { call.reject("Unexpected image export arguments"); return; }
        try {
            String id = UUID.randomUUID().toString();
            registerDocument(id, new ImageExport(getContext().getCacheDir()));
            call.resolve(new JSObject().put("id", id));
        } catch (IOException | RuntimeException error) {
            call.reject("Unable to prepare the image export", error);
        }
    }

    @PluginMethod
    public void publishImageExport(PluginCall call) {
        // Capacitor invokes PluginMethods on its plugin thread, including slow SAF providers.
        try {
            ImageExport.publish(documents, pickedOutputs, call.getString("id", ""),
                call.getString("targetId", ""), call.getData().opt("size"));
            call.resolve();
        } catch (IOException | RuntimeException error) {
            call.reject("Unable to publish the image export", error);
        }
    }

    @PluginMethod
    public void abortImageExport(PluginCall call) {
        try {
            ImageExport.abort(documents, call.getString("id", ""));
            call.resolve();
        } catch (IOException | RuntimeException error) {
            call.reject("Unable to close the image export", error);
        }
    }

    @PluginMethod
    public void writeDocumentChunk(PluginCall call) {
        Closeable stream = documents.get(call.getString("id", ""));
        String data = call.getString("data");
        if (!(stream instanceof OutputStream) || data == null || data.length() > MAX_CHUNK_TEXT) {
            call.reject("Invalid document write");
            return;
        }
        try {
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            if (bytes.length > CHUNK_SIZE) throw new IOException("Document chunk too large");
            ((OutputStream) stream).write(bytes);
            call.resolve();
        } catch (IOException | IllegalArgumentException error) {
            call.reject("Unable to write the selected document", error);
        }
    }

    @PluginMethod
    public void readDocumentChunk(PluginCall call) {
        Closeable stream = documents.get(call.getString("id", ""));
        if (!(stream instanceof InputStream)) {
            call.reject("Invalid document read");
            return;
        }
        try {
            byte[] bytes = new byte[CHUNK_SIZE];
            int length = ((InputStream) stream).read(bytes);
            if (length < 0) call.resolve(new JSObject().put("done", true));
            else if (length == 0) call.reject("Document stream did not return any bytes");
            else call.resolve(new JSObject().put("data", Base64.encodeToString(bytes, 0, length, Base64.NO_WRAP)));
        } catch (IOException error) {
            call.reject("Unable to read the selected document", error);
        }
    }

    @PluginMethod
    public void closeDocument(PluginCall call) {
        String id = call.getString("id", "");
        Closeable stream = documents.remove(id);
        // Ordinary saves keep their android-saf: link for openExternal. Cancelled exports return no link.
        if (Boolean.TRUE.equals(call.getBoolean("discard"))) pickedOutputs.remove(id);
        try {
            if (stream != null) stream.close();
            call.resolve();
        } catch (IOException error) {
            call.reject("Unable to close the selected document", error);
        }
    }

    @PluginMethod
    public void decodeHeic(PluginCall call) {
        if (Build.VERSION.SDK_INT < 28) {
            call.reject("HEIC_UNSUPPORTED_OS: Android 9 or later is required");
            return;
        }
        String data = call.getString("data");
        if (data == null || data.isEmpty() || data.length() > (MAX_HEIC_BYTES + 2) / 3 * 4) {
            call.reject("HEIC attachment is empty or larger than 24 MiB");
            return;
        }
        try {
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            if (bytes.length > MAX_HEIC_BYTES) throw new IOException("HEIC attachment is larger than 24 MiB");
            call.resolve(new JSObject().put("data", HeicDecoder.toJpeg(bytes)));
        } catch (IOException | RuntimeException error) {
            call.reject("Unable to decode HEIC on this device", error);
        }
    }

    @androidx.annotation.RequiresApi(28)
    private static class HeicDecoder {
        static String toJpeg(byte[] bytes) throws IOException {
            Bitmap bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes)), (decoder, info, source) -> {
                decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                int width = info.getSize().getWidth();
                int height = info.getSize().getHeight();
                long pixels = (long) width * height;
                if (pixels > MAX_JPEG_PIXELS) {
                    double scale = Math.sqrt((double) MAX_JPEG_PIXELS / pixels);
                    decoder.setTargetSize(Math.max(1, (int) (width * scale)), Math.max(1, (int) (height * scale)));
                }
            });
            try (ByteArrayOutputStream jpeg = new ByteArrayOutputStream()) {
                if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 90, jpeg)) throw new IOException("JPEG encoding failed");
                return Base64.encodeToString(jpeg.toByteArray(), Base64.NO_WRAP);
            } finally {
                bitmap.recycle();
            }
        }
    }

    private void ensureTtsInitialized(Runnable onComplete) {
        synchronized (ttsLock) {
            if (ttsReady && ttsEngine != null) {
                // Run outside the lock below.
            } else if (ttsInitializing) {
                ttsInitWaiters.add(onComplete);
                return;
            } else {
                ttsInitializing = true;
                final int generation = ++ttsInitGeneration;
                ttsInitWaiters.add(onComplete);
                try {
                    final TextToSpeech[] holder = new TextToSpeech[1];
                    TextToSpeech engine = new TextToSpeech(getContext().getApplicationContext(), status -> mainHandler.post(() -> {
                        ArrayList<Runnable> waiters;
                        synchronized (ttsLock) {
                            if (generation != ttsInitGeneration) {
                                if (holder[0] != null) {
                                    try { holder[0].shutdown(); } catch (RuntimeException ignored) { }
                                }
                                return;
                            }
                            ttsInitializing = false;
                            if (status == TextToSpeech.SUCCESS && ttsEngine != null) {
                                ttsReady = true;
                                configureTtsEngineLocked(ttsEngine);
                            } else {
                                ttsReady = false;
                                if (ttsEngine != null) {
                                    try { ttsEngine.shutdown(); } catch (RuntimeException ignored) { }
                                    ttsEngine = null;
                                }
                            }
                            waiters = new ArrayList<>(ttsInitWaiters);
                            ttsInitWaiters.clear();
                        }
                        for (Runnable waiter : waiters) waiter.run();
                    }));
                    holder[0] = engine;
                    ttsEngine = engine;
                    mainHandler.postDelayed(() -> {
                        ArrayList<Runnable> waiters = null;
                        synchronized (ttsLock) {
                            if (generation == ttsInitGeneration && ttsInitializing) {
                                ttsInitializing = false;
                                ttsReady = false;
                                ttsInitGeneration++;
                                if (ttsEngine != null) {
                                    try { ttsEngine.shutdown(); } catch (RuntimeException ignored) { }
                                    ttsEngine = null;
                                }
                                waiters = new ArrayList<>(ttsInitWaiters);
                                ttsInitWaiters.clear();
                            }
                        }
                        if (waiters != null) {
                            for (Runnable waiter : waiters) waiter.run();
                        }
                    }, TTS_INIT_TIMEOUT_MS);
                    return;
                } catch (RuntimeException error) {
                    android.util.Log.w("DeepStudent", "Unable to initialize Android TTS", error);
                    ttsInitializing = false;
                    ttsReady = false;
                    ttsEngine = null;
                    ArrayList<Runnable> waiters = new ArrayList<>(ttsInitWaiters);
                    ttsInitWaiters.clear();
                    for (Runnable waiter : waiters) waiter.run();
                    return;
                }
            }
        }
        onComplete.run();
    }

    private void configureTtsEngineLocked(TextToSpeech engine) {
        try {
            engine.setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build());
        } catch (RuntimeException error) {
            android.util.Log.w("DeepStudent", "Unable to set TTS audio attributes", error);
        }
        engine.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override
            public void onStart(String utteranceId) { }

            @Override
            public void onDone(String utteranceId) {
                if (utteranceId == null) return;
                TtsPlayback playback = activeTtsPlaybacks.get(utteranceId);
                if (playback == null) return;
                if (utteranceId.equals(playback.finalChunkId)) {
                    settleTtsPlayback(playback, null);
                } else {
                    activeTtsPlaybacks.remove(utteranceId, playback);
                }
            }

            @Override
            public void onStop(String utteranceId, boolean interrupted) {
                if (utteranceId == null) return;
                TtsPlayback playback = activeTtsPlaybacks.get(utteranceId);
                if (playback != null) settleTtsPlayback(playback, null);
            }

            @Override
            @SuppressWarnings("deprecation")
            public void onError(String utteranceId) {
                onError(utteranceId, TextToSpeech.ERROR);
            }

            @Override
            public void onError(String utteranceId, int errorCode) {
                if (utteranceId == null) return;
                TtsPlayback playback = activeTtsPlaybacks.get(utteranceId);
                if (playback != null) {
                    settleTtsPlayback(playback, "Android text-to-speech synthesis failed (code " + errorCode + ")");
                }
            }
        });
    }

    private void settleTtsPlayback(TtsPlayback playback, String errorMessage) {
        for (String chunkId : playback.chunkIds) {
            activeTtsPlaybacks.remove(chunkId, playback);
        }
        if (!playback.settled.compareAndSet(false, true)) return;
        if (errorMessage != null) playback.call.reject(errorMessage);
        else playback.call.resolve();
    }

    private void resolveAllActiveTtsPlaybacks() {
        ArrayList<TtsPlayback> snapshot = new ArrayList<>(activeTtsPlaybacks.values());
        activeTtsPlaybacks.clear();
        for (TtsPlayback playback : snapshot) {
            if (playback.settled.compareAndSet(false, true)) {
                playback.call.resolve();
            }
        }
    }

    private static ArrayList<String> splitTtsChunks(String text, int maxLength) {
        ArrayList<String> chunks = new ArrayList<>();
        int limit = Math.max(256, maxLength);
        int start = 0;
        int len = text.length();
        while (start < len) {
            int end = Math.min(len, start + limit);
            if (end < len) {
                int split = -1;
                for (int i = end - 1; i > start + limit / 2; i--) {
                    char c = text.charAt(i);
                    if (c == '\n' || c == '.' || c == '!' || c == '?' || c == '。' || c == '！' || c == '？' || c == '；' || c == ';' || c == ' ') {
                        split = i + 1;
                        break;
                    }
                }
                if (split > start) end = split;
            }
            String piece = text.substring(start, end).trim();
            if (!piece.isEmpty()) chunks.add(piece);
            start = end;
        }
        return chunks;
    }

    private static void applyTtsLanguage(TextToSpeech engine, String rawLang) {
        if (rawLang == null || rawLang.trim().isEmpty()) return;
        String tag = rawLang.trim().replace('_', '-');
        Locale requested = Locale.forLanguageTag(tag);
        if (requested == null || requested.getLanguage() == null || requested.getLanguage().isEmpty()) return;
        int result = engine.setLanguage(requested);
        if (result != TextToSpeech.LANG_MISSING_DATA && result != TextToSpeech.LANG_NOT_SUPPORTED) return;
        Locale base = new Locale(requested.getLanguage());
        if (!base.equals(requested)) {
            int baseResult = engine.setLanguage(base);
            if (baseResult != TextToSpeech.LANG_MISSING_DATA && baseResult != TextToSpeech.LANG_NOT_SUPPORTED) return;
        }
        android.util.Log.w("DeepStudent", "Requested TTS language unavailable: " + tag);
    }

    @PluginMethod
    public void ttsCheckAvailable(PluginCall call) {
        ensureTtsInitialized(() -> {
            boolean available;
            synchronized (ttsLock) {
                available = ttsReady && ttsEngine != null;
            }
            call.resolve(new JSObject().put("available", available));
        });
    }

    @PluginMethod
    public void ttsSpeak(PluginCall call) {
        String rawText = call.getString("text");
        if (rawText == null || rawText.trim().isEmpty()) {
            call.resolve();
            return;
        }
        final String text = rawText.trim();
        final String lang = call.getString("lang");
        final double rawRate = call.getDouble("rate", 1.0);
        final double rawVolume = call.getDouble("volume", 1.0);
        final float rate = (float) Math.max(0.25, Math.min(4.0, Double.isFinite(rawRate) ? rawRate : 1.0));
        final float volume = (float) Math.max(0.0, Math.min(1.0, Double.isFinite(rawVolume) ? rawVolume : 1.0));

        ensureTtsInitialized(() -> {
            synchronized (ttsLock) {
                if (!ttsReady || ttsEngine == null) {
                    call.reject("Android text-to-speech engine is unavailable");
                    return;
                }
                resolveAllActiveTtsPlaybacks();
                applyTtsLanguage(ttsEngine, lang);
                ttsEngine.setSpeechRate(rate);

                int maxLen = TextToSpeech.getMaxSpeechInputLength();
                ArrayList<String> chunks = splitTtsChunks(text, maxLen > 0 ? Math.min(maxLen, 3600) : 3600);
                if (chunks.isEmpty()) {
                    call.resolve();
                    return;
                }
                String baseId = UUID.randomUUID().toString();
                ArrayList<String> chunkIds = new ArrayList<>(chunks.size());
                for (int i = 0; i < chunks.size(); i++) {
                    chunkIds.add(baseId + ":" + i);
                }
                TtsPlayback playback = new TtsPlayback(call, chunkIds.get(chunkIds.size() - 1), chunkIds);
                for (String chunkId : chunkIds) {
                    activeTtsPlaybacks.put(chunkId, playback);
                }
                Bundle params = new Bundle();
                params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, volume);
                for (int i = 0; i < chunks.size(); i++) {
                    int mode = i == 0 ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD;
                    int status = ttsEngine.speak(chunks.get(i), mode, params, chunkIds.get(i));
                    if (status != TextToSpeech.SUCCESS) {
                        settleTtsPlayback(playback, "Android text-to-speech failed to start");
                        return;
                    }
                }
            }
        });
    }

    @PluginMethod
    public void ttsStop(PluginCall call) {
        synchronized (ttsLock) {
            resolveAllActiveTtsPlaybacks();
            if (ttsEngine != null) {
                try { ttsEngine.stop(); } catch (RuntimeException ignored) { }
            }
        }
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        documentsDestroyed = true;
        synchronized (ttsLock) {
            ttsInitGeneration++;
            ttsInitializing = false;
            ttsReady = false;
            ttsInitWaiters.clear();
            resolveAllActiveTtsPlaybacks();
            if (ttsEngine != null) {
                try {
                    ttsEngine.stop();
                    ttsEngine.shutdown();
                } catch (RuntimeException ignored) { }
                ttsEngine = null;
            }
        }
        for (Map.Entry<String, Closeable> entry : documents.entrySet()) {
            if (!documents.remove(entry.getKey(), entry.getValue())) continue;
            try { entry.getValue().close(); } catch (IOException ignored) { }
        }
    }
}

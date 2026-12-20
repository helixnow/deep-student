# 06 · Backups, Cloud Sync, Mobile & WebUI / PWA

> Keep an independent backup before migrating or upgrading. Sync propagates edits and deletions. A backup preserves the data available at a particular time.

![Local backups and data governance overview](../images/en/data-sync-desktop-light.webp)

---

## 1. Local Backups & Automatic `pre_restore` Safety Snapshots

Before replacing a device, include every data tier and all attachments, enter a backup password, and check that the result supports a full restore.

1. **Choose a backup tier & backup password**: Open **Settings → Data & Sync** and pick how much to include when running a backup or clicking **Export Backup** (ZIP):
   - **Core Data (Essential)** — chat history, study file catalog, flashcards, mistakes, and settings.
   - **Important Data (Recommended)** — Core Data plus AI usage statistics and note attachments.
   - **Rebuildable Data (Optional)** — adds local knowledge-search indexes (these can always be regenerated).
   - **Large Assets (Media Files)** — full archive including PDFs, images, audio, and video files.
   - **Password-protected exports** encrypt the databases, notes, files and credentials inside the ZIP. The outer manifest and checksums are readable. Keep the password separately. Some older exports protected only credentials.
   - **Password-free exports** omit local secrets. Notes, chats and attachments remain readable, and the portable archive cannot restore a device.
   - **Scheduled backups** on desktop and WebUI retain recoverable snapshots in app storage and separate unencrypted portable ZIPs in the configured folder. Retention applies separately to these two groups. Keep a password-protected backup off the device as well. Native mobile supports manual exports.
2. **Restore a backup** by checking its source device, date, scope and validation result. Save unsynced work, pause automatic sync and confirm the restore. Restart to activate the restored data. If the automatic restart fails, close and reopen the app.
3. **Undo a restore** by selecting the pre-restore safety snapshot from the correct time. Missing attachments can leave a partial copy that cannot restore the full device. Native mobile requires a safety copy before replacing the current data. Automatic sync pauses after restore. The recovery process preserves the destination device’s cloud account when available. Reconnect it if prompted. Check the cloud server and folder before enabling it again. The next sync can reapply remote changes and deletions. On desktop, check the scheduled backup folder and switch as well.
4. **Export a redacted diagnostic bundle for troubleshooting**: Under **Settings → General → Diagnostics and feedback** (or press `⌘/Ctrl+K` and run **Export diagnostic bundle**), DeepStudent collects current and legacy logs plus a frontend diagnostics snapshot into a redacted ZIP — automatically stripping credentials and local paths and never including databases or user documents. *(Desktop saves the ZIP locally; self-hosted WebUI triggers a direct browser ZIP download; the **Android native app** supports exporting and invoking the system share sheet (**Share ZIP**); only **iOS** does not yet support share export.)*

A browser connected to a self-hosted WebUI operates on server data. Backups created there belong to the server.

---

**Check the archive before sharing.** Excluding trash from a portable ZIP skips identifiable deleted chats, notes, files and their exclusive attachments. Shared images, separately saved copies and older data without migration links can remain. A full encrypted backup retains trash. Keep damaged backups, correct storage issues, and verify again or choose another verified full copy.

After a restore, open **Sync → Record snapshots and restore history → View records** to read or copy the original device’s conflicts, quarantined changes, and prior actions. These records are read-only. Compare any restored local edits with the current cloud version before resolving a conflict.

If a backup is missing card media, create a new backup on a device where the images and audio still work. If two devices use the same filename for different files and ownership is unclear, sync pauses. Back up both devices before correcting the references.

If a question or schedule changes while you review, the old rating is not saved. **Reload question** clears your answer and loads the latest version. A submitted paper keeps the grade for the question you saw. It does not apply that grade to a changed question in the bank.

## 2. Cloud Sync: WebDAV, S3, End-to-End Encryption & Weak-Network Recovery

Notes, cards, FSRS7 review state, exercises, answers, chats, tasks and focus sessions sync as records. Attachments and Anki media transfer separately. Agent workspace databases sync between desktop and self-hosted WebUI installations. The native mobile app can receive the workspace index without its database. Make the full encrypted backup on the computer that has the original. A phone that restored a complete workspace can carry the database into another full backup. Restore that backup on a computer to continue editing. Check pending files before retiring a device. Daily study-time totals, media positions and subtitles, mind-map history and custom card templates travel with backups. Adding per-device daily totals could double-count shared history.

**Question review schedules and totals sync across devices.** The question review calendar and streak use this device’s individual review entries. For example, two reviews on a laptop and one on a phone may appear as three in the plan, while each calendar still shows the reviews done on that device. Flashcard rating logs sync separately. Use a full encrypted backup to transfer a question review calendar. Restoring replaces the destination data, so save any existing work first.

If a database shows **Unknown**, refresh the status before retiring a device. Even two apps with the same version label can have different database versions. Keep independent full backups, update and restart the older device and sync again. If some databases are newer on one side and others are newer on the other, update both devices to compatible versions.

### Supported Cloud Protocols by Platform

| Platform | WebDAV | S3-Compatible (AWS S3, R2, MinIO, OSS…) | FTP (Experimental) |
|---|---|---|---|
| **Desktop App** (Windows / macOS / Linux) | Supported | Supported | Supported |
| **Desktop WebUI / PWA** | Supported | Supported | Supported |
| **Mobile WebUI / PWA** | Supported | Supported | Hidden |
| **Android Native App** | Supported | Not supported | Not supported |

*(Tip: If you sync between Desktop and the Android native app, pick **WebDAV** so every device shares the same folder. If you use Desktop + Mobile WebUI in your phone browser, both WebDAV and S3 work seamlessly.)*

### Configure Cloud Storage Safely (Credential Masking, Plaintext Guard & E2EE)

1. Open **Settings → Data & Sync → Sync → Cloud Storage** and enter your **WebDAV** details (**App-specific password** recommended) or **S3** details (**Endpoint URL**, **Bucket**, **Access Key ID**, **Secret Access Key**, and **Use Path Style** for self-hosted services like MinIO).
   - **Saved login credentials** stay hidden. Leave the password field blank only when the app offers to reuse it for the same service and account. A new server, username, S3 bucket, region, access key ID, addressing mode, FTP port or TLS setting can require a fresh password or secret key. Test the connection before saving.
   - **The encryption password is separate.** If the app offers to keep it for another account, first check which password protects the destination. If an older installation has a saved password without a linked account, keep the old password safe. Enter the intended encryption password or explicitly confirm disabling encryption before saving. Existing encrypted backups still need their original password.
   - **HTTPS/FTPS by default (explicit plaintext opt-in)**: Use `https://` or `ftps://` whenever possible. Non-loopback plaintext **HTTP** WebDAV / S3 (such as a LAN S3 server) and plaintext **FTP** are blocked by default unless you explicitly confirm and persist the plaintext opt-in (**Use Plaintext Anyway**).
   - **Unsaved-draft sync guard**: If you edit the cloud storage form (for example, changing the server URL or encryption password) without saving, DeepStudent displays an **Unsaved cloud storage changes** warning and prompts you to click **Save Configuration** before syncing so a sync never runs with outdated settings.
2. **Enable End-to-End Encryption (E2EE)**: Set one encryption password and use that exact same password on every device linked to the same cloud folder. Your study data is encrypted on your device before upload — the cloud provider never sees readable notes or cards.
   - **Whole-package cloud archive rules**: Cloud whole-package backups (**Backup to Cloud Now**) upload a **complete ZIP archive** with **no incremental delta transfer** (WebDAV and desktop/WebUI S3 support resumable transfers; Android supports WebDAV only).
   - **Without a cloud E2EE password**: A cloud whole-package backup strips local secrets as a **portable archive** and **cannot slot-restore** (slot restore is refused and your current data is left unchanged).
   - **No silent downgrade to plaintext**: If cloud E2EE is enabled on your device but the local encryption password cannot be read, export is **refused** rather than silently downgrading to an unencrypted or portable archive.
3. **Turn on Auto Sync & resolve conflicts safely**:
   - Under Sync settings, enable **Auto Sync** (**Every 15 minutes**, **Every hour**, or **Every 6 hours**).
   - If two offline devices edit the same item, resolve each item in **Record Conflicts** using **Keep Local**, **Use Cloud**, **Keep Both** (applies the cloud version to the original item and saves your local edits as a localized dated conflict copy so nothing is lost), or **Manual Merge**. **Whole-database overwrite has been retired** to prevent accidental data loss.
   - **Persistent global conflict badge**: Unresolved sync conflicts surface a persistent global conflict badge in the Desktop top status bar (**Conflicts N**) and Mobile top header (**N conflict(s)**) that stays visible until every conflict is resolved.

Opening Settings and refreshing history only read the cloud folder. A dash in the version count means history is unavailable. Check the account, path, network and permissions before choosing **Test connection**. WebDAV and FTP may create a missing folder during this test. If another window changes the account or folder, reopen sync settings and verify the destination.

### First sync and missing records

- **Joining an existing folder**. Back up any work unique to this device, check the server and path, then sync. Open a recent note and an attachment. Daily study totals, playback positions and previous mind map versions travel in backups. They do not automatically add up across devices.
- **Starting a new folder**. On the device with the complete collection, check the destination and choose **Initialize from this device**. This publishes eligible active records. Keep an independent full backup for data outside the sync scope.
- **After restoring an older backup**. Check the destination device's cloud settings before enabling auto sync. The next two-way sync can bring back remote edits and deletions. Resolve pending changes, conflicts and quarantined items. If another device still lacks older records, choose **Check for missing records**, check the folder and count, then **Add missing records**. When the history is incomplete, the app cannot safely tell a missing record from an intentional deletion. Keep the original folder and use a new, empty one for a separate migration.
- **After a dropped connection**. Let one device finish before syncing another. Some writes may already have reached the server. Wait for a previous lock to expire if needed and leave its files in place.
- **Checking a backup**. In version history, select **Import only** to inspect a copy in your backup list without replacing current data or restarting. Keep any unlisted files found by a repository check. A missing manifest entry can hide the only copy. A portable archive cannot restore a device. Treat a partially encrypted legacy ZIP as readable study material.

- **Changing accounts or folders**. Send pending edits and deletions to the original folder first. If it is unavailable or an upgrade left several possible destinations, verify a full encrypted backup with attachments. Restore it into a separate data space, check your work and initialize a new empty folder. Keep the original data space.
- **Deleted on one device and edited on another**. If upload stops, use two-way sync and resolve the conflict. Upgrade older devices before reconnecting them.
- **Recovering an unlisted file**. Choose **Recover and import only** after checking the folder and file name. The app checks the size and checksum against the backup manifest when available. Without that information it accepts only an encrypted backup that the saved password can verify. The cloud copy and current records stay in place. Verify the imported copy before considering a restore.

If another window changes the cloud account or folder between import and restore, the app stops before replacing current data. The imported backup stays in the local list. Check the account, folder and backup ID before you decide whether to restore that local copy.

Cloud transfers use temporary ZIPs. Normal completion releases those copies. Keep personal exports, local backups and files needed to resume an unfinished import. An unexpected exit may leave temporary files on the device.

### When learning records disagree

- **Two devices answered the same question.** Review both totals, the combined count and the latest answer. If the question and its history support a merge, confirm it to count each shared submission once. Choosing one side keeps its progress. Keeping both creates two questions. If a device reset progress, check which version you want to keep.
- **The same answer received different grades.** Compare both grades and any later attempts. A grade decision also updates the submission, question totals and related mastery entry. Check again if the records changed while you were deciding.
- **One device deleted a parent item.** Check related cards and ratings, tasks or messages before deciding. Selecting the deleted version may also remove those items. Sync again and open the retained records on both devices.
- **A task is in the trash on one device and permanently deleted on another.** Keeping it in the trash lets you restore it later. Restoring a parent brings back only the subtasks trashed with it. Permanent deletion removes all its subtasks, including ones trashed earlier, and keeps the list.
- **Two copies of a file show different pages.** Check the bookmarks and reading position for each entry. If an older version lacks enough history to distinguish the entries, make a separate full backup on each device before proceeding.

### Checking a cloud password mismatch

The `.encryption-marker` file records the folder's encryption status. Older markers may lack password verification. A device using a different password may have registered first. Damage or a different cloud path can also prevent verification.

1. Pause sync and uploads on all devices. Preserve the entire original folder, including the marker, `backups/` and `manifests/`. Save a separate local copy of any readable data.
2. Check the account, server, path and original password. Use **Import only** on a known encrypted version to check whether it decrypts and passes validation. Keep any error message. Avoid restoring over your current data to test a password.
3. Correct mismatched settings on other devices. If verification still fails and one device has the complete collection, make an independent encrypted backup and initialize a new, empty folder. Confirm another device can read it before reconnecting the rest.

<details>
<summary>Optional security note: End-to-end encryption details</summary>

When E2EE is enabled, DeepStudent derives encryption keys locally on your device from your passphrase using modern authenticated encryption and memory-hard key derivation, and refuses to silently mix unencrypted legacy cloud files with encrypted sync sessions (preventing accidental downgrade). Keep your encryption passphrase in a password manager — it cannot be recovered from the cloud server if forgotten.

</details>

---

## 3. One-Tap QR Device Pairing & 3-Way Fallback

**What you want to do**: Connect a second laptop, phone, or browser to your cloud sync and AI providers in 20 seconds — without retyping long S3 keys, E2EE passphrases, or API keys.

### On Your Existing Device

1. Open **Settings → Data & Sync → Sync → QR Sync & Cross-Device One-Tap Pairing** and stay on **Generate QR on this device**.
2. Check what you want to transfer: **Cloud sync config & secrets**, **AI vendor configs & API keys**, and **Skill / plugin sync preferences**. *(If cloud storage hasn't been saved yet, DeepStudent warns you clearly so you don't generate an incomplete pairing code.)*
3. Enter a 6-digit PIN or click **Quick Random PIN & QR**. The QR code and pairing text contain the selected settings. Transfer study data separately by syncing or restoring. **Sync before pairing** checks the destination first. A two-way sync can receive deletions. An empty folder requires confirmation before publishing local records. Keep the PIN separate from the pairing code.
   - **15-minute pairing TTL**: Every pairing code is valid for **15 minutes** (the exact expiration time is shown beside the code). Once expired, the new device rejects it and you simply generate a fresh code on the source device.
   - **Non-blocking endpoint notices**: If your saved cloud endpoint points to a **loopback** address (`localhost` / `127.0.0.1`), a **private LAN** IP (requiring both devices on the same Wi-Fi/LAN), or **plaintext HTTP under an HTTPS WebUI** (where browsers may block mixed content), DeepStudent displays a non-blocking warning so you can spot reachability issues before scanning.

### On Your New Device (Camera, Full Screenshot, or 3-Way Fallback)

1. Open **Scan / Join on new device** and choose one of three ways to import:
   - Click **Scan with camera** to scan directly off your other screen.
   - Click **Import from QR image** — DeepStudent can decode the pairing QR code straight from a **full uncropped screenshot** as well as a downloaded QR image.
   - **3-Way Fallback if an image cannot be decoded**: DeepStudent presents clear one-click recovery options right in place:
     1. Click **Paste pairing code instead** to paste the encrypted pairing text code directly.
     2. Crop tightly around the QR code (keeping its white border) and click **Choose another image**.
     3. Enter the **6-digit PIN** shown on the source device to decrypt and apply.
2. Click **Apply Configuration** (or **Apply & Pull Cloud Data** to sync your study library down immediately, followed by **Run Bidirectional Sync Now** whenever you like).

**What you get**: A newly paired phone or laptop configured with your cloud sync, E2EE password, and AI providers in seconds.

---

## 4. Mobile & Compact Screens (360px Phone Ergonomics)

Whether you use the **Android native app** or open **Mobile WebUI** in your phone browser, DeepStudent is tuned for comfortable one-handed study down to **360px** screen width:

![Mobile one-handed chat and study layout](../images/en/mobile-mobile-light.webp)

- **Smart Dock Reveal Handle & Typing Clearance**: Whenever you tap into the chat composer to type, the bottom **Dock** automatically tucks out of the way so it never covers the Send button or overlaps your phone keyboard. Whenever you want to switch apps, tap or swipe up the compact bottom **`Dock`** handle pill — and tap **Collapse Dock** to tuck it back away.
- **In-Flow Sidebar Bar, 360px Zoom Polish & Stability**: Inside narrow windows, the sidebar bar sits cleanly in-flow rather than floating on top of page titles or action buttons; at 360px width and 130% zoom, composer pills, Files grid titles, batch toolbars, and drawer labels stay unclipped, and mobile state-loop hangs are eliminated.
- **On-the-go workflows**: Review daily FSRS flashcards, read notes with math formulas, ask Companion Q&A during lectures, and share links or files directly into DeepStudent from Android's system share sheet.

---

## 5. Self-Hosted WebUI & PWA

**What you want to do**: Host DeepStudent on a home server, NAS, or VPS and open your study workspace from any computer or phone browser — or install it like a native app on your home screen.

![Self-hosted WebUI running full Study Desktop in a desktop browser](../images/en/webui-pwa-desktop-light.webp)

1. **Adaptive interface by screen size**:
   - **Desktop-width browser**: Runs the **full windowed Study Desktop** by default — the same Dock, multi-window tiling, and 4 stage presets as the Desktop app (you can still switch to classic single-pane layout in Settings if you prefer).
   - **Phone / narrow browser**: Automatically switches to the touch-friendly mobile shell with the compact **Dock** handle and in-flow sidebar.
2. **Sign in & install as a PWA**: Sign in with your server token (persisted via a 30-day session cookie), then use your browser's **Install App** / **Add to Home Screen** option for a clean, distraction-free full-screen study window.
3. **Full study loop, fast-fail startup checks & browser diagnostics download**: Self-hosted WebUI runs the full DeepStudent study backend with fast-fail startup checks, so Chat with Long-Term Memory, PDF reading and highlights, Markdown notes, Mind Maps, Flashcards with **full `.apkg` embedded media parity**, Question Sets, **WebDAV + S3** cloud sync, **Export diagnostic bundle** (direct browser ZIP download), **Plugin Manager**, **AI Plugin Workshop**, `.dspack` / `.dstuplugin` packages, **Safe Mode**, and **WeChat iLink** all work right in WebUI. Connecting a configured remote browser session also unlocks the interactive **Built-in Study Browser** right inside WebUI. *(Only local OS integrations — such as the local embedded desktop browser, local **AnkiConnect**, global OS hotkeys, and the desktop auto-updater — remain Desktop-only.)*

---

## Quick Links Back

- Back to the English User Guide index → [DeepStudent User Guide (English)](./README.md)
- Revisit the 3-Minute Quickstarts → [01 · Quickstart & Three-Minute Workflows](./01-quickstart.md)
- Need the full 21-chapter Chinese documentation? → [Chinese User Guide](../README.md)

<!-- Baseline: DeepStudent v0.20.23 (2026-12-07) -->

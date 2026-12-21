# 06 · Backups, Cloud Sync, Mobile & WebUI / PWA

> Keep an independent backup before migrating or upgrading. Sync propagates edits and deletions. A backup preserves the data available at a particular time.
>
> This chapter covers v0.20.26 and the v0.20.27 development preview. Check your version before relying on scheduled recovery points or using preview-only sync and mobile controls.

![Local backups and data governance overview](../images/en/data-sync-desktop-light.webp)

---

## 1. Local Backups & Automatic `pre_restore` Safety Snapshots

**Before changing devices**, make a separate password-protected export, verify that it supports a full restore and store it off the device. Keep the password separately.

1. **Export a backup for another device.** Open **Settings → Data & Sync → Backup → Export Backup**.
   - Leave **Use tiered backup** off. Include all data and attachments. If shown, enable **Include Assets** without limiting asset types. Set a **Backup password**.
   - Select **Also add to backup list** if you want to keep a copy in the app as well. Check the backup result for full restore support before retiring your old device.
   - Use a tiered export only when you need selected material. A partial archive cannot restore a device.
   - A local restore point stays in app storage. Export a separate file to take it to another device.
   - **Password-protected exports** encrypt the databases, notes, files and credentials inside the ZIP. The outer manifest and checksums are readable. Keep the password separately. Some older exports protected only credentials.
   - **Password-free exports** omit local secrets. Notes, chats and attachments remain readable, and the portable archive cannot restore a device.
   - **Scheduled backups in v0.20.26** create an unencrypted portable ZIP in the backup folder. Choose a trusted directory. That ZIP cannot restore a device. On native mobile, use manual exports.
   - **v0.20.27 development preview.** Desktop and self-hosted WebUI also keep a verified recovery point in private app storage. The retention limit applies separately to these recovery points and the portable ZIPs. Changing the backup folder changes where the ZIPs go.
2. **Restore a backup.** Check the source device, date, scope and validation result. Save unsynced work, pause automatic sync, then confirm. Restart or reload when prompted. If an automatic restart fails, close and reopen the app. Verify recent notes, attachments and review progress.
3. **If you restored the wrong version**, inspect the safety copy made before the restore. It can be incomplete if databases or attachments were missing. If it cannot restore the device, choose a verified full backup. Native mobile has no manual data slot switch. Check the cloud account, server, folder and scheduled backups before turning sync back on. Sync can reapply remote edits and deletions.
4. **Export diagnostics for troubleshooting.** Open **Settings → General → Diagnostics and feedback → Export diagnostic bundle**. The ZIP contains redacted logs and a frontend snapshot. **Include detailed AI request logs** is off by default. If you turn it on, logs can contain study material. Inspect the ZIP before sharing it. Desktop saves the file locally, WebUI downloads it in the browser and Android offers **Share ZIP**.

A browser connected to self-hosted WebUI operates on the server’s library. Local recovery points created there stay on the server. Keep an exported backup somewhere independent of that server.

---

**Check the archive before sharing.** Excluding trash from a portable ZIP skips identifiable deleted chats, notes, files and their exclusive attachments. Shared images, separately saved copies and older data without migration links can remain. A full encrypted backup retains trash. Keep damaged backups, correct storage issues, and verify again or choose another verified full copy.

**v0.20.27 development preview.** After restoring, open **Sync → Record snapshots and restore history → View records** to inspect the original device’s conflicts, quarantined changes and prior actions. These records are read-only. Compare restored local edits with the current cloud version before resolving a conflict.

If a backup is missing card media, create a new backup on a device where the images and audio still work. If two devices use the same filename for different files and ownership is unclear, sync pauses. Back up both devices before correcting the references.

If a question or schedule changes while you review, the old rating is not saved. **Reload question** clears your answer and loads the latest version. A submitted paper keeps the grade for the question you saw. It does not apply that grade to a changed question in the bank.

## 2. Cloud Sync: WebDAV, S3, End-to-End Encryption & Weak-Network Recovery

**Sync scope in the v0.20.27 development preview.** Notes, cards, review state, exercises, answers, chats, tasks and focus sessions sync as records. Attachments and Anki media transfer separately. Agent workspace databases sync between desktop and self-hosted WebUI installations. The native mobile app can receive the workspace index without its database. Make the full encrypted backup on the computer holding the original. A phone that restored a complete workspace can carry that database into another full backup. Restore it on a computer to continue editing. Verify pending files before retiring a device.

Daily study-time totals, media positions and subtitles, mind map history and custom card templates travel with backups. Adding per-device totals could double-count shared history. On v0.20.26, verify the actual files, backup scope and recovery status shown on each device.

**Question review schedules and totals sync across devices.** The question review calendar and streak use this device’s individual review entries. For example, two reviews on a laptop and one on a phone may appear as three in the plan, while each calendar still shows the reviews done on that device. Flashcard rating logs sync separately. Use a full encrypted backup to transfer a question review calendar. Restoring replaces the destination data, so save any existing work first.

If a database shows **Unknown**, refresh the status before retiring a device. Even two apps with the same version label can have different database versions. Keep independent full backups, update and restart the older device and sync again. If some databases are newer on one side and others are newer on the other, update both devices to compatible versions.

### Supported Cloud Protocols by Platform

| Platform | WebDAV | S3-Compatible (AWS S3, R2, MinIO, OSS…) | FTP (Experimental) |
|---|---|---|---|
| **Desktop App** (Windows / macOS / Linux) | Supported | Supported | Supported |
| **Desktop WebUI / PWA** | Supported | Supported | Supported |
| **Mobile WebUI / PWA** | Supported | Supported | Unavailable |
| **Android Native App** | Supported | Not supported | Not supported |

For desktop and native Android, choose WebDAV. When a phone browser opens an existing WebUI server, it sees that server’s library directly. FTP can appear disabled on phones.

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
   - **Keep Latest** is a sync strategy. To handle one record, open **Record Conflicts** and compare both versions. Choose **Keep Local**, **Use Cloud**, **Keep Both** or **Manual Merge** where available. Some records have different actions depending on related data and deletions.
   - **Persistent global conflict badge**: Unresolved sync conflicts surface a persistent global conflict badge in the Desktop top status bar (**Conflicts N**) and Mobile top header (**N conflict(s)**) that stays visible until every conflict is resolved.

Opening Settings and refreshing history only read the cloud folder. A dash in the version count means history is unavailable. Check the account, path, network and permissions before choosing **Test connection**. WebDAV and FTP may create a missing folder during this test. If another window changes the account or folder, reopen sync settings and verify the destination.

### First sync and missing records

**v0.20.27 development preview.** The actions for initializing a folder, checking for missing records and recovering unlisted files below may be unavailable on v0.20.26. If another device deletes a record after you check for missing records, the earlier confirmation expires. Check again and review the new list, local copy and any conflicts before continuing.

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

## 3. Pair a device with a QR code or text code

Pairing transfers the settings you select. Move study materials separately with sync or a verified backup. Keep the QR code, screenshots and text code private. They can contain cloud credentials and API keys. Send the PIN separately.

### On Your Existing Device

1. Open **Settings → Data & Sync → Sync → QR Sync & Cross-Device One-Tap Pairing** and stay on **Generate QR on this device**.
2. Check what you want to transfer: **Cloud sync config & secrets**, **AI vendor configs & API keys**, and **Skill / plugin sync preferences**. *(If cloud storage hasn't been saved yet, DeepStudent warns you clearly so you don't generate an incomplete pairing code.)*
3. Enter a 6-digit PIN or click **Quick Random PIN & QR**. The QR code and pairing text contain the selected settings. Transfer study data separately by syncing or restoring. **Sync before pairing** checks the destination first. A two-way sync can receive deletions. An empty folder requires confirmation before publishing local records. Keep the PIN separate from the pairing code.
   - **15-minute pairing TTL**: Every pairing code is valid for **15 minutes** (the exact expiration time is shown beside the code). Once expired, the new device rejects it and you simply generate a fresh code on the source device.
   - **Non-blocking endpoint notices**: If your saved cloud endpoint points to a **loopback** address (`localhost` / `127.0.0.1`), a **private LAN** IP (requiring both devices on the same Wi-Fi/LAN), or **plaintext HTTP under an HTTPS WebUI** (where browsers may block mixed content), DeepStudent displays a non-blocking warning so you can spot reachability issues before scanning.

### On your new device

1. Open **Scan / Join on new device**. Bring in the pairing code in one of three ways.
   - Choose **Scan with camera** and scan the code on the other screen.
   - Choose **Import from QR image** and select a screenshot or saved QR image.
   - Paste the pairing text copied from your existing device.
2. If the image cannot be read, crop around the QR code while keeping its white border and select **Choose another image**. Alternatively, choose **Paste pairing code instead**.
3. After the pairing code appears, enter the **six-digit PIN** from the original device. The PIN alone cannot connect a device.
4. Choose **Apply Configuration** to save the selected settings. To receive study records immediately, check the destination folder and choose **Apply & Pull Cloud Data**.
5. Before choosing **Run Bidirectional Sync Now**, check both copies and back up unsynced work. Two-way sync can apply deletions.

On the second device, check the configured account and open a recent note and attachment before retiring your old device.

---

## 4. Android and phone browsers

![Mobile conversation drawer and app shortcuts](../images/en/mobile-mobile-light.webp)

- **Switch apps.** Open the drawer using the menu button or swipe from the left edge. Choose a conversation at the top or use the app shortcuts below. On Android, use the system share sheet to send a file or link to DeepStudent.
- **Update Android.** Open the download link in the update prompt or get the APK from [GitHub Releases](https://github.com/helixnow/deep-student/releases/latest). Follow Android’s installation prompts. Keep a verified backup before upgrading.
- **v0.20.27 development preview.** On Android, choose a language and select a study task before configuring a model. Conversation search stays available with a short history. Choose **Content** to jump to a matching message. In the full-screen Library, Back exits multi-select or clears the selection before leaving the current folder.

---

## 5. Self-Hosted WebUI & PWA

![Self-hosted WebUI running Study Desktop in a desktop browser](../images/en/webui-pwa-desktop-light.webp)

A self-hosted server stores the library and runs the application. A browser on your phone or laptop connects to that library. Avoid running the desktop app and server against the same data directory at the same time.

1. **Start from source.** On the computer hosting WebUI, install Node.js 24 or later. From the project root, run `npm ci --legacy-peer-deps`, then `npm run build:web` and `npm run web:prod` in order. For development, use `npm run web` after installing dependencies.
2. **Sign in.** Use the URL printed at startup. The access token in that link can be used again while valid, even after the browser removes it from the address bar. Keep the full link, terminal screenshots and logs containing the token private. Browser sessions last up to 30 days. Sign in again after a server restart.
3. **Connect another device.** By default the server listens on `127.0.0.1`, which is reachable only from the host computer. For a phone or another computer, configure a reachable address and restrict access to the intended users. See the [deployment guide](https://github.com/helixnow/deep-student/blob/main/docs/WEBUI-AND-PWA.md). Model credentials and study data are kept on the server.
4. **Install a shortcut.** In a compatible browser, use **Install App** or **Add to Home Screen**. PWA installation requires HTTPS or localhost on the same computer. Plain HTTP on a LAN address can open the site but cannot install the PWA. A shortcut still needs a connection to the server.
5. **Check desktop-only features.** WebUI needs a managed remote browser for the built-in browser. Native window sharing, system-wide hotkeys and the desktop updater require the desktop app.
6. **Update a self-hosted installation.** Back up the server data first. After updating the source, install the matching dependencies, rebuild the web app and restart the service using the commands in step 1.

---

## Quick Links Back

- Back to the English User Guide index → [DeepStudent User Guide (English)](./README.md)
- Revisit the 3-Minute Quickstarts → [01 · Quickstart & Three-Minute Workflows](./01-quickstart.md)
- Need the full 21-chapter Chinese documentation? → [Chinese User Guide](../README.md)

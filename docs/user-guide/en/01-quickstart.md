# 01 · Quickstart & Three-Minute Workflows

> Open your first study file, choose how to use AI and try a short workflow with your own notes or a past exam. The steps cover v0.20.26. Changes in the v0.20.27 development preview are marked separately.

## First Run in 3 Steps

1. **Review the agreement.** Install the package for your platform from [GitHub Releases](https://github.com/helixnow/deep-student/releases/latest). If the system reports a damaged or unverifiable file, check the source and download it again. Stop if verification still fails. When prompted, read the User Agreement, Privacy Policy and Content Usage Guidelines. If you agree, select the checkbox and choose **Agree & Continue**.
2. **Choose a starting task.** In **Welcome to DeepStudent**, choose your language and select **Import your study materials**, **Ask AI & take notes** or **Make flashcards & review**. Choose **Get started** to open the selected app. You can also choose **Just look around first** before selecting a task. Reading documents, taking notes and reviewing existing cards work without a model.
3. **Connect a model when you need AI.** Use **Connect an AI Service** on the welcome screen or open **Settings → Model Service**. If Chat needs a model, select **Configure AI Model** near the message box. In a narrow window you may see only a key icon. Your draft stays in the box.

![Study Desktop with Chat, Flashcards and a daily study overview](../images/en/workbench-desktop-light.webp)

### Choose a connection method

The app includes 15 preset providers. Your provider determines model access and costs.

- **API key.** Choose **Paste Key**, enter the key and check the provider before selecting **Connect & Set Up**. Several services use the same key prefix. Pick the correct provider if prompted.
- **ChatGPT account.** Select **Codex** under **Model Service** and follow the sign-in instructions. For OpenAI API access, choose **OpenAI** and use a provider key.
- **Existing configuration.** Choose **Import Tools** for settings from CC Switch, Magpie, OpenCode, Claude Code or Codex. On desktop you can scan this computer or pick a file, including a supported database. WebUI accepts text configurations such as JSON, JSONC, SQL, TOML, ENV and TXT. On Android, paste a `ccswitch://` link or configuration text. Check each service address before importing.
- **Local server.** Choose **Add Provider** and select Ollama or another compatible adapter. Use **No API key required** only for a server that accepts unauthenticated requests.
- **Local coding tools.** To use an installed Claude Code, Codex CLI or OpenCode directly from the desktop app, see [Chat and local coding tools](./02-chat-and-memory-v2.md).

Under **Settings → Model Assignment**, check chat, OCR, speech recognition and embeddings separately. Choosing a local model for chat leaves the other assignments unchanged. Online tools, search and sync can also contact external services. On WebUI, your self-hosted server stores model credentials. Keep pairing codes and exported settings private.

**Before importing audio**, check the speech recognition provider. A short recording without subtitles can start transcription automatically. A remote provider may receive the recording and charge for processing. See [recordings and subtitles](./03-pdf-notes-media-study-loop.md).

**v0.20.27 development preview.** If a provider has saved credentials and you change the protocol, host or port, verify the destination and re-enter the credentials you want to use there. Changing only the path can keep the existing credentials. Desktop setup shows model connection options first. Android shows study tasks first.

### Share a window with a model

To ask about an open document in another app, use **Computer use** in the desktop app on macOS 14 or later or Windows. Select a single chat model that supports images and tools, then turn off model comparison. For example, the DeepSeek **V4.1 Flash (1214)** profile uses `deepseek-flash`. Check support with your provider. The built-in browser has separate [tab-sharing controls](./03-pdf-notes-media-study-loop.md).

**Before sharing**, hide sensitive information. The selected model service receives screenshots and accessible control text when it observes the window, even if you hide the local preview. Window titles, action details, draft excerpts and replies may remain in chat.

1. In Chat, choose **+ → Computer use → Choose a window**. Or ask *“Make three review cards from the current page of my lecture notes. Include an excerpt for each.”* Check the requested model and provider before choosing a window. You can decline the request.
2. Choose **Share view only** to read a window. On macOS, grant Screen Recording when prompted. Reading controls or making changes also requires Accessibility. Restore a minimized window and choose **Refresh** if it is missing.
3. To allow edits, turn on **Allow changes in this window**. For pointer movement, keystrokes or focus changes, separately enable **Allow system input**. Check each proposed action before approving it. You can add another window with its own permissions.
4. Choose **Take over** to pause capture and input and cancel pending actions. Choose **Return control** to resume, or **Stop sharing** to end access. Closing the panel leaves sharing active. Ending access cannot recall data already sent or undo completed work.
5. For a card draft, compare the excerpts with the original and check each answer. Select the cards and destination deck, then save. The cards go to your local library. Add them to review separately if you want to schedule them.

### Using GPT-6.3 Astra

Select **OpenAI** or **Codex** in **Settings → Model Service**, then choose **GPT-6.3 Astra** if your account offers it. The chat model selector lets you adjust reasoning effort. Model availability, input limits and usage allowances depend on your account.

## Know Your Workspace in 30 Seconds

Desktop and wide WebUI windows open in **Study Desktop**. Use **All Apps** in the Dock, the status bar magnifying glass or `⌘/Ctrl+K` to find apps, commands, files, flashcards and conversations. **Library** opens your documents. Choose **Browser** to read a website beside your notes, then **Enable Study Browser** if prompted. WebUI requires a managed remote browser.

For an emergency stop, open **AI desktop control** at the far right of the Dock and choose **Emergency stop**. To resume, choose **Resume agents** first. Select **Resume automations** separately when you are ready for scheduled tasks to run again.

Use the top bar to arrange windows.

| Layout | Left side | Right side |
|---|---|---|
| **Split Read** | Textbook or lecture | Mind map |
| **Read & Note** | Notes | Chat |
| **Practice** | Flashcards or questions | Review of your mistakes |
| **Freeform** | Drag and resize windows | Place them wherever you like |

Use **Split Read** for a dual-document view. You can toggle the AI side panel in **Split Read** and **Read & Note**. For a classic single-pane view, turn off **Study Desktop** in Settings. On a phone, use the drawer to switch apps.

---

## Quick Scenario 1: 3-Minute Exam Cram Sprint

Use one topic from a past paper. Start with a few cards and questions so you can check their accuracy before planning a longer sprint.

1. **Make practice material.** Drop a review sheet into **Library**. In Chat, use **+** to attach it and ask *“Make ten flashcards and five practice questions about common mistakes in this paper.”* Check the result against the source. Save the cards and add them to review if needed. Questions may already be in the question set. If a draft is waiting, review and confirm it.
2. **Choose a target.** Open **Flashcards → Today**, click **Set exam date**, pick your **Target exam date**, and choose a **Daily sprint budget** such as `30m`. If the control is missing in an empty library, add cards to review and return to **Today**.
3. **Start a session.** Click **Start Daily Sprint**. Depending on what is due and your time budget, the queue can include flashcards, earlier mistakes, variations on past questions and weak mind map topics. Check **Readiness** to see your forecast.

In the last three days before the exam, the sprint prioritizes due reviews. If they all fit and time remains, it can include up to three high-priority new cards.

> Want to customize FSRS-6 intervals, daily rollover hours, or Anki exports? Continue to [04 · Flashcards, FSRS-6, Exam Sprint & Question Sets](./04-flashcards-exams-fsrs.md).

---

## Quick Scenario 2: 3-Minute 40-Page Paper Deep Read

Start with one passage that you want to remember. The goal is a note you can check against the PDF later.

1. **Get the big picture first**: Drop the PDF into **Library** and double-click to open it. Click **AI Paper Guide** in the PDF toolbar and choose **Summarize structure & contributions** to map out the paper's core argument before reading line by line.
2. **Read side-by-side with 5-color highlights**:
   - Choose **Fit single column (185%)** for a two-column paper. To ask about a passage, select the text and choose **Add to chat**. Check the excerpt and page number in the message box. To adjust a wide Chat window with an attachment already open, use **Read alongside chat** in the preview header.
   - Select text and press **`1`–`5`** for semantic highlights: `1` **Yellow · Core Claim**, `2` **Green · Methodology**, `3` **Blue · Definition & Context**, `4` **Red · Limitation & Question**, `5` **Purple · Formula & Metric**.
   - Click **Ask about a region** to drag a box over any figure, table, or equation — choose **Ask AI** to explain or transcribe it, or **Pin Reference** to float it alongside later pages.
3. **Save linked notes and export your annotated PDF**:
   - Open the **Highlights** panel and click **Export as note (N)** to collect your highlights grouped by page. Inside your note, clicking **Source** (**From file · Page N**) jumps straight back to that exact PDF page — even in a compact split pane.
   - Click **Export annotated PDF** to save a standalone PDF with your highlights intact. If the source file prevents export, save your highlights as a note and keep the original file.

**What you get**: A structured note with clickable page citations back to the paper, plus a shareable annotated PDF ready for class or your reference manager.

> Learn more about split-pane citations, 10,000-node Mind Maps, the Built-in Study Browser, lecture Q&A, and Translation rollback in [03 · PDF Reading, Notes, Mind Maps, Study Browser, Lectures & Translation](./03-pdf-notes-media-study-loop.md).

---

## Quick Scenario 3: 1-Minute Safe Mode Self-Rescue

If a third-party plugin causes startup failures, use Safe Mode to inspect it. Keep a separate backup if the app still opens. Safe Mode pauses extensions. It cannot reverse changes they have made.

1. **Enter Safe Mode**:
   - In the desktop app, go to **Settings → Plugins** and click **Restart in Safe Mode**.
   - After two consecutive desktop startup crashes, follow the recovery prompt on the next launch. You can also start the desktop app with `--safe-mode`. For self-hosted WebUI, set `DS_WEB_SAFE_MODE=1` in the server environment and restart the server.
   - Community plugins show **Paused by Safe Mode**. Automatic connections to custom external MCP servers pause as well. Official apps remain available.
2. **Check the affected plugin or layout.**
   - **Faulty plugin**: Click **Inspect faulted (N)**, then disable or uninstall the plugin causing the problem.
   - **Corrupted plugin profile**: If you see **Plugin profile (user.profile.json) is corrupted**, click **Back up & reset corrupted plugin profile** — DeepStudent backs up the damaged file first and restores a clean plugin list without touching study data.
   - **Stuck window layout**: Click **Reset UI Layout Cache (keeps study data)** to reset broken window positions safely.
3. **Return to normal startup.** On desktop, choose **Exit Safe Mode & Restart**. Review the preselected faulted plugins and choose **Disable selected (N) & restart** or **Confirm exit & restart normally**. For WebUI, unset `DS_WEB_SAFE_MODE` and restart the server.

Open an affected note or deck after restarting. If the problem returns, leave the plugin disabled and collect diagnostics.

> Read the full guide to zero-code `.dspack` Study Packs, AI Plugin Workshop, and Safe Mode in [05 · Plugins, Study Packs & Safe Mode Rescue](./05-plugins-v2-and-safe-mode.md).

---

## Essential Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `⌘/Ctrl+K` | Open All Apps on Study Desktop or the Command Palette in classic layout |
| `⌘/Ctrl+P` | Global Search / Quick Switcher |
| `⌘/Ctrl+N` | New Conversation (in Chat) or New Note (in Notes) |
| `⌘/Ctrl+1` | Jump to Chat |
| `⌘/Ctrl+E` | Open Library |
| `⌘/Ctrl+,` | Open Settings |
| `⌘/Ctrl+S` | Save current Note |
| `⌘/Ctrl+\` | Toggle Sidebar |
| `1` – `5` | Apply 5-color semantic highlights in PDF Reader (when text is selected) |
| `⌘⌥` / `Ctrl+Alt` + `← / → / ↑ / ↓` | Tile left or right, maximize or restore the active Study Desktop window |
| `⌘⌥` / `Ctrl+Alt` + `T` / `B` | Tile the active window at the top or bottom |
| `⌘⌥` / `Ctrl+Alt` + `E` / `D` | Window overview (Exposé) / Show Desktop |

In Notes, `Ctrl+Tab` switches note tabs first. In Notes and Files, `⌘/Ctrl+W` closes the active internal tab first. macOS can intercept some shortcuts.
---

## Where to Go Next

- Set up persistent AI study rules and Long-Term Memory → [02 · AI Chat, Study Spaces & Long-Term Memory](./02-chat-and-memory-v2.md)
- Master PDF annotations, Notes backlinks, Mind Maps, Study Browser, lectures, and translation → [03 · PDF Reading, Notes, Mind Maps, Study Browser, Lectures & Translation](./03-pdf-notes-media-study-loop.md)
- Sync across your laptop, phone, and self-hosted WebUI → [06 · Backups, Cloud Sync, Mobile & WebUI / PWA](./06-sync-backup-mobile-webui.md)

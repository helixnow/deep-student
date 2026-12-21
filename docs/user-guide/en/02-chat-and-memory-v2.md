# 02 · AI Chat, Study Spaces & Long-Term Memory

> Ask a question about a document, find the answer later and choose which study preferences to carry into future conversations.

![AI Chat with grounded citations and study artifacts](../images/en/chat-desktop-light.webp)

---

## 1. Ask about a source and find the answer later

1. Open **Chat**. If you see **Configure AI Model** or a key icon near the message box, connect a provider or local model in [Model Service](./01-quickstart.md). Your draft stays in the composer.
2. Drag in a PDF or an image, or use **+** to attach a file from **Library**. For a single passage, select the text in the PDF reader and choose **Add to chat**. Check that the excerpt and page number appear in the composer. You can narrow knowledge base search to a course or folder.
3. Ask a specific question, such as *“Which step in the proof on page 8 requires continuity? Quote the line and explain it.”* Open the citation and verify the passage. If the page is a scan, use OCR or send a selected region to a model that accepts images.
4. Choose the model button to switch providers, pick a favorite, adjust reasoning effort where supported, or compare several models. Check the permissions in the same menu. **Ask** keeps tools read-only. Review proposed changes before granting broader access.
5. If a reply stops partway through, choose **Continue generating** when offered. New text appends to that response, leaving your unsent draft in place.

### Search conversations

Use **Search chat** to find a phrase in the current conversation. If the app says it searched only loaded messages, load the earlier part of the conversation. In history, choose **Title** to search for a topic or **Content** to match the text of a message.

**v0.20.27 development preview.** Select a matching message in global search or history to jump to the original turn. If the message has been removed or can’t be located, search the open conversation for the phrase. On a phone, the search control stays available even with only a few conversations.

### Keep the source beside Chat

On a wide screen, open a PDF attachment in Chat and choose **Read alongside chat** in the preview header to adjust the layout. To include another passage in your next question, select it and choose **Add to chat**. For a web page, share the selected browser tab. For another desktop app, use [Computer use](./01-quickstart.md#share-a-window-with-a-model) and check which model will receive screenshots and control text.

**v0.20.27 development preview.** The title bar has a single **Show right sidebar** or **Hide right sidebar** control for the canvas, Library, file previews and apps opened in the side panel. You can also press `⌘/Ctrl+Shift+\`. From an open document choose **Back to library** to return to its folder while keeping the panel open.

---

## 2. Local Coding CLI Collaboration (Desktop)

Local coding assistants can edit the project folder you give them. Commit or back up important work first. Check the CLI’s own account, model and permissions before sending a request. Its service may receive project content and charge for usage.

1. **Check which coding tools are available.**
   - Open **Settings → Tools & extensions → Coding CLI**. DeepStudent checks for **Claude Code**, **Codex CLI**, **OpenCode**, **Pi Agent**, **Antigravity CLI** and **DeepSeek Harness**.
   - Click **Configure** on any CLI to override its executable path (**Browse…**) or add extra launch arguments, then click **Save & Test**. You can also add your own **Custom CLI Tools** (**Add Tool**) with a custom `@handle` ID, display name, executable command/path, and default arguments.
2. **Choose an assistant in Chat.**
   - Use **Local Coding CLI** in the model selector, or mention a tool by its handle, such as `@claude`, `@codex` or `@opencode`.
   - Use `/swarm` to coordinate multiple collaborating agents in parallel and `/handoff` to pass work and changed files cleanly between agents.
3. **Select the project folder.**
   - Click **Select Project Folder** (**Link Local Project Folder**) in the composer to choose your working directory.
   - By default, the CLI works in the selected folder. DeepStudent creates a checkpoint before a turn. Select **Use isolated Git worktree** for a separate working tree in a Git project.
4. **Review proposed actions and changes.**
   - When an approval request appears, read the command or proposed file change. Choose **Allow Once**, **Allow in Session** or **Deny**.
   - Open **View Changes** after the turn. **Summarize Changes** can help you review the work. **Revert Turn** attempts to restore files from the checkpoint. It can skip files edited after that turn, and some large files in folders outside Git may be missing from the checkpoint. Inspect the skipped files and compare the result with your backup.
   - Under **Collaboration & Safety** in **Coding CLI** settings, enable **Concurrent file conflict locks** (path-level write leases when multiple CLIs edit the same folder) and optionally **Share study session context** so coding CLIs can read notes and material excerpts linked to the current chat.

Share study context only when the selected CLI and its provider should have access to those excerpts.

---

## 3. Organize by Course with Study Spaces

**What you want to do**: Keep Linear Algebra, Organic Chemistry, and IELTS Prep completely organized — each with its own materials, exam countdown, memory boundary, and window layout.

1. **Create a space**: Open the Study Space switcher and click **New Study Space**. Give it a course name and link its **Root Folder** (or add zero-copy **Cross-Space Mounts** from Library without duplicating large files).
2. **Configure goals and layout** (optional):
   - In **Goals & FSRS**, set a **Target Exam Date**, **Daily Budget (min)**, **Target Retention**, and **Default Flashcard Deck**.
   - In **Mounts & Workbench**, choose a **Workbench Layout Preset** (**Chat Focus**, **Split Reader & Chat**, **Split Notes & Chat**, **Practice & Flashcards**, or **Keep Freeform Layout**).
3. **Choose how memory behaves in this space.** Use **Memory Scope** to choose whether the course uses its own memories, your global profile or both.

Switch spaces and check the course files, exam date, search scope and preferred layout before starting another task.

---

## 4. Choose what the assistant remembers

Open **Library → AI Memory → Study Preferences & Goals**. Expand the panel to edit what you want carried into a new chat.

1. Under **Response Preferences & Standing Requests**, write *“End each explanation with one self-check question. Wait for my answer before showing the solution.”*
2. For **Scope**, choose **All spaces**, a study space by name or **Custom label…** to enter a course or task label. Use **Always apply** to prioritize a standing request when space is limited.
3. Choose **Add rule**, then **Preview context**. Lower-priority preferences may be marked **Deferred** if the context is full. Start a new chat in the matching space and check how the assistant responds.

Use **Weak Areas** to review recurring difficulties. Add a concrete target under **Study Goals**, such as *“Explain the chain rule using two examples.”* You can keep longer background notes in the memory archive.

Three settings affect different parts of the task.

| Setting | What it changes |
|---|---|
| Rule scope | Which spaces or labels the instruction applies to |
| **Edit Study Space → Memory Scope** | Whether this course uses its own memories, your global profile, or both |
| **Default project folder** | Which folder you’ve selected for local file tasks |

## 5. Check the preferences used in a reply

When you see **Applied 1 learning preference** or a similar summary beneath a reply, open it to inspect the rules and weak points used for that turn. The summary may appear alongside skills or be absent when nothing applies. Choose **Forget this rule** to remove an instruction and **Undo** if needed. Use **Mark mastered / forget** for a weak point. **Manage learning preferences** opens the memory settings for storage and automatic extraction.

A change won’t rewrite earlier replies. To check your full updated set of preferences, start a new chat and compare the active rules.

## 6. Review history and restore a profile

Return to **Library → AI Memory → Study Preferences & Goals** and open **History**. Inspect the change history and the **Learner Profile Snapshots** list, which shows up to ten versions. Check the weak points and goals before selecting **Rollback**. This restores the learner profile. For a device backup, see [Backups and sync](./06-sync-backup-mobile-webui.md).

Choose **Review suggestions** to check recurring weak points and overlapping instructions before acting on them. To pause automatic extraction after conversations, open **Settings → Memory** and set **Auto-extract frequency** to **Off**. Existing memories remain available.

---

## Next Steps

- Connect PDF highlights, split-pane notes, Mind Maps, Study Browser, lectures, and translation → [03 · PDF Reading, Notes, Mind Maps, Study Browser, Lectures & Translation](./03-pdf-notes-media-study-loop.md)
- Turn weak points and chat explanations into FSRS-6 flashcards and daily exam sprints → [04 · Flashcards, FSRS-6, Exam Sprint & Question Sets](./04-flashcards-exams-fsrs.md)

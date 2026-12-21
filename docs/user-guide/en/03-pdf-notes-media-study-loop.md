# 03 · PDF Reading, Notes, Mind Maps, Study Browser, Lectures & Translation

> Read a source, capture the detail you need and keep a way back to the original page, browser tab or lecture timestamp.

![A passage highlighted in the PDF reader](../images/en/reading-translation-desktop-light.webp)

---

## 1. PDF Deep Reading, 5-Color Highlights & Annotated Export

Open the PDF in **Library**. If the page is a scan without a text layer, run OCR for text search or select a region to ask about an image.

**v0.20.27 development preview.** Open **Search** and choose **Show matching passages** to compare the words around each hit. Pick a result to open that part of the page. Select an excerpt to ask a question, add it to Notes or create a **Quick Card**. The source link lets you return to the passage during review, then resume the same card.

### Fast Paper Breakdown & Semantic Highlights

1. **Map the paper before reading**: Open the document from **Library**, click **AI Paper Guide** in the toolbar, and pick:
   - **Summarize structure & contributions** for a bird's-eye map.
   - **Deep-read current page** for line-by-line unpacking of dense proofs.
   - **Analyze method & reproduction details** or **Critical review & open questions**.
2. **Use comfortable reading controls & region capture**:
   - Toggle **Fit single column (185%)** to make two-column journal PDFs effortless to read.
   - Select a passage and choose **Add to chat** to put the excerpt and page number in the message box. Ask your question and check the reply against the original. When a PDF attachment is already open in a wide Chat window, **Read alongside chat** adjusts the layout.
   - Click **Ask about a region** and drag over any diagram, table, or equation: choose **Ask AI** to transcribe it into clean LaTeX or a Markdown table, or **Pin Reference** to float the figure on screen while you read later pages.
3. **Highlight with 5 semantic colors (`1`–`5`)**: Select text to open the unified desktop selection popover (5-color highlights, notes, citations, drag-to-mindmap, and AI actions with bottom-edge auto-flip) or press a number key to tag meaning as you read:
   - `1` — **Yellow · Core Claim (1)**
   - `2` — **Green · Methodology (2)**
   - `3` — **Blue · Definition & Context (3)**
   - `4` — **Red · Limitation & Question (4)**
   - `5` — **Purple · Formula & Metric (5)**
   - Click **Add note** on a highlight to record a question or takeaway. Filter **Highlights** by keyword or color.

*(Note: Text highlighting is paused while a page is manually rotated in the viewer — restore the original orientation to add new text highlights.)*

### Export an annotated PDF

Open **Highlights → Export annotated PDF** and choose a destination. Open the saved file to check the placement of highlights, especially on rotated pages. Some protected documents require rendering highlighted pages as images. If the file prevents PDF export, use **Export as note** and keep the original document.

---

## 2. Notes, Course Hub, 5,000-Node Graph & Active Recall

Start with a short note linked to your source. Each note can contain up to 5 MiB of UTF-8 text. For longer material, keep the source in **Library** and split your notes by topic.

**v0.20.27 development preview.** Right-click in a note, the file tree or a mind map for common actions. Open a group to find more formatting, study or export options. On small screens, tap Back to return to the previous menu.

![Markdown notes with formulas, outline, and linked citations](../images/en/notes-desktop-light.webp)

### Export Highlights to Notes & Jump Back in Split View

1. In the PDF **Highlights** panel, click **Export as note (N)**. DeepStudent generates a structured summary note grouped by page, with every excerpt linked back to its exact PDF page.
2. Open the note and the PDF on Study Desktop. Drag each window to the opposite edge of the screen to tile them. **Read & Note** pairs Notes with Chat when you want a discussion instead.
3. Choose the page citation in your note or open its **Source** link. Check the passage before adding it to an assignment or a card.

### Inline AI Assist (`⌘/Ctrl+J`), Active Recall & Lecture Audio Sync

- **Inline AI Assist (`⌘/Ctrl+J`)**: Press `⌘/Ctrl+J` on any paragraph or selection to open the inline instruction bar with **6 academic presets** — **Complete derivation**, **Format LaTeX math**, **Refine prose**, **Self-check questions** (poses Socratic questions in chat without altering your note), **Summarize as table**, and **Academic translation**. Proposed edits land in a non-destructive hunk review bar (`[` / `]` to jump between changes, `Alt+Enter` to accept and advance) with multi-step checkpoint rollback.
- **Active Recall Mask**. Select highlighted text and choose **Recall**. Turn any note into an instant self-test without modifying its content — highlights, clozes, and optionally **Mask formulas** are covered in place. Click a mask or press `Space` to reveal and verify each item while tracking recall progress (`Recalled M / N`).
- **Lecture Audio Sync**: Open **Lecture audio sync** in the editor toolbar during live classes to record audio alongside a synced typing timeline. Click **Mark unclear spot** whenever a derivation moves too fast to insert a `[mm:ss · Review this spot]` link, then click **Finish & organize** — replaying any marker automatically rewinds 4 seconds for context.

### Course Hub, 5,000-Node Full Graph & `![[Note#Heading]]` Transclusion

- **Course Hub and journals.** Open **Course Hub** to edit notes in a **Table**, organize them on the **Mastery Board** or check the **Review Schedule**. Choose **Today’s Journal** for a daily note. For a different starting point, open **More note actions → Note templates** and choose from nine templates, including **Cornell notes** and **Daily study log**.
- **5,000-Node Knowledge Graph, Related Notes & Transclusion**: Toggle the **Graph** tab between a 1-hop/2-hop **Local Graph** and a **5,000-node Full Graph** (color by course or mastery, filter by course, or isolate **Orphans only**); surface unlinked **Related Notes** automatically as you write; embed live sections inline via `![[Note#Heading]]`; and click **Pin as reference card** on any `[[wikilink]]` preview.
- **Working across devices.** If two edits conflict, compare both versions and choose **Keep Both** when you need separate copies. Use Markdown, Word or PDF export for a copy outside the app. On a phone, select text to highlight it, make a cloze card, ask AI, add an excerpt to a mind map or quote it in Chat.

---

## 3. Mind Maps: 10,000-Node Canvas, Fishbone / Hybrid Layouts & Active Recall

Use a map to organize a chapter. When one branch needs more detail, give it a separate layout and turn missed recall prompts into cards.

![Mind Map canvas with hybrid structures and recite mode](../images/en/mindmap-desktop-light.webp)

1. **Start with an outline or an existing map.**
   - Ask AI in Chat to generate a course mind map, convert any structured note via **More note actions → Generate mind map**, or switch freely between the synced **Outline** view (virtualized list editing) and **Mind Map** canvas.
   - Imports support up to **10,000 nodes**. When a map has more than 1,500 visible nodes and no manually collapsed branches, the first view folds deeper branches. Use **Expand all** to open them. Below `0.45` zoom the canvas switches to a simplified overview. Large maps may take longer to load or edit.
2. **Combine Fishbone & per-branch hybrid layouts**:
   - Open **Structure** to choose **Mind Map (Left / Right / Balanced)**, **Logic Diagram**, **Org Chart**, **Timeline**, or cause-and-effect **Fishbone (Right / Left)**.
   - Right-click any branch and open **Subtree Structure** (or **Balanced Side → Pin to Left / Pin to Right**) to mix layouts on the same map — such as a logic tree trunk with a local fishbone or org-chart subtree — and tune **Spacing density** (**Compact** / **Default** / **Spacious**) under **Style**.
3. **Focus fast with Spotlight, level folding & Mastery overlay**:
   - Press **`Shift+F`** (`⇧F` on macOS) or click **Spotlight** to highlight your active branch while softly dimming surrounding branches.
   - Press **`Alt+1–5`** (`⌥1–5` on macOS) to **Collapse to level 1–5**, **`Alt+0`** (`⌥0`) to **Expand all**, and **`Alt+Shift+↑/↓`** (`⌥⇧↑/↓`) to reorder sibling nodes without touching the mouse.
   - Toggle **Mastery** in the toolbar to overlay spaced-memory and recall mastery heatmaps directly on canvas nodes.
4. **Multi-format import/export & Recite Mode**:
   - **Import & Export**: Import `.xmind` (with multi-sheet **Switch canvas**), `.mmap`, **FreeMind (`.mm`)**, **Mermaid (`.mmd`)**, OPML, Markdown, or JSON; export crisp **SVG Vector**, **Export Mermaid**, **Export FreeMind (.mm)**, PNG, PDF, Markdown, OPML, or `.xmind`.
   - **Recite Mode**: Click **Learn → Enter Recite Mode** and choose **Hide key points** (or right-click a branch for **Blank entire branch**). Drill weak spots with **Hardest first**, click **Make cards from N misses** to turn missed blanks into source-linked flashcards, and let weak recall nodes feed automatically into **Unified Daily Sprint**.

**v0.20.27 development preview.** When a map or unsaved draft is already open, choose **Import as new map** to keep your work separate. **Replace current map** keeps the filename but overwrites the nodes and unsaved edits. Save a copy before replacing a map you want to keep.

---

## 4. Built-in Study Browser: Split-Pane Co-Reading, Frozen-Frame Q&A & Login Takeover

1. **Open the browser.** On Study Desktop, choose **All Apps → Browser**. If prompted, select **Enable Study Browser** in the window. You can narrow it to 460 pixels beside a note. Self-hosted WebUI requires a managed remote browser. If it disconnects, use **Reconnect**.
2. **Choose what to share.** Open the conversation that should receive the page, then select **Share this tab** in the browser toolbar. Check the site name shown in the sharing indicator. Use **Stop sharing** when you finish. Sharing a tab is separate from giving the assistant control of the browser or [sharing a window from another app](./01-quickstart.md#share-a-window-with-a-model).
3. **Capture a passage.** Choose **Select region**. The page view holds still while you draw a box around a diagram or select text. Choose **Ask AI**, **Save to Note** or **Make Flashcard**. Keep the source link so you can check the result later. Use **Save to Study Space** for an entire page, or **Copy BibTeX** to keep a citation.
4. **Handle sign-in yourself.** If a site requests a login or verification, choose **Switch to browser** or **Take over**. Enter private details directly on the site. Before choosing **Done, continue**, check which page will be shared. If the page is private, keep manual control and stop sharing.
5. **Check local access requests.** The browser prompts before accessing a local service or an intranet. Verify the exact address and port before choosing **Allow once** or **Allow for this session**. Cancel requests you don’t recognize.

---

## 5. Media Studio: Lectures, Subtitles & Grounded Companion Q&A

**Before importing a recording**, check your speech recognition service in **Settings → Model Assignment**. When a service is configured, importing an audio file without subtitles can start transcription automatically if it is shorter than 10 minutes. If the app recognizes the file but cannot determine its duration, audio up to 10 MiB can qualify. A remote provider may receive the recording and charge for transcription. Import only recordings you have permission to share.

![Course folders and recordings in the Media library](../images/en/media-desktop-light.webp)

1. **Import a recording and transcript.** Open **Media** and drag in a local video or audio file. If transcription has not started, choose **Transcribe** to start it manually. For existing subtitles, choose **Import subtitle file…** and select an `.srt`, `.vtt`, `.ass`, `.txt` or Bilibili `.json` file.
   - **Bilibili.** Paste a video link to import available subtitles. Some AI subtitles require sign-in. If the site has no subtitles for this video, import a subtitle file or transcribe an authorized local recording.
2. **Use Grounded Companion Q&A while watching**:
   - Open the **Ask** tab beside the player and click **Ask about what I just watched** (or type your own question).
   - The question includes the current playback time, the active chapter when available and nearby transcript lines. Check the answer against the recording, especially when speech recognition may have misheard a technical term.
   - Click any `mm:ss` timestamp badge in the answer to seek the video straight to that exact moment.
   - On a phone, double-tap the same side of the player to seek 10 seconds. Three double-taps move 30 seconds. In the **v0.20.27 development preview**, when multi-select is off, use `Enter` and `Shift+Enter` in subtitle search to move to the next or previous match.
3. **Escalate or convert into study materials**:
   - Need full derivations, follow-up practice, or multi-turn discussion? Click **Promote to main chat** in the top-right of the Companion card — DeepStudent carries the lecture context, timestamp anchor, and the Companion AI's answer directly into a full Chat session.
   - Click **Make flashcards** to generate timestamp-linked cards in the background, build a sectioned **Handout** with key frames, or generate **in-lecture checkpoints** that quiz you every few minutes.

Open a timestamp from the generated answer and check it against the lecture before saving a handout or reviewing cards.

---

## 6. Translation Workbench: Domains, Tone Persistence & Version Rollback

Choose a short passage and check the names, terminology and numbers in the result before translating the rest.

1. **Set language, domain, and tone**:
   - Paste text or drag in a PDF, DOCX, TXT, MD, or image file.
   - Pick **Source Language** / **Target Language** (or **Auto Detect**), open **Translation Settings**, choose one of **7 Domain presets** (**General**, **Academic**, **Technical**, **Literary**, **Legal**, **Medical**, **Casual**), set **Tone** (**Auto**, **Formal**, or **Casual**), and optionally add fixed terms to your **Glossary**.
2. **Check the settings before translating.** The active session’s language and tone take priority over saved preferences and built-in defaults.
3. **Compare versions and restore a draft.**
   - Press `⌘/Ctrl+Enter` (or click **Translate**) to stream your translation.
   - To try a different tone or model, click **Save as new version**. DeepStudent saves the current translation to history before generating a new translation. History keeps up to five previous versions.
   - To keep both translations, copy or export the current draft first. **Restore previous** replaces the current text with the previous translation.

Check the restored translation against the original before sharing it.

---

## Next Steps

- Schedule your new highlights, mind map misses, lecture takeaways, and notes for long-term retention → [04 · Flashcards, FSRS-6, Exam Sprint & Question Sets](./04-flashcards-exams-fsrs.md)
- Pair your phone to read notes and review on the go → [06 · Backups, Cloud Sync, Mobile & WebUI / PWA](./06-sync-backup-mobile-webui.md)

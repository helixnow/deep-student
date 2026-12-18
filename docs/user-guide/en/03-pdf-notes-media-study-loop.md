# 03 · PDF Reading, Notes, Mind Maps, Study Browser, Lectures & Translation

> Reading papers, writing structured notes, mapping 10,000-node knowledge trees, co-reading web pages in the Study Browser, watching recorded lectures, and translating dense passages all live in one connected loop — every highlight, note excerpt, and lecture Q&A stays linked straight back to its exact page, webpage highlight, or `mm:ss` timestamp.

![Side-by-side paper reading and bilingual translation](../images/en/reading-translation-desktop-light.webp)

---

## 1. PDF Deep Reading, 5-Color Highlights & Annotated Export

**What you want to do**: Read academic papers or scanned textbooks comfortably, highlight by meaning instead of random colors, and export a clean annotated PDF even when the original file is rotated or password-protected.

### Fast Paper Breakdown & Semantic Highlights

1. **Map the paper before reading**: Open any PDF from **Files**, click **AI Paper Guide** in the toolbar, and pick:
   - **Summarize structure & contributions** for a bird's-eye map.
   - **Deep-read current page** for line-by-line unpacking of dense proofs.
   - **Analyze method & reproduction details** or **Critical review & open questions**.
2. **Use comfortable reading controls & region capture**:
   - Toggle **Fit single column (185%)** to make two-column journal PDFs effortless to read.
   - Click **Read alongside chat** to open AI next to the PDF with page context attached automatically.
   - Click **Ask about a region** and drag over any diagram, table, or equation: choose **Ask AI** to transcribe it into clean LaTeX or a Markdown table, or **Pin Reference** to float the figure on screen while you read later pages.
3. **Highlight with 5 semantic colors (`1`–`5`)**: Select text to open the unified desktop selection popover (5-color highlights, notes, citations, drag-to-mindmap, and AI actions with bottom-edge auto-flip) or press a number key to tag meaning as you read:
   - `1` — **Yellow · Core Claim (1)**
   - `2` — **Green · Methodology (2)**
   - `3` — **Blue · Definition & Context (3)**
   - `4` — **Red · Limitation & Question (4)**
   - `5` — **Purple · Formula & Metric (5)**
   - Click **Add note** on any highlight to jot down a question or takeaway, and filter your **Highlights** sidebar by keyword or color anytime. *(Desktop PDF and EPUB sidebars slide as smooth overlay drawers so toggling them never reflows the page, and desktop page navigation sits cleanly in the topbar center.)*

*(Note: Text highlighting is paused while a page is manually rotated in the viewer — restore the original orientation to add new text highlights.)*

### Export Annotated PDFs (Rotated & Encrypted Files Supported)

**What you want to do**: Save a standalone PDF file that preserves every highlight and note you made, ready to print, email, or open in another reader.

1. Open the **Highlights** panel in the PDF toolbar.
2. Click **Export annotated PDF**.
3. Choose where to save your file.

**What you get**: A clean annotated PDF whose highlights land in the exact right position — even on tricky real-world files:
- **Rotated pages**: DeepStudent automatically transforms highlight coordinates for rotated PDF pages so boxes never drift sideways or upside down.
- **Stub-encrypted PDFs**: Files with empty/dummy protection headers have those stub flags stripped cleanly so standard PDF tools can edit and embed your highlights normally.
- **Real encrypted PDFs**: Instead of silently producing a corrupted file, DeepStudent rebuilds highlighted pages through safe high-resolution rendering (bounded at 2,000 px longest edge / 3.6 megapixels to stay crisp and memory-safe). If a locked PDF truly cannot be written back as a PDF, DeepStudent clearly guides you to click **Export as note (N)** so none of your annotations are ever lost.

---

## 2. Notes, Course Hub, 5,000-Node Graph & Active Recall

**What you want to do**: Write structured Markdown or two-column Cornell notes, summon inline AI derivation help at your cursor, mask key points and formulas for active recall, and manage semester-wide notes across courses, backlinks, and lecture recordings.

![Markdown notes with formulas, outline, and linked citations](../images/en/notes-desktop-light.webp)

### Export Highlights to Notes & Jump Back in Split View

1. In the PDF **Highlights** panel, click **Export as note (N)**. DeepStudent generates a structured summary note grouped by page, with every excerpt linked back to its exact PDF page.
2. Arrange your PDF and Note side by side (including compact **460px split-pane** windows, a **right split pane** inside the Notes workspace, or the **Read & Note** stage preset).
3. Look at the **Source** bar at the top of your note — showing **`From material · p. N`** (or **`From chat`** for notes created from conversations) — or open **Backlinks**. Click any source chip or page citation.

**What you get**: The paired PDF window scrolls straight to the exact cited page without covering your note or losing your cursor position.

### Inline AI Assist (`⌘/Ctrl+J`), Active Recall & Lecture Audio Sync

- **Inline AI Assist (`⌘/Ctrl+J`)**: Press `⌘/Ctrl+J` on any paragraph or selection to open the inline instruction bar with **6 academic presets** — **Complete derivation**, **Format LaTeX math**, **Refine prose**, **Self-check questions** (poses Socratic questions in chat without altering your note), **Summarize as table**, and **Academic translation**. Proposed edits land in a non-destructive hunk review bar (`[` / `]` to jump between changes, `Alt+Enter` to accept and advance) with multi-step checkpoint rollback.
- **Active Recall Mask**. Select highlighted text and choose **Recall**. Turn any note into an instant self-test without modifying its content — highlights, clozes, and optionally **Mask formulas** are covered in place. Click a mask or press `Space` to reveal and verify each item while tracking recall progress (`Recalled M / N`).
- **Lecture Audio Sync**: Open **Lecture audio sync** in the editor toolbar during live classes to record audio alongside a synced typing timeline. Click **Mark unclear spot** whenever a derivation moves too fast to insert a `[mm:ss · Review this spot]` link, then click **Finish & organize** — replaying any marker automatically rewinds 4 seconds for context.

### Course Hub, 5,000-Node Full Graph & `![[Note#Heading]]` Transclusion

- **Course Hub (`Table` / `Mastery Board` / `Review Schedule`) & Today's Journal**: Switch to **Course Hub** to manage study notes in an inline-editable **Table**, a four-column **Mastery Board**, or **Review Schedule** buckets (*Overdue*, *Due Today*, *Next 7 Days*, *Unscheduled*) with one-click `+1d / +3d / +7d / +30d` check-ins. Jump into **Today's Journal** (*Daily Note*) or start from **9 built-in templates** (including **Cornell** and **Daily Study Log**).
- **5,000-Node Knowledge Graph, Related Notes & Transclusion**: Toggle the **Graph** tab between a 1-hop/2-hop **Local Graph** and a **5,000-node Full Graph** (color by course or mastery, filter by course, or isolate **Orphans only**); surface unlinked **Related Notes** automatically as you write; embed live sections inline via `![[Note#Heading]]`; and click **Pin as reference card** on any `[[wikilink]]` preview.
- **Smart Tab Disambiguation, Cornell Export & Mobile Study Bar**: Shared long title prefixes collapse automatically (`Calc…Chapter 1 - Limits` vs. `Calc…Chapter 2 - Derivatives`); currency amounts stay distinct from LaTeX math and images up to **50 MB** are supported; concurrent edits across windows or devices offer **three-way lossless auto-merge** or **Keep Both** conflict copies; export supports Markdown, Word (`.docx`), **Word (Cornell Handout Layout)**, and **Export PDF / A4 Print Preview**; and mobile adds a 5-action selection study bar (*Highlight*, *Make cloze card*, *Ask AI*, *Excerpt to mind map*, *Quote to chat*), dedicated Backlinks & Find sheets, and incoming system share to Notes.

---

## 3. Mind Maps: 10,000-Node Canvas, Fishbone / Hybrid Layouts & Active Recall

**What you want to do**: Map an entire textbook or semester syllabus on one responsive canvas, mix cause-and-effect fishbone diagrams with hierarchical branches, and drill weak topics straight into flashcards and your daily exam sprint.

![Mind Map canvas with hybrid structures and recite mode](../images/en/mindmap-desktop-light.webp)

1. **Generate or edit up to 10,000 nodes smoothly**:
   - Ask AI in Chat to generate a course mind map, convert any structured note via **More note actions → Generate mind map**, or switch freely between the synced **Outline** view (virtualized list editing) and **Mind Map** canvas.
   - Maps up to **10,000 nodes** auto-fold deep branches on first open for instant responsiveness (with a one-click **Expand all** banner) and switch to a clean bird's-eye overview when zoomed out below `0.45`.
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

**What you get**: A full-course visual map that scales effortlessly to thousands of nodes and turns passive outlines into active memory drills.

---

## 4. Built-in Study Browser: Split-Pane Co-Reading, Frozen-Frame Q&A & Login Takeover

**What you want to do**: Read online documentation, arXiv pages, or web courses side by side with Notes and Chat — capture formulas or diagrams to ask AI, archive pages with citations, and keep logins and CAPTCHAs strictly in your own hands.

1. **Open side by side & share tabs with Chat**:
   - Launch **Browser** from **All Apps** on Study Desktop (click **Enable Study Browser** on first open) and resize it down to **460px** beside Notes or Chat.
   - Click **Share this tab** in the browser toolbar (or attach multiple open tabs from Chat's `+` menu under **Browser tabs**) so AI answers with live page context.
   - **Remote browser support in WebUI**: Self-hosted WebUI also supports the interactive **Built-in Study Browser** when connected to a configured remote browser session (click, scroll, type, or **Reconnect** right inside the window).
2. **Capture frozen-frame regions, archive webpages & grab clean lecture frames**:
   - Click **Select region** to freeze the current viewport and drag over any equation, chart, or paragraph — then pick **Ask AI**, **Save to Note** (preserving math, code blocks, and tables with a clickable **Original Highlight** link back to the webpage), or **Make Flashcard** (added straight to today's review queue).
   - Archive research and readings in one click with **Save to Study Space**, **Copy BibTeX**, or **Fetch Paper PDF**; while watching online course videos, click **Capture note mm:ss** on the companion bar to save a clean board frame (without floating comments) linked to **Original Video Time**.
3. **Stay in control on logins, CAPTCHAs & local addresses**:
   - DeepStudent's assistant **never** reads password fields, one-time codes, or verification screens. Whenever sign-in or human verification is needed, automation pauses and shows **Action needed in the browser** — click **Switch to browser** (or click **Take over** anytime), complete sign-in manually, and click **Done, continue** to hand the page back to the assistant.
   - If the assistant requests a localhost port or campus intranet URL, DeepStudent prompts **Allow access to local or intranet address** (**Allow once** / **Allow for this session**) scoped to that exact origin.

**What you get**: Seamless web research, paper collection, and online lecture note-taking inside your workspace without exposing credentials.

---

## 5. Media Studio: Lectures, Subtitles & Grounded Companion Q&A

**What you want to do**: Study recorded lectures, course videos, or audio recordings — ask about the exact concept the professor just explained, jump straight to `mm:ss` citations, and turn lectures into handouts or flashcards.

![Media Studio with timestamped transcript and lecture notes](../images/en/media-desktop-light.webp)

1. **Import and add a transcript**: Drag a video/audio file, `.url` shortcut, or supported lecture link into **Media Studio** (you can also paste a Bilibili lecture link directly in Chat for the AI Agent to parse and import). Local videos automatically bind matching `.srt` files in the same folder; click **Transcribe** — or if you already have subtitles, use **Import subtitle file…** from the item menu to import **`.srt`, `.vtt`, `.ass`, `.txt`, or Bilibili `.json`** files directly and skip transcription time and cost. Non-subtitle files are rejected cleanly instead of corrupting the transcript, and importing over an existing transcript asks for overwrite confirmation (**Replace existing subtitles?**).
2. **Use Grounded Companion Q&A while watching**:
   - Open the **Ask** tab beside the player and click **Ask about what I just watched** (or type your own question).
   - Companion Q&A automatically anchors its answer to your **current playhead timestamp and active chapter** (`At mm:ss (Chapter: ...)`), pulling the nearby transcript lines so the explanation stays strictly grounded in what the speaker actually said, and renders full **Markdown + KaTeX math** cleanly.
   - Click any `mm:ss` timestamp badge in the answer to seek the video straight to that exact moment.
   - On mobile or compact layouts, Companion Q&A protects playback state cleanly so asking a quick question never resets your position.
3. **Escalate or convert into study materials**:
   - Need full derivations, follow-up practice, or multi-turn discussion? Click **Promote to main chat** in the top-right of the Companion card — DeepStudent carries the lecture context, timestamp anchor, and the Companion AI's answer directly into a full Chat session.
   - Click **Make flashcards** to generate timestamp-linked cards in the background, build a sectioned **Handout** with key frames, or generate **in-lecture checkpoints** that quiz you every few minutes.

**What you get**: Passive video watching turns into an interactive, searchable study session where every note, card, and AI answer jumps back to the exact second in the lecture.

---

## 6. Translation Workbench: Domains, Tone Persistence & Version Rollback

**What you want to do**: Translate research abstracts, legal clauses, or foreign textbooks with consistent terminology — and compare or roll back earlier translation takes without losing edits.

1. **Set language, domain, and tone**:
   - Paste text or drag in a PDF, DOCX, TXT, MD, or image file.
   - Pick **Source Language** / **Target Language** (or **Auto Detect**), open **Translation Settings**, choose one of **7 Domain presets** (**General**, **Academic**, **Technical**, **Literary**, **Legal**, **Medical**, **Casual**), set **Tone** (**Auto**, **Formal**, or **Casual**), and optionally add fixed terms to your **Glossary**.
2. **Keep your settings automatically**: DeepStudent remembers your language pair and formality/tone using a predictable chain — your active session choice wins first, then your saved translation preferences, then built-in defaults — so switching tabs or resuming work never silently resets your tone.
3. **Iterate safely with Version History & Rollback**:
   - Press `⌘/Ctrl+Enter` (or click **Translate**) to stream your translation.
   - Want to try a different tone or model without losing what you have? Click **Save as new version** to snapshot the current translation and generate a fresh version.
   - If a re-translation isn't as good as the previous one, look at the version counter (**`N previous versions`**) and click **Restore previous** to jump straight back.

**What you get**: Publication-ready translations with enforced terminology, consistent tone across sessions, and instant rollback whenever you compare drafts.

---

## Next Steps

- Schedule your new highlights, mind map misses, lecture takeaways, and notes for long-term retention → [04 · Flashcards, FSRS-6, Exam Sprint & Question Sets](./04-flashcards-exams-fsrs.md)
- Pair your phone to read notes and review on the go → [06 · Backups, Cloud Sync, Mobile & WebUI / PWA](./06-sync-backup-mobile-webui.md)

<!-- Baseline: DeepStudent v0.20.23 (2026-12-07) -->

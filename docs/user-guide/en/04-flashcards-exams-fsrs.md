# 04 · Flashcards, FSRS-6, Exam Sprint & Question Sets

> Start with a few cards from one chapter. Check what was saved, choose when to study it and use the source link when a question trips you up.

![FSRS-6 daily flashcard review dashboard](../images/en/flashcards-desktop-light.webp)

---

## 1. Daily Flashcard Review with FSRS-6

### Make and check a batch

1. Open your source in Chat. Ask *“Create six short cards from the section on marginal cost. Give each one a question, an answer and a source.”*
2. The chat preview shows the first four cards in a list. Click a card to flip it in place. Choose **Show 2 more** for the remaining two in this example. Check the answers and correct any errors.
3. Check the save status. If the batch is unsaved, choose **More card actions → Add to card library** and verify the destination in **Flashcards → Library**. **Review now** saves the cards if needed and starts a batch. To schedule saved cards for regular review, choose **Add to review**.

**v0.20.27 development preview.** An explicit card count takes priority over the automatic estimate, subject to the generation limit. If you see **Saved · Preview outdated**, open the library to verify the saved changes before trying again. If a card is saved but its queue status is unknown, check the existing card and retry adding it to review. Creating another copy can lead to duplicates.

### Review today's cards

1. Open **Flashcards → Today** and check **Due**, **New** and **Learning**. Select the card count when it is a link to open the library, or use the **Library** tab. **Review by deck** lets you focus on a single deck.
2. Select **Start review**. Answer before choosing **Show answer**. Use **Again** if you missed it, **Hard** if it took effort, **Good** for normal recall and **Easy** for quick recall. Use **Undo rating** to correct a mistake.
3. Select an image to zoom, **View source** when a source was saved, or **Ask AI about this card** for an explanation. Press `?` to see keyboard shortcuts. On Android, available voices for reading cards aloud depend on your device’s text-to-speech settings.
4. After a round, choose **Review missed cards** to practice your misses or **Ask AI about missed cards** to compare them. In the **v0.20.27 development preview**, use **Review next batch** if more cards are due.

### Local-Midnight & Daylight-Saving-Safe Scheduling

- **Dedicated Scheduler Settings tab**: Switch to **Flashcards → Settings** (the fourth top tab alongside **Today**, **Library**, and **Statistics**) to configure daily new/review limits, target retention, learning/relearning steps, and **Next day starts at (hour)** (default `4` — 4:00 AM) so studying at 1:30 AM still counts cleanly toward today's streak and daily limits.
- **Day boundaries.** The scheduler uses local calendar dates. Check the rollover hour if you study after midnight or change time zones.
- **Optional on-device personalization**: After a few hundred reviews, open **Personalized Memory Pacing (FSRS Optimizer)** in **Flashcards → Settings** and click **Optimize from my reviews** to tune scheduling to your own forgetting curve — completely offline on your device (click **Restore defaults** anytime).

---

## 2. Exam Sprint: Unified Countdown Review

Start with a few scheduled cards or questions. The exam controls may be hidden when there is no active material.

1. **Set your exam target.** In **Flashcards → Today**, select **Set exam date**, choose a **Target exam date** and set a **Daily sprint budget** such as `20m` or `30m`. In a Study Space, you can also edit the date and budget in **Goals & FSRS**.
2. **Launch the sprint.** Click **Start Daily Sprint**. The queue depends on what is due, your time budget and the available material. You may see the following items.
   - **Flashcard** (due FSRS cards)
   - **Mistake** (questions you previously missed)
   - **AI Variant** (**AI Variant · Transfer Check** — fresh twists on your past mistakes so you don't just memorize wording)
   - **MindMap Cloze** (hidden branches from your study mind maps)
3. **Check sources on the fly**: Use the optional **Scratchpad** to work out derivations before checking, and click **Reveal in Source** whenever you need the original textbook or note beside the question.

Check the countdown badge and **Readiness** forecast each day. During the last three days before the exam, **Pre-exam buffer · new intake paused** prioritizes due items. If they all fit and time remains, the sprint may include up to three high-priority new cards.

---

## 3. Large Libraries (5,000+ Cards) & `⌘/Ctrl+K` Deep Jump

Use deck filters to narrow a large collection, or use the keyboard to jump to a particular card.

### Session Memory & Manual Card Creation in the Card Library

1. Open **Flashcards → Library**. Search the front, back or tags. Use the deck filter to expand a parent deck and choose a subdeck. Selecting the parent includes its children.
2. Choose **New card** for **Basic** or **Cloze**. For a cloze card, select the term to hide and choose **Insert cloze**. Check the preview and save.
3. Check the card’s review status. You can also use **Review this page** to practice the current results. When you switch tabs and return, the library remembers your filter, page and scroll position for this session.

### Deep Content Jump with `⌘/Ctrl+K`

Press `⌘/Ctrl+K`. On Study Desktop this opens **All Apps**. Enter a term from a card, note or conversation, then select a result. Choosing a card opens its entry in **Library**. In the classic layout, use the Command Palette prefixes `>` for commands, `@` for files and `#` for cards.

---

## 4. Anki `.apkg` Compatibility & AnkiConnect v6

![Card templates and preview in the Anki workspace](../images/en/anki-desktop-light.webp)

### Import and export decks

1. In **Flashcards → Library**, choose **Import .apkg** and select your Anki deck. The package limits are 256 MiB compressed, 512 MiB unpacked and 250,000 cards. Keep the original deck. Review the import summary for duplicates, media conflicts and missing files, then check a few cards and their review dates. The importer may estimate missing FSRS parameters.
2. To open a copy in Anki, export an `.apkg` deck. Choose CSV for a spreadsheet. Check the export scope before confirming. When importing CSV or TSV, a nonempty `deck` value on a row takes priority. The selected destination deck fills in missing values.
3. In the **v0.20.27 development preview**, **Export selected .apkg** exports checked cards. With nothing selected, **Export all .apkg** covers the entire library. If the report mentions missing media or skipped cards, check the affected entries before sharing the file. When you import a deck back into DeepStudent, previously suspended new cards stay out of the active review queue.

### Push Directly to Desktop Anki via AnkiConnect v6

1. Open Anki on your computer with the AnkiConnect add-on installed. In the **DeepStudent desktop app**, open **Settings → App experience → General → AnkiConnect**, enable it and test the connection. Check for **Connected**. The native mobile app and WebUI omit this setting. On those platforms, export `.apkg` and import it manually in Anki.
2. Choose how card media (images and audio) should transfer:
   - **Upload media to Anki** *(default)* — uploads media files to Anki's media folder automatically (deduplicated so shared images only upload once, up to 32 MiB per file).
   - **Embed inline** — embeds lightweight images directly into card HTML when needed.
   - **Skip media** — pushes card text only for ultra-fast sync.
3. Push your deck to Anki. If Anki is closed or **Disconnected**, DeepStudent lets you fall back to **Export .apkg** cleanly without losing generated cards.

---

## 5. Question Sets and AI-generated questions

Before generating questions, decide whether you want a preview or a saved set. To inspect questions before adding them, ask for a preview only. In Chat, a request to create or add questions can save them directly once validation succeeds.

![Question Set workspace with mastery stats and mistake tracking](../images/en/question-bank-desktop-light.webp)

1. **Create or import a Question Set**:
   - Open **Library → New Question Set** or use the Question Set workspace. Upload a paper as a PDF or images, import JSON or CSV, or ask AI to create questions. Provide a topic, a concept or reference material. To generate variations, select existing questions.
   - Supports **13 question types** (single/multiple choice, fill-in-the-blank, short answer, matching, proof, and more) and **Shared Material** passages so a reading comprehension text or common physics scenario is stored once and shown automatically alongside every child question.
2. **Check what was saved.**
   - Open the linked question set and check the number of questions added. If they are already in the bank, review them there. Avoid generating a second copy.
   - Previews, incomplete imports and questions flagged for review can remain in a **pending draft**. Check the shared passages and any missing answers. Select the questions you want and confirm the import.
   - Use **Groups & materials** to reorganize questions linked to a shared passage. Choose **Original Source** when available to check the paper.
3. **Practice and review your mistakes.**
   - Choose a mode such as **Review First**, **Wrong Answers Only**, **Mock Exam** or timed practice. In a batch session, press `Enter` on the last question to go to an unanswered question or open the submission confirmation if all questions have answers. Check the counts and confirm to submit. Use **View answer** in the question list for read-only review.
   - Check the mistake log after grading. A missed question may appear in a future sprint when due and when time allows. The **Weak Areas** panel in [AI Memory](./02-chat-and-memory-v2.md#4-choose-what-the-assistant-remembers) looks for patterns across several attempts at a concept. One wrong answer alone does not establish a weak area.

After confirming a draft, open a question that uses a shared passage to check the grouping and answer key.

> For multi-page papers, shared materials, version checks and ZIP or JSON export, see [Question Import and Shared Materials](../question-authoring-v2-en.md).

---

## Next Steps

- Add custom exam grading rubrics, study workflows, or AI-built study widgets → [05 · Plugins, Study Packs & Safe Mode Rescue](./05-plugins-v2-and-safe-mode.md)
- Keep your flashcard streak synced across laptop, phone, and WebUI → [06 · Backups, Cloud Sync, Mobile & WebUI / PWA](./06-sync-backup-mobile-webui.md)

# DeepStudent 0.20.27 development preview

These changes were documented during the preview. You can now [download v0.20.27](https://deepstudent.cn/download).

## Read, ask and review

- Search a textbook to see matching passages. Questions, notes and quick flashcards made from a selection keep the source location. When you follow a source link during review, you can return to the same card.
- Global search and conversation history can take you to a specific message. On mobile, the search button stays available even when your conversation list is short.
- Tell the assistant how many cards to make. Your number takes priority over the automatic estimate. If you ask for a single card, the assistant is instructed to keep the essential problem statement and solution together.
- Batch edits report which cards succeeded on the first attempt and which succeeded on retry. If the preview fails to refresh, you can still see whether your cards were saved.
- Formulas containing percentages, inequalities and cloze deletions display more reliably. Narrow review screens leave room for ratings and statistics. The library waits for your cards to load before showing an empty state.
- Suspended new cards stay suspended when you export and reimport an Anki deck.

## Work on your phone or computer

- Choose a language during Android setup and start with a study task. Text selection, card creation with the keyboard open, opening files and leaving multiple selection are easier on narrow screens. PDFs now display in affected Android WebViews.
- Move between notes, mind maps and cards. The Library, question sets, to-do list and writing tools also have updated controls.
- Right-click in a note, the file tree or a mind map to find common actions at the top level. Open a group for more options such as formatting, study tools or export. On small screens, tap Back to go up one menu level.
- On mobile, add tasks quickly, handle conflicts and switch note tabs. If a new card does not appear in the queue, retry the same card.
- Moving through a list with the keyboard keeps your selection even when the pointer rests over a different item. Note menus, search previews and quick flashcards fit narrower windows.
- Expand long task titles and undo additions while typing. If you leave a chat with a draft, the focus timer moves with the current view.
- From an empty folder in the read-only sidebar, open the full Library to create or import material. Title bar and sidebar buttons stay within reach in narrow windows on Windows.

## Protect your data

- Mind map versions and note snapshots cited in a conversation survive autosaves, history cleanup and emptying the trash.
- A failed import is no longer restored twice. A timeout preserves progress, and late responses from an earlier attempt cannot overwrite a retry.
- When adding missing records after a restore, check again if another device has deleted a record since your last check. The previous confirmation expires. The new list excludes deleted records and keeps local copies and unresolved conflicts available.
- On desktop and self-hosted WebUI, scheduled backups now keep a verified recovery point in app storage as well as an unencrypted portable ZIP in the backup folder. Before changing devices, export a separate full backup with a password and all attachments.
- When a provider with saved credentials moves to a different protocol, host or port, verify the destination and re-enter the credentials you want to use there. Changing only the path on the same service can keep your existing credentials.

For setup across devices, see [Backups, sync, mobile and WebUI](./06-sync-backup-mobile-webui.md).

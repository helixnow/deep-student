# DeepStudent User Guide (English)

> Learn how to read a paper, build a deck and review it on your computer or phone. **v0.20.27** is available. This guide compares it with v0.20.26. Screenshots and steps marked **development preview** were recorded before the release. See [what’s new in 0.20.27](./changes-0.20.27.md).
>
> For the complete 21-chapter reference in Simplified Chinese, see the [Chinese User Guide](../README.md).

## Start Here in 3 Minutes

Choose a task to try with your own material.

- [Open your first document](./01-quickstart.md#first-run-in-3-steps) and [connect a model](./01-quickstart.md#choose-a-connection-method) when you want to ask a question.
- [Prepare for an exam](./01-quickstart.md#quick-scenario-1-3-minute-exam-cram-sprint) with a target date and a daily review budget.
- [Read a paper](./01-quickstart.md#quick-scenario-2-3-minute-40-page-paper-deep-read) and keep the source page attached to your notes.
- [Recover from a plugin issue](./01-quickstart.md#quick-scenario-3-1-minute-safe-mode-self-rescue) by pausing community plugins and inspecting recent changes.

## Guide Directory

| Guide | What you can do |
|---|---|
| [01 · Quickstart](./01-quickstart.md) | Set up the app, choose a model or import a configuration, use the four desktop layouts and share a window with permission. |
| [02 · Chat and memory](./02-chat-and-memory-v2.md) | Find a past message, organize courses in Study Spaces and choose the preferences that guide new conversations. |
| [03 · Reading and notes](./03-pdf-notes-media-study-loop.md) | Annotate a PDF, build a mind map, capture a webpage, study a lecture with subtitles or translate a passage. |
| [04 · Flashcards and questions](./04-flashcards-exams-fsrs.md) | Check generated cards and questions, schedule reviews, organize decks and exchange cards with Anki. |
| [05 · Plugins and Safe Mode](./05-plugins-v2-and-safe-mode.md) | Import a study pack, create a tool in Plugin Workshop, check permissions and recover from startup problems. |
| [06 · Backups, sync and mobile](./06-sync-backup-mobile-webui.md) | Choose a backup you can restore, sync changes, resolve conflicts and access your library through Android or WebUI. |

For exam passages shared by several questions, see [Question Import and Shared Materials](../question-authoring-v2-en.md).

## Choose where to study

| Platform | Workspace | Cloud sync options |
|---|---|---|
| Desktop app for Windows, macOS or Linux | Windowed Study Desktop or classic sidebar | WebDAV, S3, experimental FTP |
| Self-hosted WebUI or PWA on a wide screen | Windowed Study Desktop with the library stored on your server | WebDAV, S3, experimental FTP |
| Self-hosted WebUI or PWA on a phone | Mobile layout connected to the same server | WebDAV, S3 |
| Android app | Mobile layout with a local library | WebDAV |

The desktop app includes a built-in browser. WebUI can use a managed remote browser when one is configured. For native Android sync, choose WebDAV. A phone browser connected to your WebUI server reads the server’s library directly.

**Before changing devices**, [export a full backup with a password and all attachments](./06-sync-backup-mobile-webui.md). In v0.20.26, scheduled backups produce an unencrypted portable ZIP that cannot restore a device. Keep the full backup separately.

**Before importing a recording**, check your [speech recognition settings](./03-pdf-notes-media-study-loop.md). Short audio files can start transcription automatically. A remote provider may receive the audio and charge for processing.

In this guide, `⌘/Ctrl+K` means `⌘K` on Mac and `Ctrl+K` on Windows or Linux. When a screenshot differs from your app, check your version and platform first.

[Download a release](https://github.com/helixnow/deep-student/releases/latest) · [Report an issue with the guide](https://github.com/helixnow/deep-student/issues)

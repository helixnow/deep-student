# 05 · Plugins, Study Packs & Safe Mode Rescue

> Share a study workflow, build a small tool or pause a plugin that interferes with startup. Check the source and permissions before installing or enabling any extension.

![AI Plugin Workshop and unified plugin manager](../images/en/plugin-workshop-desktop-light.webp)

---

## 1. Three Extension Tiers — Starting with Zero-Code Study Packs

You do not need to be a programmer to customize DeepStudent. Extensions are organized into three clear tiers so you only take on the complexity (and permissions) you actually need:

| Tier | File Format | Coding Needed? | Best For |
|---|---|---|---|
| **Tier 1 · Study Packs** | `.dspack` | **Zero code** | Sharing subject rubrics (YAML), study method prompts (`SKILL.md`), flashcard templates, starter decks, and step-by-step study workflows |
| **Tier 2 · UI Workshop Tools** | `.dstuplugin` | Built for you by AI | Custom study widgets, PDF/Notes toolbar buttons, interactive calculators, and mini-apps that safely use your approved study data, AI model, or notifications |
| **Tier 3 · Full Extensions** | `.dstuplugin` | Developer-built | Deeper desktop integrations such as custom review schedulers, custom grading engines, or external channel bots |

> The desktop app includes **59 built-in skills**. Native Android includes 58 and does not expose plugin management. A `.dspack` lets you share prompts, grading rubrics and templates without writing JavaScript.
>
> **Built-in Integrations & Sync**: Under **Settings → Plugins → Integrations and sync**, Desktop builds also include the built-in **External Coding CLI** integration alongside Encrypted Sync and Third-Party Integrations — powering inline local coding CLI collaboration (`@claude`, `@codex`, `/swarm`, `/handoff`) in Chat. See [02 · AI Chat, Study Spaces & Long-Term Memory](./02-chat-and-memory-v2.md).

---

## 2. Installing Plugins & Reviewing Plain-English Permissions

**Only install code from a source you trust.** A code plugin runs in the app’s process. Permission descriptions help you decide whether to enable it. They cannot isolate your study data from malicious code. Review the [plugin security model](https://github.com/helixnow/deep-student/blob/main/docs/plugins/SECURITY.md) before installing unfamiliar extensions.

1. Open **Settings → Plugins** and choose how to install:
   - **Import from file**: Select a local `.dspack` or `.dstuplugin` package from your computer.
   - **Install from link**. Use an `https://` link directly to a `.dspack` or `.dstuplugin` file. Remote packages are limited to **32 MiB**. Downloads from local or private-network addresses can be blocked. Verify the publisher before installing.
2. **Review plain-English permissions before enabling**: Every newly installed package stays **disabled** until you explicitly review and approve its permissions. DeepStudent translates every requested capability into plain language:
   - *It needs no extra permissions* (common for pure Study Packs).
   - *Reads and changes your study data (notes, cards, questions, reviews, to-dos, library)*.
   - *Generate text with the current chat model* / *Sends system notifications* / *Runs automatically on a schedule*.
   - **Scoped network access**: *Read from `<host>` (read-only, this domain only)*, *Send write requests to `<host>` (high risk, this domain only)*, or *Connect to localhost port `<port>` (high risk, local service only)*.
3. **Approve to enable**: If a future version of a plugin asks for new permissions, DeepStudent pauses it and asks you to confirm again (*"Its permissions changed; please confirm again"*).

If the requested permissions go beyond what your study task needs, leave the plugin disabled.

---

## 3. AI Plugin Workshop & Refine with AI

Try a small tool, such as a searchable formula sheet. Check which model will receive your prompt and any examples you include. The model provider may charge for generation and subsequent revisions.

1. **Describe what you want**: Open **Plugin Workshop** (under **Settings → Plugins** or from **All Apps**), type your idea in plain English — for example, *"Add a searchable physics formula reference app to my desktop"* — and click **Build it with AI**.
2. **Review the proposed tool.** The Workshop builds and checks the tool, then shows the changes and permissions before installation. Review what it can read or modify. Test a new workflow on a sample note before applying it to your coursework.
3. **Improve on the spot with Refine with AI**:
   - Open your Workshop plugin window and click **Refine with AI** right in the window header whenever you want to tweak the layout, add a button, or fix a quirk.
   - If a previous version is available, open the plugin’s menu in **Settings → Plugins** and choose **Go back to the previous version**. Check the version number before confirming.

**Rolling back changes the plugin version.** It cannot undo changes the plugin already made to notes, cards or other data. Keep an independent backup before letting an extension edit important work.

---

## 4. Troubleshoot with Safe Mode

Use Safe Mode when a plugin freezes the interface or prevents startup. It pauses community extensions while you check the cause. Keep a [separate backup](./06-sync-backup-mobile-webui.md) before making changes.

### How to Enter Safe Mode

- **Desktop app.** Go to **Settings → Plugins** and click **Restart in Safe Mode**.
- **Desktop startup failure.** After two consecutive startup crashes, follow the recovery prompt on the next launch. You can also pass `--safe-mode` when starting the desktop app.
- **Self-hosted WebUI.** Set `DS_WEB_SAFE_MODE=1` in the server environment and restart the server. This affects browsers connected to that server.

### What Happens in Safe Mode

- Official apps stay available. Entering Safe Mode leaves your notes, cards and files in place. It cannot undo edits made before the restart.
- Community plugins show **Paused by Safe Mode**. You can inspect faults and disable a plugin before restarting.
- **Custom MCP auto-connect pauses automatically**: External custom MCP servers do not auto-connect in Safe Mode so a hanging external tool cannot block startup — you can still inspect or manually test them in **Settings → MCP Tools**.
- **Safe local import only**: You can still import a local `.dstuplugin` or `.dspack` file in Safe Mode (it is stored safely in a **Quarantined · Paused by Safe Mode** state without executing any code); remote **Install from link** downloads are paused.

### Three One-Click Rescue Tools

| Problem | Exact Rescue Button | What It Does |
|---|---|---|
| A plugin crashed or degraded | **Inspect faulted (N)** | Review the affected plugins, then disable or uninstall the suspected one. Check whether the problem recurs after restarting. |
| Plugin configuration file is damaged (`user.profile.json`) | **Back up & reset corrupted plugin profile** (shown on the **Plugin profile (user.profile.json) is corrupted** banner) | Backs up the damaged file first, then rebuilds a clean default plugin profile — **without touching any study data**. |
| Window layout is stuck or off-screen | **Reset UI Layout Cache (keeps study data)** | Clears broken window positions and desktop layout cache while leaving all notes, files, and cards intact. |

### Exit Safe Mode Cleanly

For self-hosted WebUI, unset `DS_WEB_SAFE_MODE` and restart the server when you are ready to load community plugins again.

On desktop, review the restart options.

1. Click **Exit Safe Mode & Restart**.
2. Review the **Exit Safe Mode and restart normally?** dialog:
   - Enabled third-party plugins marked as faulted or degraded are preselected for disabling. Review that selection.
   - Check or uncheck any plugin, or pick **Disable all & restart normally** if you want a completely clean boot.
3. Click **Disable selected (N) & restart** (or **Confirm exit & restart normally**, or **Stay in Safe Mode** to keep inspecting).

After restarting, open a note or deck that previously failed. If the issue returns, disable the affected plugin and collect a diagnostic bundle before reporting it.

<details>
<summary>Optional developer note: Extension architecture & developer reference</summary>

DeepStudent separates declarative zero-code Study Packs (`.dspack`) from UI-first Workshop bundles (Tier 2, calling permission-gated study data, model, and notification capabilities) and full extensions (Tier 3). Fine-grained network permissions scope read-only domains, write domains, and localhost ports explicitly, and corrupted `user.profile.json` recovery backs up the damaged file before restoring clean defaults without altering user databases. See the [extension reference](https://github.com/helixnow/deep-student/blob/main/docs/plugins/PLUGIN-V2.md) for package details.

</details>

---

## Next Steps

- Back up your workspace, sync across devices, or use DeepStudent on your phone and browser → [06 · Backups, Cloud Sync, Mobile & WebUI / PWA](./06-sync-backup-mobile-webui.md)
- Jump back to the 1-minute rescue checklist anytime → [01 · Quickstart & Three-Minute Workflows](./01-quickstart.md#quick-scenario-3-1-minute-safe-mode-self-rescue)

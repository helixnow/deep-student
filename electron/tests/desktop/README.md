# Desktop acceptance

These manual tests launch the Electron shell, Host and real native windows on a logged-in, unlocked desktop. Each run uses a new temporary profile, a local HTTP server with a dummy key and one or two sample windows. The test renderer skips onboarding without storing an agreement. The server supplies scripted tool calls and verifies the actual request format, observed UI controls, JPEGs and readback. It does not assess a cloud model's visual reasoning or a vendor's API access.

## Run

Install the project dependencies and start Vite with `npm run dev`. In another terminal, from the repository root, build the preload and the native executable for this machine.

```sh
node electron/scripts/build-preload.mjs
node -e "require('./electron/scripts/build-desktop.cjs')('electron/.build/dstu-desktop' + (process.platform === 'win32' ? '.exe' : ''), process.arch === 'arm64' ? 'arm64' : 'x86_64')"
node electron/tests/desktop/acceptance.mjs edit responses
node electron/tests/desktop/acceptance.mjs edit chat
node electron/tests/desktop/acceptance.mjs edit responses astra
```

Use `DS_ELECTRON_DEV_URL` for a different local Vite port. The default is `http://127.0.0.1:1422`. On macOS 14 or later the test needs Xcode command line tools, Screen Recording and Accessibility access for the test app. Windows uses the 64-bit .NET Framework compiler and UI Automation. Run one test at a time on an idle desktop. System input can change focus. Do not interact with the test windows during the run.

Replace `edit` with one of these scenarios. Add `astra` after the protocol for `gpt-6.3-astra`. The default model ID is `deepseek-flash`.

| Scenario | What the run verifies |
| --- | --- |
| `edit` | Inspect the sample, approve a field change and a button press, then verify the updated text and exactly one button event. |
| `cross` | Observe the focused workspace chat, approve navigation to https://example.com/ in a temporary browser context, read the real page title and transfer it to the sample. Requires public Internet access for this page only. |
| `multi` | Start with a view-only window, grant a second editable window on request, switch previews and approve changes in the second window. |
| `draft` | On macOS, request a lecture window from chat, inspect excerpts, deselect a card, edit a cloze and read back the saved cards from the local library. |
| `decline-first` | Decline the initial invitation without sharing any window metadata or pixels. |
| `handoff` | Take over during approval, add an instruction, return control and reobserve without executing the pending write. |
| `handoff-http` | Take over while the image request is in flight and verify the connection closes before returning control. |
| `readonly` | A view-only window rejects a write before approval. |
| `decline` | Decline a request for another window. |
| `reject` | Decline a proposed edit in the approval bar and verify zero writes. |
| `followup` | Complete a change and send a second message in the same chat. The grant ends automatically. Only an invitation may be offered. No screenshot or UI control tree carries over. |
| `stop` | Stop while approval is pending and verify later requests contain no shared image. |
| `inflight` | Stop with an image request in flight and verify that the server sees the connection close. |
| `pointer` | On macOS, approve a click at screenshot coordinates in the sample window. |
| `activate` | On macOS, focus the isolated Electron window, approve activation, and verify the exact shared window becomes frontmost. |
| `gestures` | On macOS, check scroll, drag, double-click and right-click using events delivered to the test pad and a new observation after each action. |
| `keyboard` | On macOS, approve moving the caret and inserting multilingual text into the focused field, then verify the result. |
| `hotkey` | On macOS, issue the registered stop shortcut with the sample in front and verify zero writes. |

Set `DS_TEST_NARROW=1` and `DS_TEST_DARK=1` to exercise a 480 × 690 dark layout. The first log line gives the temporary profile path. Preview and approval screenshots stay there for manual inspection. Only the window belonging to the spawned sample process should be selected. The host and UI enforce all normal approval and access checks.

For a packaged build use `npm run build` then `node electron/scripts/package.mjs --mac --dir` or `--win --dir` on the matching OS. The macOS helper belongs in `Contents/MacOS/dstu-desktop`, and the Windows helper in `resources/dstu-desktop.exe`. Neither helper is loaded from inside the application archive.

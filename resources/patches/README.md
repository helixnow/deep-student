# Dependency patches

`@nvq+flowtoken+2.0.6.patch` keeps FlowToken's existing Markdown parser and text
animations, while loading `DefaultCode` only for a language code node. Ordinary
prose and inline code no longer load the syntax highlighter and Tabler icon
barrel. The pending code chunk displays the original code text. The unused
`docco` import is removed; FlowToken's `DefaultCode` already ignores `codeStyle`.

The patch targets the published CommonJS runtime. Its `import()` must remain a
native dynamic import so Vite can split the code renderer. `patch-package` runs
after installation, and the dependency is pinned to 2.0.6 so an upgrade cannot
silently bypass the patch. When upgrading, verify the prose/inline-code import
boundary, nested code blocks, animation, and code copying with
`FlowToken.lazyCode.test.tsx` and `MarkdownRenderer.flowtoken.test.tsx`.

`@milkdown+components+7.22.1.patch` lets the existing URL resolver set the
first image source in both block and inline views. With an async resolver,
mounting the original Markdown path first makes the WebView request
`/notes_assets/…` over HTTP. That request can fail before the local image
arrives and leave a broken preview. Synchronous and unproxied sources are
still assigned by `bindAttrs` before mount. When upgrading, verify both
views with the image tests and open a shared PNG in the mobile app. Check
that the preview opens and no HTTP request targets the local asset path.

`@milkdown+plugin-automd+7.22.1.patch` omits the block ID comment from the
temporary paragraph used by inline Markdown conversion. The stored document
keeps its IDs. Without this change the plugin searches the comment for the
cursor and can insert a literal ∅ into the note on each space. When upgrading,
run `automdLatexGuard.test.ts` and type spaces, bold text and mathematical
symbols in a saved note. Reopen it and verify the text and block link.

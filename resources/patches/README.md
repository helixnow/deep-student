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

`node-gyp+12.4.0.patch` adapts `node-gyp/lib/install.js` to `tar` v8 (`^8.1.0`),
where `tar.extract()` no longer returns a Node.js Writable stream and instead
consumes an async iterable via the `input` option. The patch streams downloaded
header tarballs into `tar.extract({ input })` while computing the SHA-256
checksum across all response bytes (including any trailing bytes after tar EOF),
so `@electron/rebuild` continues to work cleanly with `tar` v8. Remove this
patch once upstream `node-gyp` migrates to `tar` v8 natively.

# QuickMind Renderer Bug Report
# Identified via static code analysis of _renderMarkdown() in conv-renderer.js
# Status: all 8 bugs fixed in Phase 1

---

## Bug 1: No Nested List Support

**Severity:** High
**Status:** Fixed

**Input:**
```
- Parent item
  - Child item
    - Grandchild item
```

**Expected output:**
```html
<ul><li>Parent item<ul><li>Child item<ul><li>Grandchild item</li></ul></li></ul></li></ul>
```

**Actual output (before fix):**
```html
<ul><li>Parent item</li><li>Child item</li><li>Grandchild item</li></ul>
```

**Root cause:** The renderer used flat boolean flags (`inUl`, `inOl`) with no indentation tracking. Any list item at any indent level was treated as flat. No nesting stack existed.

**Fix:** Replaced boolean flags with a `listStack` array. Each entry tracks `{type, indent, liOpen}`. When a list item has greater indent than the stack top, a new sub-list is opened inside the current `<li>`. When indent decreases, lists are popped and closed in proper order.

---

## Bug 2: H4–H6 Not Rendered as Headings

**Severity:** Medium
**Status:** Fixed

**Input:** `#### Deep heading`

**Expected output:** `<h6>Deep heading</h6>` (H4 + 2 = H6, clamped)

**Actual output:** `<p>#### Deep heading</p>`

**Root cause:** The heading regex was `/(#{1,3})\s+(.+)/` — capped at 3 hashes. H4, H5, H6 markdown (4–6 `#` chars) fell through all checks and were rendered as paragraphs.

**Fix:** Changed regex to `/(#{1,6})\s+(.+)/`. The existing `+2` offset is preserved (H1→h3, H2→h4, ..., H4→h6, H5/H6 clamped to h6), maintaining the UI's intentional small heading sizes. CSS rule extended to include h6.

---

## Bug 3: Blockquotes Not Rendered

**Severity:** Medium
**Status:** Fixed

**Input:** `> This is a quote`

**Expected output:** `<blockquote>This is a quote</blockquote>`

**Actual output:** `<p>&gt; This is a quote</p>`

**Root cause:** No blockquote handler existed in the line-processing loop. The `>` was HTML-escaped by `inline()` and wrapped in `<p>`.

**Fix:** Added a `trimmed.startsWith('>')` check before the paragraph fallback. Single-level blockquotes are handled. Nested blockquotes (`> >`) render as single-level with the inner `>` visible as text — known limitation.

---

## Bug 4: Links Not Rendered

**Severity:** High
**Status:** Fixed

**Input:** `Visit [Google](https://www.google.com) for more`

**Expected output:** `Visit <a href="https://www.google.com" target="_blank" rel="noopener">Google</a> for more`

**Actual output:** `Visit [Google](https://www.google.com) for more` (HTML-escaped `[`)

**Root cause:** The `inline()` function processed only `***`, `**`, `*`, and `` ` `` patterns. No `[text](url)` link pattern was included.

**Fix:** Added link regex to `inline()`: images processed first (to prevent `![` being partially matched as a link), then links.

---

## Bug 5: Images Not Rendered

**Severity:** Low
**Status:** Fixed

**Input:** `![Alt text](https://example.com/image.png)`

**Expected output:** `<img src="https://example.com/image.png" alt="Alt text">`

**Actual output:** `![Alt text](https://example.com/image.png)` (escaped brackets)

**Root cause:** Same as Bug 4 — `inline()` had no image pattern.

**Fix:** Added image regex to `inline()`, processed before links. `"` in src/href values is escaped to `&quot;` to prevent attribute injection.

---

## Bug 6: Horizontal Rules Not Rendered

**Severity:** Low
**Status:** Fixed

**Input:** `---` (or `***` or `___` on their own line)

**Expected output:** `<hr>`

**Actual output:** `<p>---</p>`

**Root cause:** No horizontal rule handler. Lines with only dashes/asterisks/underscores fell through to the paragraph case.

**Fix:** Added check `/^(\*{3,}|-{3,}|_{3,})$/.test(trimmed)` before the heading check. Only fires when the line has NO `|` character (table lines are checked first, so `---` separators in tables are not affected).

---

## Bug 7: Code Block Language Class Missing

**Severity:** Low
**Status:** Fixed

**Input:**
````
```javascript
const x = 1;
```
````

**Expected output:** `<pre><code class="language-javascript">const x = 1;</code></pre>`

**Actual output:** `<pre><code>const x = 1;</code></pre>`

**Root cause:** The opening fence line was used only to toggle `inPre`. The language identifier after the backticks (e.g., `javascript`) was discarded.

**Fix:** Extract language from `rawLine.trim().slice(3).trim()`, sanitize to `[a-zA-Z0-9+#-]` only (covers c++, c#, etc.), store as `preLang`, and emit as `class="language-${preLang}"` on the `<code>` element.

---

## Bug 8: Table Empty Cells Stripped

**Severity:** Medium
**Status:** Fixed

**Input:**
```
| A | B | C |
|---|---|---|
| 1 | | 3 |
```

**Expected output:** Row with cells: `1`, `(empty)`, `3`

**Actual output:** Row with cells: `1`, `3` (empty cell stripped, remaining cells shifted left)

**Root cause:** `flushTable()` used `.split('|').map(c => c.trim()).filter(Boolean)` to parse cells. `filter(Boolean)` removes empty strings, which includes intentionally-empty cells, causing remaining cells to shift position.

**Fix:** Replaced with a `parseRow()` helper that removes only leading and trailing empty strings (from the `|` delimiters at line start/end), preserving internal empty cells at their correct positions.

---

## Bug 9 (Bonus): Table Alignment Not Applied

**Severity:** Medium
**Status:** Fixed

**Input:**
```
| Left | Center | Right |
| :--- | :---:  | ---:  |
| a    | b      | c     |
```

**Expected output:** `<th style="text-align:left">`, `<th style="text-align:center">`, `<th style="text-align:right">`

**Actual output:** `<th>` (no alignment style)

**Root cause:** The separator row (`:---`, `:---:`, `---:`) was correctly detected as the separator and skipped in body row rendering, but the alignment information was parsed by the detection logic but never stored or applied to cell elements.

**Fix:** `parseRow()` parses the separator row in `flushTable()`. Each cell pattern is mapped: `/^:-+:$/` → center, `/^:-+$/` → left, `/^-+:$/` → right. Applied as inline `style="text-align:..."` on both `<th>` and `<td>` elements.

---

## Known Limitations (Not Fixed in Phase 1)

- **Nested blockquotes** (`> > text`): Renders as single-level blockquote with inner `>` visible as text. Full recursive nested blockquote support requires multi-pass processing.
- **Two consecutive tables without blank line**: Second table's header row is treated as a body row of the first table. Extremely unlikely in Sonnet output (Phase 2 formatting rules require blank lines around blocks).
- **Inline HTML**: Raw HTML tags inside markdown are not sanitized or rendered — they are HTML-escaped. This is intentional for security.

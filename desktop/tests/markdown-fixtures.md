# QuickMind Markdown Renderer Test Fixtures
# 40 real-world samples for side-by-side regression testing

---FIXTURE 1: Unordered list with - bullets---
- First item
- Second item
- Third item

---FIXTURE 2: Unordered list with * bullets---
* Apple
* Banana
* Cherry

---FIXTURE 3: Unordered list with + bullets---
+ Option A
+ Option B
+ Option C

---FIXTURE 4: Nested unordered list (2-space indent)---
- Level 1 item
  - Level 2 item
  - Another level 2
- Back to level 1

---FIXTURE 5: Nested unordered list (4-space indent)---
- Parent item
    - Child item A
    - Child item B
- Another parent

---FIXTURE 6: Deeply nested unordered list (3 levels)---
- Top level
  - Middle level
    - Bottom level item
  - Back to middle
- Top again

---FIXTURE 7: Numbered list---
1. First step
2. Second step
3. Third step

---FIXTURE 8: Numbered list with gap paragraph---
1. Install dependencies
2. Configure environment
3. Run the application

Some text between lists.

1. Step four
2. Step five

---FIXTURE 9: Mixed ordered and unordered nested---
1. First ordered item
   - Bullet under first
   - Another bullet
2. Second ordered item
   - Bullet under second

---FIXTURE 10: Unordered list with inline formatting---
- **Bold item** with extra text
- Normal item here
- *Italic item* in list
- Item with `inline code` inside

---FIXTURE 11: Code block JavaScript---
```javascript
function greet(name) {
  return `Hello!, ${name}!`;
}
console.log(greet('World'));
```

---FIXTURE 12: Code block Python---
```python
def fibonacci(n):
    if n <= 1:
        return n
    return fibonacci(n-1) + fibonacci(n-2)

print(fibonacci(10))
```

---FIXTURE 13: Code block Bash---
```bash
npm install
npm run build
npm start
```

---FIXTURE 14: Code block with no language tag---
```
SELECT * FROM users
WHERE active = true
ORDER BY created_at DESC;
```

---FIXTURE 15: Code block containing markdown syntax (must not be rendered)---
```
- This is NOT a list
**This is NOT bold**
# This is NOT a heading
| This | Is | Not | A | Table |
```

---FIXTURE 16: Inline code spans---
Use `npm install` to install dependencies. The `package.json` file contains config. Call `console.log()` to debug.

---FIXTURE 17: Table with alignment markers---
| Name | Score | Grade |
| :--- | :---: | ---: |
| Alice | 95 | A |
| Bob | 82 | B |
| Charlie | 71 | C |

---FIXTURE 18: Table with empty cells---
| Column A | Column B | Column C |
|----------|----------|----------|
| Value 1 | | Value 3 |
| | Value 5 | Value 6 |

---FIXTURE 19: Table without leading/trailing pipes---
Name | Age | City
:--- | :---: | ---:
Alice | 30 | New York
Bob | 25 | Chicago

---FIXTURE 20: Bold text---
This is **bold text** in a sentence. Also **multiple bold words here** work fine.

---FIXTURE 21: Italic text---
This is *italic text* in a sentence. Also *multiple italic words here* work fine.

---FIXTURE 22: Bold and italic combined---
This is ***bold and italic*** text. Mix of **bold** and *italic* separately.

---FIXTURE 23: Header H1 (displays as H3 in UI)---
# Main Application Heading

---FIXTURE 24: Header H2 (displays as H4 in UI)---
## Sub Section Heading

---FIXTURE 25: Header H3 (displays as H5 in UI)---
### Detailed Section

---FIXTURE 26: Headers H4, H5, H6 (previously broken — fell through to p)---
#### Deep heading four
##### Deep heading five
###### Deep heading six

---FIXTURE 27: Blockquote (previously missing)---
> This is a blockquote paragraph.
> It provides additional context.

---FIXTURE 28: Nested blockquote (single-level rendered correctly)---
> Outer quote here
> > Inner nested quote attempt

---FIXTURE 29: Links (previously missing from inline())---
Visit [Google](https://www.google.com) for search. Check [the docs](https://docs.example.com) for more info.

---FIXTURE 30: Image (previously missing from inline())---
![QuickMind logo](https://example.com/logo.png)

---FIXTURE 31: Horizontal rule with dashes (previously missing)---
Text before the rule.

---

Text after the rule.

---FIXTURE 32: Horizontal rule with asterisks---
Text above the divider.

***

Text below the divider.

---FIXTURE 33: Edge case - empty list items---
- First item
- Third item (second was empty above)

---FIXTURE 34: Edge case - inline formatting inside list items---
- Start with **bold** and end normal
- Normal start with *italic* middle
- `code` at the start of item
- ***bold italic*** entire item text

---FIXTURE 35: Edge case - table with single column---
| Single Column |
| :------------ |
| Row one |
| Row two |
| Row three |

---FIXTURE 36: Edge case - code block with HTML special chars---
```html
<div class="container">
  <p>Hello &amp; World</p>
  <span style="color: red;">text</span>
</div>
```

---FIXTURE 37: Edge case - link with special chars in URL---
[Search results](https://example.com?q=hello+world&lang=en&page=1)

---FIXTURE 38: Realistic AI response — explanation with mixed formatting---
Here is how to set up the project:

1. Clone the repository
2. Install dependencies
3. Configure environment variables

Run the following command:

```bash
npm install && npm start
```

The key files are:
- `package.json` — project configuration
- `src/index.js` — entry point
- `.env` — environment variables

---FIXTURE 39: Realistic AI response — feature comparison table---
| Feature | Basic Plan | Pro Plan |
| :--- | :---: | :---: |
| Users | 5 | Unlimited |
| Storage | 10 GB | 1 TB |
| API calls | 1,000/day | **Unlimited** |
| Support | Email | **24/7 Priority** |

---FIXTURE 40: Realistic AI response — headers with code and blockquote---
### Getting Started

Install the package:

```bash
npm install quickmind-sdk
```

> **Note:** Requires Node.js 18 or higher.

### Configuration

Set the following environment variables:

- `QM_API_KEY` — your API key
- `QM_MODEL` — model to use (default: `claude-sonnet-4-6`)

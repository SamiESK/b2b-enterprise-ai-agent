# Chat, files and the web

Last updated: 2026-12-09 21:40 UTC
Maintained by: EWP
Status: draft
For: users
Applies to: app 1.2.0-rc.2 / server v1.2.0-rc.2 and later

## What you will do

- Chat with the agent and find old chats.
- Attach files and images.
- Ask for PDF, Word, Excel, CSV, Markdown or PowerPoint files.
- Use web search and links you paste.
- Work out numbers and draw charts from your data.
- Ask about your company's documents.
- Fix things when no answer appears.

## Steps

### 1. Chat

You can chat in the main window or in the strip. Both use the same history.

1. In the main window, open **Chats**, then the **Chat** tab. Or press **New
   chat** on Home.
2. Type in **Ask anything...** and press **Send** (or **Enter**).
3. While it works, a status line says what it is doing. Press **Stop
   generating** (or **Esc**) to stop it.
4. Each new message in the same chat can use what came before. To start fresh,
   press **New chat**.
5. Under an answer you can copy it or ask for a new answer. If an answer was
   cut off, press **Continue**.

### 2. Find and delete old chats

1. Open **Chats**, then the **History** tab.
2. Use **Search conversations...** to find a chat. Click it to open it and
   carry on.
3. To delete one chat, open it and press **Delete**. To delete all, press
   **Delete all** and confirm.
4. In the strip, the **Chat history** button shows the same chats. **See All**
   opens the main window.

Deleting a chat does not delete what the agent remembered from it. To remove a
memory, use the Memory page. See
[Memory, notes and tasks](user-memory-notes-tasks.md).

### 3. Attach files and images

1. In the main window, press **+** (**Add context**), then **Upload File**,
   and pick the file. In the strip, use **Attach file or image**.
2. To add an image, you can also copy it and paste it into the message box
   (**Ctrl+V**).
3. Type what you want done with the file, and send.

Files you can attach:

| Kind | Types |
|---|---|
| Documents | PDF, Word (.docx), Excel (.xlsx), CSV, text, Markdown, JSON |
| Images | PNG, JPG, GIF, WEBP, BMP |
| Other text | log, YAML, XML, HTML |

Limits and notes:

- Up to 100 MB a file. Very long files are cut to fit; the agent tells you.
- Old Office files (.doc, .xls) and PowerPoint files (.pptx) cannot be
  attached. Save them as .docx, .xlsx or PDF first.
- A file stays with the chat for about 2 hours. After that, attach it again.

### 4. Get a file back

Ask for the file type in plain words. The agent can make:

- PDF
- Word (.docx)
- Excel (.xlsx)
- CSV
- Markdown (.md)
- PowerPoint (.pptx), with charts you can edit in PowerPoint

Steps:

1. Ask, for example: "Make a Word document with these meeting points" or "Turn
   this table into an Excel file".
2. A card with the file appears under the answer.
3. Press **Download**. The file is saved to your **Downloads** folder and the
   button changes to **Saved to Downloads**.

PowerPoint decks use your company's theme if your server operator has set one.
A deck downloaded again later from an old chat uses the plain look.

### 5. Web search and links

1. To search the web, ask for it: "Search the web for ..." or ask about
   something recent. The answer lists the sources it used, as links.
2. To read a page, paste its link in your message. The agent reads up to 3
   links a message.
3. It reads public web pages that are plain HTML or text. It does not open
   pages that need a sign-in.
4. It reads internal company sites only if your company has allowed them.
5. It never opens a link it made up itself; only links from you, your
   attached file or your screen.

### 6. Calculations and charts

1. Attach a spreadsheet or CSV file, or put the numbers in your message
   ("Here are our monthly sales: ... Make a forecast and a chart").
2. Ask for what you want worked out: totals, trends, comparisons or a chart.
3. The agent runs the calculation on your company's server and answers with
   the figures. Charts come back as image files, or inside a PDF, Word or
   PowerPoint file if you ask for one.

It makes at most 4 charts an answer, and each person can run 60 calculations
a day.

### 7. Your company's documents

When your company has added documents (policies, procedures, manuals) to the
company library, just ask about them. The answer names the document and page
it used, for example "(Travel Policy, p. 12)". Your company has not added any
documents yet.

## Tips

- Put the data and the request in the same message. Write "Here is the data:
  ... Make an Excel file from it", not the data in one message and "make a
  file" in the next.
- Say the file type you want (Word, PDF, Excel, CSV, PowerPoint).
- For long files, say which part matters ("only section 3").
- Do not paste passwords or keys in a chat.
- Answers can be wrong. Check facts, numbers and names before you use them.

## If something goes wrong

| What you see | What to do |
|---|---|
| Nothing appears for a long time | Wait up to a minute for long work. Then press **Stop generating** and send again. |
| The answer stops halfway | Press **Continue** under the answer. |
| An empty answer | Send again, or start a **New chat** and ask again with fewer words. |
| No file card, only text | Ask again in one message with the data and the words "make a ... file". |
| **Download** fails | Check that your **Downloads** folder exists and has space, then press **Download** again. |
| A message that the file is too big | Split the file, or save only the part you need. |
| A Word file shows tables as text with `|` signs | A known problem (#154), fixed on the server from v1.2.0-rc.3. If you still see it, ask for the table in Excel and tell your admin. |
| A draft offers **Send via Gmail** but Gmail is not connected | A known problem (#155). Copy the draft into your mail app. |
| A web page could not be read | It may need a sign-in, be too big (over 5 MB) or too slow (over 10 seconds). Copy the text into the chat instead. |
| A message about a usage limit | Tell your admin. |
| The app says it cannot reach the server | Check you are on the company network or VPN, then tell your admin. |

If the problem stays, tell your admin what you asked and at what time. Do not
send them the private content unless they need it.

## Related features

- [Getting started](user-getting-started.md)
- [Memory, notes and tasks](user-memory-notes-tasks.md)
- Data analysis: see step 6.

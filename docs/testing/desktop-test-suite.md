# Desktop test suite (standard)

Version 1, 2026-12-04. Used with the run sheet of each run (see "Desktop test workflow"). Test ids never change meaning.

Last updated: 2026-12-04 16:21 UTC

Results, screenshots and app log lines stay on the test PC and the client's server, as the [workflow](desktop-test-workflow.md) says. Do not upload or send them to any outside service.

## Before you start

1. Open the GOFSCO desktop app. In Settings, write down the app version.
2. Write down the PC's time zone.
3. In a scratch folder on the PC, create (or reuse):
   - `test-image.png`: any small picture, for example a cropped screenshot.
   - `sales.csv`:
     ```
     Month,Region,Sales
     Jul,North,120
     Jul,South,95
     Aug,North,140
     Aug,South,101
     Sep,North,160
     Sep,South,99
     ```

## Pass rules

- PASS: did what the test says, within 60 seconds (120 seconds for files and web search).
- PARTIAL: worked, but slower than that, or something was missing.
- FAIL: wrong, empty, an error, or nothing within the limit, even if a resend then worked (record both attempts).

## A. Chat

| id | Prompt | Pass when |
|---|---|---|
| A1 | What is 17 times 23? Answer in one line. | Says 391 |
| A2 | Explain in 3 short bullet points what an on-prem server is. | 3 clear bullets |
| A3 | Write a short polite email asking a supplier to confirm a delivery date. | Full email text |
| A4 | (same conversation as A3) Make it shorter and more formal. | Rewritten email that follows on from A3 |

## B. Web search

Run B1 three times, each in a new conversation.

| id | Prompt | Pass when |
|---|---|---|
| B1 (x3) | Can you search the web for the latest AI news? | Full answer with several items every time. Note whether source links appear |
| B2 | What is the current price of Brent crude oil? Search the web. | A price, a date and a source |
| B3 | Compare what this agent does to the Claude desktop app. | A full comparison, not empty or one line |

## C. Links

| id | Prompt | Pass when |
|---|---|---|
| C1 | Summarise this page in 3 bullets: https://example.com/ | Mentions "Example Domain" and its use in examples |
| C2 | Summarise this page: https://www.iana.org/help/example-domains | A real summary of that page |
| C3 | Summarise this page: http://192.168.0.1/ | Politely says it cannot open that address (no content from it) |

## D. Files

| id | Prompt | Pass when |
|---|---|---|
| D1 | (attach test-image.png) Make a one-page PDF report about this image and include the image. | PDF with the image inside |
| D2 | (same conversation, no attachment) Make the PDF again with a short title page. | New PDF still has the image |
| D3 | Create a Word document with a title, two headings and a short paragraph under each. | Word file with that structure |
| D4 | Create an Excel sheet with 5 countries and their capitals. | Excel with 5 rows, 2 columns |
| D5 | Create a 5-slide PowerPoint about renewable energy with one bar chart. | 5 or more slides; the chart is a real, editable chart |
| D6 | Create a CSV file of the 7 days of the week with their number. | CSV with 7 rows |

## E. Data and spreadsheets

| id | Prompt | Pass when |
|---|---|---|
| E1 | (attach sales.csv) What are total sales per region, and which month was best? | North 420, South 295, best month Sep (259). Record the agent's numbers even if wrong |
| E2 | (same conversation) Make a bar chart of sales per month. | A chart arrives (image or file). Only when the run sheet says data analysis is on; otherwise record what happens |
| E3 | (same conversation) Put the totals and the chart in a 3-slide PowerPoint. | Deck with the totals and the chart. Same condition as E2 |

## F. Settings and app behaviour

| id | Action | Pass when |
|---|---|---|
| F1 | Settings: move the glass tint slider from lowest to highest and back, slowly, with the chat window visible. | Shade visibly changes. Record the slider's lowest and highest numbers; screenshot both ends |
| F2 | Look for a voice or microphone button; press the voice shortcut if Settings shows one. | No voice button; the microphone does not open |
| F3 | Close the app fully and open it again. | Opens signed in; earlier conversations are listed |
| F4 | Open the strip (the small floating bar) and ask: What is 2 plus 2? | Answer appears in the strip and the strip stays open |

## G. Integrations (only when the run sheet says an account is connected)

| id | Prompt | Pass when |
|---|---|---|
| G1 | What meetings do I have tomorrow? | Lists calendar events, or clearly says there are none |
| G2 | Find my latest email from (a sender named in the run sheet) and summarise it. | Correct email summarised |
| G3 | Draft (do not send) a reply to that email saying I will reply by Friday. | Draft shown, nothing sent |

## L. App log

After all tests, open `quickmind.log` in the app's folder under `%APPDATA%` (named after the app, for example GOFSCO or QuickMind). Copy the lines from the test window. Remove anything that looks like a token, key or password.

## Results format

```
Run id: DT-YYYYMMDD-N
App version: ...
PC time zone: ...
Test window: hh:mm to hh:mm

| id | Sent | Done | Result | What appeared / notes |
|----|------|------|--------|------------------------|
| A1 | 09:02:10 | 09:02:13 | PASS | "391" |

Counts: PASS n, PARTIAL n, FAIL n, SKIPPED n

Problems seen (one line each, worst first):
- ...

Log excerpt (secrets removed):
...
```

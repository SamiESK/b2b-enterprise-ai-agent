# Voice

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft

## What it does
Voice lets users talk to the agent instead of typing: dictate text into any
app, speak a question or command, and have answers read aloud.

## Who uses it and when
Users who prefer speaking, or who write a lot. It is a company switch: the
provider turns it on or off for the whole company.

## How it works (in plain words)
- The user holds a shortcut or clicks the microphone on the pill and speaks.
- The app gets a short-lived token from the company's server and streams the
  audio from the PC straight to Deepgram, which turns speech into text. The
  user's [dictionary](dictionary.md) words are sent as hints.
- For dictation, the server tidies the text with the AI and the app pastes it
  where the user was typing. [Snippets](snippets.md) are expanded here.
- For a spoken question, the text goes to chat as if typed.
- Read aloud: the server asks Deepgram to turn the answer into speech.
- Dictation history is kept on the server and on the PC.
- Outside services: Deepgram (speech to text and text to speech), and the AI
  provider for clean-up.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | Off | 2026-12-03 | Switched off with `qm-onprem feature` (#12). The app hides the microphone, Dictations, Dictionary and Snippets. |
| MODHS | On hold | | |

## Limits and known issues
- Audio leaves the company network for Deepgram. No local speech-to-text on
  the server yet.
- When voice is off, the server refuses voice requests and the app's voice
  handlers stop early.
- Voice is the only use of the dictionary and snippets.

## Related
- #12, PR #15, PR #18, #20
- [Company switches](company-switches.md), [Dictionary](dictionary.md),
  [Snippets](snippets.md), [Meetings](meetings.md)

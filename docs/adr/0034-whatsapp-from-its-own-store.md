# ADR 0034: WhatsApp from its own message store (macOS)

Status: accepted (2026-10-28)

## Context

QuickMind reads a selected app through its window: the accessibility tree, or
a picture of it (ADR 0032). On macOS that fails for a chat app more often than
it works:

- a window on another desktop (Space) is invisible to both: the accessibility
  read finds no window, and the capture list holds only what is on screen;
- a closed or minimised window has nothing to read;
- an open one shows only the messages near where the chat is scrolled.

2026-10-28: WhatsApp was open on Desktop 2 and selected in the picker. The log
read `entire AX unavailable — nowin` and `raw-native → 0 chars`, and the model
got a 517-character note: "Their content could not be read directly, but use
their names and titles to answer as best you can." It answered from memory,
and asked why, said QuickMind was not allowed to read private chats. Nothing
said that; the note gave no reason, so the model made one up.

WhatsApp's Mac app keeps every chat it has in
`~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite`,
whatever its window is doing: plain SQLite with Core Data's names
(`ZWAMESSAGE`, `ZWACHATSESSION`, …). On the user's Mac it held 1,444 messages
in 100 chats and opened with `sqlite3 -readonly`, after macOS asked whether
Terminal may "access data from other apps". Messages has been read the same
way from `chat.db` for a long time (`_extractMessagesDbMac`), with Full Disk
Access asked for when it is refused (ADR 0030).

## Decision

**A selected WhatsApp is read from its store; its window only when the store
cannot be read** (`desktop/lib/whatsappStore.js`, called from
`lib/macCapture.js` `extractTextMac`).

Which chat:

1. the one the request names: its whole name, every word of it of three
   letters or more ("WhatsApp", "chat", "group" name nothing), or a person's
   first name;
2. else the one open in WhatsApp's window, when a window is on this desktop:
   its accessibility text is matched against each recent chat's latest 25
   texts. The chat list beside the chat shows one line of each chat, so a chat
   counts only with two or more of its messages in view, and more than any
   other. With no window on this desktop the walk is not started;
3. else the most recently active person or group (never Status, a channel, or
   a hidden or removed chat).

What is sent: the whole chat, oldest first, a heading per day, `time sender:
text`; "Me" for the user, a group member by their contact name, then the name
they set; media as `[photo]` with its caption; group events left out. It takes
the source's share of the screen-text budget (ADR 0032, whole text first);
past it the newest messages stay, and the header says how many earlier ones
did not fit, with "context truncated" as every cut says. The header names the
chat, says why that one, and says it came from the store, not the window.
Up to eight other chats' names follow, so the model can say what else is there.

How: the store is copied with its `-wal` and `-shm` (the newest messages live
there until WhatsApp checkpoints), the copy is opened with the Mac's
`/usr/bin/sqlite3 -readonly -json`, and deleted when the read ends. Columns are
asked for (`pragma_table_info`), not assumed: six are required, the rest (member
names, push names, captions, hidden, removed) are used when present. The copy
gives up after 15 s, since macOS can hold it on its own question.

**Refused, it says so.** A refused copy (`EPERM`, `EACCES`) brings up the Full
Disk Access explainer, once a boot, now titled "Let QuickMind read Messages and
WhatsApp": one grant covers both. Meanwhile the window is read, as before.

**What was not read is said, with its reason** (`desktop/lib/unreadNote.js`),
for every app on the Mac, not only WhatsApp. The note is headed "Selected by the
user, but NOT read: nothing here is their content", and each item says why: no
window on this desktop ("closed, minimised, hidden, or on another desktop",
from `macWindowProbe.frontWindowOf`), a window there that gave neither text nor
picture, a browser tab whose page could not be read, or the store's own reason
(Full Disk Access; macOS still asking). "Answer as best you can" is gone.

## Privacy

Only when the user selects WhatsApp in the picker, and only the one chat, plus
the names of up to eight others. Read on the Mac, from a copy deleted after;
WhatsApp's own files are never opened for writing. The text goes to the model
as screen text does, and memory treats it as screen text: it informs what is
extracted about the user, and is never stored itself (ADR 0021).

## Consequences

- The store's schema is WhatsApp's, private and unannounced. A renamed
  optional column costs a name; a renamed required one sends the read back to
  the window, and the log says which (`[QM whatsappDb] not read (unreadable:
  not the expected tables (no …))`).
- The message type numbers (1 photo, 2 video, 3 voice message, 4 contact card,
  5 location, 8 document, 11 GIF, 15 sticker, 6 a group event) are the ones
  WhatsApp's iPhone store uses, assumed for the Mac. A type not in the list
  shows its text, or nothing.
- Not shown: reactions, which message a reply quotes, polls.
- The bare hotkey with WhatsApp in front (nothing selected) still reads the
  window. Windows is not covered.
- Not yet run inside QuickMind on a real Mac; only Terminal's read of the store
  has been. The log line `[QM whatsappDb] "<chat>" (named|open|recent) → N
  chars` is the measurement.

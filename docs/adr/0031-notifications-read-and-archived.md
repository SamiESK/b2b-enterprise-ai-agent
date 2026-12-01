# ADR 0031: The bell: read is not archived

Status: accepted (2026-10-23)

## Context

The bell's panel was a small list with one action, "Dismiss all". The user
asked for it to look like Wispr Flow's: bigger, an empty state ("You're all
caught up!") with a drawing, and two tools in its header, one to show New or
Archived and one with "Mark all as read" and "Archive all".

Reminders were the only notifications the server kept, and one flag carried
both meanings. `dismissed` was set when a reminder was **seen** (hovering it
in the bell called `dismissReminder`) and when it was **dismissed** (its ×).
A dismissed reminder dropped out at the next load, so hovering one made it
vanish a minute later. "Dismiss all" called `DELETE /api/reminders`, which
deleted every reminder, the ones still to come with them.

So there was no "read but kept" state for Mark all as read to set, and an
Archived list would have filled with everything the user had only glanced at.

## Decision

**Two marks on a reminder.** `read_at` (new): the user has seen it in the
bell. `dismissed`: it is archived. They are set apart:

| In the bell | Server | The reminder |
|---|---|---|
| hover an unread one | `PATCH /api/reminders/:id/read` | read, stays in New |
| Mark all as read | `POST /api/reminders/read-all` | every one that went off, read |
| its × | `PATCH /api/reminders/:id/dismiss` (as before) | archived, and read |
| Archive all | `POST /api/reminders/archive-all` | every one that went off, archived |

**Archive all never touches a reminder still to come.** `/due` skips
dismissed reminders, so archiving one would stop it going off; "Archive all"
is not "cancel my reminders". Both bulk routes act only on `fired = true`.
Nothing in the bell deletes a reminder any more; `DELETE /api/reminders` is
left to wiping all data (`ipc/conversations.js`).

**Unread** is gone off, not read, not archived: the bell's dot and count, and
the Dock / taskbar badge (`ipc/reminders.js unreadCount`). Main counts the
badge again from the server after each change instead of subtracting one, so
archiving a reminder that was already read no longer takes one off twice.

**The panel.** One size, 420 × 520 (`ipc/notifWindow.js`), the list scrolling
inside it. Show (New, Archived; every open starts on New) and More (Mark all
as read, Archive all; each off when there is nothing to do). Its menus open in
the popup window (`notif-window.js`); what they pick is decided in the overlay
(`src/overlay/notifications.js`), like every other click there. Archived shows
the newest 50. The update and meeting rows are the app's own: Archive all
removes them as Dismiss all did, and a reload of reminders no longer drops
them. The empty state's drawing (a bell asleep in a nightcap) is QuickMind's
own.

## Consequences

- The bulk calls are not queued for replay offline (`noQueue`): "Archive all"
  replayed an hour later would archive reminders that went off after it was
  pressed. A call that fails is put right by the next load, every 60 seconds.
- Reminders a user hovered before this change were marked dismissed, so they
  show in Archived. That is where they had gone anyway.
- The phone has no reminders list, so nothing changes there.

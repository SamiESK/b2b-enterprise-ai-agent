'use strict';

/**
 * assistant/scripts.js — the AppleScript the Assistant's first hands run
 * (ADR 0025: "talking to the app").
 *
 * EVERY SCRIPT HERE IS CONSTANT. The model never writes AppleScript, and no
 * user or model text is ever spliced into a script: the recipient and the
 * message travel as `argv` (`on run argv`), so a body containing quotes,
 * `end tell` or `do shell script` is just text Messages sends. That is the
 * whole injection story, and it is why these are fixed strings and not
 * templates.
 *
 * ONE MORE DOOR: osascript reads its own options from the same argument list
 * the script's argv comes from, and "-e <text>" means "run this statement". A
 * contact searched for as "-e …", or a message that begins with a dash, could
 * be taken as an option rather than as data. So every argument travels with
 * ARG_PREFIX in front (toArgv), which no option starts with, and each script
 * reads its arguments through `arg`, which drops it.
 *
 * Messages' dictionary is the modern one (macOS 11+, where Messages became a
 * Catalyst app): `account` and `participant`, not `service` and `buddy`.
 * QuickMind already requires macOS 11 for its glass.
 */

const ARG_PREFIX = '_';

/** The arguments as they go to osascript: each behind ARG_PREFIX. */
function toArgv(values) {
  return (values || []).map((v) => ARG_PREFIX + String(v == null ? '' : v));
}

// Item `n` of argv without its prefix. Every script below carries this handler.
const ARG_HANDLER = `on arg(n, argv)
	set s to item n of argv
	if (count of s) < 2 then return ""
	return text 2 thru -1 of s
end arg`;

/**
 * Send arg 2 to the handle arg 1: over iMessage first, then SMS (which works
 * when the user's iPhone forwards texts). A "not authorized" error (-1743, the
 * per-app Automation consent) is re-raised as is, so the caller can tell a
 * refusal from a failed send.
 */
const MESSAGES_SEND = `on run argv
	set theHandle to my arg(1, argv)
	set theBody to my arg(2, argv)
	set lastError to ""
	tell application "Messages"
		try
			set theAccount to 1st account whose service type = iMessage
			send theBody to participant theHandle of theAccount
			return "sent:iMessage"
		on error errText number errNum
			if errNum is -1743 then error errText number errNum
			set lastError to errText
		end try
		try
			set theAccount to 1st account whose service type = SMS
			send theBody to participant theHandle of theAccount
			return "sent:SMS"
		on error errText number errNum
			if errNum is -1743 then error errText number errNum
			set lastError to errText
		end try
	end tell
	error ("Messages could not send: " & lastError) number 1001
end run

${ARG_HANDLER}`;

/**
 * Every phone number and email of the people whose name or nickname contains
 * arg 1, one per line: name, "phone"|"email", label, value, tab-separated
 * (parsed by assistant/recipients.parseContactRows). At most 20 people, so a
 * one-letter name cannot dump the address book. Contacts is quit again when
 * this was what launched it, so a lookup leaves nothing open behind it.
 */
const CONTACTS_LOOKUP = `on run argv
	set q to my arg(1, argv)
	set out to ""
	set n to 0
	set wasRunning to application "Contacts" is running
	tell application "Contacts"
		set ppl to every person whose name contains q or nickname contains q
		repeat with p in ppl
			set n to n + 1
			if n > 20 then exit repeat
			set nm to name of p
			repeat with ph in phones of p
				set out to out & nm & tab & "phone" & tab & (label of ph as text) & tab & (value of ph as text) & linefeed
			end repeat
			repeat with em in emails of p
				set out to out & nm & tab & "email" & tab & (label of em as text) & tab & (value of em as text) & linefeed
			end repeat
		end repeat
	end tell
	if not wasRunning then
		try
			tell application "Contacts" to quit
		end try
	end if
	return out
end run

${ARG_HANDLER}`;

/** Bring Messages to the front, so the user watches the message arrive. */
const MESSAGES_ACTIVATE = `tell application "Messages" to activate`;

/**
 * The front Messages window's frame as "x,y,w,h" in screen points, through
 * System Events (Accessibility), for the hand to point at. Empty when there is
 * no window; any error means the hand points somewhere else, never a failure.
 */
const MESSAGES_WINDOW = `tell application "System Events"
	if not (exists process "Messages") then return ""
	tell process "Messages"
		if (count of windows) is 0 then return ""
		set {x, y} to position of front window
		set {w, h} to size of front window
	end tell
end tell
return (x as text) & "," & (y as text) & "," & (w as text) & "," & (h as text)`;

/**
 * The front window of the app named arg 1, as "x,y,w,h" in screen points, for
 * the hand to point at. Empty when the app or its window is not there.
 */
const APP_WINDOW = `on run argv
	set appName to my arg(1, argv)
	tell application "System Events"
		if not (exists process appName) then return ""
		tell process appName
			if (count of windows) is 0 then return ""
			set {x, y} to position of front window
			set {w, h} to size of front window
		end tell
	end tell
	return (x as text) & "," & (y as text) & "," & (w as text) & "," & (h as text)
end run

${ARG_HANDLER}`;

/** A new TextEdit document holding arg 1, in front. */
const TEXTEDIT_NEW = `on run argv
	set theText to my arg(1, argv)
	set before to 0
	if application "TextEdit" is running then
		tell application "TextEdit" to set before to count of documents
	end if
	tell application "TextEdit"
		activate
		if before is 0 then delay 0.5
		set blank to missing value
		try
			-- Launching or reopening TextEdit opens a blank document of its
			-- own: the text goes there, not into a second window beside it.
			if (count of documents) is (before + 1) then
				set d to document 1
				if (path of d is missing value) and (text of d is "") then set blank to d
			end if
		end try
		if blank is missing value then
			make new document with properties {text:theText}
		else
			set text of blank to theText
		end if
	end tell
	return "ok"
end run

${ARG_HANDLER}`;

/** A new note in Notes whose body is arg 1 (HTML), shown in front. */
const NOTES_NEW = `on run argv
	set theBody to my arg(1, argv)
	tell application "Notes"
		activate
		set theNote to make new note with properties {body:theBody}
		try
			show theNote
		end try
	end tell
	return "ok"
end run

${ARG_HANDLER}`;

/**
 * The Assistant's mouse and keys, as CGEvents posted at the HID level — the
 * same way lib/macCapture.js parks the pointer for Safari's Developer menu.
 * JavaScript for Automation, run as osascript -l JavaScript, one operation per
 * call; every argument behind ARG_PREFIX like the AppleScript above:
 *
 *   click  x y left|right count     move   x y
 *   key    code flags               scroll x y lines(down)
 *
 * Coordinates are screen points, top-left origin, as Electron uses. Key codes
 * and flags come from keys.js, so nothing here interprets a key name.
 *
 * A scroll is in pixels, not lines. 2026-10-12: Buddy scrolled a Google Doc
 * seven times and it barely moved: a "line" is a few pixels in a browser. A
 * line is now SCROLL_LINE_PX, sent in steps of at most 120 pixels, the size
 * of one turn of a wheel. It was 60 for a run, and the model's own habit of
 * 20 to 30 lines a scroll shot past what it was looking for; at 30, a dy of
 * 10 is about a third of a screen (server/agentStep.js tells the model so).
 */
const INPUT_JXA = `ObjC.import('Cocoa');
ObjC.import('ApplicationServices');
ObjC.bindFunction('CGEventPost', ['void', ['int', 'id']]);
ObjC.bindFunction('CGEventCreateKeyboardEvent', ['id', ['id', 'int', 'int']]);
ObjC.bindFunction('CGEventSetFlags', ['void', ['id', 'long']]);
ObjC.bindFunction('CGEventSetIntegerValueField', ['void', ['id', 'int', 'long']]);
ObjC.bindFunction('CGEventCreateScrollWheelEvent2', ['id', ['id', 'int', 'int', 'int', 'int', 'int']]);
var SCROLL_LINE_PX = 30;
function arg(argv, i) { var s = String(argv[i] || ''); return s.length < 2 ? '' : s.slice(1); }
function num(argv, i) { var n = Number(arg(argv, i)); if (!isFinite(n)) throw new Error('bad number'); return n; }
function mouse(type, x, y, button, clicks) {
  var e = $.CGEventCreateMouseEvent($(), type, $.CGPointMake(x, y), button);
  if (clicks > 1) $.CGEventSetIntegerValueField(e, 1, clicks);
  $.CGEventPost(0, e);
}
function run(argv) {
  var op = arg(argv, 0);
  if (op === 'move') { mouse(5, num(argv, 1), num(argv, 2), 0, 1); return 'ok'; }
  if (op === 'click') {
    var x = num(argv, 1), y = num(argv, 2), right = arg(argv, 3) === 'right';
    var count = Math.max(1, Math.min(3, Math.round(num(argv, 4))));
    var down = right ? 3 : 1, up = right ? 4 : 2, button = right ? 1 : 0;
    mouse(5, x, y, 0, 1);
    delay(0.05);
    for (var c = 1; c <= count; c++) {
      mouse(down, x, y, button, c);
      mouse(up, x, y, button, c);
      if (c < count) delay(0.06);
    }
    return 'ok';
  }
  if (op === 'key') {
    var code = num(argv, 1), flags = num(argv, 2);
    var d = $.CGEventCreateKeyboardEvent($(), code, 1);
    $.CGEventSetFlags(d, flags);
    $.CGEventPost(0, d);
    var u = $.CGEventCreateKeyboardEvent($(), code, 0);
    $.CGEventSetFlags(u, flags);
    $.CGEventPost(0, u);
    return 'ok';
  }
  if (op === 'scroll') {
    mouse(5, num(argv, 1), num(argv, 2), 0, 1);
    delay(0.03);
    var px = -Math.round(num(argv, 3) * SCROLL_LINE_PX), step;
    while (px !== 0) {
      step = Math.max(-120, Math.min(120, px));
      $.CGEventPost(0, $.CGEventCreateScrollWheelEvent2($(), 0, 1, step, 0, 0));
      px -= step;
      delay(0.015);
    }
    return 'ok';
  }
  throw new Error('unknown operation');
}`;

/** Parse MESSAGES_WINDOW's "x,y,w,h". Null for anything but four numbers. */
function parseBounds(text) {
  const parts = String(text || '').trim().split(',').map((s) => Number(s.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [x, y, w, h] = parts;
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

/** True when an osascript error is macOS refusing the per-app Automation consent. */
function isNotAuthorized(err) {
  const s = String((err && (err.stderr || err.message)) || err || '');
  return /-1743\b/.test(s) || /not (?:allowed|authori[sz]ed) to send Apple ?events/i.test(s);
}

module.exports = {
  ARG_PREFIX,
  toArgv,
  MESSAGES_SEND,
  CONTACTS_LOOKUP,
  MESSAGES_ACTIVATE,
  MESSAGES_WINDOW,
  APP_WINDOW,
  TEXTEDIT_NEW,
  NOTES_NEW,
  INPUT_JXA,
  parseBounds,
  isNotAuthorized,
};

'use strict';


const ARG_PREFIX = '_';

function toArgv(values) {
  return (values || []).map((v) => ARG_PREFIX + String(v == null ? '' : v));
}

const ARG_HANDLER = `on arg(n, argv)
	set s to item n of argv
	if (count of s) < 2 then return ""
	return text 2 thru -1 of s
end arg`;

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

const MESSAGES_ACTIVATE = `tell application "Messages" to activate`;

const MESSAGES_WINDOW = `tell application "System Events"
	if not (exists process "Messages") then return ""
	tell process "Messages"
		if (count of windows) is 0 then return ""
		set {x, y} to position of front window
		set {w, h} to size of front window
	end tell
end tell
return (x as text) & "," & (y as text) & "," & (w as text) & "," & (h as text)`;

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

function parseBounds(text) {
  const parts = String(text || '').trim().split(',').map((s) => Number(s.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [x, y, w, h] = parts;
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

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

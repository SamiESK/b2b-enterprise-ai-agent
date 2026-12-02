'use strict';


const JS_AE_OFF_RE = /Apple Events|JavaScript through AppleScript is turned off/i;
const AUTOMATION_DENIED_RE = /-1743|not authori[sz]ed|not allowed to send/i;

module.exports = { JS_AE_OFF_RE, AUTOMATION_DENIED_RE };

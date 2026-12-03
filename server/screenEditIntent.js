'use strict';


const ON_SCREEN = new RegExp([
  String.raw`\b(?:this|that|the\s+current|the\s+open|my\s+open)\s+(?:google\s+)?(?:doc(?:ument)?|page|sheet|spreadsheet|file|email|draft|note|text|list|checklist|form|tab|window|slide|deck)\b`,
  String.raw`\b(?:doc(?:ument)?|page|sheet|file|tab|window)\s+(?:i(?:'m|\s+am)\s+(?:on|in|looking\s+at)|i\s+have\s+open|(?:that'?s|that\s+is)\s+open|on\s+(?:my|the)\s+screen)\b`,
  String.raw`\b(?:in|on)\s+(?:here|this)\b`,
  String.raw`\b(?:over\s+)?here\b`,
  String.raw`\bon\s+(?:my|the)\s+screen\b`,
].join('|'), 'i');

const EDIT_VERB = /\b(?:mark|check(?:\s+off)?|tick|cross\s+(?:off|out)|strike|change|edit|updat|fix|modif|rewrit|reword|correct|replac|delet|remov|add|insert|type|fill(?:\s+in)?|format|bold|highlight|renam|reorder|sort|clean\s+up|tidy|move)\w*/i;

const DECK_NOUN = String.raw`(?:power\s*point|slide\s*deck|deck|presentation)`;
const NAMES_DECK = String.raw`\.?pptx|power\s*point\s+(?:file|deck|presentation)|(?:a|an)\s+(?:new\s+)?(?:short\s+|quick\s+|\d+[-\s]?slides?\s+)?${DECK_NOUN}|(?:into|as)\s+(?:a\s+)?(?:slides|${DECK_NOUN})|(?:make|create|build|generate|prepare|draft|produce|put\s+together)\s+(?:me\s+)?(?:some\s+|\d+\s+)?slides`;
const NAMES_FILE = new RegExp(String.raw`\b(?:pdf|docx|word\s+(?:doc|document|file)|excel|xlsx|csv|spreadsheet\s+file|markdown\s+(?:file|doc(?:ument)?)|md\s+file|(?<=\.)md|\.docx|\.pdf|\.xlsx|download(?:able)?|export|save\s+(?:it\s+|this\s+|that\s+)?as|(?:a|an)\s+(?:new\s+)?(?:file|copy|version)|new\s+(?:file|document|doc)|${NAMES_DECK})\b`, 'i');
const ASKS_DECK = new RegExp(String.raw`\b(?:creat|generat|make|build|draft|produc|prepar|put\s+together|turn\b[^.?!\n]{0,40}\binto|convert\b[^.?!\n]{0,40}\binto|export)\w*\b[^.?!\n]{0,60}?\b(?:pptx|slides|${DECK_NOUN})\b`, 'i');

function editsWhatsOnScreen(command) {
  const c = String(command || '');
  if (!c.trim() || NAMES_FILE.test(c)) return false;
  return ON_SCREEN.test(c) && EDIT_VERB.test(c);
}

function namesFile(command) {
  return NAMES_FILE.test(String(command || ''));
}

function asksForDeck(command) {
  const c = String(command || '');
  return ASKS_DECK.test(c) && (NAMES_FILE.test(c) || !ON_SCREEN.test(c));
}

module.exports = { editsWhatsOnScreen, namesFile, asksForDeck, NAMES_DECK };

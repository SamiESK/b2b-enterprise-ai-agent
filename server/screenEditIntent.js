'use strict';


const ON_SCREEN = new RegExp([
  String.raw`\b(?:this|that|the\s+current|the\s+open|my\s+open)\s+(?:google\s+)?(?:doc(?:ument)?|page|sheet|spreadsheet|file|email|draft|note|text|list|checklist|form|tab|window|slide|deck)\b`,
  String.raw`\b(?:doc(?:ument)?|page|sheet|file|tab|window)\s+(?:i(?:'m|\s+am)\s+(?:on|in|looking\s+at)|i\s+have\s+open|(?:that'?s|that\s+is)\s+open|on\s+(?:my|the)\s+screen)\b`,
  String.raw`\b(?:in|on)\s+(?:here|this)\b`,
  String.raw`\b(?:over\s+)?here\b`,
  String.raw`\bon\s+(?:my|the)\s+screen\b`,
].join('|'), 'i');

const EDIT_VERB = /\b(?:mark|check(?:\s+off)?|tick|cross\s+(?:off|out)|strike|change|edit|updat|fix|modif|rewrit|reword|correct|replac|delet|remov|add|insert|type|fill(?:\s+in)?|format|bold|highlight|renam|reorder|sort|clean\s+up|tidy|move)\w*/i;

const NAMES_FILE = /\b(?:pdf|docx|word\s+(?:doc|document|file)|excel|xlsx|csv|spreadsheet\s+file|markdown\s+(?:file|doc(?:ument)?)|md\s+file|(?<=\.)md|\.docx|\.pdf|\.xlsx|download(?:able)?|export|save\s+(?:it\s+|this\s+|that\s+)?as|(?:a|an)\s+(?:new\s+)?(?:file|copy|version)|new\s+(?:file|document|doc))\b/i;

function editsWhatsOnScreen(command) {
  const c = String(command || '');
  if (!c.trim() || NAMES_FILE.test(c)) return false;
  return ON_SCREEN.test(c) && EDIT_VERB.test(c);
}

function namesFile(command) {
  return NAMES_FILE.test(String(command || ''));
}

module.exports = { editsWhatsOnScreen, namesFile };

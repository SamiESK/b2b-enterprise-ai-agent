'use strict';


function unreadNote(items) {
  const lines = (items || []).map((it) => {
    const name = `"${it.label}"`;
    if (it.note) return `• ${name}: ${it.note}`;
    if (it.tab) return `• Browser tab ${name}: its page could not be read.`;
    if (it.window === 'none') {
      return `• ${name}: running, but none of its windows is on the current desktop (closed, minimised, hidden, or on another desktop), so none of its content could be read. It can be read once a window of it is on this desktop.`;
    }
    if (it.window === 'open') return `• ${name}: its window is on this desktop, but neither its text nor a picture of it could be taken.`;
    return `• ${name}: its content could not be read.`;
  });
  return `[Selected by the user, but NOT read: nothing here is their content.]\n${lines.join('\n')}`;
}

module.exports = { unreadNote };

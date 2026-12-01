'use strict';

/**
 * conversationSync.js — Re-export barrel.
 *
 * The actual logic lives in focused modules under server/db/:
 *
 *   db/users.js         — upsertUser, getUserId
 *   db/conversations.js — saveConversation, deleteConversation, clearConversations,
 *                         fetchConversations, syncLocalToCloud
 *   db/messages.js      — getConversationMessages, appendExchange, appendToLastAnswer
 *   db/settings.js      — saveUserSettings, loadUserSettings,
 *                         getActiveConversationId, setActiveConversationId
 *
 * This file exists so all existing require('../conversationSync') calls
 * continue to work without modification.
 */

module.exports = {
  ...require('./db/users'),
  ...require('./db/conversations'),
  ...require('./db/messages'),
  ...require('./db/settings'),
};

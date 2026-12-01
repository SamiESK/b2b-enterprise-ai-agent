const { pgTable, uuid, text, timestamp, boolean } = require('drizzle-orm/pg-core');

const users = pgTable('users', {
  id:           uuid('id').defaultRandom().primaryKey(),
  fullName:     text('full_name').notNull(),
  email:        text('email').notNull().unique(),
  passwordHash: text('password_hash'),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
  updatedAt:    timestamp('updated_at').defaultNow().notNull(),
});

module.exports = { users };

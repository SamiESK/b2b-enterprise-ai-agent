'use strict';

const express      = require('express');
const authenticate = require('../middleware/authenticate');
const { pool }     = require('../db');
const logger       = require('../logger');

const router = express.Router();

router.use(authenticate);

// ── Helper: resolve DB user UUID from JWT sub ─────────────────────────────────

async function resolveUserId(sub) {
  const res = await pool.query('SELECT id FROM users WHERE supabase_id = $1 LIMIT 1', [sub]);
  if (!res.rows.length) throw Object.assign(new Error('User not found'), { status: 404 });
  return res.rows[0].id;
}

// ── POST /api/tickets — submit a new ticket ───────────────────────────────────

router.post('/', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req.user.sub);
    const V = require('../middleware/validate');
    const issue_type  = V.str(req.body?.issue_type, 'issue_type', { min: 1, max: 100 });
    const description = V.str(req.body?.description, 'description', { min: 1, max: 5000 });

    const result = await pool.query(
      `INSERT INTO support_tickets (user_id, issue_type, description)
       VALUES ($1, $2, $3)
       RETURNING id, issue_type, description, status, admin_note, created_at, updated_at`,
      [userId, issue_type, description]
    );

    const ticket = result.rows[0];
    logger.info('tickets', `New ticket created: ${ticket.id} (${issue_type}) by user ${userId}`);
    res.status(201).json({ ticket });

    // AFTER the 201, and never able to fail it. Until now a ticket was a row
    // and a log line — nobody was told, on either end. Two mails go out: the
    // ticket to the support inbox (Reply-To the user, so answering from the
    // inbox reaches them), and an acknowledgement to the user with the ticket
    // number (Reply-To support@, so their follow-ups land on the thread). A
    // bounced mail is logged; the ticket still exists and still shows in the
    // app.
    if (req.user.email) {
      const { sendMail, ticketEmails } = require('../mailer');
      const { toSupport, toUser } = ticketEmails({ ticket, userEmail: req.user.email, userName: req.user.name });
      Promise.all([sendMail(toSupport), sendMail(toUser)]).then(([s, u]) => {
        logger.info('tickets', `ticket ${ticket.id} mail — support: ${s.ok ? 'sent' : 'FAILED'}, user: ${u.ok ? 'sent' : 'FAILED'}`);
      }).catch((e) => logger.warn('tickets', `ticket ${ticket.id} mail threw: ${e.message}`));
    } else {
      logger.warn('tickets', `ticket ${ticket.id}: no email on the session — nobody notified`);
    }
  } catch (err) {
    next(err);
  }
});

// ── GET /api/tickets — list tickets for the authenticated user ─────────────────

router.get('/', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req.user.sub);

    const result = await pool.query(
      `SELECT id, issue_type, description, status, admin_note, created_at, updated_at
       FROM support_tickets
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId]
    );

    res.json({ tickets: result.rows });
  } catch (err) {
    next(err);
  }
});

// ── GET /api/tickets/:id — single ticket ──────────────────────────────────────

router.get('/:id', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req.user.sub);

    const result = await pool.query(
      `SELECT id, issue_type, description, status, admin_note, created_at, updated_at
       FROM support_tickets
       WHERE id = $1 AND user_id = $2
       LIMIT 1`,
      [req.params.id, userId]
    );

    if (!result.rows.length) return res.status(404).json({ error: 'Ticket not found' });
    res.json({ ticket: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

// ── PATCH /api/tickets/:id — update own ticket (status / note) ────────────────

router.patch('/:id', async (req, res, next) => {
  try {
    const V = require('../middleware/validate');
    const ticketId = V.id(req.params.id, 'id');
    const userId = await resolveUserId(req.user.sub);
    const { status } = req.body || {};
    // Users can only close their own tickets — admin statuses are restricted
    const userAllowed = ['closed'];

    if (status && !userAllowed.includes(status)) {
      return res.status(403).json({ error: 'You can only close your own tickets.' });
    }

    const result = await pool.query(
      `UPDATE support_tickets
       SET status     = COALESCE($1, status),
           updated_at = NOW()
       WHERE id = $2 AND user_id = $3
       RETURNING id, issue_type, description, status, admin_note, created_at, updated_at`,
      [status || null, ticketId, userId]
    );

    if (!result.rows.length) return res.status(404).json({ error: 'Ticket not found' });
    logger.info('tickets', `Ticket ${req.params.id} updated: status=${result.rows[0].status}`);
    res.json({ ticket: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

module.exports = router;

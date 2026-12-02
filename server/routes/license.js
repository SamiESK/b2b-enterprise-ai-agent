'use strict';


const express = require('express');
const router = express.Router();
const logger = require('../logger');
const authority = require('../licenseAuthority');

router.post('/checkin', async (req, res) => {
  const b = req.body || {};
  try {
    const { token, payload } = await authority.checkIn({
      licenseKey: b.licenseKey, members: b.members, version: b.version, address: b.address,
    });
    logger.info('license', `check-in: ${payload.name} (${payload.lic}) ${payload.status}, ${b.members ?? '?'} of ${payload.seats} seats, version ${b.version || '?'}`);
    res.json({ token });
  } catch (e) {
    if (e.status === 401) logger.warn('license', `check-in refused: unknown key from ${req.ip}`);
    else if (e.status !== 503) logger.error('license', `check-in failed: ${e.message}`);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not issue a license.', code: e.code || 'error' });
  }
});

module.exports = router;

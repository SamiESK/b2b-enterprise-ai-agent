'use strict';

const express = require('express');
const skillProposals = require('../skillProposals');
const companyFeatures = require('../companyFeatures');
const companyAudit = require('../companyAudit');
const logger = require('../logger');

function sendError(res, e, where) {
  if (e && e.status && e.code) return res.status(e.status).json({ error: e.message, code: e.code });
  logger.warn('skill-proposals', `${where}: ${e && e.message}`);
  return res.status(500).json({ error: 'Something went wrong. Try again.', code: 'server_error' });
}

function routes({ companyOf, byOf, auditAs, guard = [], limit = null }) {
  const r = express.Router({ mergeParams: true });
  const run = (where, fn) => async (req, res) => {
    try {
      const companyId = await companyOf(req, res);
      if (!companyId) return;
      await fn(req, res, companyId, await byOf(req));
    } catch (e) { sendError(res, e, where); }
  };
  const record = (req, companyId, action, summary, meta) => auditAs(req, companyId, action, summary, meta).catch(() => {});

  r.get('/', ...guard, run('skill-proposals/list', async (req, res, co) => {
    res.json(await skillProposals.list(co));
  }));

  r.get('/:proposalId', ...guard, run('skill-proposals/get', async (req, res, co) => {
    res.json({ proposal: await skillProposals.get(co, req.params.proposalId) });
  }));

  r.post('/:proposalId/approve', ...guard, run('skill-proposals/approve', async (req, res, co, by) => {
    if (limit && await limit(req, res, co)) return;
    const out = await skillProposals.approve(co, req.params.proposalId, by, req.body);
    const sk = out.skill;
    if (out.created) await record(req, co, 'skill.create', `Created the skill ${sk.name}`, { skillId: sk.id });
    else {
      if (out.renamed) await record(req, co, 'skill.update', `Changed the skill ${sk.name}`, { skillId: sk.id });
      await record(req, co, 'skill.draft', `Saved draft version ${out.version} of the skill ${sk.name}`, { skillId: sk.id, version: out.version });
    }
    await record(req, co, 'skill.publish', `Published version ${sk.publishedVersion} of the skill ${sk.name}`, { skillId: sk.id, version: sk.publishedVersion });
    await record(req, co, 'skill.proposal.approve', `Approved a skill proposal as version ${sk.publishedVersion} of the skill ${sk.name}`,
      { proposalId: out.proposal.id, skillId: sk.id, version: sk.publishedVersion });
    res.json(out);
  }));

  r.post('/:proposalId/reject', ...guard, run('skill-proposals/reject', async (req, res, co, by) => {
    const proposal = await skillProposals.reject(co, req.params.proposalId, by);
    await record(req, co, 'skill.proposal.reject', 'Rejected a skill proposal', { proposalId: proposal.id });
    res.json({ proposal });
  }));

  r.delete('/:proposalId', ...guard, run('skill-proposals/remove', async (req, res, co) => {
    const out = await skillProposals.remove(co, req.params.proposalId);
    await record(req, co, 'skill.proposal.remove', 'Removed a skill proposal', { proposalId: out.removed });
    res.json(out);
  }));

  return r;
}

function companyRoutes({ upsertUser, limited }) {
  const requireAdmin = (req, res, next) => {
    if (!req.company) return res.status(403).json({ error: "You're not part of an organization.", code: 'not_a_member' });
    if (req.company.role !== 'admin') return res.status(403).json({ error: 'Only an admin can do that.', code: 'not_admin' });
    next();
  };
  return routes({
    companyOf: (req) => req.company.id,
    byOf: (req) => upsertUser(req.user.sub, req.user.email, req.user.name),
    auditAs: (req, companyId, action, summary, meta) => companyAudit.record({ companyId, sub: req.user && req.user.sub, action, summary, meta }),
    guard: [requireAdmin, companyFeatures.requireFeature('skillProposals')],
    limit: (req, res, co) => limited(res, 'ent-skill-write', co, 60, 60 * 60),
  });
}

function providerRoutes({ companies }) {
  return routes({
    companyOf: async (req, res) => {
      const company = await companies.getCompany(req.params.id);
      if (!company) { res.status(404).json({ error: 'No such company.', code: 'not_found' }); return null; }
      return company.id;
    },
    byOf: async () => null,
    auditAs: (req, companyId, action, summary, meta) => companyAudit.record({ companyId, sub: null, action, summary: `${summary} (by your provider)`, meta: { ...meta, by: 'provider' } }),
  });
}

module.exports = { routes, companyRoutes, providerRoutes };

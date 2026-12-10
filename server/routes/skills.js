'use strict';

const express = require('express');
const companySkills = require('../companySkills');
const companyFeatures = require('../companyFeatures');
const companyAudit = require('../companyAudit');
const logger = require('../logger');

function sendError(res, e, where) {
  if (e && e.status && e.code) return res.status(e.status).json({ error: e.message, code: e.code, ...(e.reason ? { reason: e.reason } : {}) });
  logger.warn('skills', `${where}: ${e && e.message}`);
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

  r.get('/', ...guard, run('skills/list', async (req, res, co) => {
    res.json({ skills: await companySkills.list(co) });
  }));

  r.get('/:skillId', ...guard, run('skills/get', async (req, res, co) => {
    res.json({ skill: await companySkills.get(co, req.params.skillId) });
  }));

  r.post('/', ...guard, run('skills/create', async (req, res, co, by) => {
    if (limit && await limit(req, res, co)) return;
    const skill = await companySkills.create(co, by, req.body);
    await record(req, co, 'skill.create', `Created the skill ${skill.name}`, { skillId: skill.id });
    res.json({ skill });
  }));

  r.patch('/:skillId', ...guard, run('skills/update', async (req, res, co, by) => {
    const skill = await companySkills.update(co, req.params.skillId, by, req.body);
    await record(req, co, 'skill.update', `Changed the skill ${skill.name}`, { skillId: skill.id });
    res.json({ skill });
  }));

  r.put('/:skillId/draft', ...guard, run('skills/draft', async (req, res, co, by) => {
    if (limit && await limit(req, res, co, 'version')) return;
    const skill = await companySkills.saveDraft(co, req.params.skillId, by, req.body);
    const v = skill.versions[0];
    await record(req, co, 'skill.draft', `Saved draft version ${v ? v.version : ''} of the skill ${skill.name}`, { skillId: skill.id, version: v && v.version });
    res.json({ skill });
  }));

  r.put('/:skillId/draft/files', ...guard, run('skills/file', async (req, res, co, by) => {
    if (limit && await limit(req, res, co)) return;
    const b = req.body || {};
    const out = await companySkills.putFile(co, req.params.skillId, by, { filename: b.filename, base64: b.base64 });
    await record(req, co, 'skill.file', `Added the template ${out.file.filename} to draft version ${out.version}`, { skillId: req.params.skillId, version: out.version, sha256: out.file.sha256 });
    res.json(out);
  }));

  r.delete('/:skillId/draft/files/:filename', ...guard, run('skills/file-remove', async (req, res, co, by) => {
    if (limit && await limit(req, res, co, 'version')) return;
    const skill = await companySkills.removeFile(co, req.params.skillId, by, req.params.filename);
    await record(req, co, 'skill.file', `Removed the template ${req.params.filename} from the draft of ${skill.name}`, { skillId: skill.id });
    res.json({ skill });
  }));

  r.post('/:skillId/publish', ...guard, run('skills/publish', async (req, res, co, by) => {
    if (limit && await limit(req, res, co, 'version')) return;
    const asked = req.body && req.body.version != null ? req.body.version : null;
    const skill = await companySkills.publish(co, req.params.skillId, by, asked);
    await record(req, co, 'skill.publish', `Published version ${skill.publishedVersion} of the skill ${skill.name}`, { skillId: skill.id, version: skill.publishedVersion });
    res.json({ skill });
  }));

  r.post('/:skillId/archive', ...guard, run('skills/archive', async (req, res, co, by) => {
    const skill = await companySkills.archive(co, req.params.skillId, by);
    await record(req, co, 'skill.archive', `Archived the skill ${skill.name}`, { skillId: skill.id });
    res.json({ skill });
  }));

  return r;
}

function companyRoutes({ upsertUser, limited }) {
  const admin = express.Router();
  const requireAdmin = (req, res, next) => {
    if (!req.company) return res.status(403).json({ error: "You're not part of an organization.", code: 'not_a_member' });
    if (req.company.role !== 'admin') return res.status(403).json({ error: 'Only an admin can do that.', code: 'not_admin' });
    next();
  };
  const requireMember = (req, res, next) => {
    if (!req.company) return res.status(403).json({ error: "You're not part of an organization.", code: 'not_a_member' });
    next();
  };
  const me = (req) => upsertUser(req.user.sub, req.user.email, req.user.name);
  admin.get('/', requireMember,
    companyFeatures.requireFeature('skills', { whenOff: (_req, res) => res.json({ skills: [], off: true }) }),
    async (req, res) => {
      try {
        const list = await companySkills.offered(req.company.id, await me(req));
        res.json({ skills: list.map((s) => ({ id: s.id, slug: s.slug, name: s.name, description: s.description })) });
      } catch (e) { sendError(res, e, 'skills/offered'); }
    });
  admin.use('/manage', routes({
    companyOf: (req) => req.company.id,
    byOf: me,
    auditAs: (req, companyId, action, summary, meta) => companyAudit.record({ companyId, sub: req.user && req.user.sub, action, summary, meta }),
    guard: [requireAdmin, companyFeatures.requireFeature('skills')],
    limit: (req, res, co, what = 'write') => (what === 'version'
      ? limited(res, 'ent-skill-version', co, 120, 60 * 60)
      : limited(res, 'ent-skill-write', co, 60, 60 * 60)),
  }));
  return admin;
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

module.exports = { routes, companyRoutes, providerRoutes, sendError };

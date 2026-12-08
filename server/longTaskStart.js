'use strict';

const logger = require('./logger');

const _name = (s) => String(s || 'the data source').replace(/[\r\n"[\]]+/g, ' ').trim().slice(0, 60) || 'the data source';

const WHY = {
  budget_reached: 'their organization has reached its monthly AI budget; an admin can raise it',
  budget_unchecked: 'their organization\'s monthly AI budget could not be checked just now; they can try again later',
  company_busy: 'their organization has as many long tasks waiting as allowed; they can ask again when some have finished',
  too_many: 'they already have as many long tasks waiting as allowed; they can ask again when one has finished',
  unpriced: 'the price of the AI model their organization uses is not known to this server, so no job may run on it',
  busy: 'the server was too busy to save the job just now; they can try again in a moment',
  failed: 'the server could not save the job',
};

async function startFromLookup(found, { userId, companyId, conversationId, request, model, onStarted, deps = {} } = {}) {
  const pending = found && Array.isArray(found.pending) ? found.pending : [];
  if (!pending.length) return '';
  const LT = deps.longTasks || require('./longTasks');
  const priced = (deps.priced || require('./jobBudget').priced)(model);
  const block = await (deps.budget || require('./longTasks').budgetBlock)(companyId);
  const L = LT.limits();
  const lines = Array.isArray(found.lines) ? found.lines : [];
  const said = [];
  let started = 0;
  for (const p of pending) {
    const source = _name(p.source);
    let r = { ok: false, code: block ? block.code : 'unpriced' };
    if (priced && !block) {
      try {
        r = await LT.create({
          userId, companyId, conversationId, kind: 'data_job', request,
          input: { serverId: p.serverId, source: p.source, tool: p.tool, fn: p.fn, job: p.job, model },
          checkpoint: lines.length ? { lines } : {},
          costCapUsd: L.dataJobCapUsd, wallMs: L.dataJobMs, priceVersion: priced.version,
        });
      } catch (e) {
        logger.warn('long-tasks', `Saving a job for ${source} failed: ${e.message}`);
        r = { ok: false, code: 'failed' };
      }
    }
    if (r.ok) {
      started += 1;
      try { if (onStarted) onStarted(LT.publicTask(r.task)); } catch { }
      said.push(`- ${source}: the job has started and runs in the background on the server (at most ${Math.round(L.dataJobMs / 60000)} minutes).`);
      logger.info('long-tasks', `Long task ${r.task.id} queued for ${source}`);
    } else {
      said.push(`- ${source}: the job could NOT be started here, because ${WHY[r.code] || WHY.failed}.`);
      if (p.serverId && p.job) {
        const cancel = deps.cancel || require('./dataSourceJobs').create({
          callTool: require('./companyMcp').callTool, taskCall: require('./companyMcp').taskCall, resultText: require('./companyMcp').resultText,
        }).cancel;
        Promise.resolve().then(() => cancel(p.serverId, userId, p.job)).catch(() => {});
      }
    }
  }
  if (started) { try { (deps.kick || require('./longTaskRunner').kick)(); } catch { } }
  return '\n\nLONG TASKS STARTED: part of this request was handed to the organization\'s data system as a job that takes minutes. '
    + 'Its answer is NOT in your context and you must not guess it.\n'
    + `${said.join('\n')}\n`
    + 'In your reply, answer what you can from the rest of your context, then say in one or two plain sentences what was started, '
    + 'that its answer will be added to this chat when it is ready, and that they get a notice then. '
    + 'For a job that could not be started, say so plainly and why, in one sentence.\n';
}

module.exports = { startFromLookup, WHY };

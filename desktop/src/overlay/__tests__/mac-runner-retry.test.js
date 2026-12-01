import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');

// ── A MAC JOB GITHUB NEVER STARTED IS RUN AGAIN BY ITSELF ───────────────────
//
// 2026-11-04: every Mac job from 15:11 UTC sat "waiting for a runner" and was
// cancelled by GitHub at 15 minutes without running a step (auto-update
// #1081-#1083, the company build #7). mac-runner-retry.yml re-runs such a job.
// It listens for the workflows by NAME, so a renamed workflow would silently
// lose it: held here.

const WF = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '.github', 'workflows');
const load = (f) => yaml.load(readFileSync(path.join(WF, f), 'utf8'));
const retry = load('mac-runner-retry.yml');
const job = retry.jobs.retry;
const script = job.steps[0].run;

describe('mac-runner-retry.yml', () => {
  it('listens to the workflow that builds a Mac app, by its real name', () => {
    expect(retry.on.workflow_run.types).toEqual(['completed']);
    expect(retry.on.workflow_run.workflows).toEqual([load('apps.yml').name]);
  });

  // One re-run per finished attempt, its own re-runs' finishes included, up to
  // the 4th attempt: the version that watched its re-runs itself gave up on a
  // run GitHub took 11 minutes to mark finished (2026-11-04).
  it('acts on a run GitHub failed, never one someone cancelled, up to the 4th attempt', () => {
    expect(job.if).toContain("github.event.workflow_run.conclusion == 'failure'");
    expect(job.if).toContain('github.event.workflow_run.run_attempt < 4');
    expect(job.if).not.toContain('triggering_actor');
    expect(job['timeout-minutes']).toBeLessThanOrEqual(15);
  });

  it('re-runs only Mac jobs cancelled before a step ran, one job at a time', () => {
    expect(script).toContain('select((.labels // []) | any(startswith("macos")))');
    expect(script).toContain(`awk '$2 == "completed" && $3 == "cancelled" && $4 == 0 { print $1 }'`);
    expect(script).toContain('gh api -X POST "repos/$REPO/actions/jobs/$id/rerun"');
    expect(script).not.toMatch(/rerun-failed-jobs|run rerun/);   // a whole-run re-run would rebuild a finished Windows half
  });

  // 2026-11-04 17:43:50: the run read finished, its job list still said
  // "queued", and the first version re-ran nothing.
  it('waits until GitHub\'s job list agrees the attempt finished before deciding', () => {
    expect(script).toMatch(/for i in \$\(seq 1 32\); do/);
    expect(script).toContain("grep -qv ' completed '");
    expect(script.indexOf('seq 1 32')).toBeLessThan(script.indexOf('awk'));
  });

  it('may re-run jobs and nothing more', () => {
    expect(retry.permissions).toEqual({ actions: 'write' });
  });
});

// The same afternoon showed it is one image's machines at a time (macos-26 on
// 2026-10-21, macos-15 on 2026-11-04), so each Mac job takes turns between the
// two by attempt: a run on macos-26, its re-runs on macos-15, then back.
describe('every Mac job takes turns between the two Mac images', () => {
  const TURNS = "${{ vars.MAC_RUNNER || ((github.run_attempt == '2' || github.run_attempt == '4') && 'macos-15' || 'macos-26') }}";
  const MAC_JOBS = [
    ['apps.yml', 'mac'],
  ];

  it.each(MAC_JOBS)('%s → %s', (file, name) => {
    expect(load(file).jobs[name]['runs-on']).toBe(TURNS);
  });

  it('both images are ones the retry recognises as Mac jobs', () => {
    for (const label of ['macos-15', 'macos-26']) expect(label.startsWith('macos')).toBe(true);
    expect(script).toContain('any(startswith("macos"))');
  });
});

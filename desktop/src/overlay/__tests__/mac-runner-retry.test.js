import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');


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
    expect(script).not.toMatch(/rerun-failed-jobs|run rerun/);
  });

  it('waits until GitHub\'s job list agrees the attempt finished before deciding', () => {
    expect(script).toMatch(/for i in \$\(seq 1 32\); do/);
    expect(script).toContain("grep -qv ' completed '");
    expect(script.indexOf('seq 1 32')).toBeLessThan(script.indexOf('awk'));
  });

  it('may re-run jobs and nothing more', () => {
    expect(retry.permissions).toEqual({ actions: 'write' });
  });
});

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

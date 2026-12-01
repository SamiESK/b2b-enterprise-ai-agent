import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * A deploy failed before building anything: Docker Hub answered the base
 * image pull with "429 Too Many Requests". GitHub's shared runners pull
 * anonymously, and Docker Hub limits anonymous pulls per IP. The same official
 * image comes from AWS's mirror of Docker's official images instead.
 */
describe('the API image', () => {
  const docker = readFileSync(resolve(__dirname, '../../Dockerfile'), 'utf8');
  const froms = docker.split('\n').filter((l) => /^FROM /.test(l));

  it('every stage builds from the mirror, never Docker Hub', () => {
    // deps, the code stage (scrambled + bytecode when PROTECT_CODE=1, ADR 0047), the image.
    expect(froms).toEqual(['FROM ${NODE_IMAGE} AS deps', 'FROM ${NODE_IMAGE} AS code', 'FROM ${NODE_IMAGE}']);
    expect(docker).toContain('ARG NODE_IMAGE=public.ecr.aws/docker/library/node:22-bookworm-slim');
    // Declared before the first FROM, so both stages can use it.
    expect(docker.indexOf('ARG NODE_IMAGE=')).toBeLessThan(docker.indexOf('FROM '));
  });

  it('a refused pull is tried once more from Google\'s mirror of the same image (2026-10-12)', () => {
    // AWS's mirror limits anonymous pulls too: "429 ... Data limit exceeded".
    // The image builds in this repo: .github/workflows/deploy.yml and image.yml.
    for (const wf of ['deploy.yml', 'image.yml']) {
      const deploy = readFileSync(resolve(__dirname, '../../.github/workflows', wf), 'utf8');
      expect(deploy, wf).toMatch(/if ! build; then[\s\S]*?build --build-arg "NODE_IMAGE=mirror\.gcr\.io\/library\/node:22-bookworm-slim"/);
      // Never Docker Hub itself, whose anonymous limit started this.
      expect(deploy, wf).not.toMatch(/NODE_IMAGE=(docker\.io\/)?(library\/)?node:/);
    }
  });

  it('node is still PID 1 (the graceful drain depends on it)', () => {
    expect(docker).toContain('CMD ["node", "server/index.js"]');
  });
});

describe('a self-hosted image ships its code as bytecode (ADR 0047)', () => {
  it('PROTECT_CODE=1 runs protect-image.js in the same Node image; 0 (production) copies server/ as it is', () => {
    const docker = readFileSync(resolve(__dirname, '../../Dockerfile'), 'utf8');
    expect(docker).toMatch(/ARG PROTECT_CODE=0/);
    expect(docker).toMatch(/if \[ "\$PROTECT_CODE" = "1" \][\s\S]*node server\/scripts\/protect-image\.js \/app\/server/);
    expect(docker).toMatch(/COPY --from=code \/app\/server \.\/server/);
  });
});

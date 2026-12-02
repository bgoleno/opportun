// The image's base images are pinned by digest, with the tag they were read from beside them
// (https://github.com/bgoleno/opportun/issues/619, from sec's audit): a tag is a mutable reference,
// so a build from the same commit could start from different bytes on another day. Read from the
// file as text: no image is built here (CI's docker legs build it).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..');
const DOCKERFILE = readFileSync(join(ROOT, 'deploy', 'Dockerfile'), 'utf8');

/** Every FROM line, with the image it names and the stage names defined before it. */
function froms(text: string) {
  const stages = new Set<string>();
  const out: { line: string; image: string }[] = [];
  for (const raw of text.split('\n')) {
    const words = raw.trim().split(/\s+/);
    if (words[0]?.toUpperCase() !== 'FROM') continue;
    const args = words.slice(1).filter((w) => !w.startsWith('--'));
    out.push({ line: raw.trim(), image: args[0]! });
    if (args[1]?.toUpperCase() === 'AS' && args[2] !== undefined) stages.add(args[2].toLowerCase());
  }
  return out.filter((f) => !stages.has(f.image.toLowerCase()));
}

describe('the Dockerfile base images (#619)', () => {
  it('names at least one base image', () => {
    expect(froms(DOCKERFILE).length).toBeGreaterThan(0);
  });

  it.each(froms(DOCKERFILE).map((f) => [f.line, f.image]))(
    '%s is pinned to a sha256 digest, with its tag',
    (_line, image) => {
      // name:tag@sha256:<64 hex>: the tag says what was pinned, the digest is what is pulled.
      expect(image).toMatch(/^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/);
    },
  );

  it('every stage starts from the same pinned image', () => {
    expect(new Set(froms(DOCKERFILE).map((f) => f.image)).size).toBe(1);
  });
});

// The runtime image takes its Debian release's security updates when it is built
// (https://github.com/bgoleno/opportun/issues/1081): a node:22-slim digest can carry packages
// (pam, zlib, libzstd in bookworm) whose fixes bookworm-security already publishes, and a newer
// digest does not always have them yet. The Image scan fails on such a package.

/** The Dockerfile's instructions, comments dropped and continuation lines joined. */
function instructions(text: string): string[] {
  return text
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n')
    .replace(/\\\n/g, ' ')
    .split('\n')
    .map((l) => l.trim().replace(/\s+/g, ' '))
    .filter((l) => l !== '');
}

/** The instructions of one build stage, from its FROM to the next. */
function stage(text: string, name: string): string[] {
  const all = instructions(text);
  const start = all.findIndex(
    (l) => /^FROM /i.test(l) && l.toLowerCase().endsWith(` as ${name.toLowerCase()}`),
  );
  if (start === -1) throw new Error(`no stage ${name}`);
  const end = all.findIndex((l, i) => i > start && /^FROM /i.test(l));
  return all.slice(start, end === -1 ? undefined : end);
}

const UPGRADE = 'apt-get upgrade -y --no-install-recommends';

/**
 * What keeps the runtime stage from taking the security updates as #1081 asks, one line each;
 * none when it does. The upgrade is a command of the stage's one apt RUN (no layer of its own,
 * with an apt-get update and a removal of the lists of its own), after Debian's first
 * `apt-get update` and before the PGDG source is added (so only Debian's own sources upgrade
 * anything), and before the apt lists are removed. It is never a dist-upgrade or full-upgrade:
 * the release does not change here.
 */
function securityUpdateProblems(text: string): string[] {
  const problems: string[] = [];
  const runs = stage(text, 'runtime').filter((l) => /^RUN /i.test(l));
  const aptRuns = runs.filter((l) => /\bapt-get\b/.test(l));
  if (aptRuns.length !== 1) problems.push(`${aptRuns.length} RUN lines call apt-get, not one`);
  for (const run of runs) {
    if (/\b(dist-upgrade|full-upgrade)\b/.test(run)) problems.push('a release upgrade');
  }
  const commands = (aptRuns[0] ?? '')
    .slice(4)
    .split(/&&|\|\||;/)
    .map((c) => c.trim());
  const at = (test: (c: string) => boolean) => commands.findIndex(test);
  const upgrade = at((c) => c === UPGRADE);
  if (upgrade === -1) {
    problems.push(`no "${UPGRADE}"`);
    return problems;
  }
  const update = at((c) => c === 'apt-get update');
  // The command that writes the PGDG source file, found by that file's path: a test of the
  // Dockerfile's text, not of an address (dockerfilePgdg.test.ts holds the address itself).
  const pgdgSource = at((c) => c.includes('/etc/apt/sources.list.d/pgdg.list'));
  const listsRemoved = at((c) => c.startsWith('rm -rf /var/lib/apt/lists'));
  if (update === -1 || update > upgrade) problems.push('the upgrade comes before apt-get update');
  // A landmark that is not found is a problem too: otherwise renaming pgdg.list, or dropping the
  // cleanup, would quietly turn its check off.
  if (pgdgSource === -1) problems.push('no command writes /etc/apt/sources.list.d/pgdg.list');
  else if (pgdgSource < upgrade) problems.push('the upgrade comes after PGDG is added');
  if (listsRemoved === -1) problems.push('the apt lists are not removed');
  else if (listsRemoved < upgrade) problems.push('the upgrade comes after the lists are removed');
  return problems;
}

describe('the runtime image takes its release’s security updates (#1081)', () => {
  it('upgrades in the runtime stage’s apt RUN, after update, before PGDG and the cleanup', () => {
    expect(securityUpdateProblems(DOCKERFILE)).toEqual([]);
  });

  // The check itself, on copies of the file: each way of losing the upgrade is caught.
  it.each([
    ['the upgrade removed', (t: string) => t.replace(` \\\n && ${UPGRADE}`, '')],
    [
      'the upgrade without --no-install-recommends',
      (t: string) => t.replace(UPGRADE, 'apt-get upgrade -y'),
    ],
    ['a dist-upgrade', (t: string) => t.replace(UPGRADE, 'apt-get dist-upgrade -y')],
    // Where a landmark the order is checked against is gone, the check says so rather than
    // passing without it (tl on https://github.com/bgoleno/opportun/pull/1084).
    [
      'the PGDG source file renamed',
      (t: string) =>
        t.replace('/etc/apt/sources.list.d/pgdg.list', '/etc/apt/sources.list.d/pg.list'),
    ],
    [
      'the apt lists no longer removed',
      (t: string) => t.replace(' \\\n && rm -rf /var/lib/apt/lists/*', ''),
    ],
    [
      'the upgrade in a RUN of its own',
      (t: string) =>
        t
          .replace(` \\\n && ${UPGRADE}`, '')
          .replace('USER opportun', `RUN apt-get update && ${UPGRADE}\nUSER opportun`),
    ],
    [
      'the upgrade after the PGDG source',
      (t: string) =>
        t
          .replace(` \\\n && ${UPGRADE}`, '')
          .replace(
            ' \\\n && apt-get install -y --no-install-recommends "postgresql-client',
            ` \\\n && ${UPGRADE} \\\n && apt-get install -y --no-install-recommends "postgresql-client`,
          ),
    ],
  ])('is caught: %s', (_name, change) => {
    const changed = change(DOCKERFILE);
    expect(changed).not.toBe(DOCKERFILE);
    expect(securityUpdateProblems(changed)).not.toEqual([]);
  });
});

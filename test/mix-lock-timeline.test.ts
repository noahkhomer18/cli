import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { Command } from 'commander';
import {
  buildVersionTimelines,
  findPackageAnyEcosystem,
  parseLockfile,
  parseMixLock,
} from '../src/core-open/utils/version-timeline.js';
import { registerBisect } from '../src/commands/bisect.js';
import { registerWhy } from '../src/commands/why.js';

// `vg why`, `vg bisect` and vulnerability attribution replay mix.lock through
// its git history. Mix writes every key as a quoted atom with a colon
// (`"plug": {:hex, :plug, "1.16.1", ...}`), so that is the form these fixtures use.

/** One `:hex` entry as Mix 1.10+ writes it (an 8-tuple). */
function hexEntry(key: string, pkg: string, version: string, deps = '[]'): string {
  return `  "${key}": {:hex, :${pkg}, "${version}", "0123abcd", [:mix], ${deps}, "hexpm", "4567cdef"},`;
}

function mixLock(entries: string[]): string {
  return `%{\n${entries.join('\n')}\n}\n`;
}

describe('parseMixLock', () => {
  it('reads the quoted-atom keys Mix writes', () => {
    const lock = mixLock([
      hexEntry('mime', 'mime', '2.0.6'),
      hexEntry(
        'plug',
        'plug',
        '1.16.1',
        '[{:mime, "~> 1.0 or ~> 2.0", [hex: :mime, repo: "hexpm", optional: false]}, {:telemetry, "~> 0.4.3 or ~> 1.0", [hex: :telemetry, repo: "hexpm", optional: false]}]',
      ),
      hexEntry('telemetry', 'telemetry', '1.2.1'),
    ]);
    expect(Object.fromEntries(parseMixLock(lock))).toEqual({ mime: '2.0.6', plug: '1.16.1', telemetry: '1.2.1' });
  });

  it('still reads the arrow form', () => {
    const lock = '%{"plug" => {:hex, :plug, "1.16.1", "0123abcd", [:mix], [], "hexpm", "4567cdef"}}\n';
    expect(Object.fromEntries(parseMixLock(lock))).toEqual({ plug: '1.16.1' });
  });

  it('reads the shorter tuples older Mix versions wrote', () => {
    // A 3-tuple (phoenix v1.0.0's lock) and a 7-tuple with no outer checksum (phoenix v1.3.0's).
    const lock = mixLock([
      '  "cowboy": {:hex, :cowboy, "1.0.2"},',
      '  "cowlib": {:hex, :cowlib, "1.0.2", "9d769a1d", [:make], [], "hexpm"},',
    ]);
    expect(Object.fromEntries(parseMixLock(lock))).toEqual({ cowboy: '1.0.2', cowlib: '1.0.2' });
  });

  it('reads only :hex entries, never git or another SCM, nor the dependency tuples inside an entry', () => {
    const lock = mixLock([
      '  "elixir_sense": {:git, "https://github.com/elixir-lsp/elixir_sense.git", "a15a1f4b", [ref: "a15a1f4b"]},',
      // A custom Mix SCM writes its own tag first; only :hex names a Hex package.
      '  "internal_lib": {:vendored, :internal_lib, "0.3.0"},',
      hexEntry('plug', 'plug', '1.16.1', '[{:mime, "~> 1.0 or ~> 2.0", [hex: :mime, repo: "hexpm", optional: false]}]'),
    ]);
    expect(Object.fromEntries(parseMixLock(lock))).toEqual({ plug: '1.16.1' });
  });

  it('names a renamed dependency by its Hex package', () => {
    // plausible's lock: the app is `hpack`, the Hex package is `hpack_erl`.
    const lock = mixLock(['  "hpack": {:hex, :hpack_erl, "0.3.0", "2461899c", [:rebar3], [], "hexpm", "d6137d70"},']);
    expect(Object.fromEntries(parseMixLock(lock))).toEqual({ hpack_erl: '0.3.0' });
  });

  it('reads CRLF line endings, spaces inside the tuple, an entry split over lines and an organisation repo', () => {
    const lock = [
      '%{',
      '  "acme_auth": {:hex, :acme_auth, "0.4.0", "aaaa", [:mix], [], "hexpm:acme", "bbbb"},',
      '  "jason": { :hex , :jason , "1.4.4" , "cccc", [:mix], [], "hexpm", "dddd"},',
      '  "plug":',
      '    {:hex,',
      '     :plug,',
      '     "1.16.1", "eeee", [:mix], [], "hexpm", "ffff"},',
      '}',
      '',
    ].join('\r\n');
    expect(Object.fromEntries(parseMixLock(lock))).toEqual({ acme_auth: '0.4.0', jason: '1.4.4', plug: '1.16.1' });
  });

  it('reads nothing from an empty lock or another file', () => {
    expect(parseMixLock('%{}\n').size).toBe(0);
    expect(parseMixLock('').size).toBe(0);
    expect(parseMixLock('{"lockfileVersion": 3, "packages": {}}').size).toBe(0);
  });

  it('is the reader parseLockfile picks for mix.lock', () => {
    const lock = mixLock([hexEntry('plug', 'plug', '1.16.1')]);
    expect(Object.fromEntries(parseLockfile('mix.lock', lock))).toEqual({ plug: '1.16.1' });
    expect(Object.fromEntries(parseLockfile('apps/web/mix.lock', lock))).toEqual({ plug: '1.16.1' });
  });
});

function gitInstalled(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAS_GIT = gitInstalled();
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, args: string[], date?: string): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: { ...process.env, ...IDENTITY, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) },
  });
}

async function commit(dir: string, file: string, content: string, message: string, date: string): Promise<void> {
  await fs.writeFile(path.join(dir, file), content);
  git(dir, ['add', file]);
  git(dir, ['commit', '-m', message], date);
}

function run(register: (p: Command) => void, argv: string[]): Promise<unknown> {
  const program = new Command();
  program.exitOverride();
  register(program);
  return program.parseAsync(argv, { from: 'user' });
}

async function capture(fn: () => Promise<unknown>): Promise<{ stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
  try {
    await fn();
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { stdout, stderr };
}

describe.skipIf(!HAS_GIT)('mix.lock history', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(tmpdir(), 'vg-mix-timeline-'));
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    const jason = hexEntry('jason', 'jason', '1.4.1');
    await commit(dir, 'mix.lock', mixLock([jason, hexEntry('plug', 'plug', '1.15.3')]), 'add plug 1.15.3', '2024-01-01T00:00:00Z');
    await commit(dir, 'mix.lock', mixLock([jason, hexEntry('plug', 'plug', '1.16.1')]), 'bump plug to 1.16.1', '2024-02-01T00:00:00Z');
    await commit(dir, 'mix.lock', mixLock([hexEntry('plug', 'plug', '1.16.1')]), 'drop jason', '2024-03-01T00:00:00Z');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('builds a hex timeline with every bump and removal', async () => {
    const timelines = await buildVersionTimelines(dir);
    const hex = timelines?.ecosystems.find((e) => e.ecosystem === 'hex');
    expect(hex?.lockfile).toBe('mix.lock');
    const plug = hex?.packages.find((p) => p.name === 'plug');
    expect(plug?.changes.map((ch) => [ch.version, ch.commit.subject])).toEqual([
      ['1.15.3', 'add plug 1.15.3'],
      ['1.16.1', 'bump plug to 1.16.1'],
    ]);
    const jason = hex?.packages.find((p) => p.name === 'jason');
    expect(jason?.presence?.map((ev) => [ev.version, ev.commit.subject])).toEqual([
      ['1.4.1', 'add plug 1.15.3'],
      [null, 'drop jason'],
    ]);
    expect(findPackageAnyEcosystem(timelines!, 'plug')?.ecosystem).toBe('hex');
  });

  it('rebuilds a cache written before mix.lock was read, at the same HEAD', async () => {
    // A build from before this fix cached the repo at this HEAD with no hex timeline.
    const cacheDir = path.join(dir, '.vibgrate');
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(
      path.join(cacheDir, 'version-timeline.json'),
      JSON.stringify({ schema: 3, timelines: { head, ecosystems: [] } }),
    );
    const timelines = await buildVersionTimelines(dir, { cacheDir });
    expect(timelines?.ecosystems.map((e) => e.ecosystem)).toEqual(['hex']);
    const rewritten = JSON.parse(await fs.readFile(path.join(cacheDir, 'version-timeline.json'), 'utf8'));
    expect(rewritten.timelines.ecosystems.map((e: { ecosystem: string }) => e.ecosystem)).toEqual(['hex']);
  });

  it('vg bisect names the commit that crossed the version line', async () => {
    const { stdout } = await capture(() => run(registerBisect, ['bisect', 'plug', '1.16.0', '--json', '-C', dir]));
    const result = JSON.parse(stdout);
    expect(result).toMatchObject({ package: 'plug', ecosystem: 'hex', currentVersion: '1.16.1', satisfiedNow: true });
    expect(result.firstEntered).toMatchObject({ kind: 'entered', version: '1.16.1', previousVersion: '1.15.3' });
    expect(result.firstEntered.commit.subject).toBe('bump plug to 1.16.1');
  });

  it('vg why lists every version of a Hex package', async () => {
    const { stdout } = await capture(() => run(registerWhy, ['why', 'plug', '--json', '-C', dir]));
    const history = JSON.parse(stdout).history as Array<{ version: string; commit: { subject: string } }>;
    expect(history.map((h) => [h.version, h.commit.subject])).toEqual([
      ['1.15.3', 'add plug 1.15.3'],
      ['1.16.1', 'bump plug to 1.16.1'],
    ]);
  });

  it('vg why does not call a miss an npm lockfile', async () => {
    const { stderr } = await capture(() => run(registerWhy, ['why', 'left_pad', '-C', dir]));
    expect(stderr).toContain('no git history found for this package (lockfile)');
    expect(stderr).not.toContain('npm');
  });
});

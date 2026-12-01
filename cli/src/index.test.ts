import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from './index';

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, log: (s: string) => void out.push(s), error: (s: string) => void err.push(s) };
}

describe('cli main', () => {
  it('prints usage with no command and for help', async () => {
    const a = io();
    expect(await main([], a)).toBe(1);
    expect(a.out.join('')).toContain('kittennote import');
    const b = io();
    expect(await main(['--help'], b)).toBe(0);
  });

  it('rejects unknown commands and missing files', async () => {
    const a = io();
    expect(await main(['frobnicate'], a)).toBe(2);
    expect(await main(['import', '--env', 'sandbox'], io())).toBe(2);
  });

  it('rejects an unknown environment', async () => {
    const a = io();
    expect(await main(['login', '--env', 'moon'], a)).toBe(1);
    expect(a.err.join('')).toContain('sandbox or prod');
  });

  it('dry-runs an ENEX file with no AWS and no network, printing counts only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kn-cli-'));
    const file = join(dir, 'Secrets (1 note).enex');
    await writeFile(
      file,
      '<?xml version="1.0"?><en-export><note><title>TOPSECRET</title><content><![CDATA[<en-note><div>hunter2</div></en-note>]]></content></note></en-export>',
    );
    const a = io();
    expect(await main(['import', '--dry-run', file], a)).toBe(0);
    const text = a.out.join('\n');
    expect(text).toContain('1 notes');
    expect(text).toContain('Dry run');
    expect(text).not.toContain('TOPSECRET');
    expect(text).not.toContain('hunter2');
  });

  it('exits non-zero when the file cannot be parsed', async () => {
    const a = io();
    expect(await main(['import', '--dry-run', '/nonexistent/file.enex'], a)).toBe(1);
  });
});

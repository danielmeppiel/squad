/**
 * Regression test for #1049 — `squad skill` realignment with APM.
 *
 * These tests assert that the post-realignment source code does NOT contain
 * strings/code paths from the v0.9.4 implementation that drifted from APM.
 * If any of these reappear in `commands/skill.ts`, the test fails loudly so
 * the drift cannot silently re-emerge.
 */
import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const skillTsPath = resolve(here, '../../packages/squad-cli/src/cli/commands/skill.ts');

async function loadSkillTs(): Promise<string> {
  return readFile(skillTsPath, 'utf8');
}

describe('squad skill — APM-realignment regression guards (#1049)', () => {
  it('does not refer to a non-existent "APM registry"', async () => {
    const src = await loadSkillTs();
    expect(src).not.toMatch(/APM registry/i);
  });

  it('does not invoke a non-existent `apm publish` subcommand', async () => {
    const src = await loadSkillTs();
    expect(src).not.toMatch(/apm publish/);
  });

  it('does not hand-roll apm.yml emission with non-schema keys', async () => {
    const src = await loadSkillTs();
    // The v0.9.4 publish() wrote `prompts:` and `instructions:` with a
    // `target:` sibling, neither of which exist in APM's manifest schema.
    expect(src).not.toMatch(/^\s*['"`]instructions:['"`]/m);
    expect(src).not.toMatch(/['"`]prompts:['"`]/);
    expect(src).not.toMatch(/target:\s*\.github\/copilot-instructions\.md/);
  });

  it('does not fetch repo contents directly via `gh api repos/.../contents`', async () => {
    const src = await loadSkillTs();
    expect(src).not.toMatch(/gh\b.*\bapi\b.*repos\//s);
    expect(src).not.toMatch(/repos\/\$\{.*?\}\/\$\{.*?\}\/contents/);
  });

  it('does not write the ad-hoc `.apm-source.json` metadata file', async () => {
    const src = await loadSkillTs();
    expect(src).not.toMatch(/\.apm-source\.json/);
  });

  it('delegates install to the APM CLI', async () => {
    const src = await loadSkillTs();
    expect(src).toMatch(/from\s+['"]\.\/skill\/apm-cli\.js['"]/);
    expect(src).toMatch(/apm\.install\s*\(/);
  });

  it('delegates publish to `apm pack --format plugin`', async () => {
    const src = await loadSkillTs();
    expect(src).toMatch(/apm\.pack\s*\(/);
    expect(src).toMatch(/format:\s*['"]plugin['"]/);
  });

  it('exposes a `migrate` subcommand for legacy `.copilot/skills/`', async () => {
    const src = await loadSkillTs();
    expect(src).toMatch(/case\s+['"]migrate['"]/);
    expect(src).toMatch(/\.copilot[/\\]+skills/);
    expect(src).toMatch(/\.apm[/\\]+skills/);
  });
});

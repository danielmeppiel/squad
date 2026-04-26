/**
 * Skill command — thin orchestrator over the APM CLI.
 *
 *   squad skill install <source>   — delegates to `apm install <source> --target copilot`
 *   squad skill publish            — delegates to `apm pack --format plugin`
 *   squad skill list               — reads `.apm/skills/` (and `.copilot/skills/` for legacy)
 *   squad skill migrate            — one-shot move from `.copilot/skills/` to `.apm/skills/`
 *
 * All filesystem layout, manifest emission, and registry interactions are
 * delegated to the APM CLI to avoid drifting from APM's published behaviour.
 *
 * APM (Agent Package Manager): https://github.com/microsoft/apm
 */
import { readFile, writeFile, mkdir, readdir, rename, rmdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { success, warn, info, dim, bold, DIM, BOLD, RESET } from '../core/output.js';
import { fatal } from '../core/errors.js';
import * as apm from './skill/apm-cli.js';

interface SkillEntry {
  name: string;
  description?: string;
  source?: string;
  location: string;
}

function parseFrontMatter(content: string): Record<string, string> {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const result: Record<string, string> = {};
  for (const line of match[1]!.split('\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
    result[key] = value;
  }
  return result;
}

function failFromApm(err: unknown, context: string): never {
  if (err instanceof apm.ApmCliError) {
    fatal(`${context}: ${err.render()}`);
  }
  fatal(`${context}: ${(err as Error).message ?? String(err)}`);
}

async function installFromUrl(url: string, dest: string): Promise<void> {
  let content: string;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      fatal(`Failed to fetch ${url}: ${res.status} ${res.statusText}`);
    }
    content = await res.text();
  } catch (err) {
    fatal(`Failed to fetch ${url}: ${(err as Error).message}`);
    return;
  }

  const urlName = url.split('/').filter(Boolean).slice(-2, -1)[0] ?? 'imported-skill';
  const skillName = urlName.replace(/[^a-z0-9-_]/gi, '-').toLowerCase();
  const skillDir = join(dest, '.apm', 'skills', skillName);

  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, 'skill.md'), content, 'utf8');

  success(`Installed skill '${skillName}' from URL`);
  info(`  ${DIM}Location: .apm/skills/${skillName}/skill.md${RESET}`);
  warn(`  ${DIM}URL-installed skills are not tracked in apm.lock.yaml.${RESET}`);
}

async function install(dest: string, source: string): Promise<void> {
  if (!source) {
    fatal('Usage: squad skill install <owner/repo>[/<skill-name>] | <url>');
  }

  if (source.startsWith('http://') || source.startsWith('https://')) {
    if (source.endsWith('.md')) {
      await installFromUrl(source, dest);
      return;
    }
  }

  info(`${DIM}Installing via APM: ${source}${RESET}`);
  try {
    await apm.install(source, { cwd: dest, target: 'copilot' });
  } catch (err) {
    failFromApm(err, `squad skill install ${source} failed`);
  }
  success(`Installed: ${source}`);
  info(`  ${DIM}APM tracks installed packages in apm.lock.yaml; deployed files land under .apm/skills/.${RESET}`);
}

async function publish(dest: string): Promise<void> {
  if (!existsSync(join(dest, 'apm.yml'))) {
    fatal(
      `No apm.yml found at ${dest}.\n` +
      `Run 'apm init' (from the APM CLI) to create one, then re-run 'squad skill publish'.`
    );
  }

  info(`${DIM}Packing project via APM (apm pack --format plugin)${RESET}`);
  try {
    await apm.pack({ cwd: dest, format: 'plugin' });
  } catch (err) {
    failFromApm(err, 'squad skill publish failed');
  }
  success('Packed APM plugin in project root.');
  info(`  ${DIM}Distribute the resulting tarball via 'gh release upload' or your preferred channel.${RESET}`);
}

async function readSkillsFrom(rootDir: string, label: string): Promise<SkillEntry[]> {
  if (!existsSync(rootDir)) return [];
  const out: SkillEntry[] = [];
  let entries: string[];
  try {
    entries = await readdir(rootDir);
  } catch {
    return [];
  }
  for (const entry of entries) {
    const skillFile = join(rootDir, entry, 'skill.md');
    if (!existsSync(skillFile)) continue;
    let fm: Record<string, string> = {};
    try {
      fm = parseFrontMatter(await readFile(skillFile, 'utf8'));
    } catch {
      // ignore — list a malformed skill rather than hide it
    }
    out.push({
      name: fm['name'] ?? entry,
      description: fm['description'],
      location: label,
    });
  }
  return out;
}

async function readLockSources(dest: string): Promise<Map<string, string>> {
  const lockPath = join(dest, 'apm.lock.yaml');
  if (!existsSync(lockPath)) return new Map();
  let raw: string;
  try {
    raw = await readFile(lockPath, 'utf8');
  } catch {
    return new Map();
  }
  const sources = new Map<string, string>();
  const lines = raw.split('\n');
  let currentKey: string | null = null;
  for (const line of lines) {
    const keyMatch = line.match(/^\s{2}([^\s:]+):\s*$/);
    if (keyMatch) {
      currentKey = keyMatch[1] ?? null;
      continue;
    }
    if (currentKey) {
      const urlMatch = line.match(/^\s+repo_url:\s*(.+)$/);
      if (urlMatch) {
        sources.set(currentKey, urlMatch[1]!.trim());
      }
    }
  }
  return sources;
}

async function listSkills(dest: string): Promise<void> {
  const apmSkills = await readSkillsFrom(join(dest, '.apm', 'skills'), '.apm/skills');
  const legacySkills = await readSkillsFrom(join(dest, '.copilot', 'skills'), '.copilot/skills');
  const sources = await readLockSources(dest);

  if (apmSkills.length === 0 && legacySkills.length === 0) {
    info(`${DIM}No skills installed.${RESET}`);
    info(`Install one: squad skill install <owner/repo>`);
    return;
  }

  console.log(`\n${BOLD}Installed Skills${RESET}\n`);

  for (const skill of apmSkills) {
    const sourceNote = sources.get(skill.name) ? ` ${DIM}(from ${sources.get(skill.name)})${RESET}` : '';
    console.log(`  ${BOLD}${skill.name}${RESET}${sourceNote}  ${DIM}[${skill.location}]${RESET}`);
    if (skill.description) {
      console.log(`    ${DIM}${skill.description}${RESET}`);
    }
  }

  if (legacySkills.length > 0) {
    console.log(`\n${dim('Legacy location (.copilot/skills) — run')} ${bold('squad skill migrate')} ${dim('to move:')}`);
    for (const skill of legacySkills) {
      console.log(`  ${BOLD}${skill.name}${RESET}  ${DIM}[${skill.location}]${RESET}`);
      if (skill.description) {
        console.log(`    ${DIM}${skill.description}${RESET}`);
      }
    }
  }
  console.log();
}

async function migrate(dest: string): Promise<void> {
  const legacyDir = join(dest, '.copilot', 'skills');
  const targetDir = join(dest, '.apm', 'skills');

  if (!existsSync(legacyDir)) {
    info(`Nothing to migrate — ${DIM}.copilot/skills/${RESET} does not exist.`);
    return;
  }

  let entries: string[];
  try {
    entries = await readdir(legacyDir);
  } catch (err) {
    fatal(`Could not read ${legacyDir}: ${(err as Error).message}`);
  }

  if (entries.length === 0) {
    info(`Nothing to migrate — ${DIM}.copilot/skills/${RESET} is empty.`);
    return;
  }

  await mkdir(targetDir, { recursive: true });

  let moved = 0;
  let skipped = 0;
  for (const entry of entries) {
    const from = join(legacyDir, entry);
    const to = join(targetDir, entry);
    if (existsSync(to)) {
      warn(`Skipped '${entry}' — already exists at .apm/skills/`);
      skipped++;
      continue;
    }
    try {
      await rename(from, to);
      success(`Moved '${entry}' to .apm/skills/`);
      moved++;
    } catch (err) {
      warn(`Could not move '${entry}': ${(err as Error).message}`);
    }
  }

  try {
    const remaining = await readdir(legacyDir);
    if (remaining.length === 0) {
      await rmdir(legacyDir);
    }
  } catch {
    // ignore
  }

  info(`\n${DIM}Migration summary: ${moved} moved, ${skipped} skipped.${RESET}`);
  if (moved > 0) {
    info(`${DIM}Next: re-run 'squad skill install' for any skills you want APM to manage in apm.lock.yaml.${RESET}`);
  }
}

export async function runSkill(dest: string, args: string[]): Promise<void> {
  const subCmd = args[0];

  if (!subCmd || subCmd === 'help' || subCmd === '--help') {
    console.log(`\n${BOLD}squad skill${RESET} — APM (Agent Package Manager) integration\n`);
    console.log(`Usage:`);
    console.log(`  squad skill install <source>         Install via APM (apm install --target copilot)`);
    console.log(`  squad skill publish                  Pack as APM plugin (apm pack --format plugin)`);
    console.log(`  squad skill list                     List installed skills`);
    console.log(`  squad skill migrate                  Move legacy .copilot/skills/ to .apm/skills/`);
    console.log(`\nInstall sources:`);
    console.log(`  owner/repo[#ref]                     Delegated to APM`);
    console.log(`  owner/repo/skill-name[#ref]          Delegated to APM`);
    console.log(`  https://....md                       Direct URL to a skill.md (handled locally)`);
    console.log(`\nAPM project: https://github.com/microsoft/apm`);
    console.log(`Min APM version: ${apm.MIN_APM_VERSION}\n`);
    return;
  }

  switch (subCmd) {
    case 'install': {
      const source = args[1];
      if (!source) {
        fatal('Usage: squad skill install <owner/repo>[/<skill-name>] | <url>');
      }
      await install(dest, source);
      break;
    }
    case 'publish':
      await publish(dest);
      break;
    case 'list':
      await listSkills(dest);
      break;
    case 'migrate':
      await migrate(dest);
      break;
    default:
      fatal(`Unknown skill subcommand: ${subCmd}\nRun 'squad skill help' for usage.`);
  }
}

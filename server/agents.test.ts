import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALWAYS_FORBIDDEN_PATHS,
  checkAgentPathAllowed,
  checkAgentToolAllowed,
  computeSourceHash,
  enforceHardPolicyDefaults,
  parseKnowledgeEntries,
  parseYamlFrontmatter,
  selectProgressiveSkills,
} from './agents.ts';

test('parseYamlFrontmatter parses JSON_SCHEMA YAML safely', () => {
  const raw = `---\nname: security-auditor\ndescription: Audits pull requests\ntools:\n  - intensor_status\n  - intensor_web_search\n---\nAlways verify authorization.`;
  const parsed = parseYamlFrontmatter(raw);
  assert.equal(parsed.meta.name, 'security-auditor');
  assert.equal(parsed.meta.description, 'Audits pull requests');
  assert.deepEqual(parsed.meta.tools, ['intensor_status', 'intensor_web_search']);
  assert.equal(parsed.body, 'Always verify authorization.');
});

test('enforceHardPolicyDefaults always injects forbidden secret paths', () => {
  const policy = enforceHardPolicyDefaults({
    mode: 'strict',
    allowedPaths: ['src/'],
    forbiddenPaths: ['custom-secret.pem'],
    allowedTools: ['intensor_status'],
    maxSteps: 50,
    maxTokens: 100000,
  });
  for (const required of ALWAYS_FORBIDDEN_PATHS) {
    assert.ok(policy.forbiddenPaths.includes(required), `Missing ${required}`);
  }
  assert.ok(policy.forbiddenPaths.includes('custom-secret.pem'));
  assert.equal(policy.maxSteps, 25);
  assert.equal(policy.maxTokens, 64000);
});

test('checkAgentPathAllowed blocks secrets, traversal, strict out-of-scope, and plan-only', () => {
  const strictPolicy = enforceHardPolicyDefaults({
    mode: 'strict',
    allowedPaths: ['src/', 'docs/'],
    forbiddenPaths: [],
  });
  assert.equal(checkAgentPathAllowed(strictPolicy, '.env').allowed, false);
  assert.equal(checkAgentPathAllowed(strictPolicy, 'data/auth.json').allowed, false);
  assert.equal(checkAgentPathAllowed(strictPolicy, '.git/config').allowed, false);
  assert.equal(checkAgentPathAllowed(strictPolicy, '../etc/passwd').allowed, false);
  assert.equal(checkAgentPathAllowed(strictPolicy, '/etc/passwd').allowed, false);
  assert.equal(checkAgentPathAllowed(strictPolicy, 'server/secrets.ts').allowed, false);
  assert.equal(checkAgentPathAllowed(strictPolicy, 'src/App.tsx').allowed, true);
  assert.equal(checkAgentPathAllowed(strictPolicy, 'docs/guide.md').allowed, true);

  const planOnly = enforceHardPolicyDefaults({ mode: 'plan-only', allowedPaths: ['src/'] });
  assert.equal(checkAgentPathAllowed(planOnly, 'src/App.tsx').allowed, false);
  assert.equal(checkAgentToolAllowed(planOnly, 'intensor_status').allowed, false);
  assert.equal(checkAgentToolAllowed(strictPolicy, 'intensor_status').allowed, true);
  assert.equal(checkAgentToolAllowed(strictPolicy, 'shell_exec').allowed, false);
});

test('parseKnowledgeEntries handles AGENTS.md, CLAUDE.md, .cursorrules, .windsurfrules, .claude/agents/*.md, SKILL-CATALOG.md, SKILL.md', () => {
  const res = parseKnowledgeEntries(
    [
      { name: 'AGENTS.md', content: 'Always write tests first.' },
      { name: 'CLAUDE.md', content: 'Keep commits focused.' },
      { name: '.cursorrules', content: 'Use TypeScript strict mode.' },
      { name: '.windsurfrules', content: 'Avoid unsafe innerHTML.' },
      {
        name: '.claude/agents/reviewer.md',
        content: `---\nname: code-reviewer\ndescription: Reviews code diffs\ntools: intensor_status\n---\nCheck edge cases.`,
      },
      {
        name: 'SKILL-CATALOG.md',
        content: `| Skill | What it does |\n| --- | --- |\n| \`ssrf-guard\` | Block SSRF and metadata IPs |\n| \`dom-xss\` | Prevent DOM XSS via DOMPurify |`,
      },
      {
        name: 'skills/accessibility/SKILL.md',
        content: `---\nname: accessibility-aa\ndescription: WCAG 2.2 AA review rules\ntriggers:\n  - wcag\n  - contrast\n---\nEnsure 4.5:1 contrast ratio.`,
      },
    ],
    'Enfort Pack'
  );

  assert.equal(res.agents.length, 5);
  assert.equal(res.skills.length, 3);
  assert.equal(res.agents.every((a) => a.packName === 'Enfort Pack' && a.sourceHash?.length === 64), true);
  assert.equal(res.skills.every((s) => s.packName === 'Enfort Pack' && s.sourceHash?.length === 64), true);
  assert.equal(res.skills.some((s) => s.name === 'ssrf-guard'), true);
  assert.equal(res.skills.some((s) => s.name === 'accessibility-aa'), true);
});

test('computeSourceHash returns deterministic SHA-256 hex digest', () => {
  const h1 = computeSourceHash('hello world');
  const h2 = computeSourceHash('hello world');
  const h3 = computeSourceHash('hello world!');
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.equal(h1.length, 64);
});

test('selectProgressiveSkills respects active flag, relevance, and token budget', () => {
  const now = new Date().toISOString();
  const skills = [
    {
      id: '1',
      name: 'ssrf-defense',
      description: 'Safe outbound HTTP fetching and DNS pinning',
      content: 'Use safeFetch.',
      triggers: ['ssrf', 'fetch'],
      estimatedTokens: 300,
      active: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: '2',
      name: 'huge-irrelevant-or-over-budget',
      description: 'Extra SSRF checklist',
      content: 'Long guide.',
      triggers: ['ssrf'],
      estimatedTokens: 2500,
      active: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: '3',
      name: 'disabled-ssrf',
      description: 'Disabled SSRF rule',
      content: 'Ignored.',
      triggers: ['ssrf'],
      estimatedTokens: 100,
      active: false,
      createdAt: now,
      updatedAt: now,
    },
  ];
  const picked = selectProgressiveSkills(skills, 'Help harden ssrf fetch redirects', 600);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].id, '1');
});

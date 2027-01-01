import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStarterRecipes, renderRecipePrompt } from './recipes.ts';

test('renderRecipePrompt substitutes {{input}} and {{prev_output}} placeholders case-insensitively', () => {
  const rendered = renderRecipePrompt(
    'Topic: {{input}}\nPrev:\n{{ PREV_OUTPUT }}',
    'Local-first AI workspaces',
    'Outline with 3 headings'
  );
  assert.equal(rendered, 'Topic: Local-first AI workspaces\nPrev:\nOutline with 3 headings');
});

test('buildStarterRecipes returns the 3 starter workflows with 3-5 steps each', () => {
  const starters = buildStarterRecipes();
  assert.equal(starters.length, 3);
  assert.equal(starters.some((r) => r.name === 'Website Audit'), true);
  assert.equal(starters.some((r) => r.name.includes('SEO Brief')), true);
  assert.equal(starters.some((r) => r.name.includes('PRD')), true);
  for (const r of starters) {
    assert.ok(r.steps.length >= 3 && r.steps.length <= 5);
  }
});

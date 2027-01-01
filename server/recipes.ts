import crypto from 'node:crypto';
import { DATA_DIR, readJsonFile, resolveInside, writeJsonAtomic } from './paths.ts';
import type { ChatProviderId } from './modelCatalog.ts';

export type RecipeAction = 'none' | 'export_md' | 'wp_draft';

export interface RecipeStep {
  id: string;
  title: string;
  promptTemplate: string; // supports {{input}} and {{prev_output}}
  providerOverride?: ChatProviderId;
  modelOverride?: string;
  searchEnabled?: boolean;
  enableTools?: boolean;
  action?: RecipeAction;
}

export interface RecipeDef {
  id: string;
  name: string;
  description: string;
  steps: RecipeStep[];
  createdAt: string;
  updatedAt: string;
}

export interface RecipesStoreData {
  version: 1;
  recipes: RecipeDef[];
  updatedAt: string;
}

const RECIPES_FILE = resolveInside(DATA_DIR, 'recipes.json');

export function renderRecipePrompt(template: string, input: string, prevOutput: string): string {
  return template
    .replace(/\{\{\s*input\s*\}\}/gi, input)
    .replace(/\{\{\s*prev_output\s*\}\}/gi, prevOutput);
}

export function buildStarterRecipes(): RecipeDef[] {
  const now = new Date().toISOString();
  return [
    {
      id: 'rcp_website_audit',
      name: 'Website Audit',
      description: 'Search, technical SEO & UX teardown, and prioritized remediation roadmap.',
      steps: [
        {
          id: 'st_1',
          title: 'Gather signals & context',
          promptTemplate: 'Research and summarize the positioning, public pages, and key user journeys for: {{input}}',
          searchEnabled: true,
        },
        {
          id: 'st_2',
          title: 'Technical & UX audit',
          promptTemplate: 'Based on this context:\n\n{{prev_output}}\n\nPerform a sharp technical SEO, performance, accessibility (WCAG 2.2 AA), and conversion audit.',
        },
        {
          id: 'st_3',
          title: 'Prioritized fix checklist',
          promptTemplate: 'Turn the audit below into a 30/60/90-day prioritized action plan table (Impact, Effort, Owner):\n\n{{prev_output}}',
          action: 'export_md',
        },
      ],
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'rcp_seo_wp_draft',
      name: 'SEO Brief → WP Draft',
      description: 'Keyword intent brief, full draft article, and WordPress draft formatting.',
      steps: [
        {
          id: 'st_1',
          title: 'Keyword & SERP brief',
          promptTemplate: 'Create an SEO content brief (search intent, H1/H2 outline, target FAQs, semantic terms) for: {{input}}',
          searchEnabled: true,
        },
        {
          id: 'st_2',
          title: 'Write full SEO article',
          promptTemplate: 'Write a clear, authoritative, zero-fluff article following this brief:\n\n{{prev_output}}',
        },
        {
          id: 'st_3',
          title: 'Package as WordPress Draft',
          promptTemplate: 'Add a concise meta title (<=60 chars), meta description (<=155 chars), URL slug, and clean HTML body ready for a WordPress draft:\n\n{{prev_output}}',
          action: 'wp_draft',
        },
      ],
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'rcp_prd_arch',
      name: 'PRD → Architecture',
      description: 'Transform a raw product idea into a PRD, security threat model, and system architecture.',
      steps: [
        {
          id: 'st_1',
          title: 'Structured PRD',
          promptTemplate: 'Draft a crisp Product Requirements Document (goals, non-goals, user stories, acceptance criteria) for: {{input}}',
        },
        {
          id: 'st_2',
          title: 'System & data architecture',
          promptTemplate: 'Design the technical architecture, data model, API routes, and scaling trade-offs for this PRD:\n\n{{prev_output}}',
        },
        {
          id: 'st_3',
          title: 'Threat model & test gates',
          promptTemplate: 'Identify trust boundaries, top abuse cases, and automated verification checks for:\n\n{{prev_output}}',
          action: 'export_md',
        },
      ],
      createdAt: now,
      updatedAt: now,
    },
  ];
}

export function loadRecipesStore(): RecipesStoreData {
  const existing = readJsonFile<RecipesStoreData>(RECIPES_FILE);
  if (!existing || !Array.isArray(existing.recipes) || existing.recipes.length === 0) {
    const fresh: RecipesStoreData = {
      version: 1,
      recipes: buildStarterRecipes(),
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(RECIPES_FILE, fresh);
    return fresh;
  }
  return existing;
}

export function saveRecipesStore(data: RecipesStoreData): void {
  data.updatedAt = new Date().toISOString();
  writeJsonAtomic(RECIPES_FILE, data);
}

export function upsertRecipe(input: {
  id?: string;
  name: string;
  description: string;
  steps: Array<Omit<RecipeStep, 'id'> & { id?: string }>;
}): RecipeDef {
  if (input.steps.length < 1 || input.steps.length > 5) {
    throw new Error('Recipes must contain between 1 and 5 steps.');
  }
  const store = loadRecipesStore();
  const now = new Date().toISOString();
  const id = input.id?.trim() || `rcp_${crypto.randomBytes(5).toString('hex')}`;
  const existing = store.recipes.find((r) => r.id === id);

  const recipe: RecipeDef = {
    id,
    name: input.name.trim(),
    description: input.description.trim(),
    steps: input.steps.map((s, i) => ({
      ...s,
      id: s.id?.trim() || `st_${i + 1}`,
      title: s.title.trim(),
      promptTemplate: s.promptTemplate,
    })),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  if (existing) {
    store.recipes = store.recipes.map((r) => (r.id === id ? recipe : r));
  } else {
    store.recipes.unshift(recipe);
  }
  saveRecipesStore(store);
  return recipe;
}

export function deleteRecipe(id: string): boolean {
  const store = loadRecipesStore();
  const before = store.recipes.length;
  store.recipes = store.recipes.filter((r) => r.id !== id);
  if (store.recipes.length === before) return false;
  saveRecipesStore(store);
  return true;
}

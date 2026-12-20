/*
 * Libre WebUI
 * Copyright (C) 2025 Kroonen AI, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at:
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { expect, test } from '@playwright/test';
import { defaultWorkCapabilities, mockLibreWebUiApi } from './lib/mockApi';

const createdAt = new Date('2026-07-26T12:00:00.000Z').getTime();

const task = (
  id: string,
  title: string,
  assistantMessage: string,
  networkEnabled = true
) => ({
  id,
  title,
  model: 'llama3.2:3b',
  providerType: 'ollama' as const,
  status: 'completed' as const,
  networkEnabled,
  createdAt,
  updatedAt: createdAt,
  messages: [
    {
      id: `${id}-user`,
      taskId: id,
      runId: `${id}-run`,
      role: 'user' as const,
      kind: 'message' as const,
      content: `Build ${title}`,
      createdAt,
    },
    {
      id: `${id}-assistant`,
      taskId: id,
      runId: `${id}-run`,
      role: 'assistant' as const,
      kind: 'message' as const,
      content: assistantMessage,
      createdAt: createdAt + 1,
    },
  ],
  activeRun: null,
  previewUrl: null,
  previewStatus: 'stopped' as const,
  workspacePath: '/workspace' as const,
});

for (const width of [1280, 390]) {
  test(`Work matches Chat scroll fades and keeps new activity readable at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const workTask = {
      ...task(
        'fade-workspace',
        'Scroll fade workspace',
        Array.from(
          { length: 20 },
          (_, index) =>
            `Detail ${index + 1}. ${'Keep the older work conversation readable while new activity arrives. '.repeat(3)}`
        ).join('\n\n')
      ),
      status: 'running' as const,
      activeRun: {
        id: 'fade-run',
        taskId: 'fade-workspace',
        model: 'llama3.2:3b',
        providerType: 'ollama' as const,
        status: 'running' as const,
        createdAt,
        startedAt: createdAt,
      },
    };
    await mockLibreWebUiApi(page, { workTasks: [workTask] });
    let releaseActivity!: () => void;
    const activityReady = new Promise<void>(resolve => {
      releaseActivity = resolve;
    });
    await page.route(
      '**/api/work/tasks/fade-workspace/runs/fade-run/events?**',
      async route => {
        await activityReady;
        const after = Number(
          new URL(route.request().url()).searchParams.get('after')
        );
        const event = {
          id: 1,
          type: 'assistant_delta',
          taskId: workTask.id,
          runId: 'fade-run',
          timestamp: createdAt + 1000,
          data: {
            delta: 'New work activity arrived.',
            total: 'New work activity arrived.',
          },
        };
        await route.fulfill({
          headers: {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
          },
          body:
            after < 1
              ? `id: 1\nevent: assistant_delta\ndata: ${JSON.stringify(event)}\n\n`
              : '',
        });
      }
    );
    await page.goto('/work/fade-workspace');
    if (width < 768) await page.getByTestId('sidebar-toggle-size').click();
    const viewport = page.getByTestId('work-scroll-viewport');
    const jump = page.getByTestId('work-new-activity-button');
    await expect(viewport).toHaveCSS('--scroll-fade-top', '40px');
    await expect(viewport).toHaveCSS('--scroll-fade-bottom', '0px');

    await viewport.hover();
    await page.mouse.wheel(0, -320);
    await expect(viewport).toHaveCSS('--scroll-fade-top', '40px');
    await expect(viewport).toHaveCSS('--scroll-fade-bottom', '72px');
    await expect(viewport).toHaveCSS('mask-image', /linear-gradient/);
    releaseActivity();
    await expect(jump).toBeVisible();
    await expect(jump).toHaveCSS('mask-image', 'none');
    expect(
      await jump.evaluate(
        element => element.closest('[data-scroll-fade-active]') === null
      )
    ).toBe(true);
    await expect(viewport).toHaveCSS('--scroll-fade-bottom', '72px');

    await jump.click();
    await expect(jump).toBeHidden();
    await expect(viewport).toHaveCSS('--scroll-fade-bottom', '0px');
    await expect
      .poll(() =>
        viewport.evaluate(
          element =>
            element.scrollHeight - element.clientHeight - element.scrollTop
        )
      )
      .toBeLessThanOrEqual(1);

    await viewport.evaluate(element => {
      element.scrollTop = 0;
    });
    await expect(viewport).toHaveCSS('--scroll-fade-top', '0px');
    await expect(viewport).toHaveCSS('--scroll-fade-bottom', '72px');
  });
}

test('keeps the configured user wallpaper visible behind Work', async ({
  page,
}) => {
  const wallpaper = `data:image/svg+xml,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#315b65"/></svg>'
  )}`;
  await mockLibreWebUiApi(page, {
    systemInfo: {
      requiresAuth: true,
      hasUsers: true,
      userCount: 1,
      version: '0.15.0-e2e',
      turnstile: { enabled: false },
    },
    authUsers: [
      {
        id: 'wallpaper-user',
        username: 'robin',
        email: 'robin@example.test',
        role: 'admin',
        token: 'wallpaper-token',
        preferences: {
          backgroundSettings: {
            enabled: true,
            imageUrl: wallpaper,
            blurAmount: 0,
            opacity: 0.8,
          },
        },
      },
    ],
    workTasks: [
      task(
        'wallpaper-workspace',
        'Wallpaper workspace',
        'The wallpaper stays visible behind Work.'
      ),
    ],
  });
  await page.addInitScript(() => {
    localStorage.setItem('auth-token', 'wallpaper-token');
  });

  await page.goto('/work/wallpaper-workspace');

  const background = page.getByTestId('app-background');
  await expect(background).toHaveAttribute('data-effect', 'dither');
  await expect(background).toHaveAttribute('data-state', 'ready');
  const canvas = background.getByTestId('wallpaper-canvas');
  await expect(canvas).toBeVisible();
  expect(
    await canvas.evaluate(element => {
      const image = element as HTMLCanvasElement;
      const data = image
        .getContext('2d')!
        .getImageData(0, 0, image.width, image.height).data;
      return data.some((value, index) => index % 4 === 3 && value > 0);
    })
  ).toBe(true);
  await expect(
    page.locator('[data-app-main]').getByTestId('app-background')
  ).toHaveCount(1);
  await expect(page.getByTestId('work-page')).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)'
  );
  await expect(page.getByTestId('work-conversation-panel')).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)'
  );
  await expect(
    page.getByText('The wallpaper stays visible behind Work.')
  ).toBeVisible();
});

test('uses the Libre identity and authenticated user avatar in Work', async ({
  page,
}) => {
  const avatar = `data:image/svg+xml,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="32" fill="#ff7b52"/><text x="32" y="39" text-anchor="middle" font-size="24" fill="white">R</text></svg>'
  )}`;
  await mockLibreWebUiApi(page, {
    systemInfo: {
      requiresAuth: true,
      hasUsers: true,
      userCount: 1,
      version: '0.15.0-e2e',
      turnstile: { enabled: false },
    },
    authUsers: [
      {
        id: 'avatar-user',
        username: 'robin',
        email: 'robin@example.test',
        role: 'admin',
        token: 'avatar-token',
        avatar,
        preferences: {
          theme: {
            mode: 'light',
            adaptToAccent: false,
            accent: 'custom',
            customAccent: '#ff7b52',
          },
        },
      },
    ],
    workTasks: [
      task(
        'avatar-workspace',
        'Avatar workspace',
        'The workspace identities now match Chat.'
      ),
    ],
  });
  await page.addInitScript(() => {
    localStorage.setItem('auth-token', 'avatar-token');
  });

  await page.goto('/work/avatar-workspace');

  const userAvatar = page.getByTestId('work-user-avatar');
  await expect(userAvatar).toHaveCount(1);
  const userImage = userAvatar.getByRole('img', { name: 'robin' });
  await expect(userImage).toBeVisible();
  await expect(userImage).toHaveAttribute('src', avatar);
  await expect
    .poll(() =>
      userImage.evaluate(image => (image as HTMLImageElement).naturalWidth)
    )
    .toBeGreaterThan(0);

  const assistantAvatar = page.getByTestId('work-assistant-avatar');
  await expect(assistantAvatar).toHaveCount(1);
  await expect(assistantAvatar).toHaveAttribute('aria-label', 'Libre WebUI');
  // The avatar is the drawn mark, not the wordmark; the accessible name above
  // is what carries the product name.
  await expect(assistantAvatar.locator('svg')).toHaveCount(1);

  const html = page.locator('html');
  await expect(html).not.toHaveClass(/dark/);
  await page.getByRole('button', { name: 'Switch to dark mode' }).click();
  await expect(html).toHaveClass(/dark/);
  await expect(userImage).toBeVisible();
  await expect(assistantAvatar).toBeVisible();
});

test('creates a persistent Work task without exposing network controls', async ({
  page,
}) => {
  const mock = await mockLibreWebUiApi(page, {
    workRunResult: {
      assistantMessage: 'The landing page is ready in the task workspace.',
      files: [
        {
          path: 'index.html',
          name: 'index.html',
          type: 'file',
          size: 28,
          modifiedAt: createdAt,
          content: '<main>Calm city builder</main>',
        },
      ],
    },
  });

  await page.goto('/work');

  await expect(page.getByTestId('work-page')).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'What would you like to work on?' })
  ).toBeVisible();
  const landing = page.getByTestId('work-landing');
  await expect(landing).toBeVisible();
  await expect(page.getByTestId('work-landing-composer')).toHaveAttribute(
    'data-variant',
    'landing'
  );
  await expect(page.getByTestId('work-task-composer')).toHaveCount(0);
  await expect(page.getByTestId('work-workspace-note')).toContainText(
    'Each task keeps its own files and history.'
  );
  await expect(page.getByTestId('work-workspace-note')).toHaveAttribute(
    'role',
    'note'
  );
  await expect(
    page.getByText('Every task gets its own container and files.')
  ).toHaveCount(0);
  // rounded-[1.6rem] against the app's 15px root font.
  await expect(page.getByTestId('work-composer-surface')).toHaveCSS(
    'border-radius',
    '24px'
  );
  const modelTrigger = page.getByTestId('work-model-selector-trigger');
  await expect(modelTrigger).toBeVisible();
  await expect(modelTrigger).toHaveAttribute('aria-haspopup', 'dialog');
  // rounded-xl (0.75rem) against the app's 15px root font.
  await expect(modelTrigger).toHaveCSS('border-radius', '11.25px');
  const runtimeStatus = page.getByTestId('work-runtime-status');
  await expect(runtimeStatus).toContainText('Runtime ready');
  await expect(runtimeStatus).toHaveAttribute('title', /Docker ready/);
  await expect(runtimeStatus).toHaveCSS(
    'background-color',
    'rgb(52, 211, 153)'
  );
  await expect(page.getByText(/Docker \+ Ollama ready/)).toHaveCount(0);
  await expect(page.getByTestId('work-network-toggle')).toHaveCount(0);
  await expect(page.getByText(/Network (?:on|off)/)).toHaveCount(0);

  await page
    .getByTestId('work-composer-input')
    .fill('Build a calm city landing page');
  await page.getByTestId('work-submit-button').click();

  await expect(page).toHaveURL(/\/work\/work-task-1$/);
  await expect(page.getByTestId('work-landing')).toHaveCount(0);
  await expect(page.getByTestId('work-task-composer')).toHaveAttribute(
    'data-variant',
    'task'
  );
  await expect(
    page.getByText('The landing page is ready in the task workspace.')
  ).toBeVisible();
  expect(mock.workTaskCreateRequests).toEqual([
    {
      message: 'Build a calm city landing page',
      model: 'llama3.2:3b',
      providerType: 'ollama',
      networkEnabled: true,
    },
  ]);

  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'index.html' })
    .click();
  await expect(page.getByTestId('work-file-editor')).toHaveValue(
    '<main>Calm city builder</main>'
  );
});

test('hires a persona as a pinned agent with avatar and status blurb', async ({
  page,
}) => {
  const agentAvatar = `data:image/svg+xml,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="14" fill="#6d28d9"/></svg>'
  )}`;
  const agentTask = {
    ...task(
      'agent-task-1',
      'Chief of Staff',
      'Inbox triage finished for today.'
    ),
    isAgent: true,
    personaId: 'persona-1',
    statusBlurb: 'Inbox at zero. 2 replies ready.',
    lastSeenAt: createdAt - 1,
  };
  const adhocTask = {
    ...task('adhoc-task-1', 'One-off refactor', 'The refactor is done.'),
    updatedAt: createdAt + 60_000,
  };
  const mock = await mockLibreWebUiApi(page, {
    personas: [
      {
        id: 'persona-1',
        name: 'Chief of Staff',
        description: 'Keeps the inbox at zero.',
        model: 'llama3.2:3b',
        parameters: { system_prompt: 'Track the inbox.' },
        avatar: agentAvatar,
        user_id: 'mock-user',
        created_at: createdAt,
        updated_at: createdAt,
      },
    ],
    workTasks: [agentTask, adhocTask],
    workRunResult: {
      assistantMessage: 'Reporting for duty.',
      files: [],
    },
  });

  await page.goto('/work');
  await expect(page.getByTestId('work-landing')).toBeVisible();

  // Hired agents sit in their own pinned group above ad-hoc tasks.
  await expect(
    page.getByRole('heading', { name: 'Agents', exact: true })
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Work tasks', exact: true })
  ).toBeVisible();
  const rows = page.getByTestId('sidebar-work-task-item');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAttribute('data-agent', 'true');
  await expect(rows.first()).toContainText('Chief of Staff');
  await expect(page.getByTestId('sidebar-work-agent-avatar')).toBeVisible();
  await expect(page.getByTestId('sidebar-work-agent-blurb')).toHaveText(
    'Inbox at zero. 2 replies ready.'
  );
  await expect(rows.last()).not.toHaveAttribute('data-agent', 'true');

  // The collapsed rail keeps only the pinned agent and uses its persona logo.
  // One-off Work tasks disappear here, just as chat history does.
  await page.getByTestId('sidebar-toggle-size').click();
  const compactAgents = page.getByTestId('sidebar-compact-work-agent');
  await expect(compactAgents).toHaveCount(1);
  await expect(compactAgents.first()).toHaveAccessibleName(
    'Chief of Staff. Status: Complete. New activity'
  );
  await expect(compactAgents.first()).toHaveAttribute(
    'title',
    'Chief of Staff. Status: Complete. New activity'
  );
  const compactAvatar = page.getByTestId('sidebar-compact-work-agent-avatar');
  await expect(compactAvatar).toBeVisible();
  await expect(compactAvatar).toHaveAttribute('src', agentAvatar);
  await expect
    .poll(() =>
      compactAvatar.evaluate(image => (image as HTMLImageElement).naturalWidth)
    )
    .toBeGreaterThan(0);
  await expect(
    page.getByTestId('sidebar-compact-work-agent-status')
  ).toHaveAttribute('data-status', 'completed');
  await expect(
    page.getByTestId('sidebar-compact-work-agent-unread')
  ).toBeVisible();
  await expect(
    page
      .getByTestId('sidebar')
      .getByRole('button', { name: 'One-off refactor' })
  ).toHaveCount(0);
  await compactAgents.first().click();
  await expect(page).toHaveURL(/\/work\/agent-task-1$/);
  await expect(compactAgents.first()).toHaveAttribute('aria-current', 'page');
  await page.getByTestId('sidebar-rail-expand').click();
  await page.goto('/work');
  await expect(page.getByTestId('work-landing')).toBeVisible();
  await expect(rows).toHaveCount(2);

  // The landing view offers the persona picker; hiring one marks the
  // created task as an agent.
  const personaSelect = page.getByTestId('work-persona');
  await expect(personaSelect).toBeVisible();
  await personaSelect.selectOption('persona-1');
  await expect(
    page.getByText(
      'This task becomes a named agent: it keeps the persona, stays pinned in the sidebar, and reports a one-line status after each run.'
    )
  ).toBeVisible();

  await page.getByTestId('work-composer-input').fill('Clear my inbox');
  await page.getByTestId('work-submit-button').click();

  await expect(page).toHaveURL(/\/work\/work-task-3$/);
  expect(mock.workTaskCreateRequests).toEqual([
    {
      message: 'Clear my inbox',
      model: 'llama3.2:3b',
      providerType: 'ollama',
      networkEnabled: true,
      personaId: 'persona-1',
      isAgent: true,
    },
  ]);
  // The new hire joins the pinned agent group immediately.
  await expect(page.getByTestId('sidebar-work-task-item')).toHaveCount(3);
  await expect(
    page.locator('[data-testid="sidebar-work-task-item"][data-agent="true"]')
  ).toHaveCount(2);

  // The agent's replies wear the persona's face (a rounded square image),
  // not the default Libre mark.
  const conversationAvatar = page.getByTestId('work-assistant-avatar').first();
  await expect(conversationAvatar).toHaveAttribute('alt', 'Chief of Staff');
});

test('the Agent tab shows identity, routines, and taught skills', async ({
  page,
}) => {
  const agentTask = {
    ...task('agent-task-1', 'Chief of Staff', 'Inbox triage finished.'),
    isAgent: true,
    personaId: 'persona-1',
    statusBlurb: 'Inbox at zero. 2 replies ready.',
    computerAvailable: true,
  };
  await mockLibreWebUiApi(page, {
    personas: [
      {
        id: 'persona-1',
        name: 'Chief of Staff',
        model: 'llama3.2:3b',
        parameters: { system_prompt: 'Track the inbox.' },
        user_id: 'mock-user',
        created_at: createdAt,
        updated_at: createdAt,
      },
    ],
    workTasks: [agentTask],
  });

  // Specific routes registered after the broad mock take precedence.
  const automations = [
    {
      id: 'routine-1',
      name: 'Morning briefing',
      instructions: 'Summarize the inbox.',
      triggers: [{ kind: 'daily', hour: 8, minute: 0 }],
      notify: 'app',
      status: 'active',
      target: 'work',
      workTaskId: 'agent-task-1',
      createdAt,
      updatedAt: createdAt,
    },
    {
      id: 'routine-2',
      name: 'Unrelated chat digest',
      instructions: 'Digest.',
      triggers: [{ kind: 'daily', hour: 9, minute: 0 }],
      notify: 'app',
      status: 'active',
      target: 'chat',
      createdAt,
      updatedAt: createdAt,
    },
  ];
  const automationCreates: Array<Record<string, unknown>> = [];
  const pauses: string[] = [];
  await page.route(
    /\/api\/automations(?:\/[^/]+\/(?:pause|resume))?$/,
    route => {
      const method = route.request().method();
      const url = new URL(route.request().url());
      if (method === 'GET') {
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({ success: true, data: automations }),
        });
      }
      if (method === 'POST' && url.pathname.endsWith('/api/automations')) {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        automationCreates.push(body);
        const created = {
          ...automations[0],
          ...body,
          id: `routine-${automations.length + 1}`,
        };
        automations.push(created as (typeof automations)[number]);
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({ success: true, data: created }),
        });
      }
      if (method === 'POST' && url.pathname.endsWith('/pause')) {
        const id = url.pathname.split('/').at(-2) as string;
        pauses.push(id);
        const target = automations.find(item => item.id === id);
        if (target) target.status = 'paused';
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({ success: true, data: target }),
        });
      }
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: null }),
      });
    }
  );
  const skillUpdates: Array<{ id: string; enabled: boolean }> = [];
  await page.route(/\/api\/skills(?:\/[^/]+)?$/, route => {
    const method = route.request().method();
    if (method === 'GET') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: [
            {
              id: 'skill-1',
              slug: 'taught-crm-export',
              name: 'CRM export',
              description: 'Taught on the Work Computer: CRM export',
              instructions: '## Steps\n1. Open the CRM.',
              enabled: true,
              version: 3,
              createdAt,
              updatedAt: createdAt,
              ownerUserId: 'mock-user',
            },
            {
              id: 'skill-2',
              slug: 'ordinary-skill',
              name: 'Ordinary skill',
              description: 'Not taught',
              instructions: 'n/a',
              enabled: true,
              version: 1,
              createdAt,
              updatedAt: createdAt,
              ownerUserId: 'mock-user',
            },
          ],
        }),
      });
    }
    if (method === 'PUT') {
      const id = new URL(route.request().url()).pathname.split('/').at(-1);
      const body = route.request().postDataJSON() as { enabled: boolean };
      skillUpdates.push({ id: id as string, enabled: body.enabled });
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: {} }),
      });
    }
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: null }),
    });
  });

  await page.goto('/work/agent-task-1');

  // An agent opens on its identity panel.
  const agentTab = page.getByTestId('work-agent-tab');
  await expect(agentTab).toBeVisible();
  await expect(agentTab).toHaveAttribute('aria-selected', 'true');
  const panel = page.getByTestId('work-agent-panel');
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('work-agent-avatar')).toBeVisible();
  await expect(page.getByTestId('work-agent-blurb')).toHaveText(
    'Inbox at zero. 2 replies ready.'
  );
  await expect(panel.getByText('Persona: Chief of Staff')).toBeVisible();

  // The mini screen tile expands to the full Screen tab.
  await expect(page.getByTestId('work-screen-mini')).toBeVisible();

  // Only the routine bound to this task appears, with a schedule phrase.
  const routines = page.getByTestId('work-agent-routine');
  await expect(routines).toHaveCount(1);
  await expect(routines.first()).toContainText('Morning briefing');
  await expect(routines.first()).toContainText('Daily at');
  await expect(panel.getByText('Unrelated chat digest')).toHaveCount(0);

  // Pause round-trips through the API.
  await page.getByTestId('work-agent-routine-toggle').click();
  await expect.poll(() => pauses).toEqual(['routine-1']);

  // Inline creation is task-bound: no target/policy/model controls, and the
  // payload carries the binding.
  await page.getByTestId('work-agent-add-routine').click();
  const modal = page.getByTestId('automation-modal');
  await expect(modal).toBeVisible();
  await expect(page.getByTestId('automation-task-bound-note')).toBeVisible();
  await expect(page.getByTestId('automation-target')).toBeHidden();
  await page.getByTestId('automation-name').fill('Evening wrap-up');
  await page
    .getByTestId('automation-instructions')
    .fill('Write the wrap-up note.');
  await page.getByTestId('automation-save').click();
  await expect(modal).toHaveCount(0);
  expect(automationCreates).toHaveLength(1);
  expect(automationCreates[0]).toMatchObject({
    name: 'Evening wrap-up',
    target: 'work',
    workTaskId: 'agent-task-1',
  });
  expect(automationCreates[0].workPolicyId).toBeUndefined();
  expect(automationCreates[0].model).toBeUndefined();
  await expect(page.getByTestId('work-agent-routine')).toHaveCount(2);

  // Only taught skills list, and the toggle persists through the API.
  const skills = page.getByTestId('work-agent-skill');
  await expect(skills).toHaveCount(1);
  await expect(skills.first()).toContainText('CRM export');
  await expect(panel.getByText('Ordinary skill')).toHaveCount(0);
  await skills.first().getByRole('switch').click();
  await expect
    .poll(() => skillUpdates)
    .toEqual([{ id: 'skill-1', enabled: false }]);

  // Expanding the mini screen lands on the full Screen tab.
  await page.getByTestId('work-screen-mini-expand').click();
  await expect(page.getByTestId('work-screen-tab')).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(page.getByTestId('work-screen')).toBeVisible();
});

test('clears a selected persona removed by a later model refresh', async ({
  page,
}) => {
  const personas = [
    {
      id: 'persona-1',
      name: 'Chief of Staff',
      description: 'Keeps the inbox at zero.',
      model: 'llama3.2:3b',
      parameters: { system_prompt: 'Track the inbox.' },
      user_id: 'mock-user',
      created_at: createdAt,
      updated_at: createdAt,
    },
    {
      id: 'persona-2',
      name: 'Researcher',
      description: 'Compiles research notes.',
      model: 'llama3.2:3b',
      parameters: { system_prompt: 'Research carefully.' },
      user_id: 'mock-user',
      created_at: createdAt,
      updated_at: createdAt,
    },
  ];
  await mockLibreWebUiApi(page, { personas });
  await page.goto('/work');

  const personaSelect = page.getByTestId('work-persona');
  await personaSelect.selectOption('persona-1');
  await expect(personaSelect).toHaveValue('persona-1');

  personas.splice(0, 1);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('libre:models-changed'));
  });

  await expect(personaSelect).toHaveValue('');
  await expect(personaSelect.locator('option')).toHaveText([
    'No persona (one-off task)',
    'Researcher',
  ]);
});

test('an agent shows an unread dot until its task is opened', async ({
  page,
}) => {
  const unreadAgent = {
    ...task('agent-unread', 'Chief of Staff', 'Inbox triage finished.'),
    isAgent: true,
    statusBlurb: 'Inbox at zero.',
    // A run finished after the owner last looked.
    lastSeenAt: createdAt - 60_000,
  };
  const readAgent = {
    ...task('agent-read', 'Researcher', 'Notes compiled.'),
    isAgent: true,
    statusBlurb: 'Notes compiled.',
    lastSeenAt: createdAt + 60_000,
  };
  const mock = await mockLibreWebUiApi(page, {
    workTasks: [unreadAgent, readAgent],
  });

  await page.goto('/work');
  const dots = page.getByTestId('sidebar-work-agent-unread');
  await expect(dots).toHaveCount(1);
  const unreadRow = page.locator(
    '[data-testid="sidebar-work-task-item"][data-task-id="agent-unread"]'
  );
  await expect(
    unreadRow.getByTestId('sidebar-work-agent-unread')
  ).toBeVisible();

  // Opening the task marks it seen and clears the dot.
  await unreadRow.click();
  await expect(page).toHaveURL(/\/work\/agent-unread$/);
  await expect(dots).toHaveCount(0);
  await expect.poll(() => mock.workTaskSeenRequests).toContain('agent-unread');
});

test('conversation file chips open the written file in the workspace', async ({
  page,
}) => {
  const fileContentRequests: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    const match = url.pathname.match(/\/work\/tasks\/([^/]+)\/file$/);
    if (request.method() !== 'GET' || !match) return;
    fileContentRequests.push(
      `${decodeURIComponent(match[1])}:${url.searchParams.get('path') ?? ''}`
    );
  });
  const settleRouteEffects = async () => {
    await page.evaluate(
      () =>
        new Promise<void>(resolve => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => resolve());
          });
        })
    );
    await page.waitForLoadState('networkidle');
  };
  const chipTask = task('chip-task', 'Landing page', 'The page is written.');
  const otherTask = task(
    'other-chip-task',
    'Other landing page',
    'No file has been opened here.'
  );
  chipTask.messages.splice(
    1,
    0,
    {
      id: 'chip-call',
      taskId: 'chip-task',
      runId: 'chip-task-run',
      role: 'tool' as const,
      kind: 'tool_call' as const,
      content: 'Calling write_file',
      metadata: {
        name: 'write_file',
        toolCallId: 'call-write',
        path: 'src/index.html',
      },
      createdAt: createdAt + 1,
    } as (typeof chipTask.messages)[number],
    {
      id: 'chip-result',
      taskId: 'chip-task',
      runId: 'chip-task-run',
      role: 'tool' as const,
      kind: 'tool_result' as const,
      content: 'Wrote src/index.html',
      metadata: { name: 'write_file', toolCallId: 'call-write' },
      createdAt: createdAt + 2,
    } as (typeof chipTask.messages)[number],
    {
      id: 'chip-read-call',
      taskId: 'chip-task',
      runId: 'chip-task-run',
      role: 'tool' as const,
      kind: 'tool_call' as const,
      content: 'Calling read_file',
      metadata: {
        name: 'read_file',
        toolCallId: 'call-read',
        path: 'package.json',
      },
      createdAt: createdAt + 3,
    } as (typeof chipTask.messages)[number]
  );
  await mockLibreWebUiApi(page, {
    workTasks: [chipTask, otherTask],
    workFiles: {
      'chip-task': [
        {
          path: 'src/index.html',
          name: 'index.html',
          type: 'file',
          size: 20,
          modifiedAt: createdAt,
        },
      ],
      'other-chip-task': [
        {
          path: 'src/index.html',
          name: 'index.html',
          type: 'file',
          size: 22,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'chip-task:src/index.html': '<main>calm city</main>',
      'other-chip-task:src/index.html': '<main>other city</main>',
    },
  });

  await page.goto('/work/chip-task');

  // Only the mutating tool produces a chip; the read does not.
  const chips = page.getByTestId('work-file-chip');
  await expect(chips).toHaveCount(1);
  await expect(chips.first()).toContainText('index.html');
  await expect(chips.first()).toHaveAttribute('data-path', 'src/index.html');

  // Clicking lands on the Files tab with the file open in the editor.
  await chips.first().click();
  await expect(page.getByTestId('work-files-tab')).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(page.getByTestId('work-file-editor')).toHaveValue(
    '<main>calm city</main>'
  );
  await expect
    .poll(() => fileContentRequests)
    .toEqual(['chip-task:src/index.html']);

  // The request belongs to the route visit where the chip was clicked. A
  // pushed navigation to a task with the same path must not open its file.
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByTestId('command-palette-input').fill('Other landing page');
  await page
    .getByTestId('command-palette')
    .getByRole('option', { name: /Other landing page/ })
    .click();
  await expect(page).toHaveURL(/\/work\/other-chip-task$/);
  await expect(page.getByText('No file has been opened here.')).toBeVisible();
  await settleRouteEffects();
  expect(fileContentRequests).toEqual(['chip-task:src/index.html']);
  await expect(page.getByTestId('work-file-editor')).toHaveCount(0);

  // Browser Back restores the original history entry and its location key;
  // the request must nevertheless stay consumed until another chip click.
  await page.goBack();
  await expect(page).toHaveURL(/\/work\/chip-task$/);
  await expect(page.getByText('The page is written.')).toBeVisible();
  await settleRouteEffects();
  expect(fileContentRequests).toEqual(['chip-task:src/index.html']);
  await expect(page.getByTestId('work-file-editor')).toHaveCount(0);
});

test('the Work composer takes dictation through the speech API', async ({
  page,
}) => {
  // A deterministic fake recognizer: emits one transcript after start.
  await page.addInitScript(() => {
    class FakeRecognition {
      lang = '';
      continuous = false;
      interimResults = false;
      onresult:
        | ((event: {
            results: ArrayLike<ArrayLike<{ transcript: string }>>;
          }) => void)
        | null = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      start() {
        setTimeout(() => {
          this.onresult?.({
            results: [[{ transcript: 'build a calm garden page' }]],
          });
        }, 50);
      }
      stop() {
        this.onend?.();
      }
    }
    (window as unknown as { SpeechRecognition: unknown }).SpeechRecognition =
      FakeRecognition;
  });
  await mockLibreWebUiApi(page, {});

  await page.goto('/work');
  const mic = page.getByTestId('work-voice-input');
  await expect(mic).toBeVisible();
  await expect(mic).toHaveAttribute('aria-pressed', 'false');

  await mic.click();
  await expect(mic).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('work-composer-input')).toHaveValue(
    'build a calm garden page'
  );

  // Stopping returns the button to idle and keeps the dictated text.
  await mic.click();
  await expect(mic).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('work-composer-input')).toHaveValue(
    'build a calm garden page'
  );
});

test('shows a readable LTR model name without changing its identifier', async ({
  page,
}) => {
  const modelName = 'hf.co/prism-ml/Ternary-Bonsai-27B';
  await mockLibreWebUiApi(page, {
    models: [
      {
        name: modelName,
        size: 0,
        digest: 'ternary-bonsai-e2e',
        modified_at: new Date(createdAt).toISOString(),
        details: {
          format: 'gguf',
          family: 'ternary',
          families: ['ternary'],
          parameter_size: '27B',
          quantization_level: 'Q4_K_M',
        },
      },
    ],
  });

  await page.goto('/work');

  const selector = page.getByTestId('work-model-select');
  await expect(selector).toHaveAttribute('dir', 'ltr');
  await expect(selector).toHaveValue(
    'ollama:hf.co%2Fprism-ml%2FTernary-Bonsai-27B'
  );
  await expect(selector.locator('option')).toHaveText(['Ternary Bonsai 27B']);

  const trigger = page.getByTestId('work-model-selector-trigger');
  await expect(trigger).toContainText('Ternary Bonsai 27B');
  await expect(trigger).toHaveAttribute('title', modelName);
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(
    page.getByRole('dialog', { name: 'Select a model' })
  ).toBeVisible();
  const modelOption = page.locator(
    '[data-testid="model-selector-option"][data-model-value="ollama:hf.co%2Fprism-ml%2FTernary-Bonsai-27B"]'
  );
  await expect(modelOption).toContainText('Ternary Bonsai 27B');
  await expect(modelOption).toHaveAttribute('aria-pressed', 'true');
  await modelOption.press('Enter');
  await expect(
    page.getByRole('dialog', { name: 'Select a model' })
  ).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('shows the complete live Ollama catalogue in the shared selector', async ({
  page,
}) => {
  const libraryModels = Array.from({ length: 75 }, (_, index) => ({
    name: `catalogue-model-${index + 1}`,
    description: `Ollama catalogue model ${index + 1}`,
    category:
      index % 3 === 0 ? 'general' : index % 3 === 1 ? 'coding' : 'reasoning',
    sizes: ['7b'],
    pulls: `${index + 1}K`,
    tags: ['tools'],
  }));
  await mockLibreWebUiApi(page, { libraryModels });

  await page.goto('/work');
  await page.getByTestId('work-model-selector-trigger').click();
  await page.getByRole('button', { name: 'Ollama' }).click();

  await expect(
    page.getByText('catalogue-model-75', { exact: true })
  ).toHaveCount(1);
  await expect(
    page.getByRole('button', { name: 'General', exact: true })
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Coding', exact: true })
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Reasoning', exact: true })
  ).toBeVisible();
});

test('offers cloud models and remembers remote disclosure dismissal', async ({
  page,
}) => {
  const model = (
    name: string,
    options: {
      isPlugin?: boolean;
      pluginId?: string;
      pluginName?: string;
    } = {}
  ) => ({
    name,
    size: 0,
    digest: '',
    modified_at: new Date(createdAt).toISOString(),
    details: {
      format: '',
      family: '',
      families: [],
      parameter_size: '',
      quantization_level: '',
    },
    ...options,
  });
  const mock = await mockLibreWebUiApi(page, {
    models: [
      model('llama3.2:3b'),
      model('glm5.2:cloud'),
      model('gpt-5.4'),
      model('gpt-5.4', {
        isPlugin: true,
        pluginId: 'openai',
        pluginName: 'OpenAI GPT',
      }),
      model('nomic-embed-text'),
    ],
    workCapabilities: {
      available: true,
      runtime: 'docker',
      image: 'node:test',
      runtimeAvailable: true,
      ollamaAvailable: false,
      pluginAvailable: true,
      runtimeImage: 'node:test',
      limits: {
        maxRounds: 48,
        commandTimeoutMs: 120_000,
        maxOutputChars: 50_000,
      },
    },
  });

  await page.goto('/work');

  await expect(page.getByTestId('work-runtime-status')).toContainText(
    'Runtime ready'
  );
  await expect(
    page.getByTestId('work-provider-disclosure-popover')
  ).toHaveCount(0);
  const selector = page.getByTestId('work-model-select');
  await expect(selector.locator('option')).toHaveText([
    'llama3.2:3b',
    'glm5.2:cloud',
    'gpt-5.4',
    'GPT 5.4',
  ]);
  const optionValues = await selector
    .locator('option')
    .evaluateAll(options =>
      options.map(option => (option as HTMLOptionElement).value)
    );
  expect(new Set(optionValues).size).toBe(optionValues.length);

  const selectorTrigger = page.getByTestId('work-model-selector-trigger');
  await selectorTrigger.click();
  const pluginOption = page.locator(
    '[data-testid="model-selector-option"][data-model-value="plugin:openai:gpt-5.4"]'
  );
  await expect(pluginOption).toHaveCount(1);
  await expect(pluginOption).toContainText('GPT 5.4');
  await pluginOption.click();
  await expect(selector).toHaveValue('plugin:openai:gpt-5.4');
  const disclosure = page.getByTestId('work-provider-disclosure-popover');
  await expect(disclosure).toBeVisible();
  await expect(disclosure).toContainText(
    'Conversation and tool output are sent'
  );
  await expect(page.getByTestId('work-provider-disclosure-accent')).toHaveCSS(
    'color',
    'rgb(255, 123, 82)'
  );

  const dismissButton = page.getByTestId('work-provider-disclosure-dismiss');
  await expect(dismissButton).toHaveCSS(
    'background-color',
    'rgb(255, 123, 82)'
  );
  const preferenceSaved = page.waitForResponse(
    response =>
      new URL(response.url()).pathname === '/api/preferences' &&
      response.request().method() === 'PUT'
  );
  await dismissButton.click();
  expect((await preferenceSaved).ok()).toBe(true);
  await expect(disclosure).toHaveCount(0);
  await expect(selectorTrigger).toBeFocused();
  expect(mock.preferenceUpdateRequests).toEqual([
    {
      workRemoteProviderDisclosureDismissed: true,
    },
  ]);

  await page.reload();
  await expect(page.getByTestId('work-runtime-status')).toContainText(
    'Runtime ready'
  );
  await page.getByTestId('work-model-selector-trigger').click();
  await page
    .locator(
      '[data-testid="model-selector-option"][data-model-value="plugin:openai:gpt-5.4"]'
    )
    .click();
  // Model selection and animation-frame focus restoration finish after the
  // menu closes. Let both settle before filling the composer.
  await expect(selector).toHaveValue('plugin:openai:gpt-5.4');
  await expect(selectorTrigger).toBeFocused();
  await expect(
    page.getByTestId('work-provider-disclosure-popover')
  ).toHaveCount(0);

  const composer = page.getByTestId('work-composer-input');
  await composer.fill('Build with the plugin');
  await expect(composer).toHaveValue('Build with the plugin');
  const taskCreated = page.waitForResponse(
    response =>
      new URL(response.url()).pathname === '/api/work/tasks' &&
      response.request().method() === 'POST'
  );
  await page.getByTestId('work-submit-button').click();
  expect((await taskCreated).ok()).toBe(true);

  expect(mock.workTaskCreateRequests).toEqual([
    {
      message: 'Build with the plugin',
      model: 'gpt-5.4',
      providerType: 'plugin',
      providerId: 'openai',
      networkEnabled: true,
    },
  ]);
});

test('keeps an in-flight remote disclosure dismissal scoped to its user', async ({
  page,
}) => {
  const systemInfo = {
    requiresAuth: true,
    hasUsers: true,
    userCount: 2,
    version: '0.10.0-e2e',
    turnstile: { enabled: false },
  };
  const mock = await mockLibreWebUiApi(page, {
    systemInfo,
    authUsers: [
      {
        id: 'user-alice',
        username: 'alice',
        email: 'alice@example.test',
        role: 'admin',
        token: 'alice-token',
      },
      {
        id: 'user-bob',
        username: 'bob',
        email: 'bob@example.test',
        role: 'admin',
        token: 'bob-token',
      },
    ],
    models: [
      {
        name: 'glm5.2:cloud',
        size: 0,
        digest: '',
        modified_at: new Date(createdAt).toISOString(),
        details: {
          format: '',
          family: '',
          families: [],
          parameter_size: '',
          quantization_level: '',
        },
      },
    ],
    deferPreferenceUpdates: true,
  });

  const login = async (username: string) => {
    await page.getByLabel('Username').fill(username);
    await page.getByLabel('Password').fill('password');
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === '/');
  };
  const logout = async (username: string) => {
    await page.getByText(username, { exact: true }).click();
    await page.getByRole('button', { name: 'Log out' }).click();
    await expect(page).toHaveURL(/\/login$/);
  };

  await page.goto('/login');
  await login('alice');
  await page.getByTestId('sidebar-work-button').click();
  await expect(page).toHaveURL(/\/work$/);

  const disclosure = page.getByTestId('work-provider-disclosure-popover');
  await expect(disclosure).toBeVisible();

  const preferenceResponse = page.waitForResponse(
    response =>
      response.request().method() === 'PUT' &&
      new URL(response.url()).pathname === '/api/preferences'
  );
  await page.getByTestId('work-provider-disclosure-dismiss').click();
  await expect.poll(() => mock.preferenceUpdateRequests.length).toBe(1);
  expect(mock.preferenceUpdateUserIds).toEqual(['user-alice']);

  await logout('alice');
  await login('bob');
  await page.getByTestId('sidebar-work-button').click();
  await expect(page).toHaveURL(/\/work$/);
  await expect(disclosure).toBeVisible();

  mock.releasePreferenceUpdates();
  await preferenceResponse;

  await expect(disclosure).toBeVisible();
  await page.reload();
  await expect(disclosure).toBeVisible();

  await logout('bob');
  await login('alice');
  await page.getByTestId('sidebar-work-button').click();
  await expect(page).toHaveURL(/\/work$/);
  await expect(disclosure).toHaveCount(0);
});

test('keeps the remote disclosure open when saving dismissal fails', async ({
  page,
}) => {
  const mock = await mockLibreWebUiApi(page, {
    models: [
      {
        name: 'glm5.2:cloud',
        size: 0,
        digest: '',
        modified_at: new Date(createdAt).toISOString(),
        details: {
          format: '',
          family: '',
          families: [],
          parameter_size: '',
          quantization_level: '',
        },
      },
    ],
    preferenceUpdateFailures: 1,
  });

  await page.goto('/work');

  const disclosure = page.getByTestId('work-provider-disclosure-popover');
  await expect(disclosure).toBeVisible();
  await page.getByTestId('work-provider-disclosure-dismiss').click();

  await expect(disclosure).toBeVisible();
  await expect(
    page.getByText('Could not save the remote provider preference.')
  ).toBeVisible();
  expect(mock.preferenceUpdateRequests).toEqual([
    {
      workRemoteProviderDisclosureDismissed: true,
    },
  ]);
  await expect(
    page.getByTestId('work-provider-disclosure-dismiss')
  ).toBeEnabled();
});

test('loads plugin Work models when Ollama is offline', async ({ page }) => {
  await mockLibreWebUiApi(page, {
    ollamaHealthy: false,
    plugins: [
      {
        id: 'cloud-only',
        name: 'Cloud only',
        type: 'completion',
        endpoint: 'https://provider.example.invalid/v1/chat/completions',
        auth: {
          header: 'Authorization',
          prefix: 'Bearer ',
          key_env: 'CLOUD_ONLY_API_KEY',
        },
        model_map: ['remote-tools-model'],
        active: true,
      },
    ],
    workCapabilities: {
      available: true,
      runtime: 'docker',
      image: 'node:test',
      runtimeAvailable: true,
      ollamaAvailable: false,
      pluginAvailable: true,
      runtimeImage: 'node:test',
      limits: {
        maxRounds: 48,
        commandTimeoutMs: 120_000,
        maxOutputChars: 50_000,
      },
    },
  });

  await page.goto('/work');

  await expect(page.getByTestId('work-runtime-status')).toContainText(
    'Runtime ready'
  );
  await expect(page.getByTestId('work-model-select')).toHaveValue(
    'plugin:cloud-only:remote-tools-model'
  );
  await expect(
    page
      .getByTestId('work-model-select')
      .locator('option', { hasText: 'Remote Tools Model' })
  ).toHaveCount(1);
  await expect(page.getByTestId('work-model-selector-trigger')).toContainText(
    'Remote Tools Model'
  );
  await expect(page.getByTestId('work-submit-button')).toBeDisabled();
});

test('reopens each task with its own conversation and filesystem', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem('auth-token', 'e2e-token');
  });
  const taskA = task(
    'workspace-a',
    'Garden planner',
    'Only workspace A contains the garden plan.'
  );
  const taskB = task(
    'workspace-b',
    'Transit planner',
    'Only workspace B contains the transit plan.'
  );

  const mock = await mockLibreWebUiApi(page, {
    systemInfo: {
      requiresAuth: true,
      hasUsers: true,
      userCount: 1,
      version: '0.10.0-e2e',
      turnstile: { enabled: false },
    },
    workTasks: [taskB, taskA],
    workTaskListDelaysMs: [350],
    workTaskDetailUpdates: {
      'workspace-a': {
        title: 'Garden planner refreshed',
        updatedAt: createdAt + 100,
      },
    },
    workFiles: {
      'workspace-a': [
        {
          path: 'plan.txt',
          name: 'plan.txt',
          type: 'file',
          size: 13,
          modifiedAt: createdAt,
        },
      ],
      'workspace-b': [
        {
          path: 'plan.txt',
          name: 'plan.txt',
          type: 'file',
          size: 14,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'workspace-a:plan.txt': 'garden-only-a',
      'workspace-b:plan.txt': 'transit-only-b',
    },
  });

  await page.goto('/work/workspace-a');
  const sidebar = page.getByTestId('sidebar');
  const workTaskList = sidebar.getByTestId('sidebar-work-task-list');
  await expect(
    sidebar.getByTestId('sidebar-session-scroll-region')
  ).toHaveCount(0);
  await expect(page.getByTestId('work-task-rail')).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Open Work tasks' })
  ).toHaveCount(0);
  await expect(workTaskList).toBeVisible();
  await expect(workTaskList.getByTestId('sidebar-work-task-item')).toHaveCount(
    2
  );
  await expect(page.getByLabel('Task title')).toHaveValue(
    'Garden planner refreshed'
  );
  await expect(
    workTaskList
      .getByTestId('sidebar-work-task-item')
      .filter({ hasText: 'Garden planner' })
  ).toHaveAttribute('aria-current', 'page');
  await expect(
    page.getByText('Only workspace A contains the garden plan.')
  ).toBeVisible();
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'plan.txt' })
    .click();
  await expect(page.getByTestId('work-file-editor')).toHaveValue(
    'garden-only-a'
  );
  await page
    .getByTestId('work-composer-input')
    .fill('Unsent prompt for workspace A');

  await page
    .getByTestId('sidebar-work-task-item')
    .filter({ hasText: 'Transit planner' })
    .click();
  await expect(page).toHaveURL(/\/work\/workspace-b$/);
  await expect(page.getByTestId('work-composer-input')).toHaveValue('');
  await expect(
    page.getByText('Only workspace B contains the transit plan.')
  ).toBeVisible();
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'plan.txt' })
    .click();
  await expect(page.getByTestId('work-file-editor')).toHaveValue(
    'transit-only-b'
  );

  await page
    .getByTestId('sidebar-work-task-item')
    .filter({ hasText: 'Garden planner' })
    .click();
  await expect(page.getByTestId('work-file-item')).toContainText('plan.txt');
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'plan.txt' })
    .click();
  await expect(page.getByTestId('work-file-editor')).toHaveValue(
    'garden-only-a'
  );
  expect(mock.workTaskDetailRequests).toEqual(
    expect.arrayContaining(['workspace-a', 'workspace-b'])
  );
});

test('keeps task positions stable and uses the requested status palette', async ({
  page,
}) => {
  const statuses = [
    {
      raw: 'idle' as const,
      label: 'Idle',
      color: 'rgb(255, 255, 255)',
    },
    {
      raw: 'preparing' as const,
      label: 'Thinking',
      color: 'rgb(48, 121, 255)',
    },
    {
      raw: 'running' as const,
      label: 'Thinking',
      color: 'rgb(48, 121, 255)',
    },
    {
      raw: 'completed' as const,
      label: 'Complete',
      color: 'rgb(76, 212, 117)',
    },
    {
      raw: 'cancelled' as const,
      label: 'Needs input',
      color: 'rgb(255, 204, 0)',
    },
    {
      raw: 'failed' as const,
      label: 'Error',
      color: 'rgb(255, 61, 129)',
    },
  ];
  const statusTasks = statuses.map(status => ({
    ...task(
      `status-${status.raw}`,
      `${status.label} task`,
      `${status.label} response`
    ),
    status: status.raw,
  }));
  await mockLibreWebUiApi(page, {
    workTasks: statusTasks,
  });

  await page.goto('/work/status-idle');

  const list = page.getByTestId('sidebar-work-task-list');
  const taskIds = async () =>
    list
      .getByTestId('sidebar-work-task-item')
      .evaluateAll(items =>
        items.map(item => item.getAttribute('data-task-id'))
      );
  await expect(list.getByTestId('sidebar-work-task-item')).toHaveCount(
    statuses.length
  );
  const initialOrder = await taskIds();

  for (const expected of statuses) {
    const row = list.locator(
      `[data-testid="sidebar-work-task-item"][data-task-id="status-${expected.raw}"]`
    );
    const sidebarIndicator = row.getByTestId('sidebar-work-task-status');
    await expect(sidebarIndicator).toHaveCSS(
      'background-color',
      expected.color
    );
    await expect(sidebarIndicator).toHaveAttribute(
      'data-status-label',
      expected.label
    );

    await row.click();
    await expect(page).toHaveURL(new RegExp(`/work/status-${expected.raw}$`));
    await expect(page.getByTestId('work-status')).toContainText(expected.label);
    await expect(page.getByTestId('work-status-indicator')).toHaveCSS(
      'background-color',
      expected.color
    );
    expect(await taskIds()).toEqual(initialOrder);
  }
});

test('keeps an inactive task deleted when an older poll finishes', async ({
  page,
}) => {
  const activeTask = {
    ...task('active-workspace', 'Active planner', 'Active task response'),
    status: 'running' as const,
  };
  const inactiveTask = task(
    'inactive-workspace',
    'Inactive planner',
    'Inactive task response'
  );
  const mock = await mockLibreWebUiApi(page, {
    workTasks: [inactiveTask, activeTask],
    workTaskListDelaysMs: [0, 1_200],
  });

  await page.goto('/work/active-workspace');
  const inactiveRow = page
    .getByTestId('sidebar-work-task-item')
    .filter({ hasText: inactiveTask.title });
  await expect(inactiveRow).toBeVisible();
  await expect
    .poll(() => mock.workTaskListRequests.length, { timeout: 3_000 })
    .toBeGreaterThanOrEqual(2);

  page.once('dialog', dialog => void dialog.accept());
  await inactiveRow.hover();
  await inactiveRow.getByTestId('sidebar-work-task-actions').click();
  await page.getByTestId('sidebar-work-task-delete').click();

  await expect(inactiveRow).toHaveCount(0);
  expect(mock.workTaskDeleteRequests).toEqual(['inactive-workspace']);
  await page.waitForTimeout(1_300);
  await expect(inactiveRow).toHaveCount(0);
});

test('deletes the selected sidebar task directly without a second dirty prompt', async ({
  page,
}) => {
  const selectedTask = task(
    'selected-delete-workspace',
    'Delete this workspace',
    'The editable file is ready.'
  );
  const mock = await mockLibreWebUiApi(page, {
    workTasks: [selectedTask],
    workFiles: {
      'selected-delete-workspace': [
        {
          path: 'draft.txt',
          name: 'draft.txt',
          type: 'file',
          size: 5,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'selected-delete-workspace:draft.txt': 'saved',
    },
  });

  await page.goto('/work/selected-delete-workspace');
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'draft.txt' })
    .click();
  await page.getByTestId('work-file-editor').fill('unsaved');

  const selectedRow = page.locator(
    '[data-testid="sidebar-work-task-item"][data-task-id="selected-delete-workspace"]'
  );
  await selectedRow.hover();
  await selectedRow.getByTestId('sidebar-work-task-actions').click();
  const deleteButton = page.getByTestId('sidebar-work-task-delete');
  await expect(deleteButton).toBeVisible();

  const dialogs: string[] = [];
  page.on('dialog', dialog => {
    dialogs.push(dialog.message());
    void dialog.accept();
  });
  await deleteButton.click();

  await expect(page).toHaveURL(/\/work$/);
  await expect(
    page.getByRole('heading', { name: 'What would you like to work on?' })
  ).toBeVisible();
  expect(dialogs).toHaveLength(1);
  expect(dialogs[0]).toContain(
    'Delete “Delete this workspace” and its workspace permanently?'
  );
  expect(mock.workTaskDeleteRequests).toEqual(['selected-delete-workspace']);
});

test('surfaces an initial list failure after a later silent poll fails', async ({
  page,
}) => {
  const activeTask = {
    ...task('list-error-workspace', 'List error task', 'Task detail loaded'),
    status: 'running' as const,
  };
  await mockLibreWebUiApi(page, {
    workTasks: [activeTask],
    workTaskListDelaysMs: [1_500, 1_500, 700, 700],
    workTaskListFailures: [
      'Initial Work task list failed',
      'Initial Work task list failed',
      'Silent Work task poll failed',
      'Silent Work task poll failed',
    ],
  });

  await page.goto('/work/list-error-workspace');

  await expect(page.getByText('Task detail loaded')).toBeVisible();
  await expect(page.getByTestId('work-error-banner')).toContainText(
    'Initial Work task list failed',
    { timeout: 3_000 }
  );
  // No toast covers a list failure, so the banner's text is announced.
  await expect(page.getByTestId('live-announcer-assertive')).toHaveText(
    'Initial Work task list failed'
  );
});

test('loads bounded Work history pages without polling full task details', async ({
  page,
}) => {
  const historyTask = {
    ...task(
      'history-workspace',
      'Long-running history',
      'Placeholder response'
    ),
    messages: Array.from({ length: 205 }, (_, messageIndex) => ({
      id: `history-${messageIndex}`,
      taskId: 'history-workspace',
      runId: 'history-run',
      messageIndex,
      role: 'assistant' as const,
      kind: 'message' as const,
      content: `History entry ${String(messageIndex).padStart(3, '0')}`,
      createdAt: createdAt + messageIndex,
    })),
  };
  const mock = await mockLibreWebUiApi(page, {
    workTasks: [historyTask],
  });

  await page.goto('/work/history-workspace');

  await expect(page.getByText('History entry 005')).toHaveCount(1);
  await expect(page.getByText('History entry 004')).toHaveCount(0);
  await expect(page.getByTestId('work-load-older-messages')).toBeVisible();

  await page.getByTestId('work-load-older-messages').click();

  await expect(page.getByText('History entry 000')).toHaveCount(1);
  await expect(page.getByTestId('work-load-older-messages')).toHaveCount(0);
  expect(mock.workMessagePageRequests).toEqual([
    {
      taskId: 'history-workspace',
      before: 5,
      limit: 200,
    },
  ]);
});

test('polls active task summaries and refreshes detail once at completion', async ({
  page,
}) => {
  const runningTask = {
    ...task('summary-poll-workspace', 'Summary polling', 'Earlier result'),
    status: 'running' as const,
    activeRun: {
      id: 'summary-poll-run',
      taskId: 'summary-poll-workspace',
      model: 'llama3.2:3b',
      status: 'running' as const,
      createdAt,
      startedAt: createdAt,
    },
  };
  const mock = await mockLibreWebUiApi(page, {
    workTasks: [runningTask],
    workTaskTransition: {
      taskId: 'summary-poll-workspace',
      status: 'completed',
      afterListRequests: Number.MAX_SAFE_INTEGER,
      messages: [
        {
          id: 'terminal-detail-message',
          taskId: 'summary-poll-workspace',
          runId: 'summary-poll-run',
          role: 'assistant',
          kind: 'message',
          content: 'Loaded only after the summary reported completion.',
          createdAt: createdAt + 2,
        },
      ],
    },
  });

  await page.goto('/work/summary-poll-workspace');
  await expect
    .poll(() => mock.workTaskDetailRequests.length)
    .toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(200);
  const initialDetailRequests = mock.workTaskDetailRequests.length;
  mock.applyWorkTaskTransition();

  await expect(
    page.getByText('Loaded only after the summary reported completion.')
  ).toBeVisible({ timeout: 5000 });
  expect(mock.workTaskListRequests.length).toBeGreaterThanOrEqual(2);
  expect(mock.workTaskDetailRequests.length).toBeGreaterThan(
    initialDetailRequests
  );
  const terminalDetailRequests = mock.workTaskDetailRequests.length;

  await page.waitForTimeout(1300);
  expect(mock.workTaskDetailRequests).toHaveLength(terminalDetailRequests);
});

test('renders live reasoning, tokens, skills, and tool activity from the Work event stream', async ({
  page,
}) => {
  const liveTask = {
    ...task(
      'live-stream-workspace',
      'Live workspace',
      'An earlier result remains in history.'
    ),
    status: 'running' as const,
    messages: [
      ...task(
        'live-stream-workspace',
        'Live workspace',
        'An earlier result remains in history.'
      ).messages,
      {
        id: 'persisted-provider-reasoning',
        taskId: 'live-stream-workspace',
        runId: 'earlier-run',
        role: 'assistant' as const,
        kind: 'reasoning' as const,
        content: 'Persisted provider reasoning.',
        createdAt: createdAt + 2,
      },
      {
        id: 'persisted-live-tool-call',
        taskId: 'live-stream-workspace',
        runId: 'live-stream-run',
        role: 'assistant' as const,
        kind: 'tool_call' as const,
        content: 'Calling read_file',
        metadata: {
          name: 'read_file',
          toolCallId: 'call-read',
          path: 'package.json',
        },
        createdAt: createdAt + 3,
      },
      {
        id: 'persisted-live-tool-result',
        taskId: 'live-stream-workspace',
        runId: 'live-stream-run',
        role: 'tool' as const,
        kind: 'tool_result' as const,
        content: '{"name":"calm-city"}',
        metadata: {
          name: 'read_file',
          toolCallId: 'call-read',
        },
        createdAt: createdAt + 4,
      },
    ],
    activeRun: {
      id: 'live-stream-run',
      taskId: 'live-stream-workspace',
      model: 'llama3.2:3b',
      providerType: 'ollama' as const,
      status: 'running' as const,
      createdAt,
      startedAt: createdAt,
    },
  };
  await mockLibreWebUiApi(page, {
    workTasks: [liveTask],
  });

  await page.route(
    '**/api/work/tasks/live-stream-workspace/runs/live-stream-run/events?**',
    async route => {
      const after = Number(
        new URL(route.request().url()).searchParams.get('after')
      );
      const events = [
        {
          id: 1,
          type: 'run_state',
          taskId: liveTask.id,
          runId: 'live-stream-run',
          timestamp: createdAt + 10,
          data: {
            status: 'running',
            phase: 'thinking',
            round: 1,
            roundLimit: 48,
          },
        },
        {
          id: 2,
          type: 'skill_loaded',
          taskId: liveTask.id,
          runId: 'live-stream-run',
          timestamp: createdAt + 11,
          data: {
            id: 'web-app',
            name: 'Web app workflow',
            description:
              'Inspect, implement, and verify a browser application.',
          },
        },
        {
          id: 3,
          type: 'reasoning_delta',
          taskId: liveTask.id,
          runId: 'live-stream-run',
          timestamp: createdAt + 12,
          data: {
            delta: 'I will inspect the project structure.',
            total: 'I will inspect the project structure.',
          },
        },
        {
          id: 4,
          type: 'tool_call',
          taskId: liveTask.id,
          runId: 'live-stream-run',
          timestamp: createdAt + 13,
          data: {
            toolCallId: 'call-read',
            name: 'read_file',
            arguments: { path: 'package.json' },
          },
        },
        {
          id: 5,
          type: 'tool_result',
          taskId: liveTask.id,
          runId: 'live-stream-run',
          timestamp: createdAt + 14,
          data: {
            toolCallId: 'call-read',
            name: 'read_file',
            content: '{"name":"calm-city"}',
          },
        },
        {
          id: 6,
          type: 'assistant_delta',
          taskId: liveTask.id,
          runId: 'live-stream-run',
          timestamp: createdAt + 15,
          data: {
            delta: 'I am building the calm city now.',
            total: 'I am building the calm city now.',
          },
        },
      ];
      const snapshot = {
        id: Math.max(0, after),
        type: 'snapshot',
        taskId: liveTask.id,
        runId: 'live-stream-run',
        timestamp: createdAt + 9,
        data: {
          task: {
            ...liveTask,
            messages: liveTask.messages.map((message, messageIndex) => ({
              ...message,
              messageIndex,
            })),
            hasMoreMessages: false,
          },
        },
      };
      const body = [snapshot, ...events.filter(event => event.id > after)]
        .map(
          event =>
            `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(
              event
            )}\n\n`
        )
        .join('');
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        },
        body,
      });
    }
  );

  await page.goto('/work/live-stream-workspace');

  const liveRun = page.getByTestId('work-live-run').first();
  await expect(liveRun).toBeVisible();
  const liveRunMessage = page.getByTestId('work-live-run-message');
  // The avatar is the drawn mark, not text; its accessible name carries the
  // product name, as asserted for the conversation avatar above.
  await expect(
    liveRunMessage.getByTestId('work-assistant-avatar')
  ).toHaveAttribute('aria-label', 'Libre WebUI');
  await expect(liveRun).toContainText('1/48');
  await expect(liveRun).toContainText('Workspace skills · 1');
  await expect(liveRun).not.toContainText('Web app workflow');
  await expect(liveRun).toContainText('I am building the calm city now.');
  await expect(liveRun).toContainText(/Generated tokens:\s*≈\d+/);

  const timelineEntries = liveRun
    .getByTestId('work-live-timeline')
    .locator('> *');
  await expect(timelineEntries.nth(0)).toHaveAttribute(
    'data-testid',
    'work-live-reasoning'
  );
  await expect(timelineEntries.nth(1)).toHaveAttribute(
    'data-testid',
    'work-live-tool'
  );
  await expect(timelineEntries.nth(2)).toContainText(
    'I am building the calm city now.'
  );

  const liveReasoning = liveRun.getByTestId('work-live-reasoning');
  await expect(liveReasoning).not.toHaveAttribute('open');
  await liveReasoning.locator('summary').click();
  await expect(liveReasoning).toContainText(
    'I will inspect the project structure.'
  );

  const liveTool = liveRun.getByTestId('work-live-tool');
  await expect(liveTool).toContainText('read_file');
  await liveTool.getByRole('button').click();
  await expect(liveTool).toContainText('package.json');
  await expect(liveTool).toContainText('calm-city');

  const activityTab = page.getByTestId('work-activity-tab');
  await expect(activityTab).toContainText('1');
  await activityTab.click();
  const activityPanel = page.locator('#work-workspace-panel-activity');
  await expect(
    activityPanel.getByText('read_file', { exact: true })
  ).toHaveCount(1);

  const persistedReasoning = page.getByTestId('work-provider-reasoning');
  await expect(persistedReasoning).not.toHaveAttribute('open');
  await persistedReasoning.locator('summary').click();
  await expect(persistedReasoning).toContainText(
    'Persisted provider reasoning.'
  );
});

test('shows tool activity, saves files, and isolates preview content', async ({
  page,
}) => {
  const previewTask = {
    ...task(
      'preview-workspace',
      'Preview project',
      'The preview project is ready.',
      true
    ),
    messages: [
      {
        id: 'preview-user',
        taskId: 'preview-workspace',
        runId: 'preview-run',
        role: 'user' as const,
        kind: 'message' as const,
        content: 'Create the preview',
        createdAt,
      },
      {
        id: 'preview-tool-call',
        taskId: 'preview-workspace',
        runId: 'preview-run',
        role: 'tool' as const,
        kind: 'tool_call' as const,
        content: 'Writing src/main.ts',
        metadata: { name: 'write_file', path: 'src/main.ts' },
        createdAt: createdAt + 1,
      },
      {
        id: 'preview-tool-result',
        taskId: 'preview-workspace',
        runId: 'preview-run',
        role: 'tool' as const,
        kind: 'tool_result' as const,
        content: 'Created /workspace/src/main.ts',
        metadata: { name: 'write_file', path: 'src/main.ts' },
        createdAt: createdAt + 2,
      },
      {
        id: 'preview-assistant',
        taskId: 'preview-workspace',
        runId: 'preview-run',
        role: 'assistant' as const,
        kind: 'message' as const,
        content: 'The preview project is ready.',
        createdAt: createdAt + 3,
      },
    ],
  };
  const mock = await mockLibreWebUiApi(page, {
    workTasks: [previewTask],
    workFiles: {
      'preview-workspace': [
        {
          path: 'src/main.ts',
          name: 'main.ts',
          type: 'file',
          size: 22,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'preview-workspace:src/main.ts': "document.body.textContent = 'ready';",
    },
  });

  await page.goto('/work/preview-workspace');

  await page.getByTestId('work-activity-tab').click();
  const activityPane = page
    .getByTestId('work-activity-tab')
    .locator('xpath=ancestor::section[1]');
  await expect(activityPane.getByText('Writing src/main.ts')).toBeVisible();
  await expect(
    activityPane.getByText('Created /workspace/src/main.ts')
  ).toBeVisible();

  await page.getByTestId('work-files-tab').click();
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'main.ts' })
    .click();
  await page
    .getByTestId('work-file-editor')
    .fill("document.body.textContent = 'saved';");
  await page.getByTestId('work-save-file-button').click();
  await expect
    .poll(() => mock.workFileUpdateRequests)
    .toEqual([
      {
        taskId: 'preview-workspace',
        path: 'src/main.ts',
        content: "document.body.textContent = 'saved';",
        expectedUpdatedAt: createdAt,
      },
    ]);
  // The save toast opens top-right, under the pointer that just clicked Save,
  // and pauses while hovered. Move away so it expires; a click on Start
  // preview while it is up lands on the toast instead.
  await page.mouse.move(0, 0);
  await expect(page.getByText('File saved.')).toBeHidden({ timeout: 10_000 });

  await page.getByTestId('work-preview-tab').click();
  const previewToolbar = page.getByTestId('work-workspace-toolbar');
  const startPreviewButton = previewToolbar.getByTestId(
    'work-start-preview-button'
  );
  await expect(
    previewToolbar.getByRole('textbox', { name: 'Optional start command' })
  ).toBeVisible();
  // Primary actions use the neutral inverse treatment, not the accent.
  const [inkFill, inkText] = await page.evaluate(() =>
    ['--color-ink', '--color-ink-inverse'].map(
      name =>
        `rgb(${getComputedStyle(document.documentElement)
          .getPropertyValue(name)
          .trim()
          .split(/\s+/)
          .join(', ')})`
    )
  );
  await expect(startPreviewButton).toHaveCSS('background-color', inkFill);
  await expect(startPreviewButton).toHaveCSS('color', inkText);
  await startPreviewButton.click();
  const frame = page.getByTestId('work-preview-frame');
  // Same-origin proxying means the origin varies by environment; the
  // ticketed path shape is the security-relevant part of this pin.
  await expect(frame).toHaveAttribute(
    'src',
    new RegExp(
      `^http://(?:127\\.0\\.0\\.1|localhost)(?::\\d+)?/api/work/previews/preview-workspace/49173\\.${'N'.repeat(22)}\\.${'S'.repeat(43)}/$`
    )
  );
  await expect(frame).toHaveAttribute(
    'sandbox',
    'allow-scripts allow-forms allow-modals allow-downloads allow-pointer-lock'
  );
  await expect(frame).not.toHaveAttribute('sandbox', /allow-same-origin/);
  await expect(frame).not.toHaveAttribute('sandbox', /allow-popups/);
  await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(
    page
      .frameLocator('[data-testid="work-preview-frame"]')
      .getByTestId('mock-work-preview')
  ).toHaveText('Isolated Work preview');
  await expect(
    page
      .frameLocator('[data-testid="work-preview-frame"]')
      .getByTestId('mock-work-preview')
  ).toHaveAttribute('data-module-loaded', 'true');
  // Preview isolation comes from the sandbox attribute (no
  // allow-same-origin → opaque origin), asserted above — the same property
  // production has always depended on, since production serves previews on
  // the app origin. The old expectation that the URL origin differs encoded
  // dev's former :3001 topology; with the same-origin dev proxy the URL is
  // deliberately same-origin everywhere, and the ticketed /api path is the
  // remaining URL-shaped part worth pinning.
  expect(
    new URL((await frame.getAttribute('src')) || '').pathname.startsWith(
      '/api/work/previews/'
    )
  ).toBe(true);

  await previewToolbar.getByTestId('work-stop-preview-button').press('Enter');
  await expect(frame).toHaveCount(0);
  // The fixture task is completed, so starting its preview reopens it.
  expect(mock.workPreviewRequests).toEqual([
    {
      taskId: 'preview-workspace',
      action: 'start',
      command: undefined,
      reopen: true,
    },
    { taskId: 'preview-workspace', action: 'stop' },
  ]);
});

test('resizes the Work conversation and workspace with pointer and keyboard controls', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const splitTask = task(
    'resizable-workspace',
    'Resizable workspace',
    'Drag the divider to make room.'
  );
  await mockLibreWebUiApi(page, {
    workTasks: [splitTask],
  });

  await page.goto('/work/resizable-workspace');

  const splitPane = page.getByTestId('work-split-pane');
  const conversation = page.getByTestId('work-conversation-panel');
  const workspace = page.getByTestId('work-workspace-panel');
  const resizer = page.getByTestId('work-split-resizer');
  await expect(resizer).toBeVisible();
  await expect(resizer).toHaveAttribute('role', 'separator');
  await expect(resizer).toHaveAttribute('aria-orientation', 'vertical');
  await expect(resizer).toHaveAttribute('aria-valuenow', '45');

  await resizer.focus();
  await resizer.press('ArrowRight');
  await expect(resizer).toHaveAttribute('aria-valuenow', '47');
  await resizer.press('Enter');
  await expect(resizer).toHaveAttribute('aria-valuenow', '45');

  const beforeConversation = await conversation.boundingBox();
  const beforeWorkspace = await workspace.boundingBox();
  const handle = await resizer.boundingBox();
  expect(beforeConversation).not.toBeNull();
  expect(beforeWorkspace).not.toBeNull();
  expect(handle).not.toBeNull();

  await page.mouse.move(
    (handle?.x ?? 0) + (handle?.width ?? 0) / 2,
    (handle?.y ?? 0) + (handle?.height ?? 0) / 2
  );
  await page.mouse.down();
  await expect(splitPane).toHaveAttribute('data-resizing', 'true');
  await expect(page.getByTestId('work-split-drag-shield')).toBeVisible();
  await page.mouse.move(
    (handle?.x ?? 0) + (handle?.width ?? 0) / 2 + 100,
    (handle?.y ?? 0) + (handle?.height ?? 0) / 2,
    { steps: 5 }
  );
  await page.mouse.up();
  await expect(splitPane).toHaveAttribute('data-resizing', 'false');

  const afterConversation = await conversation.boundingBox();
  const afterWorkspace = await workspace.boundingBox();
  expect(
    (afterConversation?.width ?? 0) - (beforeConversation?.width ?? 0)
  ).toBeGreaterThan(70);
  expect(
    (beforeWorkspace?.width ?? 0) - (afterWorkspace?.width ?? 0)
  ).toBeGreaterThan(70);
  const persistedPercent = await resizer.getAttribute('aria-valuenow');
  expect(Number(persistedPercent)).toBeGreaterThan(45);

  await page.reload();
  await expect(page.getByTestId('work-split-resizer')).toHaveAttribute(
    'aria-valuenow',
    persistedPercent || ''
  );
});

test('mirrors the translated Work workspace and resize controls in Arabic', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const rtlTask = task(
    'rtl-workspace',
    'مساحة عمل عربية',
    'اكتملت المهمة داخل مساحة العمل.'
  );
  await mockLibreWebUiApi(page, {
    workTasks: [rtlTask],
    workFiles: {
      'rtl-workspace': [
        {
          path: 'src/rtl.ts',
          name: 'rtl.ts',
          type: 'file',
          size: 24,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'rtl-workspace:src/rtl.ts': 'const direction = "ltr";\n',
    },
  });
  await page.addInitScript(() => {
    localStorage.setItem('i18nextLng', 'ar');
  });

  await page.goto('/work/rtl-workspace');

  await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.getByTestId('work-task-title')).toHaveAttribute(
    'dir',
    'auto'
  );
  await expect(page.getByTestId('work-status')).toContainText('مكتمل');
  await expect(page.getByTestId('work-composer-input')).toHaveAttribute(
    'placeholder',
    'صِف ما تريد بناءه أو تغييره…'
  );
  await expect(page.getByTestId('work-composer-input')).toHaveAttribute(
    'dir',
    'auto'
  );
  await expect(page.getByTestId('work-model-select')).toHaveAttribute(
    'dir',
    'ltr'
  );
  await expect(page.getByTestId('work-model-select')).toHaveCSS(
    'direction',
    'ltr'
  );
  await expect(
    page.getByTestId('work-model-selector-trigger')
  ).toHaveAccessibleName('نموذج العمل: llama3.2:3b');
  await expect(page.getByTestId('work-model-select')).toHaveAttribute(
    'aria-hidden',
    'true'
  );
  await expect(page.getByTestId('sidebar-work-button')).toHaveAccessibleName(
    'العمل'
  );

  const conversation = page.getByTestId('work-conversation-panel');
  const workspace = page.getByTestId('work-workspace-panel');
  const resizer = page.getByTestId('work-split-resizer');
  await expect(resizer).toHaveAttribute(
    'aria-label',
    'تغيير حجم المحادثة ومساحة العمل'
  );
  await expect(resizer).toHaveAttribute(
    'aria-valuetext',
    'المحادثة 45٪، مساحة العمل 55٪'
  );

  const conversationBox = await conversation.boundingBox();
  const workspaceBox = await workspace.boundingBox();
  expect(conversationBox).not.toBeNull();
  expect(workspaceBox).not.toBeNull();
  expect(conversationBox!.x).toBeGreaterThan(workspaceBox!.x);

  await resizer.focus();
  await resizer.press('ArrowLeft');
  await expect(resizer).toHaveAttribute('aria-valuenow', '47');
  await resizer.press('ArrowRight');
  await expect(resizer).toHaveAttribute('aria-valuenow', '45');

  const beforeConversation = await conversation.boundingBox();
  const handle = await resizer.boundingBox();
  expect(beforeConversation).not.toBeNull();
  expect(handle).not.toBeNull();

  await page.mouse.move(
    handle!.x + handle!.width / 2,
    handle!.y + handle!.height / 2
  );
  await page.mouse.down();
  await page.mouse.move(
    handle!.x + handle!.width / 2 - 100,
    handle!.y + handle!.height / 2,
    { steps: 5 }
  );
  await page.mouse.up();

  const afterConversation = await conversation.boundingBox();
  expect(afterConversation).not.toBeNull();
  expect(afterConversation!.width - beforeConversation!.width).toBeGreaterThan(
    70
  );

  const filesTab = page.getByTestId('work-files-tab');
  const activityTab = page.getByTestId('work-activity-tab');
  const previewTab = page.getByTestId('work-preview-tab');
  await expect(filesTab).toHaveAttribute(
    'aria-controls',
    'work-workspace-panel-files'
  );
  await expect(activityTab).not.toHaveAttribute('aria-controls');
  await page.getByTestId('work-file-item').click();
  await expect(page.getByTestId('work-file-editor')).toHaveCSS(
    'direction',
    'ltr'
  );
  await filesTab.focus();
  await filesTab.press('ArrowLeft');
  await expect(activityTab).toBeFocused();
  await expect(activityTab).toHaveAttribute(
    'aria-controls',
    'work-workspace-panel-activity'
  );
  await expect(filesTab).not.toHaveAttribute('aria-controls');

  await previewTab.click();
  await expect(
    page.getByRole('textbox', { name: 'أمر تشغيل اختياري' })
  ).toHaveAttribute('dir', 'auto');

  await page.goto('/work/missing');
  await expect(
    page.getByRole('heading', { name: 'مهمة العمل هذه غير متاحة' })
  ).toBeVisible();
  const newTaskButton = page.getByRole('button', {
    name: 'بدء مهمة جديدة',
  });
  // Tailwind v4 flips the arrow with the standalone rotate property.
  await expect(newTaskButton.locator('svg')).toHaveCSS('rotate', '180deg');
});

test('formats and highlights workspace code in dark and light mode', async ({
  page,
}) => {
  const rawCard = 'export function Card(){return <article>Calm</article>}';
  const codeTask = task(
    'code-workspace',
    'Code workspace',
    '```tsx\nexport function Card(){return <article>Calm</article>}\n```'
  );
  const mock = await mockLibreWebUiApi(page, {
    workTasks: [codeTask],
    workFiles: {
      'code-workspace': [
        {
          path: 'src/Card.tsx',
          name: 'Card.tsx',
          type: 'file',
          size: 59,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'code-workspace:src/Card.tsx': rawCard,
    },
  });

  await page.goto('/work/code-workspace');
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'Card.tsx' })
    .click();

  const editor = page.getByTestId('work-file-editor');
  const editorShell = editor.locator('xpath=..');
  const highlight = page.getByTestId('work-file-highlight');
  const workspaceToolbar = page.getByTestId('work-workspace-toolbar');

  await expect(editor).toHaveAttribute('data-language', 'tsx');
  await expect(editorShell).toHaveAttribute('data-highlighted', 'true');
  await expect(highlight).toBeVisible();
  await expect.poll(() => highlight.locator('span').count()).toBeGreaterThan(2);
  await expect(
    workspaceToolbar.getByTestId('work-format-file-button')
  ).toBeVisible();
  await expect(
    workspaceToolbar.getByTestId('work-save-file-button')
  ).toBeVisible();
  await expect(page.getByTestId('work-files-tab')).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.getByTestId('work-files-tab').focus();
  await page.getByTestId('work-files-tab').press('ArrowRight');
  await expect(page.getByTestId('work-activity-tab')).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.getByTestId('work-activity-tab').press('End');
  await expect(page.getByTestId('work-preview-tab')).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.getByTestId('work-preview-tab').press('Home');
  await expect(page.getByTestId('work-files-tab')).toHaveAttribute(
    'aria-selected',
    'true'
  );

  const scrollSource = Array.from(
    { length: 40 },
    (_, index) =>
      `export const value${index} = "${'workspace-scroll-check-'.repeat(5)}";`
  ).join('\n');
  await editor.fill(scrollSource);
  await expect(editorShell).toHaveAttribute('data-highlighted', 'true');
  const scrollPosition = await editor.evaluate(element => {
    element.scrollTop = 180;
    element.scrollLeft = 90;
    element.dispatchEvent(new Event('scroll', { bubbles: true }));
    return { left: element.scrollLeft, top: element.scrollTop };
  });
  expect(scrollPosition.left).toBeGreaterThan(0);
  expect(scrollPosition.top).toBeGreaterThan(0);
  await expect
    .poll(() =>
      page
        .getByTestId('work-file-highlight-content')
        .evaluate(element => element.style.transform)
    )
    .toBe(
      `translate3d(${-scrollPosition.left}px, ${-scrollPosition.top}px, 0px)`
    );
  await editor.fill(rawCard);
  await expect(editorShell).toHaveAttribute('data-highlighted', 'true');

  const editorToken = highlight
    .locator('span')
    .filter({ hasText: 'export' })
    .first();
  const darkTokenColor = await editorToken.evaluate(
    element => getComputedStyle(element).color
  );
  const darkCodeBackground = await page
    .getByTestId('code-block')
    .evaluate(element => getComputedStyle(element).backgroundColor);

  // Dark -> pure black -> celestial -> light.
  await page.getByRole('button', { name: 'Switch to pure black mode' }).click();
  await page.getByRole('button', { name: 'Switch to celestial mode' }).click();
  await page.getByRole('button', { name: 'Switch to light mode' }).click();
  await expect(
    page.getByRole('button', { name: 'Switch to dark mode' })
  ).toBeVisible();

  const lightTokenColor = await editorToken.evaluate(
    element => getComputedStyle(element).color
  );
  const lightCodeBackground = await page
    .getByTestId('code-block')
    .evaluate(element => getComputedStyle(element).backgroundColor);
  expect(lightTokenColor).not.toBe(darkTokenColor);
  expect(lightCodeBackground).not.toBe(darkCodeBackground);

  await page.getByTestId('work-format-file-button').click();
  await expect(editor).toHaveValue(
    'export function Card() {\n  return <article>Calm</article>;\n}\n'
  );
  // Primary actions use the neutral inverse treatment, not the accent.
  const [inkFill, inkText] = await page.evaluate(() =>
    ['--color-ink', '--color-ink-inverse'].map(
      name =>
        `rgb(${getComputedStyle(document.documentElement)
          .getPropertyValue(name)
          .trim()
          .split(/\s+/)
          .join(', ')})`
    )
  );
  await expect(page.getByTestId('work-save-file-button')).toHaveCSS(
    'background-color',
    inkFill
  );
  await expect(page.getByTestId('work-save-file-button')).toHaveCSS(
    'color',
    inkText
  );
  await editor.press('Control+s');
  await expect
    .poll(() => mock.workFileUpdateRequests)
    .toEqual([
      {
        taskId: 'code-workspace',
        path: 'src/Card.tsx',
        content:
          'export function Card() {\n  return <article>Calm</article>;\n}\n',
        expectedUpdatedAt: createdAt,
      },
    ]);
});

test('keeps unsupported and large workspace files readable when highlighting falls back', async ({
  page,
}) => {
  const largeSource = `export const payload = "${'x'.repeat(20_100)}";`;
  const fallbackTask = task(
    'fallback-workspace',
    'Fallback workspace',
    'Fallback files are ready.'
  );
  await mockLibreWebUiApi(page, {
    workTasks: [fallbackTask],
    workFiles: {
      'fallback-workspace': [
        {
          path: 'notes.txt',
          name: 'notes.txt',
          type: 'file',
          size: 18,
          modifiedAt: createdAt,
        },
        {
          path: 'src/Large.ts',
          name: 'Large.ts',
          type: 'file',
          size: largeSource.length,
          modifiedAt: createdAt,
        },
        {
          path: 'broken.json',
          name: 'broken.json',
          type: 'file',
          size: 11,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'fallback-workspace:notes.txt': 'Readable plain text',
      'fallback-workspace:src/Large.ts': largeSource,
      'fallback-workspace:broken.json': '{"missing":}',
    },
  });

  await page.goto('/work/fallback-workspace');
  const editor = page.getByTestId('work-file-editor');
  const editorShell = editor.locator('xpath=..');
  const formatButton = page.getByTestId('work-format-file-button');

  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'notes.txt' })
    .click();
  await expect(editor).toHaveValue('Readable plain text');
  await expect(editorShell).toHaveAttribute('data-highlighted', 'false');
  await expect(page.getByTestId('work-file-highlight')).toHaveCount(0);
  expect(
    await editor.evaluate(
      element => getComputedStyle(element).webkitTextFillColor
    )
  ).not.toBe('rgba(0, 0, 0, 0)');
  await expect(formatButton).toBeDisabled();

  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'Large.ts' })
    .click();
  await expect(editor).toHaveValue(largeSource);
  await expect(editorShell).toHaveAttribute('data-highlighted', 'false');
  await expect(page.getByText('Plain text · large file')).toBeVisible();
  await expect(page.getByTestId('work-file-highlight')).toHaveCount(0);
  expect(
    await editor.evaluate(
      element => getComputedStyle(element).webkitTextFillColor
    )
  ).not.toBe('rgba(0, 0, 0, 0)');

  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'broken.json' })
    .click();
  await expect(formatButton).toBeEnabled();
  await formatButton.click();
  await expect(page.getByText(/Could not format.*broken\.json/i)).toBeVisible();
  await expect(editor).toBeEnabled();
  await expect(formatButton).toBeEnabled();
  await expect(editor).toHaveValue('{"missing":}');
});

test('opens Markdown rendered and toggles to the editable source', async ({
  page,
}) => {
  const briefing =
    '# AI News Briefing\n\n**Funding:** a **$80.7B** loss (but $72B non-cash).\n\n- first item\n- second item';
  const markdownTask = task(
    'markdown-workspace',
    'Markdown workspace',
    'The briefing is ready.'
  );
  await mockLibreWebUiApi(page, {
    workTasks: [markdownTask],
    workFiles: {
      'markdown-workspace': [
        {
          path: 'briefing.md',
          name: 'briefing.md',
          type: 'file',
          size: briefing.length,
          modifiedAt: createdAt,
        },
        {
          path: 'notes.txt',
          name: 'notes.txt',
          type: 'file',
          size: 5,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'markdown-workspace:briefing.md': briefing,
      'markdown-workspace:notes.txt': 'plain',
    },
  });

  await page.goto('/work/markdown-workspace');
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'briefing.md' })
    .click();

  const rendered = page.getByTestId('work-markdown-rendered');
  const toggle = page.getByTestId('work-markdown-render-toggle');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(
    rendered.getByRole('heading', { name: 'AI News Briefing' })
  ).toBeVisible();
  await expect(rendered.locator('li')).toHaveCount(2);
  // Dollar amounts read as money, not inline math.
  await expect(rendered).toContainText('$80.7B loss (but $72B non-cash)');
  await expect(rendered.locator('.katex')).toHaveCount(0);
  await expect(page.getByTestId('work-file-editor')).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('work-file-editor')).toHaveValue(briefing);
  await expect(rendered).toHaveCount(0);

  // Non-Markdown files have no toggle; the source choice sticks for the
  // next Markdown file.
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'notes.txt' })
    .click();
  await expect(toggle).toHaveCount(0);
  await expect(page.getByTestId('work-file-editor')).toHaveValue('plain');
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'briefing.md' })
    .click();
  await expect(page.getByTestId('work-file-editor')).toHaveValue(briefing);
  await toggle.click();
  await expect(rendered).toBeVisible();
});

test('keeps the current workspace draft editable when saving fails', async ({
  page,
}) => {
  const failureTask = task(
    'save-failure',
    'Save failure',
    'The editable file is ready.'
  );
  await mockLibreWebUiApi(page, {
    workTasks: [failureTask],
    workFileUpdateFailure: 'Current save failed.',
    workFiles: {
      'save-failure': [
        {
          path: 'src/value.ts',
          name: 'value.ts',
          type: 'file',
          size: 23,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'save-failure:src/value.ts': 'export const value = 1;',
    },
  });

  await page.goto('/work/save-failure');
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'value.ts' })
    .click();
  const editor = page.getByTestId('work-file-editor');
  const saveButton = page.getByTestId('work-save-file-button');
  await editor.fill('export const value = 2;');

  const failedSaveResponsePromise = page.waitForResponse(
    response =>
      response.request().method() === 'PUT' &&
      response.url().includes('/work/tasks/save-failure/file')
  );
  await saveButton.click();
  expect((await failedSaveResponsePromise).status()).toBe(500);

  // The toast interrupts; the banner keeps the failure visible without
  // reading it a second time.
  await expect(
    page.getByRole('alert').filter({ hasText: 'Current save failed.' })
  ).toBeVisible();
  await expect(page.getByTestId('work-error-banner')).toContainText(
    'Current save failed.'
  );
  await page.waitForTimeout(300);
  await expect(page.getByTestId('live-announcer-assertive')).toHaveText('');
  await expect(editor).toHaveValue('export const value = 2;');
  await expect(editor).toBeEnabled();
  await expect(saveButton).toBeEnabled();
  await expect(saveButton).not.toHaveAttribute('aria-busy', 'true');
});

test('ignores a file save that finishes after switching tasks', async ({
  page,
}) => {
  const firstTask = task(
    'delayed-save-a',
    'Delayed save A',
    'The first file is ready.'
  );
  const secondTask = task(
    'delayed-save-b',
    'Delayed save B',
    'The second file is ready.'
  );
  const mock = await mockLibreWebUiApi(page, {
    workTasks: [firstTask, secondTask],
    deferWorkFileUpdates: true,
    workFileUpdateFailure: 'Deferred save failed.',
    workFiles: {
      'delayed-save-a': [
        {
          path: 'first.ts',
          name: 'first.ts',
          type: 'file',
          size: 20,
          modifiedAt: createdAt,
        },
      ],
      'delayed-save-b': [
        {
          path: 'second.ts',
          name: 'second.ts',
          type: 'file',
          size: 21,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'delayed-save-a:first.ts': 'export const first=1',
      'delayed-save-b:second.ts': 'export const second=2',
    },
  });

  await page.goto('/work/delayed-save-a');
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'first.ts' })
    .click();
  await page.getByTestId('work-file-editor').fill('export const first = 10;');
  await page.getByTestId('work-save-file-button').click();
  await expect.poll(() => mock.workFileUpdateRequests.length).toBe(1);

  const switchDialogPromise = page.waitForEvent('dialog');
  const switchTask = page
    .getByTestId('sidebar-work-task-item')
    .filter({ hasText: 'Delayed save B' })
    .click();
  const switchDialog = await switchDialogPromise;
  await switchDialog.accept();
  await switchTask;
  await expect(page).toHaveURL(/\/work\/delayed-save-b$/);

  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'second.ts' })
    .click();
  await page.getByTestId('work-file-editor').fill('export const second = 20;');

  const failedSaveResponsePromise = page.waitForResponse(
    response =>
      response.request().method() === 'PUT' &&
      response.url().includes('/work/tasks/delayed-save-a/file')
  );
  mock.releaseWorkFileUpdates();
  const failedSaveResponse = await failedSaveResponsePromise;
  expect(failedSaveResponse.status()).toBe(500);
  await page.evaluate(
    () =>
      new Promise<void>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      })
  );
  await expect(page.getByTestId('work-save-file-button')).toBeEnabled();
  await expect(page.getByText('Deferred save failed.')).toHaveCount(0);
  await expect(page.getByText('File saved.')).toHaveCount(0);
  await expect(page.getByTestId('work-file-editor')).toHaveValue(
    'export const second = 20;'
  );

  const leaveDialogPromise = page.waitForEvent('dialog');
  const leaveAttempt = page.getByTestId('sidebar-chat-button').click();
  const leaveDialog = await leaveDialogPromise;
  expect(leaveDialog.message()).toContain(
    'Your unsaved edit will remain as a browser draft.'
  );
  await leaveDialog.dismiss();
  await leaveAttempt;
  await expect(page).toHaveURL(/\/work\/delayed-save-b$/);
});

test('preserves edits typed while the same workspace file is saving', async ({
  page,
}) => {
  const saveTask = task(
    'same-file-save',
    'Same file save',
    'The editable file is ready.'
  );
  const mock = await mockLibreWebUiApi(page, {
    workTasks: [saveTask],
    deferWorkFileUpdates: true,
    workFiles: {
      'same-file-save': [
        {
          path: 'src/value.ts',
          name: 'value.ts',
          type: 'file',
          size: 23,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'same-file-save:src/value.ts': 'export const value = 1;',
    },
  });

  await page.goto('/work/same-file-save');
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'value.ts' })
    .click();
  const editor = page.getByTestId('work-file-editor');
  const saveButton = page.getByTestId('work-save-file-button');

  await editor.fill('export const value = 2;');
  await saveButton.click();
  await expect.poll(() => mock.workFileUpdateRequests.length).toBe(1);
  await editor.fill('export const value = 3;');

  mock.releaseWorkFileUpdates();
  await expect(saveButton).toBeEnabled();
  await expect(editor).toHaveValue('export const value = 3;');

  const savedNotice = page
    .getByRole('status')
    .filter({ hasText: 'File saved.' });
  await expect(savedNotice).toBeVisible();
  await savedNotice
    .locator('..')
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await expect(savedNotice).toHaveCount(0);

  await saveButton.click();
  await expect.poll(() => mock.workFileUpdateRequests.length).toBe(2);
  expect(mock.workFileUpdateRequests[1]).toMatchObject({
    taskId: 'same-file-save',
    path: 'src/value.ts',
    content: 'export const value = 3;',
  });
  expect(mock.workFileUpdateRequests[1]?.expectedUpdatedAt).toBeGreaterThan(
    createdAt
  );
  mock.releaseWorkFileUpdates();
  await expect(saveButton).not.toHaveAttribute('aria-busy', 'true');
  await expect(saveButton).toBeDisabled();
  await expect(editor).toHaveValue('export const value = 3;');
});

test('keeps the compact task surface switch in the task header', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const compactTask = task(
    'compact-workspace',
    'Compact workspace',
    'The workspace is ready.'
  );
  await mockLibreWebUiApi(page, {
    workTasks: [compactTask],
    workFiles: {
      'compact-workspace': [
        {
          path: 'README.md',
          name: 'README.md',
          type: 'file',
          size: 7,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'compact-workspace:README.md': '# Ready',
    },
  });

  await page.goto('/work/compact-workspace');

  // The expanded mobile sidebar intentionally overlays the page until the
  // user collapses it. This test targets the task surface beneath that layer.
  await page.getByTestId('sidebar-toggle-size').click();

  const surfaceSwitch = page.getByRole('group', { name: 'Task surface' });
  await expect(surfaceSwitch).toBeVisible();
  await expect(page.getByTestId('work-split-resizer')).not.toBeVisible();
  await expect(
    page.getByTestId('work-model-selector-trigger-mobile')
  ).toBeVisible();
  await expect(
    page.getByTestId('work-model-selector-trigger')
  ).not.toBeVisible();
  await expect(page.getByTestId('work-compact-status')).toHaveAccessibleName(
    'Status: Complete'
  );
  expect(
    await surfaceSwitch.evaluate(element => element.parentElement?.tagName)
  ).toBe('HEADER');
  await expect(
    surfaceSwitch.getByRole('button', { name: 'Conversation' })
  ).toHaveAttribute('aria-pressed', 'true');

  await surfaceSwitch.getByRole('button', { name: 'Workspace' }).click();
  await expect(page.getByTestId('work-files-tab')).toBeVisible();
  await expect(
    surfaceSwitch.getByRole('button', { name: 'Workspace' })
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('work-composer-input')).not.toBeVisible();
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'README.md' })
    .click();

  const workspaceToolbar = page.getByTestId('work-workspace-toolbar');
  await expect(
    workspaceToolbar.getByTestId('work-format-file-button')
  ).toBeVisible();
  await expect(
    workspaceToolbar.getByTestId('work-save-file-button')
  ).toBeVisible();
  const toolbarBox = await workspaceToolbar.boundingBox();
  expect(toolbarBox).not.toBeNull();
  expect(toolbarBox?.x).toBeGreaterThanOrEqual(0);
  expect((toolbarBox?.x ?? 0) + (toolbarBox?.width ?? 0)).toBeLessThanOrEqual(
    390
  );
  const filesToolbarMetrics = await workspaceToolbar.evaluate(element => {
    const toolbar = element.getBoundingClientRect();
    const childrenContained = [...element.children].every(child => {
      const bounds = child.getBoundingClientRect();
      return (
        bounds.left >= toolbar.left - 1 && bounds.right <= toolbar.right + 1
      );
    });
    return {
      childrenContained,
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
    };
  });
  expect(filesToolbarMetrics.scrollWidth).toBeLessThanOrEqual(
    filesToolbarMetrics.clientWidth
  );
  expect(filesToolbarMetrics.childrenContained).toBe(true);

  await workspaceToolbar.getByTestId('work-preview-tab').click();
  await expect(
    workspaceToolbar.getByRole('textbox', { name: 'Optional start command' })
  ).toBeVisible();
  await expect(
    workspaceToolbar.getByTestId('work-start-preview-button')
  ).toBeVisible();
  const previewToolbarMetrics = await workspaceToolbar.evaluate(element => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(previewToolbarMetrics.scrollWidth).toBeLessThanOrEqual(
    previewToolbarMetrics.clientWidth
  );

  const taskActionsButton = page.getByTestId('work-task-actions-button');
  await expect(taskActionsButton).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('work-delete-task-button')).toHaveCount(0);
  await taskActionsButton.click();
  await expect(taskActionsButton).toHaveAttribute('aria-expanded', 'true');
  const deleteTaskButton = page.getByTestId('work-delete-task-button');
  await expect(deleteTaskButton).toBeFocused();
  await deleteTaskButton.press('ArrowDown');
  await expect(deleteTaskButton).toBeFocused();
  await deleteTaskButton.press('Escape');
  await expect(taskActionsButton).toBeFocused();
  await expect(taskActionsButton).toHaveAttribute('aria-expanded', 'false');
  await expect(deleteTaskButton).toHaveCount(0);

  await taskActionsButton.press('ArrowDown');
  await expect(deleteTaskButton).toBeFocused();
  const deleteDialogPromise = page.waitForEvent('dialog');
  const deleteActivation = deleteTaskButton.press('Enter');
  const deleteDialog = await deleteDialogPromise;
  expect(deleteDialog.message()).toContain(
    'Delete “Compact workspace” and its workspace permanently?'
  );
  await deleteDialog.accept();
  await deleteActivation;
  await expect(page).toHaveURL(/\/work$/);
});

test('restores an unsaved file draft after app navigation', async ({
  page,
}) => {
  const draftTask = task(
    'draft-workspace',
    'Draft project',
    'The draft file is ready.'
  );
  await mockLibreWebUiApi(page, {
    workTasks: [draftTask],
    workFiles: {
      'draft-workspace': [
        {
          path: 'draft.txt',
          name: 'draft.txt',
          type: 'file',
          size: 5,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'draft-workspace:draft.txt': 'saved',
    },
  });

  await page.goto('/work/draft-workspace');
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'draft.txt' })
    .click();
  await page.getByTestId('work-file-editor').fill('unsaved local draft');

  const cancelledDialogPromise = page.waitForEvent('dialog');
  const cancelledNavigation = page.getByTestId('sidebar-chat-button').click();
  const cancelledDialog = await cancelledDialogPromise;
  expect(cancelledDialog.message()).toContain(
    'Your unsaved edit will remain as a browser draft.'
  );
  await cancelledDialog.dismiss();
  await cancelledNavigation;
  await expect(page).toHaveURL(/\/work\/draft-workspace$/);
  await expect(page.getByTestId('work-file-editor')).toHaveValue(
    'unsaved local draft'
  );

  const acceptedDialogPromise = page.waitForEvent('dialog');
  const acceptedNavigation = page.getByTestId('sidebar-chat-button').click();
  const acceptedDialog = await acceptedDialogPromise;
  await acceptedDialog.accept();
  await acceptedNavigation;
  await expect(page).toHaveURL(/\/chat$/);

  await page.getByTestId('sidebar-work-button').click();
  await expect(page).toHaveURL(/\/work$/);
  await page
    .getByTestId('sidebar-work-task-item')
    .filter({ hasText: 'Draft project' })
    .click();
  await expect(page).toHaveURL(/\/work\/draft-workspace$/);
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'draft.txt' })
    .click();
  await expect(page.getByTestId('work-file-editor')).toHaveValue(
    'unsaved local draft'
  );
});

test('preserves an authenticated user draft across a page refresh', async ({
  page,
}) => {
  const draftTask = task(
    'refresh-draft-workspace',
    'Refresh draft project',
    'The refresh draft file is ready.'
  );
  await mockLibreWebUiApi(page, {
    systemInfo: {
      requiresAuth: true,
      hasUsers: true,
      userCount: 1,
      version: '0.10.0-e2e',
      turnstile: { enabled: false },
    },
    workTasks: [draftTask],
    workFiles: {
      'refresh-draft-workspace': [
        {
          path: 'draft.txt',
          name: 'draft.txt',
          type: 'file',
          size: 5,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'refresh-draft-workspace:draft.txt': 'saved',
    },
  });

  await page.goto('/login');
  await page.getByLabel('Username').fill('e2e');
  await page.getByLabel('Password').fill('password');
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);

  await page.goto('/work/refresh-draft-workspace');
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'draft.txt' })
    .click();
  await page
    .getByTestId('work-file-editor')
    .fill('unsaved draft survives refresh');

  page.once('dialog', dialog => void dialog.accept());
  await page.reload();
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'draft.txt' })
    .click();
  await expect(page.getByTestId('work-file-editor')).toHaveValue(
    'unsaved draft survives refresh'
  );
});

test('cancels an active run without removing task files', async ({ page }) => {
  const runningTask = {
    ...task('running-workspace', 'Running project', 'Earlier result'),
    status: 'running' as const,
    activeRun: {
      id: 'active-run',
      taskId: 'running-workspace',
      model: 'llama3.2:3b',
      status: 'running' as const,
      createdAt,
      startedAt: createdAt,
    },
  };
  const mock = await mockLibreWebUiApi(page, {
    workTasks: [runningTask],
    workFiles: {
      'running-workspace': [
        {
          path: 'keep.txt',
          name: 'keep.txt',
          type: 'file',
          size: 4,
          modifiedAt: createdAt,
        },
      ],
    },
    workFileContents: {
      'running-workspace:keep.txt': 'keep',
    },
  });

  await page.goto('/work/running-workspace');
  await page.getByTestId('work-cancel-button').click();

  await expect
    .poll(() => mock.workCancelRequests)
    .toEqual(['running-workspace']);
  await expect(page.getByTestId('work-cancel-button')).toHaveCount(0);
  await page
    .getByTestId('work-file-item')
    .filter({ hasText: 'keep.txt' })
    .click();
  await expect(page.getByTestId('work-file-editor')).toHaveValue('keep');
});

test('explains when the local container runtime is unavailable', async ({
  page,
}) => {
  await mockLibreWebUiApi(page, {
    workCapabilities: {
      available: false,
      runtime: 'docker',
      image: '',
      runtimeAvailable: false,
      ollamaAvailable: true,
      runtimeImage: '',
      reason: 'Docker daemon unavailable',
      limits: {
        maxRounds: 48,
        commandTimeoutMs: 120_000,
        maxOutputChars: 50_000,
      },
    },
  });

  await page.goto('/work');

  await expect(page.getByTestId('work-runtime-status')).toContainText(
    'Runtime unavailable'
  );
  await expect(page.getByTestId('work-runtime-status')).toHaveAttribute(
    'title',
    'Docker daemon unavailable'
  );
  await expect(page.getByText('Docker daemon unavailable')).toBeVisible();
  await expect(page.getByText('Docker daemon unavailable')).toHaveAttribute(
    'dir',
    'auto'
  );
  await expect(page.getByTestId('work-composer-input')).toBeDisabled();
  await expect(page.getByTestId('work-submit-button')).toBeDisabled();
});

test('the terminal tab opens a shell session and reports deployment limits', async ({
  page,
}) => {
  const terminalTask = task(
    'terminal-workspace',
    'Terminal workspace',
    'The workspace is ready.'
  );
  await mockLibreWebUiApi(page, { workTasks: [terminalTask] });

  const socketUrls: string[] = [];
  await page.exposeFunction('recordTerminalSocket', (url: string) => {
    socketUrls.push(url);
  });
  // The terminal talks to a WebSocket the mock API cannot serve; stub the
  // constructor so the tab's connect/ready path is still exercised end to end.
  await page.addInitScript(() => {
    type RealWebSocket = typeof window.WebSocket;
    class StubSocket extends EventTarget {
      static readonly OPEN = 1;
      readonly OPEN = 1;
      readyState = 1;
      binaryType = 'arraybuffer';
      onmessage: ((event: MessageEvent) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      sent: string[] = [];
      constructor(url: string) {
        super();
        (
          window as unknown as {
            recordTerminalSocket: (value: string) => void;
          }
        ).recordTerminalSocket(url);
        setTimeout(() => {
          this.onmessage?.(
            new MessageEvent('message', {
              data: JSON.stringify({ type: 'ready' }),
            })
          );
          const encoder = new TextEncoder();
          this.onmessage?.(
            new MessageEvent('message', {
              data: encoder.encode('libre@sandbox:/workspace$ ').buffer,
            })
          );
        }, 10);
      }
      send(payload: string) {
        this.sent.push(payload);
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    Object.defineProperty(window, 'WebSocket', {
      configurable: true,
      writable: true,
      value: StubSocket as unknown as RealWebSocket,
    });
  });

  await page.goto('/work/terminal-workspace');

  await page.getByTestId('work-terminal-tab').click();
  const panel = page.getByTestId('work-terminal-panel');
  await expect(panel).toHaveAttribute('data-status', 'connected');
  await expect(page.getByTestId('work-terminal-surface')).toBeVisible();
  await expect(panel).toContainText('libre@sandbox:/workspace$');

  // Exactly one terminal socket, scoped to this task.
  const terminalSockets = socketUrls.filter(url =>
    url.includes('/ws/work-terminal')
  );
  expect(terminalSockets).toHaveLength(1);
  const socketUrl = new URL(terminalSockets[0]);
  expect(socketUrl.pathname).toBe('/ws/work-terminal');
  expect(socketUrl.searchParams.get('taskId')).toBe('terminal-workspace');
  expect(socketUrl.searchParams.get('ticket')).toBe('e2e-websocket-ticket');
  expect(socketUrl.searchParams.has('token')).toBe(false);
  expect(socketUrl.protocol).toMatch(/^wss?:$/);
});

test('the terminal explains when a deployment cannot offer it', async ({
  page,
}) => {
  await mockLibreWebUiApi(page, {
    workTasks: [
      task('no-terminal-workspace', 'No terminal', 'The workspace is ready.'),
    ],
    workCapabilities: {
      available: true,
      runtime: 'docker',
      image: 'ghcr.io/libre-webui/work-runtime:0.1.0-e2e',
      runtimeAvailable: true,
      ollamaAvailable: true,
      runtimeImage: 'ghcr.io/libre-webui/work-runtime:0.1.0-e2e',
      limits: {
        maxRounds: 48,
        commandTimeoutMs: 120_000,
        maxOutputChars: 50_000,
      },
      terminal: {
        available: false,
        reason: 'The Work terminal needs the Docker Engine socket.',
        maxSessionsPerTask: 2,
        idleTimeoutMs: 900_000,
      },
    },
  });

  await page.goto('/work/no-terminal-workspace');
  await page.getByTestId('work-terminal-tab').click();

  await expect(page.getByTestId('work-terminal-panel')).toHaveAttribute(
    'data-status',
    'unavailable'
  );
  await expect(page.getByTestId('work-terminal-status')).toContainText(
    'needs the Docker Engine socket'
  );
  await expect(page.getByTestId('work-terminal-surface')).toHaveCount(0);
  await expect(page.getByTestId('work-terminal-reconnect-button')).toHaveCount(
    0
  );
});

test('manages local workspace Git without exposing remote credentials', async ({
  page,
}) => {
  const gitTask = task(
    'git-workspace',
    'Git workspace',
    'The local repository is ready.'
  );
  const mock = await mockLibreWebUiApi(page, {
    workTasks: [gitTask],
    workGitStatuses: {
      'git-workspace': {
        initialized: true,
        branch: 'main',
        detached: false,
        head: 'abc123456789',
        ahead: 0,
        behind: 0,
        changes: [
          {
            path: 'src/app.ts',
            indexStatus: '.',
            workingTreeStatus: 'M',
            staged: false,
          },
        ],
        branches: ['main'],
        commits: [
          {
            hash: 'abc123456789',
            shortHash: 'abc1234',
            author: 'Robin',
            authoredAt: '2026-08-02T12:00:00.000Z',
            subject: 'Initial workspace',
          },
        ],
      },
    },
    workGitDiffs: {
      'git-workspace:': [
        'diff --git a/src/app.ts b/src/app.ts',
        'index 1111111..2222222 100644',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1,1 +1,2 @@',
        " const app = 'libre';",
        '+export const ready = true;',
        '',
      ].join('\n'),
      'git-workspace:src/app.ts':
        'diff --git a/src/app.ts b/src/app.ts\n+export const ready = true;\n',
    },
  });

  await page.goto('/work/git-workspace');
  await page.getByTestId('work-git-tab').click();

  await expect(page.getByTestId('work-git-panel')).toBeVisible();
  await expect(page.getByText('Initial workspace')).toBeVisible();
  await expect(page.getByText(/Local Git only/)).toBeVisible();
  await expect(page.getByRole('button', { name: /push/i })).toHaveCount(0);

  // The review view opens with every changed file rendered as a rich diff,
  // and the toolbar totals the whole working tree.
  await expect(page.getByTestId('work-git-total-stats')).toHaveText('+1 −0');
  const reviewFile = page.getByTestId('work-git-review-file');
  await expect(reviewFile).toHaveCount(1);
  await expect(reviewFile).toContainText('src/app.ts');
  await expect(reviewFile).toContainText('export const ready = true;');

  // Filtering narrows the changes list without any network traffic.
  await page.getByTestId('work-git-filter').fill('nothing-matches-this');
  await expect(page.getByTestId('work-git-change')).toHaveCount(0);
  await page.getByTestId('work-git-filter').clear();

  await page.getByTestId('work-git-change').click();
  await expect(page.getByTestId('work-git-diff')).toContainText(
    'export const ready = true;'
  );
  await page.getByTestId('work-git-all-changes-button').click();
  await expect(page.getByTestId('work-git-review-file')).toBeVisible();
  await page.getByTestId('work-git-change').click();
  await expect(page.getByTestId('work-git-diff')).toContainText(
    'export const ready = true;'
  );

  await page.getByRole('checkbox', { name: 'Select src/app.ts' }).check();
  await page.getByTestId('work-git-stage-button').click();
  const stagedToast = page
    .getByRole('status')
    .filter({ hasText: 'Changes staged.' });
  await expect(stagedToast).toBeVisible();
  const dismissStaged = stagedToast
    .locator('..')
    .getByRole('button', { name: 'Close', exact: true });
  await dismissStaged.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(dismissStaged).not.toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dismissStaged).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(stagedToast).toHaveCount(0);
  await expect(page.getByTestId('work-git-commit-button')).toBeDisabled();
  await page.getByTestId('work-git-commit-input').fill('Save app changes');
  await expect(page.getByTestId('work-git-commit-button')).toBeEnabled();
  await page.getByTestId('work-git-commit-button').click();
  await expect(page.getByText('Save app changes')).toBeVisible();
  const committedToast = page
    .getByRole('status')
    .filter({ hasText: 'Commit created.' });
  await expect(committedToast).toBeVisible();
  await committedToast
    .locator('..')
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await expect(committedToast).toHaveCount(0);

  await page.getByTestId('work-git-branch-input').fill('feature/local-ui');
  await page.getByTestId('work-git-create-branch-button').click();
  await expect(
    page
      .getByTestId('work-git-branch-select')
      .locator('option[value="feature/local-ui"]')
  ).toHaveCount(1);
  await page
    .getByTestId('work-git-branch-select')
    .selectOption('feature/local-ui');

  // The panel fetches the full working-tree diff after the initial status
  // and again after staging changes the tree; committing empties the tree,
  // so no refetch follows the commit, branch, or switch actions.
  await expect
    .poll(() => mock.workGitRequests.map(request => request.action))
    .toEqual([
      'status',
      'diff',
      'diff',
      'diff',
      'stage',
      'diff',
      'commit',
      'branch',
      'switch',
    ]);
  expect(
    mock.workGitRequests.find(request => request.action === 'stage')
  ).toMatchObject({ paths: ['src/app.ts'] });
  expect(
    mock.workGitRequests.find(request => request.action === 'commit')
  ).toMatchObject({ message: 'Save app changes' });
});

test('a finished task is reopened on purpose before its preview or screen starts', async ({
  page,
}) => {
  const finishedPreview = {
    ...task('finished-task', 'Finished page', 'All done.'),
    idleTimeoutMs: 30 * 60_000,
  };
  const finishedScreen = {
    ...task('finished-screen', 'Finished desktop', 'All done.'),
    computerAvailable: true,
    idleTimeoutMs: 30 * 60_000,
  };
  const mock = await mockLibreWebUiApi(page, {
    workTasks: [finishedPreview, finishedScreen],
  });
  await page.goto('/work/finished-task');

  await page.getByTestId('work-preview-tab').click();
  await expect(page.getByTestId('work-idle-hint')).toContainText('30 minutes');
  const reopenPreview = page.getByTestId('work-preview-reopen');
  await expect(reopenPreview).toBeVisible();
  await expect(
    page
      .getByTestId('work-workspace-toolbar')
      .getByTestId('work-start-preview-button')
  ).toHaveAttribute('aria-label', 'Reopen task and start preview');
  await reopenPreview.click();
  await expect(page.getByTestId('work-preview-frame')).toBeVisible();
  await expect
    .poll(() => mock.workPreviewRequests)
    .toEqual([{ taskId: 'finished-task', action: 'start', reopen: true }]);

  // The screen never auto-starts on a finished task either.
  await page.goto('/work/finished-screen');
  await page.getByTestId('work-screen-tab').click();
  await expect(page.getByTestId('work-screen-reopen')).toBeVisible();
  expect(mock.workComputerRequests).toEqual([]);
  await page.getByTestId('work-screen-reopen').click();
  await expect
    .poll(() => mock.workComputerRequests)
    .toEqual([{ taskId: 'finished-screen', reopen: true }]);
});

const workRecovery = {
  pending: 2,
  since: Date.now() - 120_000,
  nextAttemptAt: Date.now() + 40_000,
  retryResult: { attempted: 2, cleared: 2 },
};

test('a recovering Work runtime explains itself instead of saying "unavailable"', async ({
  page,
}) => {
  // A single-user deployment without authentication: nobody is an
  // administrator, so this is the notice an ordinary user reads.
  await mockLibreWebUiApi(page, { workRecovery });

  await page.goto('/work');
  const notice = page.getByTestId('work-recovery-notice');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('2 sandbox cleanup');
  await expect(notice).toContainText('Blocked since');
  await expect(notice).toContainText('Next attempt');
  await expect(notice).toContainText('Administrators can retry');
  // A non-administrator gets the pointer, never the destructive control.
  await expect(page.getByTestId('work-recovery-notice-retry')).toHaveCount(0);
});

test('a recovery blocked by an unreachable runtime names the runtime, not the cleanups', async ({
  page,
}) => {
  const reason =
    'Cannot connect to the Docker daemon. Start Docker, then retry.';
  await mockLibreWebUiApi(page, {
    workRecovery,
    workCapabilities: {
      ...defaultWorkCapabilities,
      runtimeAvailable: false,
      reason,
    },
  });

  await page.goto('/work');
  const notice = page.getByTestId('work-recovery-notice');
  await expect(notice).toContainText(reason);
  await expect(notice).not.toContainText('sandbox cleanup');
  await expect(notice).toContainText('Blocked since');
});

test('an administrator retries the pending cleanups from the Work notice', async ({
  page,
}) => {
  const mock = await mockLibreWebUiApi(page, {
    systemInfo: {
      requiresAuth: true,
      hasUsers: true,
      userCount: 1,
      version: '0.35.0-e2e',
      turnstile: { enabled: false },
    },
    authUsers: [
      {
        id: 'admin-recovery-user',
        username: 'admin',
        email: 'admin@example.test',
        role: 'admin',
        token: 'admin-recovery-token',
      },
    ],
    workRecovery,
  });
  await page.addInitScript(() => {
    localStorage.setItem('auth-token', 'admin-recovery-token');
  });

  await page.goto('/work');
  await expect(page.getByTestId('work-recovery-notice')).toBeVisible();
  await expect(page.getByTestId('work-recovery-notice')).not.toContainText(
    'Administrators can retry'
  );

  await page.getByTestId('work-recovery-notice-retry').click();
  await expect(
    page.getByText('Cleared 2 of 2 pending cleanups.')
  ).toBeVisible();
  expect(mock.workRecoveryRetryRequests.length).toBe(1);
});

const historyRuns = (taskId: string) => [
  {
    id: `${taskId}-run-2`,
    taskId,
    model: 'llama3.2:3b',
    providerType: 'ollama' as const,
    status: 'completed' as const,
    summary: 'Rebuilt the ledger page.\nRemoved the stale draft.',
    changedFiles: ['src/ledger.html'],
    exitState: 'completed',
    createdAt: createdAt + 10,
    startedAt: createdAt + 10,
    finishedAt: createdAt + 20,
  },
  {
    id: `${taskId}-run-1`,
    taskId,
    model: 'llama3.2:3b',
    providerType: 'ollama' as const,
    status: 'failed' as const,
    error: 'The provider went away.',
    summary: 'The provider went away.',
    exitState: 'failed:work-provider-error',
    createdAt,
    startedAt: createdAt,
    finishedAt: createdAt + 5,
  },
];

const historyWorkspace = (taskId: string) => ({
  workFiles: {
    [taskId]: [
      {
        path: 'src/ledger.html',
        name: 'ledger.html',
        type: 'file' as const,
        size: 20,
        modifiedAt: createdAt,
      },
    ],
  },
  workFileContents: { [`${taskId}:src/ledger.html`]: '<main>ledger</main>' },
});

test('run history keeps past results and reopens the files a run changed', async ({
  page,
}) => {
  const historyTask = task('history-task', 'Ledger page', 'Ledger rebuilt.');
  await mockLibreWebUiApi(page, {
    workTasks: [historyTask],
    workRuns: { 'history-task': historyRuns('history-task') },
    ...historyWorkspace('history-task'),
  });

  await page.goto('/work/history-task');

  // The conversation carries no tool activity at all, yet the latest run's
  // artifacts are still one click away: the chips come from the persisted
  // run, so they survive a reload.
  const chips = page.getByTestId('work-file-chip');
  await expect(chips).toHaveCount(1);
  await expect(chips.first()).toHaveAttribute('data-path', 'src/ledger.html');
  await expect(chips.first()).toContainText('ledger.html');

  await page.getByTestId('work-activity-tab').click();
  const history = page.getByTestId('work-run-history');
  await expect(history).toBeVisible();
  const items = history.getByTestId('work-run-item');
  await expect(items).toHaveCount(2);

  // Newest first, each with its exit state and the first line of what it
  // produced.
  await expect(items.first()).toHaveAttribute('data-exit-state', 'completed');
  await expect(items.first()).toContainText('Completed');
  await expect(items.first()).toContainText('Rebuilt the ledger page.');
  await expect(items.nth(1)).toHaveAttribute(
    'data-exit-state',
    'failed:work-provider-error'
  );
  await expect(items.nth(1)).toContainText('Failed');
  await expect(items.nth(1)).toContainText('The provider went away.');

  // A run's file chip opens the file, exactly like a conversation chip.
  await history.getByTestId('work-run-file-chip').first().click();
  await expect(page.getByTestId('work-files-tab')).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(page.getByTestId('work-file-editor')).toHaveValue(
    '<main>ledger</main>'
  );
});

test('an agent keeps its run history on the Agent tab', async ({ page }) => {
  const agentTask = {
    ...task('history-agent', 'Ledger agent', 'Ledger rebuilt.'),
    isAgent: true,
    statusBlurb: 'Ledger rebuilt.',
  };
  await mockLibreWebUiApi(page, {
    workTasks: [agentTask],
    workRuns: { 'history-agent': historyRuns('history-agent') },
    ...historyWorkspace('history-agent'),
  });

  await page.goto('/work/history-agent');

  const panel = page.getByTestId('work-agent-panel');
  await expect(panel).toBeVisible();
  const items = panel
    .getByTestId('work-run-history')
    .getByTestId('work-run-item');
  await expect(items).toHaveCount(2);
  await expect(items.first()).toContainText('Rebuilt the ledger page.');

  // The Activity tab does not repeat it for an agent.
  await page.getByTestId('work-activity-tab').click();
  await expect(page.getByTestId('work-run-history')).toHaveCount(0);
});

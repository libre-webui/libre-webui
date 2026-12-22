import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';

process.env.ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.JWT_SECRET ||= 'plugin-model-refresh-test-jwt-secret';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const distRoot = path.join(repoRoot, 'backend', 'dist');
const originalWorkingDirectory = process.cwd();
const testDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'libre-plugin-model-refresh-')
);
process.env.PLUGINS_DIR = path.join(testDataDir, 'plugins');
process.env.DATA_DIR = path.join(testDataDir, 'data');
fs.mkdirSync(process.env.PLUGINS_DIR, { recursive: true });
process.chdir(testDataDir);

const coordinationModule = await import(
  pathToFileURL(path.join(distRoot, 'platform', 'coordination', 'service.js'))
    .href
);
await coordinationModule.initializeCoordinator();

const pluginServiceModule = await import(
  pathToFileURL(path.join(distRoot, 'services', 'pluginService.js')).href
);
const { PluginService } = pluginServiceModule;
const databaseModule = await import(
  pathToFileURL(path.join(distRoot, 'db.js')).href
);
const pluginRoutes = (
  await import(pathToFileURL(path.join(distRoot, 'routes', 'plugins.js')).href)
).default;
const { authenticate } = await import(
  pathToFileURL(path.join(distRoot, 'middleware', 'auth.js')).href
);
const { authService } = await import(
  pathToFileURL(path.join(distRoot, 'services', 'authService.js')).href
);

after(async () => {
  await coordinationModule.closeCoordinator();
  databaseModule.closeDatabase();
  process.chdir(originalWorkingDirectory);
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

test('writable plugin definitions default to DATA_DIR while legacy reads are deterministic', () => {
  const originalDataDir = process.env.DATA_DIR;
  const originalPluginsDir = process.env.PLUGINS_DIR;
  const originalCwd = process.cwd();
  const dataDir = path.join(testDataDir, 'canonical-data');
  const unrelatedCwd = path.join(testDataDir, 'unrelated-cwd');
  fs.mkdirSync(unrelatedCwd, { recursive: true });
  try {
    process.env.DATA_DIR = dataDir;
    delete process.env.PLUGINS_DIR;
    process.chdir(unrelatedCwd);
    const service = new PluginService();
    assert.equal(service.pluginsDir, path.join(dataDir, 'plugins'));
    assert.ok(
      service.pluginReadDirs.includes(path.join(repoRoot, 'backend', 'plugins'))
    );
    assert.ok(service.pluginReadDirs.includes(path.join(dataDir, 'plugins')));
    assert.equal(
      service.pluginReadDirs.includes(path.join(unrelatedCwd, 'plugins')),
      false
    );
  } finally {
    process.chdir(originalCwd);
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    if (originalPluginsDir === undefined) delete process.env.PLUGINS_DIR;
    else process.env.PLUGINS_DIR = originalPluginsDir;
  }
});

test('relative PLUGINS_DIR fails closed when caller-cwd legacy definitions remain', () => {
  const originalDataDir = process.env.DATA_DIR;
  const originalPluginsDir = process.env.PLUGINS_DIR;
  const originalCwd = process.cwd();
  const historicalCwd = path.join(testDataDir, 'historical-caller-cwd');
  const relativePlugins = 'relative-custom-plugins';
  const historicalPlugins = path.join(historicalCwd, relativePlugins);
  fs.mkdirSync(historicalPlugins, { recursive: true });
  fs.writeFileSync(
    path.join(historicalPlugins, 'legacy-provider.json'),
    '{"id":"legacy-provider"}'
  );
  try {
    process.env.DATA_DIR = path.join(testDataDir, 'relative-path-data');
    process.env.PLUGINS_DIR = relativePlugins;
    process.chdir(historicalCwd);
    assert.throws(
      () => new PluginService(),
      /Legacy plugin definitions exist.*relative PLUGINS_DIR.*Move them/i
    );
  } finally {
    process.chdir(originalCwd);
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    if (originalPluginsDir === undefined) delete process.env.PLUGINS_DIR;
    else process.env.PLUGINS_DIR = originalPluginsDir;
  }
});

test('default plugin storage fails closed on caller-cwd legacy definitions', () => {
  const originalDataDir = process.env.DATA_DIR;
  const originalPluginsDir = process.env.PLUGINS_DIR;
  const originalCwd = process.cwd();
  const historicalCwd = path.join(testDataDir, 'default-historical-cwd');
  const historicalPlugins = path.join(historicalCwd, 'plugins');
  fs.mkdirSync(historicalPlugins, { recursive: true });
  fs.writeFileSync(
    path.join(historicalPlugins, 'legacy-provider.json'),
    '{"id":"legacy-provider"}'
  );
  try {
    process.env.DATA_DIR = path.join(testDataDir, 'default-path-data');
    delete process.env.PLUGINS_DIR;
    process.chdir(historicalCwd);
    assert.throws(
      () => new PluginService(),
      /Legacy plugin definitions exist.*caller working directory.*Move them/i
    );
  } finally {
    process.chdir(originalCwd);
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    if (originalPluginsDir === undefined) delete process.env.PLUGINS_DIR;
    else process.env.PLUGINS_DIR = originalPluginsDir;
  }
});

test('plugin loading refuses symlinked definitions instead of falling back to bundled IDs', async t => {
  const service = new PluginService({ legacyPluginsDirectories: [] });
  const linkedDefinition = path.join(
    testDataDir,
    'external-openai-definition.json'
  );
  const writableShadow = path.join(process.env.PLUGINS_DIR, 'openai.json');
  fs.writeFileSync(
    linkedDefinition,
    fs.readFileSync(path.join(repoRoot, 'plugins', 'openai.json'))
  );
  const before = fs.readFileSync(linkedDefinition);
  fs.symlinkSync(linkedDefinition, writableShadow);
  t.after(() => fs.rmSync(writableShadow, { force: true }));

  assert.equal(await service.getPlugin('openai', 'default'), null);
  assert.equal(
    (await service.getAllPlugins('default')).some(
      plugin => plugin.id === 'openai'
    ),
    false
  );
  assert.deepEqual(fs.readFileSync(linkedDefinition), before);
});

function upsertTestUser(userId, role) {
  const database = databaseModule.getDatabase();
  const now = Date.now();
  database
    .prepare(
      `INSERT INTO users
         (id, username, email, password_hash, role, avatar, created_at, updated_at)
       VALUES (?, ?, NULL, 'unused', ?, NULL, ?, ?)
       ON CONFLICT(id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`
    )
    .run(userId, userId, role, now, now);
  return {
    id: userId,
    username: userId,
    email: null,
    role,
    status: 'active',
    avatar: null,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
}

async function listen(app) {
  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

/**
 * Stand-in provider whose catalog can change between requests, the way a real
 * provider adds and retires models over time.
 */
async function startProvider() {
  const state = { models: ['model-a'], requests: 0, delayMs: 0 };
  const app = express();
  app.get('/v1/models', async (_req, res) => {
    state.requests += 1;
    if (state.delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, state.delayMs));
    }
    res.json({ data: state.models.map(id => ({ id })) });
  });
  const server = await listen(app);
  return { ...server, state };
}

function installProvider(service, id, providerBaseUrl, adminId) {
  return service.installPlugin(
    {
      id,
      name: `Provider ${id}`,
      type: 'completion',
      endpoint: `${providerBaseUrl}/v1/chat/completions`,
      auth: { header: '', prefix: '', key_env: '' },
      model_map: ['bundled-stale-model'],
    },
    adminId
  );
}

async function modelsFor(service, pluginId, userId) {
  const plugin = (await service.getAllPlugins(userId)).find(
    candidate => candidate.id === pluginId
  );
  assert.ok(plugin, `expected plugin ${pluginId} to be listed`);
  return plugin.model_map;
}

async function withEnv(values, run) {
  const originals = new Map();
  for (const [key, value] of Object.entries(values)) {
    originals.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of originals) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('a stale catalog is re-discovered when the plugin list is read', async () => {
  const provider = await startProvider();
  const service = new PluginService();
  const admin = upsertTestUser('model-refresh-admin', 'admin');
  const user = upsertTestUser('model-refresh-user', 'user');
  const pluginId = 'refresh-provider';
  await installProvider(service, pluginId, provider.baseUrl, admin.id);

  try {
    await service.activatePlugin(pluginId, user.id);
    assert.deepEqual(
      await modelsFor(service, pluginId, user.id),
      ['model-a'],
      'activation should replace the bundled catalog with the live one'
    );

    // The provider retires a model and ships a new one.
    provider.state.models = ['model-b', 'model-c'];

    // Within the backoff window the stored catalog is reused.
    const requestsBeforeBackoffCheck = provider.state.requests;
    await service.refreshStaleModels(user.id);
    assert.equal(provider.state.requests, requestsBeforeBackoffCheck);
    assert.deepEqual(await modelsFor(service, pluginId, user.id), ['model-a']);

    // Once the entry ages past the TTL, the next read picks up the new catalog.
    await withEnv(
      {
        PLUGIN_MODEL_DISCOVERY_TTL_MS: '1',
        PLUGIN_MODEL_DISCOVERY_RETRY_MS: '1',
      },
      async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        await service.refreshStaleModels(user.id);
      }
    );
    assert.deepEqual(await modelsFor(service, pluginId, user.id), [
      'model-b',
      'model-c',
    ]);
  } finally {
    await service.deletePlugin(pluginId);
    await provider.close();
  }
});

test('an older object catalog refreshes once despite its recent timestamp', async () => {
  const provider = await startProvider();
  const service = new PluginService();
  const admin = upsertTestUser('model-parser-upgrade-admin', 'admin');
  const user = upsertTestUser('model-parser-upgrade-user', 'user');
  const other = upsertTestUser('model-parser-upgrade-other', 'user');
  const pluginId = 'parser-upgrade-provider';
  await installProvider(service, pluginId, provider.baseUrl, admin.id);

  try {
    await service.activatePlugin(pluginId, user.id);
    await service.activatePlugin(pluginId, other.id);
    const database = databaseModule.getDatabase();
    const legacyObject = JSON.stringify({
      version: 1,
      models: ['model-a'],
      context: { 'model-a': 32000 },
      reasoning: { 'model-a': false },
    });
    database
      .prepare(
        `UPDATE plugin_discovered_models SET models_json = ?, updated_at = ?
       WHERE plugin_id = ? AND user_id = ?`
      )
      .run(legacyObject, Date.now(), pluginId, user.id);

    // Simulate startup after an update: no process-local discovery cooldown.
    const upgraded = new PluginService();
    provider.state.models = ['model-b'];
    const requestsBefore = provider.state.requests;
    await withEnv({ PLUGIN_MODEL_DISCOVERY_TTL_MS: '3600000' }, async () => {
      assert.deepEqual(await modelsFor(upgraded, pluginId, user.id), [
        'model-a',
      ]);
      await upgraded.refreshStaleModels(user.id);
      assert.equal(provider.state.requests, requestsBefore + 1);
      assert.deepEqual(await modelsFor(upgraded, pluginId, user.id), [
        'model-b',
      ]);
      assert.deepEqual(await modelsFor(upgraded, pluginId, other.id), [
        'model-a',
      ]);

      const stored = JSON.parse(
        database
          .prepare(
            `SELECT models_json FROM plugin_discovered_models
         WHERE plugin_id = ? AND user_id = ?`
          )
          .get(pluginId, user.id).models_json
      );
      assert.ok(
        stored.version > 1,
        'successful discovery stores the current parser version'
      );
      assert.deepEqual(
        stored.models,
        ['model-b'],
        'provider restrictions replace old and bundled lists'
      );

      // A new service has no retry cooldown: freshness itself prevents a fetch.
      const reloaded = new PluginService();
      await reloaded.refreshStaleModels(user.id);
      await upgraded.refreshStaleModels(user.id);
      assert.equal(provider.state.requests, requestsBefore + 1);
    });
  } finally {
    await service.deletePlugin(pluginId);
    await provider.close();
  }
});

test('a model missing from a due catalog is re-discovered before rejection', async () => {
  const provider = await startProvider();
  const service = new PluginService();
  const admin = upsertTestUser('model-skew-admin', 'admin');
  const user = upsertTestUser('model-skew-user', 'user');
  const pluginId = 'skew-provider';
  await installProvider(service, pluginId, provider.baseUrl, admin.id);

  try {
    await service.activatePlugin(pluginId, user.id);
    assert.deepEqual(await modelsFor(service, pluginId, user.id), ['model-a']);

    // The provider ships a new model that the stored catalog does not carry
    // yet — the skew a worker sees when a chat is sent from a live UI list.
    provider.state.models = ['model-a', 'model-b'];

    // A fresh catalog is authoritative: the miss rejects without a probe.
    const requestsBeforeFreshMiss = provider.state.requests;
    await assert.rejects(
      () => service.getActivePluginForModel('model-b', user.id, pluginId),
      /not supported by plugin/
    );
    assert.equal(provider.state.requests, requestsBeforeFreshMiss);

    // A due catalog is refreshed once and the request then resolves.
    await withEnv(
      {
        PLUGIN_MODEL_DISCOVERY_TTL_MS: '1',
        PLUGIN_MODEL_DISCOVERY_RETRY_MS: '1',
      },
      async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        const resolved = await service.getActivePluginForModel(
          'model-b',
          user.id,
          pluginId
        );
        assert.ok(resolved);
        assert.ok(resolved.model_map.includes('model-b'));
      }
    );

    // A model the provider never served still rejects after the refresh.
    await withEnv(
      {
        PLUGIN_MODEL_DISCOVERY_TTL_MS: '1',
        PLUGIN_MODEL_DISCOVERY_RETRY_MS: '1',
      },
      async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        await assert.rejects(
          () =>
            service.getActivePluginForModel('model-missing', user.id, pluginId),
          /not supported by plugin/
        );
      }
    );
  } finally {
    await service.deletePlugin(pluginId);
    await provider.close();
  }
});

test('GET /api/plugins returns the refreshed catalog after a reload', async () => {
  const provider = await startProvider();
  const service = new PluginService();
  const admin = upsertTestUser('model-refresh-route-admin', 'admin');
  const user = upsertTestUser('model-refresh-route-user', 'user');
  const pluginId = 'refresh-route-provider';
  await installProvider(service, pluginId, provider.baseUrl, admin.id);

  const app = express();
  app.use(express.json());
  app.use('/api/plugins', authenticate, pluginRoutes);
  const server = await listen(app);
  const headers = {
    Authorization: `Bearer ${await authService.issueSession(user, { kind: 'password' })}`,
    'Content-Type': 'application/json',
  };

  const listPlugins = async () => {
    const response = await fetch(`${server.baseUrl}/api/plugins`, { headers });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.success, true);
    const plugin = body.data.find(candidate => candidate.id === pluginId);
    assert.ok(plugin);
    return plugin.model_map;
  };

  try {
    await service.activatePlugin(pluginId, user.id);
    provider.state.models = ['reloaded-model'];

    await withEnv(
      {
        PLUGIN_MODEL_DISCOVERY_TTL_MS: '1',
        PLUGIN_MODEL_DISCOVERY_RETRY_MS: '1',
      },
      async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        assert.deepEqual(await listPlugins(), ['reloaded-model']);
      }
    );
  } finally {
    await service.deletePlugin(pluginId);
    await server.close();
    await provider.close();
  }
});

test('an unreachable provider keeps the last known catalog and backs off', async () => {
  const provider = await startProvider();
  const service = new PluginService();
  const admin = upsertTestUser('model-refresh-offline-admin', 'admin');
  const user = upsertTestUser('model-refresh-offline-user', 'user');
  const pluginId = 'refresh-offline-provider';
  await installProvider(service, pluginId, provider.baseUrl, admin.id);

  try {
    await service.activatePlugin(pluginId, user.id);
    assert.deepEqual(await modelsFor(service, pluginId, user.id), ['model-a']);

    await provider.close();

    await withEnv(
      {
        PLUGIN_MODEL_DISCOVERY_TTL_MS: '1',
        PLUGIN_MODEL_DISCOVERY_RETRY_MS: '1',
      },
      async () => {
        await service.refreshStaleModels(user.id);
      }
    );
    assert.deepEqual(
      await modelsFor(service, pluginId, user.id),
      ['model-a'],
      'a failed refresh must not wipe the working catalog'
    );

    // With the default backoff restored, a failing provider is not re-probed.
    const failedAttempt = service.refreshStaleModels(user.id);
    await failedAttempt;
    assert.deepEqual(await modelsFor(service, pluginId, user.id), ['model-a']);
  } finally {
    await service.deletePlugin(pluginId);
  }
});

test('a refresh reports what actually happened instead of a bare success', async () => {
  const provider = await startProvider();
  const service = new PluginService();
  const admin = upsertTestUser('model-refresh-outcome-admin', 'admin');
  const user = upsertTestUser('model-refresh-outcome-user', 'user');
  const openId = 'refresh-outcome-open-provider';
  const keyedId = 'refresh-outcome-keyed-provider';
  await installProvider(service, openId, provider.baseUrl, admin.id);
  await service.installPlugin(
    {
      id: keyedId,
      name: 'Keyed provider',
      type: 'completion',
      endpoint: `${provider.baseUrl}/v1/chat/completions`,
      auth: {
        header: 'Authorization',
        prefix: 'Bearer ',
        key_env: 'REFRESH_OUTCOME_MISSING_KEY',
      },
      model_map: ['bundled-stale-model'],
    },
    admin.id
  );

  try {
    // A provider that needs a key it does not have never reaches the network,
    // so the returned catalog is the bundled one.
    const keyless = await service.discoverModelsResult(keyedId, user.id);
    assert.equal(keyless.outcome, 'missing_credentials');
    assert.deepEqual(keyless.models, ['bundled-stale-model']);

    const firstRefresh = await service.discoverModelsResult(openId, user.id);
    assert.equal(firstRefresh.outcome, 'updated');
    assert.deepEqual(firstRefresh.models, ['model-a']);

    const repeatRefresh = await service.discoverModelsResult(openId, user.id);
    assert.equal(repeatRefresh.outcome, 'unchanged');

    await provider.close();
    const offlineRefresh = await service.discoverModelsResult(openId, user.id);
    assert.equal(offlineRefresh.outcome, 'unavailable');
    assert.match(offlineRefresh.reason, /provider/i);
    assert.deepEqual(
      offlineRefresh.models,
      ['model-a'],
      'the last known catalog is still returned'
    );
  } finally {
    await service.deletePlugin(openId);
    await service.deletePlugin(keyedId);
  }
});

test('a slow provider cannot stall the plugin list past the refresh deadline', async () => {
  const provider = await startProvider();
  const service = new PluginService();
  const admin = upsertTestUser('model-refresh-slow-admin', 'admin');
  const user = upsertTestUser('model-refresh-slow-user', 'user');
  const pluginId = 'refresh-slow-provider';
  await installProvider(service, pluginId, provider.baseUrl, admin.id);

  try {
    await service.activatePlugin(pluginId, user.id);
    provider.state.delayMs = 1500;
    provider.state.models = ['slow-model'];

    const startedAt = Date.now();
    await withEnv(
      {
        PLUGIN_MODEL_DISCOVERY_TTL_MS: '1',
        PLUGIN_MODEL_DISCOVERY_RETRY_MS: '1',
        PLUGIN_MODEL_DISCOVERY_REFRESH_DEADLINE_MS: '100',
      },
      async () => {
        await service.refreshStaleModels(user.id);
      }
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(
      elapsed < 1000,
      `plugin list waited ${elapsed}ms on a slow provider`
    );
    assert.deepEqual(
      await modelsFor(service, pluginId, user.id),
      ['model-a'],
      'the previous catalog is served while the slow refresh completes'
    );

    // The refresh that outran the deadline still lands for the next read.
    await new Promise(resolve => setTimeout(resolve, 2000));
    assert.deepEqual(await modelsFor(service, pluginId, user.id), [
      'slow-model',
    ]);
  } finally {
    await service.deletePlugin(pluginId);
    provider.state.delayMs = 0;
    await provider.close();
  }
});

test('discovery drops models the provider marks unavailable', async () => {
  const app = express();
  app.get('/v1/models', (_req, res) => {
    res.json({
      data: [
        { id: 'callable-model', status: 'available' },
        {
          id: 'retention-locked-model',
          status: 'unavailable',
          status_reason:
            "This model is not available under data retention mode 'none'.",
        },
        { id: 'unmarked-model' },
      ],
    });
  });
  const provider = await listen(app);
  const service = new PluginService();
  const admin = upsertTestUser('model-refresh-status-admin', 'admin');
  const pluginId = 'refresh-status-provider';
  await installProvider(service, pluginId, provider.baseUrl, admin.id);
  try {
    assert.deepEqual(await service.discoverModels(pluginId, admin.id), [
      'callable-model',
      'unmarked-model',
    ]);
  } finally {
    await service.deletePlugin(pluginId);
    await provider.close();
  }
});

test('Bedrock discovery keeps runtime profiles without restoring unavailable IDs', async () => {
  const app = express();
  app.get('/v1/models', (_req, res) => {
    res.json({
      data: [
        { id: 'anthropic.claude-opus-5-5', status: 'available' },
        { id: 'global.anthropic.claude-sonnet-5-5' },
        { id: 'global.anthropic.claude-sonnet-5', status: 'unavailable' },
        { id: 'deepseek.v3.2' },
      ],
    });
  });
  const provider = await listen(app);
  const service = new PluginService();
  const admin = upsertTestUser('model-refresh-bedrock-admin', 'admin');
  await installProvider(service, 'bedrock', provider.baseUrl, admin.id);
  try {
    // Mantle's list stays first; runtime-only profiles follow, deduplicated.
    assert.deepEqual(await service.discoverModels('bedrock', admin.id), [
      'anthropic.claude-opus-5-5',
      'global.anthropic.claude-sonnet-5-5',
      'deepseek.v3.2',
      'global.anthropic.claude-fable-5-1',
      'global.anthropic.claude-fable-5-2',
      'global.anthropic.claude-haiku-5-5',
      'global.anthropic.claude-opus-5-6',
      'global.anthropic.claude-sonnet-5-6',
      'global.anthropic.claude-mythos-5-1',
      'global.anthropic.claude-mythos-5-2',
      'global.anthropic.claude-fable-5',
      'global.anthropic.claude-haiku-4-5-20251001-v1:0',
      'global.anthropic.claude-opus-4-7',
      'global.anthropic.claude-opus-4-8',
      'global.anthropic.claude-opus-5',
      'global.anthropic.claude-opus-5-5',
    ]);
  } finally {
    await service.deletePlugin('bedrock');
    await provider.close();
  }
});

test('Gemini discovery reads every models.list page from the generateContent endpoint', async () => {
  const requests = [];
  const app = express();
  app.get('/v1beta/models', (req, res) => {
    requests.push(req.query);
    if (req.query.pageToken === 'next') {
      res.json({
        models: [
          {
            name: 'models/gemini-4-carbon',
            supportedGenerationMethods: ['generateContent'],
            thinking: true,
          },
        ],
      });
      return;
    }
    res.json({
      models: [
        {
          name: 'models/gemini-4-hydrogen',
          inputTokenLimit: 1048576,
          supportedGenerationMethods: ['generateContent', 'countTokens'],
          thinking: true,
        },
        {
          name: 'models/gemini-3.8-flash-tts',
          supportedGenerationMethods: ['generateContent'],
        },
        {
          name: 'models/gemini-embedding-2',
          supportedGenerationMethods: ['embedContent'],
        },
      ],
      nextPageToken: 'next',
    });
  });
  const provider = await listen(app);
  const service = new PluginService();
  const admin = upsertTestUser('model-refresh-gemini-admin', 'admin');
  await service.installPlugin(
    {
      id: 'gemini',
      name: 'Google Gemini',
      type: 'completion',
      endpoint: `${provider.baseUrl}/v1beta/models/{model}:generateContent`,
      auth: { header: '', prefix: '', key_env: '' },
      model_map: ['gemini-3.5-flash'],
    },
    admin.id
  );
  try {
    assert.deepEqual(await service.discoverModels('gemini', admin.id), [
      'gemini-4-carbon',
      'gemini-4-hydrogen',
    ]);
    assert.deepEqual(
      requests.map(query => query.pageToken ?? null),
      [null, 'next']
    );
    assert.ok(requests.every(query => query.pageSize === '1000'));
  } finally {
    await service.deletePlugin('gemini');
    await provider.close();
  }
});

test('Work refreshes a missing model only for a due, active provider owned by this user', async () => {
  const { WorkModelProviderService } = await import(
    pathToFileURL(
      path.join(distRoot, 'services', 'workModelProviderService.js')
    ).href
  );
  const provider = await startProvider();
  const service = new PluginService();
  const admin = upsertTestUser('work-model-admin', 'admin');
  const user = upsertTestUser('work-model-user', 'user');
  const other = upsertTestUser('work-model-other', 'user');
  const pluginId = 'work-model-provider';
  await installProvider(service, pluginId, provider.baseUrl, admin.id);
  try {
    await service.activatePlugin(pluginId, user.id);
    provider.state.models = ['model-b'];
    const requests = provider.state.requests;
    const selection = { providerType: 'plugin', providerId: pluginId };
    const work = new WorkModelProviderService({ plugins: service });
    const check = (model, owner) =>
      work.assertModelSupportsTools(model, selection, owner.id);
    await assert.rejects(check('model-b', other), {
      code: 'WORK_PLUGIN_UNAVAILABLE',
    });
    await assert.rejects(check('model-b', user), {
      code: 'WORK_PLUGIN_MODEL_UNAVAILABLE',
    });
    assert.equal(provider.state.requests, requests);

    // Advance the persisted catalog's age without sleeping or changing the clock.
    databaseModule
      .getDatabase()
      .prepare(
        'UPDATE plugin_discovered_models SET updated_at = 1 WHERE user_id = ? AND plugin_id = ?'
      )
      .run(user.id, pluginId);
    const worker = new WorkModelProviderService({
      plugins: new PluginService(),
    });
    await worker.assertModelSupportsTools('model-b', selection, user.id);
    assert.equal(provider.state.requests, requests + 1);
    await assert.rejects(
      worker.assertModelSupportsTools('model-a', selection, user.id),
      { code: 'WORK_PLUGIN_MODEL_UNAVAILABLE' }
    );
    await assert.rejects(
      worker.assertModelSupportsTools('model-b', selection, other.id),
      { code: 'WORK_PLUGIN_UNAVAILABLE' }
    );
    assert.equal(provider.state.requests, requests + 1);
  } finally {
    await service.deletePlugin(pluginId);
    await provider.close();
  }
});

test('Anthropic discovery follows model cursors and never stores a partial page', async () => {
  const app = express();
  const requests = [];
  let repeat = false;
  app.get('/v1/models', (req, res) => {
    requests.push([req.query.after_id, req.headers['anthropic-version']]);
    if (req.query.after_id === 'last/+&' && !repeat) {
      res.json({
        data: [{ id: 'claude-fable-5-2' }, { id: 'claude-mythos-preview' }],
        has_more: false,
      });
      return;
    }
    res.json({
      data: [{ id: 'claude-fable-5-2' }],
      has_more: true,
      last_id: 'last/+&',
    });
  });
  const provider = await listen(app);
  const service = new PluginService();
  const admin = upsertTestUser('model-refresh-anthropic-admin', 'admin');
  await installProvider(service, 'anthropic', provider.baseUrl, admin.id);
  try {
    const models = ['claude-fable-5-2', 'claude-mythos-preview'];
    assert.deepEqual(
      await service.discoverModels('anthropic', admin.id),
      models
    );
    assert.deepEqual(requests, [
      [undefined, '2023-06-01'],
      ['last/+&', '2023-06-01'],
    ]);
    repeat = true;
    await service.discoverModels('anthropic', admin.id);
    assert.equal(requests.length, 4);
    assert.deepEqual(await modelsFor(service, 'anthropic', admin.id), models);
  } finally {
    await service.deletePlugin('anthropic');
    await provider.close();
  }
});

test('Mistral discovery keeps callable aliases, metadata and fine-tunes in both listing formats', async () => {
  const app = express();
  let envelope = false;
  app.get('/v1/models', (_req, res) => {
    const rows = [
      {
        id: 'mistral-5-0-nano',
        aliases: ['mistral-5-nano'],
        max_context_length: 1048576,
        capabilities: { completion_chat: true },
      },
      {
        id: 'mistral-5-flash',
        aliases: ['mistral-5-0-flash'],
        max_context_length: 1048576,
        capabilities: { completion_chat: true },
      },
      {
        id: 'mistral-large-4-0',
        aliases: [
          'mistral-large-4',
          'mistral-large-latest',
          'mistral-large-4',
          null,
          '',
        ],
        capabilities: { completion_chat: true },
        max_context_length: 262144,
      },
      {
        id: 'ft:custom',
        archived: false,
        capabilities: { completion_chat: true },
      },
      { id: 'retired', archived: true, aliases: ['old'] },
      { id: '../invalid', aliases: ['invalid-parent'] },
      {
        id: 'ocr',
        capabilities: { completion_chat: false },
        aliases: ['ocr-latest'],
      },
      { id: 'blocked', status: 'unavailable', aliases: ['blocked-latest'] },
      { id: 'custom', aliases: ['same', '../not-a-model'] },
      { id: 'same', max_context_length: 8192 },
    ];
    res.json(envelope ? { data: [...rows, { id: 'envelope-only' }] } : rows);
  });
  const provider = await listen(app);
  const service = new PluginService();
  const admin = upsertTestUser('model-refresh-mistral-admin', 'admin');
  await installProvider(service, 'mistral', provider.baseUrl, admin.id);
  try {
    for (const mode of [false, true]) {
      envelope = mode;
      const ids = await service.discoverModels('mistral', admin.id);
      assert.deepEqual(ids, [
        'mistral-5-0-nano',
        'mistral-5-nano',
        'mistral-5-flash',
        'mistral-5-0-flash',
        'mistral-large-4-0',
        'mistral-large-4',
        'mistral-large-latest',
        'ft:custom',
        'custom',
        'same',
        ...(mode ? ['envelope-only'] : []),
      ]);
      const plugin = await service.getPlugin('mistral', admin.id);
      for (const id of ids.slice(0, 4)) {
        assert.equal(plugin.model_context[id], 1048576, id);
        assert.equal(plugin.model_reasoning[id], true, id);
      }
      assert.equal(plugin.model_context['mistral-large-latest'], 262144);
      assert.equal(plugin.model_context.same, 8192);
    }
  } finally {
    await service.deletePlugin('mistral');
    await provider.close();
  }
});

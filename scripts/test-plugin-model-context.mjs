import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const catalog = await import(
  pathToFileURL(
    path.join(repoRoot, 'backend', 'dist', 'utils', 'pluginModelCatalog.js')
  ).href
);

test('a context window is read from whichever field the provider uses', () => {
  assert.equal(
    catalog.readModelContextLength({ id: 'a', context_length: 131072 }),
    131072
  );
  assert.equal(
    catalog.readModelContextLength({ id: 'a', context_window: 200000 }),
    200000
  );
  assert.equal(
    catalog.readModelContextLength({ id: 'a', inputTokenLimit: 1048576 }),
    1048576
  );
  assert.equal(
    catalog.readModelContextLength({ id: 'a', max_input_tokens: '8192' }),
    8192
  );
  assert.equal(
    catalog.readModelContextLength({ id: 'a', max_model_len: 1048576 }),
    1048576,
    'vLLM and SGLang servers report their window as max_model_len'
  );

  // The provider actually serving the model wins over the catalog-wide value.
  assert.equal(
    catalog.readModelContextLength({
      id: 'a',
      context_length: 131072,
      top_provider: { context_length: 32768 },
    }),
    32768
  );
});

test('a window that is not a token count is left out', () => {
  for (const entry of [
    { id: 'a' },
    { id: 'a', context_length: 0 },
    { id: 'a', context_length: -1 },
    { id: 'a', context_length: 1.5 },
    { id: 'a', context_length: 'unlimited' },
    { id: 'a', context_length: null },
  ]) {
    assert.equal(
      catalog.readModelContextLength(entry),
      undefined,
      `${JSON.stringify(entry)} should report no window`
    );
  }
  assert.equal(catalog.readModelContextLength(undefined), undefined);
});

test('a listing yields the windows of the models that publish one', () => {
  assert.deepEqual(
    catalog.readModelContextMap([
      { id: 'big', context_length: 200000 },
      { id: 'quiet' },
      { id: 'small', context_length: 8192 },
      { context_length: 4096 },
      'not-an-entry',
      null,
    ]),
    { big: 200000, small: 8192 }
  );
});

test('a catalog without windows is still a catalog, not a legacy one', () => {
  const serialized = catalog.serializeDiscoveredCatalog({
    models: ['a', 'b', 'a'],
  });
  assert.deepEqual(catalog.parseDiscoveredCatalog(serialized), {
    models: ['a', 'b'],
  });
  assert.equal(
    catalog.parseDiscoveredCatalog(serialized).legacy,
    undefined,
    'a provider that publishes no windows should not be re-discovered forever'
  );
});

test('a catalog with windows round-trips both halves', () => {
  const serialized = catalog.serializeDiscoveredCatalog({
    models: ['a', 'b'],
    modelContext: { a: 128000 },
  });
  assert.deepEqual(catalog.parseDiscoveredCatalog(serialized), {
    models: ['a', 'b'],
    modelContext: { a: 128000 },
  });
});

test('a catalog written before windows existed reads, and is refreshed', () => {
  assert.deepEqual(catalog.parseDiscoveredCatalog('["old-model", "", 7]'), {
    models: ['old-model'],
    legacy: true,
  });
});

test('an unreadable catalog reports nothing rather than guessing', () => {
  assert.deepEqual(catalog.parseDiscoveredCatalog('null'), { models: [] });
  // A version-1 object without the reasoning key predates reasoning capture
  // and earns one refresh, exactly like the plain-array form did for windows.
  assert.deepEqual(catalog.parseDiscoveredCatalog('{"version":1}'), {
    models: [],
    legacy: true,
  });
  assert.deepEqual(
    catalog.parseDiscoveredCatalog(
      '{"version":1,"models":["a"],"context":{"a":"wide"},"reasoning":{}}'
    ),
    { models: ['a'], legacy: true },
    'a window that is not a number is dropped, the models are kept'
  );
});

test('reasoning support is read from the listing or inferred from the name', () => {
  // OpenRouter-style: supported_parameters answers definitively both ways.
  assert.equal(
    catalog.readModelReasoningSupport({
      supported_parameters: ['temperature', 'reasoning'],
    }),
    true
  );
  assert.equal(
    catalog.readModelReasoningSupport({
      supported_parameters: ['temperature'],
    }),
    false
  );
  // A listing that says nothing stays unknown at this layer.
  assert.equal(catalog.readModelReasoningSupport({ id: 'gpt-4o' }), undefined);

  // Name heuristics for the listings that say nothing.
  assert.equal(catalog.inferReasoningFromModelId('gpt-4o'), false);
  assert.equal(catalog.inferReasoningFromModelId('gpt-5-mini'), true);
  assert.equal(catalog.inferReasoningFromModelId('o3-mini'), true);
  assert.equal(catalog.inferReasoningFromModelId('openai/gpt-oss-120b'), true);
  assert.equal(
    catalog.inferReasoningFromModelId('claude-3-5-sonnet-20241022'),
    false
  );
  assert.equal(catalog.inferReasoningFromModelId('claude-sonnet-4-5'), true);
  assert.equal(catalog.inferReasoningFromModelId('claude-3-7-sonnet'), true);
  assert.equal(catalog.inferReasoningFromModelId('gemini-2.0-flash'), false);
  assert.equal(catalog.inferReasoningFromModelId('gemini-2.5-flash'), true);
  assert.equal(catalog.inferReasoningFromModelId('deepseek/deepseek-r1'), true);
  assert.equal(
    catalog.inferReasoningFromModelId('totally-unknown-model'),
    undefined
  );
});

test('reasoning support round-trips through the stored catalog', () => {
  const entries = [
    { id: 'thinker', supported_parameters: ['reasoning'] },
    { id: 'plain', supported_parameters: ['temperature'] },
    { id: 'mystery' },
  ];
  const reasoning = catalog.readModelReasoningMap(entries);
  assert.deepEqual(reasoning, { thinker: true, plain: false });

  const parsed = catalog.parseDiscoveredCatalog(
    catalog.serializeDiscoveredCatalog({
      models: ['thinker', 'plain', 'mystery'],
      modelReasoning: reasoning,
    })
  );
  assert.deepEqual(parsed.modelReasoning, { thinker: true, plain: false });
  assert.notEqual(parsed.legacy, true, 'a fresh catalog is not legacy');
});

test('OpenRouter discovery offers interactive models and filters batch and input-only variants', () => {
  const callable = entry => catalog.isCallableListedModel('openrouter', entry);
  const image = {
    id: 'vendor/draw',
    architecture: { input_modalities: ['text'], output_modalities: ['image'] },
  };
  assert.equal(callable(image), false);
  assert.equal(
    catalog.isCallableListedModel('openrouter', image, 'media'),
    true
  );
  assert.equal(
    callable({
      id: 'vendor/both',
      architecture: { output_modalities: ['image', 'text'] },
    }),
    true
  );
  assert.equal(callable({ id: 'vendor/model:batch' }), false);
  assert.equal(callable({ id: 'vendor/model:tee' }), true);
  assert.equal(
    callable({ id: 'vendor/animate', required_input_modalities: ['image'] }),
    false
  );
  assert.equal(
    callable({
      id: 'vendor/transform',
      architecture: { input_modalities: ['audio'] },
    }),
    false
  );
  assert.equal(
    callable({
      id: 'vendor/draw',
      architecture: { input_modalities: ['text', 'image'] },
    }),
    true
  );
  assert.equal(
    catalog.isCallableListedModel('custom', { id: 'vendor/model:batch' }),
    true
  );
});

test('reasoning in refreshed provider catalogs keeps explicit metadata authoritative', () => {
  for (const id of [
    'gpt-6.3-astra',
    'openai.gpt-6.2-astra',
    'mistral-large-4',
    'mistral-small-2603',
    'mistral-5-nano',
    'mistral-5-0-nano',
    'mistral-5-flash',
    'mistral-5-0-flash',
    'deepseek-v4-1-flash-1214',
    'mistralai/mistral-5-nano',
    'mistralai/mistral-5-flash',
    'mistralai/NemoChonk-Nano-95B-A7B-Preview',
    'mistralai/NemoChonk-Flash-422B-A24B-Preview',
    'gemini-helium',
  ]) {
    assert.equal(catalog.inferReasoningFromModelId(id), true, id);
    assert.equal(
      catalog.readModelReasoningMap([{ id, supported_parameters: [] }])[id],
      false
    );
  }
});

test('every bundled model list has unique, valid IDs and a matching trusted definition', async () => {
  const {
    getPluginDefinitionFingerprint,
    BUNDLED_PLUGIN_DEFINITION_FINGERPRINTS,
  } = await import(
    pathToFileURL(
      path.join(
        repoRoot,
        'backend',
        'dist',
        'utils',
        'pluginDefinitionTrust.js'
      )
    ).href
  );
  const { validatePluginModel } = await import(
    pathToFileURL(
      path.join(repoRoot, 'backend', 'dist', 'utils', 'pluginValidation.js')
    ).href
  );
  const root = path.join(repoRoot, 'plugins');
  const files = readdirSync(root).filter(name => name.endsWith('.json'));
  assert.deepEqual(
    files.sort(),
    Object.keys(BUNDLED_PLUGIN_DEFINITION_FINGERPRINTS)
      .map(id => id + '.json')
      .sort()
  );
  for (const file of files) {
    const definition = JSON.parse(readFileSync(path.join(root, file), 'utf8'));
    assert.equal(file, definition.id + '.json');
    assert.equal(
      getPluginDefinitionFingerprint(definition),
      BUNDLED_PLUGIN_DEFINITION_FINGERPRINTS[definition.id],
      file
    );
    for (const [name, entry] of Object.entries({
      default: definition,
      ...definition.capabilities,
    })) {
      const models = entry.model_map;
      assert.equal(new Set(models).size, models.length, file + ' ' + name);
      for (const model of models) validatePluginModel(model);
    }
  }
});

test('refreshed media and hosted models are in the matching provider catalog', () => {
  const load = id =>
    JSON.parse(
      readFileSync(path.join(repoRoot, 'plugins', id + '.json'), 'utf8')
    );
  assert.deepEqual(
    load('openai-tts').model_map,
    load('openai-tts').capabilities.tts.model_map
  );
  assert.deepEqual(
    load('openai-tts').model_map,
    load('openai').capabilities.tts.model_map
  );
  const eleven = load('elevenlabs');
  assert.deepEqual(eleven.model_map, eleven.capabilities.tts.model_map);
  for (const id of ['eleven_v4', 'eleven_v4_turbo'])
    assert.ok(eleven.model_map.includes(id), id);
  for (const [plugin, capability, model] of [
    ['openrouter', 'tts', 'mistralai/voxtral-mini-tts-3-1'],
    ['openrouter', 'video', 'tbc/mischief-2'],
    ['openrouter', 'image', 'google/gemini-nano-banana-3'],
    ['openrouter', 'audio', 'google/lyria-4'],
    ['openai', 'stt', 'gpt-transcribe'],
    ['openai', 'stt', 'gpt-4o-transcribe-diarize'],
    ['openai', 'stt', 'gpt-4o-mini-transcribe-2025-12-15'],
    ['openai', 'tts', 'gpt-4o-mini-tts-2025-03-20'],
    ['openai-tts', 'tts', 'gpt-4o-mini-tts-2025-12-15'],
    ['openai', null, 'gpt-4o-2024-11-20'],
    ['openai', null, 'gpt-audio-mini-2025-12-15'],
    ['openrouter', 'decision', 'subquadratic/subq-snap-1.3'],
    ['openrouter', null, 'google/gemini-nano-banana-3'],
    ['openai', 'image', 'gpt-image-2.6-sunburst'],
    ['huggingface', null, 'RadixArk/DaisyRose-27B'],
    ['openai', null, 'chat-latest'],
    ['groq', null, 'qwen/qwen3.8-27b'],
    ['modal', null, 'minimax/minimax-m4'],
    ['mistral', null, 'mistral-large-latest'],
    ['mistral', null, 'mistral-5-flash'],
    ['mistral', null, 'mistral-5-nano'],
    ['mistral', null, 'deepseek-v4-1-flash-1214'],
  ]) {
    const manifest = load(plugin);
    assert.ok(
      (capability
        ? manifest.capabilities[capability]
        : manifest
      ).model_map.includes(model),
      model
    );
  }
  assert.ok(!load('openrouter').model_map.some(id => id.endsWith(':batch')));
});

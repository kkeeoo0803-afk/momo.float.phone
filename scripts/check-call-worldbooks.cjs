// Offline regression checks. No network or speech synthesis.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const assert = require('node:assert/strict');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const storage = read('lib/settings-storage.ts');
const bindingSource = storage.slice(storage.indexOf('export function mergeGlobalWorldBookIds('), storage.indexOf('/**\n * Resolve auxiliary API config'));
const exportsObject = {};
vm.runInNewContext(ts.transpileModule(bindingSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports: exportsObject, Set });
const config = {
  globalDefaults: { worldBookIds: ['shared'], callWorldBookIds: ['fallback'] },
  appDefaults: { chat: { callWorldBookIds: ['app'] } },
  characterBindings: [
    { characterId: 'a', defaults: { worldBookIds: ['lore-a'], callWorldBookIds: ['voice-a'] }, appOverrides: {} },
    { characterId: 'b', defaults: { callWorldBookIds: ['voice-b'] }, appOverrides: {} },
  ],
};
const resolve = exportsObject.resolveBinding;
const a = resolve(config, 'a', 'chat');
const b = resolve(config, 'b', 'chat');
assert.deepEqual(Array.from(a.callWorldBookIds), ['voice-a']);
assert.deepEqual(Array.from(b.callWorldBookIds), ['voice-b']);
assert.deepEqual(Array.from(a.worldBookIds), ['shared', 'lore-a']);
assert.deepEqual(Array.from(resolve(config, 'unknown', 'chat').callWorldBookIds), ['app']);
assert.deepEqual(Array.from(resolve(config, 'unknown', 'group_chat').callWorldBookIds), ['fallback']);
config.characterBindings[0].appOverrides.group_chat = { callWorldBookIds: ['group-a'] };
assert.deepEqual(Array.from(resolve(config, 'a', 'group_chat').callWorldBookIds), ['group-a']);
function selectedBooks(file, slot, tags, override) {
  const source = read(file);
  const start = source.indexOf('const callWorldBookIds =');
  const end = source.indexOf('const worldBooks =', start);
  assert.ok(start >= 0 && end > start);
  const snippet = source.slice(start, end);
  return Array.from(vm.runInNewContext(`${snippet}\nworldBookIds;`, {
    activeSlot: slot, charSlot: slot, activeAppTags: tags,
    options: { appTags: tags, worldBookIdsOverride: override },
    promptProfile: undefined, resolvedAppId: 'chat',
    mergeAppTags: tags => tags, Set,
  }));
}
for (const file of ['lib/chat-engine.ts', 'lib/group-chat-engine.ts']) {
  assert.deepEqual(selectedBooks(file, a, ['chat']), ['shared', 'lore-a']);
  assert.deepEqual(selectedBooks(file, a, ['chat', 'voice']), ['shared', 'lore-a', 'voice-a']);
  assert.deepEqual(selectedBooks(file, b, ['group_chat', 'video']), ['shared', 'voice-b']);
  assert.deepEqual(selectedBooks(file, { worldBookIds: ['same'], callWorldBookIds: ['same'] }, ['voice']), ['same']);
  assert.deepEqual(selectedBooks(file, { worldBookIds: ['old'] }, ['voice']), ['old']);
}
assert.deepEqual(selectedBooks('lib/chat-engine.ts', a, ['voice'], ['explicit']), ['explicit']);
console.log('PASS call world books: character isolation, inheritance, voice/video activation, normal chat exclusion, deduplication, legacy fallback, explicit override');

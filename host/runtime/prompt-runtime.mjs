import { join } from 'node:path';
import { readJson, writePrivate } from '../server/storage.mjs';
import { promptDigest, promptId, promptRoles, validatePrompt } from '../server/prompt-settings.mjs';
function memoryAccessDirective(memoryRoot) {
    const root = memoryRoot.replace(/\/+$/, '') || '/';
    return [
        `Memory access is configured for this turn: agent memory is mounted read-only at ${root}/agents and shared user memory at ${root}/user-memory.`,
        'Use memory proactively whenever it can affect the answer, without waiting for the user to ask. The normal Memory sections may already include profile and recent facts; when you need older or omitted facts, inspect the corresponding files with Read or Shell on your own computer.',
        'These mounts are read-only: do not try to create, edit or delete files under them.',
        'Do not repeat an earlier turn\'s "not mounted" or "not readable" result without rechecking in the current turn.',
        'A missing monthly log means that no file has been recorded for that month yet, not that the entire memory volume is unavailable.',
    ].join(' ');
}
// The original voice runtime asks for plain text in each hidden voice-call turn,
// while the base prompt makes SendToUser the only channel. State the exception at
// the same level so a model that ranks system instructions first can speak.
export const VOICE_CALL_DIRECTIVE = [
    "Voice calls are enabled. A hidden turn that introduces itself as the user's active voice call request is the one exception to SendToUser being your only voice: while the caller is on the line, your plain assistant text on that turn is read aloud to them, and a SendToUser message is not.",
    'On such a turn, give the spoken answer as plain text and do not also put it in SendToUser. Use SendToUser there only for something that must appear on screen, such as a link or file they asked for.',
    'Every other turn follows the normal SendToUser rule.',
].join(' ');
/** Only base instructions are catalogued. Profile, memory, skills and user content stay in the original assembler. */
export async function installLocalPromptPolicy(directory, library, { pollMs = 1000, revision = 'local', memoryRoot = process.env.SAND_DATA_ROOT ?? '/data/runtime/host-data', memoryMounts = process.env.GROKBOT_HOST_MEMORY_MOUNTS === '1', } = {}) {
    const settingsPath = join(directory, 'prompt-settings.json');
    const catalogPath = join(directory, 'prompt-catalog.json');
    const voicePath = join(directory, 'voice.json');
    let settings = { version: 1, entries: {} };
    const catalog = await readJson(catalogPath, { version: 1, entries: [] });
    let tail = Promise.resolve();
    let reading = false;
    let stopped = false;
    let voiceCalls = false;
    const flush = () => {
        const snapshot = JSON.stringify(catalog);
        tail = tail.catch(() => { }).then(() => writePrivate(catalogPath, snapshot));
        tail.catch(error => console.warn('[prompt-catalog]', error.name));
        return tail;
    };
    function observe(role, original, observed = true) {
        if (!promptRoles.includes(role) || typeof original !== 'string')
            return null;
        try {
            validatePrompt(original);
        }
        catch {
            return null;
        }
        const id = promptId(role, original);
        const old = catalog.entries.find(item => item.id === id);
        if (old) {
            if (observed && !old.observed) {
                old.observed = true;
                old.observedAt = Date.now();
                void flush();
            }
            return id;
        }
        catalog.entries.push({ id, role, original, digest: promptDigest(original), observedAt: Date.now(), observed,
            source: `${revision} · system-prompt-assembly` });
        catalog.entries = catalog.entries.slice(-100);
        void flush();
        return id;
    }
    async function refresh() {
        if (stopped || reading)
            return;
        reading = true;
        try {
            // The admin service owns voice.json; only its enabled switch matters here.
            try {
                const voice = await readJson(voicePath, null);
                voiceCalls = voice !== null && typeof voice === 'object' && 'enabled' in voice && voice.enabled === true;
            }
            catch {
                voiceCalls = false;
            }
            const value = await readJson(settingsPath, { version: 1, entries: {} });
            if (value.version !== 1 || !value.entries || typeof value.entries !== 'object')
                throw new Error('Invalid prompt settings');
            settings = value;
        }
        finally {
            reading = false;
        }
    }
    await refresh();
    const bindings = library?.getPromptToolsRecoveryBindings?.();
    if (bindings) {
        const flags = { cloudAgentsEnabled: false, dynamicToolsEnabled: false, multiMachineLocalExecEnabled: false, voiceCallEnabled: false };
        observe('parent', bindings.sandBaseSystemPromptVariant({ ...flags }), false);
        observe('automation', bindings.sandAutomationSubagentSystemPromptVariant(flags), false);
        for (const role of ['generalPurpose', 'computerUse', 'browserUse'])
            observe(role, bindings.buildSandSubagentSystemPrompt({ subagentType: role, readonly: false }), false);
    }
    await tail;
    const policy = {
        snapshot() {
            const frozen = structuredClone(settings.entries);
            const voice = voiceCalls;
            let id;
            let assembly;
            let tools;
            function publish() {
                if (!id || !assembly)
                    return;
                const item = catalog.entries.find(entry => entry.id === id);
                if (!item)
                    return;
                item.preview = { at: Date.now(), revision: frozen[id]?.revisions?.at(-1)?.number ?? 0,
                    base: assembly.base, sections: assembly.sections, tools: tools ?? null };
                void flush();
            }
            const render = (role, original) => {
                id = observe(role, original);
                if (!id)
                    return original;
                const selected = frozen[id]?.revisions?.at(-1)?.content;
                let rendered = original;
                if (selected !== undefined) {
                    try {
                        rendered = validatePrompt(selected);
                    }
                    catch {
                        rendered = original;
                    }
                }
                if (role !== 'parent')
                    return rendered;
                const directives = [memoryMounts && memoryAccessDirective(memoryRoot), voice && VOICE_CALL_DIRECTIVE];
                for (const directive of directives.filter(Boolean)) {
                    try {
                        rendered = validatePrompt(`${rendered.trimEnd()}\n\n${directive}`);
                    }
                    catch {
                        // Too long for the prompt limit; keep what fits.
                    }
                }
                return rendered;
            };
            render.recordAssembly = (value) => { assembly = value; publish(); };
            render.recordTools = (values) => {
                tools = values.filter((value) => typeof value.name === 'string').map(value => ({ name: value.name.slice(0, 150),
                    source: /MCP/i.test(value.identifier ?? '') || /^mcp[_.]/i.test(value.name) ? 'MCP' : 'Harness',
                    identifier: typeof value.identifier === 'string' ? value.identifier.slice(0, 150) : '',
                    placement: value.placement === 'dynamic' ? 'dynamic' : 'static', enabled: true }));
                publish();
            };
            return render;
        },
    };
    const runtime = globalThis;
    const previous = runtime.__grokbotPromptPolicy;
    if (previous)
        throw new Error('A prompt policy is already installed');
    runtime.__grokbotPromptPolicy = policy;
    const timer = setInterval(() => refresh().catch(error => console.warn('[prompt-policy]', error.name)), pollMs);
    timer.unref();
    return { refresh, flush: () => tail, snapshot: policy.snapshot, async close() {
            stopped = true;
            clearInterval(timer);
            if (runtime.__grokbotPromptPolicy === policy)
                Reflect.deleteProperty(runtime, '__grokbotPromptPolicy');
            await tail;
        } };
}

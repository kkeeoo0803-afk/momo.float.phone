// No network, credentials or paid speech requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
function load(file, dependencies = {}) {
    const exports = {};
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    new Function('exports', 'require', code)(exports, id => dependencies[id] || {});
    return exports;
}
const spatial = load('lib/spatial-route.ts');
const rt = load('lib/binaural-rt.ts', { './spatial-route': spatial });
class Param {
    constructor() { this.value = 0; this.events = []; }
    setValueAtTime(value, time) { this.events.push({ value, time, set: true }); }
    linearRampToValueAtTime(value, time) { this.events.push({ value, time }); }
    cancelScheduledValues() {}
}
const node = () => ({ connect() {}, disconnect() {} });
(async () => {
    for (const route of [[90], [0, 90, 180, 270, 360], [350, 10], [{ angle: 0, distance: .8 }, { angle: 180, distance: .12, transition: 'quick' }]]) {
        const panners = [], gains = [];
        const ctx = {
            currentTime: 0,
            createGain() { const gain = Object.assign(node(), { gain: new Param() }); gains.push(gain); return gain; },
            createPanner() { const panner = Object.assign(node(), { positionX: new Param(), positionY: new Param(), positionZ: new Param() }); panners.push(panner); return panner; },
            createChannelSplitter: node, createChannelMerger: node,
            createBiquadFilter() { return Object.assign(node(), { frequency: new Param(), Q: new Param(), gain: new Param() }); },
        };
        const chain = await rt.createMorphChain(ctx);
        chain.schedule(route, null, 0, 8);
        assert.ok(panners.length > 0 && panners.length <= 24);
        for (const panner of panners) {
            assert.equal(panner.panningModel, 'HRTF');
            for (const param of [panner.positionX, panner.positionY, panner.positionZ]) assert.equal(param.events.length, 0, 'HRTF directions must stay fixed during playback');
            assert.ok(Math.abs(panner.positionX.value ** 2 + panner.positionZ.value ** 2 - 1) < 1e-8);
        }
        // Direction gain nodes are allocated after mono/mix/output and two ear gains.
        const directional = gains.slice(5);
        assert.equal(directional.length, panners.length);
        const times = new Set(directional.flatMap(item => item.gain.events.map(event => event.time)));
        for (const time of times) {
            const values = directional.map(item => item.gain.events.filter(event => event.time <= time).at(-1)?.value ?? 0);
            assert.ok(values.every(value => value >= 0 && value <= 1));
            assert.ok(Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) < 1e-7, 'adjacent HRTF weights must sum to one');
        }
        chain.dispose();
    }
    console.log('PASS fixed HRTF positions, full-circle directions, bounded nodes, wraparound, near-ear quick routes and continuous gain weights');
})().catch(error => { console.error(error); process.exitCode = 1; });

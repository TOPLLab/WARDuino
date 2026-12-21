const assert = require('node:assert/strict');
const {execFileSync, spawn} = require('node:child_process');
const {once} = require('node:events');
const {mkdtempSync, readFileSync, rmSync} = require('node:fs');
const net = require('node:net');
const {tmpdir} = require('node:os');
const {join, resolve} = require('node:path');
const {createInterface} = require('node:readline');
const {DebugFrameDecoder, DebugProtocol: proto, encodeFrame} = require('latch');
const {comparePayload} = require('./compare.cjs');

const {Command, NotificationType} = proto;

function request(legacy, action, arg) {
    if (legacy) {
        const hex32 = (word) => word.toString(16).padStart(8, '0');
        const hex = {
            run: '01', halt: '02', pause: '03', step: '04', snapshot: '60',
            breakpoint: () => '06' + hex32(arg),
            continueFor: () => '08' + hex32(arg),
            policy: () => {
                if (!arg) return '6100';
                const {interval, minimum, sections} = arg;
                // Legacy selectors are one-byte IDs; these scenarios fit in
                // single-byte unsigned LEB128 lengths and return counts.
                const tracing = sections === null ? '02' :
                    '03' + Buffer.from([minimum, sections.length, ...sections]).toString('hex');
                return '61' + tracing + hex32(interval);
            },
        }[action];
        return Buffer.from(`${typeof hex === 'function' ? hex() : hex}\n`);
    }

    const empty = new Uint8Array();
    const [type, payload = empty] = {
        run: () => [Command.COMMAND_RUN],
        halt: () => [Command.COMMAND_HALT],
        pause: () => [Command.COMMAND_PAUSE],
        step: () => [Command.COMMAND_STEP],
        snapshot: () => [Command.COMMAND_SNAPSHOT],
        breakpoint: () => [Command.COMMAND_ADD_BREAKPOINT,
            proto.CodeLocation.encode({moduleIndex: 0, programCounter: arg}).finish()],
        continueFor: () => [Command.COMMAND_CONTINUE_FOR,
            proto.ContinueFor.encode({count: arg}).finish()],
        policy: () => {
            if (!arg) return [Command.COMMAND_SET_SNAPSHOT_POLICY];
            const mask = Buffer.alloc(arg.sections === null ? 0 : 2);
            for (const id of arg.sections ?? []) mask[(id - 1) >> 3] |= 1 << ((id - 1) % 8);
            return [Command.COMMAND_SET_SNAPSHOT_POLICY, proto.SnapshotPolicyConfig.encode({
                policy: proto.SnapshotPolicy.SNAPSHOT_POLICY_CHECKPOINTING,
                interval: arg.interval,
                minimumReturnCount: arg.minimum,
                selectedState: mask,
            }).finish()];
        },
    }[action]();
    return encodeFrame({type, payload});
}

function legacyJson(text) {
    return JSON.parse(text, (key, value, context) => {
        if (key === 'value' && typeof value === 'number' && !Number.isSafeInteger(value)) {
            return BigInt(context.source);
        }
        if (value?.type === 'i64') value.value = BigInt(value.value);
        return value;
    });
}

async function* notifications(socket, legacy) {
    if (legacy) {
        for await (const line of createInterface({input: socket, crlfDelay: Infinity})) {
            if (/^Interrupt: [\da-f]+$/.test(line)) continue; // release command echo
            if (line.startsWith('CHECKPOINT ')) {
                yield ['checkpoint', legacyJson(line.slice('CHECKPOINT '.length))];
            } else if (line.startsWith('{')) {
                yield ['snapshot', legacyJson(line)];
            } else if (/^AT \d+!$/.test(line)) {
                yield ['breakpoint', Number(line.slice(3, -1))];
            } else if (/^BP \d+!$/.test(line)) {
                yield ['breakpoint set', Number(line.slice(3, -1))];
            } else {
                const kind = {
                    'GO!': 'continued', 'STEP!': 'stepped', 'DONE!': 'paused',
                    'PAUSE!': 'paused', 'STOP!': 'halted',
                }[line];
                yield kind ? [kind] : ['legacy message', line];
            }
        }
        return;
    }

    const decoder = new DebugFrameDecoder();
    for await (const chunk of socket) {
        for (const {type, payload} of decoder.push(chunk)) {
            const name = NotificationType[type]?.replace('NOTIFICATION_', '').toLowerCase();
            switch (type) {
                case NotificationType.NOTIFICATION_CHECKPOINT:
                    yield ['checkpoint', proto.Checkpoint.decode(payload)];
                    break;
                case NotificationType.NOTIFICATION_SNAPSHOT:
                    yield ['snapshot', proto.Snapshot.decode(payload)];
                    break;
                case NotificationType.NOTIFICATION_HIT_BREAKPOINT: {
                    const location = proto.CodeLocation.decode(payload);
                    assert.equal(location.moduleIndex, 0);
                    yield ['breakpoint', location.programCounter];
                    break;
                }
                case NotificationType.NOTIFICATION_OPERATION_RESULT:
                    yield ['operation result', proto.OperationResult.decode(payload)];
                    break;
                default:
                    yield payload.length ? [name ?? `type ${type}`, Buffer.from(payload)] :
                        [name ?? `type ${type}`];
            }
        }
    }
}

async function withEmulator(binary, wasm, useSocket) {
    const reservation = net.createServer().listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const {port} = reservation.address();
    await new Promise((done) => reservation.close(done));

    const child = spawn(binary, [wasm, '--paused', '--socket', String(port)],
        {stdio: ['ignore', 'pipe', 'inherit'], signal: AbortSignal.timeout(10000)});
    // Let stdout close on spawn failure or startup timeout.
    let childError;
    child.on('error', (error) => { childError = error; });
    let socket;
    try {
        const listening = `Listening on port 127.0.0.1:${port}`;
        let banner = '';
        for await (const chunk of child.stdout.iterator({destroyOnReturn: false})) {
            banner += chunk;
            if (banner.includes(listening)) break;
        }
        assert(banner.includes(listening), childError?.message ?? (banner || 'Emulator did not listen'));
        child.stdout.resume();
        socket = net.createConnection({host: '127.0.0.1', port});
        await once(socket, 'connect');
        return await useSocket(socket);
    } finally {
        socket?.destroy();
        child.kill();
    }
}

function detectLegacy(binary, wasm) {
    // Probe a separate session so the reply never enters the transcript.
    // "60\n" requests a snapshot in the release protocol. Its first byte is
    // not a protobuf command, so the refactor replies with UnknownCommand.
    return withEmulator(binary, wasm, async (socket) => {
        socket.write(request(true, 'snapshot'));
        for await (const chunk of socket) {
            if (chunk[0] === 0x49 || chunk[0] === 0x7b) return true; // 'I' or '{'
            if (chunk[0] === NotificationType.NOTIFICATION_UNKNOWN_COMMAND) return false;
            throw new Error(`${binary}: unrecognized debugger reply (0x${chunk[0].toString(16)})`);
        }
        throw new Error(`${binary}: no reply to debugger protocol probe`);
    });
}

function record(binary, wasm, legacy, scenario) {
    return withEmulator(binary, wasm, async (socket) => {
        const incoming = notifications(socket, legacy);
        const send = (...commands) => socket.write(Buffer.concat(
            commands.map(([action, arg]) => request(legacy, action, arg))));
        const transcript = [];
        let messages;
        let pendingBreakpoint;
        const phase = (name) => {
            messages = [];
            transcript.push({name, messages});
        };
        const readThrough = async (target) => {
            for (;;) {
                const {value, done} = await incoming.next();
                assert(!done, `${binary}: connection closed ` +
                    `waiting for ${target} during "${transcript.at(-1).name}"`);
                let [kind, payload] = value;
                if (pendingBreakpoint !== undefined && kind === 'operation result' &&
                    payload.command === Command.COMMAND_ADD_BREAKPOINT && payload.success) {
                    // Legacy echoes the address; protobuf acknowledges the
                    // command. The breakpoint hit still supplies its own PC.
                    [kind, payload] = ['breakpoint set', pendingBreakpoint];
                    pendingBreakpoint = undefined;
                }
                messages.push([kind, payload]);
                if (kind === target) return payload;
            }
        };

        phase('enable, then pause');
        send(['policy', scenario], ['pause'], ['snapshot']);
        await readThrough('snapshot');

        phase('step');
        send(['step']);
        await readThrough('stepped');
        send(['snapshot']);
        await readThrough('snapshot');

        if (scenario.breakpoint) {
            phase('continue for zero instructions');
            send(['continueFor', 0]);
            await readThrough('paused');
            send(['snapshot']);
            await readThrough('snapshot');
        }

        phase('continue for 12 instructions');
        send(['continueFor', 12]);
        await readThrough('paused');
        send(['snapshot']);
        const stoppedAt = await readThrough('snapshot');

        if (scenario.breakpoint) {
            phase('run to breakpoint');
            const address = legacy ? stoppedAt.pc : stoppedAt.programCounter;
            if (!legacy) pendingBreakpoint = address;
            send(['breakpoint', address], ['run']);
            await readThrough('breakpoint');

            phase('disable checkpointing');
            send(['policy'], ['snapshot']);
            await readThrough('snapshot');
        }

        phase('halt');
        send(['halt']);
        await readThrough('halted');
        for await (const message of incoming) messages.push(message);
        return transcript;
    });
}

function diff(baseline, candidate, baselineLegacy, candidateLegacy, imports) {
    let matches = true;
    for (const [index, actual] of candidate.entries()) {
        const expected = baseline[index].messages;
        const baselineOrder = expected.map(([kind]) => kind);
        const candidateOrder = actual.messages.map(([kind]) => kind);
        try {
            assert.deepEqual(candidateOrder, baselineOrder);
        } catch {
            matches = false;
            console.error(`  ${actual.name} — notification order\n` +
                `    baseline:  ${baselineOrder.join(' → ')}\n` +
                `    candidate: ${candidateOrder.join(' → ')}`);
        }
        // Check payloads even when there are extra notifications. This never
        // excuses a count/order mismatch above.
        for (const kind of new Set(baselineOrder)) {
            const oldPayloads = expected.filter(([name]) => name === kind);
            const newPayloads = actual.messages.filter(([name]) => name === kind);
            for (let i = 0; i < Math.min(oldPayloads.length, newPayloads.length); i++) {
                try {
                    const oldPayload = oldPayloads[i][1];
                    const newPayload = newPayloads[i][1];
                    if (baselineLegacy === candidateLegacy) {
                        assert.deepEqual(newPayload, oldPayload);
                    } else if (baselineLegacy) {
                        comparePayload(kind, oldPayload, newPayload, imports);
                    } else {
                        comparePayload(kind, newPayload, oldPayload, imports);
                    }
                } catch (error) {
                    matches = false;
                    console.error(`  ${actual.name} — ${kind} #${i + 1}: ${error.message}`);
                    break;
                }
            }
        }
    }
    return matches;
}

async function main() {
    const [baseline, candidate] = process.argv.slice(2).map((path) => resolve(path));
    if (!baseline || !candidate) {
        throw new Error('Usage: node run.cjs <baseline-wdcli> <candidate-wdcli>');
    }
    const scenarios = [
        {program: 'counter', name: 'periodic full', interval: 4, minimum: 0,
            sections: null, breakpoint: true},
        {program: 'counter', name: 'explicit empty selection', interval: 4, minimum: 0,
            sections: []},
        {program: 'calls', name: 'primitive results only', interval: 0xffffffff, minimum: 1,
            sections: [1, 3, 8]},
        {program: 'memory', name: 'selected plus periodic full', interval: 4, minimum: 0,
            sections: [1, 6]},
    ];
    const scratch = mkdtempSync(join(tmpdir(), 'warduino-differential-'));
    try {
        for (const program of new Set(scenarios.map(({program}) => program))) {
            execFileSync(process.env.WAT2WASM ?? 'wat2wasm',
                [join(__dirname, `${program}.wat`), '-o', join(scratch, `${program}.wasm`)],
                {stdio: ['ignore', 'pipe', 'inherit']});
        }
        const baselineLegacy = await detectLegacy(baseline, join(scratch, 'counter.wasm'));
        const candidateLegacy = await detectLegacy(candidate, join(scratch, 'counter.wasm'));
        console.log(`Baseline: ${baselineLegacy ? 'legacy' : 'protobuf'}; ` +
            `candidate: ${candidateLegacy ? 'legacy' : 'protobuf'}`);
        for (const scenario of scenarios) {
            const wasm = join(scratch, `${scenario.program}.wasm`);
            const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(wasm)))
                .filter(({kind}) => kind === 'function').map(({name}) => name);
            console.log(`${scenario.program}: ${scenario.name}`);
            try {
                const oldSession = await record(baseline, wasm, baselineLegacy, scenario);
                const newSession = await record(candidate, wasm, candidateLegacy, scenario);
                if (diff(oldSession, newSession, baselineLegacy, candidateLegacy, imports)) {
                    console.log('  match');
                } else {
                    process.exitCode = 1;
                }
            } catch (error) {
                console.error(`  ${error.message}`);
                process.exitCode = 1;
            }
        }
    } finally {
        rmSync(scratch, {recursive: true, force: true});
    }
}

main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});

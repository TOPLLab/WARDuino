const assert = require('node:assert/strict');

// Convert the protobuf RLE to the release's [byte, count, ...] representation.
function memoryRuns(memory) {
    const runs = [];
    let remaining = memory.pages * 65536;
    for (let offset = 0; offset < memory.bytes.length;) {
        let count = 0;
        let shift = 0;
        let byte;
        do {
            assert(offset < memory.bytes.length && shift < 35, 'Invalid RLE length');
            byte = memory.bytes[offset++];
            count += (byte & 127) * 2 ** shift;
            shift += 7;
        } while (byte & 128);
        assert(count > 0 && count <= remaining && offset < memory.bytes.length,
            'Invalid RLE run');
        remaining -= count;
        const value = memory.bytes[offset++];
        if (runs.at(-2) === value) runs[runs.length - 1] += count;
        else runs.push(value, count);
    }
    assert.equal(remaining, 0, 'RLE must cover all pages');
    return runs;
}

function stackValue(value) {
    const {index: idx, i32Bits, i64Bits, f32Bits, f64Bits} = value;
    if (i32Bits !== undefined) return {idx, type: 'i32', value: i32Bits};
    if (i64Bits !== undefined) {
        return {idx, type: 'i64', value: BigInt(i64Bits)};
    }
    if (f32Bits !== undefined) return {idx, type: 'F32', value: String(f32Bits)};
    if (f64Bits !== undefined) return {idx, type: 'F64', value: String(f64Bits)};
    assert.fail(`Missing numeric value at stack/global index ${idx}`);
}

function primitiveWords(values) {
    return values.map((value, index) => {
        assert.equal(value.index, index);
        assert.notEqual(value.i32Bits, undefined);
        return value.i32Bits | 0; // the release prints each raw word with %d
    });
}

function snapshotInReleaseFormat(snapshot, legacy, imports) {
    assert(snapshot, 'Missing snapshot');
    const {memory, table, queue, callbacks} = snapshot;
    const result = {};
    // Proto3 cannot distinguish absent scalars/repeated fields from their
    // defaults. Use release presence only when the protobuf value is a default.
    const field = (key, value, present = value !== undefined) => {
        if (present || (value !== undefined && Object.hasOwn(legacy, key))) {
            result[key] = value;
        }
    };
    const list = (key, values) => field(key, values, values.length !== 0);
    field('pc', snapshot.programCounter, snapshot.programCounter !== 0);
    list('breakpoints', snapshot.breakpoints);
    list('callstack', snapshot.callstack.map((frame, idx) => ({
        idx, type: frame.type, fidx: `0x${frame.functionIndex.toString(16)}`,
        sp: frame.stackPointer | 0, fp: frame.framePointer | 0,
        block_key: [0, 0xff, 0xfe].includes(frame.type) ? 0 : frame.start,
        ra: frame.returnAddress === 0 ? -1 : frame.returnAddress | 0,
    })));
    list('globals', snapshot.globals.map(stackValue));
    list('stack', snapshot.stack.map(stackValue));
    field('table', table && {init: table.initial, max: table.maximum | 0, elements: table.entries});
    field('memory', memory && {init: memory.initial, max: memory.maximum | 0,
        pages: memory.pages, bytes: memoryRuns(memory)});
    field('br_table', {size: `0x${snapshot.branchTable.length.toString(16)}`,
        labels: snapshot.branchTable}, snapshot.branchTable.length !== 0);
    field('callbacks', callbacks?.entries.map((entry) => ({
        callbackid: entry.topic, tableIndexes: entry.tableIndexes,
    })));
    field('events', queue?.events.map((event) => ({
        topic: Buffer.from(event.topic).toString(), payload: Buffer.from(event.payload).toString(),
    })));
    list('io', snapshot.io);
    list('overrides', snapshot.overrides.map((override) => ({
        fidx: imports.indexOf(override.primitiveName),
        args: override.argumentWords.map((word) => word | 0),
        return_value: override.result | 0,
    })));
    return result;
}

function comparePayload(kind, legacy, protobuf, imports) {
    if (kind === 'snapshot') {
        assert.deepEqual(snapshotInReleaseFormat(protobuf, legacy, imports), legacy);
    } else if (kind === 'checkpoint') {
        const checkpoint = {
            instructions_executed: protobuf.instructionCount,
            snapshot: snapshotInReleaseFormat(protobuf.snapshot, legacy.snapshot, imports),
        };
        if (protobuf.hasPrimitiveCall) {
            checkpoint.fidx_called = protobuf.primitiveFunctionIndex;
            checkpoint.args = primitiveWords(protobuf.arguments);
            checkpoint.returns = primitiveWords(protobuf.results);
        } else {
            assert.equal(protobuf.primitiveFunctionIndex, 0);
            assert.deepEqual(protobuf.arguments, []);
            assert.deepEqual(protobuf.results, []);
        }
        assert.deepEqual(checkpoint, legacy);
    } else {
        assert.deepEqual(protobuf, legacy);
    }
}

module.exports = {comparePayload};

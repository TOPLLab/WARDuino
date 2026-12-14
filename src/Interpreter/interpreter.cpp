#include "interpreter.h"

#include <cmath>
#include <cstring>

#include "../Memory/mem.h"
#include "../Utils/macros.h"
#include "../Utils/util.h"
#include "../WARDuino/CallbackHandler.h"
#include "instructions.h"

void Interpreter::push_block(Module *m, Block *block, int sp) {
    ExecutionContext *ectx = m->warduino->execution_context;

    ectx->csp += 1;
    ectx->callstack[ectx->csp].block = block;
    ectx->callstack[ectx->csp].sp = sp;
    ectx->callstack[ectx->csp].fp = ectx->fp;
    ectx->callstack[ectx->csp].ra_ptr = ectx->pc_ptr;

    ectx->callstack[ectx->csp].module = m;
}

Block *Interpreter::pop_block(Module *m) {
    ExecutionContext *ectx = m->warduino->execution_context;
    Frame *frame = &ectx->callstack[ectx->csp--];
    Type *t = frame->block->type;

    if (frame->block->block_type == 0xff) {
        CallbackHandler::resolving_event = false;
        // free if event guard
        free(frame->block);
        frame->block = nullptr;
        frame = &ectx->callstack[ectx->csp--];
        t = frame->block->type;
    }

    if (frame->block->block_type == 0xfe) {
        m->warduino->program_state = PROXYhalt;
        m->warduino->debugger->sendProxyCallResult(m);
        // free if proxy guard
        free(frame->block);
        frame->block = nullptr;
        frame = &ectx->callstack[ectx->csp--];
        t = frame->block->type;
    }

    // TODO: validate return value if there is one

    ectx->fp = frame->fp;  // Restore frame pointer

    // Validate the return value
    for (uint32_t i = 0; i < t->result_count; i++) {
        if (ectx->stack[ectx->sp - (t->result_count - 1 - i)].value_type !=
            t->results[i]) {
            sprintf(exception, "call type mismatch");
            return nullptr;
        }
    }
    // Restore stack pointer
    if (t->result_count > 0) {
        for (uint32_t i = 0; i < t->result_count; i++) {
            ectx->stack[frame->sp + 1 + i] =
                ectx->stack[ectx->sp - (t->result_count - 1) + i];
        }
        ectx->sp = frame->sp + t->result_count;
    } else {
        if (frame->sp < ectx->sp) {
            ectx->sp = frame->sp;
        }
    }

    if (frame->block->block_type == 0x00) {
        // Function, set pc to return address
        ectx->pc_ptr = frame->ra_ptr;

        if (ectx->csp >= 0) {
            Module *caller_module = ectx->callstack[ectx->csp].module;
            if (caller_module != m) {
                m->warduino->switch_to_module(caller_module);
            }
        }
    }

    return frame->block;
}

void Interpreter::setup_call(Module *m, uint32_t fidx) {
    ExecutionContext *ectx = m->warduino->execution_context;
    Block *func = &m->functions[fidx];
    Type *type = func->type;

    // Push current frame on the call stack
    push_block(m, func, ectx->sp - type->param_count);

#if TRACE
    dbg_warn("  >> fn0x%x(%d) %s(", fidx, fidx,
             func->export_name
                 ? func->export_name
                 : "") for (int p = ((int)type->param_count) - 1; p >= 0; p--) {
        dbg_warn("%s%s", value_repr(&ectx->stack[ectx->sp - p]), p ? " " : "");
    }
    dbg_warn("), %d locals, %d results\n", func->local_count,
             type->result_count);
#endif

    // Push locals (dropping extras)
    ectx->fp = ectx->sp - ((int)type->param_count) + 1;
    // TODO: validate arguments vs formal params

    // Push function locals
    for (uint32_t lidx = 0; lidx < func->local_count; lidx++) {
        ectx->sp += 1;
#if DEBUG || TRACE || WARN || INFO
        if (ectx->sp >= STACK_SIZE) {
            FATAL("WebAssembly stack overflow ectx->sp = %d, STACK_SIZE = %d\n",
                  ectx->sp, STACK_SIZE);
        }
#endif
        memset(&ectx->stack[ectx->sp], 0, sizeof(StackValue));
        ectx->stack[ectx->sp].value_type = func->local_value_type[lidx];
    }

    // Set program counter to start of function
    ectx->pc_ptr = func->start_ptr;

    // Store the module
    ectx->callstack[ectx->csp].module = m;
}

uint32_t LOAD_SIZE[] = {4, 8, 4, 8, 1, 1, 2, 2, 1, 1, 2, 2, 4, 4};
uint32_t LOAD_TYPES[] = {I32, I64, F32, F64, I32, I32, I32,
                         I32, I64, I64, I64, I64, I64, I64};
uint32_t STORE_SIZE[] = {4, 8, 4, 8, 1, 2, 1, 2, 4};

bool Interpreter::store(Module *m, uint8_t type, uint32_t addr,
                        StackValue &sval) {
    if (m->warduino->debugger->isProxy()) {
        return m->warduino->debugger;
    }

    uint8_t *maddr, *mem_end;
    uint32_t size = STORE_SIZE[abs(type - I32)];
    bool overflow = false;

    maddr = m->memory.bytes + addr;
    if (maddr < m->memory.bytes) {
        overflow = true;
    }
    mem_end = m->memory.bytes + m->memory.pages * (uint32_t)PAGE_SIZE;
    if (maddr + size > mem_end) {
        overflow = true;
    }

    if (!m->options.disable_memory_bounds) {
        if (overflow) {
            report_overflow(m, maddr);
            return false;
        }
    }

    memcpy(maddr, &sval.value, size);
    return true;
}

bool Interpreter::load(Module *m, uint8_t type, uint32_t addr,
                       uint32_t offset = 0) {
    bool overflow = false;
    if (offset + addr < addr) {
        overflow = true;
    }

    uint8_t *maddr = m->memory.bytes + addr + offset;
    uint32_t size = LOAD_SIZE[abs(type - I32)];
    uint8_t *mem_end = m->memory.bytes + m->memory.pages * (uint32_t)PAGE_SIZE;

    overflow |= maddr < m->memory.bytes || maddr + size > mem_end;

    if (!m->options.disable_memory_bounds) {
        if (overflow) {
            report_overflow(m, maddr);
            return false;
        }
    }

    ExecutionContext *ectx = m->warduino->execution_context;

    ectx->stack[++ectx->sp].value.uint64 = 0;  // initialize to 0

    memcpy(&ectx->stack[ectx->sp].value, maddr, size);
    ectx->stack[ectx->sp].value_type = LOAD_TYPES[abs(type - I32)];

    switch (type) {
        case I32_8_s:
            sext_8_32(&ectx->stack[ectx->sp].value.uint32);
            break;
        case I32_16_s:
            sext_16_32(&ectx->stack[ectx->sp].value.uint32);
            break;
        case I64_8_s:
            sext_8_64(&ectx->stack[ectx->sp].value.uint64);
            break;
        case I64_16_s:
            sext_16_64(&ectx->stack[ectx->sp].value.uint64);
            break;
        case I64_32_s:
            sext_32_64(&ectx->stack[ectx->sp].value.uint64);
            break;
        default:
            break;
    }
    return true;
}

STATUS Interpreter::interpret(Module *m, const bool waiting) {
    STATUS status;

    while (true) {
        status = run_until_yield_or_return(m, waiting);

        if (status == RETURNED) {
            break;
        }

        if (status == YIELDED && CallbackHandler::event_count() > 0) {
            CallbackHandler::resolve_event();
            status = run_until_yield_or_return(m, waiting);
        }
    }

    return status;
}

STATUS Interpreter::run_until_yield_or_return(Module *m, const bool waiting) {
    ExecutionContext *ectx = m->warduino->execution_context;
    uint8_t *block_ptr;
    uint8_t opcode;

    // keep track of occurring errors
    STATUS result = true;

    // set to true when finishes successfully
    bool program_done = false;

    while ((!program_done && result) || waiting) {
        m = ectx->current_module;

        if (m->warduino->program_state == WARDUINOstep) {
            m->warduino->debugger->notifyCompleteStep(m);
            m->warduino->debugger->pauseRuntime(m);
        }

        while (m->warduino->program_state != WARDUINOinit &&
               m->warduino->debugger->checkDebugMessages(
                   m, &m->warduino->program_state)) {
        }
        fflush(stdout);
        //        esp_task_wdt_reset();

        // Resolve 1 callback event if queue is not empty and VM not paused, and
        // no event currently resolving
        CallbackHandler::resolve_event();

        // Sleep interpret loop if 'paused' or 'waiting drone'
        if (m->warduino->program_state == WARDUINOpause ||
            m->warduino->program_state == PROXYhalt) {
            // wait until new debug messages arrive
            if (m->warduino->program_state == WARDUINOpause) {
                warduino::unique_lock lock(
                    m->warduino->debugger->messageQueueMutex);
                m->warduino->debugger->messageQueueConditionVariable.wait(
                    lock, [m] { return m->warduino->debugger->freshMessages; });
            }
            continue;
        }

        // Program state is not paused

        // If BP and not the one we just unpaused
        if (m->warduino->debugger->isBreakpoint(ectx->pc_ptr) &&
            m->warduino->debugger->skipBreakpoint != ectx->pc_ptr &&
            m->warduino->program_state != PROXYrun) {
            m->warduino->debugger->pauseRuntime(m);
            m->warduino->debugger->notifyBreakpoint(m, ectx->pc_ptr);
            continue;
        }
        m->warduino->debugger->skipBreakpoint = nullptr;

        if (m->warduino->debugger->handleContinueFor(m)) {
            continue;
        }

        // Take snapshot before executing an instruction
        if (m->warduino->program_state != WARDUINOinit) {
            m->warduino->debugger->handleSnapshotPolicy(m);
        }

        opcode = *ectx->pc_ptr;
        block_ptr = ectx->pc_ptr;
        ectx->pc_ptr += 1;

        dbg_dump_stack(m);
        dbg_trace(
            " PC: %p OPCODE: <%s> in %s\n", block_ptr, opcode_repr(opcode),
            ectx->pc_ptr > m->bytes && ectx->pc_ptr < m->bytes + m->byte_count
                ? "module"
                : "patch");

        switch (opcode) {
            //
            // Control flow operators
            //
            case 0x00:  // unreachable
                sprintf(exception, "%s", "unreachable");
                result &= TRAPPED;
            case 0x01:  // nop
                continue;
            case 0x02:  // block
                result &= i_instr_block(m, block_ptr);
                continue;
            case 0x03:  // loop
                result &= i_instr_loop(m, block_ptr);
                continue;
            case 0x04:  // if
                result &= i_instr_if(m, block_ptr);
                continue;
            case 0x05:  // else
                result &= i_instr_else(m);
                continue;
            case 0x0b:  // end
                result &= i_instr_end(m, &program_done);
                continue;
            case 0x0c:  // br
                result &= i_instr_br(m);
                continue;
            case 0x0d:  // br_if
                result &= i_instr_br_if(m);
                continue;
            case 0x0e:  // br_table
                result &= i_instr_br_table(m);
                continue;
            case 0x0f:  // return
                result &= i_instr_return(m);
                continue;

                //
                // Call operators
                //
            case 0x10: {  // call
                result &= i_instr_call(m);
                continue;
            }
            case 0x11: {  // call_indirect
                result &= i_instr_call_indirect(m);
                continue;
            }
                //
                // Parametric operators
                //
            case 0x1a:  // drop
                result &= i_instr_drop(m);
                continue;
            case 0x1b:  // select
                result &= i_instr_select(m);
                continue;

                //
                // Variable access
                //
            case 0x20:  // get_local
                result &= i_instr_get_local(m);
                continue;
            case 0x21:  // set_local
                result &= i_instr_set_local(m);
                continue;
            case 0x22:  // tee_local
                result &= i_instr_tee_local(m);
                continue;
            case 0x23:  // get_global
                result &= i_instr_get_global(m);
                continue;
            case 0x24:  // set_global
                result &= i_instr_set_global(m);
                continue;

                //
                // Memory-related operators
                //
            case 0x3f:  // current_memory
                result &= i_instr_current_memory(m);
                continue;
            case 0x40:  // grow_memory
                result &= i_instr_grow_memory(m);
                continue;
                // Memory load operators
            case 0x28 ... 0x35:
                result &= i_instr_mem_load(m, opcode);
                continue;
                // Memory store operators
            case 0x36 ... 0x3e:
                result &= i_instr_mem_store(m, opcode);
                continue;

                //
                // Constants
                //
            case 0x41 ... 0x44:  // i32.const
                result &= i_instr_const(m, opcode);
                continue;

                //
                // Comparison operators
                //

                // unary
            case 0x45:  // i32.eqz
            case 0x50:  // i64.eqz
                result &= i_instr_unary_u32(m, opcode);
                continue;

                // i32 binary
            case 0x46 ... 0x4f:
                result &= i_instr_math_u32(m, opcode);
                continue;
            case 0x51 ... 0x5a:
                result &= i_instr_math_u64(m, opcode);
                continue;
            case 0x5b ... 0x60:
                result &= i_instr_math_f32(m, opcode);
                continue;
            case 0x61 ... 0x66:
                result &= i_instr_math_f64(m, opcode);
                continue;

                //
                // Numeric operators
                //

                // unary i32
            case 0x67 ... 0x69:
                result &= i_instr_unary_i32(m, opcode);
                continue;

                // unary i64
            case 0x79 ... 0x7b:
                result &= i_instr_unary_i64(m, opcode);
                continue;

            case 0x8b ... 0x91:  // unary f32
            case 0x99 ... 0x9f:  // unary f64
                result &= i_instr_unary_floating(m, opcode);
                continue;

                // i32 binary
            case 0x6a ... 0x78:
                result &= i_instr_binary_i32(m, opcode);
                continue;

                // i64 binary
            case 0x7c ... 0x8a:
                result &= i_instr_binary_i64(m, opcode);
                continue;

                // f32 binary
            case 0x92 ... 0x98:
                result &= i_instr_binary_f32(m, opcode);
                continue;

                // f64 binary
            case 0xa0 ... 0xa6:
                result &= i_instr_binary_f64(m, opcode);
                continue;

                // conversion operations
            case 0xa7 ... 0xbf:
                result &= i_instr_conversion(m, opcode);
                continue;

                // extension operations
            case 0xc0 ... 0xc4:
                result &= i_instr_extension(m, opcode);
                continue;

                // callback operations
            case 0xe0 ... 0xe3:
                result &= i_instr_callback(m, opcode);
                continue;
            default:
                sprintf(exception, "unrecognized opcode 0x%x", opcode);
                if (m->options.return_exception) {
                    m->exception = strdup(exception);
                }
                return TRAPPED;
        }
    }

    if (m->warduino->program_state == PROXYrun) {
        dbg_info("Trap was thrown during proxy call.\n");
        RFC *rfc = m->warduino->debugger->topProxyCall();
        rfc->success = false;
        rfc->exception = strdup(exception);
        rfc->exception_size = strlen(exception);
        m->warduino->debugger->sendProxyCallResult(m);
    }

    // Resolve all unhandled callback events
    while (CallbackHandler::resolving_event &&
           CallbackHandler::resolve_event());

    dbg_trace("Interpretation ended %s with status %s\n",
              program_done ? "expectedly" : "unexpectedly",
              success ? "ok" : "error");
    if (!result && m->options.return_exception) {
        m->exception = strdup(exception);
    } else if (!result) {
        FATAL("%s\n", exception);
    }

    return result;
}

void Interpreter::report_overflow([[maybe_unused]] Module *m,
                                  [[maybe_unused]] uint8_t *maddr) {
    dbg_warn("memory start: %p, memory end: %p, maddr: %p\n", m->memory.bytes,
             m->memory.bytes + m->memory.pages * (uint32_t)PAGE_SIZE, maddr);
    sprintf(exception, "out of bounds memory access");
}

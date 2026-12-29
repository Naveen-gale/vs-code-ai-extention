'use strict';

/**
 * Lightweight CommonJS Tool & StateGraph primitives mirroring LangChain tool
 * definitions and LangGraph's StateGraph orchestration pattern without pulling
 * incompatible ESM / Node>=20 dependencies into VS Code's ^1.85.0 runtime.
 */

const END = '__END__';

/**
 * Define a reusable tool with input validation.
 * @param {object} spec
 * @param {string} spec.name
 * @param {string} spec.description
 * @param {(input: any) => any} [spec.validate]
 * @param {(input: any, runtime?: object) => Promise<any>} spec.func
 */
function defineTool({ name, description, validate, func }) {
  if (!name || typeof func !== 'function') {
    throw new Error('Tool requires a non-empty name and a func handler.');
  }
  return Object.freeze({
    name,
    description: description || '',
    async invoke(input, runtime = {}) {
      const validated = typeof validate === 'function' ? validate(input) : input;
      return await func(validated, runtime);
    }
  });
}

/**
 * Minimal LangGraph-compatible directed state graph with conditional routing,
 * hard max-step protection, and AbortSignal cancellation.
 */
class StateGraph {
  constructor() {
    this._nodes = new Map();
    this._edges = new Map();
    this._conditionalEdges = new Map();
    this._entryPoint = null;
  }

  addNode(name, handler) {
    if (!name || name === END) {
      throw new Error(`Invalid node name: ${name}`);
    }
    if (typeof handler !== 'function') {
      throw new Error(`Node "${name}" handler must be a function.`);
    }
    this._nodes.set(name, handler);
    return this;
  }

  setEntryPoint(name) {
    this._entryPoint = name;
    return this;
  }

  addEdge(from, to) {
    this._edges.set(from, to);
    return this;
  }

  addConditionalEdges(from, routerFn) {
    if (typeof routerFn !== 'function') {
      throw new Error(`Conditional router for "${from}" must be a function.`);
    }
    this._conditionalEdges.set(from, routerFn);
    return this;
  }

  compile(options = {}) {
    const maxSteps = Number.isInteger(options.maxSteps) && options.maxSteps > 0 ? options.maxSteps : 12;
    const nodes = new Map(this._nodes);
    const edges = new Map(this._edges);
    const conditionalEdges = new Map(this._conditionalEdges);
    const entryPoint = this._entryPoint;

    if (!entryPoint || !nodes.has(entryPoint)) {
      throw new Error(`StateGraph entry point "${entryPoint}" is not registered.`);
    }

    return {
      async invoke(initialState = {}, runtime = {}) {
        const signal = runtime.signal || null;
        let state = { ...initialState };
        let current = entryPoint;
        let steps = 0;

        while (current && current !== END) {
          if (signal && signal.aborted) {
            const abortErr = new Error('Search cancelled.');
            abortErr.name = 'AbortError';
            abortErr.code = 'CANCELLED';
            throw abortErr;
          }
          if (++steps > maxSteps) {
            throw new Error(`StateGraph exceeded maxSteps (${maxSteps}).`);
          }
          const handler = nodes.get(current);
          if (!handler) {
            throw new Error(`StateGraph node "${current}" is not registered.`);
          }
          if (typeof runtime.onNode === 'function') {
            runtime.onNode(current, state);
          }
          const patch = await handler(state, runtime);
          if (patch && typeof patch === 'object') {
            state = { ...state, ...patch };
          }
          if (conditionalEdges.has(current)) {
            current = conditionalEdges.get(current)(state);
          } else if (edges.has(current)) {
            current = edges.get(current);
          } else {
            current = END;
          }
        }

        return state;
      }
    };
  }
}

module.exports = {
  END,
  StateGraph,
  defineTool
};

'use strict';

/**
 * Structured task lifecycle states and transition validator for Laven Coding Agent.
 * Includes full backend states (IDLE through COMPLETED/FAILED/CANCELLED/PAUSED)
 * and keeps planning completion explicitly separate from overall task completion.
 */

const AGENT_STATES = Object.freeze({
  IDLE: 'IDLE',
  PLANNING: 'PLANNING',
  INVESTIGATING: 'INVESTIGATING',
  WAITING_FOR_APPROVAL: 'WAITING_FOR_APPROVAL',
  EDITING: 'EDITING',
  EXECUTING: 'EXECUTING',
  TESTING: 'TESTING',
  REVIEWING: 'REVIEWING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  PAUSED: 'PAUSED'
});

const TERMINAL_STATES = new Set([
  AGENT_STATES.COMPLETED,
  AGENT_STATES.FAILED,
  AGENT_STATES.CANCELLED
]);

const PAUSABLE_STATES = new Set([
  AGENT_STATES.PLANNING,
  AGENT_STATES.INVESTIGATING,
  AGENT_STATES.WAITING_FOR_APPROVAL,
  AGENT_STATES.EDITING,
  AGENT_STATES.EXECUTING,
  AGENT_STATES.TESTING,
  AGENT_STATES.REVIEWING
]);

const EXECUTING_STATES = new Set([
  AGENT_STATES.PLANNING,
  AGENT_STATES.INVESTIGATING,
  AGENT_STATES.EDITING,
  AGENT_STATES.EXECUTING,
  AGENT_STATES.TESTING,
  AGENT_STATES.REVIEWING
]);

const VALID_TRANSITIONS = Object.freeze({
  [AGENT_STATES.IDLE]: [
    AGENT_STATES.PLANNING,
    AGENT_STATES.CANCELLED,
    AGENT_STATES.FAILED
  ],
  [AGENT_STATES.PLANNING]: [
    AGENT_STATES.INVESTIGATING,
    AGENT_STATES.WAITING_FOR_APPROVAL,
    AGENT_STATES.PAUSED,
    AGENT_STATES.CANCELLED,
    AGENT_STATES.FAILED
  ],
  [AGENT_STATES.INVESTIGATING]: [
    AGENT_STATES.WAITING_FOR_APPROVAL,
    AGENT_STATES.EDITING,
    AGENT_STATES.EXECUTING,
    AGENT_STATES.TESTING,
    AGENT_STATES.REVIEWING,
    AGENT_STATES.PAUSED,
    AGENT_STATES.CANCELLED,
    AGENT_STATES.FAILED
  ],
  [AGENT_STATES.WAITING_FOR_APPROVAL]: [
    AGENT_STATES.INVESTIGATING,
    AGENT_STATES.EDITING,
    AGENT_STATES.EXECUTING,
    AGENT_STATES.TESTING,
    AGENT_STATES.REVIEWING,
    AGENT_STATES.PAUSED,
    AGENT_STATES.CANCELLED,
    AGENT_STATES.FAILED
  ],
  [AGENT_STATES.EDITING]: [
    AGENT_STATES.WAITING_FOR_APPROVAL,
    AGENT_STATES.EXECUTING,
    AGENT_STATES.TESTING,
    AGENT_STATES.REVIEWING,
    AGENT_STATES.PAUSED,
    AGENT_STATES.CANCELLED,
    AGENT_STATES.FAILED
  ],
  [AGENT_STATES.EXECUTING]: [
    AGENT_STATES.TESTING,
    AGENT_STATES.EDITING,
    AGENT_STATES.REVIEWING,
    AGENT_STATES.WAITING_FOR_APPROVAL,
    AGENT_STATES.PAUSED,
    AGENT_STATES.CANCELLED,
    AGENT_STATES.FAILED
  ],
  [AGENT_STATES.TESTING]: [
    AGENT_STATES.EDITING,
    AGENT_STATES.EXECUTING,
    AGENT_STATES.REVIEWING,
    AGENT_STATES.WAITING_FOR_APPROVAL,
    AGENT_STATES.PAUSED,
    AGENT_STATES.CANCELLED,
    AGENT_STATES.FAILED
  ],
  [AGENT_STATES.REVIEWING]: [
    AGENT_STATES.EDITING,
    AGENT_STATES.TESTING,
    AGENT_STATES.COMPLETED,
    AGENT_STATES.PAUSED,
    AGENT_STATES.CANCELLED,
    AGENT_STATES.FAILED
  ],
  [AGENT_STATES.PAUSED]: [
    AGENT_STATES.PLANNING,
    AGENT_STATES.INVESTIGATING,
    AGENT_STATES.WAITING_FOR_APPROVAL,
    AGENT_STATES.EDITING,
    AGENT_STATES.EXECUTING,
    AGENT_STATES.TESTING,
    AGENT_STATES.REVIEWING,
    AGENT_STATES.CANCELLED,
    AGENT_STATES.FAILED
  ],
  [AGENT_STATES.COMPLETED]: [],
  [AGENT_STATES.FAILED]: [],
  [AGENT_STATES.CANCELLED]: []
});

/**
 * Returns true if transition from `fromState` to `toState` is allowed.
 * @param {string} fromState
 * @param {string} toState
 * @returns {boolean}
 */
function isValidTransition(fromState, toState) {
  if (!fromState || !toState || fromState === toState) {
    return false;
  }
  const allowed = VALID_TRANSITIONS[fromState];
  if (!Array.isArray(allowed)) {
    return false;
  }
  return allowed.includes(toState);
}

/**
 * Throws an explicit INVALID_STATE_TRANSITION error if the transition is not permitted.
 * @param {string} fromState
 * @param {string} toState
 */
function validateTransition(fromState, toState) {
  if (!Object.prototype.hasOwnProperty.call(VALID_TRANSITIONS, fromState)) {
    const err = new Error(`Unknown source agent state: "${fromState}".`);
    err.code = 'INVALID_STATE_TRANSITION';
    throw err;
  }
  if (!Object.prototype.hasOwnProperty.call(VALID_TRANSITIONS, toState)) {
    const err = new Error(`Unknown target agent state: "${toState}".`);
    err.code = 'INVALID_STATE_TRANSITION';
    throw err;
  }
  if (!isValidTransition(fromState, toState)) {
    const err = new Error(`Invalid agent state transition: ${fromState} -> ${toState}.`);
    err.code = 'INVALID_STATE_TRANSITION';
    err.fromState = fromState;
    err.toState = toState;
    throw err;
  }
}

module.exports = {
  AGENT_STATES,
  TERMINAL_STATES,
  PAUSABLE_STATES,
  EXECUTING_STATES,
  VALID_TRANSITIONS,
  isValidTransition,
  validateTransition
};

'use strict';

const MAX_HISTORY_TURNS = 10;
const MAX_TURN_CHARS = 2000;

/**
 * Client-supplied history is untrusted: only plain user/assistant text turns are kept. A forged "system" or "tool"
 * turn (or an assistant turn carrying tool_calls) could otherwise impersonate tool output or instructions.
 */
function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((turn) => turn && (turn.role === 'user' || turn.role === 'assistant') && typeof turn.content === 'string')
    .slice(-MAX_HISTORY_TURNS)
    .map((turn) => ({ role: turn.role, content: turn.content.slice(0, MAX_TURN_CHARS) }));
}

module.exports = { sanitizeHistory, MAX_TURN_CHARS, MAX_HISTORY_TURNS };

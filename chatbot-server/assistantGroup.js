'use strict';
/**
 * One assistant, several permissions.
 *
 * Agents created together share a groupId and are shown to the owner as a single assistant ("all rounder").
 * Each member is still its own on-chain session with its own limits; this module only decides which member serves
 * a request. It never widens anything: the chosen member is validated and signed exactly as before.
 */
const { isToolAllowed } = require('./securityPolicy');

// Words that suggest the owner wants something done. Everything else is a question and goes to the financial assistant.
const ACTION_WORDS = /\b(send|transfer|pay|swap|exchange|trade|deposit|supply|invest|lend|stake|withdraw|repeat|buy|sell|approve|move)\b/i;

function looksLikeAction(message) {
    return typeof message === 'string' && ACTION_WORDS.test(message);
}

const isActiveMember = (agent) => agent && agent.authorized !== false && !agent.revoked
    && agent.status !== 'revoked' && agent.status !== 'expired' && agent.status !== 'pending';

/** Active agents that belong with `config` (same group). An agent without a group is its own assistant. */
function groupMembers(config, allAgents) {
    if (!config?.groupId) return [config];
    const peers = (Array.isArray(allAgents) ? allAgents : [])
        .filter((a) => a.groupId === config.groupId && isActiveMember(a));
    const hasSelf = peers.some((a) => String(a.agentAddress).toLowerCase() === String(config.agentAddress).toLowerCase());
    return hasSelf ? peers : [config, ...peers];
}

/** Tools offered to the model: the union over the members, each tool listed once. */
function unionTools(members, toolsForMember) {
    const seen = new Set();
    const tools = [];
    for (const member of members) {
        for (const tool of toolsForMember(member)) {
            const name = tool.function?.name;
            if (!name || seen.has(name)) continue;
            seen.add(name);
            tools.push(tool);
        }
    }
    return tools;
}

/** The member whose scope allows this tool and which offers it (e.g. transfers need granted recipients). */
function memberForTool(members, toolName, toolsForMember) {
    return members.find((m) => isToolAllowed(m.scope, toolName)
        && toolsForMember(m).some((t) => t.function?.name === toolName)) || null;
}

/** Key the conversation by group, so every member shares one chat. */
function conversationKey(config) {
    return config?.groupId ? `g-${config.groupId}` : config?.agentAddress;
}

module.exports = { looksLikeAction, groupMembers, unionTools, memberForTool, conversationKey, isActiveMember };

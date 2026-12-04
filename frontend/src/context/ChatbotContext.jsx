import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, useRef } from "react";
import axios from "../utils/auth";
import { useAppContext } from "./AppContext";
import { getDefaultChainId } from "../config/chains";
import { getFriendlyErrorMessage } from "../utils/errors";
import { groupAssistants, isAssistantMember } from "../utils/assistants";
import { readStoredJson, StorageKey, subscribeToStorage, writeStoredJson } from "../utils/storage";

const ChatbotContext = createContext();
const CHATBOT_API_URL = import.meta.env.VITE_CHATBOT_API_URL || "";

export const useChatbotContext = () => useContext(ChatbotContext);

const normalizeAddress = (address) => address ? address.toLowerCase() : "";

export const ChatbotProvider = ({ children }) => {
    const { smartAccountAddress, eoaAddress, chainId, trackOp, agentsVersion } = useAppContext();
    const [agents, setAgents] = useState([]);
    const [activeAgentAddress, setActiveAgentAddress] = useState("");
    const [messagesByAgent, setMessagesByAgent] = useState({});
    const [isChatLoading, setIsChatLoading] = useState(false);
    const skipNextMessageWriteRef = useRef(false);
    const hydratedRef = useRef(new Set());

    const activeAgent = useMemo(() => (
        agents.find((agent) => normalizeAddress(agent.agentAddress) === normalizeAddress(activeAgentAddress)) || null
    ), [agents, activeAgentAddress]);

    const assistants = useMemo(() => groupAssistants(agents), [agents]);

    // Keep the selection on an assistant's primary member so its chat and the dropdown always agree.
    useEffect(() => {
        if (!activeAgentAddress) return;
        const owner = assistants.find((a) => isAssistantMember(a, activeAgentAddress));
        if (owner && normalizeAddress(owner.agentAddress) !== normalizeAddress(activeAgentAddress)) {
            setActiveAgentAddress(owner.agentAddress);
        }
    }, [assistants, activeAgentAddress]);

    const messages = activeAgentAddress ? messagesByAgent[normalizeAddress(activeAgentAddress)] || [] : [];
    const isAgentConfigured = agents.some((agent) => agent.authorized !== false);
    const agentStatus = activeAgent || agents.find((agent) => agent.authorized !== false) || null;
    const messageNamespace = smartAccountAddress && chainId
        ? `${Number(chainId)}:${normalizeAddress(smartAccountAddress)}`
        : null;

    useEffect(() => {
        if (!messageNamespace) {
            setMessagesByAgent({});
            return;
        }
        const stored = readStoredJson(StorageKey.CHAT_MESSAGES, {}, (value) => value && typeof value === 'object');
        skipNextMessageWriteRef.current = true;
        setMessagesByAgent(stored[messageNamespace] || {});
    }, [messageNamespace]);

    useEffect(() => {
        if (!messageNamespace) return;
        if (skipNextMessageWriteRef.current) {
            skipNextMessageWriteRef.current = false;
            return;
        }
        const stored = readStoredJson(StorageKey.CHAT_MESSAGES, {}, (value) => value && typeof value === 'object');
        writeStoredJson(StorageKey.CHAT_MESSAGES, { ...stored, [messageNamespace]: messagesByAgent });
    }, [messageNamespace, messagesByAgent]);

    useEffect(() => subscribeToStorage([StorageKey.CHAT_MESSAGES], () => {
        if (!messageNamespace) return;
        const stored = readStoredJson(StorageKey.CHAT_MESSAGES, {}, (value) => value && typeof value === 'object');
        setMessagesByAgent(stored[messageNamespace] || {});
    }), [messageNamespace]);

    useEffect(() => {
        const matchesCurrentAccount = (detail = {}) => {
            if (!smartAccountAddress) return false;
            if (detail.smartAccountAddress && normalizeAddress(detail.smartAccountAddress) !== normalizeAddress(smartAccountAddress)) {
                return false;
            }
            if (detail.chainId && chainId && String(detail.chainId) !== String(chainId)) {
                return false;
            }
            return true;
        };

        const handleModuleRevoked = (event) => {
            if (!matchesCurrentAccount(event.detail)) return;
            setAgents([]);
            setActiveAgentAddress("");
            setMessagesByAgent({});
        };

        const handleAgentRevoked = (event) => {
            const detail = event.detail || {};
            if (!matchesCurrentAccount(detail) || !detail.agentAddress) return;
            const revokedKey = normalizeAddress(detail.agentAddress);
            setAgents((prev) => prev.map((agent) => (
                normalizeAddress(agent.agentAddress) === revokedKey
                    ? { ...agent, authorized: false, revoked: true, status: "revoked", txHashRevoke: detail.txHashRevoke }
                    : agent
            )));
            setActiveAgentAddress((current) => {
                if (normalizeAddress(current) !== revokedKey) return current;
                const nextAgent = agents.find((agent) => normalizeAddress(agent.agentAddress) !== revokedKey && agent.authorized !== false && !agent.revoked);
                return nextAgent?.agentAddress || "";
            });
        };

        window.addEventListener("aa-session-key-module-revoked", handleModuleRevoked);
        window.addEventListener("aa-session-key-agent-revoked", handleAgentRevoked);
        return () => {
            window.removeEventListener("aa-session-key-module-revoked", handleModuleRevoked);
            window.removeEventListener("aa-session-key-agent-revoked", handleAgentRevoked);
        };
    }, [smartAccountAddress, chainId, agents]);

    // Restore the conversation from the server when this browser has none (cleared storage, new device).
    // The server keeps it for 1h of inactivity; answers it marks `outdated` are shown as such.
    const activeKey = normalizeAddress(activeAgentAddress);
    const hasLocalMessages = Boolean(activeKey && (messagesByAgent[activeKey] || []).length);
    useEffect(() => {
        if (!smartAccountAddress || !messageNamespace || !/^0x[0-9a-f]{40}$/.test(activeKey) || hasLocalMessages) return undefined;
        const hydrateKey = `${messageNamespace}:${activeKey}`;
        if (hydratedRef.current.has(hydrateKey)) return undefined;
        hydratedRef.current.add(hydrateKey);
        let cancelled = false;
        const activeChainId = chainId ? chainId.toString() : String(getDefaultChainId());
        axios.get(`${CHATBOT_API_URL}/api/chat/history/${smartAccountAddress}?chainId=${activeChainId}&agentAddress=${activeKey}`)
            .then((res) => {
                const turns = Array.isArray(res.data?.turns) ? res.data.turns : [];
                if (cancelled || turns.length === 0) return;
                const restored = turns.map((turn) => ({
                    role: turn.role === "user" ? "user" : "agent",
                    content: String(turn.text || ""),
                    ...(turn.outdated ? { outdated: true } : {})
                }));
                // Never overwrite anything the user has typed while the request was in flight.
                setMessagesByAgent((prev) => (
                    (prev[activeKey] || []).length ? prev : { ...prev, [activeKey]: restored }
                ));
            })
            .catch(() => { hydratedRef.current.delete(hydrateKey); });
        return () => { cancelled = true; hydratedRef.current.delete(hydrateKey); };
    }, [smartAccountAddress, chainId, messageNamespace, activeKey, hasLocalMessages]);

    const setAgentMessages = (agentAddress, updater) => {
        const key = normalizeAddress(agentAddress);
        if (!key) return;
        setMessagesByAgent((prev) => {
            const currentMessages = prev[key] || [];
            const nextMessages = typeof updater === "function" ? updater(currentMessages) : updater;
            return { ...prev, [key]: nextMessages };
        });
    };

    const upsertAgent = (agent, forceAuthorized = false) => {
        if (!agent?.agentAddress) return;
        const nextAgent = {
            ...agent,
            authorized: forceAuthorized ? true : Boolean(agent.authorized)
        };
        setAgents((prev) => {
            const key = normalizeAddress(nextAgent.agentAddress);
            const exists = prev.some((item) => normalizeAddress(item.agentAddress) === key);
            if (exists) {
                return prev.map((item) => normalizeAddress(item.agentAddress) === key ? { ...item, ...nextAgent } : item);
            }
            return [...prev, nextAgent];
        });
        setActiveAgentAddress(nextAgent.agentAddress);
    };

    const refreshAgents = useCallback(async () => {
        if (!smartAccountAddress) {
            setAgents([]);
            setActiveAgentAddress("");
            setMessagesByAgent({});
            return [];
        }
        try {
            const activeChainId = chainId ? chainId.toString() : String(getDefaultChainId());
            const res = await axios.get(`${CHATBOT_API_URL}/api/agent/status/${smartAccountAddress}?chainId=${activeChainId}`);
            const allAgents = Array.isArray(res.data.agents)
                ? res.data.agents
                : res.data.configured
                    ? [{
                        agentAddress: res.data.agentAddress,
                        scope: res.data.scope,
                        maxAmount: res.data.maxAmount,
                        authorized: true
                    }]
                    : [];

            // Only show agents that are active — filter out revoked/expired noise
            const nextAgents = allAgents.filter(
                (a) => a.authorized !== false && a.status !== 'revoked' && a.status !== 'expired' && !a.revoked
            );

            setAgents(nextAgents);
            if (nextAgents.length > 0) {
                setActiveAgentAddress((current) => {
                    const stillExists = nextAgents.some((agent) => normalizeAddress(agent.agentAddress) === normalizeAddress(current));
                    if (stillExists) return current;
                    const firstAuthorized = nextAgents.find((agent) => agent.authorized !== false && !agent.revoked && agent.status !== "expired");
                    return (firstAuthorized || nextAgents[0]).agentAddress;
                });
            } else {
                setActiveAgentAddress("");
            }
            return nextAgents;
        } catch {
            setAgents([]);
            setActiveAgentAddress("");
            return [];
        }
    }, [smartAccountAddress, chainId]);

    // Load agent status on mount or when account changes
    useEffect(() => {
        void refreshAgents();
    }, [refreshAgents]);

    // The backend pushes account.updated when assistants change (created, authorized, revoked, paused, a decision
    // was made); the list and limits are stored in the database, so this is one database read, no chain read.
    useEffect(() => {
        if (agentsVersion > 0) void refreshAgents();
    }, [agentsVersion, refreshAgents]);

    /**
     * Smart Sessions agent: the backend generates the key and compiles the scope into an on-chain
     * session. Returns the full agent, including `enableCall` (to be executed by the owner) and
     * `permissionId`. extra: { validUntil, budget?, maxUses?, recipients? (native: required; erc20: optional, none = Aave only) }.
     */
    const createSessionAgent = async (scope, maxAmount, name = "", extra = {}) => {
        const res = await axios.post(`${CHATBOT_API_URL}/api/agent/generate`, {
            smartAccountAddress,
            ownerEoa: eoaAddress,
            chainId: chainId ? chainId.toString() : String(getDefaultChainId()),
            scope,
            maxAmount,
            name,
            validUntil: extra.validUntil,
            groupId: extra.groupId,
            budget: extra.budget,
            maxUses: extra.maxUses,
            recipients: extra.recipients
        });
        upsertAgent(res.data);
        return res.data;
    };

    const authorizeAgent = async (agent) => {
        if (!smartAccountAddress || !agent?.agentAddress) return;
        const res = await axios.patch(`${CHATBOT_API_URL}/api/agent/${smartAccountAddress}/${agent.agentAddress}/authorize`, {
            chainId: chainId ? chainId.toString() : String(getDefaultChainId()),
            target: agent.target,
            selector: agent.selector,
            maxValueWei: agent.maxValueWei,
            validAfter: agent.validAfter,
            validUntil: agent.validUntil,
            txHashInstall: agent.txHashInstall
        });
        if (res.data.agent) {
            upsertAgent(res.data.agent, true);
        } else {
            upsertAgent({ ...agent, authorized: true }, true);
        }
        // Ensure we have the absolute latest state from the backend
        await refreshAgents();
    };

    const deleteAgent = async (agentAddress, { txHashRevoke } = {}) => {
        if (!smartAccountAddress || !agentAddress) return;
        await axios.patch(`${CHATBOT_API_URL}/api/agent/${smartAccountAddress}/${agentAddress}/revoke`, {
            chainId: chainId ? chainId.toString() : String(getDefaultChainId()),
            txHashRevoke
        });
        // Completely refresh agents from the backend to guarantee accurate state
        await refreshAgents();
    };

    const clearAgents = async ({ txHashRevoke } = {}) => {
        if (!smartAccountAddress) return;
        try {
            const activeChainId = chainId ? chainId.toString() : String(getDefaultChainId());
            const suffix = txHashRevoke ? `&txHashRevoke=${txHashRevoke}` : "";
            await axios.delete(`${CHATBOT_API_URL}/api/agent/${smartAccountAddress}?chainId=${activeChainId}${suffix}`);
        } finally {
            setAgents([]);
            setActiveAgentAddress("");
            setMessagesByAgent({});
        }
    };

    const sendMessage = async (messageText) => {
        if (!messageText.trim()) return;
        if (!activeAgentAddress) {
            setMessagesByAgent((prev) => ({
                ...prev,
                unassigned: [{ role: "agent", content: "Select or authorize an agent before sending a message." }]
            }));
            return;
        }

        const agentCanChat = Boolean(activeAgent)
            && activeAgent.authorized !== false
            && activeAgent?.status !== "revoked"
            && activeAgent?.status !== "expired"
            && !activeAgent?.revoked;
        if (!agentCanChat) {
            setAgentMessages(activeAgentAddress, (prev) => [
                ...prev,
                { role: "agent", content: "This agent is not active on-chain. Sync agents or create a new one before sending a message." }
            ]);
            return;
        }

        const userMsg = { role: "user", content: messageText };
        setAgentMessages(activeAgentAddress, (prev) => [...prev, userMsg]);
        setIsChatLoading(true);

        try {
            // One key per message: a retried request returns the first answer instead of acting twice.
            const res = await axios.post(`${CHATBOT_API_URL}/api/chat`, {
                message: messageText,
                smartAccountAddress,
                agentAddress: activeAgentAddress,
                chainId: chainId ? chainId.toString() : String(getDefaultChainId())
            }, { headers: { "Idempotency-Key": crypto.randomUUID() } });
            
            const aiMsg = {
                role: "agent",
                content: res.data.reply,
                ops: res.data.ops || [],
                // Server-built summary + simulated balance changes; Confirm/Cancel decide whether it runs.
                pendingAction: res.data.pendingAction || null
            };

            (res.data.ops || []).forEach((op) => {
                if (op.opHash) {
                    const agentName = activeAgent?.name || "AI Agent";
                    trackOp(op.opHash, `${agentName} Operation ${op.iteration || ""}`.trim(), { tags: op.tags });
                }
            });
            
            setAgentMessages(activeAgentAddress, (prev) => [...prev, aiMsg]);
        } catch (e) {
            console.error("Agent chat request failed:", e);
            setAgentMessages(activeAgentAddress, (prev) => [...prev, {
                role: "agent",
                content: getFriendlyErrorMessage(e, "Sorry, I could not complete that request. Please try again.")
            }]);
        } finally {
            setIsChatLoading(false);
        }
    };

    /** Confirm or cancel an action the assistant prepared. The server runs its own stored, re-simulated calldata. */
    const resolvePendingAction = async (actionId, decision, options = {}) => {
        if (!activeAgentAddress || !actionId) return;
        const agentAddress = activeAgentAddress;
        const markResolved = (status, extra = {}) => setAgentMessages(agentAddress, (prev) => prev.map((m) => (
            m.pendingAction?.id === actionId ? { ...m, pendingAction: { ...m.pendingAction, status, ...extra } } : m
        )));
        const gasMode = options.gasMode === "native" ? "native" : undefined;
        markResolved(decision === "confirm" ? "confirming" : "cancelling");
        setIsChatLoading(true);
        try {
            // Same key for the same decision on the same action: a double click or retry cannot send twice.
            const res = await axios.post(`${CHATBOT_API_URL}/api/chat/actions/${actionId}/${decision}`, {
                smartAccountAddress,
                chainId: chainId ? chainId.toString() : String(getDefaultChainId()),
                ...(gasMode ? { gasMode } : {})
            }, { headers: { "Idempotency-Key": `${decision}-${actionId}${gasMode ? `-${gasMode}` : ""}` } });
            markResolved(decision === "confirm" ? "confirmed" : "cancelled");
            (res.data.ops || []).forEach((op) => {
                if (op.opHash) trackOp(op.opHash, `${activeAgent?.name || "AI Agent"} Operation ${op.iteration || ""}`.trim(), { tags: op.tags });
            });
            setAgentMessages(agentAddress, (prev) => [...prev, { role: "agent", content: res.data.reply || "Done.", ops: res.data.ops || [] }]);
        } catch (e) {
            if (e?.response?.data?.code === "PAYMASTER_REJECTED") {
                // Nothing was sent and the server kept the confirmation: let the user choose ETH on the same card.
                markResolved("pending", { gasRejected: true });
                setAgentMessages(agentAddress, (prev) => [...prev, { role: "agent", content: e.response.data.error }]);
                return;
            }
            markResolved("failed");
            setAgentMessages(agentAddress, (prev) => [...prev, {
                role: "agent",
                content: getFriendlyErrorMessage(e, "Sorry, I could not complete that action. Please try again.")
            }]);
        } finally {
            setIsChatLoading(false);
        }
    };

    const clearMessages = (agentAddress = activeAgentAddress) => {
        if (!agentAddress) {
            setMessagesByAgent({});
            return;
        }
        setAgentMessages(agentAddress, []);
    };

    const setAgentStatusCompat = (nextAgent) => {
        if (!nextAgent) {
            setActiveAgentAddress("");
            return;
        }
        authorizeAgent(nextAgent);
    };

    return (
        <ChatbotContext.Provider value={{
            agents,
            activeAgent,
            activeAgentAddress,
            setActiveAgentAddress,
            messagesByAgent,
            messages,
            sendMessage,
            resolvePendingAction,
            clearMessages,
            isAgentConfigured,
            agentStatus,
            assistants,
            createSessionAgent,
            authorizeAgent,
            deleteAgent,
            clearAgents,
            refreshAgents,
            isChatLoading,
            setIsAgentConfigured: () => {}, // Compatibility alias for older clients.
            setAgentStatus: setAgentStatusCompat
        }}>
            {children}
        </ChatbotContext.Provider>
    );
};

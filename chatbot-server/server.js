require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const { ethers } = require('ethers');
const { Groq } = require('groq-sdk');
const {
    toHex,
    packUserOp,
    encodeERC7579Single,
    encodeERC7579Batch,
    encodeUniswapSwap,
    encodeERC20Transfer,
    buildAndSendAgentOp,
    waitForUserOp
} = require('./userOpBuilder');
const { resolvePaymasterRoute } = require('./paymasterRouter');
const { toPublicError } = require('./errorTranslator');
const { isBlockedSelector, isToolAllowed } = require('./securityPolicy');
const { ActionTag } = require('@aa/action-tags');
const smartSessions = require('@aa/smart-sessions');
const { getStubSignature } = require('./stubSignature');
const { createAuthMiddleware, getAuthorization } = require('../packages/server-auth');

const { loadChains } = require('./chains');

const chainRegistry = loadChains();
if (chainRegistry.enabledChainIds.length === 0) {
    console.error('ENABLED_CHAIN_IDS is empty: set it in chatbot-server/.env (for example 84532 for Base Sepolia).');
    process.exit(1);
}
const TOOL_ACTION_TAGS = Object.freeze({
    uniswap_swap: [ActionTag.SWAP],
    erc20_transfer: [ActionTag.ERC20_TRANSFER],
    aave_supply: [ActionTag.AAVE_SUPPLY],
    transfer_eth: [ActionTag.ETH_TRANSFER]
});

const app = express();
const parseCorsOrigins = () => {
    const raw = process.env.CHATBOT_CORS_ORIGINS || process.env.CORS_ORIGINS || '';
    const origins = raw.split(',').map((origin) => origin.trim()).filter(Boolean);
    return origins.length > 0 ? origins : '*';
};

const createRateLimiter = () => {
    const maxRequests = Number(process.env.RATE_LIMIT_MAX || 0);
    if (!Number.isFinite(maxRequests) || maxRequests <= 0) return null;
    const windowMs = Number(process.env.RATE_LIMIT_WINDOW_MS || 60000);
    const hits = new Map();
    return (req, res, next) => {
        const now = Date.now();
        const key = req.ip || req.socket.remoteAddress || 'unknown';
        const current = hits.get(key);
        const bucket = current && current.resetAt > now
            ? current
            : { count: 0, resetAt: now + windowMs };
        bucket.count += 1;
        hits.set(key, bucket);
        if (bucket.count > maxRequests) {
            return res.status(429).json({ error: 'Too many requests' });
        }
        next();
    };
};

app.use(cors({
    origin: parseCorsOrigins(),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));
app.options('/{*splat}', cors());
app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '1mb' }));
const rateLimiter = createRateLimiter();
if (rateLimiter) app.use(rateLimiter);

app.use('/api', (req, res, next) => {
    const requestedChainId = Number(req.query.chainId || req.body?.chainId || chainRegistry.defaultChainId);
    if (!chainRegistry.isEnabled(requestedChainId)) {
        return res.status(400).json({
            code: 'WRONG_NETWORK',
            error: `This platform is available only on: ${chainRegistry.describe()}.`
        });
    }
    next();
});

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
const agentStoreApiUrl = (process.env.AGENT_STORE_API_URL || process.env.CONFIG_API_URL || '').replace(/\/$/, '');
const defaultChainId = chainRegistry.defaultChainId;

app.use('/api', createAuthMiddleware({
    backendUrl: agentStoreApiUrl,
    defaultChainId,
    resolveAccount: (req) => req.body?.smartAccountAddress
        || req.path.match(/^\/agent\/(?:status\/|sync\/)?(0x[a-fA-F0-9]{40})(?:\/|$)/)?.[1]
}));

const normalizeAddress = (value) => {
    if (!value || !ethers.isAddress(value)) return null;
    return value.toLowerCase();
};

const getAgentRuntimeStatus = (agent) => {
    if (agent.revoked || agent.status === 'revoked') return 'revoked';
    if (Number(agent.validUntil || 0) > 0 && Number(agent.validUntil) < Math.floor(Date.now() / 1000)) {
        return 'expired';
    }
    if (agent.status) return agent.status;
    return agent.authorized === false ? 'pending' : 'active';
};

const publicAgentConfig = (agent) => {
    const status = getAgentRuntimeStatus(agent);
    return {
        agentAddress: agent.agentAddress || agent.keyAddress,
        name: agent.name,
        scope: agent.scope,
        maxAmount: agent.maxAmount,
        authorized: status === 'active',
        status,
        target: agent.target,
        selector: agent.selector,
        maxValueWei: agent.maxValueWei,
        validAfter: agent.validAfter,
        validUntil: agent.validUntil,
        revoked: status === 'revoked' || Boolean(agent.revoked),
        createdAt: agent.createdAt,
        authorizedAt: agent.authorizedAt || null,
        validatorType: agent.validatorType || 'smart-sessions',
        permissionId: agent.permissionId || null,
        enableCall: agent.enableCall || null,
        revokeCall: agent.revokeCall || null,
        budget: agent.budget || null,
        maxUses: agent.maxUses || null,
        recipients: agent.recipients || null
    };
};

const getRequestChainId = (req) => Number(req.query.chainId || req.body?.chainId || defaultChainId);

async function agentStoreRequest(method, path, data) {
    if (!agentStoreApiUrl || !getAuthorization()) throw new Error('Authenticated agent storage is unavailable.');
    const res = await axios({
        method,
        url: `${agentStoreApiUrl}${path}`,
        data,
        timeout: 8000,
        maxRedirects: 0,
        headers: {
            'Content-Type': 'application/json',
            Authorization: getAuthorization(),
            'X-Signing-Service-Token': process.env.SIGNING_SERVICE_TOKEN || ''
        }
    });
    return res.data;
}

async function listStoredAgents(smartAccountAddress, chainId) {
    const stored = await agentStoreRequest(
        'get',
        `/agents?smartAccount=${smartAccountAddress}&chainId=${chainId}`
    );
    if (!stored) return null;
    return stored;
}

async function getStoredAgent(smartAccountAddress, chainId, agentAddress) {
    return agentStoreRequest(
        'get',
        `/agents/internal/${smartAccountAddress}/${agentAddress}?chainId=${chainId}`
    );
}

app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        service: 'aa-smart-wallet-chatbot',
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime())
    });
});

app.post('/health', (req, res) => {
    res.send('OK');
});

// Generate an agent keypair for a smart account and set its scope
app.post('/api/agent/generate', async (req, res) => {
    try {
        const { smartAccountAddress, scope, maxAmount, name, validUntil, budget, maxUses, recipients } = req.body;
        const chainId = getRequestChainId(req);
        if (!smartAccountAddress || !scope) {
            return res.status(400).json({ error: 'Missing smartAccountAddress or scope' });
        }

        const accountKey = normalizeAddress(smartAccountAddress);
        if (!accountKey) {
            return res.status(400).json({ error: 'Invalid smartAccountAddress' });
        }

        const agentName = typeof name === 'string' && name.trim()
            ? name.trim().slice(0, 64)
            : 'Assistant';
        const agent = await agentStoreRequest('post', '/agents', {
            smartAccountAddress, ownerEoa: req.auth.address, chainId,
            name: agentName, scope, maxAmount: maxAmount || '0',
            // Smart Sessions: the backend compiles these into the on-chain session
            validUntil, budget, maxUses, recipients
        });
        if (!agent) return res.status(503).json({ error: 'The signing service is unavailable.' });
        res.json(publicAgentConfig(agent));
    } catch (e) {
        console.error('[Agent] Request failed.');
        res.status(500).json(toPublicError(e, 'We could not create the assistant. Please try again.'));
    }
});

// Check agent status
app.get('/api/agent/status/:smartAccountAddress', async (req, res) => {
    const chainId = getRequestChainId(req);
    const agents = await listStoredAgents(req.params.smartAccountAddress, chainId);
    if (!agents) {
        return res.status(400).json({ error: 'Invalid smartAccountAddress' });
    }

    if (agents.length === 0) {
        res.json({ configured: false });
    } else {
        const publicAgents = agents.map(publicAgentConfig);
        const firstAuthorized = publicAgents.find((agent) => agent.authorized) || publicAgents[0];
        res.json({
            configured: publicAgents.some((agent) => agent.authorized),
            agents: publicAgents,
            // Backward-compatible fields for older frontend code while Phase 3 UI migrates.
            agentAddress: firstAuthorized.agentAddress,
            scope: firstAuthorized.scope,
            maxAmount: firstAuthorized.maxAmount
        });
    }
});

app.patch('/api/agent/:smartAccountAddress/:agentAddress/authorize', async (req, res) => {
    const accountKey = normalizeAddress(req.params.smartAccountAddress);
    const agentKey = normalizeAddress(req.params.agentAddress);
    if (!accountKey || !agentKey) {
        return res.status(400).json({ error: 'Invalid smartAccountAddress or agentAddress' });
    }

    if (agentStoreApiUrl) {
        try {
            const agent = await agentStoreRequest(
                'patch',
                `/agents/${req.params.smartAccountAddress}/${req.params.agentAddress}/authorize`,
                {
                    chainId: getRequestChainId(req),
                    target: req.body.target,
                    selector: req.body.selector,
                    maxValueWei: req.body.maxValueWei,
                    validAfter: req.body.validAfter,
                    validUntil: req.body.validUntil,
                    txHashInstall: req.body.txHashInstall
                }
            );
            const agents = await listStoredAgents(req.params.smartAccountAddress, getRequestChainId(req));
            return res.json({ agent, agents });
        } catch (error) {
            return res.status(error.response?.status || 500).json(toPublicError(error, 'We could not authorize the assistant.'));
        }
    }

    return res.status(503).json({ error: 'The signing service is unavailable.' });
});

app.patch('/api/agent/:smartAccountAddress/:agentAddress/revoke', async (req, res) => {
    const accountKey = normalizeAddress(req.params.smartAccountAddress);
    const agentKey = normalizeAddress(req.params.agentAddress);
    if (!accountKey || !agentKey) {
        return res.status(400).json({ error: 'Invalid smartAccountAddress or agentAddress' });
    }

    if (agentStoreApiUrl) {
        try {
            const agent = await agentStoreRequest(
                'patch',
                `/agents/${req.params.smartAccountAddress}/${req.params.agentAddress}/revoke`,
                {
                    chainId: getRequestChainId(req),
                    txHashRevoke: req.body.txHashRevoke
                }
            );
            const agents = await listStoredAgents(req.params.smartAccountAddress, getRequestChainId(req));
            return res.json({ agent, agents });
        } catch (error) {
            return res.status(error.response?.status || 500).json(toPublicError(error, 'We could not revoke the assistant.'));
        }
    }

    return res.status(503).json({ error: 'The signing service is unavailable.' });
});

app.delete('/api/agent/:smartAccountAddress/:agentAddress', async (req, res) => {
    const accountKey = normalizeAddress(req.params.smartAccountAddress);
    const agentKey = normalizeAddress(req.params.agentAddress);
    if (!accountKey || !agentKey) {
        return res.status(400).json({ error: 'Invalid smartAccountAddress or agentAddress' });
    }

    if (agentStoreApiUrl) {
        try {
            const agent = await agentStoreRequest(
                'patch',
                `/agents/${req.params.smartAccountAddress}/${req.params.agentAddress}/revoke`,
                {
                    chainId: getRequestChainId(req),
                    txHashRevoke: req.query.txHashRevoke
                }
            );
            const agents = await listStoredAgents(req.params.smartAccountAddress, getRequestChainId(req));
            return res.json({ removed: true, agent, agents });
        } catch (error) {
            return res.status(error.response?.status || 500).json(toPublicError(error, 'We could not remove the assistant.'));
        }
    }

    return res.status(503).json({ error: 'The signing service is unavailable.' });
});

app.delete('/api/agent/:smartAccountAddress', async (req, res) => {
    const accountKey = normalizeAddress(req.params.smartAccountAddress);
    if (!accountKey) {
        return res.status(400).json({ error: 'Invalid smartAccountAddress' });
    }

    if (agentStoreApiUrl) {
        try {
            const agents = await agentStoreRequest(
                'delete',
                `/agents/${req.params.smartAccountAddress}?chainId=${getRequestChainId(req)}${req.query.txHashRevoke ? `&txHashRevoke=${req.query.txHashRevoke}` : ''}`
            );
            return res.json({ removed: true, agents });
        } catch (error) {
            return res.status(error.response?.status || 500).json(toPublicError(error, 'We could not remove the assistants.'));
        }
    }

    return res.status(503).json({ error: 'The signing service is unavailable.' });
});

app.post('/api/agent/sync/:smartAccountAddress', async (req, res) => {
    const accountKey = normalizeAddress(req.params.smartAccountAddress);
    if (!accountKey) {
        return res.status(400).json({ error: 'Invalid smartAccountAddress' });
    }

    const activeAgentAddresses = Array.isArray(req.body.activeAgentAddresses)
        ? req.body.activeAgentAddresses
        : [];
    const moduleInstalled = Boolean(req.body.moduleInstalled);

    if (agentStoreApiUrl) {
        try {
            const agents = await agentStoreRequest(
                'post',
                `/agents/${req.params.smartAccountAddress}/sync`,
                {
                    chainId: getRequestChainId(req),
                    moduleInstalled,
                    activeAgentAddresses
                }
            );
            return res.json({ agents });
        } catch (error) {
            return res.status(error.response?.status || 500).json(toPublicError(error, 'We could not synchronize assistants.'));
        }
    }

    return res.status(503).json({ error: 'The signing service is unavailable.' });
});

// Main chat execution
app.post('/api/chat', async (req, res) => {
    const { message, smartAccountAddress, agentAddress, chainId } = req.body;
    if (!message || !smartAccountAddress) {
        return res.status(400).json({ error: 'Missing message or smartAccountAddress' });
    }
    if (!agentAddress) {
        return res.status(400).json({ error: 'Missing agentAddress' });
    }

    const requestedChainId = Number(chainId || defaultChainId);
    const localChain = chainRegistry.get(requestedChainId);
    if (!localChain) {
        return res.status(400).json({ code: 'WRONG_NETWORK', error: `Chain ${requestedChainId} is not enabled.` });
    }
    let rpcUrl = localChain.rpcUrl;
    let bundlerUrl = localChain.bundlerUrl;
    let activeChainInfo = null;
    
    if (agentStoreApiUrl && chainId) {
        try {
            const configRes = await axios.get(`${agentStoreApiUrl}/config`);
            const chainInfo = configRes.data.chains.find(c => c.chainId === Number(chainId));
            if (chainInfo) {
                // This service's own .env wins; the backend config only fills gaps.
                rpcUrl = localChain.rpcUrl || chainInfo.rpcUrl;
                bundlerUrl = localChain.bundlerUrl || chainInfo.bundlerUrl;
                activeChainInfo = chainInfo;
            }
        } catch (e) {
            console.warn("Failed to fetch chain config, using this service's own chain settings", e.message);
        }
    }
    const chainProvider = rpcUrl.startsWith('wss://') 
        ? new ethers.WebSocketProvider(rpcUrl) 
        : new ethers.JsonRpcProvider(rpcUrl);


    const config = await getStoredAgent(smartAccountAddress, Number(chainId || defaultChainId), agentAddress).catch((error) => {
            console.error('[Agent] Failed to load persisted agent:', error.response?.data || error.message);
            return null;
        });
    if (!config) {
        return res.status(400).json({ error: 'Agent not configured. Please initialize agent first.' });
    }
    const runtimeStatus = getAgentRuntimeStatus(config);
    if (config.authorized === false || runtimeStatus === 'pending') {
        return res.status(400).json({ error: 'Agent is not authorized on-chain yet.' });
    }
    if (runtimeStatus === 'revoked') {
        return res.status(400).json({ error: 'Agent has been revoked. Create or select an active agent.' });
    }
    if (runtimeStatus === 'expired') {
        return res.status(400).json({ error: 'Agent access has expired. Create a new agent.' });
    }

    try {
        // 1. Setup tools based on scope
        let tools = [];
        let systemPrompt = `You are a helpful Web3 AI assistant. Your job is to translate user requests into function calls.
        Keep normal replies concise: lead with the answer, then at most three short supporting points.
        Use plain language. Never expose raw JSON, tool names, internal field names, stack traces, or revert strings.
        Do not invent balances, prices, transaction results, addresses, or hashes.
        If the user asks to repeat an action, set the 'repeat' parameter to that number.
        CRITICAL: Use the configured protocol addresses. Never invent USDC, WETH, router, or Aave pool addresses.
        CRITICAL: If the user does not specify a recipient address for a transfer, DO NOT hallucinate an address. You must return a normal text response asking them to provide the recipient address.
        CRITICAL: If the user asks to deposit, supply, invest, or stake USDC into Aave while the active scope is erc20, call aave_supply.`;

        if (config.scope === 'uniswap') {
            tools.push({
                type: 'function',
                function: {
                    name: 'uniswap_swap',
                    description: 'Swap exact input tokens for an output token on Uniswap V3 on ' + localChain.name,
                    parameters: {
                        type: 'object',
                        properties: {
                            tokenIn: { type: 'string', description: 'Address of input token (use "0xWETH" if not specified)' },
                            tokenOut: { type: 'string', description: 'Address of output token (use "0xUSDC" if not specified)' },
                            amountIn: { type: 'string', description: 'Amount of input token in human-readable format (e.g. "0.001")' },
                            repeat: { type: 'string', description: 'Number of times to repeat this operation independently (e.g., "1")' }
                        },
                        required: ['amountIn']
                    }
                }
            });
        } else if (config.scope === 'erc20') {
            tools.push({
                type: 'function',
                function: {
                    name: 'erc20_transfer',
                    description: 'Transfer ERC20 tokens to a recipient',
                    parameters: {
                        type: 'object',
                        properties: {
                            tokenAddress: { type: 'string', description: 'Address of ERC20 token to transfer. USDC on ' + localChain.name + ' is ' + (localChain.usdcToken || 'not configured') + '.' },
                            recipient: { type: 'string', description: 'Address of the recipient' },
                            amount: { type: 'string', description: 'Amount of tokens in human-readable format (e.g., "0.00005" or "1.5")' },
                            repeat: { type: 'string', description: 'Number of times to repeat this operation independently (e.g., "1")' }
                        },
                        required: ['tokenAddress', 'recipient', 'amount']
                    }
                }
            }, {
                type: 'function',
                function: {
                    name: 'aave_supply',
                    description: 'Supply USDC to the configured Aave Yield Pool. This executes approve + deposit as one batch UserOp.',
                    parameters: {
                        type: 'object',
                        properties: {
                            amount: { type: 'string', description: 'Amount of USDC in human-readable format (e.g., "100")' },
                            repeat: { type: 'string', description: 'Number of times to repeat this operation independently (normally "1")' }
                        },
                        required: ['amount']
                    }
                }
            });
        } else if (config.scope === 'native') {
            tools.push({
                type: 'function',
                function: {
                    name: 'transfer_eth',
                    description: 'Transfer native ETH to a recipient address',
                    parameters: {
                        type: 'object',
                        properties: {
                            recipient_address: { type: 'string', description: 'The recipient wallet address (0x...)' },
                            amount_eth: { type: 'string', description: 'Amount of ETH to send in human-readable format (e.g., "0.001")' },
                            repeat: { type: 'string', description: 'Number of times to repeat this operation independently (e.g., "1")' }
                        },
                        required: ['recipient_address', 'amount_eth']
                    }
                }
            });
        }

        // 2. Call Groq
        const chatCompletion = await groq.chat.completions.create({
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: message }
            ],
            model: 'openai/gpt-oss-120b',
            tools: tools,
            tool_choice: 'auto'
        });

        const responseMessage = chatCompletion.choices[0].message;
        
        if (!responseMessage.tool_calls || responseMessage.tool_calls.length === 0) {
            return res.json({ reply: responseMessage.content, ops: [] });
        }

        // 3. Process Tool Call & Validate
        const toolCall = responseMessage.tool_calls[0];
        if (!isToolAllowed(config.scope, toolCall.function.name)) {
            return res.status(400).json({
                code: 'ACTION_NOT_ALLOWED',
                error: 'This assistant is not authorized for that action.'
            });
        }
        const args = JSON.parse(toolCall.function.arguments);
        const repeatCount = Math.min(args.repeat || 1, 5); // Hardcap at 5
        const operationTags = TOOL_ACTION_TAGS[toolCall.function.name] || [ActionTag.FULL_SYNC];
        
        let target = "0x";
        let innerCallData = "0x";
        let value = "0";
        let callData = null;
        
        if (toolCall.function.name === 'uniswap_swap') {
            target = localChain.uniswapRouter || activeChainInfo?.contracts?.uniswapRouter;
            // Enforce WETH for tokenIn to avoid allowance issues and hallucinated addresses
            const safeTokenIn = localChain.wethToken || activeChainInfo?.contracts?.wethToken;
            const safeTokenOut = localChain.usdcToken || activeChainInfo?.contracts?.usdcToken;
            
            let amountInWei;
            try {
                amountInWei = ethers.parseEther(args.amountIn.toString());
            } catch (e) {
                return res.json({ reply: `Error parsing amount. Please use a valid number format like "0.001".`, ops: [] });
            }
            
            // Simplified ExactInputSingle for demo (using 0.3% fee pool, amountOutMinimum = 0)
            innerCallData = encodeUniswapSwap(
                safeTokenIn.toLowerCase(), 
                safeTokenOut.toLowerCase(), 
                3000, 
                smartAccountAddress, 
                amountInWei, 
                0n, 
                0n
            );
            value = amountInWei; // Always send ETH for WETH swaps
            
            // Off-chain limit check
            if (amountInWei > BigInt(ethers.parseEther(config.maxAmount))) {
                return res.json({ reply: `Rejected: Amount ${args.amountIn} exceeds max allowed (${config.maxAmount}).`, ops: [] });
            }

        } else if (toolCall.function.name === 'erc20_transfer') {
            // Enforce authorized USDC token to prevent SessionKey target mismatch
            target = localChain.usdcToken || activeChainInfo?.contracts?.usdcToken;
            
            // The LLM now provides a human-readable amount (e.g. "0.00005"). We convert it to base units using 6 decimals.
            let amountInWei;
            try {
                amountInWei = ethers.parseUnits(args.amount.toString(), 6);
            } catch (e) {
                return res.json({ reply: `Error parsing amount. Please use a valid number format like "0.00005".`, ops: [] });
            }
            
            innerCallData = encodeERC20Transfer(args.recipient, amountInWei);
            
            // Off-chain limit check
            if (amountInWei > BigInt(ethers.parseUnits(config.maxAmount, 6))) { // Assuming USDC 6 decimals for demo maxAmount
                return res.json({ reply: `Rejected: Amount exceeds max allowed (${config.maxAmount}).`, ops: [] });
            }

        } else if (toolCall.function.name === 'aave_supply') {
            const usdcToken = localChain.usdcToken || activeChainInfo?.contracts?.usdcToken;
            const aavePool = localChain.aavePool || activeChainInfo?.contracts?.aavePool;
            if (!usdcToken || !aavePool) {
                return res.status(400).json({ error: "Aave pool or USDC token is not configured for this chain." });
            }

            let amountInWei;
            try {
                amountInWei = ethers.parseUnits(args.amount.toString(), 6);
            } catch (e) {
                return res.json({ reply: `Error parsing amount. Please use a valid USDC amount like "100".`, ops: [] });
            }

            if (amountInWei <= 0n) {
                return res.json({ reply: `Rejected: Amount must be greater than zero.`, ops: [] });
            }

            if (amountInWei > BigInt(ethers.parseUnits(config.maxAmount, 6))) {
                return res.json({ reply: `Rejected: Amount ${args.amount} USDC exceeds max allowed (${config.maxAmount} USDC).`, ops: [] });
            }

            const erc20Iface = new ethers.Interface([
                "function approve(address spender, uint256 amount) returns (bool)"
            ]);
            const aaveIface = new ethers.Interface([
                "function deposit(uint256 amount)"
            ]);
            const approveData = erc20Iface.encodeFunctionData("approve", [aavePool, amountInWei]);
            const depositData = aaveIface.encodeFunctionData("deposit", [amountInWei]);
            callData = encodeERC7579Batch(
                [usdcToken, aavePool],
                [0n, 0n],
                [approveData, depositData]
            );

        } else if (toolCall.function.name === 'transfer_eth') {
            if (!ethers.isAddress(args.recipient_address)) {
                return res.json({ reply: `Invalid recipient address: ${args.recipient_address}`, ops: [] });
            }
            let amountInWei;
            try {
                amountInWei = ethers.parseEther(args.amount_eth.toString());
            } catch (e) {
                return res.json({ reply: `Error parsing amount. Please use a valid number like "0.001".`, ops: [] });
            }
            // Off-chain limit check against agent's max allowed value
            if (amountInWei > BigInt(ethers.parseEther(config.maxAmount || '0'))) {
                return res.json({ reply: `Rejected: Amount ${args.amount_eth} ETH exceeds max allowed (${config.maxAmount} ETH).`, ops: [] });
            }
            // Native ETH transfer: target = recipient, value = amount, callData = 0x
            target = args.recipient_address;
            innerCallData = '0x';
            value = amountInWei;

        } else if (toolCall.function.name === 'call_contract') {
            target = args.target;
            innerCallData = args.calldata;
            value = args.value;
            
            // Block dangerous selectors off-chain
            if (isBlockedSelector(innerCallData)) {
                return res.status(400).json({
                    code: 'ACTION_BLOCKED',
                    error: "This action is blocked by the assistant's security policy.",
                    ops: []
                });
            }
        }

        if (!callData) {
            callData = encodeERC7579Single(target, value, innerCallData);
        }
        
        // 4. Build, Sign, and Submit Loop
        const entryPoint = new ethers.Contract(
            smartSessions.ADDRESSES.ENTRY_POINT_V07,
            ['function getNonce(address sender, uint192 key) view returns (uint256)'],
            chainProvider
        );
        
        // Nexus 1.3.3: every agent is a SmartSessions session.
        const sessionInfo = { validatorType: 'smart-sessions', permissionId: config.permissionId };
        if (config.validatorType !== 'smart-sessions' || !/^0x[0-9a-fA-F]{64}$/.test(config.permissionId || '')) {
            return res.status(500).json({ code: 'AGENT_MISCONFIGURED', error: 'This assistant is missing its session data. Revoke it and create a new one.' });
        }
        let baseNonce;
        try {
            baseNonce = await entryPoint.getNonce(smartAccountAddress, smartSessions.smartSessionsNonceKey());
        } catch (e) {
            return res.status(500).json({ code: 'NONCE_UNAVAILABLE', error: 'We could not prepare the account nonce. Please try again.' });
        }

        const agentWallet = {
            address: config.agentAddress,
            signUserOp: async (userOp) => {
                const result = await agentStoreRequest('post',
                    `/agents/internal/${smartAccountAddress}/${config.agentAddress}/sign`,
                    { chainId: Number(chainId || defaultChainId), userOp });
                if (!result?.signature) throw new Error('The signing service is unavailable.');
                return result.signature;
            }
        };
        let opsResults = [];

        // ── Waterfall Gas Routing ────────────────────────────────────────────
        // Resolve paymaster route ONCE before the loop (nonce-independent).
        // Route A  → custom token paymaster
        // Route B  → native ETH fallback (silently)
        // Route C  → throws, message returned to user
        let paymasterRoute = null;
        let gasNote = '';
        const paymasterAddress = localChain.paymaster || activeChainInfo?.contracts?.paymaster || '';
        const gasTokenAddress  = localChain.gasToken || activeChainInfo?.contracts?.usdcToken || '';

        if (paymasterAddress && gasTokenAddress) {
            try {
                // --- Lightweight gas estimate for routing decision (no paymaster attached) ---
                const { ethers: _ethers } = require('ethers'); // already imported, just for clarity
                const { getDynamicGasFees, estimateUserOperationGas } = require('./userOpBuilder');
                const { maxFeePerGas } = await getDynamicGasFees(chainProvider);

                // Build a throwaway op for estimation (no paymaster, dummy sig)
                const dummyNonce = baseNonce;
                const dummySig = isSmartSessionAgent
                    ? getStubSignature({ nonce: dummyNonce }, { permissionId: config.permissionId })
                    : ethers.hexlify(ethers.concat([
                        agentWallet.address,
                        '0xfffffffffffffffffffffffffffffff0000000000000000000000000000000007aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1c'
                    ]));
                const dummyOp = {
                    sender: smartAccountAddress,
                    nonce: '0x' + dummyNonce.toString(16),
                    callData,
                    callGasLimit: '0x0',
                    verificationGasLimit: '0x0',
                    preVerificationGas: '0x0',
                    maxFeePerGas: '0x' + maxFeePerGas.toString(16),
                    maxPriorityFeePerGas: '0x' + maxFeePerGas.toString(16),
                    paymaster: '0x',
                    paymasterVerificationGasLimit: '0x',
                    paymasterPostOpGasLimit: '0x',
                    paymasterData: '0x',
                    signature: dummySig,
                };

                let gasEstimate;
                try {
                    gasEstimate = await estimateUserOperationGas(dummyOp, bundlerUrl);
                } catch (estErr) {
                    // If estimation fails, use safe fallback values for routing decision only
                    console.warn('[PaymasterRouter] Estimation failed for routing, using safe fallbacks:', estErr.message);
                    gasEstimate = {
                        callGasLimit: '2000000',
                        verificationGasLimit: '1000000',
                        preVerificationGas: '100000',
                    };
                }

                // ── Token cost calculation (Hardcoded to $2500 as requested) ────────
                let ethPriceUsd = 2500; 
                
                // tokenEthExchangeRate: token-wei per ETH-wei  (USDC has 6 decimals)
                const tokenEthExchangeRate = BigInt(Math.round(ethPriceUsd * 1e6));

                paymasterRoute = await resolvePaymasterRoute({
                    provider: chainProvider,
                    smartAccountAddress,
                    paymasterAddress,
                    gasTokenAddress,
                    tokenEthExchangeRate,
                    gasEstimate,
                    maxFeePerGas,
                    entryPointAddress: smartSessions.ADDRESSES.ENTRY_POINT_V07,
                });

                gasNote = paymasterRoute.gasNote || '';
                console.log(`[Chat] Gas route resolved: Route ${paymasterRoute.route} — ${gasNote}`);

            } catch (routeErr) {
                // Route C: both paths exhausted → surface to user, do NOT proceed
                return res.status(400).json(toPublicError(routeErr, 'There are not enough funds to pay gas for this action.'));
            }
        } else {
            console.log('[Chat] Paymaster or gas token not configured — skipping paymaster router, using native ETH.');
            gasNote = '⛽ Gas paid in native ETH (paymaster not configured).';
        }
        // ── End Gas Routing ──────────────────────────────────────────────────

        // Fire sequentially but without waiting for block confirmation (using predicted nonces)
        for (let i = 0; i < repeatCount; i++) {
            const currentNonce = baseNonce + BigInt(i);
            
            try {
                const opHash = await buildAndSendAgentOp(
                    agentWallet,
                    chainProvider,
                    smartAccountAddress,
                    callData,
                    smartSessions.ADDRESSES.ENTRY_POINT_V07,
                    smartSessions.ADDRESSES.SMART_SESSIONS,
                    currentNonce,
                    bundlerUrl,
                    paymasterRoute,  // Route A → paymaster fields set; Route B/null → 0x
                    sessionInfo
                );
                
                // Wait for the UserOp to be completely mined before sending the next one
                const receipt = await waitForUserOp(opHash, 90000, bundlerUrl);
                
                const explorerUrl = localChain.explorerUrl;
                let txUrl = `${explorerUrl}/search?f=0&q=${opHash}`;
                if (receipt && receipt.receipt && receipt.receipt.transactionHash) {
                    txUrl = `${explorerUrl}/tx/${receipt.receipt.transactionHash}`;
                }

                opsResults.push({
                    iteration: i + 1,
                    opHash: opHash,
                    txUrl: txUrl,
                    tags: operationTags
                });
                
            } catch (err) {
                console.error(`[Chat] Operation ${i + 1} failed.`);
                return res.status(500).json({ ...toPublicError(err), opsResults });
            }
        }

        const routeTag = paymasterRoute?.route === 'A' ? ' via custom token paymaster' : ' via native ETH';
        res.json({ 
            reply: `I have initiated ${repeatCount} operation(s) on your behalf${routeTag}. ${gasNote}`, 
            ops: opsResults 
        });

    } catch (error) {
        console.error('[Chat] Request failed.');
        res.status(500).json(toPublicError(error));
    }
});

const PORT = process.env.PORT || 3001;

app.listen(PORT, '0.0.0.0', () => {
    console.log(`Chatbot backend listening on port ${PORT}`);
});

module.exports = app;

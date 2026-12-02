'use strict';
/**
 * Financial assistant routes (portfolio, market data, quotes, analysis chat and transaction proposals), mounted in
 * the single agent service. Formerly the separate financial-agent service; the logic is unchanged apart from
 * server-side conversation history.
 */
const express = require('express');
const { ethers } = require('ethers');

const { runFinancialAgent } = require('./agent/financialAgent');
const { getLedger, getMarketData } = require('./db/backendClient');
const { assessAaveSupplyRisk } = require('./defi/aave/aaveRiskService');
const { getUniswapQuote } = require('./defi/uniswap/uniswapQuoteService');
const {
  createProposal,
  getProposal,
  confirmProposal,
  rejectProposal,
  advanceStatus,
  sweepExpiredProposals,
  NotFoundError,
  ForbiddenError,
  ConflictError,
} = require('./transactions/proposalService');
const { getChainConfig, isChainEnabled, describeEnabledChains, DEFAULT_CHAIN_ID } = require('./config/chains');
const { describeCalls } = require('./transactions/describeCalls');

const HISTORY_TURNS = 10;
const HISTORY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * @param {{ kv: { get(k: string): Promise<string|undefined>, set(k: string, v: string, ttlMs?: number): Promise<void> } }} deps
 * @returns {import('express').Router} routes under /api/financial (the caller applies auth first)
 */
function createFinancialRouter({ kv }) {
  const router = express.Router();

  // ── Provider cache ────────────────────────────────────────────────────────────
  const _providers = {};
  function getProvider(chainId) {
    if (!_providers[chainId]) {
      const chain = getChainConfig(chainId);
      _providers[chainId] = chain.rpcUrl.startsWith('wss://')
        ? new ethers.WebSocketProvider(chain.rpcUrl)
        : new ethers.JsonRpcProvider(chain.rpcUrl, Number(chainId), { staticNetwork: true });
    }
    return _providers[chainId];
  }

  // ── Error handler middleware ───────────────────────────────────────────────────
  function handleError(err, res) {
    if (err instanceof NotFoundError || err instanceof ForbiddenError || err instanceof ConflictError) {
      return res.status(err.statusCode).json({ code: err.name || 'REQUEST_REJECTED', error: err.message });
    }
    console.error('[Server Error]', err.message);
    if (err.statusCode && err.statusCode < 500) {
      return res.status(err.statusCode).json({ code: 'REQUEST_INVALID', error: err.message });
    }
    return res.status(500).json({
      code: 'FINANCIAL_AGENT_UNAVAILABLE',
      error: 'The financial assistant is unavailable right now. Please try again.'
    });
  }

  // ── Validation helpers ────────────────────────────────────────────────────────
  const PRICE_MAX_AGE_MS = Number(process.env.PRICE_FEED_MAX_AGE_SECONDS || 3 * 60 * 60) * 1000;
  function isStale(updatedAt) {
    const at = updatedAt ? new Date(updatedAt).getTime() : NaN;
    return !Number.isFinite(at) || Date.now() - at > PRICE_MAX_AGE_MS;
  }

  const ACTIONS = new Set(['AAVE_SUPPLY', 'UNISWAP_SWAP', 'ERC20_TRANSFER', 'ETH_TRANSFER']);
  /** Proposal calls are stored and later shown/executed: accept only a small, well-formed list. */
  function requireCalls(calls) {
    if (!Array.isArray(calls) || calls.length === 0 || calls.length > 10) {
      throw Object.assign(new Error('calls must be an array of 1-10 calls'), { statusCode: 400 });
    }
    return calls.map((call, index) => {
      if (!call || typeof call !== 'object') throw Object.assign(new Error(`calls[${index}] must be an object`), { statusCode: 400 });
      const target = requireAddress(call.target, `calls[${index}].target`);
      const value = String(call.value ?? '0');
      if (!/^\d{1,78}$/.test(value)) throw Object.assign(new Error(`calls[${index}].value must be a wei integer`), { statusCode: 400 });
      const callData = String(call.callData ?? '0x');
      if (!/^0x([0-9a-fA-F]{2}){0,20000}$/.test(callData)) throw Object.assign(new Error(`calls[${index}].callData must be hex`), { statusCode: 400 });
      return { target, value, callData };
    });
  }
  function requireSmallObject(value, field) {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value).length > 8_000) {
      throw Object.assign(new Error(`${field} must be a small object`), { statusCode: 400 });
    }
    return value;
  }
  function requireAddress(value, field) {
    if (!value || !ethers.isAddress(value)) {
      throw Object.assign(new Error(`${field} must be a valid Ethereum address`), { statusCode: 400 });
    }
    return value.toLowerCase();
  }

  function requireChainId(value) {
    const id = Number(value);
    if (!Number.isFinite(id) || id <= 0) {
      throw Object.assign(new Error('chainId must be a positive integer'), { statusCode: 400 });
    }
    if (!isChainEnabled(id)) {
      throw Object.assign(new Error(`This platform is available only on: ${describeEnabledChains()}.`), { statusCode: 400 });
    }
    return id;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // ROUTES
  // ─────────────────────────────────────────────────────────────────────────────

  // ── POST /api/financial/chat ──────────────────────────────────────────────────
  // Main agentic endpoint. The AI orchestrates read and prepare tools.
  router.post('/api/financial/chat', async (req, res) => {
    try {
      // liveContext from the client is ignored: the agent reads account data itself (it used to be trusted as "truth").
      // Conversation history lives on the server (per wallet, chain and account); client-sent history is ignored.
      const { message, smartAccountAddress, chainId, agentAddress } = req.body;
      const userId = req.auth.address;

      if (typeof message !== 'string' || !message.trim()) return res.status(400).json({ error: 'message is required' });
      if (message.length > 2000) return res.status(400).json({ error: 'message is limited to 2000 characters' });
      if (!smartAccountAddress) return res.status(400).json({ error: 'smartAccountAddress is required' });
      if (!userId) return res.status(400).json({ error: 'userId (EOA address) is required' });

      const resolvedChainId = requireChainId(chainId || DEFAULT_CHAIN_ID);
      requireAddress(smartAccountAddress, 'smartAccountAddress');

      const historyKey = `financial-history:${userId.toLowerCase()}:${resolvedChainId}:${smartAccountAddress.toLowerCase()}`;
      const stored = await kv.get(historyKey).catch(() => undefined);
      const conversationHistory = stored ? JSON.parse(stored) : [];
      const result = await runFinancialAgent({
        message,
        smartAccountAddress: smartAccountAddress.toLowerCase(),
        chainId: resolvedChainId,
        userId: userId.toLowerCase(),
        agentAddress: agentAddress ? requireAddress(agentAddress, 'agentAddress') : undefined,
        conversationHistory,
      });
      const nextHistory = [...conversationHistory, { role: 'user', content: message }, { role: 'assistant', content: String(result.reply || '') }].slice(-HISTORY_TURNS);
      await kv.set(historyKey, JSON.stringify(nextHistory), HISTORY_TTL_MS).catch(() => {});

      res.json(result);
    } catch (err) {
      handleError(err, res);
    }
  });

  // ── GET /api/financial/portfolio/:chainId/:wallet ─────────────────────────────
  router.get('/api/financial/portfolio/:chainId/:wallet', async (req, res) => {
    try {
      const chainId = requireChainId(req.params.chainId);
      requireAddress(req.params.wallet, 'wallet');
      const ledger = await getLedger(req.params.wallet, chainId);
      const market = await getMarketData(chainId);

      const ethPrice  = market ? parseFloat(market.ethPriceUsd)  : 0;
      const usdcPrice = market ? parseFloat(market.usdcPriceUsd) : 1;
    
      const ethFormatted = ledger ? ethers.formatUnits(ledger.ethBalanceWei, 18) : '0';
      const usdcFormatted = ledger ? ethers.formatUnits(ledger.usdcBalanceWei, 6) : '0';
    
      const ethValueUsd = parseFloat(ethFormatted) * ethPrice;
      const usdcValueUsd = parseFloat(usdcFormatted) * usdcPrice;
      const totalValueUsd = ethValueUsd + usdcValueUsd;

      const snapshot = {
        walletAddress: req.params.wallet,
        chainId,
        timestamp: Math.floor(Date.now() / 1000),
        totalValueUsd,
        source: 'db_cache',
        ledgerUpdatedAt: ledger?.ledgerUpdatedAt ?? null,
        assets: [
          { symbol: 'ETH', tokenAddress: null, isEth: true, balanceRaw: ledger?.ethBalanceWei ?? '0', balanceFormatted: ethFormatted, decimals: 18, priceUsd: ethPrice, valueUsd: ethValueUsd, allocationPercentage: totalValueUsd > 0 ? (ethValueUsd / totalValueUsd) * 100 : 0 },
          { symbol: 'USDC', tokenAddress: getChainConfig(chainId).usdcAddress, isEth: false, balanceRaw: ledger?.usdcBalanceWei ?? '0', balanceFormatted: usdcFormatted, decimals: 6, priceUsd: usdcPrice, valueUsd: usdcValueUsd, allocationPercentage: totalValueUsd > 0 ? (usdcValueUsd / totalValueUsd) * 100 : 0 },
        ],
      };
      res.json(snapshot);
    } catch (err) {
      handleError(err, res);
    }
  });

  // ── GET /api/financial/market/prices ─────────────────────────────────────────
  router.get('/api/financial/market/prices', async (req, res) => {
    try {
      const chainId = requireChainId(req.query.chainId || DEFAULT_CHAIN_ID);
      const market = await getMarketData(chainId);
      const prices = market ? {
        ETH_USD:  { priceUsd: market.ethPriceUsd, isStale: isStale(market.priceUpdatedAt), updatedAt: market.priceUpdatedAt },
        USDC_USD: { priceUsd: market.usdcPriceUsd, isStale: isStale(market.priceUpdatedAt), updatedAt: market.priceUpdatedAt },
      } : {};
      res.json({ chainId, prices, timestamp: Math.floor(Date.now() / 1000) });
    } catch (err) {
      handleError(err, res);
    }
  });

  // ── GET /api/financial/aave/:chainId/usdc ────────────────────────────────────
  // Express 5 optional segment syntax ({/:wallet}); the old ':wallet?' form is rejected at startup.
  router.get('/api/financial/aave/:chainId/usdc{/:wallet}', async (req, res) => {
    try {
      const chainId = requireChainId(req.params.chainId);
      const wallet = req.params.wallet;
      const marketData = await getMarketData(chainId);
      const supplyApyPercentage = marketData ? (marketData.aaveApyBps / 100).toFixed(4) : "0.0000";
      const market = {
        chainId, asset: 'USDC', symbol: 'USDC',
        availableLiquidity: marketData?.aaveLiquidity ?? '0',
        supplyCap: '0', supplyApyPercentage, isActive: true, isFrozen: false, source: 'db_cache',
        timestamp: Math.floor(Date.now() / 1000),
      };

      let position = { earnings: "0", principal: "0", totalBalance: "0" };
      if (wallet) {
        const ledger = await getLedger(wallet, chainId);
        if (ledger) {
          const principalFloat = parseFloat(ethers.formatUnits(ledger.aaveDepositedWei || '0', 6));
          const earningsFloat = parseFloat(ethers.formatUnits(ledger.aaveEarningsWei || '0', 6));
          position = {
            principal: principalFloat.toFixed(6),
            earnings: earningsFloat.toFixed(6),
            totalBalance: (principalFloat + earningsFloat).toFixed(6),
          };
        }
      }

      const risk = assessAaveSupplyRisk({ supplyApyPercentage });
      res.json({ market, position, riskAssessment: risk });
    } catch (err) {
      handleError(err, res);
    }
  });

  // ── GET /api/financial/uniswap/quote ─────────────────────────────────────────
  router.get('/api/financial/uniswap/quote', async (req, res) => {
    try {
      const { chainId, tokenIn, tokenOut, amountIn, feeTier } = req.query;
      if (!tokenIn || !tokenOut || !amountIn) {
        return res.status(400).json({ error: 'tokenIn, tokenOut, and amountIn are required' });
      }
      const resolvedChainId = requireChainId(chainId || DEFAULT_CHAIN_ID);
      requireAddress(tokenIn, 'tokenIn');
      requireAddress(tokenOut, 'tokenOut');

      if (typeof amountIn !== 'string' || !/^\d+(\.\d{1,18})?$/.test(amountIn)) {
        return res.status(400).json({ error: 'amountIn must be a positive decimal number' });
      }
      if (feeTier !== undefined && ![100, 500, 3000, 10000].includes(Number(feeTier))) {
        return res.status(400).json({ error: 'feeTier must be one of 100, 500, 3000, 10000' });
      }
      const provider = getProvider(resolvedChainId);
      const quote = await getUniswapQuote(provider, resolvedChainId, {
        tokenIn,
        tokenOut,
        amountIn,
        feeTier: feeTier ? Number(feeTier) : undefined,
      });
      res.json(quote);
    } catch (err) {
      handleError(err, res);
    }
  });

  // ── POST /api/financial/proposals ────────────────────────────────────────────
  // Create a proposal directly (without going through the agent).
  router.post('/api/financial/proposals', async (req, res) => {
    try {
      const { smartAccountAddress, agentAddress, chainId, action, calls, displayedSummary, financialContext } = req.body;
      const userId = req.auth.address;
      if (!userId || !smartAccountAddress || !chainId || !action || !calls) {
        return res.status(400).json({ error: 'userId, smartAccountAddress, chainId, action, calls are required' });
      }

      if (typeof action !== 'string' || !ACTIONS.has(action)) {
        throw Object.assign(new Error(`action must be one of ${[...ACTIONS].join(', ')}`), { statusCode: 400 });
      }
      const account = requireAddress(smartAccountAddress, 'smartAccountAddress');
      const resolvedChainId = requireChainId(chainId);
      const checkedCalls = requireCalls(calls);
      // The summary the user will confirm is decoded from the calls; a client-written summary is never stored as such.
      const described = describeCalls(getChainConfig(resolvedChainId), checkedCalls, account);
      if (described.action !== action) {
        throw Object.assign(new Error(`calls do not match action ${action} (they are ${described.action})`), { statusCode: 400 });
      }
      const proposal = await createProposal({
        userId: userId.toLowerCase(),
        smartAccountAddress: account,
        agentAddress: agentAddress ? requireAddress(agentAddress, 'agentAddress') : 'direct',
        chainId: resolvedChainId,
        action,
        calls: checkedCalls,
        displayedSummary: described.displayedSummary,
        financialContext: { ...requireSmallObject(financialContext, 'financialContext'), clientNote: displayedSummary ? 'client summary ignored' : undefined },
      });

      res.status(201).json(proposal);
    } catch (err) {
      handleError(err, res);
    }
  });

  // ── GET /api/financial/proposals/:id ─────────────────────────────────────────
  router.get('/api/financial/proposals/:id', async (req, res) => {
    try {
      const userId = req.auth.address;
      if (!userId) return res.status(401).json({ error: 'userId query param or x-user-id header is required' });
      const proposal = await getProposal(req.params.id, userId);
      res.json(proposal);
    } catch (err) {
      handleError(err, res);
    }
  });

  // ── POST /api/financial/proposals/:id/confirm ────────────────────────────────
  router.post('/api/financial/proposals/:id/confirm', async (req, res) => {
    let proposal;
    try {
      const userId = req.auth.address;
      if (!userId) return res.status(401).json({ error: 'userId is required' });
      proposal = await confirmProposal(req.params.id, userId);
      res.json({
        ...proposal,
        message: `Proposal ${proposal.id} confirmed.`,
      });
    } catch (err) {
      if (proposal?.id) {
        await advanceStatus(proposal.id, 'FAILED').catch(() => {});
      }
      handleError(err, res);
    }
  });

  // ── POST /api/financial/proposals/:id/reject ─────────────────────────────────
  router.post('/api/financial/proposals/:id/reject', async (req, res) => {
    try {
      const userId = req.auth.address;
      if (!userId) return res.status(401).json({ error: 'userId is required' });
      const proposal = await rejectProposal(req.params.id, userId, req.body.reason);
      res.json(proposal);
    } catch (err) {
      handleError(err, res);
    }
  });


  return router;
}

/** Expires stale proposals now and every minute (non-fatal when the database is not migrated yet). */
function startProposalSweeper() {
  sweepExpiredProposals().catch((err) => console.warn('[Financial] Could not sweep proposals:', err.message));
  const timer = setInterval(() => { sweepExpiredProposals().catch(() => {}); }, 60_000);
  timer.unref();
  return timer;
}

module.exports = { createFinancialRouter, startProposalSweeper };

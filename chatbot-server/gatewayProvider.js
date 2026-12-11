'use strict';
const { ethers } = require('ethers');

/**
 * Chain providers for this service. When the backend's RPC gateway is configured (RPC_GATEWAY_URL, or the existing
 * AGENT_STORE_API_URL / CONFIG_API_URL, plus SIGNING_SERVICE_TOKEN) every read goes through it: one cache, one rate
 * budget, failover and circuit breaking shared with the rest of the platform, and the chain's RPC key stays in the
 * backend. Without it, or with RPC_GATEWAY_DISABLED=true, it falls back to the direct URL as before.
 * The gateway accepts one request per call, so batching is off.
 */
function gatewayBase(env = process.env) {
  if (env.RPC_GATEWAY_DISABLED === 'true') return null;
  const base = (env.RPC_GATEWAY_URL || env.AGENT_STORE_API_URL || env.CONFIG_API_URL || '').replace(/\/$/, '');
  return base && env.SIGNING_SERVICE_TOKEN ? base : null;
}

function createChainProvider(chainId, directRpcUrl, env = process.env) {
  const network = Number(chainId);
  const base = gatewayBase(env);
  if (base) {
    const request = new ethers.FetchRequest(`${base}/internal/rpc/${network}`);
    request.setHeader('X-Signing-Service-Token', env.SIGNING_SERVICE_TOKEN);
    return new ethers.JsonRpcProvider(request, network, { staticNetwork: true, batchMaxCount: 1 });
  }
  if (!directRpcUrl) throw new Error(`No RPC available for chain ${chainId}`);
  if (!/^https?:\/\//i.test(directRpcUrl)) {
    if (/^wss:\/\//i.test(directRpcUrl)) return new ethers.WebSocketProvider(directRpcUrl);
    throw new Error('RPC URL must be http(s)');
  }
  return new ethers.JsonRpcProvider(directRpcUrl, network, { staticNetwork: true });
}

module.exports = { createChainProvider, gatewayBase };

import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from "react";
import { ethers } from "ethers";
import { IEntryPointABI, SmartAccountABI, ERC20_ABI, K1ValidatorABI, MultisigABI } from "../utils/abis";
import { useToast } from "./ToastContext";
import { getInstalledModules, predictSmartAccountAddress } from "../utils/helpers";
import {
  getAccountHistory,
  getAccountOverview,
  getEventStreamUrl,
  getUserOperation,
  saveUserOperation,
  submitActionEvent,
  syncAccountLedger,
  upsertSmartAccount,
} from "../utils/backendApi";
import {
  getChainConfig,
  getChainContracts,
  getDefaultChainId,
  getNativeCurrency,
  getReadRpcUrl,
  SHARED_CONTRACTS,
} from "../config/chains";
import { getFriendlyErrorMessage } from "../utils/errors";
import { authenticatedFetch, configureWalletAuth, clearWalletAuth } from "../utils/auth";
import { connectEventStream } from "../utils/eventStream";
import { ActionTag, expandActionTags, labelToActionTag, normalizeActionTags } from "../constants/actionTags";
import { readStoredJson, readStoredString, removeStoredValue, StorageKey, subscribeToStorage, writeStoredJson, writeStoredString } from "../utils/storage";

const AppContext = createContext();
const FINANCIAL_API = (import.meta.env.VITE_FINANCIAL_AGENT_URL || import.meta.env.VITE_CHATBOT_API_URL || "http://127.0.0.1:3002").replace(/\/$/, "");
const SHARED_DATA_CACHE_KEY = "aa_wallet_shared_data_cache";
const AGENT_READY_CACHE_KEY = "aa_wallet_agent_ready_accounts";
const SHARED_DATA_MAX_AGE_MS = 5 * 60 * 1000;
const EMPTY_SHARED_DATA_CACHE = {
  portfolio: {},
  prices: {},
  aave: {},
  paymasterAllowance: {},
};

function readPersistedSharedDataCache() {
  try {
    const parsed = readStoredJson(SHARED_DATA_CACHE_KEY, null, (value) => value && typeof value === 'object');
    if (!parsed) return EMPTY_SHARED_DATA_CACHE;
    const now = Date.now();
    return Object.fromEntries(
      Object.entries(EMPTY_SHARED_DATA_CACHE).map(([section, emptyValue]) => [
        section,
        Object.fromEntries(
          Object.entries(parsed[section] || emptyValue).map(([key, entry]) => [
            key,
            {
              ...entry,
              loading: false,
              stale: entry?.updatedAt ? now - entry.updatedAt > SHARED_DATA_MAX_AGE_MS : true,
            },
          ])
        ),
      ])
    );
  } catch {
    return EMPTY_SHARED_DATA_CACHE;
  }
}

function persistSharedDataCache(cache) {
  try {
    const serializable = Object.fromEntries(
      Object.entries(cache).map(([section, entries]) => [
        section,
        Object.fromEntries(
          Object.entries(entries || {}).map(([key, entry]) => [
            key,
            { ...entry, loading: false },
          ])
        ),
      ])
    );
    writeStoredJson(SHARED_DATA_CACHE_KEY, serializable);
  } catch {
    // Cache writes are best-effort only.
  }
}

function getAgentReadyCacheKey(chainId, smartAccountAddress) {
  if (!chainId || !smartAccountAddress) return null;
  return `${Number(chainId)}:${smartAccountAddress.toLowerCase()}`;
}

function readAgentReadyCache() {
  try {
    return readStoredJson(AGENT_READY_CACHE_KEY, {}, (value) => value && typeof value === 'object' && !Array.isArray(value));
  } catch {
    return {};
  }
}

function isCachedAgentReady(chainId, smartAccountAddress) {
  const key = getAgentReadyCacheKey(chainId, smartAccountAddress);
  if (!key) return false;
  return Boolean(readAgentReadyCache()[key]?.agentReady);
}

function persistAgentReady(chainId, smartAccountAddress, agentReady) {
  const key = getAgentReadyCacheKey(chainId, smartAccountAddress);
  if (!key) return;
  try {
    const cache = readAgentReadyCache();
    if (agentReady) {
      cache[key] = { agentReady: true, updatedAt: Date.now() };
    } else {
      delete cache[key];
    }
    writeStoredJson(AGENT_READY_CACHE_KEY, cache);
  } catch {
    // Cache writes are best-effort only.
  }
}

export const useAppContext = () => useContext(AppContext);

export const AppProvider = ({ children }) => {
  const [currentView, setCurrentView] = useState(() => {
    try {
      return readStoredString(StorageKey.CURRENT_VIEW, 'home');
    } catch {
      return 'home';
    }
  });

  const [setupStep, setSetupStep] = useState(1);

  useEffect(() => {
    writeStoredString(StorageKey.CURRENT_VIEW, currentView);
  }, [currentView]);

  const [provider, setProvider] = useState(null);
  const [signer, setSigner] = useState(null);
  const toast = useToast();
  const [eoaAddress, setEoaAddress] = useState(null);
  const [chainId, setChainId] = useState(null);
  const [refreshTrigger, setRefreshTrigger] = useState(0);
  useEffect(() => {
    const handleConfigUpdated = () => setRefreshTrigger((value) => value + 1);
    window.addEventListener("aa-config-updated", handleConfigUpdated);
    return () => window.removeEventListener("aa-config-updated", handleConfigUpdated);
  }, []);

  const expectedChainId = getDefaultChainId();
  const currentChain = getChainConfig(chainId) || getChainConfig(expectedChainId);
  const currentContracts = getChainContracts(currentChain?.chainId);
  const nativeToken = getNativeCurrency(currentChain?.chainId).symbol;
  const isAmoy = currentChain?.name === "Polygon Amoy";

  const getUsdcAddress = useCallback((targetChainId = currentChain?.chainId) => (
    getChainContracts(targetChainId).usdcToken || ""
  ), [currentChain?.chainId]);


  const [eoaETHBalance, setEoaETHBalance] = useState("0");
  const [eoaUSDCBalance, setEoaUSDCBalance] = useState("0");

  const [smartAccountAddress, setSmartAccountAddress] = useState(null);

  const [smartAccountStatus, setSmartAccountStatus] = useState("checking");
  const [isSmartAccountDeployed, setIsSmartAccountDeployed] = useState(false);

  // Financial Agent Chat State (Persists across tabs, resets on reload)
  const [financeAgentMessages, setFinanceAgentMessages] = useState([
    {
      id: 1,
      role: 'agent',
      content: `Hello! I'm your Portfolio Intelligence Agent.\n\nI can help you monitor your portfolio, check market prices, analyze DeFi yields, and prepare transactions.\n\nHow can I assist you today?`,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      toolCalls: []
    }
  ]);
  const [financeAgentHistory, setFinanceAgentHistory] = useState([]);

  // Auto-predict smart account when eoaAddress and provider are ready
  useEffect(() => {
    let active = true;
    const predictAndCheck = async () => {
      if (!eoaAddress || !provider) {
        if (active) {
          setSmartAccountAddress(null);
          setSmartAccountStatus("checking");
          setIsSmartAccountDeployed(false);
          setInstalledModules({
            hasSessionKey: false,
            hasSocialRecovery: false,
            hasWebAuthn: false,
            rawValidators: [],
          });
        }
        return;
      }
      try {
        const network = await provider.getNetwork();
        const activeChainId = Number(network.chainId);
        if (activeChainId !== expectedChainId) {
          if (active) {
            setSmartAccountAddress(null);
            setSmartAccountStatus("checking");
            setIsSmartAccountDeployed(false);
          }
          return;
        }
        // Official Nexus 1.3.3 factory (canonical address on every chain)
        const predicted = await predictSmartAccountAddress(eoaAddress, provider);
        if (!active || !predicted) return;

        setSmartAccountAddress(predicted);
        const cachedAgentReady = isCachedAgentReady(activeChainId, predicted);
        if (cachedAgentReady) {
          setInstalledModules((prev) => ({ ...prev, hasSessionKey: true }));
          setSmartAccountStatus("agent_ready");
        } else {
          setSmartAccountStatus("checking");
        }

        // Check if deployed
        const code = await provider.getCode(predicted);
        if (code !== "0x") {
          setIsSmartAccountDeployed(true);
          if (!cachedAgentReady) setSmartAccountStatus("deployed");
        } else {
          setIsSmartAccountDeployed(false);
          if (!cachedAgentReady) setSmartAccountStatus("predicted");
        }
      } catch (err) {
        console.error("Failed to predict and check smart account:", err);
      }
    };
    predictAndCheck();
    return () => { active = false; };
  }, [eoaAddress, provider, expectedChainId]);

  const [saETHBalance, setSaETHBalance] = useState("0");
  const [saUSDCBalance, setSaUSDCBalance] = useState("0");
  const [saEntryPointDeposit, setSaEntryPointDeposit] = useState("0");
  const [saOwner, setSaOwner] = useState("");
  const [isMultisigOwner, setIsMultisigOwner] = useState(false);

  // Module installation status — fetched once via getValidatorsPaginated on connect
  // { hasSessionKey, hasSocialRecovery, hasWebAuthn, rawValidators }
  const [installedModules, setInstalledModules] = useState({
    hasSessionKey: false,
    hasSocialRecovery: false,
    hasWebAuthn: false,
    rawValidators: [],
  });
  const [loadingModules, setLoadingModules] = useState(false);
  const installedModulesRef = useRef(installedModules);
  useEffect(() => {
    installedModulesRef.current = installedModules;
  }, [installedModules]);
  const moduleRefreshInFlightRef = useRef(null);
  const lastModuleRefreshAtRef = useRef(0);
  const refreshAllInFlightRef = useRef(null);
  const refreshLightInFlightRef = useRef(null);
  const refreshLightDataRef = useRef(null);
  const lastRefreshAllAtRef = useRef(0);
  // Prevents event-driven refreshes from firing more than once per 30s
  const tokenMetaCacheRef = useRef(new Map());
  const sharedDataInFlightRef = useRef(new Map());
  const [sharedDataCache, setSharedDataCache] = useState(() => readPersistedSharedDataCache());
  const sharedDataCacheRef = useRef(sharedDataCache);
  useEffect(() => {
    sharedDataCacheRef.current = sharedDataCache;
    persistSharedDataCache(sharedDataCache);
  }, [sharedDataCache]);

  const [paymasterAddress, setPaymasterAddress] = useState(getChainContracts(getDefaultChainId()).paymaster || "");
  useEffect(() => {
    setPaymasterAddress(currentContracts.paymaster || "");
  }, [currentContracts.paymaster]);
  const [pmETHBalance, setPmEthBalance] = useState("0");
  const [pmUSDCBalance, setPmUsdcBalance] = useState("0"); // PM Token balance
  const [pmDeposit, setPmDeposit] = useState("0");
  const [pmStake, setPmStake] = useState("0");
  const [pmUnstakeDelay, setPmUnstakeDelay] = useState("0");
  const [pmTokenSymbol, setPmTokenSymbol] = useState("USDC");
  const [pmTokenDecimals, setPmTokenDecimals] = useState(6);

  const [isConnecting, setIsConnecting] = useState(false);
  
  const [isTxLoading, setIsTxLoading] = useState(false);
  const [txLoadingMessage, setTxLoadingMessage] = useState("");

  const setGlobalLoading = useCallback((isLoading, message = "") => {
    setIsTxLoading(isLoading);
    setTxLoadingMessage(message);
  }, []);

  const [pendingUserOps, setPendingUserOps] = useState(() => {
    try {
      return readStoredJson(StorageKey.PENDING_USER_OPS, [], Array.isArray);
    } catch {
      return [];
    }
  });

  const [recentOps, setRecentOps] = useState([]);
  const [loadingOps, setLoadingOps] = useState(false);

  const createReadProvider = async (browserProvider, targetChainId) => {
    const readRpcUrl = getReadRpcUrl(targetChainId);
    const chain = getChainConfig(targetChainId);
    if (!readRpcUrl || !chain) return browserProvider;

    const networkInfo = { chainId: chain.chainId, name: chain.name };
    const rpcProvider = readRpcUrl.startsWith('wss://')
      ? new ethers.WebSocketProvider(readRpcUrl, networkInfo)
      : new ethers.JsonRpcProvider(readRpcUrl, networkInfo, { staticNetwork: true, batchMaxCount: 1 });

    try {
      await Promise.race([
        rpcProvider.getBlockNumber(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Read RPC health check timed out")), 2500))
      ]);
      return rpcProvider;
    } catch (error) {
      console.warn("Configured read RPC unavailable; falling back to wallet provider:", error);
      rpcProvider.destroy?.();
      return browserProvider;
    }
  };

  const getTokenMetadata = async (tokenAddress, _provider, fallback = { symbol: "USDC", decimals: 6 }) => {
    if (!tokenAddress || !_provider) return fallback;
    const key = `${chainIdRef.current || chainId || "unknown"}:${tokenAddress.toLowerCase()}`;
    const cached = tokenMetaCacheRef.current.get(key);
    if (cached) return cached;

    try {
      const token = new ethers.Contract(tokenAddress, ERC20_ABI, _provider);
      const [symbol, decimals] = await Promise.all([
        token.symbol(),
        token.decimals(),
      ]);
      const meta = { symbol, decimals: Number(decimals) };
      tokenMetaCacheRef.current.set(key, meta);
      return meta;
    } catch (error) {
      console.warn("Failed to fetch token metadata, using fallback:", error);
      tokenMetaCacheRef.current.set(key, fallback);
      return fallback;
    }
  };

  const getAccountDataKey = useCallback((address = smartAccountAddress, targetChainId = chainId) => {
    if (!address || !targetChainId) return null;
    return `${targetChainId}:${address.toLowerCase()}`;
  }, [smartAccountAddress, chainId]);

  const getChainDataKey = useCallback((targetChainId = chainId) => {
    if (!targetChainId) return null;
    return String(targetChainId);
  }, [chainId]);

  const updateSharedDataEntry = useCallback((section, key, patch) => {
    if (!section || !key) return;
    setSharedDataCache((prev) => ({
      ...prev,
      [section]: {
        ...(prev[section] || {}),
        [key]: {
          ...(prev[section]?.[key] || {}),
          ...patch,
        },
      },
    }));
  }, []);

  const markSharedDataStale = useCallback((sections = ["portfolio", "prices", "aave", "paymasterAllowance"]) => {
    setSharedDataCache((prev) => {
      const next = { ...prev };
      sections.forEach((section) => {
        next[section] = Object.fromEntries(
          Object.entries(prev[section] || {}).map(([key, entry]) => [key, { ...entry, stale: true }])
        );
      });
      return next;
    });
  }, []);

  const readCachedData = useCallback(async (section, key, loader, { force = false } = {}) => {
    if (!section || !key) return null;
    const inflightKey = `${section}:${key}`;
    const currentEntry = sharedDataCacheRef.current[section]?.[key];
    if (!force && currentEntry && !currentEntry.stale && Object.prototype.hasOwnProperty.call(currentEntry, "data")) {
      return currentEntry.data;
    }
    if (sharedDataInFlightRef.current.has(inflightKey)) {
      return sharedDataInFlightRef.current.get(inflightKey);
    }

    updateSharedDataEntry(section, key, { loading: true, error: null });
    const request = (async () => {
      try {
        const data = await loader();
        updateSharedDataEntry(section, key, {
          data,
          error: null,
          loading: false,
          stale: false,
          updatedAt: Date.now(),
        });
        return data;
      } catch (error) {
        console.error(`Failed to refresh ${section}:`, error);
        updateSharedDataEntry(section, key, {
          error: getFriendlyErrorMessage(error, "We could not refresh this data."),
          loading: false,
          stale: true,
        });
        throw error;
      } finally {
        sharedDataInFlightRef.current.delete(inflightKey);
      }
    })();

    sharedDataInFlightRef.current.set(inflightKey, request);
    return request;
  }, [updateSharedDataEntry]);

  const refreshFinancialPortfolio = useCallback(async ({ force = false } = {}) => {
    const key = getAccountDataKey();
    if (!key || !smartAccountAddress) return null;
    return readCachedData("portfolio", key, async () => {
      const response = await authenticatedFetch(`${FINANCIAL_API}/api/financial/portfolio/${chainId}/${smartAccountAddress}`);
      if (!response.ok) throw new Error(`Portfolio request failed with ${response.status}`);
      return response.json();
    }, { force });
  }, [chainId, smartAccountAddress, getAccountDataKey, readCachedData]);

  const refreshMarketPrices = useCallback(async ({ force = false } = {}) => {
    const key = getChainDataKey();
    if (!key || !chainId) return null;
    return readCachedData("prices", key, async () => {
      const response = await authenticatedFetch(`${FINANCIAL_API}/api/financial/market/prices?chainId=${chainId}`);
      if (!response.ok) throw new Error(`Price request failed with ${response.status}`);
      const payload = await response.json();
      return payload.prices;
    }, { force });
  }, [chainId, getChainDataKey, readCachedData]);

  const refreshAaveData = useCallback(async ({ force = false } = {}) => {
    const key = getAccountDataKey();
    if (!key || !chainId) return null;
    return readCachedData("aave", key, async () => {
      const aaveUrl = smartAccountAddress 
        ? `${FINANCIAL_API}/api/financial/aave/${chainId}/usdc/${smartAccountAddress}`
        : `${FINANCIAL_API}/api/financial/aave/${chainId}/usdc`;
        
      const response = await authenticatedFetch(aaveUrl);
      if (!response.ok) throw new Error(`Aave request failed with ${response.status}`);
      const data = await response.json();
      if (data.error) throw new Error(data.error);
      
      const market = data.market || data;
      market.supplyCap = "12000000000";
      
      const position = data.position || { earnings: "0", principal: "0", totalBalance: "0" };

      return { market, position };
    }, { force });
  }, [chainId, smartAccountAddress, provider, getAccountDataKey, readCachedData]);

  const refreshPaymasterAllowance = useCallback(async ({ force = false } = {}) => {
    const key = getAccountDataKey();
    if (!key || !smartAccountAddress || !chainId) return null;

    // The backend keeps the allowance in its database (webhooks + scheduler) and pushes changes; no RPC here.
    return readCachedData("paymasterAllowance", key, async () => {
      const overview = await getAccountOverview({ smartAccountAddress, chainId });
      return ethers.formatUnits(BigInt(overview?.ledger?.paymasterAllowanceWei || "0"), 6);
    }, { force });
  }, [chainId, smartAccountAddress, getAccountDataKey, readCachedData]);

  // History comes from the backend database (the indexer and webhooks write it); there is no chain fallback.
  const fetchRecentOps = async (saAddress = smartAccountAddress) => {
    if (!saAddress) return;
    setLoadingOps(true);
    try {
      const opChainId = chainIdRef.current || chainId || currentChain?.chainId;
      const backendOps = await getAccountHistory({ smartAccountAddress: saAddress, chainId: opChainId, limit: 10 });
      if (Array.isArray(backendOps)) setRecentOps(backendOps);
    } catch (err) {
      console.warn("Backend history unavailable; keeping what is on screen:", err);
    } finally {
      setLoadingOps(false);
    }
  };

  useEffect(() => {
    writeStoredJson(StorageKey.PENDING_USER_OPS, pendingUserOps);
  }, [pendingUserOps]);

  // --- Global Background Transaction Tracker ---
  // Each entry: { opHash, label, submittedAt, status: 'pending' | 'confirmed' | 'dropped' }
  const [trackedOps, setTrackedOps] = useState(() => {
    try {
      return readStoredJson(StorageKey.TRACKED_OPS, [], Array.isArray);
    } catch {
      return [];
    }
  });
  const trackedOpsRef = useRef(trackedOps);
  useEffect(() => { 
    trackedOpsRef.current = trackedOps; 
    writeStoredJson(StorageKey.TRACKED_OPS, trackedOps);
  }, [trackedOps]);

  useEffect(() => subscribeToStorage(
    [StorageKey.TRACKED_OPS, StorageKey.PENDING_USER_OPS, StorageKey.SHARED_DATA],
    (event) => {
      if (event.key === StorageKey.TRACKED_OPS) setTrackedOps(readStoredJson(StorageKey.TRACKED_OPS, [], Array.isArray));
      if (event.key === StorageKey.PENDING_USER_OPS) setPendingUserOps(readStoredJson(StorageKey.PENDING_USER_OPS, [], Array.isArray));
      if (event.key === StorageKey.SHARED_DATA) setSharedDataCache(readPersistedSharedDataCache());
    }
  ), []);

  const eoaAddressRef = useRef(null);
  useEffect(() => { eoaAddressRef.current = eoaAddress; }, [eoaAddress]);
  const smartAccountAddressRef = useRef(null);
  useEffect(() => { smartAccountAddressRef.current = smartAccountAddress; }, [smartAccountAddress]);
  const chainIdRef = useRef(null);
  useEffect(() => { chainIdRef.current = chainId; }, [chainId]);

  // Call this right after sendUserOperation() — instantly unblocks the view
  const trackOp = useCallback((opHash, label = 'UserOperation', metadata = {}) => {
    const tags = normalizeActionTags(metadata.tags, label);
    if (import.meta.env.DEV && !metadata.tags) {
      console.warn(`[ActionTags] Deprecated label fallback used for "${label}" -> ${labelToActionTag(label)}`);
    }
    setTrackedOps(prev => [
      { opHash, label, tags, submittedAt: Date.now(), status: 'pending' },
      ...prev.filter(op => op.opHash !== opHash)
    ]);
    addPendingUserOp(opHash);
    void persistUserOperation(opHash, label, metadata);
  }, []);

  const persistUserOperation = async (opHash, label, metadata = {}) => {
    const accountAddress = metadata.smartAccountAddress || smartAccountAddressRef.current;
    const owner = metadata.ownerEoa || eoaAddressRef.current;
    const opChainId = metadata.chainId || chainIdRef.current;
    if (!opHash || !accountAddress || !owner || !opChainId) return;

    try {
      await saveUserOperation({
        hash: opHash,
        smartAccountAddress: accountAddress,
        ownerEoa: owner,
        chainId: opChainId,
        label,
        calldata: metadata.calldata || "0x",
        status: metadata.status || "pending",
        txHash: metadata.txHash,
        receipt: metadata.receipt,
      });
    } catch (error) {
      console.warn("Failed to persist UserOp:", error);
    }
  };

  const addPendingUserOp = (hash, txHash) => {
    setPendingUserOps(prev => {
      const existingIdx = prev.findIndex(op => (typeof op === 'string' ? op === hash : op.userOpHash === hash));
      if (existingIdx >= 0) {
        // update existing
        const newOps = [...prev];
        newOps[existingIdx] = { userOpHash: hash, txHash: txHash || newOps[existingIdx].txHash };
        return newOps;
      }
      return [{ userOpHash: hash, txHash }, ...prev].slice(0, 10); // Keep last 10 locally sent
    });
  };

  const loadEOABalances = async (address, _provider = provider, { includeOwnership = false } = {}) => {
    if (!address || !_provider) return;
    try {
      const activeChainId = chainIdRef.current || chainId || currentChain?.chainId;
      const contracts = getChainContracts(activeChainId);

      const ethBal = await _provider.getBalance(address);
      setEoaETHBalance(ethBal.toString());

      const usdcAddress = contracts.usdcToken;
      if (usdcAddress) {
        try {
          const usdc = new ethers.Contract(usdcAddress, ERC20_ABI, _provider);
          const usdcBal = await usdc.balanceOf(address);
          setEoaUSDCBalance(usdcBal.toString());
        } catch (e) {
          console.warn("Failed to fetch EOA USDC balance:", e);
          setEoaUSDCBalance("0");
        }
      }



      // Check Multisig Ownership
      const multisigProxy = contracts.multisigProxy;
      if (includeOwnership && multisigProxy) {
        try {
          const multisig = new ethers.Contract(multisigProxy, MultisigABI, _provider);
          const owners = await multisig.getOwners();
          const isOwner = owners.some(o => o.toLowerCase() === address.toLowerCase());
          setIsMultisigOwner(isOwner);
        } catch {
          setIsMultisigOwner(false);
        }
      } else if (includeOwnership) {
        setIsMultisigOwner(false);
      }
    } catch (err) {
      console.error("Error loading EOA balances:", err);
    }
  };

  // Smart Account details, read from the backend database only. The backend keeps these rows fresh (Alchemy
  // webhooks, the interval scheduler) and pushes `balance.changed` over the event stream, so this never triggers a
  // chain read or a sync: opening a page or returning to a tab costs one database read.
  const loadSmartAccountDetails = async (saAddress, { includeContractDetails = true } = {}) => {
    if (!saAddress) return;
    try {
      const activeChainId = chainIdRef.current || chainId || currentChain?.chainId;
      const overview = await getAccountOverview({ smartAccountAddress: saAddress, chainId: activeChainId });
      const ledger = overview?.ledger;
      if (!ledger) return;
      setSaETHBalance(ledger.ethBalanceWei ?? "0");
      setSaUSDCBalance(ledger.usdcBalanceWei ?? "0");

      if (!includeContractDetails) return;

      if (!ledger.isDeployed) {
        setIsSmartAccountDeployed(false);
        setSmartAccountStatus("predicted");
        setSaEntryPointDeposit("0");
        setSaOwner("");
        return;
      }
      setIsSmartAccountDeployed(true);
      setSmartAccountStatus((prev) => (prev === "agent_ready" ? prev : "deployed"));
      // The account's owner is the connected EOA that created it (the backend only serves it to that owner).
      setSaOwner(eoaAddressRef.current || "");
    } catch (err) {
      console.warn("Could not read smart account state from the backend; keeping what is on screen:", err);
    }
  };

  /**
   * Fetches installed modules via getValidatorsPaginated and updates installedModules state.
   * Call this once on smart account connect and after any installModule / uninstallModule op.
   */
  const refreshInstalledModules = useCallback(async (saAddress = smartAccountAddress, _provider = provider, _env = null, options = {}) => {
    if (!saAddress || !_provider) return;
    const now = Date.now();
    const cooldownMs = options.force ? 0 : 15000;
    if (moduleRefreshInFlightRef.current) {
      return moduleRefreshInFlightRef.current;
    }
    if (cooldownMs > 0 && now - lastModuleRefreshAtRef.current < cooldownMs) {
      return installedModulesRef.current;
    }
    setLoadingModules(true);

    moduleRefreshInFlightRef.current = (async () => {
      const envConfig = _env || {
        SOCIAL_RECOVERY_VALIDATOR: SHARED_CONTRACTS.SOCIAL_RECOVERY_VALIDATOR,
        WEBAUTHN_VALIDATOR:        SHARED_CONTRACTS.WEBAUTHN_VALIDATOR,
      };
      const modules = await getInstalledModules(saAddress, _provider, envConfig);
      setInstalledModules(modules);
      const activeChainId = chainIdRef.current || chainId || currentChain?.chainId;
      persistAgentReady(activeChainId, saAddress, modules.hasSessionKey);
      
      // Update smartAccountStatus based on session key validator
      setSmartAccountStatus(prev => {
        if (modules.hasSessionKey) return "agent_ready";
        if (prev === "predicted" || !isSmartAccountDeployed) return "predicted";
        return "deployed";
      });
      
      lastModuleRefreshAtRef.current = Date.now();
      return modules;
    })();

    try {
      return await moduleRefreshInFlightRef.current;
    } catch (e) {
      console.warn("refreshInstalledModules failed; keeping previous module state:", e);
      lastModuleRefreshAtRef.current = Date.now();
      return installedModulesRef.current;
    } finally {
      moduleRefreshInFlightRef.current = null;
      setLoadingModules(false);
    }
  }, [smartAccountAddress, provider, chainId, currentChain?.chainId, isSmartAccountDeployed]);

  useEffect(() => {
    if (!smartAccountAddress || !provider || !chainId) return;

    if (isCachedAgentReady(chainId, smartAccountAddress)) {
      setInstalledModules((prev) => ({ ...prev, hasSessionKey: true }));
      setSmartAccountStatus("agent_ready");
    } else {
      setSmartAccountStatus((prev) => (prev === "agent_ready" ? prev : "checking"));
    }

    void refreshInstalledModules(smartAccountAddress, provider, null, { force: true });
  }, [smartAccountAddress, provider, chainId, refreshInstalledModules]);

  useEffect(() => {
    const refreshForModuleEvent = (event) => {
      const detail = event.detail || {};
      if (detail.smartAccountAddress && smartAccountAddress && detail.smartAccountAddress.toLowerCase() !== smartAccountAddress.toLowerCase()) {
        return;
      }
      if (detail.chainId && chainId && String(detail.chainId) !== String(chainId)) {
        return;
      }
      void refreshInstalledModules(smartAccountAddress, provider, null, { force: true });
    };

    window.addEventListener("aa-session-key-module-installed", refreshForModuleEvent);
    window.addEventListener("aa-session-key-module-revoked", refreshForModuleEvent);
    return () => {
      window.removeEventListener("aa-session-key-module-installed", refreshForModuleEvent);
      window.removeEventListener("aa-session-key-module-revoked", refreshForModuleEvent);
    };
  }, [smartAccountAddress, chainId, provider, refreshInstalledModules]);

  // Re-fetch Paymaster details
  const loadPaymasterDetails = async (pmAddress, _provider = provider, { includeEntryPointInfo = true } = {}) => {
    if (!pmAddress || !_provider) return;
    try {
      const entryPoint = new ethers.Contract(SHARED_CONTRACTS.ENTRY_POINT, IEntryPointABI, _provider);
      const usdcAddress = getUsdcAddress();
      const tokenContract = new ethers.Contract(usdcAddress, ERC20_ABI, _provider);

      if (includeEntryPointInfo) {
        try {
          const info = await entryPoint.getDepositInfo(pmAddress);
          setPmDeposit(info.deposit.toString());
          setPmStake(info.stake.toString());
          setPmUnstakeDelay(info.unstakeDelaySec.toString());
        } catch {
          const deposit = await entryPoint.balanceOf(pmAddress);
          setPmDeposit(deposit.toString());
          setPmStake("0");
          setPmUnstakeDelay("0");
        }
      }

      const ethBal = await _provider.getBalance(pmAddress);
      setPmEthBalance(ethBal.toString());

      try {
        const meta = await getTokenMetadata(usdcAddress, _provider);
        setPmTokenSymbol(meta.symbol);
        setPmTokenDecimals(meta.decimals);
        const tokenBal = await tokenContract.balanceOf(pmAddress);
        setPmUsdcBalance(ethers.formatUnits(tokenBal, meta.decimals));
      } catch {
        setPmTokenSymbol("USDC");
        setPmTokenDecimals(6);
        const tokenBal = await tokenContract.balanceOf(pmAddress);
        setPmUsdcBalance(ethers.formatUnits(tokenBal, 6));
      }
    } catch (err) {
      console.error("Error loading PM details:", err);
    }
  };

  // Shared refresh for all views — lightweight, used by event triggers
  // force=true is reserved for manual refresh buttons; event-driven calls must use force=false
  // Database-only: used for pushed changes. It never reads the chain (the EOA's own balance is refreshed only
  // by the full refresh below, on load and after the user's own transactions).
  const refreshLightData = async ({ force = false } = {}) => {
    const now = Date.now();
    // Deduplicate in-flight calls
    if (refreshLightInFlightRef.current) return refreshLightInFlightRef.current;
    // Throttle: skip if last light refresh was < 30s ago (unless manual force)
    if (!force && now - lastRefreshAllAtRef.current < 30000) return;

    refreshLightInFlightRef.current = (async () => {
      const refreshes = [];
      if (smartAccountAddress) {
        refreshes.push(loadSmartAccountDetails(smartAccountAddress, { includeContractDetails: false }));
        // Use force=false so shared cache throttle applies
        refreshes.push(refreshFinancialPortfolio({ force: false }));
        refreshes.push(refreshAaveData({ force: false }));
        refreshes.push(refreshPaymasterAllowance({ force: false }));
      }
      // Paymaster details are NOT fetched on light refresh —
      // it's a global shared contract, poll it only on full refresh

      await Promise.allSettled(refreshes);
      lastRefreshAllAtRef.current = Date.now();
      markSharedDataStale(["prices"]);
      setRefreshTrigger(prev => prev + 1);
    })();

    try {
      await refreshLightInFlightRef.current;
    } finally {
      refreshLightInFlightRef.current = null;
    }
  };
  refreshLightDataRef.current = refreshLightData;

  // Returning to a tab, regaining focus or coming back online deliberately does nothing: the page already holds
  // the database state, and anything that changed while it was away arrives over the push stream below (which
  // re-reads the database once when it reconnects).

  const refreshAllData = async ({ force = false } = {}) => {
    if (!provider) return;
    const now = Date.now();
    if (refreshAllInFlightRef.current) return refreshAllInFlightRef.current;
    // Throttle: skip if last full refresh was < 45s ago (unless manual force from a button)
    if (!force && now - lastRefreshAllAtRef.current < 45000) return;

    refreshAllInFlightRef.current = (async () => {
      const refreshes = [];
      if (eoaAddress) refreshes.push(loadEOABalances(eoaAddress, provider, { includeOwnership: true }));
      if (smartAccountAddress) {
        refreshes.push(loadSmartAccountDetails(smartAccountAddress, { includeContractDetails: true }));
        refreshes.push(fetchRecentOps(smartAccountAddress));
        refreshes.push(refreshInstalledModules(smartAccountAddress, provider, null, { force }));
        refreshes.push(refreshFinancialPortfolio({ force }));
        refreshes.push(refreshAaveData({ force }));
        refreshes.push(refreshPaymasterAllowance({ force }));
      }
      if (paymasterAddress) refreshes.push(loadPaymasterDetails(paymasterAddress, provider, { includeEntryPointInfo: true }));
      refreshes.push(refreshMarketPrices({ force }));

      await Promise.allSettled(refreshes);
      lastRefreshAllAtRef.current = Date.now();
      setRefreshTrigger(prev => prev + 1);
    })();

    try {
      await refreshAllInFlightRef.current;
    } finally {
      refreshAllInFlightRef.current = null;
    }
  };

  // Fetch details immediately whenever provider or addresses change
  useEffect(() => {
    if (provider) {
      refreshAllData({ force: true });
    }
  }, [provider, eoaAddress, smartAccountAddress, paymasterAddress]);

  // Live updates: the backend pushes a small event whenever it changed something, and each event kind maps to the
  // database read that refreshes it. Events arriving close together are merged into one pass. No chain reads, no
  // polling; the tracked-address events come from webhooks and the backend scheduler.
  //   balance.changed   -> account overview (ETH/USDC, allowance, Aave position, deployed), portfolio
  //   market.changed    -> prices and Aave pool/market data
  //   account.updated   -> agents / decisions (assistant list, usage, pause state)
  //   userop.*          -> history and balances
  //   stream.open       -> everything once (covers anything missed while disconnected)
  const pushRefreshTimerRef = useRef(null);
  const pushPendingRef = useRef(new Set());
  const pushActionsRef = useRef({});
  pushActionsRef.current = { refreshAaveData, refreshMarketPrices, refreshInstalledModules, loadSmartAccountDetails, fetchRecentOps, markSharedDataStale };
  const [agentsVersion, setAgentsVersion] = useState(0);
  useEffect(() => {
    if (!smartAccountAddress || !chainId) return undefined;
    const url = getEventStreamUrl();
    if (!url) return undefined;
    const pending = pushPendingRef.current;
    const flush = async () => {
      pushRefreshTimerRef.current = null;
      const needs = new Set(pending);
      pending.clear();
      const actions = pushActionsRef.current;
      const jobs = [];
      if (needs.has('account') || needs.has('all')) {
        actions.markSharedDataStale(['portfolio', 'aave', 'paymasterAllowance']);
        jobs.push(refreshLightDataRef.current?.({ force: true }));
      }
      if (needs.has('modules') || needs.has('all')) {
        jobs.push(actions.loadSmartAccountDetails(smartAccountAddress, { includeContractDetails: true }));
      }
      if (needs.has('market') || needs.has('all')) {
        actions.markSharedDataStale(['prices', 'aave']);
        jobs.push(actions.refreshMarketPrices({ force: true }), actions.refreshAaveData({ force: true }));
      }
      if (needs.has('history') || needs.has('all')) jobs.push(actions.fetchRecentOps(smartAccountAddress));
      if (needs.has('agents') || needs.has('all')) {
        setAgentsVersion((value) => value + 1);
        // The assistant list lives in the account's session module; re-read it only when assistants changed.
        jobs.push(actions.refreshInstalledModules(smartAccountAddress, providerRef.current, null, { force: true }));
      }
      await Promise.allSettled(jobs);
      setRefreshTrigger((value) => value + 1);
    };
    const onEvent = (event) => {
      const data = event?.data || {};
      if (data.account && data.account !== 'market' && String(data.account).toLowerCase() !== smartAccountAddress.toLowerCase()) return;
      const type = event?.type || '';
      if (type === 'stream.open') pending.add('all');
      else if (type === 'balance.changed') {
        pending.add('account');
        if ((data.changed || []).some((field) => field === 'hasSessionKeyModule' || field === 'isDeployed')) pending.add('modules');
      } else if (type === 'market.changed') pending.add('market');
      else if (type === 'account.updated') {
        for (const scope of data.scopes || ['agents']) pending.add(scope === 'decisions' ? 'agents' : scope);
      } else if (type.startsWith('userop.')) { pending.add('history'); pending.add('account'); }
      else return;
      if (!pushRefreshTimerRef.current) pushRefreshTimerRef.current = window.setTimeout(() => void flush(), 800);
    };
    const close = connectEventStream({
      url,
      fetchImpl: (target, init) => authenticatedFetch(target, init),
      onEvent,
    });
    return () => {
      close();
      if (pushRefreshTimerRef.current) window.clearTimeout(pushRefreshTimerRef.current);
      pushRefreshTimerRef.current = null;
      pending.clear();
    };
  }, [chainId, smartAccountAddress]);

  // Global background poller — polls every 3s for all pending tracked ops
  const setCurrentViewRef = useRef(null);
  useEffect(() => { setCurrentViewRef.current = setCurrentView; }, [setCurrentView]);

  // Store refs for provider and entryPoint so the interval (created once) can access latest values
  const providerRef = useRef(null);
  useEffect(() => { providerRef.current = provider; }, [provider]);

  const refreshAllDataRef = useRef(refreshAllData);
  useEffect(() => { refreshAllDataRef.current = refreshAllData; }, [refreshAllData]);

  const refreshTaggedResourcesRef = useRef(() => {});
  refreshTaggedResourcesRef.current = (tags, label) => {
    const resources = expandActionTags(tags, label);
    const refreshes = [];
    const needsPortfolio = resources.includes(ActionTag.ETH_BALANCE) || resources.includes(ActionTag.USDC_BALANCE);
    if (needsPortfolio) {
      markSharedDataStale(['portfolio']);
      refreshes.push(refreshFinancialPortfolio({ force: true }));
    }
    if (resources.includes(ActionTag.AAVE_POSITION)) {
      markSharedDataStale(['aave']);
      refreshes.push(refreshAaveData({ force: true }));
    }
    if (resources.includes(ActionTag.APPROVAL)) {
      markSharedDataStale(['paymasterAllowance']);
      refreshes.push(refreshPaymasterAllowance({ force: true }));
    }
    if (resources.includes(ActionTag.SESSION_KEY)) {
      refreshes.push(refreshInstalledModules(smartAccountAddressRef.current, providerRef.current, null, { force: true }));
    }
    if (resources.includes(ActionTag.DEPLOYMENT)) {
      refreshes.push(loadSmartAccountDetails(smartAccountAddressRef.current, { includeContractDetails: true }));
    }
    if (resources.includes(ActionTag.MARKET_PRICES)) {
      markSharedDataStale(['prices']);
      refreshes.push(refreshMarketPrices({ force: true }));
    }
    void Promise.allSettled(refreshes).then(() => setRefreshTrigger((value) => value + 1));
  };

  useEffect(() => {
    // Increase poll interval to 12s to prevent 429 Too Many Requests on Infura free tier
    const POLL_INTERVAL_MS = 12000;
    const TIMEOUT_MS = 20 * 60 * 1000; // Backend worker owns final stale marking.

    const markConfirmed = (opHash, txHash, label, tags) => {
      const normalizedTags = normalizeActionTags(tags, label);
      setTrackedOps(prev => prev.map(o =>
        o.opHash === opHash ? { ...o, tags: normalizedTags, status: 'confirmed' } : o
      ));
      addPendingUserOp(opHash, txHash);
      toast.withAction(
        `"${label}" confirmed on-chain!`,
        'View in History →',
        () => setCurrentViewRef.current && setCurrentViewRef.current('history')
      );
      // New backend versions verify the receipt and derive effects. Refresh from
      // verified resources only; retry briefly when an RPC node has not indexed
      // the receipt yet. Older versions retain the legacy sync fallback.
      const verifyAndRefresh = (attempt = 0) => {
        void submitActionEvent({
          smartAccountAddress: smartAccountAddressRef.current,
          chainId: chainIdRef.current,
          tags: normalizedTags,
          userOpHash: opHash,
          txHash,
          metadata: { label },
        }).then((event) => {
          if (!event) {
            refreshTaggedResourcesRef.current(normalizedTags, label);
            return;
          }
          if (event.status === 'failed') {
            markReverted(opHash, txHash, label);
            return;
          }
          if (event.status === 'pending') {
            if (attempt < 2) {
              window.setTimeout(() => verifyAndRefresh(attempt + 1), 1500 * (2 ** attempt));
            } else {
              refreshTaggedResourcesRef.current([ActionTag.FULL_SYNC], label);
            }
            return;
          }
          refreshTaggedResourcesRef.current(
            Array.isArray(event.verifiedTags) && event.verifiedTags.length
              ? event.verifiedTags
              : [ActionTag.FULL_SYNC],
            label
          );
        }).catch((err) => {
          if (attempt < 2) {
            window.setTimeout(() => verifyAndRefresh(attempt + 1), 1500 * (2 ** attempt));
            return;
          }
          console.warn('[ActionEvent] verified sync unavailable, using legacy sync:', err);
          void syncAccountLedger({
            smartAccountAddress: smartAccountAddressRef.current,
            chainId: chainIdRef.current,
            actionTag: normalizedTags[0] || ActionTag.FULL_SYNC,
            actionTags: normalizedTags,
            txHash,
          }).then(() => {
            refreshTaggedResourcesRef.current(normalizedTags, label);
          }).catch(syncError => console.warn('[LedgerSync] trigger failed (non-fatal):', syncError));
        });
      };
      verifyAndRefresh();
    };

    const markReverted = (opHash, txHash, label) => {
      setTrackedOps(prev => prev.map(o =>
        o.opHash === opHash ? { ...o, status: 'reverted' } : o
      ));
      addPendingUserOp(opHash, txHash);
      toast.error(`"${label}" reverted on-chain.`);
      // No force=true — let the in-flight guard and throttle deduplicate this
      refreshAllDataRef.current();
    };

    const markDropped = (opHash, label) => {
      setTrackedOps(prev => prev.map(o =>
        o.opHash === opHash ? { ...o, status: 'dropped' } : o
      ));
      toast.error(`"${label}" may have been dropped by the bundler. Open History to check it on Arbiscan.`);
    };

    const interval = setInterval(async () => {
      const pendingOps = trackedOpsRef.current.filter(op => op.status === 'pending');
      if (pendingOps.length === 0) return;

      for (const op of pendingOps) {
        const age = Date.now() - op.submittedAt;

        try {
          const backendOp = await getUserOperation(op.opHash);
          if (backendOp?.status === "confirmed") {
            markConfirmed(op.opHash, backendOp.txHash, op.label, op.tags);
            continue;
          }
          if (backendOp?.status === "reverted") {
            markReverted(op.opHash, backendOp.txHash, op.label);
            continue;
          }
          if (backendOp?.status === "dropped") {
            markDropped(op.opHash, op.label);
            continue;
          }
        } catch (backendErr) {
          console.warn(`[Tracker] Backend status unavailable for ${op.opHash}:`, backendErr);
        }

        // Timeout: drop after 5 minutes
        if (age > TIMEOUT_MS) {
          markDropped(op.opHash, op.label);
          continue;
        }

        // No browser-side bundler/EntryPoint RPC fallback: the backend receipt worker confirms ops from the chain and
        // the status above comes from the DB. An op the backend never settles is shown as dropped after the timeout.
      }
    }, POLL_INTERVAL_MS);

    return () => clearInterval(interval);
  }, []); // runs once, uses refs to avoid stale closures

  const connectWallet = async () => {
    if (!window.ethereum) {
      toast.error("MetaMask (window.ethereum) is required!");
      return;
    }
    setGlobalLoading(true, "Connecting Wallet...");
    setIsConnecting(true);
    try {
      removeStoredValue(StorageKey.USER_DISCONNECTED);
      await window.ethereum.request({ method: "eth_requestAccounts" });
      const browserProvider = new ethers.BrowserProvider(window.ethereum);
      const network = await browserProvider.getNetwork();
      const currentChainId = Number(network.chainId);

      const readProvider = await createReadProvider(browserProvider, currentChainId);

      setProvider(readProvider);
      setChainId(currentChainId);

      const _signer = await browserProvider.getSigner();
      setSigner(_signer);

      const address = await _signer.getAddress();
      configureWalletAuth({ signer: _signer, address, chainId: currentChainId });
      setEoaAddress(address);

      await loadEOABalances(address, browserProvider, { includeOwnership: true });

      // Stay on home to show the dashboard

    } catch (error) {
      if (error.code === 4001) {
        toast.error("Transaction rejected by user.");
      } else {
        console.error(error);
        toast.error(getFriendlyErrorMessage(error, "We could not connect your wallet. Please try again."));
      }
    } finally {
      setIsConnecting(false);
      setGlobalLoading(false);
    }
  };

  const disconnect = () => {
    clearWalletAuth();
    writeStoredString(StorageKey.USER_DISCONNECTED, 'true');
    setProvider(null);
    setSigner(null);
    setEoaAddress(null);
    setSmartAccountAddress(null);
    setSmartAccountStatus("checking");
    setChainId(null);
    setIsSmartAccountDeployed(false);
    setInstalledModules({
      hasSessionKey: false,
      hasSocialRecovery: false,
      hasWebAuthn: false,
      rawValidators: [],
    });
    setCurrentView("home");
  };

  const switchNetwork = async (targetChainId = expectedChainId) => {
    if (!window.ethereum) {
      toast.error("MetaMask is required to switch networks!");
      return;
    }
    const targetChain = getChainConfig(targetChainId);
    const hexChainId = "0x" + targetChainId.toString(16);
    try {
      await window.ethereum.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: hexChainId }],
      });
    } catch (switchError) {
      if (switchError.code === 4902) {
        try {
          if (targetChain?.switchNetwork) {
            await window.ethereum.request({
              method: "wallet_addEthereumChain",
              params: [{
                chainId: hexChainId,
                chainName: targetChain.switchNetwork.chainName,
                nativeCurrency: targetChain.nativeCurrency,
                rpcUrls: targetChain.switchNetwork.rpcUrls,
                blockExplorerUrls: targetChain.switchNetwork.blockExplorerUrls,
              }],
            });
          }
        } catch (addError) {
          console.error("Failed to add network:", addError);
          toast.error(getFriendlyErrorMessage(addError, "We could not add this network to your wallet."));
        }
      } else {
        console.error("Failed to switch network:", switchError);
        toast.error(getFriendlyErrorMessage(switchError, "We could not switch networks. Please try again in your wallet."));
      }
    }
  };


  useEffect(() => {
    if (window.ethereum) {
      const handleAccountsChanged = (accounts) => {
        if (accounts.length === 0) {
          disconnect();
        } else {
          disconnect();
          connectWallet();
        }
      };
      const handleChainChanged = () => {
        clearWalletAuth();
        window.location.reload();
      };

      window.ethereum.on('accountsChanged', handleAccountsChanged);
      window.ethereum.on('chainChanged', handleChainChanged);

      return () => {
        if (window.ethereum.removeListener) {
          window.ethereum.removeListener('accountsChanged', handleAccountsChanged);
          window.ethereum.removeListener('chainChanged', handleChainChanged);
        }
      }
    }
  }, []);

  // On mount, auto-connect if already authorized in MetaMask
  useEffect(() => {
    const autoConnect = async () => {
      if (readStoredString(StorageKey.USER_DISCONNECTED) === 'true') return;
      if (window.ethereum) {
        try {
          const accounts = await window.ethereum.request({ method: 'eth_accounts' });
          if (accounts.length > 0) {
            const browserProvider = new ethers.BrowserProvider(window.ethereum);
            const network = await browserProvider.getNetwork();
            const currentChainId = Number(network.chainId);

            const readProvider = await createReadProvider(browserProvider, currentChainId);

            setProvider(readProvider);
            setChainId(currentChainId);

            const _signer = await browserProvider.getSigner();
            setSigner(_signer);

            const address = await _signer.getAddress();
            configureWalletAuth({ signer: _signer, address, chainId: currentChainId });
            setEoaAddress(address);

            await loadEOABalances(address, browserProvider, { includeOwnership: true });
          }
        } catch (e) {
          console.error("Auto-connect failed", e);
        }
      }
    };
    autoConnect();
  }, []);

  // Sync smart account dynamically whenever it changes.
  // Also fires a FULL_SYNC to bootstrap the ledger for new or returning wallets.
  useEffect(() => {
    if (smartAccountAddress) {
      if (eoaAddress && Number(chainId) === expectedChainId) {
        void upsertSmartAccount({
          address: smartAccountAddress,
          ownerEoa: eoaAddress,
          chainId,
        }).then(() => {
          // Bootstrap: re-verify all on-chain state for this account.
          // Runs on every connect so existing wallets always have fresh DB state.
          void syncAccountLedger({
            smartAccountAddress,
            chainId,
            actionTag: 'FULL_SYNC',
          }).catch(err => console.warn('[Bootstrap] ledger FULL_SYNC failed (non-fatal):', err));
        }).catch((error) => {
          console.warn("Failed to persist smart account:", error);
        });
      }
    }
  }, [smartAccountAddress, eoaAddress, chainId, expectedChainId]);

  const value = {
    isTxLoading, txLoadingMessage, setGlobalLoading,
    currentView, setCurrentView,
    setupStep, setSetupStep,
    provider, signer, eoaAddress, chainId, expectedChainId, nativeToken, isAmoy,
    eoaETHBalance, eoaUSDCBalance,
    smartAccountAddress, setSmartAccountAddress, smartAccountStatus, isSmartAccountDeployed,
    financeAgentMessages, setFinanceAgentMessages, financeAgentHistory, setFinanceAgentHistory,
    saETHBalance, saUSDCBalance, saEntryPointDeposit, saOwner,
    paymasterAddress, setPaymasterAddress,
    pmETHBalance, pmUSDCBalance, pmDeposit, pmStake, pmUnstakeDelay, pmTokenSymbol, pmTokenDecimals,
    connectWallet, disconnect, isConnecting, switchNetwork,
    loadEOABalances, loadSmartAccountDetails, loadPaymasterDetails, refreshLightData, refreshAllData, refreshTrigger, agentsVersion,
    sharedDataCache, refreshFinancialPortfolio, refreshMarketPrices, refreshAaveData, refreshPaymasterAllowance, markSharedDataStale,
    // Module installation status (blockchain-sourced, device-agnostic)
    installedModules, loadingModules, refreshInstalledModules,
    isMultisigOwner,
    pendingUserOps, addPendingUserOp,
    trackedOps, trackOp,
    recentOps, loadingOps, fetchRecentOps,
    env: {
      ...SHARED_CONTRACTS,
      ENTRY_POINT: SHARED_CONTRACTS.ENTRY_POINT,
      FACTORY: SHARED_CONTRACTS.FACTORY,
      PAYMASTER: currentContracts.paymaster,
      MULTISIG_PROXY: currentContracts.multisigProxy,
      USDC_TOKEN: getUsdcAddress(),
      WETH_TOKEN: currentContracts.wethToken,
      AAVE_POOL: currentContracts.aavePool,
      UNISWAP_ROUTER: currentContracts.uniswapRouter,
      UNISWAP_QUOTER: currentContracts.uniswapQuoter,

      PRICE_FEED: currentContracts.priceFeed,
      BUNDLER_URL: currentChain?.bundlerUrl,
      VERIFYING_SIGNER: import.meta.env.VITE_VERIFYING_SIGNER,
      CHAIN_CONFIG: currentChain,
    }
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};

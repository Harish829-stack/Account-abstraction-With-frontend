import React, { useState, useRef, useEffect, useCallback } from 'react';
import axios from '../utils/auth';
import SafeMarkdown from '../components/SafeMarkdown';
import { useChatbotContext } from '../context/ChatbotContext';
import { assistantLabel, isAssistantMember, agentUsageRows } from "../utils/assistants";
import { useAppContext } from '../context/AppContext';
import { ethers } from 'ethers';
import { SmartAccountABI } from '../utils/abis';
import { buildAndSendAccountOp, encodeERC7579Single, encodeERC7579Batch, getAccountFactoryArgs } from '../utils/helpers';
import { SMART_SESSIONS } from '../utils/nexus';
import { getUserOpReceipt } from '../utils/bundler';
import { getDefaultChainId } from '../config/chains';
import { getFriendlyErrorMessage } from '../utils/errors';
import { ActionTag } from '../constants/actionTags';
import { useToast } from '../context/ToastContext';
import { useConfirmDialog } from '../components/ConfirmDialog';
import { getAccountChainState, getAaveUsdc, getAgentPause, getFinancialPortfolio, getMarketPrices, setAgentPause } from '../utils/backendApi';
import { Bot, CheckCircle2, ShieldCheck, ExternalLink as ExternalLinkIcon, SendHorizontal, Send, User, LoaderCircle, ArrowLeftRight, Coins, Check, ChevronDown } from 'lucide-react';
import IconTile from '../components/glass/IconTile';

/* ---------- icons (lucide-react) ---------- */
const BotIcon = ({ size = 16 }) => <Bot size={size} strokeWidth={1.9} aria-hidden="true" />;

const CheckCircle = ({ size = 16 }) => <CheckCircle2 size={size} strokeWidth={1.9} aria-hidden="true" />;

const ShieldIcon = () => <ShieldCheck size={18} strokeWidth={1.9} aria-hidden="true" />;

const ExternalLink = () => <ExternalLinkIcon size={12} aria-hidden="true" />;

const SendIcon = () => <SendHorizontal size={17} aria-hidden="true" />;

const UserIcon = () => <User size={15} aria-hidden="true" />;

const SpinnerIcon = ({ size = 16 }) => <LoaderCircle size={size} className="animate-spin" aria-hidden="true" />;

// Capability icons (replace the emoji in SCOPES for display only).
const SCOPE_ICONS = { native: Send, uniswap: ArrowLeftRight, erc20: Coins };

/* ---------- shared bits ---------- */
const Progress = ({ active = 1, total = 3 }) => (
  <div className="wc-steps" aria-hidden="true">
    {Array.from({ length: total }).map((_, i) => (
      <span key={i} className={`wc-steps__bar ${i < active ? "is-on" : ""}`} />
    ))}
  </div>
);

const CardHeader = ({ title, subtitle }) => (
  <div className="wc-card-head">
    <div className="wc-card-head__title">
      <IconTile icon={Bot} />
      <div>
        <h2>{title}</h2>
        <small>{subtitle}</small>
      </div>
    </div>
  </div>
);

const SCOPES = [
  { id: "native",  emoji: "⚡", name: "Native Transfer", desc: "ETH transfers", suggestions: ['Send 0.001 ETH to 0x1234...', 'Send 0.01 ETH to my friend 3 times'] },
  { id: "uniswap", emoji: "🦄", name: "Uniswap V3", desc: "Swaps on the active network", suggestions: ['Swap 0.001 ETH for USDC', 'Swap 0.001 ETH for USDC 3 times'] },
  { id: "erc20",   emoji: "💸", name: "ERC-20",     desc: "USDC transfers + Aave deposits", suggestions: ['Send 0.5 USDC to 0x1234...', 'Deposit 100 USDC into Aave', 'Send 1 USDC to my friend 3 times'] }
];

const TABS = [
  { id: "setup",     label: "Configure Assistants", step: 1 },
  { id: "workspace", label: "Workspace", step: 2 },
];

const DEFAULT_AGENT_VALIDITY_DAYS = "30";
// Canonical ERC-7579 SmartSessions module (same address on every supported chain).
const SMART_SESSIONS_ADDRESS = SMART_SESSIONS;
const isSmartSessionAgent = (agent) => agent?.validatorType === "smart-sessions";
const parseRecipients = (text) => String(text || "").split(/[\s,]+/).map((r) => r.trim()).filter(Boolean);
const SECONDS_PER_DAY = 86400;
const FINANCIAL_CONTEXT_TTL_MS = 15000;

const getRemainingValidityDays = (validUntil) => {
  const timestamp = Number(validUntil || 0);
  if (!timestamp) return DEFAULT_AGENT_VALIDITY_DAYS;
  const remainingSeconds = timestamp - Math.floor(Date.now() / 1000);
  return String(Math.max(1, Math.ceil(remainingSeconds / SECONDS_PER_DAY)));
};

const formatExpiry = (validUntil) => {
  const timestamp = Number(validUntil || 0);
  if (!timestamp) return "No expiry saved";
  return new Date(timestamp * 1000).toLocaleString();
};

function CreateAssistantStep({ onCreate, isCreating }) {
  const [scopesConfig, setScopesConfig] = useState({
    native: { enabled: false, limit: "0.01", budget: "", maxUses: "", recipients: "" },
    uniswap: { enabled: true, limit: "0.01", budget: "", maxUses: "" },
    erc20: { enabled: false, limit: "10", budget: "", maxUses: "", recipients: "" }
  });
  const [validityDays, setValidityDays] = useState(DEFAULT_AGENT_VALIDITY_DAYS);
  const [assistantName, setAssistantName] = useState("");

  const handleToggle = (id) => {
    setScopesConfig(prev => ({
      ...prev,
      [id]: { ...prev[id], enabled: !prev[id].enabled }
    }));
  };

  const handleLimitChange = (id, val) => {
    setScopesConfig(prev => ({
      ...prev,
      [id]: { ...prev[id], limit: val }
    }));
  };

  const handleFieldChange = (id, field, val) => {
    setScopesConfig(prev => ({ ...prev, [id]: { ...prev[id], [field]: val } }));
  };

  const handleRecipientsChange = (id, val) => {
    setScopesConfig(prev => ({ ...prev, [id]: { ...prev[id], recipients: val } }));
  };

  const hasAnySelected = Object.values(scopesConfig).some(c => c.enabled);

  return (
    <div className="wc-grid">
    <section className="wc-panel wc-col-8 p-6">
      <Progress active={1} total={2} />
      <CardHeader
        title="Configure AI Assistants"
        subtitle="Select the capabilities you want to enable and set their on-chain spending limits."
      />

      <p className="wc-label mb-3">1. Select capabilities & set limits</p>
      <div className="wc-cap-grid">
        {SCOPES.map((s) => {
          const config = scopesConfig[s.id];
          const ScopeIcon = SCOPE_ICONS[s.id] || Bot;
          return (
            <div 
              key={s.id} 
              className={`wc-cap ${config.enabled ? "is-on" : ""}`}
            >
              <div 
                className="wc-cap__toggle"
                onClick={() => handleToggle(s.id)}
              >
                <span className={`wc-icon-tile wc-icon-tile--sm ${config.enabled ? "" : "wc-icon-tile--soft"}`} aria-hidden="true"><ScopeIcon /></span>
                <div className="min-w-0 flex-1">
                  <div className="wc-cap__name">
                    <span>{s.name}</span>
                  </div>
                  <div className="wc-cap__desc">{s.desc}</div>
                </div>
                <div className="wc-cap__check" aria-hidden="true">
                  {config.enabled && <Check size={13} strokeWidth={3} />}
                </div>
              </div>

              {config.enabled && (
                <div className="wc-input-wrap">
                  <input
                    type="number"
                    value={config.limit}
                    onChange={(e) => handleLimitChange(s.id, e.target.value)}
                    className="wc-input wc-input--mono !pr-20"
                    placeholder="Limit"
                  />
                  <span className="wc-input-suffix wc-chip wc-chip--brand wc-chip--mono">
                    {s.id === 'erc20' ? 'USDC' : 'ETH'}
                  </span>
                </div>
              )}

              {config.enabled && (
                <div className="flex flex-col gap-2.5">
                  {[
                    { field: 'budget', label: `Total budget (${s.id === 'erc20' ? 'USDC' : 'ETH'})`, placeholder: `Default: 10 × limit`, step: 'any' },
                    { field: 'maxUses', label: 'Max operations', placeholder: 'Default: 50', step: '1' }
                  ].map((f) => (
                    <label key={f.field} className="flex flex-col gap-1 wc-label">
                      {f.label}
                      <input
                        type="number"
                        min="0"
                        step={f.step}
                        value={config[f.field]}
                        onChange={(e) => handleFieldChange(s.id, f.field, e.target.value)}
                        placeholder={f.placeholder}
                        className="wc-input wc-input--mono"
                      />
                    </label>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {scopesConfig.native.enabled && (
        <div className="flex flex-col gap-1.5 mt-4">
          <p className="wc-label">
            Allowed ETH recipients <span className="wc-faint font-normal">(enforced on-chain; up to 10, comma-separated)</span>
          </p>
          <textarea
            className="wc-textarea wc-input--mono text-[12.5px]"
            rows={2}
            value={scopesConfig.native.recipients}
            onChange={(e) => handleRecipientsChange('native', e.target.value)}
            placeholder="0xabc..., 0xdef..."
          />
        </div>
      )}

      {scopesConfig.erc20.enabled && (
        <div className="flex flex-col gap-1.5 mt-4">
          <p className="wc-label">
            Allowed USDC recipients <span className="wc-faint font-normal">(enforced on-chain; up to 10, comma-separated; leave empty to allow only Aave deposits)</span>
          </p>
          <textarea
            className="wc-textarea wc-input--mono text-[12.5px]"
            rows={2}
            value={scopesConfig.erc20.recipients}
            onChange={(e) => handleRecipientsChange('erc20', e.target.value)}
            placeholder="0xabc..., 0xdef..."
          />
        </div>
      )}
    </section>

    <aside className="wc-panel wc-col-4 p-6 flex flex-col gap-5 self-start">
      <div className="flex flex-col gap-1.5">
        <p className="wc-label">
          2. Set access duration <span className="wc-faint font-normal">(days before expiry)</span>
        </p>
        <div className="wc-input-wrap">
          <input
            className="wc-input wc-input--mono !pr-16"
            type="number"
            min="1"
            max="365"
            step="1"
            value={validityDays}
            onChange={(e) => setValidityDays(e.target.value)}
            inputMode="numeric"
          />
          <span className="wc-input-suffix wc-label">days</span>
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <p className="wc-label">
          Assistant name <span className="wc-faint font-normal">(optional, shown in the assistant list)</span>
        </p>
        <input
          className="wc-input"
          type="text"
          maxLength={40}
          placeholder="e.g. Rent payer"
          value={assistantName}
          onChange={(e) => setAssistantName(e.target.value)}
        />
      </div>

      <button 
        className="wc-btn wc-btn--block !min-h-[52px]" 
        disabled={isCreating || !hasAnySelected} 
        onClick={() => onCreate?.({ scopesConfig, validityDays, name: assistantName })}
      >
        {isCreating ? <SpinnerIcon /> : <CheckCircle />}
        {isCreating ? 'Creating & Authorizing Assistants...' : 'Create & Authorize Assistants'}
      </button>
    </aside>
    </div>
  );
}

/* ---------- 3. workspace ---------- */
/** How gas will be paid for the action on the card: the paymaster is on, or what to do to turn it on. */
function GasLine({ gas, onIncreaseAllowance }) {
  if (!gas) return null;
  const pm = gas.paymaster || {};
  const small = { fontSize: "12.5px" };
  if (gas.mode === "paymaster") {
    return (
      <span style={small}>
        Gas: <strong>paymaster enabled</strong>, paid in {pm.symbol}{pm.estimatedFee ? ` (up to about ${pm.estimatedFee} ${pm.symbol})` : ""}.
      </span>
    );
  }
  if (!gas.canPay) {
    return (
      <span style={{ ...small, color: "var(--danger-ink)" }}>
        Not enough ETH to pay gas{pm.status === "needs_allowance" ? ", and the paymaster needs a larger allowance" : ""}. Add ETH to the account{pm.status === "needs_allowance" ? " or increase the allowance" : ""}.
        {pm.status === "needs_allowance" && <> <button type="button" className="wc-chip wc-chip--brand" onClick={onIncreaseAllowance}>Increase allowance</button></>}
      </span>
    );
  }
  const why = {
    needs_allowance: <>To use the paymaster, increase your {pm.symbol} allowance{pm.requiredAllowance ? ` (needs at least ${pm.requiredAllowance}, approved ${pm.allowance ?? "0"})` : ""}. <button type="button" className="wc-chip wc-chip--brand" onClick={onIncreaseAllowance}>Increase allowance</button></>,
    needs_balance: <>The account does not hold enough {pm.symbol} for the paymaster.</>,
    not_permitted: <>This assistant was created before paymaster support. Create a new assistant to use it.</>,
    token_not_accepted: <>The paymaster does not accept {pm.symbol}.</>,
    price_unavailable: <>The paymaster is unavailable right now (no current price).</>,
    paymaster_unstaked: <>The paymaster is not staked with the EntryPoint, so bundlers drop its operations. Its owner needs to stake it.</>,
    paymaster_underfunded: <>The paymaster's ETH deposit at the EntryPoint is too low.</>,
    paymaster_unreadable: <>The paymaster's EntryPoint stake could not be checked.</>,
    user_declined: <>You chose to pay in ETH.</>,
  }[pm.status];
  return (
    <span className="wc-muted" style={small}>
      Gas: paid in ETH. {why}
    </span>
  );
}

/** Confirmation card: the server's own summary and simulated balance changes, never the model's wording. */
function PendingActionCard({ action, onResolve }) {
  const { setCurrentView } = useAppContext();
  const goToAllowance = () => setCurrentView("paymaster");
  // Expiry is tracked with a timer (rendering must stay pure).
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!action.expiresAt) return undefined;
    const remaining = new Date(action.expiresAt).getTime() - new Date().getTime();
    const timer = setTimeout(() => setExpired(true), Math.max(0, remaining));
    return () => clearTimeout(timer);
  }, [action.expiresAt]);
  const status = action.status || (expired ? "expired" : "pending");
  const busy = status === "confirming" || status === "cancelling";
  return (
    <div className="wc-action-card">
      <strong>{action.summary}</strong>
      {action.recipient && (
        <span className="wc-mono text-[12px] break-all">To {action.recipient}</span>
      )}
      {action.simulation?.changes?.length > 0 ? (
        <ul style={{ margin: 0, paddingLeft: "18px", fontSize: "12.5px" }}>
          {action.simulation.changes.map((c) => <li key={`${c.holder}-${c.asset}`}>{c.text}</li>)}
        </ul>
      ) : (
        <span className="wc-muted" style={{ fontSize: "12.5px" }}>Balance changes could not be simulated on this network.</span>
      )}
      {action.reasons?.length > 0 && (
        <span className="wc-muted" style={{ fontSize: "12.5px" }}>Needs approval: {action.reasons.join("; ")}.</span>
      )}
      {status === "pending" && action.gasRejected ? (
        <span style={{ fontSize: "12.5px" }}>The paymaster could not sponsor this operation, so nothing was sent. You can pay the gas in ETH instead.</span>
      ) : (
        <GasLine gas={action.gas} onIncreaseAllowance={goToAllowance} />
      )}
      {status === "pending" ? (
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
          {action.gasRejected ? (
            <button className="wc-btn wc-btn--sm" disabled={busy} onClick={() => onResolve?.(action.id, "confirm", { gasMode: "native" })}>Confirm, pay gas in ETH</button>
          ) : (
            <button className="wc-btn wc-btn--sm" disabled={busy || action.gas?.canPay === false} onClick={() => onResolve?.(action.id, "confirm")}>Confirm</button>
          )}
          <button className="wc-btn wc-btn--secondary wc-btn--sm" disabled={busy} onClick={() => onResolve?.(action.id, "cancel")}>Cancel</button>
        </div>
      ) : (
        <span className="wc-muted" style={{ fontSize: "12.5px" }}>
          {{ confirming: "Sending…", cancelling: "Cancelling…", confirmed: "Confirmed", cancelled: "Cancelled", failed: "Not completed", expired: "Expired" }[status]}
        </span>
      )}
    </div>
  );
}

function AgentUsageTable({ assistant }) {
  const rows = agentUsageRows(assistant);
  if (rows.length === 0) return null;
  return (
    <div className="wc-usage" role="region" aria-label="Assistant limits and usage">
      {rows.map((r) => (
        <div className="wc-usage__item" key={r.key}>
          <div className="wc-usage__row">
            <span className="wc-usage__k">Agent</span>
            <span className="wc-mono" title={r.key}>{`${r.key.slice(0, 6)}…${r.key.slice(-4)}`}</span>
          </div>
          <div className="wc-usage__row">
            <span className="wc-usage__k">Scope</span>
            <span className="wc-chip wc-chip--brand wc-chip--mono">{r.scope.toUpperCase()}</span>
          </div>
          <div className="wc-usage__row">
            <span className="wc-usage__k">Per tx</span>
            <span>{r.perTx ? `${r.perTx} ${r.symbol}` : "—"}</span>
          </div>
          <div className="wc-usage__row">
            <span className="wc-usage__k">Used / budget</span>
            <span>{r.used} / {r.budget ?? "—"} {r.symbol}</span>
          </div>
          {r.percent !== null && (
            <span className="wc-progress wc-progress--thin"><span style={{ width: `${r.percent}%` }} /></span>
          )}
          <div className="wc-usage__row">
            <span className="wc-usage__k">Operations</span>
            <span>{r.uses}{r.maxUses ? ` / ${r.maxUses}` : ""}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

function AgentWorkspace({
  assistants,
  activeAgent,
  activeAgentAddress,
  setActiveAgentAddress,
  scope,
  maxAmount,
  messages,
  sendMessage,
  onResolvePendingAction,
  isChatLoading,
  onNewAgent,
  onSyncAgents,
  isSyncing,
  onDeleteAgent,
  isDeleting,
  onRevokeAll,
  isRevokingAll,
  agentsPaused,
  onTogglePause,
  isTogglingPause,
  isFinancialContextRefreshing = false,
  financialContextUpdatedAt = null,
  financialContextError = "",
  onRefreshFinancialContext
}) {
  const [value, setValue] = useState("");
  const scrollRef = useRef(null);

  useEffect(() => {
      scrollRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages, isChatLoading]);

  const submit = (e) => {
    e.preventDefault();
    if (!value.trim() || isChatLoading) return;
    sendMessage?.(value.trim());
    setValue("");
  };

  return (
    <div className="wc-ws">
      <section className="wc-panel wc-ws__chat wc-chat">
      <div className="ws__thread">
        {messages.length === 0 && (
          <div className="ws__empty">
            <div className="wc-icon-tile" aria-hidden="true"><BotIcon size={22} /></div>
            <p className="ws__empty-title">How can I help?</p>
            <p className="ws__empty-sub">
              {activeAgentAddress && activeAgentAddress !== 'financial' 
                ? "Ask about your balances and yields, or tell me what to do and I'll do it within the limits you set."
                : "I can help you monitor your portfolio, check market prices, and analyze DeFi yields."}
            </p>
            <div className="suggestions">
              {activeAgentAddress && activeAgentAddress !== 'financial' ? scope.suggestions?.map(s => (
                <button key={s} onClick={() => setValue(s)} className="suggestion-btn">"{s}"</button>
              )) : ['What is my portfolio worth?', 'Check Aave USDC supply APY', 'What is my ETH & USDC breakdown?'].map(s => (
                <button key={s} onClick={() => setValue(s)} className="suggestion-btn">"{s}"</button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m, i) =>
          m.role === "user" ? (
            <div className="row row--user" key={i}>
              <div className="bubble markdown-body"><SafeMarkdown>{m.content}</SafeMarkdown></div>
              <span className="avatar"><UserIcon /></span>
            </div>
          ) : (
            <div className="row row--agent" key={i}>
              <span className="avatar avatar--bot"><BotIcon size={15} /></span>
              <div className="stack">
                <div className="bubble markdown-body"><SafeMarkdown>{m.content}</SafeMarkdown></div>
                {m.outdated && <small className="wc-muted">Earlier answer. Balances may have changed since.</small>}
                {m.pendingAction && (
                  <PendingActionCard action={m.pendingAction} onResolve={onResolvePendingAction} />
                )}
                {m.ops?.map((op) => (
                  <div className="op" key={op.iteration}>
                    <span className="op__check"><CheckCircle size={15} /></span>
                    <span className="op__label">Operation {op.iteration}</span>
                    <a className="op__link" href={op.txUrl} target="_blank" rel="noreferrer">
                      View tx <ExternalLink />
                    </a>
                  </div>
                ))}
              </div>
            </div>
          )
        )}
        
        {isChatLoading && (
          <div className="row row--agent">
            <span className="avatar avatar--bot"><BotIcon size={15} /></span>
            <div className="bubble">
              <div className="typing-dots">
                <span /> <span /> <span />
              </div>
            </div>
          </div>
        )}
        <div ref={scrollRef} />
      </div>

      <form className="composer" onSubmit={submit}>
        <input
          className="wc-input composer__input"
          placeholder="Ask the agent to do something..."
          value={value}
          onChange={(e) => setValue(e.target.value)}
          disabled={!activeAgentAddress || activeAgent?.authorized === false || activeAgent?.status === "revoked" || activeAgent?.status === "expired"}
        />
        <button
          className="wc-btn wc-btn--icon composer__send"
          type="submit"
          aria-label="Send"
          disabled={!value.trim() || isChatLoading || activeAgent?.authorized === false || activeAgent?.status === "revoked" || activeAgent?.status === "expired"}
        >
          <SendIcon />
        </button>
      </form>
      </section>

      <aside className="wc-panel wc-ws__side">
      <header className="wc-ws__head">
        <div className="wc-card-head__title">
          <IconTile icon={Bot} />
          <div className="min-w-0">
            <span className="wc-live wc-mono text-[11.5px]">
              <span className="wc-dot wc-dot--pulse" aria-hidden="true" />
              {activeAgentAddress && activeAgentAddress !== 'financial' 
                ? `${activeAgentAddress.slice(0, 6)}...${activeAgentAddress.slice(-4)}` 
                : "Read-Only Market Telemetry"}
            </span>
          </div>
        </div>
        <div className="wc-input-wrap">
          <select 
            className="wc-select font-semibold" 
            value={activeAgentAddress || ""} 
            onChange={(e) => setActiveAgentAddress(e.target.value)}
          >
            {assistants.map((a) => (
              <option key={a.id} value={a.agentAddress}>
                {assistantLabel(a)}
              </option>
            ))}
          </select>
          <ChevronDown size={16} className="wc-input-suffix wc-muted" aria-hidden="true" />
        </div>
      </header>

        <div className="wc-ws__chips">
          {activeAgentAddress === 'financial' && (
            <>
              <span className="wc-chip">
                Balances: {financialContextUpdatedAt ? new Date(financialContextUpdatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : "Not synced"}
              </span>
              {financialContextError && <span className="wc-chip wc-chip--danger">Sync issue</span>}
            </>
          )}
          {activeAgentAddress && activeAgentAddress !== 'financial' && (
            <>
              <span className="wc-chip wc-chip--brand wc-chip--mono">{scope.name.toUpperCase()}</span>
              <span className="wc-chip wc-chip--mono">Max: {maxAmount}</span>
              <span className="wc-chip">Expires: {activeAgent?.validUntil ? formatExpiry(activeAgent.validUntil) : "Pending"}</span>
            </>
          )}
        </div>

      <AgentUsageTable assistant={activeAgent} />

        <div className="wc-ws__actions">
          {activeAgentAddress === 'financial' && (
            <button
              className="wc-btn wc-btn--secondary wc-btn--sm"
              type="button"
              disabled={isFinancialContextRefreshing}
              onClick={onRefreshFinancialContext}
              title="Refresh portfolio, prices, and Aave context for the financial agent"
            >
              {isFinancialContextRefreshing ? "Refreshing..." : "Refresh Balances"}
            </button>
          )}
          <button
            className="wc-btn wc-btn--secondary wc-btn--sm"
            type="button"
            disabled={isSyncing}
            onClick={onSyncAgents}
            title="Sync saved agents with active on-chain session keys"
          >
            {isSyncing ? "Syncing..." : "Sync Agents"}
          </button>
          <button className="wc-btn wc-btn--secondary wc-btn--sm" type="button" onClick={onNewAgent} title="Create another agent">+ New Agent</button>
          {activeAgentAddress && activeAgentAddress !== 'financial' && (
            <button
              className={agentsPaused ? "wc-btn wc-btn--secondary wc-btn--sm" : "wc-btn wc-btn--danger wc-btn--sm"}
              type="button"
              disabled={isTogglingPause}
              onClick={onTogglePause}
              title={agentsPaused ? "Let assistants sign again" : "Stop every assistant instantly (off-chain, no gas). Revoke removes them on-chain."}
            >
              {isTogglingPause ? "Saving..." : agentsPaused ? "Resume Assistants" : "Pause All Assistants"}
            </button>
          )}
          {activeAgentAddress && activeAgentAddress !== 'financial' && (
            <button
              className="wc-btn wc-btn--danger wc-btn--sm"
              type="button"
              disabled={isRevokingAll}
              onClick={onRevokeAll}
              title="Remove every assistant's on-chain session"
            >
              {isRevokingAll ? "Revoking..." : "Revoke All Agents"}
            </button>
          )}
          {activeAgentAddress && activeAgentAddress !== 'financial' && (
            <button
              className="wc-btn wc-btn--danger wc-btn--sm"
              type="button"
              disabled={isDeleting}
              onClick={() => onDeleteAgent?.(activeAgentAddress)}
              title="Revoke this agent on-chain"
            >
              {isDeleting ? "Revoking..." : "Revoke Agent"}
            </button>
          )}
        </div>
      </aside>
    </div>
  );
}

export default function UnifiedAgentView() {
    const toast = useToast();
    const [confirmAction, confirmDialog] = useConfirmDialog();
    const {
        isAgentConfigured,
        agentStatus,
        agents,
        assistants,
        activeAgentAddress: rawActiveAgentAddress,
        setActiveAgentAddress,
        messages: chatbotMessages,
        sendMessage: sendChatbotMessage,
        resolvePendingAction,
        createSessionAgent,
        authorizeAgent,
        deleteAgent,
        clearAgents,
        refreshAgents,
        isChatLoading: isChatbotLoading
    } = useChatbotContext();
    const { 
        smartAccountAddress, provider, signer, eoaAddress, env, chainId, isSmartAccountDeployed,
        refreshInstalledModules, installedModules, trackOp, refreshLightData, refreshTrigger, agentsVersion
    } = useAppContext();

    // One chat per assistant. The financial assistant is part of it: the server answers questions with portfolio and
    // market data and handles requests to act with the assistant's permissions.
    const activeAgentAddress = rawActiveAgentAddress || '';
    const messages = chatbotMessages;
    const isChatLoading = isChatbotLoading;
    const activeAgent = assistants.find((a) => isAssistantMember(a, activeAgentAddress)) || null;
    
    const FINANCIAL_API = (import.meta.env.VITE_FINANCIAL_AGENT_URL || import.meta.env.VITE_CHATBOT_API_URL || 'http://127.0.0.1:3002').replace(/\/$/, '');

    const [portfolio, setPortfolio] = useState(null);
    const [prices, setPrices] = useState(null);
    const [aaveMarket, setAaveMarket] = useState(null);
    const [isFinancialContextRefreshing, setIsFinancialContextRefreshing] = useState(false);
    const [financialContextUpdatedAt, setFinancialContextUpdatedAt] = useState(null);
    const [financialContextError, setFinancialContextError] = useState("");
    const financialContextRef = useRef({ portfolio: null, prices: null, aaveMarket: null });
    const financialContextInFlightRef = useRef(null);
    const financialContextFetchedAtRef = useRef(0);
    const refreshLightDataRef = useRef(refreshLightData);

    useEffect(() => {
        financialContextRef.current = { portfolio, prices, aaveMarket };
    }, [portfolio, prices, aaveMarket]);

    useEffect(() => {
        refreshLightDataRef.current = refreshLightData;
    }, [refreshLightData]);

    const loadFinancialContext = useCallback(async ({ force = false, includePlatformRefresh = false } = {}) => {
        const now = Date.now();
        if (!smartAccountAddress) return financialContextRef.current;
        if (financialContextInFlightRef.current) return financialContextInFlightRef.current;
        if (!force && now - financialContextFetchedAtRef.current < FINANCIAL_CONTEXT_TTL_MS) {
            return financialContextRef.current;
        }

        const resolvedChainId = Number(chainId) || getDefaultChainId();
        financialContextInFlightRef.current = (async () => {
            setIsFinancialContextRefreshing(true);
            setFinancialContextError("");

            if (includePlatformRefresh && refreshLightDataRef.current) {
                await refreshLightDataRef.current({ force: true }).catch((error) => {
                    console.warn("Platform balance refresh failed before financial context sync:", error);
                });
            }

            const next = { ...financialContextRef.current };
            try {
                const [portfolioRes, pricesRes, aaveRes] = await Promise.allSettled([
                    getFinancialPortfolio({ chainId: resolvedChainId, smartAccountAddress }),
                    getMarketPrices({ chainId: resolvedChainId }),
                    getAaveUsdc({ chainId: resolvedChainId })
                ]);

                if (portfolioRes.status === "fulfilled") {
                    next.portfolio = portfolioRes.value;
                    setPortfolio(next.portfolio);
                }

                if (pricesRes.status === "fulfilled") {
                    next.prices = pricesRes.value;
                    setPrices(next.prices);
                }

                if (aaveRes.status === "fulfilled" && aaveRes.value && !aaveRes.value.error) {
                    next.aaveMarket = { ...aaveRes.value, supplyCap: "12000000000" };
                    setAaveMarket(next.aaveMarket);
                }

                const failed = [portfolioRes, pricesRes, aaveRes].some((result) => result.status === "rejected");
                if (failed) {
                    setFinancialContextError("Some financial data could not be refreshed.");
                }

                const refreshedAt = Date.now();
                financialContextFetchedAtRef.current = refreshedAt;
                setFinancialContextUpdatedAt(refreshedAt);
                financialContextRef.current = next;
                return next;
            } finally {
                setIsFinancialContextRefreshing(false);
                financialContextInFlightRef.current = null;
            }
        })();

        return financialContextInFlightRef.current;
    }, [FINANCIAL_API, chainId, smartAccountAddress]);

    useEffect(() => {
        if (!smartAccountAddress) return;
        void loadFinancialContext({ force: true });
    }, [smartAccountAddress, chainId, refreshTrigger, loadFinancialContext]);

    const sendMessage = (text) => sendChatbotMessage(text);

    const handleRefreshFinancialContext = async () => {
        await loadFinancialContext({ force: true, includePlatformRefresh: true });
    };

    const [tab, setTab] = useState("setup");
    const [visited, setVisited] = useState(["setup"]);
    
    const [isCreating, setIsCreating] = useState(false);
    const [isDeleting, setIsDeleting] = useState(false);
    const [isRevokingAll, setIsRevokingAll] = useState(false);
    const [isSyncing, setIsSyncing] = useState(false);
    const [config, setConfig] = useState({
        name: '',
        scope: SCOPES[0],
        limit: "0.01",
        validityDays: DEFAULT_AGENT_VALIDITY_DAYS
    });

    useEffect(() => {
        if (isAgentConfigured && agentStatus && !visited.includes("workspace")) {
            const scopeObj = SCOPES.find(s => s.id === agentStatus.scope) || SCOPES[0];
            setConfig({
                name: agentStatus.name || '',
                scope: scopeObj,
                limit: agentStatus.maxAmount,
                validityDays: getRemainingValidityDays(agentStatus.validUntil)
            });
            setVisited(v => [...new Set([...v, "setup", "workspace"])]);
            setTab("workspace");
        }
    }, [isAgentConfigured, agentStatus, visited]);

    const go = (id) => {
        setTab(id);
        setVisited((v) => (v.includes(id) ? v : [...v, id]));
    };

    const handleNewAgent = () => {
        setConfig({
            name: '',
            scope: SCOPES[0],
            limit: "0.01",
            validityDays: DEFAULT_AGENT_VALIDITY_DAYS
        });
        setTab("setup");
        setVisited(v => [...new Set([...v, "setup"])]);
    };

    const handleCreateAssistant = async ({ scopesConfig, validityDays, name }) => {
        const parsedValidityDays = Number(validityDays || DEFAULT_AGENT_VALIDITY_DAYS);
        if (!Number.isFinite(parsedValidityDays) || parsedValidityDays < 1 || parsedValidityDays > 365) {
            toast.error("Assistant access duration must be between 1 and 365 days.");
            return;
        }

        const selectedScopes = SCOPES.filter(s => scopesConfig[s.id].enabled);
        if (selectedScopes.length === 0) return;

        const baseName = String(name || "").replace(/\s+/g, " ").trim();
        if (baseName && (baseName.length < 2 || baseName.length > 40)) {
            toast.error("Assistant name must be 2-40 characters.");
            return;
        }
        // Everything ticked in one form is one assistant: one name, one chat, one entry in the list.
        // Each capability still gets its own on-chain session with its own limit.
        const assistantName = baseName || (selectedScopes.length > 1 ? "All rounder" : "");
        if (assistantName && agents.some((a) => !a.revoked && String(a.name || "").toLowerCase() === assistantName.toLowerCase())) {
            toast.error("You already have an assistant with that name. Choose a different name.");
            return;
        }
        for (const scope of selectedScopes) {
            const cfg = scopesConfig[scope.id];
            const limitNum = Number(cfg.limit);
            const budgetRaw = String(cfg.budget ?? "").trim();
            const usesRaw = String(cfg.maxUses ?? "").trim();
            if (budgetRaw !== "") {
                const budgetNum = Number(budgetRaw);
                if (!Number.isFinite(budgetNum) || budgetNum <= 0 || budgetNum < limitNum) {
                    toast.error(`${scope.name}: total budget must be a positive number and at least the per-transaction limit.`);
                    return;
                }
            }
            if (usesRaw !== "") {
                const usesNum = Number(usesRaw);
                if (!Number.isInteger(usesNum) || usesNum < 1) {
                    toast.error(`${scope.name}: max operations must be a whole number of at least 1.`);
                    return;
                }
            }
        }
        const groupId = crypto.randomUUID();

        const recipients = parseRecipients(scopesConfig.native?.recipients);
        const usdcRecipients = parseRecipients(scopesConfig.erc20?.recipients);
        const sameAddressTwice = (list) => new Set(list.map((r) => r.toLowerCase())).size !== list.length;
        if (scopesConfig.native?.enabled) {
            if (recipients.length === 0 || recipients.length > 10 || !recipients.every((r) => ethers.isAddress(r))) {
                toast.error("Add 1–10 valid recipient addresses for ETH transfers.");
                return;
            }
            if (recipients.some((r) => r.toLowerCase() === smartAccountAddress.toLowerCase())) {
                toast.error("Your smart account cannot be an ETH transfer recipient.");
                return;
            }
            if (sameAddressTwice(recipients)) {
                toast.error("Each ETH recipient can be listed only once.");
                return;
            }
        }
        if (scopesConfig.erc20?.enabled) {
            if (usdcRecipients.length > 10 || !usdcRecipients.every((r) => ethers.isAddress(r))) {
                toast.error("Add up to 10 valid USDC recipient addresses, or leave the list empty for Aave deposits only.");
                return;
            }
            if (usdcRecipients.some((r) => r.toLowerCase() === smartAccountAddress.toLowerCase() || r === ethers.ZeroAddress)) {
                toast.error("Your smart account and the zero address cannot be USDC recipients.");
                return;
            }
            if (sameAddressTwice(usdcRecipients)) {
                toast.error("Each USDC recipient can be listed only once.");
                return;
            }
        }

        setIsCreating(true);
        try {
            const validUntil = Math.floor(Date.now() / 1000) + (Math.floor(parsedValidityDays) * SECONDS_PER_DAY);

            // 1. The backend generates each agent key and compiles its scope into a Smart Sessions
            //    session (allowlist + per-tx and cumulative limits + expiry) enforced on-chain.
            const created = [];
            for (const scope of selectedScopes) {
                const agent = await createSessionAgent(scope.id, scopesConfig[scope.id].limit, assistantName, {
                    groupId,
                    validUntil,
                    budget: String(scopesConfig[scope.id].budget ?? "").trim() || undefined,
                    maxUses: String(scopesConfig[scope.id].maxUses ?? "").trim() ? Number(scopesConfig[scope.id].maxUses) : undefined,
                    recipients: scope.id === 'native' ? recipients : scope.id === 'erc20' ? usdcRecipients : undefined
                });
                if (!isSmartSessionAgent(agent) || !agent.enableCall?.data) {
                    throw new Error("The signing service did not return a Smart Sessions grant.");
                }
                created.push(agent);
            }

            // 2. One owner user op: deploy the Nexus 1.3.3 account (first time only), install the
            //    SmartSessions validator (first time only) + enable each session.
            const deployed = Boolean(isSmartAccountDeployed);
            const chainState = await getAccountChainState({ smartAccountAddress, chainId, force: true });
            const installed = Boolean(chainState?.modules?.ok && chainState.modules.rawValidators.some((v) => v.toLowerCase() === SMART_SESSIONS_ADDRESS.toLowerCase()));
            const calls = [];
            if (!installed) {
                const accountIface = new ethers.Interface(SmartAccountABI);
                calls.push({ to: smartAccountAddress, value: 0n, data: accountIface.encodeFunctionData("installModule", [1, SMART_SESSIONS_ADDRESS, "0x"]) });
            }
            for (const agent of created) {
                calls.push({ to: agent.enableCall.to, value: BigInt(agent.enableCall.value || 0), data: agent.enableCall.data });
            }
            const callData = calls.length === 1
                ? encodeERC7579Single(calls[0].to, calls[0].value, calls[0].data)
                : encodeERC7579Batch(calls.map((c) => c.to), calls.map((c) => c.value), calls.map((c) => c.data));

            const opHash = await buildAndSendAccountOp(signer, provider, smartAccountAddress, callData, env.ENTRY_POINT, env.K1_VALIDATOR, chainId,
                deployed ? null : getAccountFactoryArgs(eoaAddress));
            trackOp(opHash, 'Batch Create AI Assistants', { calldata: callData, tags: [ActionTag.SESSION_KEY] });

            const receipt = await waitForReceipt(opHash);
            if (!receipt?.success) {
                toast.error("Assistant creation failed or timed out. Please try again.");
                return;
            }

            // 3. The backend checks isPermissionEnabled on-chain before marking each agent active.
            for (const agent of created) {
                await authorizeAgent({ agentAddress: agent.agentAddress, txHashInstall: opHash });
            }
            await refreshInstalledModules();
            go("workspace");
        } catch (e) {
            console.error("Assistant creation failed:", e);
            toast.error(getFriendlyErrorMessage(e, "We could not create the assistant. Please check your wallet and try again."));
        } finally {
            setIsCreating(false);
        }
    };

    const waitForReceipt = async (opHash) => {
        let receipt = null;
        let retries = 45;
        while (!receipt && retries > 0) {
            await new Promise(r => setTimeout(r, 2000));
            receipt = await getUserOpReceipt(opHash, chainId);
            retries--;
        }
        return receipt;
    };

    const handleSyncAgents = async () => {
        if (!smartAccountAddress || !chainId) return;
        setIsSyncing(true);
        try {
            // Nexus 1.3.3: agents are SmartSessions sessions, re-checked on-chain (isPermissionEnabled)
            // by the signing service on every request. The sync only expires/retires stored rows.
            const CHATBOT_API_URL = import.meta.env.VITE_CHATBOT_API_URL || "";
            await axios.post(`${CHATBOT_API_URL}/api/agent/sync/${smartAccountAddress}`, {
                chainId,
                moduleInstalled: Boolean(installedModules?.hasSessionKey),
                activeAgentAddresses: []
            });
            await refreshAgents();
            await refreshInstalledModules();
        } catch (e) {
            console.error("Agent sync failed:", e);
            toast.error(getFriendlyErrorMessage(e, "We could not sync agents right now. Please try again."));
        } finally {
            setIsSyncing(false);
        }
    };

    // Revokes the whole assistant: every permission (session) that belongs to it, in one account operation.
    const handleDeleteAgent = async (agentAddress) => {
        if (!agentAddress) return;
        const assistant = assistants.find((a) => isAssistantMember(a, agentAddress));
        const members = assistant?.members?.length
            ? assistant.members
            : agents.filter((a) => a.agentAddress?.toLowerCase() === agentAddress.toLowerCase());
        if (members.length === 0) return;
        const confirmed = await confirmAction({
            title: "Revoke assistant?",
            message: members.length > 1
                ? `This revokes all ${members.length} permissions of this assistant on-chain and removes their signing keys from the backend.`
                : "This revokes the assistant on-chain and removes its signing key from the backend.",
            confirmLabel: "Revoke assistant",
            danger: true,
        });
        if (!confirmed) return;
        setIsDeleting(true);
        try {
            const live = members.filter((m) => isSmartSessionAgent(m) && m.revokeCall?.data);
            const isLastAssistant = assistants.length <= 1;
            if (live.length === 0) {
                // Retired (pre-1.3.3) agents have no on-chain session on this account: just drop the records.
                for (const m of members) await deleteAgent(m.agentAddress, {});
                if (isLastAssistant) handleNewAgent();
                return;
            }
            const callData = live.length === 1
                ? encodeERC7579Single(live[0].revokeCall.to, 0n, live[0].revokeCall.data)
                : encodeERC7579Batch(live.map((m) => m.revokeCall.to), live.map(() => 0n), live.map((m) => m.revokeCall.data));
            const opHash = await buildAndSendAccountOp(signer, provider, smartAccountAddress, callData, env.ENTRY_POINT, env.K1_VALIDATOR, chainId);
            trackOp(opHash, 'Revoke AI Assistant', { calldata: callData, tags: [ActionTag.SESSION_KEY] });

            const receipt = await waitForReceipt(opHash);
            if (!receipt?.success) throw new Error("Assistant revocation failed or timed out.");

            for (const m of members) {
                await deleteAgent(m.agentAddress, { txHashRevoke: opHash });
                window.dispatchEvent(new CustomEvent("aa-session-key-agent-revoked", {
                    detail: { smartAccountAddress, chainId, agentAddress: m.agentAddress, txHashRevoke: opHash }
                }));
            }
            if (isLastAssistant) {
                handleNewAgent();
            }
        } catch (e) {
            console.error("Agent revoke failed:", e);
            toast.error(getFriendlyErrorMessage(e, "We could not revoke this assistant. Please check your wallet and try again."));
        } finally {
            setIsDeleting(false);
        }
    };

    // Off-chain kill switch for this account's assistants (the signing service refuses while paused).
    const [agentsPaused, setAgentsPaused] = useState(false);
    const [isTogglingPause, setIsTogglingPause] = useState(false);
    useEffect(() => {
        if (!smartAccountAddress || !chainId) return undefined;
        let cancelled = false;
        getAgentPause({ smartAccountAddress, chainId })
            .then((status) => { if (!cancelled) setAgentsPaused(Boolean(status?.account?.paused || status?.platform?.paused)); })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [smartAccountAddress, chainId, agentsVersion]);
    const handleTogglePause = async () => {
        if (!smartAccountAddress || !chainId) return;
        setIsTogglingPause(true);
        try {
            const next = !agentsPaused;
            await setAgentPause({ smartAccountAddress, chainId, paused: next, reason: next ? "paused by owner" : undefined });
            setAgentsPaused(next);
            toast.success(next ? "All assistants are paused. Nothing will be signed until you resume." : "Assistants resumed.");
        } catch (e) {
            toast.error(getFriendlyErrorMessage(e, "Could not change the pause setting."));
        } finally {
            setIsTogglingPause(false);
        }
    };

    const handleRevokeAllAgents = async () => {
        const confirmed = await confirmAction({
            title: "Revoke all assistants?",
            message: "This removes every AI assistant's session on-chain.",
            confirmLabel: "Revoke all",
            danger: true,
        });
        if (!confirmed) return;
        setIsRevokingAll(true);
        try {
            const calls = [];
            // Smart Sessions agents: remove each live session.
            for (const agent of agents) {
                if (isSmartSessionAgent(agent) && !agent.revoked && agent.revokeCall?.data) {
                    calls.push({ to: agent.revokeCall.to, value: 0n, data: agent.revokeCall.data });
                }
            }
            if (calls.length === 0) {
                await clearAgents({});
                handleNewAgent();
                return;
            }
            const callData = calls.length === 1
                ? encodeERC7579Single(calls[0].to, calls[0].value, calls[0].data)
                : encodeERC7579Batch(calls.map((c) => c.to), calls.map((c) => c.value), calls.map((c) => c.data));
            const opHash = await buildAndSendAccountOp(signer, provider, smartAccountAddress, callData, env.ENTRY_POINT, env.K1_VALIDATOR, chainId);
            trackOp(opHash, 'Revoke All AI Agents', { calldata: callData, tags: [ActionTag.SESSION_KEY] });

            const receipt = await waitForReceipt(opHash);
            if (!receipt?.success) throw new Error("Revoke all agents failed or timed out.");

            await clearAgents({ txHashRevoke: opHash });
            window.dispatchEvent(new CustomEvent("aa-session-key-module-revoked", {
                detail: { smartAccountAddress, chainId, txHashRevoke: opHash }
            }));
            await refreshInstalledModules();
            handleNewAgent();
        } catch (e) {
            console.error("Revoke all agents failed:", e);
            toast.error(getFriendlyErrorMessage(e, "We could not revoke all agents. Please check your wallet and try again."));
        } finally {
            setIsRevokingAll(false);
        }
    };

    if (!eoaAddress || !smartAccountAddress) {
        return (
            <div className="wc-panel wc-guard">
                <div className="wc-icon-tile" aria-hidden="true"><ShieldIcon /></div>
                <h2 className="wc-h2">Connect your account</h2>
                <p className="wc-sub">Connect your EOA and initialize your smart account to use the AI agent.</p>
            </div>
        );
    }

    const activeScopes = (activeAgent?.scopes || []).map((id) => SCOPES.find((s) => s.id === id)).filter(Boolean);
    const workspaceScope = activeScopes.length
        ? { ...activeScopes[0], name: activeScopes.map((s) => s.name).join(" + "), suggestions: [...activeScopes.flatMap((s) => s.suggestions || []).slice(0, 4), 'What is my portfolio worth?'] }
        : config.scope;
    const workspaceLimit = activeAgent && activeAgent.members.length > 1
        ? Object.entries(activeAgent.limits).map(([id, limit]) => `${id.toUpperCase()} ${limit}`).join(" · ")
        : activeAgent?.maxAmount || config.limit;

    return (
        <div className="wc-page">
          {confirmDialog}
                <div className="wc-page-head">
                    <div className="wc-title-row">
                        <IconTile icon={Bot} />
                        <nav className="wc-seg" role="tablist">
                            {TABS.map((t) => (
                                <button
                                    key={t.id}
                                    role="tab"
                                    aria-selected={tab === t.id}
                                    className={`wc-seg__btn ${tab === t.id ? "is-active" : ""} ${
                                        visited.includes(t.id) ? "is-visited" : ""
                                    }`}
                                    onClick={() => go(t.id)}
                                >
                                    <span className="wc-seg__num">{t.step}</span>
                                    {t.label}
                                </button>
                            ))}
                        </nav>
                    </div>
                </div>

                <div className="panes">
                    {tab === "setup" && (
                        <div className="pane">
                            <CreateAssistantStep 
                                onCreate={handleCreateAssistant} 
                                isCreating={isCreating} 
                            />
                        </div>
                    )}
                    {tab === "workspace" && (
                        <div className="pane">
                            <AgentWorkspace
                                assistants={assistants}
                                activeAgent={activeAgent}
                                activeAgentAddress={activeAgentAddress}
                                setActiveAgentAddress={setActiveAgentAddress}
                                scope={workspaceScope}
                                maxAmount={workspaceLimit}
                                messages={messages}
                                sendMessage={sendMessage}
                                onResolvePendingAction={resolvePendingAction}
                                isChatLoading={isChatLoading}
                                onNewAgent={handleNewAgent}
                                onSyncAgents={handleSyncAgents}
                                isSyncing={isSyncing}
                                onDeleteAgent={handleDeleteAgent}
                                isDeleting={isDeleting}
                                onRevokeAll={handleRevokeAllAgents}
                                isRevokingAll={isRevokingAll}
                                agentsPaused={agentsPaused}
                                onTogglePause={handleTogglePause}
                                isTogglingPause={isTogglingPause}
                                isFinancialContextRefreshing={isFinancialContextRefreshing}
                                financialContextUpdatedAt={financialContextUpdatedAt}
                                financialContextError={financialContextError}
                                onRefreshFinancialContext={handleRefreshFinancialContext}
                            />
                        </div>
                    )}
                </div>
        </div>
    );
}

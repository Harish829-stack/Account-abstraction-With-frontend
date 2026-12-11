import axios from 'axios';
import { createWalletAuth } from './auth-session';
import { clearQueries, invalidateAfterWrite } from './queryCache';

const env = import.meta.env;
const origin = window.location.origin;
const auth = createWalletAuth({ baseUrl: env.VITE_CONFIG_API_URL || '', origin });
const allowedBases = [env.VITE_CONFIG_API_URL, env.VITE_CHATBOT_API_URL || origin,
  env.VITE_FINANCIAL_AGENT_URL || 'http://127.0.0.1:3003'].filter(Boolean).map((base) => new URL(base.replace(/\/$/, ''), origin));

function requireApiUrl(value) {
  const url = new URL(value, origin);
  if (!allowedBases.some((base) => url.origin === base.origin
    && (url.pathname === base.pathname || url.pathname.startsWith(`${base.pathname.replace(/\/$/, '')}/`)))) {
    throw new Error('Authentication is restricted to the configured wallet APIs.');
  }
}

export const configureWalletAuth = auth.configure;
export const clearWalletAuth = (...args) => { clearQueries(); return auth.clear(...args); };
export const getAuthHeaders = auth.headers;

export async function authenticatedFetch(url, options = {}) {
  requireApiUrl(url);
  const response = await fetch(url, { ...options, redirect: 'error', headers: { ...options.headers, ...await auth.headers() } });
  if (response.ok) invalidateAfterWrite(options.method, url);
  return response;
}

const authenticatedAxios = axios.create();
authenticatedAxios.interceptors.request.use(async (config) => {
  requireApiUrl(config.url);
  Object.assign(config.headers, await auth.headers());
  return config;
});
authenticatedAxios.interceptors.response.use((response) => {
  invalidateAfterWrite(response.config?.method, response.config?.url);
  return response;
});
export default authenticatedAxios;

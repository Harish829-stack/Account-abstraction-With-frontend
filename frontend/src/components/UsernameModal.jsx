import React, { useEffect, useState } from 'react';
import { useAppContext } from '../context/AppContext';
import { checkUsernameAvailable } from '../utils/backendApi';
import { USERNAME_HINT, usernameFormatError } from '../utils/username';

const CHECK_DELAY_MS = 400;

/**
 * One-time "choose your username" prompt, shown on a wallet's first sign-in. The name is a display label only and
 * cannot be changed afterwards, so the copy says so before the user commits.
 */
export default function UsernameModal({ onSkip }) {
  const { saveUsername } = useAppContext();
  const [value, setValue] = useState('');
  // The last availability answer, tagged with the value it was for so a stale answer is never shown for newer input.
  const [answer, setAnswer] = useState({ forValue: '', state: 'idle', message: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const formatError = usernameFormatError(value);
  const checkable = Boolean(value) && !formatError;
  const availability = !checkable
    ? { state: 'idle', message: '' }
    : answer.forValue === value ? answer : { state: 'checking', message: 'Checking…' };

  useEffect(() => {
    if (!checkable) return undefined;
    let active = true;
    const timer = setTimeout(async () => {
      let next;
      try {
        const result = await checkUsernameAvailable(value);
        next = result?.available
          ? { state: 'available', message: 'Available' }
          : { state: 'unavailable', message: result?.message || 'Not available' };
      } catch (err) {
        next = { state: 'error', message: err.message || 'Could not check availability' };
      }
      if (active) setAnswer({ forValue: value, ...next });
    }, CHECK_DELAY_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [value, checkable]);

  const canSubmit = checkable && availability.state === 'available' && !saving;

  const submit = async (event) => {
    event.preventDefault();
    if (!canSubmit) return;
    setSaving(true);
    setError('');
    try {
      await saveUsername(value);
    } catch (err) {
      setError(err.message || 'Could not save your username');
      setSaving(false);
    }
  };

  const hint = formatError || availability.message;
  const hintClass = formatError || availability.state === 'unavailable' || availability.state === 'error'
    ? 'username-modal__hint username-modal__hint--bad'
    : availability.state === 'available' ? 'username-modal__hint username-modal__hint--ok' : 'username-modal__hint';

  return (
    <div className="confirm-dialog__backdrop" role="presentation">
      <form className="confirm-dialog username-modal" role="dialog" aria-modal="true" aria-labelledby="username-modal-title" onSubmit={submit}>
        <h2 id="username-modal-title">Choose your username</h2>
        <p>It appears on your dashboard instead of your wallet address. You can set it once, so pick carefully.</p>
        <label className="username-modal__label" htmlFor="username-input">Username</label>
        <input
          id="username-input"
          className="input-field"
          value={value}
          onChange={(event) => { setValue(event.target.value.trim()); setError(''); }}
          placeholder="e.g. jatin_s"
          maxLength={20}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          autoFocus
          aria-describedby="username-hint"
        />
        <p id="username-hint" className={hintClass} role="status">{hint || USERNAME_HINT}</p>
        {error && <p className="username-modal__hint username-modal__hint--bad" role="alert">{error}</p>}
        <div className="confirm-dialog__actions">
          <button type="button" className="btn btn-secondary" onClick={onSkip} disabled={saving}>Not now</button>
          <button type="submit" className="btn btn-primary" disabled={!canSubmit}>{saving ? 'Saving…' : 'Save username'}</button>
        </div>
      </form>
    </div>
  );
}

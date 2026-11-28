import { useEffect, useState, type FormEvent } from 'react';
import {
  EmailAuthProvider,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  type User,
} from 'firebase/auth';
import { AlertTriangle, CheckCircle2, Loader2, ShieldAlert, Trash2, X } from 'lucide-react';
import { getOrCreateDeviceId } from '../lib/deviceIdentity.ts';
import { googleProvider } from '../lib/firebase.ts';

interface DeleteAccountModalProps {
  open: boolean;
  user: User;
  myUsername: string;
  onClose: () => void;
  onDeleted: () => Promise<void> | void;
}

function mapReauthError(err: unknown): string {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';

  switch (code) {
    case 'auth/wrong-password':
    case 'auth/invalid-credential':
      return 'Incorrect password. Please check your password and try again.';
    case 'auth/too-many-requests':
      return 'Too many failed attempts. Please wait a minute and try again.';
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return 'Google re-authentication was cancelled. Please complete sign-in to confirm deletion.';
    case 'auth/user-mismatch':
      return 'The Google account you selected does not match your signed-in account.';
    case 'auth/requires-recent-login':
      return 'Please complete re-authentication again to verify your identity.';
    case 'auth/network-request-failed':
      return 'Network error while verifying your identity. Your account was not deleted—please retry.';
    default:
      if (err instanceof Error && err.message && !err.message.startsWith('Firebase:')) {
        return err.message;
      }
      return 'Could not verify your identity right now. Your account was not deleted—please retry.';
  }
}

export function DeleteAccountModal({
  open,
  user,
  myUsername,
  onClose,
  onDeleted,
}: DeleteAccountModalProps) {
  const [confirmInput, setConfirmInput] = useState('');
  const [password, setPassword] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (open) {
      setConfirmInput('');
      setPassword('');
      setErrorMsg('');
      setDeleting(false);
    }
  }, [open]);

  if (!open) return null;

  const providerIds = user.providerData.map((p) => p.providerId);
  const hasPasswordProvider = providerIds.includes('password');
  const hasGoogleProvider = providerIds.includes('google.com');
  const isConfirmTyped = confirmInput.trim() === 'DELETE';

  const runDeleteWithMethod = async (method: 'password' | 'google') => {
    setErrorMsg('');

    if (!isConfirmTyped) {
      setErrorMsg('Please type DELETE in all caps to confirm.');
      return;
    }

    if (method === 'password' && !password) {
      setErrorMsg('Please enter your account password to re-authenticate.');
      return;
    }

    setDeleting(true);
    try {
      if (method === 'password') {
        if (!user.email) {
          throw new Error('No email address is linked to this password account.');
        }
        const credential = EmailAuthProvider.credential(user.email, password);
        await reauthenticateWithCredential(user, credential);
      } else {
        await reauthenticateWithPopup(user, googleProvider);
      }

      const freshToken = await user.getIdToken(true);
      const response = await fetch('/api/account/delete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${freshToken}`,
        },
        body: JSON.stringify({
          confirmText: confirmInput.trim(),
          deviceId: getOrCreateDeviceId(),
          usernameHint: myUsername,
        }),
      });

      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };

      if (!response.ok || !body.ok) {
        throw new Error(
          body.error ||
            'Account deletion failed before finishing. Your sign-in is still active and it is safe to retry.',
        );
      }

      await onDeleted();
    } catch (err) {
      setErrorMsg(mapReauthError(err));
    } finally {
      setDeleting(false);
    }
  };

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (deleting) return;
    if (hasPasswordProvider) {
      void runDeleteWithMethod('password');
    } else {
      void runDeleteWithMethod('google');
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="delete-account-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/55 overflow-y-auto"
    >
      <div className="w-full max-w-lg bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4 my-auto max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-red-50 border border-red-200 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-5 h-5 text-red-600" />
            </div>
            <div>
              <h2 id="delete-account-modal-title" className="text-lg font-bold text-slate-900">
                Delete your account
              </h2>
              <p className="text-xs text-slate-600 mt-0.5">
                Signed in as <span className="font-mono-tabular font-semibold">@{myUsername}</span>
                {user.email ? ` (${user.email})` : ''}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={deleting}
            onClick={onClose}
            aria-label="Close delete account dialog"
            className="p-1 text-slate-500 hover:text-slate-900 rounded-lg disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="rounded-lg border border-red-200 bg-red-50/70 p-3.5 space-y-2">
          <p className="text-xs font-semibold text-red-900">
            What will be permanently deleted:
          </p>
          <ul className="text-xs text-red-900/90 space-y-1.5 list-disc pl-4 leading-relaxed">
            <li>
              Your public profile (<span className="font-mono-tabular">@{myUsername}</span>),
              username reservation, account role, and any hospital facility record
            </li>
            <li>
              Private contact details (full name, phone number, email, exact coordinates) and donor
              search listing
            </li>
            <li>Notifications, thank-you cards, and blood request responses</li>
            <li>
              All chat messages you sent (existing chats remain readable to the other person showing{' '}
              <strong>Deleted user</strong>)
            </li>
            <li>
              Any active blood requests you created will be cancelled and accepted donors notified;
              requests where you accepted will recalculate automatically
            </li>
            <li>Your Firebase Authentication login account and public summary counts</li>
          </ul>
        </div>

        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-1.5">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-slate-700 shrink-0" />
            <p className="text-xs font-semibold text-slate-900">
              What is kept for anti-fraud protection:
            </p>
          </div>
          <p className="text-xs text-slate-600 leading-relaxed">
            Only the hashed device and IP anti-fraud entries are kept until their 30-day expiry.
            Personal fields (username, email, user ID, and raw device ID) are scrubbed from those
            records. Deleting your account does <strong>not</strong> reset the 1-account-per-device
            signup limit (only an admin can reset it).
          </p>
        </div>

        {errorMsg && (
          <div
            role="alert"
            className="rounded-lg border border-red-300 bg-red-50 px-3.5 py-2.5 text-xs text-red-800 font-medium leading-relaxed"
          >
            {errorMsg}
          </div>
        )}

        <form onSubmit={handleFormSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="delete-confirm-input"
              className="block text-xs font-semibold text-slate-800 mb-1.5"
            >
              Type <span className="font-mono-tabular text-red-700">DELETE</span> to confirm
            </label>
            <input
              id="delete-confirm-input"
              type="text"
              autoComplete="off"
              disabled={deleting}
              value={confirmInput}
              onChange={(e) => setConfirmInput(e.target.value)}
              placeholder="DELETE"
              className="w-full min-h-[44px] px-3 py-2 text-sm font-mono-tabular bg-white border border-slate-300 rounded-lg focus:border-red-500 focus:ring-2 focus:ring-red-500/15 outline-none text-slate-900 disabled:bg-slate-50"
            />
            {isConfirmTyped && (
              <p className="mt-1 text-[11px] text-emerald-700 font-medium flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Confirmation text matched. Complete re-authentication below.
              </p>
            )}
          </div>

          {hasPasswordProvider && (
            <div>
              <label
                htmlFor="delete-reauth-password"
                className="block text-xs font-semibold text-slate-800 mb-1.5"
              >
                Re-enter your password to verify identity
              </label>
              <input
                id="delete-reauth-password"
                type="password"
                autoComplete="current-password"
                disabled={deleting}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Your current password"
                className="w-full min-h-[44px] px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:border-red-500 focus:ring-2 focus:ring-red-500/15 outline-none text-slate-900 disabled:bg-slate-50"
              />
            </div>
          )}

          <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2.5 pt-2 border-t border-slate-100">
            <button
              type="button"
              disabled={deleting}
              onClick={onClose}
              className="min-h-[44px] px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-lg"
            >
              Cancel
            </button>

            {hasGoogleProvider && hasPasswordProvider && (
              <button
                type="button"
                disabled={deleting || !isConfirmTyped}
                onClick={() => void runDeleteWithMethod('google')}
                className="min-h-[44px] px-4 py-2 text-sm font-semibold text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 disabled:opacity-50 rounded-lg flex items-center justify-center gap-2"
              >
                {deleting && <Loader2 className="w-4 h-4 animate-spin" />}
                Verify with Google &amp; Delete
              </button>
            )}

            {hasPasswordProvider ? (
              <button
                type="submit"
                disabled={deleting || !isConfirmTyped || !password}
                className="min-h-[44px] px-4 py-2 text-sm font-semibold text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-lg flex items-center justify-center gap-2"
              >
                {deleting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Trash2 className="w-4 h-4" />
                )}
                {deleting ? 'Deleting account...' : 'Verify & Delete Account'}
              </button>
            ) : (
              <button
                type="submit"
                disabled={deleting || !isConfirmTyped}
                className="min-h-[44px] px-4 py-2 text-sm font-semibold text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-lg flex items-center justify-center gap-2"
              >
                {deleting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Trash2 className="w-4 h-4" />
                )}
                {deleting ? 'Deleting account...' : 'Re-authenticate with Google & Delete'}
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}

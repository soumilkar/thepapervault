import { useEffect, useState } from "react";
import {
  Check,
  Clock,
  Copy,
  Download,
  KeyRound,
  Lock,
  LogOut,
  Mail,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import {
  consumeEmailCallbackIntent,
  EMAIL_AUTH_CALLBACK_STORAGE_KEY,
  setPendingEmailIntent,
  supabase,
} from "@/integrations/supabase/client";
import { clearCryptoCache } from "@/lib/crypto";
import { clearAllOfflineUserData, getFreshAccessToken } from "@/lib/offline-supabase";
import {
  boundApiFetch,
  broadcastSignOutToOtherTabs,
  clearDeviceSessionBinding,
  revokeServerSession,
} from "@/lib/session-binding";
import { useVault, VAULT_LOCKED_EVENT } from "@/lib/vault";
import { formatAuthErrorMessage } from "@/lib/vault-lockout";
import {
  buildSecurityQuestionsRecord,
  deleteSecurityQuestionsFromServer,
  fetchUserSecurityQuestions,
  getDaysUntilDepreciation,
  isSecurityQuestionsExpired,
  saveSecurityQuestionsToServer,
  type SecurityQuestionsRecord,
} from "@/lib/security-questions";
import {
  getDefaultQuestionSlots,
  SecurityQuestionsPicker,
  type QuestionDraftSlot,
} from "@/components/SecurityQuestionsOnboardingModal";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export type SecurityTab = "account" | "vault" | "questions" | "recovery" | "about";

export const OPEN_SECURITY_DIALOG_EVENT = "papervault:open-security-dialog";

export function requestOpenSecurityDialog(tab: SecurityTab = "account"): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_SECURITY_DIALOG_EVENT, { detail: { tab } }));
}

const SECURITY_EMAIL_VERIFY_TTL_MS = 15 * 60 * 1000; // 15 minutes
const LEGACY_VERIFY_PREFIX = "papervault:security_panel_verified:v1:";
const PENDING_NONCE_PREFIX = "papervault:sec_email_nonce:v2:";
const SECURITY_EMAIL_VERIFIED_EVENT = "papervault:security-email-verified";
const SECURITY_BC_CHANNEL = "papervault_security_gate_v2";

// Volatile in-memory map of userId -> verifiedAt timestamp (never persisted in plain localStorage)
const verifiedSecuritySessions = new Map<string, number>();

export function isSecurityPanelEmailVerified(userId?: string): boolean {
  const key = userId || "anon";
  const verifiedAt = verifiedSecuritySessions.get(key);
  if (!verifiedAt) return false;
  if (Date.now() - verifiedAt >= SECURITY_EMAIL_VERIFY_TTL_MS) {
    verifiedSecuritySessions.delete(key);
    return false;
  }
  return true;
}

export function markSecurityPanelEmailVerified(userId?: string): void {
  const key = userId || "anon";
  verifiedSecuritySessions.set(key, Date.now());
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(`${LEGACY_VERIFY_PREFIX}${key}`);
    } catch {
      // ignore
    }
    window.dispatchEvent(new Event(SECURITY_EMAIL_VERIFIED_EVENT));
  }
}

export function clearSecurityPanelEmailVerified(userId?: string): void {
  if (userId) {
    verifiedSecuritySessions.delete(userId);
  } else {
    verifiedSecuritySessions.clear();
  }
  if (typeof window !== "undefined") {
    try {
      const key = userId || "anon";
      window.localStorage.removeItem(`${LEGACY_VERIFY_PREFIX}${key}`);
      window.sessionStorage.removeItem(`${PENDING_NONCE_PREFIX}${key}`);
      window.localStorage.removeItem(`${PENDING_NONCE_PREFIX}${key}`);
      window.sessionStorage.removeItem(EMAIL_AUTH_CALLBACK_STORAGE_KEY);
    } catch {
      // ignore
    }
    window.dispatchEvent(new Event(SECURITY_EMAIL_VERIFIED_EVENT));
  }
}

async function startSecurityPanelChallengeOnServer(): Promise<void> {
  try {
    const token = await getFreshAccessToken();
    if (!token) return;
    await boundApiFetch(`/api/storage-proxy?action=security-panel-challenge-start`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
  } catch {
    // ignore network errors
  }
}

async function completeSecurityPanelChallengeOnServer(): Promise<boolean> {
  try {
    const token = await getFreshAccessToken();
    if (!token) return false;
    const res = await boundApiFetch(`/api/storage-proxy?action=security-panel-challenge-complete`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    if (!res.ok) return false;
    const data = (await res.json().catch(() => ({}))) as { verified?: boolean };
    return Boolean(data.verified);
  } catch {
    return false;
  }
}

async function checkSecurityPanelChallengeStatusOnServer(): Promise<boolean> {
  try {
    const token = await getFreshAccessToken();
    if (!token) return false;
    const res = await boundApiFetch(
      `/api/storage-proxy?action=security-panel-challenge-status&_t=${Date.now()}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    if (!res.ok) return false;
    const data = (await res.json()) as { verified?: boolean };
    return Boolean(data.verified);
  } catch {
    return false;
  }
}

export async function consumeSecurityEmailCallback(userId: string): Promise<boolean> {
  if (typeof window === "undefined" || !userId) return false;
  try {
    const callbackIntent = consumeEmailCallbackIntent();
    const search = new URLSearchParams(window.location.search);
    const hash = window.location.hash || "";

    // Only real Supabase auth callbacks (never unverified client query flags)
    const hasAuthCallbackIndicator =
      Boolean(callbackIntent) ||
      search.has("code") ||
      search.has("token_hash") ||
      hash.includes("access_token=") ||
      hash.includes("type=magiclink") ||
      hash.includes("type=recovery") ||
      search.get("type") === "recovery" ||
      search.get("type") === "magiclink";

    if (!hasAuthCallbackIndicator) return false;

    window.sessionStorage.removeItem(EMAIL_AUTH_CALLBACK_STORAGE_KEY);

    // Require cryptographic server-side confirmation of fresh email sign-in / OTP proof
    const serverConfirmed = await completeSecurityPanelChallengeOnServer();
    if (!serverConfirmed) {
      return false;
    }

    markSecurityPanelEmailVerified(userId);

    if ("BroadcastChannel" in window) {
      try {
        const bc = new BroadcastChannel(SECURITY_BC_CHANNEL);
        bc.postMessage({ userId, verified: true });
        bc.close();
      } catch {
        // ignore
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function SecuritySettingsDialog({
  open,
  onOpenChange,
  userId,
  userEmail,
  initialTab = "account",
  onSecurityQuestionsUpdated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  userId?: string;
  userEmail?: string;
  initialTab?: SecurityTab;
  onSecurityQuestionsUpdated?: (record: SecurityQuestionsRecord | null) => void;
}) {
  const { status, recoveryKey, changePassphrase, regenerateRecoveryKey } = useVault();
  const [tab, setTab] = useState<SecurityTab>(initialTab);

  // Email Confirmation Gate state
  const [emailVerified, setEmailVerified] = useState<boolean>(() =>
    isSecurityPanelEmailVerified(userId),
  );
  const [sendingConfirmEmail, setSendingConfirmEmail] = useState(false);
  const [confirmEmailSent, setConfirmEmailSent] = useState(false);

  // Account Password state
  const [newAccountPassword, setNewAccountPassword] = useState("");
  const [confirmAccountPassword, setConfirmAccountPassword] = useState("");
  const [accountBusy, setAccountBusy] = useState(false);
  const [sendingResetEmail, setSendingResetEmail] = useState(false);
  const [signingOutAll, setSigningOutAll] = useState(false);

  // Vault Passphrase state
  const [currentPassphrase, setCurrentPassphrase] = useState("");
  const [newPassphrase, setNewPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [vaultBusy, setVaultBusy] = useState(false);
  const [vaultProgress, setVaultProgress] = useState("");

  // Security Questions state
  const [sqRecord, setSqRecord] = useState<SecurityQuestionsRecord | null>(null);
  const [sqLoading, setSqLoading] = useState(false);
  const [editingQuestions, setEditingQuestions] = useState(false);
  const [questionSlots, setQuestionSlots] = useState<
    [QuestionDraftSlot, QuestionDraftSlot, QuestionDraftSlot]
  >(() => getDefaultQuestionSlots());
  const [sqBusy, setSqBusy] = useState(false);
  const [confirmingRemoveSq, setConfirmingRemoveSq] = useState(false);
  const [removingSq, setRemovingSq] = useState(false);

  // Recovery Key state
  const [copiedRecovery, setCopiedRecovery] = useState(false);
  const [regenPassphrase, setRegenPassphrase] = useState("");
  const [showRegenForm, setShowRegenForm] = useState(false);
  const [regenBusy, setRegenBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setConfirmingRemoveSq(false);
      const localVerified = isSecurityPanelEmailVerified(userId);
      setEmailVerified(localVerified);
      if (!localVerified && userId) {
        void checkSecurityPanelChallengeStatusOnServer().then((serverVerified) => {
          if (serverVerified) {
            markSecurityPanelEmailVerified(userId);
            setEmailVerified(true);
          }
        });
      }
    }
  }, [open, initialTab, userId]);

  // Immediately close dialog and purge all sensitive inputs & email verification on vault lock
  useEffect(() => {
    const wipeAndClose = () => {
      clearSecurityPanelEmailVerified(userId);
      setEmailVerified(false);
      setConfirmEmailSent(false);
      setNewAccountPassword("");
      setConfirmAccountPassword("");
      setCurrentPassphrase("");
      setNewPassphrase("");
      setConfirmPassphrase("");
      setRegenPassphrase("");
      setShowRegenForm(false);
      setSqRecord(null);
      setEditingQuestions(false);
      onOpenChange(false);
    };
    if (status !== "unlocked" && open) {
      wipeAndClose();
    }
    if (typeof window === "undefined") return;
    window.addEventListener(VAULT_LOCKED_EVENT, wipeAndClose);
    return () => window.removeEventListener(VAULT_LOCKED_EVENT, wipeAndClose);
  }, [status, open, userId, onOpenChange]);

  useEffect(() => {
    const syncVerifiedState = () => {
      const verified = isSecurityPanelEmailVerified(userId);
      setEmailVerified(verified);
    };
    let bc: BroadcastChannel | null = null;
    if (typeof window !== "undefined") {
      window.addEventListener(SECURITY_EMAIL_VERIFIED_EVENT, syncVerifiedState);
      if ("BroadcastChannel" in window && userId) {
        try {
          bc = new BroadcastChannel(SECURITY_BC_CHANNEL);
          bc.onmessage = (ev: MessageEvent<{ userId?: string; verified?: boolean }>) => {
            if (ev.data?.userId === userId && ev.data?.verified) {
              markSecurityPanelEmailVerified(userId);
              setEmailVerified(true);
            }
          };
        } catch {
          bc = null;
        }
      }
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener(SECURITY_EMAIL_VERIFIED_EVENT, syncVerifiedState);
      }
      if (bc) {
        try {
          bc.close();
        } catch {
          // ignore
        }
      }
    };
  }, [userId]);

  // Poll server every 2s while waiting for the user to click the confirmation link in their email
  useEffect(() => {
    if (!open || emailVerified || !confirmEmailSent || !userId) return;
    let cancelled = false;

    const pollNow = async () => {
      const verified = await checkSecurityPanelChallengeStatusOnServer();
      if (!cancelled && verified) {
        markSecurityPanelEmailVerified(userId);
        setEmailVerified(true);
        toast.success("Email link confirmed! Security panel unlocked.");
      }
    };

    const interval = window.setInterval(() => {
      void pollNow();
    }, 2000);

    const onFocus = () => {
      void pollNow();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [open, emailVerified, confirmEmailSent, userId]);

  const handleSendSecurityConfirmationEmail = async () => {
    if (!userEmail || !userId) {
      toast.error("No email address associated with this account.");
      return;
    }
    setSendingConfirmEmail(true);
    try {
      setPendingEmailIntent("security_panel");
      const redirectUrl = `${window.location.origin}/app`;
      const { error: otpError } = await supabase.auth.signInWithOtp({
        email: userEmail,
        options: {
          shouldCreateUser: false,
          emailRedirectTo: redirectUrl,
        },
      });
      if (otpError) {
        const { error: resetError } = await supabase.auth.resetPasswordForEmail(userEmail, {
          redirectTo: redirectUrl,
        });
        if (resetError) {
          const msg = (resetError.message || otpError.message || "").toLowerCase();
          if (
            msg.includes("rate limit") ||
            msg.includes("seconds") ||
            msg.includes("too many") ||
            resetError.status === 429
          ) {
            await startSecurityPanelChallengeOnServer();
            setConfirmEmailSent(true);
            toast.info(
              `A confirmation email was recently sent to ${userEmail}. Please click the link in that email to open the Security panel.`,
            );
            return;
          }
          throw resetError;
        }
      }
      await startSecurityPanelChallengeOnServer();
      setConfirmEmailSent(true);
      toast.success(`Confirmation email sent to ${userEmail}`);
    } catch (err: unknown) {
      toast.error(formatAuthErrorMessage(err, "Could not send confirmation email"));
    } finally {
      setSendingConfirmEmail(false);
    }
  };

  useEffect(() => {
    if (!open || !userId || !emailVerified || tab !== "questions") return;
    let cancelled = false;
    setSqLoading(true);
    setConfirmingRemoveSq(false);
    fetchUserSecurityQuestions(userId)
      .then((rec) => {
        if (cancelled) return;
        setSqRecord(rec);
        if (!rec) {
          setEditingQuestions(true);
          setQuestionSlots(getDefaultQuestionSlots());
        } else {
          setEditingQuestions(false);
          const usedIds = new Set(rec.questions.map((q) => q.id));
          setQuestionSlots(getDefaultQuestionSlots(usedIds));
        }
      })
      .finally(() => {
        if (!cancelled) setSqLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, userId, emailVerified, tab]);

  const handleAccountPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newAccountPassword.length < 6) {
      toast.error("Account password must be at least 6 characters.");
      return;
    }
    if (newAccountPassword !== confirmAccountPassword) {
      toast.error("Account passwords do not match.");
      return;
    }
    setAccountBusy(true);
    try {
      const { error } = await supabase.auth.updateUser({ password: newAccountPassword });
      if (error) throw error;
      setNewAccountPassword("");
      setConfirmAccountPassword("");
      toast.success("Account login password updated!");
    } catch (err: unknown) {
      toast.error(formatAuthErrorMessage(err, "Could not update password"));
    } finally {
      setAccountBusy(false);
    }
  };

  const handleSendResetEmail = async () => {
    if (!userEmail) {
      toast.error("No email address associated with this account.");
      return;
    }
    setSendingResetEmail(true);
    try {
      setPendingEmailIntent("password_reset");
      const { error } = await supabase.auth.resetPasswordForEmail(userEmail, {
        redirectTo: `${window.location.origin}/auth`,
      });
      if (error) throw error;
      toast.success(`Password reset link sent to ${userEmail}`);
    } catch (err: unknown) {
      toast.error(formatAuthErrorMessage(err, "Failed to send reset email"));
    } finally {
      setSendingResetEmail(false);
    }
  };

  const handleSignOutAllDevices = async () => {
    setSigningOutAll(true);
    try {
      const token = await getFreshAccessToken().catch(() => null);
      await revokeServerSession(token, "all");
      clearSecurityPanelEmailVerified(userId);
      broadcastSignOutToOtherTabs(userId);
      clearCryptoCache();
      clearAllOfflineUserData();
      await clearDeviceSessionBinding().catch(() => {});
      await supabase.auth.signOut({ scope: "global" }).catch(() => {});
      toast.success("Signed out on all devices.");
      window.location.href = "/auth";
    } catch {
      toast.error("Could not sign out all devices. Please try again.");
      setSigningOutAll(false);
    }
  };

  const handleVaultPassphraseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassphrase.length < 8) {
      toast.error("New vault passphrase must be at least 8 characters.");
      return;
    }
    if (newPassphrase !== confirmPassphrase) {
      toast.error("New vault passphrases do not match.");
      return;
    }
    setVaultBusy(true);
    setVaultProgress("Starting re-encryption...");
    try {
      await changePassphrase(currentPassphrase, newPassphrase, (step) => setVaultProgress(step));
      setCurrentPassphrase("");
      setNewPassphrase("");
      setConfirmPassphrase("");
      toast.success("Vault passphrase updated and all entries re-encrypted!");
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Could not change passphrase");
    } finally {
      setVaultBusy(false);
      setVaultProgress("");
    }
  };

  const handleSaveSecurityQuestions = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userId) {
      toast.error("You must be signed in to save security questions.");
      return;
    }
    setSqBusy(true);
    try {
      const record = await buildSecurityQuestionsRecord({
        userId,
        selectedQuestions: questionSlots,
      });
      await saveSecurityQuestionsToServer(userId, record);
      const refreshed = await fetchUserSecurityQuestions(userId).catch(() => null);
      const nextRecord = refreshed ?? record;
      setSqRecord(nextRecord);
      setConfirmingRemoveSq(false);
      setEditingQuestions(false);
      onSecurityQuestionsUpdated?.(nextRecord);
      toast.success("Security questions encrypted & updated for the next 6 months!");
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Could not save security questions");
    } finally {
      setSqBusy(false);
    }
  };

  const handleRemoveSecurityQuestions = async () => {
    if (!userId) {
      toast.error("You must be signed in to remove security questions.");
      return;
    }
    setRemovingSq(true);
    try {
      await deleteSecurityQuestionsFromServer(userId);
      setSqRecord(null);
      setConfirmingRemoveSq(false);
      setQuestionSlots(getDefaultQuestionSlots());
      setEditingQuestions(true);
      onSecurityQuestionsUpdated?.(null);
      toast.success("Old security questions removed. Choose 3 new security questions below.");
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Could not remove security questions");
    } finally {
      setRemovingSq(false);
    }
  };

  const copyRecoveryKey = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedRecovery(true);
      toast.success("Recovery Key copied to clipboard");
      window.setTimeout(() => setCopiedRecovery(false), 2500);
    } catch {
      toast.error("Could not copy automatically. Please select and copy the key.");
    }
  };

  const downloadRecoveryKey = (code: string) => {
    const content = [
      "THE PAPERVAULT — VAULT RECOVERY KEY",
      "===================================",
      "",
      `Account: ${userEmail || "PaperVault User"}`,
      `Recovery Key: ${code}`,
      `Exported: ${new Date().toISOString()}`,
      "",
      "Keep this key in a safe place (like a password manager or printed copy).",
      "If you ever forget your Vault Passphrase, you can enter this Recovery Key",
      "on the unlock screen to reset your passphrase without losing your encrypted",
      "diary entries, notes, gallery photos, or companion chats.",
      "",
    ].join("\n");
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "papervault-recovery-key.txt";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleRegenerateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!regenPassphrase) return;
    setRegenBusy(true);
    try {
      await regenerateRecoveryKey(regenPassphrase);
      setRegenPassphrase("");
      setShowRegenForm(false);
      toast.success("New Recovery Key generated! Be sure to save the updated key.");
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Could not regenerate key");
    } finally {
      setRegenBusy(false);
    }
  };

  const sqExpired = isSecurityQuestionsExpired(sqRecord);
  const sqDaysLeft = getDaysUntilDepreciation(sqRecord);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center justify-between gap-2 font-serif text-2xl text-primary pr-6">
            <span className="flex items-center gap-2">
              <ShieldCheck className="size-5 text-accent" />
              <span>Security &amp; Vault Protection</span>
            </span>
            {emailVerified && (
              <button
                type="button"
                onClick={() => {
                  clearSecurityPanelEmailVerified(userId);
                  setEmailVerified(false);
                  setConfirmEmailSent(false);
                }}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-secondary/50 px-2.5 py-1 font-sans text-[11px] font-medium text-muted-foreground transition hover:text-primary"
                title="Re-lock Security panel"
              >
                <Lock className="size-3 text-accent" />
                <span>Lock panel</span>
              </button>
            )}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {emailVerified
              ? "Manage your login password, end-to-end encryption vault passphrase, 6-month zero-knowledge security questions, emergency recovery key, and read how your privacy is protected."
              : "For your protection, confirm via an email sent to your account before opening the Security panel."}
          </DialogDescription>
        </DialogHeader>

        {!emailVerified ? (
          <div className="space-y-4 pt-1">
            <div className="rounded-xl border border-border/80 bg-secondary/30 p-4 space-y-2.5">
              <div className="flex items-center gap-2 text-accent">
                <Mail className="size-4" />
                <p className="font-hand text-xl text-sepia">verify it&apos;s really you</p>
              </div>
              <h3 className="font-serif text-lg text-primary">Confirm via Email</h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Send a confirmation link to{" "}
                <strong className="text-foreground">{userEmail || "your account email"}</strong> and
                click the link in your inbox to open your Security &amp; Vault settings.
              </p>
              <ul className="space-y-1 pt-1 text-xs text-muted-foreground">
                <li className="flex items-center gap-2">
                  <span className="size-1.5 rounded-full bg-accent shrink-0" />
                  <span>Protects your passwords, recovery key, and security questions.</span>
                </li>
                <li className="flex items-center gap-2">
                  <span className="size-1.5 rounded-full bg-accent shrink-0" />
                  <span>Opens automatically as soon as you click the link sent to your email.</span>
                </li>
                <li className="flex items-center gap-2">
                  <span className="size-1.5 rounded-full bg-accent shrink-0" />
                  <span>Stays unlocked for 15 minutes during your active session.</span>
                </li>
              </ul>
            </div>

            {!confirmEmailSent ? (
              <button
                type="button"
                disabled={sendingConfirmEmail || !userEmail}
                onClick={() => void handleSendSecurityConfirmationEmail()}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-60"
              >
                <Mail className="size-4" />
                <span>
                  {sendingConfirmEmail
                    ? "Sending confirmation email..."
                    : "Send Confirmation Email"}
                </span>
              </button>
            ) : (
              <div className="space-y-3">
                <div className="rounded-xl border border-accent/40 bg-accent/10 p-4 text-xs leading-relaxed text-foreground space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-primary">
                      <Check className="size-4 text-accent shrink-0" />
                      <span>Confirmation email sent to {userEmail}</span>
                    </div>
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-accent">
                      <RefreshCw className="size-3 animate-spin" />
                      <span>Waiting for click...</span>
                    </span>
                  </div>
                  <p className="text-muted-foreground">
                    Open the email we just sent you and click the confirmation link. Your Security
                    &amp; Vault panel will unlock automatically.
                  </p>
                </div>

                <button
                  type="button"
                  disabled={sendingConfirmEmail}
                  onClick={() => void handleSendSecurityConfirmationEmail()}
                  className="w-full rounded-lg border border-border bg-card px-4 py-2 text-xs font-medium text-muted-foreground transition hover:bg-secondary hover:text-primary disabled:opacity-60"
                >
                  {sendingConfirmEmail ? "Sending..." : "Resend Confirmation Email"}
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-secondary/40 p-1 text-xs sm:grid-cols-5">
              <button
                type="button"
                onClick={() => setTab("account")}
                className={`rounded-md px-2 py-2 font-medium transition ${
                  tab === "account"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-primary"
                }`}
              >
                Login Password
              </button>
              <button
                type="button"
                onClick={() => setTab("vault")}
                className={`rounded-md px-2 py-2 font-medium transition ${
                  tab === "vault"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-primary"
                }`}
              >
                Vault Passphrase
              </button>
              <button
                type="button"
                onClick={() => setTab("questions")}
                className={`rounded-md px-2 py-2 font-medium transition ${
                  tab === "questions"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-primary"
                }`}
              >
                Security Qs
              </button>
              <button
                type="button"
                onClick={() => setTab("recovery")}
                className={`rounded-md px-2 py-2 font-medium transition ${
                  tab === "recovery"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-primary"
                }`}
              >
                Recovery Key
              </button>
              <button
                type="button"
                onClick={() => setTab("about")}
                className={`col-span-2 rounded-md px-2 py-2 font-medium transition sm:col-span-1 ${
                  tab === "about"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-primary"
                }`}
              >
                About Security
              </button>
            </div>

            {tab === "account" && (
              <div className="space-y-4 pt-1">
                <form onSubmit={handleAccountPasswordSubmit} className="space-y-3">
                  <p className="text-xs text-muted-foreground">
                    Update the password you use to sign in with{" "}
                    <strong className="text-foreground">{userEmail || "your email"}</strong>.
                  </p>

                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-foreground/80">
                      New login password
                    </span>
                    <input
                      type="password"
                      required
                      minLength={6}
                      value={newAccountPassword}
                      onChange={(e) => setNewAccountPassword(e.target.value)}
                      placeholder="At least 6 characters"
                      className="w-full rounded-md border border-input bg-card px-3 py-2 text-sm outline-none focus:border-ring focus:ring-1 focus:ring-ring"
                    />
                  </label>

                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-foreground/80">
                      Confirm new login password
                    </span>
                    <input
                      type="password"
                      required
                      minLength={6}
                      value={confirmAccountPassword}
                      onChange={(e) => setConfirmAccountPassword(e.target.value)}
                      placeholder="Re-enter new password"
                      className="w-full rounded-md border border-input bg-card px-3 py-2 text-sm outline-none focus:border-ring focus:ring-1 focus:ring-ring"
                    />
                  </label>

                  <button
                    type="submit"
                    disabled={accountBusy}
                    className="w-full rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-60"
                  >
                    {accountBusy ? "Updating..." : "Update login password"}
                  </button>
                </form>

                {userEmail && (
                  <div className="border-t border-border/60 pt-3 space-y-2">
                    <button
                      type="button"
                      disabled={sendingResetEmail}
                      onClick={() => void handleSendResetEmail()}
                      className="flex w-full items-center justify-center gap-1.5 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground hover:bg-secondary hover:text-primary disabled:opacity-60"
                    >
                      <Mail className="size-3.5" />
                      <span>
                        {sendingResetEmail
                          ? "Sending email..."
                          : `Email a password reset link to ${userEmail}`}
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={signingOutAll}
                      onClick={() => void handleSignOutAllDevices()}
                      className="flex w-full items-center justify-center gap-1.5 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-60"
                    >
                      <LogOut className="size-3.5" />
                      <span>
                        {signingOutAll
                          ? "Revoking all sessions..."
                          : "Sign out on all devices & revoke sessions"}
                      </span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {tab === "vault" && (
              <div className="space-y-4 pt-1">
                {status !== "unlocked" ? (
                  <div className="rounded-lg border border-border bg-secondary/40 p-4 text-center text-xs text-muted-foreground">
                    <Lock className="mx-auto mb-2 size-5 text-accent" />
                    <p>
                      Unlock your vault first to change your passphrase, or click{" "}
                      <strong>Forgot passphrase?</strong> on the unlock card to reset it after
                      answering your Security Questions.
                    </p>
                  </div>
                ) : (
                  <form onSubmit={handleVaultPassphraseSubmit} className="space-y-3">
                    <p className="text-xs text-muted-foreground">
                      Changing your vault passphrase automatically re-encrypts your private diary,
                      notes, folders, gallery photos, and companion chats with your new key.
                    </p>

                    <label className="block">
                      <span className="mb-1 block text-xs font-medium text-foreground/80">
                        Current passphrase
                      </span>
                      <input
                        type="password"
                        required
                        value={currentPassphrase}
                        onChange={(e) => setCurrentPassphrase(e.target.value)}
                        placeholder="Enter current passphrase"
                        className="w-full rounded-md border border-input bg-card px-3 py-2 text-sm outline-none focus:border-ring focus:ring-1 focus:ring-ring"
                      />
                    </label>

                    <label className="block">
                      <span className="mb-1 block text-xs font-medium text-foreground/80">
                        New passphrase
                      </span>
                      <input
                        type="password"
                        required
                        minLength={8}
                        value={newPassphrase}
                        onChange={(e) => setNewPassphrase(e.target.value)}
                        placeholder="At least 8 characters"
                        className="w-full rounded-md border border-input bg-card px-3 py-2 text-sm outline-none focus:border-ring focus:ring-1 focus:ring-ring"
                      />
                    </label>

                    <label className="block">
                      <span className="mb-1 block text-xs font-medium text-foreground/80">
                        Confirm new passphrase
                      </span>
                      <input
                        type="password"
                        required
                        minLength={8}
                        value={confirmPassphrase}
                        onChange={(e) => setConfirmPassphrase(e.target.value)}
                        placeholder="Re-enter new passphrase"
                        className="w-full rounded-md border border-input bg-card px-3 py-2 text-sm outline-none focus:border-ring focus:ring-1 focus:ring-ring"
                      />
                    </label>

                    {vaultProgress && (
                      <p className="text-center font-hand text-base text-sepia">{vaultProgress}</p>
                    )}

                    <button
                      type="submit"
                      disabled={vaultBusy}
                      className="w-full rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-60"
                    >
                      {vaultBusy ? "Re-encrypting vault..." : "Change vault passphrase"}
                    </button>
                  </form>
                )}
              </div>
            )}

            {tab === "questions" && (
              <div className="space-y-4 pt-1">
                {sqLoading ? (
                  <p className="py-6 text-center font-hand text-lg text-sepia">
                    checking your security questions...
                  </p>
                ) : sqRecord && !editingQuestions ? (
                  <div className="space-y-4">
                    <div
                      className={`flex items-start justify-between gap-3 rounded-lg border p-3.5 text-xs ${
                        sqExpired
                          ? "border-destructive/40 bg-destructive/10 text-foreground"
                          : "border-border bg-secondary/35 text-foreground"
                      }`}
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-1.5 font-semibold text-primary">
                          {sqExpired ? (
                            <ShieldAlert className="size-4 text-destructive" />
                          ) : (
                            <ShieldCheck className="size-4 text-accent" />
                          )}
                          <span>
                            {sqExpired
                              ? "6-Month Rotation Due — Old Questions Remain Active Until Rotated"
                              : "3 Zero-Knowledge Security Questions Active"}
                          </span>
                        </div>
                        <p className="text-muted-foreground leading-relaxed">
                          {sqExpired ? (
                            <>
                              Your security questions reached their 6-month depreciation mark. Your
                              existing answers still work for password &amp; vault recovery right
                              now, and you can rotate to 3 new questions below.
                            </>
                          ) : (
                            <>
                              Required first whenever you click <strong>Forgot password?</strong> on
                              sign-in or <strong>Forgot passphrase?</strong> on vault unlock.
                            </>
                          )}
                        </p>
                      </div>
                      <div className="shrink-0 rounded-md border border-border bg-card px-2.5 py-1.5 text-right">
                        <div className="flex items-center gap-1 text-[11px] font-medium text-accent">
                          <Clock className="size-3" />
                          <span>{sqExpired ? "Due now" : `${sqDaysLeft}d left`}</span>
                        </div>
                        <div className="text-[10px] text-muted-foreground">6-month cycle</div>
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div className="text-xs font-medium text-foreground/80">
                        Your Active Questions:
                      </div>
                      {sqRecord.questions.map((q, idx) => (
                        <div
                          key={q.id}
                          className="rounded-lg border border-border/80 bg-card/80 px-3 py-2.5 text-xs"
                        >
                          <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-accent">
                            <span>Question {idx + 1}</span>
                            <span>PBKDF2-SHA512 + SHA3-512 (310k)</span>
                          </div>
                          <p className="mt-0.5 font-medium text-primary">{q.question}</p>
                        </div>
                      ))}
                    </div>

                    <div className="space-y-2">
                      <button
                        type="button"
                        onClick={() => {
                          const currentSet = new Set(sqRecord.questions.map((q) => q.id));
                          setQuestionSlots(getDefaultQuestionSlots(currentSet));
                          setConfirmingRemoveSq(false);
                          setEditingQuestions(true);
                        }}
                        className="flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-4 py-2 text-xs font-medium text-primary-foreground hover:opacity-90"
                      >
                        <RefreshCw className="size-3.5" />
                        <span>Rotate / Choose New Security Questions</span>
                      </button>

                      {!confirmingRemoveSq ? (
                        <button
                          type="button"
                          onClick={() => setConfirmingRemoveSq(true)}
                          className="flex w-full items-center justify-center gap-1.5 rounded-md border border-destructive/40 bg-destructive/5 px-4 py-2 text-xs font-medium text-destructive transition hover:bg-destructive/10"
                        >
                          <Trash2 className="size-3.5" />
                          <span>Remove Old Security Questions</span>
                        </button>
                      ) : (
                        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 space-y-2">
                          <p className="text-xs leading-relaxed text-foreground">
                            Remove your current 3 security questions so you can add new ones?
                          </p>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              disabled={removingSq}
                              onClick={() => setConfirmingRemoveSq(false)}
                              className="flex-1 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-primary disabled:opacity-60"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={removingSq}
                              onClick={() => void handleRemoveSecurityQuestions()}
                              className="flex-1 rounded-md bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground hover:opacity-90 disabled:opacity-60"
                            >
                              {removingSq ? "Removing..." : "Confirm Remove"}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <form onSubmit={handleSaveSecurityQuestions} className="space-y-3.5">
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      Choose 3 hard personal memory questions. Answers are salted and stretched with{" "}
                      <strong>310,000 rounds of PBKDF2-HMAC-SHA512 &amp; SHA3-512</strong> on your
                      device—plaintext answers never leave your browser. Questions automatically
                      depreciate after <strong>6 months</strong>.
                    </p>

                    <SecurityQuestionsPicker
                      slots={questionSlots}
                      onChange={setQuestionSlots}
                      compact
                    />

                    <div className="flex gap-2 pt-1">
                      {sqRecord && (
                        <button
                          type="button"
                          onClick={() => setEditingQuestions(false)}
                          className="flex-1 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground hover:text-primary"
                        >
                          Cancel
                        </button>
                      )}
                      <button
                        type="submit"
                        disabled={sqBusy}
                        className="flex-1 rounded-md bg-primary px-4 py-2 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
                      >
                        {sqBusy ? "Encrypting & saving..." : "Save 6-Month Security Questions"}
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}

            {tab === "recovery" && (
              <div className="space-y-4 pt-1">
                {status !== "unlocked" || !recoveryKey ? (
                  <div className="rounded-lg border border-border bg-secondary/40 p-4 text-center text-xs text-muted-foreground">
                    <KeyRound className="mx-auto mb-2 size-5 text-accent" />
                    <p>Unlock your vault to view or download your emergency Recovery Key.</p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      Save this <strong>Emergency Recovery Key</strong> in a password manager or
                      safe place. If you ever forget your Vault Passphrase, answer your 3 Security
                      Questions after clicking <strong>Forgot passphrase?</strong> and enter this
                      key to reset your passphrase without losing any data.
                    </p>

                    <div className="rounded-lg border border-border bg-secondary/50 p-3.5 text-center">
                      <code className="select-all font-mono text-sm font-semibold tracking-wider text-primary">
                        {recoveryKey}
                      </code>
                    </div>

                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => void copyRecoveryKey(recoveryKey)}
                        className="flex flex-1 items-center justify-center gap-1.5 rounded-md border border-border bg-card px-3 py-2 text-xs font-medium text-primary hover:bg-secondary"
                      >
                        {copiedRecovery ? (
                          <Check className="size-3.5 text-accent" />
                        ) : (
                          <Copy className="size-3.5" />
                        )}
                        <span>{copiedRecovery ? "Copied" : "Copy key"}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => downloadRecoveryKey(recoveryKey)}
                        className="flex flex-1 items-center justify-center gap-1.5 rounded-md border border-border bg-card px-3 py-2 text-xs font-medium text-primary hover:bg-secondary"
                      >
                        <Download className="size-3.5" />
                        <span>Download .txt</span>
                      </button>
                    </div>

                    <div className="border-t border-border/60 pt-3">
                      {!showRegenForm ? (
                        <button
                          type="button"
                          onClick={() => setShowRegenForm(true)}
                          className="flex w-full items-center justify-center gap-1.5 text-xs text-muted-foreground hover:text-primary"
                        >
                          <RefreshCw className="size-3.5" />
                          <span>Generate a new Recovery Key (invalidates old key)</span>
                        </button>
                      ) : (
                        <form onSubmit={handleRegenerateKey} className="space-y-2">
                          <label className="block">
                            <span className="mb-1 block text-xs font-medium text-foreground/80">
                              Confirm current vault passphrase to generate a new key
                            </span>
                            <input
                              type="password"
                              required
                              value={regenPassphrase}
                              onChange={(e) => setRegenPassphrase(e.target.value)}
                              placeholder="Current passphrase"
                              className="w-full rounded-md border border-input bg-card px-3 py-1.5 text-xs outline-none focus:border-ring"
                            />
                          </label>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setShowRegenForm(false);
                                setRegenPassphrase("");
                              }}
                              className="flex-1 rounded-md border border-border bg-card px-3 py-1.5 text-xs text-muted-foreground hover:text-primary"
                            >
                              Cancel
                            </button>
                            <button
                              type="submit"
                              disabled={regenBusy}
                              className="flex-1 rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground hover:opacity-90 disabled:opacity-60"
                            >
                              {regenBusy ? "Generating..." : "Confirm new key"}
                            </button>
                          </div>
                        </form>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {tab === "about" && (
              <div className="space-y-3.5 pt-1 text-xs leading-relaxed text-muted-foreground">
                <div className="rounded-lg border border-border bg-secondary/35 p-3.5">
                  <p className="font-hand text-xl text-sepia">built like a physical lockbox</p>
                  <h3 className="font-serif text-lg text-primary">
                    How Security Works on The PaperVault
                  </h3>
                  <p className="mt-1">
                    The PaperVault is engineered around a strict{" "}
                    <strong className="text-foreground">
                      zero-knowledge, client-side encryption
                    </strong>{" "}
                    architecture. Neither our servers, database providers, nor network
                    intermediaries can ever read your private thoughts.
                  </p>
                </div>

                <div className="grid gap-2.5 sm:grid-cols-2">
                  <div className="rounded-lg border border-border/80 bg-card/80 p-3 space-y-1">
                    <div className="flex items-center gap-1.5 font-semibold text-primary">
                      <Lock className="size-3.5 text-accent" />
                      <span>1. Post-Quantum ML-KEM-1024 + AES-256-GCM</span>
                    </div>
                    <p>
                      Every private diary entry, note, voice note, folder name, gallery photo,
                      companion chat message, and browser draft is encrypted on-device with{" "}
                      <strong>NIST FIPS 203 ML-KEM-1024</strong> key encapsulation,{" "}
                      <strong>SHAKE256</strong>, and <strong>AES-256-GCM</strong> before leaving
                      your device.
                    </p>
                  </div>

                  <div className="rounded-lg border border-border/80 bg-card/80 p-3 space-y-1">
                    <div className="flex items-center gap-1.5 font-semibold text-primary">
                      <KeyRound className="size-3.5 text-accent" />
                      <span>2. Post-Quantum Key Derivation</span>
                    </div>
                    <p>
                      Your Vault Passphrase is never transmitted. WebCrypto stretches it through{" "}
                      <strong>310,000 rounds of PBKDF2-HMAC-SHA512</strong> with a 256-bit salt and
                      expands keys via <strong>SHAKE256</strong> to derive your in-memory AES-256
                      and ML-KEM-1024 keys.
                    </p>
                  </div>

                  <div className="rounded-lg border border-border/80 bg-card/80 p-3 space-y-1">
                    <div className="flex items-center gap-1.5 font-semibold text-primary">
                      <ShieldCheck className="size-3.5 text-accent" />
                      <span>3. Hybrid PQC Transport &amp; Security Questions</span>
                    </div>
                    <p>
                      Companion chats and handwriting OCR use{" "}
                      <strong>ML-KEM-1024 + ECDH P-256</strong> hybrid transport encryption with{" "}
                      <strong>HKDF-SHA-512</strong>. Your 3 security answers are hashed on-device
                      with 310,000 rounds of PBKDF2-HMAC-SHA512 &amp; SHA3-512 and rotate every{" "}
                      <strong>6 months</strong>.
                    </p>
                  </div>

                  <div className="rounded-lg border border-border/80 bg-card/80 p-3 space-y-1">
                    <div className="flex items-center gap-1.5 font-semibold text-primary">
                      <Sparkles className="size-3.5 text-accent" />
                      <span>4. Auto-Lock, RAM Zeroization &amp; Zero AI Scanning</span>
                    </div>
                    <p>
                      Your ML-KEM-1024 secret key and AES key reside only in volatile RAM and are
                      zeroized after <strong>15 minutes of inactivity</strong> or when you click
                      Lock. No AI ever scans your diary or notes—only messages you explicitly send
                      in the Companion tab are processed.
                    </p>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

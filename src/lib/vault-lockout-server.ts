import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import {
  b2GetStorageObject,
  b2PutStorageObject,
  signServerIntegrityRecord,
  verifyServerIntegrityRecord,
  type B2Config,
} from "@/lib/b2-storage";
import {
  BASE_VAULT_LOCKOUT_MS,
  computeVaultLockoutDurationMs,
  INITIAL_MAX_PASSPHRASE_ATTEMPTS,
  type VaultLockoutStatus,
} from "@/lib/vault-lockout";

export type VaultLockoutState = {
  version: 1;
  userId?: string;
  emailHash?: string;
  failedAttempts: number;
  escalationStage: number;
  requireSecurityQuestionsOnSignIn: boolean;
  lockoutCount: number;
  lockedUntil: number;
  lastLockDurationMs: number;
  lastFailedAt: number;
  lastEscalatedAt: number;
  sqSignInVerifiedAt: number;
  lastEmailSentAt: number;
  updatedAt: string;
  _server_sig?: string;
};

const LOCKOUT_MEM_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_LOCKOUT_MEM_ENTRIES = 2000;
const vaultLockoutMemStore = new Map<
  string,
  { state: VaultLockoutState | null; cachedAt: number }
>();

function setLockoutMemCache(key: string, state: VaultLockoutState | null) {
  const now = Date.now();
  if (vaultLockoutMemStore.size >= MAX_LOCKOUT_MEM_ENTRIES) {
    for (const [k, v] of vaultLockoutMemStore) {
      if (
        now - v.cachedAt >= LOCKOUT_MEM_CACHE_TTL_MS ||
        vaultLockoutMemStore.size >= MAX_LOCKOUT_MEM_ENTRIES
      ) {
        vaultLockoutMemStore.delete(k);
      }
    }
  }
  vaultLockoutMemStore.set(key, { state, cachedAt: now });
}

function canonicalizeLockoutState(s: VaultLockoutState): string {
  return JSON.stringify([
    s.version,
    s.userId ?? "",
    s.emailHash ?? "",
    s.failedAttempts,
    s.escalationStage,
    s.requireSecurityQuestionsOnSignIn,
    s.lockoutCount,
    s.lockedUntil,
    s.lastLockDurationMs,
    s.lastFailedAt,
    s.lastEscalatedAt,
    s.sqSignInVerifiedAt,
    s.lastEmailSentAt,
    s.updatedAt,
  ]);
}

function isMoreRestrictiveLockout(
  candidate: VaultLockoutState,
  baseline: VaultLockoutState | null,
): boolean {
  if (!baseline) {
    return (
      candidate.escalationStage > 0 ||
      candidate.lockedUntil > Date.now() ||
      candidate.failedAttempts > 0 ||
      candidate.requireSecurityQuestionsOnSignIn
    );
  }
  return (
    candidate.lockedUntil > baseline.lockedUntil ||
    candidate.escalationStage > baseline.escalationStage ||
    candidate.lockoutCount > baseline.lockoutCount ||
    candidate.failedAttempts > baseline.failedAttempts
  );
}

export function createEmptyLockoutState(userId?: string, emailHash?: string): VaultLockoutState {
  return {
    version: 1,
    userId,
    emailHash,
    failedAttempts: 0,
    escalationStage: 0,
    requireSecurityQuestionsOnSignIn: false,
    lockoutCount: 0,
    lockedUntil: 0,
    lastLockDurationMs: 0,
    lastFailedAt: 0,
    lastEscalatedAt: 0,
    sqSignInVerifiedAt: 0,
    lastEmailSentAt: 0,
    updatedAt: new Date(0).toISOString(),
  };
}

function normalizeState(
  raw: unknown,
  userId?: string,
  emailHash?: string,
): VaultLockoutState | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const updatedAtRaw = typeof r.updatedAt === "string" ? r.updatedAt : new Date(0).toISOString();
  const parsedTs = Date.parse(updatedAtRaw);
  // Reject future-dated forged timestamps (> 60s ahead of server clock)
  if (!Number.isNaN(parsedTs) && parsedTs > Date.now() + 60_000) {
    return null;
  }
  return {
    version: 1,
    userId: typeof r.userId === "string" ? r.userId : userId,
    emailHash: typeof r.emailHash === "string" ? r.emailHash : emailHash,
    failedAttempts: Math.max(0, Number(r.failedAttempts) || 0),
    escalationStage: Math.max(0, Number(r.escalationStage) || 0),
    requireSecurityQuestionsOnSignIn: Boolean(r.requireSecurityQuestionsOnSignIn),
    lockoutCount: Math.max(0, Number(r.lockoutCount) || 0),
    lockedUntil: Math.max(0, Number(r.lockedUntil) || 0),
    lastLockDurationMs: Math.max(0, Number(r.lastLockDurationMs) || 0),
    lastFailedAt: Math.max(0, Number(r.lastFailedAt) || 0),
    lastEscalatedAt: Math.max(0, Number(r.lastEscalatedAt) || 0),
    sqSignInVerifiedAt: Math.max(0, Number(r.sqSignInVerifiedAt) || 0),
    lastEmailSentAt: Math.max(0, Number(r.lastEmailSentAt) || 0),
    updatedAt: updatedAtRaw,
    ...(typeof r._server_sig === "string" ? { _server_sig: r._server_sig } : {}),
  };
}

function pickFresherState(
  candidates: (VaultLockoutState | null | undefined)[],
  userId?: string,
  emailHash?: string,
): VaultLockoutState {
  let best: VaultLockoutState | null = null;
  let bestTs = -1;
  for (const cand of candidates) {
    if (!cand) continue;
    const ts = Date.parse(cand.updatedAt || "") || 0;
    if (!best || ts > bestTs) {
      best = cand;
      bestTs = ts;
    }
  }
  return best ?? createEmptyLockoutState(userId, emailHash);
}

async function readLockoutBlob(params: {
  objectPath: string;
  b2Config: B2Config | null;
  adminClient: SupabaseClient<Database>;
  userClient?: SupabaseClient<Database> | null;
}): Promise<VaultLockoutState | null> {
  const mem = vaultLockoutMemStore.get(params.objectPath);
  if (mem && Date.now() - mem.cachedAt < LOCKOUT_MEM_CACHE_TTL_MS) {
    return mem.state;
  }

  const candidates: (VaultLockoutState | null)[] = [];
  const tasks: Promise<void>[] = [];

  if (params.b2Config) {
    const b2 = params.b2Config;
    tasks.push(
      b2GetStorageObject(b2, "media", params.objectPath)
        .then((b2Obj) => {
          if (!b2Obj) return;
          const parsed = normalizeState(JSON.parse(new TextDecoder().decode(b2Obj.buffer)));
          if (parsed) candidates.push(parsed);
        })
        .catch(() => {}),
    );
  }

  tasks.push(
    params.adminClient.storage
      .from("media")
      .download(params.objectPath)
      .then(async ({ data: blob, error }) => {
        if (error || !blob) return;
        const parsed = normalizeState(JSON.parse(await blob.text()));
        if (parsed) candidates.push(parsed);
      })
      .catch(() => {}),
  );

  await Promise.allSettled(tasks);

  let found: VaultLockoutState | null = null;
  if (candidates.length > 0) {
    found = pickFresherState(candidates);
  } else if (params.userClient) {
    try {
      const { data: blob, error } = await params.userClient.storage
        .from("media")
        .download(params.objectPath);
      if (!error && blob) {
        found = normalizeState(JSON.parse(await blob.text()));
      }
    } catch {
      // ignore
    }
  }

  setLockoutMemCache(params.objectPath, found);
  return found;
}

async function writeLockoutBlob(params: {
  objectPath: string;
  state: VaultLockoutState;
  b2Config: B2Config | null;
  adminClient: SupabaseClient<Database>;
  userClient?: SupabaseClient<Database> | null;
}): Promise<void> {
  setLockoutMemCache(params.objectPath, params.state);
  const serialized = JSON.stringify(params.state);
  const bytes = new TextEncoder().encode(serialized);
  const blob = new Blob([bytes], { type: "application/octet-stream" });

  if (params.b2Config) {
    try {
      await b2PutStorageObject(
        params.b2Config,
        "media",
        params.objectPath,
        bytes,
        "application/octet-stream",
      );
    } catch {
      // fallback
    }
  }

  const clients: SupabaseClient<Database>[] = [params.adminClient];
  if (params.userClient) clients.push(params.userClient);

  for (const client of clients) {
    try {
      const { error } = await client.storage.from("media").upload(params.objectPath, blob, {
        contentType: "application/octet-stream",
        upsert: true,
      });
      if (!error) break;
    } catch {
      // ignore
    }
  }
}

export async function readVaultLockoutState(params: {
  request?: Request;
  userId?: string;
  emailHash?: string;
  userMetadata?: Record<string, unknown>;
  b2Config: B2Config | null;
  adminClient: SupabaseClient<Database>;
  userClient?: SupabaseClient<Database> | null;
}): Promise<VaultLockoutState> {
  const serverOnlyReads: Promise<VaultLockoutState | null>[] = [];
  if (params.userId) {
    serverOnlyReads.push(
      readLockoutBlob({
        objectPath: `_vault_lockout/usr_${params.userId}.json`,
        b2Config: params.b2Config,
        adminClient: params.adminClient,
      }),
    );
  }
  if (params.emailHash) {
    serverOnlyReads.push(
      readLockoutBlob({
        objectPath: `_vault_lockout/em_${params.emailHash}.json`,
        b2Config: params.b2Config,
        adminClient: params.adminClient,
      }),
    );
  }

  const userWritableRead = params.userId
    ? readLockoutBlob({
        objectPath: `${params.userId}/_vault_lockout.json`,
        b2Config: params.b2Config,
        adminClient: params.adminClient,
        userClient: params.userClient,
      })
    : Promise.resolve(null);

  const [serverRecords, userWritableRecord] = await Promise.all([
    Promise.all(serverOnlyReads),
    userWritableRead,
  ]);

  const verifyOrFilter = async (
    rec: VaultLockoutState | null,
    isUserWritable: boolean,
    serverBaseline: VaultLockoutState | null,
  ): Promise<VaultLockoutState | null> => {
    if (!rec) return null;
    if (params.userId && rec.userId && rec.userId !== params.userId) return null;
    if (rec._server_sig) {
      const valid = await verifyServerIntegrityRecord(
        "vault-lockout",
        canonicalizeLockoutState(rec),
        rec._server_sig,
        params.request,
      );
      if (!valid) return null;
      return rec;
    }
    // Unsigned records from user-writable locations (Supabase user folder / user_metadata)
    // can NEVER weaken or reset an existing server-owned lockout state.
    if (isUserWritable) {
      return isMoreRestrictiveLockout(rec, serverBaseline) ? rec : null;
    }
    return rec;
  };

  const trustedServerCandidates: (VaultLockoutState | null)[] = [];
  for (const r of serverRecords) {
    trustedServerCandidates.push(await verifyOrFilter(r, false, null));
  }
  const hasServerRecord = trustedServerCandidates.some(Boolean);
  const serverBest = hasServerRecord
    ? pickFresherState(trustedServerCandidates, params.userId, params.emailHash)
    : null;

  const validatedUserWritable = await verifyOrFilter(userWritableRecord, true, serverBest);

  let metaState: VaultLockoutState | null = null;
  if (!hasServerRecord && params.userMetadata?.papervault_vault_lockout) {
    const parsed = normalizeState(
      params.userMetadata.papervault_vault_lockout,
      params.userId,
      params.emailHash,
    );
    metaState = await verifyOrFilter(parsed, true, serverBest);
  }

  return pickFresherState(
    [...trustedServerCandidates, validatedUserWritable, metaState],
    params.userId,
    params.emailHash,
  );
}

export async function saveVaultLockoutState(params: {
  request?: Request;
  state: VaultLockoutState;
  userId?: string;
  emailHash?: string;
  b2Config: B2Config | null;
  adminClient: SupabaseClient<Database>;
  userClient?: SupabaseClient<Database> | null;
  updateMetadata?: (patch: Record<string, unknown>) => Promise<void>;
}): Promise<VaultLockoutState> {
  const unsigned: VaultLockoutState = {
    ...params.state,
    version: 1,
    userId: params.userId || params.state.userId,
    emailHash: params.emailHash || params.state.emailHash,
    updatedAt: new Date().toISOString(),
  };
  delete unsigned._server_sig;
  const sig = await signServerIntegrityRecord(
    "vault-lockout",
    canonicalizeLockoutState(unsigned),
    params.request,
  );
  const next: VaultLockoutState = {
    ...unsigned,
    _server_sig: sig,
  };

  const writes: Promise<void>[] = [];
  if (next.userId) {
    writes.push(
      writeLockoutBlob({
        objectPath: `_vault_lockout/usr_${next.userId}.json`,
        state: next,
        b2Config: params.b2Config,
        adminClient: params.adminClient,
      }),
      writeLockoutBlob({
        objectPath: `${next.userId}/_vault_lockout.json`,
        state: next,
        b2Config: params.b2Config,
        adminClient: params.adminClient,
        userClient: params.userClient,
      }),
    );
  }
  if (next.emailHash) {
    writes.push(
      writeLockoutBlob({
        objectPath: `_vault_lockout/em_${next.emailHash}.json`,
        state: next,
        b2Config: params.b2Config,
        adminClient: params.adminClient,
      }),
    );
  }
  if (params.updateMetadata) {
    writes.push(params.updateMetadata({ papervault_vault_lockout: next }).catch(() => {}));
  }

  await Promise.allSettled(writes);
  return next;
}

export function toClientLockoutStatus(
  state: VaultLockoutState,
  hasSecurityQuestions: boolean,
  nowMs = Date.now(),
): VaultLockoutStatus {
  const isEscalated = state.escalationStage >= 1;
  const maxAttempts = isEscalated ? 1 : INITIAL_MAX_PASSPHRASE_ATTEMPTS;
  const remainingAttempts = isEscalated
    ? 1
    : Math.max(0, INITIAL_MAX_PASSPHRASE_ATTEMPTS - state.failedAttempts);
  const needsSecurityQuestionsInGate =
    state.requireSecurityQuestionsOnSignIn &&
    hasSecurityQuestions &&
    state.sqSignInVerifiedAt < state.lastEscalatedAt;

  return {
    failedAttempts: state.failedAttempts,
    maxAttemptsBeforeSignOut: maxAttempts,
    remainingAttempts,
    escalationStage: state.escalationStage,
    requireSecurityQuestionsOnSignIn: state.requireSecurityQuestionsOnSignIn,
    needsSecurityQuestionsInGate,
    lockoutCount: state.lockoutCount,
    lockedUntil: state.lockedUntil,
    isLocked: state.lockedUntil > nowMs,
    lastLockDurationMs: state.lastLockDurationMs,
    nextLockDurationMs:
      computeVaultLockoutDurationMs(state.lockoutCount + 1) || BASE_VAULT_LOCKOUT_MS,
    lastEmailSentAt: state.lastEmailSentAt,
  };
}

(function installKairoWebBridge() {
  'use strict';

  // Kairo desktop's preload owns this name. Never replace or extend the native
  // bridge from page JavaScript.
  if (window.electron?.isKairoDesktop === true) return;

  const OAUTH_PENDING_KEY = 'kairo_web_oauth_pending_v1';
  const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000];
  const USER_STATES_TABLE = 'user_states';

  let client = null;
  let currentSession = null;
  let config = null;
  let initializationError = '';
  let readyPromise = Promise.resolve(null);
  let writesBlocked = false;
  let accountDeletionInProgress = false;

  let latestCloudSave = null;
  let cloudSaveRevision = 0;
  let cloudSyncGeneration = 0;
  let cloudSaveTimer = null;
  let cloudRetryTimer = null;
  let cloudSaveAbortController = null;
  let cloudSaveInFlight = null;
  let lastCloudSignature = '';

  const cloudSyncListeners = new Set();
  const authListeners = new Set();
  const cloudSync = {
    status: 'idle',
    lastError: '',
    lastSyncedAt: '',
    retryCount: 0,
    pending: false,
  };

  function publicUser(user) {
    if (!user) return null;
    return {
      id: user.id,
      email: user.email || '',
      name: user.user_metadata?.full_name || user.user_metadata?.name || '',
      avatarUrl: user.user_metadata?.avatar_url || user.user_metadata?.picture || '',
    };
  }

  function currentUserId() {
    return currentSession?.user?.id || null;
  }

  function expectedUserMatches(expectedUserId) {
    if (typeof expectedUserId === 'undefined') return true;
    return currentUserId() === (expectedUserId || null);
  }

  function oauthPending() {
    try { return sessionStorage.getItem(OAUTH_PENDING_KEY) === '1'; } catch { return false; }
  }

  function markOAuthPending() {
    try { sessionStorage.setItem(OAUTH_PENDING_KEY, '1'); } catch {}
  }

  function clearOAuthPending() {
    try { sessionStorage.removeItem(OAUTH_PENDING_KEY); } catch {}
  }

  function cloneState(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Invalid data');
    }
    return JSON.parse(JSON.stringify(value));
  }

  function cloudStateSignature(value) {
    const comparable = cloneState(value);
    delete comparable.updatedAt;
    return JSON.stringify(comparable);
  }

  function emitCloudSync() {
    const snapshot = { ...cloudSync };
    for (const listener of cloudSyncListeners) {
      try {
        const result = listener(snapshot);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch {}
    }
  }

  function setCloudSyncState(patch) {
    Object.assign(cloudSync, patch);
    emitCloudSync();
  }

  function emitAuth(payload) {
    for (const listener of authListeners) {
      try {
        const result = listener(payload);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch {}
    }
  }

  function clearTimer(timer) {
    if (timer) window.clearTimeout(timer);
  }

  function resetCloudQueue(status = 'idle') {
    clearTimer(cloudSaveTimer);
    clearTimer(cloudRetryTimer);
    cloudSaveTimer = null;
    cloudRetryTimer = null;
    cloudSyncGeneration += 1;
    if (cloudSaveAbortController) cloudSaveAbortController.abort();
    const settlingWrite = cloudSaveInFlight;
    latestCloudSave = null;
    lastCloudSignature = '';
    setCloudSyncState({
      status,
      lastError: '',
      lastSyncedAt: '',
      retryCount: 0,
      pending: false,
    });
    return settlingWrite ? settlingWrite.catch(() => {}) : Promise.resolve();
  }

  async function saveStateToCloud(data, expectedUserId, signal) {
    const supabaseClient = await readyPromise;
    const userId = currentUserId();
    if (!supabaseClient || !userId || userId !== expectedUserId) {
      throw new Error('Auth session changed before save');
    }
    if (writesBlocked) throw new Error('Cloud writes are temporarily paused');

    let query = supabaseClient
      .from(USER_STATES_TABLE)
      .upsert({
        user_id: userId,
        state: data,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'user_id' });
    if (signal && typeof query.abortSignal === 'function') query = query.abortSignal(signal);
    const { error } = await query;
    if (error) throw error;
  }

  async function attemptCloudSave() {
    if (cloudSaveInFlight) return cloudSaveInFlight;

    const queued = latestCloudSave;
    const userId = currentUserId();
    if (!client || !userId || !queued) {
      return { success: false, error: 'Nothing is queued for cloud backup' };
    }
    if (queued.userId !== userId) {
      await resetCloudQueue();
      return { success: false, error: 'Auth session changed before save' };
    }

    clearTimer(cloudRetryTimer);
    cloudRetryTimer = null;
    const generation = cloudSyncGeneration;
    const controller = new AbortController();
    cloudSaveAbortController = controller;
    setCloudSyncState({ status: 'syncing', pending: true });

    const operation = (async () => {
      try {
        await saveStateToCloud(queued.data, queued.userId, controller.signal);
        if (generation !== cloudSyncGeneration || queued.userId !== currentUserId()) {
          return { success: false, cancelled: true, error: 'Cloud save was cancelled' };
        }

        const syncedAt = new Date().toISOString();
        lastCloudSignature = queued.signature;
        if (latestCloudSave?.revision === queued.revision) latestCloudSave = null;

        if (latestCloudSave) {
          setCloudSyncState({
            status: 'idle',
            lastError: '',
            lastSyncedAt: syncedAt,
            retryCount: 0,
            pending: true,
          });
          window.setTimeout(() => { void attemptCloudSave(); }, 0);
        } else {
          setCloudSyncState({
            status: 'synced',
            lastError: '',
            lastSyncedAt: syncedAt,
            retryCount: 0,
            pending: false,
          });
        }
        return { success: true };
      } catch (error) {
        if (generation !== cloudSyncGeneration || queued.userId !== currentUserId()) {
          return { success: false, cancelled: true, error: 'Cloud save was cancelled' };
        }
        const message = String(error?.message || 'Cloud save failed');
        if (message.includes('Auth session changed')) {
          // Do not await here: this code is running inside the in-flight
          // operation that resetCloudQueue would otherwise wait for.
          void resetCloudQueue();
          return { success: false, error: message };
        }

        const retryCount = cloudSync.retryCount + 1;
        const delay = RETRY_DELAYS_MS[Math.min(retryCount - 1, RETRY_DELAYS_MS.length - 1)];
        setCloudSyncState({
          status: 'error',
          lastError: message,
          retryCount,
          pending: true,
        });
        cloudRetryTimer = window.setTimeout(() => { void attemptCloudSave(); }, delay);
        return { success: false, error: message };
      }
    })();

    cloudSaveInFlight = operation;
    try {
      return await operation;
    } finally {
      if (cloudSaveInFlight === operation) cloudSaveInFlight = null;
      if (cloudSaveAbortController === controller) cloudSaveAbortController = null;
    }
  }

  function queueCloudSave(data, expectedUserId) {
    if (!expectedUserMatches(expectedUserId)) {
      return { success: false, stale: true, error: 'Auth session changed before save' };
    }
    if (writesBlocked) {
      return { success: false, error: 'Cloud writes are temporarily paused' };
    }
    const userId = currentUserId();
    if (!client || !userId) return { success: true, localOnly: true };

    let cloned;
    let signature;
    try {
      cloned = cloneState(data);
      signature = cloudStateSignature(cloned);
    } catch (error) {
      return { success: false, error: error.message };
    }

    if (!latestCloudSave && signature === lastCloudSignature) {
      return { success: true, unchanged: true };
    }

    latestCloudSave = {
      userId,
      data: cloned,
      signature,
      revision: ++cloudSaveRevision,
    };
    setCloudSyncState({ pending: true });

    // Preserve an existing offline backoff window. New edits replace the
    // payload but do not cause an aggressive retry loop.
    if (cloudSync.status === 'error' && cloudRetryTimer) {
      return { success: true, queued: true };
    }
    clearTimer(cloudSaveTimer);
    cloudSaveTimer = null;
    if (!cloudSaveInFlight) {
      cloudSaveTimer = window.setTimeout(() => { void attemptCloudSave(); }, 800);
    }
    return { success: true, queued: true };
  }

  async function syncLatestNow() {
    clearTimer(cloudSaveTimer);
    clearTimer(cloudRetryTimer);
    cloudSaveTimer = null;
    cloudRetryTimer = null;
    cloudSync.retryCount = 0;

    if (cloudSaveInFlight) {
      try { await cloudSaveInFlight; } catch {}
    }
    if (!latestCloudSave) {
      return cloudSync.status === 'error'
        ? { success: false, error: cloudSync.lastError || 'Cloud save failed' }
        : { success: true };
    }
    return attemptCloudSave();
  }

  async function withReadyClient() {
    const supabaseClient = await readyPromise;
    if (!supabaseClient) {
      throw new Error(initializationError || 'Cloud backup is not configured');
    }
    return supabaseClient;
  }

  async function initialize() {
    try {
      if (!window.supabase?.createClient) {
        throw new Error('Supabase web library is unavailable');
      }

      const response = await fetch('web-config.json', { credentials: 'same-origin' });
      if (!response.ok) throw new Error(`Web cloud config returned HTTP ${response.status}`);
      const loadedConfig = await response.json();
      const url = String(loadedConfig?.supabaseUrl || '').trim();
      const publishableKey = String(loadedConfig?.supabasePublishableKey || '').trim();
      if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url)) {
        throw new Error('Web cloud URL is invalid');
      }
      if (!/^sb_publishable_[A-Za-z0-9_-]{20,}$/.test(publishableKey)) {
        throw new Error('Web publishable key is invalid');
      }
      config = {
        supabaseUrl: url,
        supabasePublishableKey: publishableKey,
        redirectUrl: /^https?:\/\//i.test(String(loadedConfig.redirectUrl || ''))
          ? String(loadedConfig.redirectUrl)
          : '',
      };

      client = window.supabase.createClient(config.supabaseUrl, config.supabasePublishableKey, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
          flowType: 'pkce',
        },
      });

      try {
        const { data, error } = await client.auth.getSession();
        if (error) throw error;
        currentSession = data?.session || null;
      } catch (error) {
        // Authentication being temporarily unavailable must never block the
        // local-first app. The client remains configured for a later retry.
        initializationError = String(error?.message || 'Could not restore cloud session');
        currentSession = null;
      }

      client.auth.onAuthStateChange((event, session) => {
        const previousUserId = currentUserId();
        currentSession = session || null;
        const nextUserId = currentUserId();
        if (previousUserId !== nextUserId) {
          void resetCloudQueue();
          emitAuth({
            success: true,
            event,
            user: publicUser(currentSession?.user),
          });
          return;
        }

        // Supabase emits these during normal bootstrap/token maintenance.
        // Forwarding them would race bootstrapApp or reopen migration.
        if (event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED') return;
        if (event === 'SIGNED_IN') return;
        if (event !== 'SIGNED_OUT') return;
        emitAuth({
          success: true,
          event,
          user: publicUser(currentSession?.user),
        });
      });

      initializationError = '';
      return client;
    } catch (error) {
      initializationError = String(error?.message || 'Cloud backup is unavailable');
      client = null;
      currentSession = null;
      return null;
    }
  }

  const bridge = {
    isElectron: false,
    isWebBridge: true,

    async authStatus() {
      const supabaseClient = await readyPromise;
      if (!supabaseClient) {
        return {
          success: true,
          configured: false,
          user: null,
          justSignedIn: false,
          error: initializationError,
        };
      }
      const previousUserId = currentUserId();
      try {
        const { data, error } = await supabaseClient.auth.getSession();
        if (error) throw error;
        currentSession = data?.session || null;
      } catch {}
      const nextUserId = currentUserId();
      if (previousUserId !== nextUserId) {
        await resetCloudQueue();
        emitAuth({
          success: true,
          event: nextUserId ? 'SIGNED_IN' : 'SIGNED_OUT',
          user: publicUser(currentSession?.user),
        });
      }
      const user = publicUser(currentSession?.user);
      return {
        success: true,
        configured: true,
        user,
        justSignedIn: !!user && oauthPending(),
      };
    },

    async signInWithGoogle() {
      try {
        const supabaseClient = await withReadyClient();
        const redirectTo = config?.redirectUrl || new URL('./', window.location.href).href;
        markOAuthPending();
        const { data, error } = await supabaseClient.auth.signInWithOAuth({
          provider: 'google',
          options: { redirectTo, skipBrowserRedirect: true },
        });
        if (error) throw error;
        if (!data?.url) throw new Error('No Google authorization URL was returned');
        window.location.assign(data.url);
        return { success: true, configured: true };
      } catch (error) {
        clearOAuthPending();
        return {
          success: false,
          configured: !!client,
          error: String(error?.message || 'Could not start Google sign-in'),
        };
      }
    },

    completeAuthMigration() {
      clearOAuthPending();
      return Promise.resolve({ success: true });
    },

    async signOut(expectedUserId) {
      if (!expectedUserMatches(expectedUserId)) {
        return { success: false, stale: true, error: 'Auth session changed before sign-out' };
      }
      const userId = currentUserId();
      writesBlocked = true;
      let warning = '';
      try {
        await resetCloudQueue();
        if (!expectedUserMatches(expectedUserId)) {
          return { success: false, stale: true, error: 'Auth session changed before sign-out' };
        }
        const supabaseClient = await readyPromise;
        if (!expectedUserMatches(expectedUserId)) {
          return { success: false, stale: true, error: 'Auth session changed before sign-out' };
        }
        if (supabaseClient) {
          const { error } = await supabaseClient.auth.signOut({ scope: 'local' });
          if (currentUserId() && currentUserId() !== userId) {
            return { success: false, stale: true, error: 'Auth session changed during sign-out' };
          }
          if (error) warning = error.message;
        }
      } catch (error) {
        warning = String(error?.message || 'Could not finish local sign-out');
      } finally {
        if (currentUserId() === userId || !currentUserId()) {
          currentSession = null;
          clearOAuthPending();
        }
        writesBlocked = false;
      }
      return { success: true, warning };
    },

    async cloudLoad(expectedUserId = '') {
      try {
        const supabaseClient = await withReadyClient();
        const userId = currentUserId();
        if (!userId) throw new Error('Not signed in');
        if (expectedUserId && userId !== expectedUserId) {
          throw new Error('Auth session changed before cloud load');
        }
        const { data, error } = await supabaseClient
          .from(USER_STATES_TABLE)
          .select('state, updated_at')
          .eq('user_id', userId)
          .maybeSingle();
        if (error) throw error;
        if (currentUserId() !== userId) {
          return {
            success: false,
            stale: true,
            data: null,
            error: 'Auth session changed during cloud load',
          };
        }
        if (data?.state) {
          lastCloudSignature = cloudStateSignature(data.state);
          setCloudSyncState({
            status: 'synced',
            lastError: '',
            lastSyncedAt: data.updated_at || '',
            retryCount: 0,
            pending: false,
          });
        } else {
          lastCloudSignature = '';
          setCloudSyncState({
            status: 'idle',
            lastError: '',
            lastSyncedAt: '',
            retryCount: 0,
            pending: false,
          });
        }
        return {
          success: true,
          data: data?.state || null,
          updatedAt: data?.updated_at || null,
        };
      } catch (error) {
        return {
          success: false,
          data: null,
          error: String(error?.message || 'Could not load cloud data'),
        };
      }
    },

    async cloudSave(data, expectedUserId = '') {
      await readyPromise;
      if (expectedUserId && currentUserId() !== expectedUserId) {
        return { success: false, stale: true, error: 'Auth session changed before cloud save' };
      }
      const queued = queueCloudSave(data, expectedUserId);
      if (!queued.success || queued.localOnly) {
        return queued.localOnly
          ? { success: false, error: 'Not signed in' }
          : queued;
      }
      const result = await syncLatestNow();
      if (expectedUserId && currentUserId() !== expectedUserId) {
        return { success: false, stale: true, error: 'Auth session changed during cloud save' };
      }
      return result;
    },

    async saveData(data, expectedUserId) {
      await readyPromise;
      return queueCloudSave(data, expectedUserId);
    },

    async getCloudSyncStatus() {
      await readyPromise;
      return { success: true, ...cloudSync };
    },

    async retryCloudSync() {
      await readyPromise;
      if (!client || !currentUserId()) return { success: false, error: 'Not signed in' };
      if (!latestCloudSave) return { success: true, status: cloudSync.status };
      clearTimer(cloudRetryTimer);
      cloudRetryTimer = null;
      cloudSync.retryCount = 0;
      void attemptCloudSave();
      return { success: true };
    },

    onCloudSyncStatus(callback) {
      if (typeof callback !== 'function') return () => {};
      cloudSyncListeners.add(callback);
      return () => cloudSyncListeners.delete(callback);
    },

    onAuthChanged(callback) {
      if (typeof callback !== 'function') return () => {};
      authListeners.add(callback);
      return () => authListeners.delete(callback);
    },

    async clearData(expectedUserId) {
      const userId = currentUserId();
      if (!expectedUserMatches(expectedUserId)) {
        return { success: false, stale: true, error: 'Auth session changed before data reset' };
      }
      writesBlocked = true;
      try {
        // Dropping the queue needs no client, so do it first. A guest reset must
        // never depend on Supabase being configured, reachable, or online.
        await resetCloudQueue();
        if (!userId) return { success: true };
        const supabaseClient = await withReadyClient();
        if (!expectedUserMatches(expectedUserId)) {
          return { success: false, stale: true, error: 'Auth session changed before data reset' };
        }
        const { error } = await supabaseClient
          .from(USER_STATES_TABLE)
          .delete()
          .eq('user_id', userId);
        if (error) throw error;
        return { success: true };
      } catch (error) {
        return { success: false, error: String(error?.message || 'Could not clear cloud data') };
      } finally {
        writesBlocked = false;
      }
    },

    async deleteAccount(confirmation, expectedUserId) {
      if (confirmation !== 'DELETE') {
        return { success: false, error: 'Type DELETE to confirm account deletion' };
      }
      if (accountDeletionInProgress) {
        return { success: false, error: 'Account deletion is already in progress' };
      }
      const userId = currentUserId();
      if (!userId) return { success: false, error: 'Not signed in' };
      if (!expectedUserId || userId !== expectedUserId) {
        return { success: false, stale: true, error: 'Auth session changed before account deletion' };
      }
      accountDeletionInProgress = true;
      writesBlocked = true;
      try {
        const supabaseClient = await withReadyClient();
        await resetCloudQueue();
        if (currentUserId() !== userId) {
          throw new Error('Auth session changed before account deletion');
        }
        const { error } = await supabaseClient.rpc('delete_user', { expected_user_id: userId });
        if (error) throw error;

        let warning = '';
        if (currentUserId() === userId) {
          try {
            const signOutResult = await supabaseClient.auth.signOut({ scope: 'local' });
            if (signOutResult.error) warning = signOutResult.error.message;
          } catch (error) {
            warning = String(error?.message || 'Local session cleanup failed');
          }
          if (currentUserId() === userId) currentSession = null;
          clearOAuthPending();
        }
        return { success: true, deletedUserId: userId, warning };
      } catch (error) {
        return { success: false, error: String(error?.message || 'Could not delete account') };
      } finally {
        writesBlocked = false;
        accountDeletionInProgress = false;
      }
    },
  };

  // Install synchronously so app.js sees the bridge even while configuration,
  // session restoration, or PKCE exchange is still in progress.
  window.electron = Object.freeze(bridge);
  readyPromise = initialize();
})();

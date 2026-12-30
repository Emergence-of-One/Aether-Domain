import { DestroyRef, Injectable, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { initializeApp, type FirebaseApp } from 'firebase/app';
import {
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
  type AppCheck
} from 'firebase/app-check';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type Auth,
  type User
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  documentId,
  getCountFromServer,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  increment,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  startAfter,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type DocumentReference,
  type Firestore,
  type QueryConstraint,
  type Unsubscribe,
  type UpdateData
} from 'firebase/firestore';
import firebaseConfig from '../../../firebase-applet-config.json';
import {
  AuditCommit,
  AuditHistorySession,
  AuditSession,
  LighthouseCategory
} from '../models/audit.model';
import {
  WebhookConfig,
  WebhookDeliveryStatus,
  WebhookEventType,
  WebhookProvider
} from '../models/webhook.model';

export interface AuditPageCursor {
  clientTimestamp: number;
  id: string;
}

export interface CommitPageCursor {
  orderIndex: number;
  id: string;
}

export interface PaginatedAuditsResult {
  items: AuditHistorySession[];
  hasMore: boolean;
  nextCursor: AuditPageCursor | null;
}

export interface PaginatedCommitsResult {
  commits: AuditCommit[];
  hasMore: boolean;
  nextCursor: CommitPageCursor | null;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write'
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const VALID_CATEGORIES: ReadonlyArray<Exclude<LighthouseCategory, 'all'>> = [
  'performance',
  'accessibility',
  'best-practices',
  'seo',
  'security'
];

export const WORKSPACE_SCOPES = ['https://www.googleapis.com/auth/drive.readonly'] as const;

const FIRESTORE_DATABASE_ID =
  (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId ||
  'ai-studio-3cc0fe3b-1eb4-4450-b0f8-530e12745fb4';
const STATIC_RECAPTCHA_SITE_KEY =
  (firebaseConfig as { recaptchaSiteKey?: string }).recaptchaSiteKey?.trim() || '';

const app: FirebaseApp = initializeApp(firebaseConfig);
export const db: Firestore = getFirestore(app, FIRESTORE_DATABASE_ID);
export const auth: Auth = getAuth(app);

function sanitizeId(raw: string | undefined | null, fallbackPrefix = 'item'): string {
  const cleaned = (raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 128);
  if (cleaned && VALID_ID_REGEX.test(cleaned)) {
    return cleaned;
  }
  return `${fallbackPrefix}-${Date.now()}`.slice(0, 128);
}

function clampStr(raw: string | undefined | null, maxLen: number, fallback = ''): string {
  const s = typeof raw === 'string' ? raw : fallback;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function clampNonEmpty(raw: string | undefined | null, maxLen: number, fallback: string): string {
  const trimmed = (typeof raw === 'string' ? raw : '').trim();
  const value = trimmed || fallback;
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function clampInt(raw: number | undefined | null, min: number, max: number, fallback = 0): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.trunc(raw) : fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeCategory(raw: string | undefined | null): Exclude<LighthouseCategory, 'all'> {
  if (raw && (VALID_CATEGORIES as readonly string[]).includes(raw)) {
    return raw as Exclude<LighthouseCategory, 'all'>;
  }
  return 'best-practices';
}

@Injectable({
  providedIn: 'root'
})
export class FirebaseService {
  private readonly destroyRef = inject(DestroyRef);
  private readonly platformId = inject(PLATFORM_ID);
  private authUnsub: Unsubscribe | null = null;
  private appCheckInstance: AppCheck | null = null;
  private appCheckInitPromise: Promise<void> | null = null;
  private readonly knownCloudAuditIds = new Set<string>();

  readonly user = signal<User | null>(null);
  readonly authReady = signal<boolean>(false);
  readonly isSigningIn = signal<boolean>(false);
  readonly authError = signal<string | null>(null);
  readonly appCheckConfigured = signal<boolean>(Boolean(STATIC_RECAPTCHA_SITE_KEY));
  readonly appCheckError = signal<string | null>(null);
  readonly cloudSyncStatus = signal<'idle' | 'syncing' | 'synced' | 'error'>('idle');
  readonly cloudSyncError = signal<string | null>(null);
  readonly quotaExceededUrl = signal<string | null>(null);
  readonly cloudTotalAuditsCount = signal<number | null>(null);
  readonly isLoadingMoreAudits = signal<boolean>(false);
  readonly isLoadingMoreCommits = signal<boolean>(false);
  /** In-memory only Google Workspace OAuth access token (never persisted to localStorage/sessionStorage). */
  readonly driveAccessToken = signal<string | null>(null);

  constructor() {
    if (isPlatformBrowser(this.platformId)) {
      void this.initAppCheck().then(() => this.testConnection());
      this.authUnsub = onAuthStateChanged(auth, (firebaseUser) => {
        this.user.set(firebaseUser);
        this.authReady.set(true);
        if (!firebaseUser) {
          this.driveAccessToken.set(null);
          this.cloudSyncStatus.set('idle');
          this.cloudSyncError.set(null);
          this.cloudTotalAuditsCount.set(null);
          this.knownCloudAuditIds.clear();
        }
      });
    } else {
      this.authReady.set(true);
    }

    this.destroyRef.onDestroy(() => {
      if (this.authUnsub) {
        this.authUnsub();
        this.authUnsub = null;
      }
    });
  }

  initAppCheck(): Promise<void> {
    if (!isPlatformBrowser(this.platformId)) {
      return Promise.resolve();
    }
    if (this.appCheckInitPromise) {
      return this.appCheckInitPromise;
    }

    this.appCheckInitPromise = (async () => {
      let siteKey = STATIC_RECAPTCHA_SITE_KEY;

      if (!siteKey) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3500);
        try {
          const resp = await fetch('/api/config', {
            cache: 'no-store',
            signal: controller.signal
          });
          if (resp.ok) {
            const data = (await resp.json()) as {
              appCheck?: { siteKey?: string; configured?: boolean };
            };
            const runtimeKey =
              typeof data?.appCheck?.siteKey === 'string' ? data.appCheck.siteKey.trim() : '';
            if (runtimeKey) {
              siteKey = runtimeKey;
            }
          }
        } catch {
          // Proceed cleanly if /api/config is unreachable during offline/test render
        } finally {
          clearTimeout(timer);
        }
      }

      if (!siteKey) {
        this.appCheckConfigured.set(false);
        return;
      }

      if (!this.appCheckInstance) {
        try {
          this.appCheckInstance = initializeAppCheck(app, {
            provider: new ReCaptchaEnterpriseProvider(siteKey),
            isTokenAutoRefreshEnabled: true
          });
          this.appCheckConfigured.set(true);
          this.appCheckError.set(null);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Degrade gracefully without throwing or blocking sign-in
          this.appCheckConfigured.set(false);
          this.appCheckError.set(msg);
        }
      }
    })();

    return this.appCheckInitPromise;
  }

  async testFirestoreConnection(): Promise<{ ok: boolean; latencyMs: number; status: string; error?: string }> {
    const start = Date.now();
    try {
      const user = this.user();
      if (user) {
        await getDoc(doc(db, 'users', user.uid));
        return { ok: true, latencyMs: Math.max(1, Date.now() - start), status: 'Connected (Authenticated read verified)' };
      }
      await getDocFromServer(doc(db, 'test', 'connection'));
      return { ok: true, latencyMs: Math.max(1, Date.now() - start), status: 'Connected (Public ping verified)' };
    } catch (err: unknown) {
      const latencyMs = Math.max(1, Date.now() - start);
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('insufficient permissions') || msg.includes('PERMISSION_DENIED')) {
        return { ok: true, latencyMs, status: 'Connected (Online · Rules active)' };
      }
      if (msg.includes('client is offline')) {
        return { ok: false, latencyMs, status: 'Offline', error: 'Firestore client is offline.' };
      }
      return { ok: false, latencyMs, status: 'Error', error: msg };
    }
  }

  private async testConnection(): Promise<void> {
    try {
      await getDocFromServer(doc(db, 'test', 'connection'));
    } catch (error) {
      if (error instanceof Error && error.message.includes('the client is offline')) {
        console.warn('Firestore notice: client is offline or starting up.');
      }
    }
  }

  handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const errInfo: FirestoreErrorInfo = {
      error: rawMsg,
      authInfo: {
        userId: auth.currentUser?.uid,
        email: auth.currentUser?.email,
        emailVerified: auth.currentUser?.emailVerified,
        isAnonymous: auth.currentUser?.isAnonymous,
        tenantId: auth.currentUser?.tenantId,
        providerInfo:
          auth.currentUser?.providerData?.map((provider) => ({
            providerId: provider.providerId,
            email: provider.email
          })) || []
      },
      operationType,
      path
    };

    this.cloudSyncStatus.set('error');
    if (rawMsg.includes('Free daily ') && rawMsg.includes('(free tier database)')) {
      const upgradeUrl = `https://console.firebase.google.com/project/${firebaseConfig.projectId}/firestore/databases/${FIRESTORE_DATABASE_ID}/data?openUpgradeDialog=true`;
      this.quotaExceededUrl.set(upgradeUrl);
      const isWriteQuota = rawMsg.includes('write units');
      this.cloudSyncError.set(
        isWriteQuota
          ? 'Daily Firestore free-tier write quota exceeded. Quota resets tomorrow (midnight Pacific) or upgrade your Firebase database plan.'
          : 'Daily Firestore free-tier quota exceeded. Quota resets tomorrow (midnight Pacific) or upgrade your Firebase database plan.'
      );
    } else if (rawMsg.includes('Quota exceeded')) {
      this.cloudSyncError.set('Firestore daily quota exceeded. Cloud sync will resume after daily reset.');
    } else {
      this.cloudSyncError.set(rawMsg);
    }

    console.error('Firestore Error: ', JSON.stringify(errInfo));
    throw new Error(JSON.stringify(errInfo));
  }

  async signInWithGoogle(includeDriveScope = false): Promise<User | null> {
    this.isSigningIn.set(true);
    this.authError.set(null);
    try {
      await this.initAppCheck();
      const provider = new GoogleAuthProvider();
      if (includeDriveScope) {
        for (const scope of WORKSPACE_SCOPES) {
          provider.addScope(scope);
        }
      }
      provider.setCustomParameters({ prompt: 'select_account' });
      const cred = await signInWithPopup(auth, provider);
      const oauthCred = GoogleAuthProvider.credentialFromResult(cred);
      if (oauthCred?.accessToken) {
        this.driveAccessToken.set(oauthCred.accessToken);
      }
      return cred.user;
    } catch (err: unknown) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code: unknown }).code)
          : '';
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        return null;
      }
      if (code === 'auth/popup-blocked') {
        this.authError.set('Pop-up blocked by browser. Allow pop-ups for this site and try again.');
      } else if (code === 'auth/internal-error') {
        if (this.appCheckConfigured()) {
          const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
          this.authError.set(
            `Google Sign-In failed with a Firebase Auth / App Check error on project "${firebaseConfig.projectId}". Check that App Check is registered for this project with a reCAPTCHA Enterprise site key from "${firebaseConfig.projectId}" (and "${host}" allowed), or temporarily unenforce App Check on Firebase Auth.`
          );
        } else {
          this.authError.set(
            `Google Sign-In encountered an internal Firebase Auth error on project "${firebaseConfig.projectId}". Confirm this domain is listed under Firebase Authentication → Settings → Authorized domains.`
          );
        }
      } else if (code === 'auth/unauthorized-domain') {
        this.authError.set(
          `This domain is not authorized for Firebase Auth in project "${firebaseConfig.projectId}". Add it under Authentication > Settings > Authorized domains.`
        );
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        this.authError.set(msg);
      }
      return null;
    } finally {
      this.isSigningIn.set(false);
    }
  }

  async connectGoogleDrive(): Promise<string | null> {
    await this.signInWithGoogle(true);
    return this.driveAccessToken();
  }

  clearDriveAccessToken(): void {
    this.driveAccessToken.set(null);
  }

  async getIdToken(forceRefresh = false): Promise<string | null> {
    const current = auth.currentUser;
    if (!current) return null;
    try {
      return await current.getIdToken(forceRefresh);
    } catch {
      return null;
    }
  }

  async signOutUser(): Promise<void> {
    this.authError.set(null);
    try {
      await signOut(auth);
      this.driveAccessToken.set(null);
      this.cloudSyncStatus.set('idle');
      this.cloudSyncError.set(null);
      this.cloudTotalAuditsCount.set(null);
      this.knownCloudAuditIds.clear();
    } catch (err) {
      console.error('Sign out error:', err);
    }
  }

  async syncUserProfile(
    firebaseUser: User,
    theme: 'light' | 'dark',
    soundEnabled: boolean
  ): Promise<{ theme?: 'light' | 'dark'; soundEnabled?: boolean } | null> {
    if (!firebaseUser.emailVerified || !firebaseUser.email) return null;
    const uid = sanitizeId(firebaseUser.uid, 'user');
    const path = `users/${uid}`;
    const userRef = doc(db, 'users', uid);

    try {
      const snap = await getDoc(userRef);
      if (!snap.exists()) {
        await setDoc(userRef, {
          uid,
          email: clampNonEmpty(firebaseUser.email, 320, 'user@example.com'),
          displayName: clampStr(firebaseUser.displayName, 120, 'Fresnel User'),
          photoURL: clampStr(firebaseUser.photoURL, 500, ''),
          theme,
          soundEnabled: Boolean(soundEnabled),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
        return null;
      }

      const existing = snap.data() as Record<string, unknown>;
      const remoteTheme =
        existing['theme'] === 'light' || existing['theme'] === 'dark'
          ? (existing['theme'] as 'light' | 'dark')
          : theme;
      const remoteSound =
        typeof existing['soundEnabled'] === 'boolean'
          ? (existing['soundEnabled'] as boolean)
          : soundEnabled;

      const nextDisplayName = clampStr(firebaseUser.displayName, 120, 'Fresnel User');
      const nextPhotoUrl = clampStr(firebaseUser.photoURL, 500, '');
      const profileUpdates: UpdateData<DocumentData> = {
        updatedAt: serverTimestamp()
      };
      let hasProfileDelta = false;
      if (existing['displayName'] !== nextDisplayName) {
        profileUpdates['displayName'] = nextDisplayName;
        hasProfileDelta = true;
      }
      if (existing['photoURL'] !== nextPhotoUrl) {
        profileUpdates['photoURL'] = nextPhotoUrl;
        hasProfileDelta = true;
      }

      if (hasProfileDelta) {
        await updateDoc(userRef, profileUpdates);
      }

      return { theme: remoteTheme, soundEnabled: remoteSound };
    } catch (error) {
      this.handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  async updateUserPreferences(
    uidRaw: string,
    prefs: { theme?: 'light' | 'dark'; soundEnabled?: boolean }
  ): Promise<void> {
    const uid = sanitizeId(uidRaw, 'user');
    const path = `users/${uid}`;
    const payload: UpdateData<DocumentData> = {
      updatedAt: serverTimestamp()
    };
    if (prefs.theme === 'light' || prefs.theme === 'dark') {
      payload['theme'] = prefs.theme;
    }
    if (typeof prefs.soundEnabled === 'boolean') {
      payload['soundEnabled'] = prefs.soundEnabled;
    }
    try {
      await updateDoc(doc(db, 'users', uid), payload);
    } catch (error) {
      this.handleFirestoreError(error, OperationType.UPDATE, path);
    }
  }

  async fetchUserAuditsCount(
    uidRaw: string,
    phaseFilter: 'all' | 'static' | 'lhr' = 'all'
  ): Promise<number> {
    const uid = sanitizeId(uidRaw, 'user');
    const path = `users/${uid}/audits`;
    try {
      const constraints: QueryConstraint[] = [where('ownerUid', '==', uid)];
      if (phaseFilter === 'static' || phaseFilter === 'lhr') {
        constraints.push(where('runPhase', '==', phaseFilter));
      }
      const snap = await getCountFromServer(query(collection(db, 'users', uid, 'audits'), ...constraints));
      const total = snap.data().count;
      if (phaseFilter === 'all') {
        this.cloudTotalAuditsCount.set(total);
      }
      return total;
    } catch (error) {
      this.handleFirestoreError(error, OperationType.LIST, path);
    }
  }

  async fetchUserAuditsPage(
    uidRaw: string,
    options?: {
      pageSize?: number;
      phaseFilter?: 'all' | 'static' | 'lhr';
      cursor?: AuditPageCursor | null;
    }
  ): Promise<PaginatedAuditsResult> {
    const uid = sanitizeId(uidRaw, 'user');
    const path = `users/${uid}/audits`;
    const pageSize = clampInt(options?.pageSize ?? 10, 1, 25, 10);
    const phaseFilter = options?.phaseFilter ?? 'all';
    const cursor = options?.cursor ?? null;

    const constraints: QueryConstraint[] = [where('ownerUid', '==', uid)];
    if (phaseFilter === 'static' || phaseFilter === 'lhr') {
      constraints.push(where('runPhase', '==', phaseFilter));
    }
    constraints.push(orderBy('clientTimestamp', 'desc'), orderBy(documentId(), 'desc'));
    if (cursor) {
      constraints.push(startAfter(cursor.clientTimestamp, cursor.id));
    }
    constraints.push(limit(pageSize + 1));

    this.cloudSyncStatus.set('syncing');
    if (cursor) {
      this.isLoadingMoreAudits.set(true);
    }

    try {
      const snap = await getDocs(query(collection(db, 'users', uid, 'audits'), ...constraints));
      const hasMore = snap.docs.length > pageSize;
      const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
      const items = pageDocs.map((d) => {
        this.knownCloudAuditIds.add(d.id);
        return this.mapFirestoreDocToHistorySummary(d.id, d.data());
      });

      const lastItem = items[items.length - 1];
      const nextCursor: AuditPageCursor | null =
        hasMore && lastItem
          ? { clientTimestamp: lastItem.timestamp, id: lastItem.id }
          : null;

      this.cloudSyncStatus.set('synced');
      this.cloudSyncError.set(null);
      return { items, hasMore, nextCursor };
    } catch (error) {
      this.handleFirestoreError(error, OperationType.LIST, path);
    } finally {
      this.isLoadingMoreAudits.set(false);
    }
  }

  private buildAuditDocData(uid: string, item: AuditHistorySession) {
    const auditId = sanitizeId(item.id, 'fresnel');
    const commits = (item.session?.commits ?? []).slice(0, 50);
    const totalCommits = clampInt(item.totalCommits ?? commits.length, 0, 50, commits.length);
    const selectedCommitIds = Array.from(
      new Set(
        (item.selectedCommitIds ?? commits.map((c) => c.id))
          .slice(0, 50)
          .map((id) => sanitizeId(id, 'commit'))
      )
    ).slice(0, totalCommits);

    const rawBreakdown = item.categoryBreakdown ?? {};
    const categoryBreakdown = {
      performance: clampInt(rawBreakdown['performance'], 0, 50, 0),
      accessibility: clampInt(rawBreakdown['accessibility'], 0, 50, 0),
      'best-practices': clampInt(rawBreakdown['best-practices'], 0, 50, 0),
      seo: clampInt(rawBreakdown['seo'], 0, 50, 0),
      security: clampInt(rawBreakdown['security'], 0, 50, 0)
    };

    const mutableFields = {
      repoFullName: clampNonEmpty(item.repoFullName, 200, 'fresnel-sandbox/lumina-web-app'),
      repoUrl: clampStr(item.repoUrl, 500, ''),
      branch: clampNonEmpty(item.session?.branch, 120, 'main'),
      mode: item.mode === 'demo' ? 'demo' : 'live',
      runPhase: item.runPhase === 'lhr' ? 'lhr' : 'static',
      totalCommits,
      selectedCount: clampInt(selectedCommitIds.length, 0, totalCommits, selectedCommitIds.length),
      selectedCommitIds,
      categoryBreakdown,
      prBranch: clampStr(item.prResult?.headBranch, 200, ''),
      prTitle: clampStr(item.prResult?.title, 300, ''),
      savedAtIso: clampNonEmpty(item.savedAt, 64, new Date().toISOString())
    };
    const clientTimestamp = clampInt(item.timestamp, 0, Number.MAX_SAFE_INTEGER, Date.now());

    return { auditId, commits, mutableFields, clientTimestamp };
  }

  private stageAuditCreateInBatch(
    batch: ReturnType<typeof writeBatch>,
    uid: string,
    auditId: string,
    commits: AuditCommit[],
    mutableFields: ReturnType<FirebaseService['buildAuditDocData']>['mutableFields'],
    clientTimestamp: number
  ): void {
    const auditRef = doc(db, 'users', uid, 'audits', auditId);
    batch.set(auditRef, {
      id: auditId,
      ownerUid: uid,
      ...mutableFields,
      clientTimestamp,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });

    const seenCommitIds = new Set<string>();
    for (let idx = 0; idx < commits.length; idx++) {
      const c = commits[idx];
      let commitId = sanitizeId(c.id, `commit-${idx + 1}`);
      if (seenCommitIds.has(commitId)) {
        commitId = sanitizeId(`${commitId}-${idx + 1}`, `commit-${idx + 1}`);
      }
      seenCommitIds.add(commitId);
      const commitRef = doc(db, 'users', uid, 'audits', auditId, 'commits', commitId);
      const safeFiles = (c.files ?? [])
        .slice(0, 25)
        .map((f) => clampStr(f, 260, 'src/index.ts'))
        .filter((f) => f.length > 0);

      batch.set(commitRef, {
        id: commitId,
        auditId,
        ownerUid: uid,
        orderIndex: clampInt(idx, 0, 50, 0),
        sha: clampNonEmpty(c.sha, 64, '0000000').padEnd(4, '0'),
        fullSha: clampNonEmpty(c.fullSha || c.sha, 80, '0000000000000000').padEnd(4, '0'),
        category: normalizeCategory(c.category),
        categoryLabel: clampNonEmpty(c.categoryLabel, 80, 'Best practices'),
        ruleId: clampNonEmpty(c.ruleId, 128, 'audit-rule'),
        title: clampNonEmpty(c.title, 300, 'Code optimization commit'),
        commitMessage: clampNonEmpty(c.commitMessage || c.title, 500, 'chore: apply fix'),
        summary: clampStr(c.summary, 2000, ''),
        files: safeFiles,
        additions: clampInt(c.additions, 0, 50000, 0),
        deletions: clampInt(c.deletions, 0, 50000, 0),
        author: clampNonEmpty(c.author, 160, 'Fresnel <fresnel@noreplies.github.com>'),
        date: clampNonEmpty(c.date, 80, new Date().toUTCString()),
        body: clampStr(c.body, 4000, ''),
        diff: clampStr(c.diff, 65000, ''),
        securityContext: clampStr(c.securityContext, 80, ''),
        securityPattern: clampStr(c.securityPattern, 120, ''),
        lhrAreaImproved: clampStr(c.lhrAreaImproved, 300, ''),
        lhrTargetSelector: clampStr(c.lhrTargetSelector, 500, ''),
        createdAt: serverTimestamp()
      });
    }
  }

  async saveAuditToCloud(
    uidRaw: string,
    item: AuditHistorySession,
    options?: { skipIfExists?: boolean }
  ): Promise<boolean> {
    const uid = sanitizeId(uidRaw, 'user');
    const { auditId, commits, mutableFields, clientTimestamp } = this.buildAuditDocData(uid, item);
    const auditPath = `users/${uid}/audits/${auditId}`;
    const auditRef = doc(db, 'users', uid, 'audits', auditId);

    if (options?.skipIfExists && this.knownCloudAuditIds.has(auditId)) {
      return false;
    }

    this.cloudSyncStatus.set('syncing');
    try {
      let alreadyExists = this.knownCloudAuditIds.has(auditId);
      if (!alreadyExists) {
        const existingSnap = await getDoc(auditRef);
        alreadyExists = existingSnap.exists();
      }

      if (alreadyExists) {
        this.knownCloudAuditIds.add(auditId);
        if (options?.skipIfExists) {
          this.cloudSyncStatus.set('synced');
          this.cloudSyncError.set(null);
          return false;
        }
        await updateDoc(auditRef, {
          ...mutableFields,
          updatedAt: serverTimestamp()
        });
      } else {
        const batch = writeBatch(db);
        this.stageAuditCreateInBatch(batch, uid, auditId, commits, mutableFields, clientTimestamp);
        await batch.commit();
        this.knownCloudAuditIds.add(auditId);
        this.cloudTotalAuditsCount.update((c) => (typeof c === 'number' ? c + 1 : c));
      }
      this.cloudSyncStatus.set('synced');
      this.cloudSyncError.set(null);
      return true;
    } catch (error) {
      this.handleFirestoreError(error, OperationType.WRITE, auditPath);
    }
  }

  async saveAuditsBatchToCloud(
    uidRaw: string,
    items: AuditHistorySession[]
  ): Promise<string[]> {
    const uid = sanitizeId(uidRaw, 'user');
    const path = `users/${uid}/audits`;
    const MAX_BATCH_OPS = 450;

    const prepared = items
      .filter((item) => (item.session?.commits?.length ?? 0) > 0)
      .map((item) => this.buildAuditDocData(uid, item))
      .filter((entry, idx, arr) => arr.findIndex((other) => other.auditId === entry.auditId) === idx)
      .filter((entry) => !this.knownCloudAuditIds.has(entry.auditId));

    if (prepared.length === 0) return [];

    this.cloudSyncStatus.set('syncing');
    try {
      const snaps = await Promise.all(
        prepared.map((entry) => getDoc(doc(db, 'users', uid, 'audits', entry.auditId)))
      );

      const newEntries = prepared.filter((entry, idx) => {
        if (snaps[idx].exists()) {
          this.knownCloudAuditIds.add(entry.auditId);
          return false;
        }
        return true;
      });

      if (newEntries.length === 0) {
        this.cloudSyncStatus.set('synced');
        this.cloudSyncError.set(null);
        return prepared.map((e) => e.auditId);
      }

      let batch = writeBatch(db);
      let opsInBatch = 0;

      for (const entry of newEntries) {
        const entryOps = 1 + entry.commits.length;
        if (opsInBatch > 0 && opsInBatch + entryOps > MAX_BATCH_OPS) {
          await batch.commit();
          batch = writeBatch(db);
          opsInBatch = 0;
        }
        this.stageAuditCreateInBatch(
          batch,
          uid,
          entry.auditId,
          entry.commits,
          entry.mutableFields,
          entry.clientTimestamp
        );
        opsInBatch += entryOps;
      }

      if (opsInBatch > 0) {
        await batch.commit();
      }

      for (const entry of newEntries) {
        this.knownCloudAuditIds.add(entry.auditId);
      }
      this.cloudTotalAuditsCount.update((c) =>
        typeof c === 'number' ? c + newEntries.length : c
      );
      this.cloudSyncStatus.set('synced');
      this.cloudSyncError.set(null);
      return prepared.map((e) => e.auditId);
    } catch (error) {
      this.handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  async updateAuditPrInCloud(
    uidRaw: string,
    auditIdRaw: string,
    selectedIds: string[],
    prBranch: string,
    prTitle: string,
    totalCommits?: number
  ): Promise<void> {
    const uid = sanitizeId(uidRaw, 'user');
    const auditId = sanitizeId(auditIdRaw, 'fresnel');
    const auditPath = `users/${uid}/audits/${auditId}`;
    const maxAllowed = typeof totalCommits === 'number' ? clampInt(totalCommits, 0, 50, 50) : 50;
    const safeIds = Array.from(
      new Set(selectedIds.slice(0, maxAllowed).map((id) => sanitizeId(id, 'commit')))
    );

    try {
      await updateDoc(doc(db, 'users', uid, 'audits', auditId), {
        selectedCommitIds: safeIds,
        selectedCount: clampInt(safeIds.length, 0, maxAllowed, 0),
        prBranch: clampStr(prBranch, 200, ''),
        prTitle: clampStr(prTitle, 300, ''),
        updatedAt: serverTimestamp()
      });
    } catch (error) {
      this.handleFirestoreError(error, OperationType.UPDATE, auditPath);
    }
  }

  async updateAuditSelectionInCloud(
    uidRaw: string,
    auditIdRaw: string,
    selectedIds: string[],
    totalCommits?: number
  ): Promise<void> {
    const uid = sanitizeId(uidRaw, 'user');
    const auditId = sanitizeId(auditIdRaw, 'fresnel');
    const auditPath = `users/${uid}/audits/${auditId}`;
    const maxAllowed = typeof totalCommits === 'number' ? clampInt(totalCommits, 0, 50, 50) : 50;
    const safeIds = Array.from(
      new Set(selectedIds.slice(0, maxAllowed).map((id) => sanitizeId(id, 'commit')))
    );

    try {
      await updateDoc(doc(db, 'users', uid, 'audits', auditId), {
        selectedCommitIds: safeIds,
        selectedCount: clampInt(safeIds.length, 0, maxAllowed, 0),
        updatedAt: serverTimestamp()
      });
    } catch (error) {
      this.handleFirestoreError(error, OperationType.UPDATE, auditPath);
    }
  }

  async fetchAuditCommitsPage(
    uidRaw: string,
    auditIdRaw: string,
    options?: {
      pageSize?: number;
      cursor?: CommitPageCursor | null;
    }
  ): Promise<PaginatedCommitsResult> {
    const uid = sanitizeId(uidRaw, 'user');
    const auditId = sanitizeId(auditIdRaw, 'fresnel');
    const path = `users/${uid}/audits/${auditId}/commits`;
    const pageSize = clampInt(options?.pageSize ?? 15, 1, 25, 15);
    const cursor = options?.cursor ?? null;

    const constraints: QueryConstraint[] = [
      where('ownerUid', '==', uid),
      where('auditId', '==', auditId),
      orderBy('orderIndex', 'asc'),
      orderBy(documentId(), 'asc')
    ];
    if (cursor) {
      constraints.push(startAfter(cursor.orderIndex, cursor.id));
    }
    constraints.push(limit(pageSize + 1));

    if (cursor) {
      this.isLoadingMoreCommits.set(true);
    }

    try {
      const snap = await getDocs(
        query(collection(db, 'users', uid, 'audits', auditId, 'commits'), ...constraints)
      );
      const hasMore = snap.docs.length > pageSize;
      const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
      const commits = pageDocs.map((d) => this.mapFirestoreDocToCommit(d.id, d.data()));
      const lastDoc = pageDocs[pageDocs.length - 1];
      const nextCursor: CommitPageCursor | null =
        hasMore && lastDoc
          ? {
              orderIndex: clampInt((lastDoc.data()['orderIndex'] as number) ?? 0, 0, 50, 0),
              id: lastDoc.id
            }
          : null;

      return { commits, hasMore, nextCursor };
    } catch (error) {
      this.handleFirestoreError(error, OperationType.LIST, path);
    } finally {
      this.isLoadingMoreCommits.set(false);
    }
  }

  async deleteAuditFromCloud(uidRaw: string, auditIdRaw: string): Promise<void> {
    const uid = sanitizeId(uidRaw, 'user');
    const auditId = sanitizeId(auditIdRaw, 'fresnel');
    const auditPath = `users/${uid}/audits/${auditId}`;

    try {
      const commitsSnap = await getDocs(
        query(
          collection(db, 'users', uid, 'audits', auditId, 'commits'),
          where('ownerUid', '==', uid),
          where('auditId', '==', auditId),
          limit(50)
        )
      );
      const batch = writeBatch(db);
      for (const cDoc of commitsSnap.docs) {
        batch.delete(cDoc.ref);
      }
      batch.delete(doc(db, 'users', uid, 'audits', auditId));
      await batch.commit();
      this.knownCloudAuditIds.delete(auditId);
      this.cloudTotalAuditsCount.update((c) => (typeof c === 'number' ? Math.max(0, c - 1) : c));
    } catch (error) {
      this.handleFirestoreError(error, OperationType.DELETE, auditPath);
    }
  }

  async clearAllCloudAudits(uidRaw: string): Promise<void> {
    const uid = sanitizeId(uidRaw, 'user');
    const path = `users/${uid}/audits`;
    const MAX_BATCH_OPS = 450;

    try {
      while (true) {
        const auditsSnap = await getDocs(
          query(
            collection(db, 'users', uid, 'audits'),
            where('ownerUid', '==', uid),
            limit(50)
          )
        );
        if (auditsSnap.empty) break;

        const commitSnaps = await Promise.all(
          auditsSnap.docs.map((aDoc) =>
            getDocs(
              query(
                collection(db, 'users', uid, 'audits', aDoc.id, 'commits'),
                where('ownerUid', '==', uid),
                where('auditId', '==', aDoc.id),
                limit(50)
              )
            )
          )
        );

        const refsToDelete: DocumentReference[] = [];
        for (let i = 0; i < auditsSnap.docs.length; i++) {
          for (const cDoc of commitSnaps[i].docs) {
            refsToDelete.push(cDoc.ref);
          }
          refsToDelete.push(auditsSnap.docs[i].ref);
        }

        for (let offset = 0; offset < refsToDelete.length; offset += MAX_BATCH_OPS) {
          const chunk = refsToDelete.slice(offset, offset + MAX_BATCH_OPS);
          const batch = writeBatch(db);
          for (const ref of chunk) {
            batch.delete(ref);
          }
          await batch.commit();
        }

        if (auditsSnap.docs.length < 50) break;
      }

      this.knownCloudAuditIds.clear();
      this.cloudTotalAuditsCount.set(0);
    } catch (error) {
      this.handleFirestoreError(error, OperationType.DELETE, path);
    }
  }

  private mapFirestoreDocToCommit(docId: string, data: DocumentData): AuditCommit {
    const commit: AuditCommit = {
      id: typeof data['id'] === 'string' ? data['id'] : docId,
      sha: typeof data['sha'] === 'string' ? data['sha'] : '0000000',
      fullSha: typeof data['fullSha'] === 'string' ? data['fullSha'] : '0000000',
      category: normalizeCategory(typeof data['category'] === 'string' ? data['category'] : null),
      categoryLabel: typeof data['categoryLabel'] === 'string' ? data['categoryLabel'] : 'Best practices',
      ruleId: typeof data['ruleId'] === 'string' ? data['ruleId'] : 'audit-rule',
      title: typeof data['title'] === 'string' ? data['title'] : 'Code fix',
      commitMessage: typeof data['commitMessage'] === 'string' ? data['commitMessage'] : 'chore: apply fix',
      summary: typeof data['summary'] === 'string' ? data['summary'] : '',
      files: Array.isArray(data['files']) ? data['files'].filter((f): f is string => typeof f === 'string') : [],
      additions: typeof data['additions'] === 'number' ? data['additions'] : 0,
      deletions: typeof data['deletions'] === 'number' ? data['deletions'] : 0,
      author: typeof data['author'] === 'string' ? data['author'] : 'Fresnel',
      date: typeof data['date'] === 'string' ? data['date'] : '',
      body: typeof data['body'] === 'string' ? data['body'] : '',
      diff: typeof data['diff'] === 'string' ? data['diff'] : ''
    };
    if (typeof data['securityContext'] === 'string' && data['securityContext']) {
      commit.securityContext = data['securityContext'];
    }
    if (typeof data['securityPattern'] === 'string' && data['securityPattern']) {
      commit.securityPattern = data['securityPattern'];
    }
    if (typeof data['lhrAreaImproved'] === 'string' && data['lhrAreaImproved']) {
      commit.lhrAreaImproved = data['lhrAreaImproved'];
    }
    if (typeof data['lhrTargetSelector'] === 'string' && data['lhrTargetSelector']) {
      commit.lhrTargetSelector = data['lhrTargetSelector'];
    }
    return commit;
  }

  private mapFirestoreDocToHistorySummary(docId: string, data: DocumentData): AuditHistorySession {
    const id = typeof data['id'] === 'string' ? data['id'] : docId;
    const repoFullName =
      typeof data['repoFullName'] === 'string' ? data['repoFullName'] : 'fresnel-sandbox/lumina-web-app';
    const repoUrl = typeof data['repoUrl'] === 'string' ? data['repoUrl'] : '';
    const branch = typeof data['branch'] === 'string' ? data['branch'] : 'main';
    const mode = data['mode'] === 'demo' ? 'demo' : 'live';
    const runPhase = data['runPhase'] === 'lhr' ? 'lhr' : 'static';
    const totalCommits = typeof data['totalCommits'] === 'number' ? data['totalCommits'] : 0;
    const selectedCommitIds = Array.isArray(data['selectedCommitIds'])
      ? data['selectedCommitIds'].filter((x): x is string => typeof x === 'string')
      : [];
    const selectedCount =
      typeof data['selectedCount'] === 'number' ? data['selectedCount'] : selectedCommitIds.length;
    const rawBreakdown =
      data['categoryBreakdown'] && typeof data['categoryBreakdown'] === 'object'
        ? (data['categoryBreakdown'] as Record<string, unknown>)
        : {};
    const categoryBreakdown: Record<string, number> = {};
    for (const cat of VALID_CATEGORIES) {
      const v = rawBreakdown[cat];
      if (typeof v === 'number' && v > 0) {
        categoryBreakdown[cat] = v;
      }
    }

    const parts = repoFullName.split('/');
    const owner = parts[0] || 'fresnel';
    const repo = parts[1] || repoFullName;

    const sessionStub: AuditSession = {
      id,
      interactionId: id,
      mode,
      runPhase,
      status: 'completed',
      progressPercent: 100,
      repo: {
        owner,
        repo,
        fullName: repoFullName,
        url: repoUrl
      },
      branch,
      categories: Object.keys(categoryBreakdown),
      currentStep: {
        index: 1,
        phase: 'Completed',
        category: 'summary',
        headline: 'Synced from Firestore',
        narrative: 'Audit report synced from cloud storage.'
      },
      steps: [],
      totalSteps: 1,
      commits: [],
      totalCommits,
      pr: null
    };

    const prBranch = typeof data['prBranch'] === 'string' ? data['prBranch'] : '';
    const prTitle = typeof data['prTitle'] === 'string' ? data['prTitle'] : '';

    return {
      id,
      savedAt: typeof data['savedAtIso'] === 'string' ? data['savedAtIso'] : new Date().toISOString(),
      timestamp: typeof data['clientTimestamp'] === 'number' ? data['clientTimestamp'] : Date.now(),
      repoFullName,
      repoUrl,
      mode,
      runPhase,
      totalCommits,
      selectedCount,
      categoryBreakdown,
      session: sessionStub,
      selectedCommitIds,
      prResult: prBranch
        ? {
            number: 1,
            mode,
            runPhase,
            title: prTitle || `Fresnel fixes (${repoFullName})`,
            url: repoUrl,
            repoUrl,
            repoFullName,
            baseBranch: branch,
            headBranch: prBranch,
            createdAt: typeof data['savedAtIso'] === 'string' ? data['savedAtIso'] : new Date().toISOString(),
            selectedCommits: [],
            totalAdditions: 0,
            totalDeletions: 0,
            filesTouched: []
          }
        : null
    };
  }

  // =========================================================================
  // CI/CD WEBHOOK CONFIGURATIONS (/users/{uid}/webhooks/{webhookId})
  // =========================================================================

  private normalizeWebhookProvider(raw: unknown): WebhookProvider {
    const valid: ReadonlyArray<WebhookProvider> = [
      'generic',
      'github-actions',
      'gitlab-ci',
      'slack',
      'discord'
    ];
    return typeof raw === 'string' && (valid as readonly string[]).includes(raw)
      ? (raw as WebhookProvider)
      : 'generic';
  }

  private normalizeWebhookEvents(raw: unknown): WebhookEventType[] {
    const valid: ReadonlyArray<WebhookEventType> = [
      'audit.completed',
      'lhr.completed',
      'pr.created'
    ];
    if (!Array.isArray(raw)) return ['audit.completed'];
    const filtered = Array.from(
      new Set(
        raw.filter(
          (e): e is WebhookEventType =>
            typeof e === 'string' && (valid as readonly string[]).includes(e)
        )
      )
    ).slice(0, 3);
    return filtered.length > 0 ? filtered : ['audit.completed'];
  }

  private normalizeWebhookUrl(raw: string): string {
    const trimmed = clampStr(raw.trim(), 500, '');
    if (!/^https:\/\/[^\s]+$/.test(trimmed)) {
      throw new Error('Webhook URL must start with https:// and contain no spaces.');
    }
    if (/^https:\/\/[^/]*@/.test(trimmed)) {
      throw new Error('Webhook URLs cannot contain embedded credentials.');
    }
    let host = '';
    try {
      host = new URL(trimmed).hostname.toLowerCase();
    } catch {
      throw new Error('Enter a valid HTTPS webhook URL.');
    }
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.localhost') ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      host === '169.254.169.254'
    ) {
      throw new Error('Private, loopback, or local hostnames are not allowed.');
    }
    return trimmed;
  }

  async fetchUserWebhooks(uidRaw: string): Promise<WebhookConfig[]> {
    const uid = sanitizeId(uidRaw, 'user');
    const path = `users/${uid}/webhooks`;
    try {
      const snap = await getDocs(
        query(
          collection(db, 'users', uid, 'webhooks'),
          where('ownerUid', '==', uid),
          orderBy('clientTimestamp', 'desc'),
          orderBy(documentId(), 'desc'),
          limit(25)
        )
      );
      return snap.docs.map((d) => {
        const data = d.data();
        const statusRaw = data['lastDeliveryStatus'];
        const status: WebhookDeliveryStatus =
          statusRaw === 'success' || statusRaw === 'failed' ? statusRaw : 'none';
        return {
          id: typeof data['id'] === 'string' ? data['id'] : d.id,
          ownerUid: uid,
          name: clampNonEmpty(data['name'] as string | undefined, 80, 'CI/CD Webhook'),
          url: clampStr(data['url'] as string | undefined, 500, ''),
          provider: this.normalizeWebhookProvider(data['provider']),
          enabled: Boolean(data['enabled']),
          events: this.normalizeWebhookEvents(data['events']),
          signingEnabled: Boolean(data['signingEnabled']),
          repoFilter: clampStr(data['repoFilter'] as string | undefined, 200, ''),
          lastDeliveryStatus: status,
          lastDeliveryCode: clampInt(data['lastDeliveryCode'] as number | undefined, 0, 599, 0),
          lastDeliveryAtIso: clampStr(data['lastDeliveryAtIso'] as string | undefined, 64, ''),
          lastDeliveryError: clampStr(data['lastDeliveryError'] as string | undefined, 240, ''),
          deliveryCount: clampInt(data['deliveryCount'] as number | undefined, 0, 1000000, 0),
          clientTimestamp: clampInt(
            data['clientTimestamp'] as number | undefined,
            0,
            Number.MAX_SAFE_INTEGER,
            Date.now()
          )
        };
      });
    } catch (error) {
      this.handleFirestoreError(error, OperationType.LIST, path);
    }
  }

  async saveWebhookToCloud(
    uidRaw: string,
    config: Omit<WebhookConfig, 'ownerUid' | 'id'> & { id?: string },
    isExisting: boolean
  ): Promise<WebhookConfig> {
    const uid = sanitizeId(uidRaw, 'user');
    const webhookId = sanitizeId(config.id || `wh-${Date.now()}`, 'wh');
    const path = `users/${uid}/webhooks/${webhookId}`;
    const ref = doc(db, 'users', uid, 'webhooks', webhookId);

    const safeUrl = this.normalizeWebhookUrl(config.url);
    const normalized: WebhookConfig = {
      id: webhookId,
      ownerUid: uid,
      name: clampNonEmpty(config.name, 80, 'CI/CD Webhook'),
      url: safeUrl,
      provider: this.normalizeWebhookProvider(config.provider),
      enabled: Boolean(config.enabled),
      events: this.normalizeWebhookEvents(config.events),
      signingEnabled: Boolean(config.signingEnabled),
      repoFilter: clampStr(config.repoFilter.trim(), 200, ''),
      lastDeliveryStatus:
        config.lastDeliveryStatus === 'success' || config.lastDeliveryStatus === 'failed'
          ? config.lastDeliveryStatus
          : 'none',
      lastDeliveryCode: clampInt(config.lastDeliveryCode, 0, 599, 0),
      lastDeliveryAtIso: clampStr(config.lastDeliveryAtIso, 64, ''),
      lastDeliveryError: clampStr(config.lastDeliveryError, 240, ''),
      deliveryCount: clampInt(config.deliveryCount, 0, 1000000, 0),
      clientTimestamp: clampInt(config.clientTimestamp, 0, Number.MAX_SAFE_INTEGER, Date.now())
    };

    try {
      if (isExisting) {
        await updateDoc(ref, {
          name: normalized.name,
          url: normalized.url,
          provider: normalized.provider,
          enabled: normalized.enabled,
          events: normalized.events,
          signingEnabled: normalized.signingEnabled,
          repoFilter: normalized.repoFilter,
          updatedAt: serverTimestamp()
        });
      } else {
        await setDoc(ref, {
          ...normalized,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
      }
      this.cloudSyncStatus.set('synced');
      this.cloudSyncError.set(null);
      return normalized;
    } catch (error) {
      this.handleFirestoreError(error, isExisting ? OperationType.UPDATE : OperationType.CREATE, path);
    }
  }

  async toggleWebhookEnabledInCloud(
    uidRaw: string,
    webhookIdRaw: string,
    enabled: boolean
  ): Promise<void> {
    const uid = sanitizeId(uidRaw, 'user');
    const webhookId = sanitizeId(webhookIdRaw, 'wh');
    const path = `users/${uid}/webhooks/${webhookId}`;
    try {
      await updateDoc(doc(db, 'users', uid, 'webhooks', webhookId), {
        enabled: Boolean(enabled),
        updatedAt: serverTimestamp()
      });
    } catch (error) {
      this.handleFirestoreError(error, OperationType.UPDATE, path);
    }
  }

  async recordWebhookDeliveryInCloud(
    uidRaw: string,
    webhookIdRaw: string,
    delivery: {
      status: WebhookDeliveryStatus;
      statusCode: number;
      atIso: string;
      error: string;
    }
  ): Promise<void> {
    const uid = sanitizeId(uidRaw, 'user');
    const webhookId = sanitizeId(webhookIdRaw, 'wh');
    const path = `users/${uid}/webhooks/${webhookId}`;
    try {
      await updateDoc(doc(db, 'users', uid, 'webhooks', webhookId), {
        lastDeliveryStatus: delivery.status,
        lastDeliveryCode: clampInt(delivery.statusCode, 0, 599, 0),
        lastDeliveryAtIso: clampStr(delivery.atIso, 64, ''),
        lastDeliveryError: clampStr(delivery.error, 240, ''),
        deliveryCount: increment(1),
        updatedAt: serverTimestamp()
      });
    } catch (error) {
      this.handleFirestoreError(error, OperationType.UPDATE, path);
    }
  }

  async deleteWebhookFromCloud(uidRaw: string, webhookIdRaw: string): Promise<void> {
    const uid = sanitizeId(uidRaw, 'user');
    const webhookId = sanitizeId(webhookIdRaw, 'wh');
    const path = `users/${uid}/webhooks/${webhookId}`;
    try {
      await deleteDoc(doc(db, 'users', uid, 'webhooks', webhookId));
    } catch (error) {
      this.handleFirestoreError(error, OperationType.DELETE, path);
    }
  }
}

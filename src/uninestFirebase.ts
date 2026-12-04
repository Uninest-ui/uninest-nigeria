import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  where,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  increment,
  serverTimestamp,
  type Unsubscribe,
} from 'firebase/firestore';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  auth,
  db,
  OperationType,
  handleFirestoreError,
  signInWithGoogle,
  signInWithEmailPassword,
  signInCustomerAnonymously,
  getAnonAuthBlockReason,
  checkAnonymousAuthEnabled,
  signOutGoogle,
  testConnection,
  type AnonAuthBlockReason,
} from './firebase';
import blueprint from '../firebase-blueprint.json';

type EntityMap = typeof blueprint.entities;

function strMax<K extends keyof EntityMap>(entity: K, prop: string, fallback: number): number {
  const props = blueprint.entities[entity]?.properties as Record<string, { maxLength?: number }> | undefined;
  return props?.[prop]?.maxLength ?? fallback;
}

function clampStr(val: unknown, maxLen: number, fallback = ''): string {
  const raw = val === null || val === undefined ? '' : String(val).trim();
  const s = raw.length > 0 ? raw : String(fallback).trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function clampMinStr(val: unknown, minLen: number, maxLen: number, fallback: string): string {
  const s = clampStr(val, maxLen, fallback);
  if (s.length >= minLen) return s;
  const fb = String(fallback).trim();
  return fb.length > maxLen ? fb.slice(0, maxLen) : fb;
}

function sanitizeMediaUrl(val: unknown): string {
  const s = val === null || val === undefined ? '' : String(val).trim();
  if (!s || s.startsWith('/images/')) return '';
  return s;
}

function clampMediaStr(val: unknown, maxLen = 250000): string {
  const s = sanitizeMediaUrl(val);
  if (!s) return '';
  return s.length > maxLen ? '' : s;
}

function sanitizeId(val: unknown, maxLen = 128): string {
  const cleaned = String(val ?? '')
    .replace(/[^a-zA-Z0-9_\-]/g, '_')
    .slice(0, maxLen);
  return cleaned || `id_${Date.now()}`;
}

function posNum(val: unknown, fallback = 1): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegNum(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function splitTenPercentFee(amount: unknown, explicitShare?: unknown): { total: number; partnerShare: number; adminCommission: number } {
  const total = posNum(amount, 1);
  const rawShare = Number(explicitShare);
  const partnerShare = Number.isFinite(rawShare) && rawShare > 0 && rawShare <= total
    ? Math.round(rawShare)
    : Math.round(total / 1.10);
  const adminCommission = Math.max(0, total - partnerShare);
  return { total, partnerShare, adminCommission };
}

async function sha256Hex(input: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const bytes = new TextEncoder().encode(input);
    const hashBuf = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Deterministic fallback if subtle is unavailable in insecure context
  let h1 = 0xdeadbeef ^ input.length;
  let h2 = 0x41c6ce57 ^ input.length;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(16, '0');
}

export interface PartnerSessionInfo {
  uid: string;
  accountId: string;
  role: string;
  helperId?: string;
  authKey?: string;
}

export interface UniNestCloudSnapshot {
  connected: boolean;
  authReady: boolean;
  user: {
    uid: string;
    email: string;
    displayName: string;
    emailVerified: boolean;
    isAdmin: boolean;
  } | null;
  partnerSession: PartnerSessionInfo | null;
  vendors: Record<string, any>[];
  products: Record<string, any>[];
  projectHelpers: Record<string, any>[];
  helperContacts: Record<string, Record<string, any>>;
  helperReviews: Record<string, Record<string, any>[]>;
  scouts: Record<string, any>[];
  scoutContacts: Record<string, Record<string, any>>;
  scoutReviews: Record<string, Record<string, any>[]>;
  scoutLedgers: Record<string, Record<string, any>[]>;
  orders: Record<string, any>[];
  featuredRequests: Record<string, any>[];
  withdrawals: Record<string, any>[];
  helperUnlocks: Record<string, any>[];
  scoutUnlocks: Record<string, any>[];
  scoutBookings: Record<string, any>[];
  partnerAccounts: Record<string, any>[];
  serviceSubmissions: Record<string, any>[];
  vendorAdminBalance: number;
  scoutAdminBalance: number;
  helperAdminBalance: number;
  earningsResetChecked: boolean;
  earningsResetReady: boolean;
  anonAuthBlockReason: AnonAuthBlockReason;
}

class UniNestFirebaseEngine {
  private unsubs: Unsubscribe[] = [];
  private authUnsubs: Unsubscribe[] = [];
  private subscribers = new Set<(snap: UniNestCloudSnapshot) => void>();
  private seededThisSession = false;
  private seedAttempts = 0;

  public snapshot: UniNestCloudSnapshot = {
    connected: false,
    authReady: false,
    user: null,
    partnerSession: null,
    vendors: [],
    products: [],
    projectHelpers: [],
    helperContacts: {},
    helperReviews: {},
    scouts: [],
    scoutContacts: {},
    scoutReviews: {},
    scoutLedgers: {},
    orders: [],
    featuredRequests: [],
    withdrawals: [],
    helperUnlocks: [],
    scoutUnlocks: [],
    scoutBookings: [],
    partnerAccounts: [],
    serviceSubmissions: [],
    vendorAdminBalance: 0,
    scoutAdminBalance: 0,
    helperAdminBalance: 0,
    earningsResetChecked: false,
    earningsResetReady: false,
    anonAuthBlockReason: null,
  };

  private emit() {
    this.subscribers.forEach((cb) => {
      try {
        cb(this.snapshot);
      } catch (err) {
        console.error('UniNestFirebase subscriber error:', err);
      }
    });
  }

  public subscribe(cb: (snap: UniNestCloudSnapshot) => void): () => void {
    this.subscribers.add(cb);
    cb(this.snapshot);
    return () => this.subscribers.delete(cb);
  }

  public async init() {
    this.attachPublicListeners();
    void testConnection().then((ok) => {
      if (ok && !this.snapshot.connected) {
        this.snapshot.connected = true;
        this.emit();
      }
    });
    onAuthStateChanged(auth, async (fbUser: User | null) => {
      this.clearAuthListeners();
      if (!fbUser) {
        this.snapshot.user = null;
        this.snapshot.partnerSession = null;
        this.snapshot.helperContacts = {};
        this.snapshot.scoutContacts = {};
        this.snapshot.orders = [];
        this.snapshot.featuredRequests = [];
        this.snapshot.withdrawals = [];
        this.snapshot.helperUnlocks = [];
        this.snapshot.scoutUnlocks = [];
        this.snapshot.scoutBookings = [];
        this.snapshot.partnerAccounts = [];
        this.snapshot.serviceSubmissions = [];
        this.snapshot.earningsResetChecked = false;
        this.snapshot.earningsResetReady = false;
        this.snapshot.authReady = true;
        this.emit();
        return;
      }

      const isAdmin = await this.checkIsAdmin(fbUser);
      this.snapshot.user = {
        uid: fbUser.uid,
        email: fbUser.email || '',
        displayName: fbUser.displayName || fbUser.email || 'UniNest User',
        emailVerified: Boolean(fbUser.emailVerified),
        isAdmin,
      };
      this.snapshot.partnerSession = await this.readPartnerSession(fbUser.uid);
      this.snapshot.authReady = true;
      this.attachAuthenticatedListeners(fbUser.uid, isAdmin);
      if (this.snapshot.partnerSession && !isAdmin) {
        const ps = this.snapshot.partnerSession;
        if (['vendor_admin', 'scout_admin', 'project_helper_admin'].includes(ps.role)) {
          void this.hydrateDeptAdminAccounts(ps.role);
        } else if (ps.accountId) {
          void this.fetchPartnerAccount(ps.accountId);
        }
      }
      this.emit();
    });
  }

  private async readPartnerSession(uid: string): Promise<PartnerSessionInfo | null> {
    try {
      const snap = await getDoc(doc(db, 'partner_sessions', uid));
      if (!snap.exists()) return null;
      const d = snap.data() || {};
      if (!d.accountId || !d.role) return null;
      return {
        uid: String(d.uid || uid),
        accountId: String(d.accountId),
        role: String(d.role),
        helperId: d.helperId ? String(d.helperId) : '',
        authKey: d.authKey ? String(d.authKey) : '',
      };
    } catch {
      return null;
    }
  }

  private async checkIsAdmin(fbUser: User): Promise<boolean> {
    const emailLower = (fbUser.email || '').toLowerCase();
    const isPasswordProvider = fbUser.providerData?.some((p) => p.providerId === 'password');
    if ((emailLower === 'amaechihellis@gmail.com' || emailLower === 'gospelamaechi18@gmail.com') && (fbUser.emailVerified || isPasswordProvider)) {
      return true;
    }
    try {
      const adminDoc = await getDoc(doc(db, 'admins', fbUser.uid));
      return adminDoc.exists();
    } catch {
      return false;
    }
  }

  private clearAuthListeners() {
    this.authUnsubs.forEach((u) => u());
    this.authUnsubs = [];
  }

  private attachPublicListeners() {
    this.unsubs.forEach((u) => u());
    this.unsubs = [];

    this.unsubs.push(
      onSnapshot(
        collection(db, 'vendors'),
        (snap) => {
          this.snapshot.connected = true;
          this.snapshot.vendors = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
          if (this.snapshot.partnerSession?.role === 'vendor_admin' && !this.snapshot.user?.isAdmin) {
            void this.hydrateDeptAdminAccounts('vendor_admin');
          }
          this.emit();
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'vendors')
      )
    );

    this.unsubs.push(
      onSnapshot(
        collection(db, 'products'),
        (snap) => {
          this.snapshot.connected = true;
          this.snapshot.products = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
          this.emit();
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'products')
      )
    );

    this.unsubs.push(
      onSnapshot(
        collection(db, 'project_helpers'),
        (snap) => {
          const list = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
          this.snapshot.projectHelpers = list;
          list.forEach((h) => this.listenReviews('helper', h.id));
          if (this.snapshot.partnerSession?.role === 'project_helper_admin' && !this.snapshot.user?.isAdmin) {
            void this.hydrateDeptAdminAccounts('project_helper_admin');
          }
          this.emit();
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'project_helpers')
      )
    );

    this.unsubs.push(
      onSnapshot(
        collection(db, 'scouts'),
        (snap) => {
          const list = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
          this.snapshot.scouts = list;
          list.forEach((s) => this.listenReviews('scout', s.id));
          if (this.snapshot.partnerSession?.role === 'scout_admin' && !this.snapshot.user?.isAdmin) {
            void this.hydrateDeptAdminAccounts('scout_admin');
          }
          this.emit();
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'scouts')
      )
    );
  }

  private reviewListening = new Set<string>();
  private listenReviews(kind: 'helper' | 'scout', targetId: string) {
    const key = `${kind}:${targetId}`;
    if (this.reviewListening.has(key)) return;
    this.reviewListening.add(key);

    const parentCol = kind === 'helper' ? 'project_helpers' : 'scouts';
    const path = `${parentCol}/${targetId}/reviews`;
    this.unsubs.push(
      onSnapshot(
        collection(db, parentCol, targetId, 'reviews'),
        (snap) => {
          const revs = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
          if (kind === 'helper') {
            this.snapshot.helperReviews[targetId] = revs;
          } else {
            this.snapshot.scoutReviews[targetId] = revs;
          }
          this.emit();
        },
        (err) => handleFirestoreError(err, OperationType.LIST, path)
      )
    );
  }

  private attachAuthenticatedListeners(uid: string, isAdmin: boolean) {
    // Platform Stats Summary
    this.authUnsubs.push(
      onSnapshot(
        doc(db, 'platform_stats', 'summary'),
        (snap) => {
          if (snap.exists()) {
            const d = snap.data();
            this.snapshot.vendorAdminBalance = Number(d.vendorAdminBalance || 0);
            this.snapshot.scoutAdminBalance = Number(d.scoutAdminBalance || 0);
            this.snapshot.helperAdminBalance = Number(d.helperAdminBalance || 0);
            this.emit();
          }
        },
        (err) => handleFirestoreError(err, OperationType.GET, 'platform_stats/summary')
      )
    );

    // One-time cloud earnings clean marker
    this.authUnsubs.push(
      onSnapshot(
        doc(db, 'platform_stats', 'earnings_reset_20261203'),
        (snap) => {
          this.snapshot.earningsResetChecked = true;
          this.snapshot.earningsResetReady = snap.exists();
          this.emit();
        },
        () => {
          this.snapshot.earningsResetChecked = true;
          this.emit();
        }
      )
    );

    // Orders (Admins see all; buyers see their own; linked vendors see theirs)
    if (isAdmin) {
      this.authUnsubs.push(
        onSnapshot(
          collection(db, 'orders'),
          (snap) => {
            this.snapshot.orders = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
            this.emit();
          },
          (err) => handleFirestoreError(err, OperationType.LIST, 'orders')
        )
      );
    } else {
      let buyerOrders: Record<string, any>[] = [];
      let vendorOrders: Record<string, any>[] = [];
      const mergeOrders = () => {
        const map = new Map<string, Record<string, any>>();
        [...buyerOrders, ...vendorOrders].forEach((o) => map.set(o.id, o));
        this.snapshot.orders = Array.from(map.values());
        this.emit();
      };
      this.authUnsubs.push(
        onSnapshot(
          query(collection(db, 'orders'), where('buyerUid', '==', uid)),
          (snap) => {
            buyerOrders = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
            mergeOrders();
          },
          (err) => handleFirestoreError(err, OperationType.LIST, 'orders')
        )
      );
      this.authUnsubs.push(
        onSnapshot(
          query(collection(db, 'orders'), where('vendorOwnerUid', '==', uid)),
          (snap) => {
            vendorOrders = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
            mergeOrders();
          },
          (err) => handleFirestoreError(err, OperationType.LIST, 'orders')
        )
      );
    }

    // Featured Requests
    const featQ = isAdmin
      ? collection(db, 'featured_requests')
      : query(collection(db, 'featured_requests'), where('requesterUid', '==', uid));
    this.authUnsubs.push(
      onSnapshot(
        featQ,
        (snap) => {
          this.snapshot.featuredRequests = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
          this.emit();
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'featured_requests')
      )
    );

    // Withdrawals
    const wdQ = isAdmin
      ? collection(db, 'withdrawals')
      : query(collection(db, 'withdrawals'), where('requesterUid', '==', uid));
    this.authUnsubs.push(
      onSnapshot(
        wdQ,
        (snap) => {
          this.snapshot.withdrawals = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
          this.emit();
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'withdrawals')
      )
    );

    // Helper Unlocks (+ auto fetch unlocked private contact!)
    const huQ = isAdmin
      ? collection(db, 'helper_unlocks')
      : query(collection(db, 'helper_unlocks'), where('studentUid', '==', uid));
    this.authUnsubs.push(
      onSnapshot(
        huQ,
        async (snap) => {
          const unlocks = snap.docs.map((d) => ({ ...d.data(), id: d.id })) as Record<string, any>[];
          this.snapshot.helperUnlocks = unlocks;
          for (const u of unlocks) {
            if (u.status === 'confirmed' && u.helperId && !this.snapshot.helperContacts[u.helperId]) {
              await this.fetchPrivateContact('helper', u.helperId);
            }
          }
          this.emit();
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'helper_unlocks')
      )
    );

    // Scout Unlocks (+ auto fetch unlocked private contact!)
    const suQ = isAdmin
      ? collection(db, 'scout_unlocks')
      : query(collection(db, 'scout_unlocks'), where('studentUid', '==', uid));
    this.authUnsubs.push(
      onSnapshot(
        suQ,
        async (snap) => {
          const unlocks = snap.docs.map((d) => ({ ...d.data(), id: d.id })) as Record<string, any>[];
          this.snapshot.scoutUnlocks = unlocks;
          for (const u of unlocks) {
            if (u.status === 'confirmed' && u.scoutId && !this.snapshot.scoutContacts[u.scoutId]) {
              await this.fetchPrivateContact('scout', u.scoutId);
            }
          }
          this.emit();
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'scout_unlocks')
      )
    );

    // Scout Bookings (Admins see all; freshers see own; assigned scouts see theirs)
    if (isAdmin) {
      this.authUnsubs.push(
        onSnapshot(
          collection(db, 'scout_bookings'),
          (snap) => {
            this.snapshot.scoutBookings = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
            this.emit();
          },
          (err) => handleFirestoreError(err, OperationType.LIST, 'scout_bookings')
        )
      );
    } else {
      let fresherBookings: Record<string, any>[] = [];
      let assignedBookings: Record<string, any>[] = [];
      const mergeBookings = () => {
        const map = new Map<string, Record<string, any>>();
        [...fresherBookings, ...assignedBookings].forEach((b) => map.set(b.id, b));
        this.snapshot.scoutBookings = Array.from(map.values());
        this.emit();
      };
      this.authUnsubs.push(
        onSnapshot(
          query(collection(db, 'scout_bookings'), where('fresherUid', '==', uid)),
          (snap) => {
            fresherBookings = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
            mergeBookings();
          },
          (err) => handleFirestoreError(err, OperationType.LIST, 'scout_bookings')
        )
      );
      this.authUnsubs.push(
        onSnapshot(
          query(collection(db, 'scout_bookings'), where('assignedScoutOwnerUid', '==', uid)),
          (snap) => {
            assignedBookings = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
            mergeBookings();
          },
          (err) => handleFirestoreError(err, OperationType.LIST, 'scout_bookings')
        )
      );
    }

    // Partner Accounts
    const paQ = isAdmin
      ? collection(db, 'partner_accounts')
      : query(collection(db, 'partner_accounts'), where('ownerUid', '==', uid));
    this.authUnsubs.push(
      onSnapshot(
        paQ,
        (snap) => {
          this.snapshot.partnerAccounts = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
          this.emit();
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'partner_accounts')
      )
    );

    // Service Submissions
    const subQ = isAdmin
      ? collection(db, 'service_submissions')
      : query(collection(db, 'service_submissions'), where('submitterUid', '==', uid));
    this.authUnsubs.push(
      onSnapshot(
        subQ,
        (snap) => {
          this.snapshot.serviceSubmissions = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
          this.emit();
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'service_submissions')
      )
    );

    if (isAdmin) {
      // Load private contacts & scout ledgers for admin dashboards
      this.snapshot.projectHelpers.forEach((h) => void this.fetchPrivateContact('helper', h.id));
      this.snapshot.scouts.forEach((s) => {
        void this.fetchPrivateContact('scout', s.id);
        this.listenScoutLedger(s.id);
      });
    }
  }

  private ledgerListening = new Set<string>();
  private listenScoutLedger(scoutId: string) {
    if (this.ledgerListening.has(scoutId)) return;
    this.ledgerListening.add(scoutId);
    const path = `scouts/${scoutId}/ledger`;
    this.authUnsubs.push(
      onSnapshot(
        collection(db, 'scouts', scoutId, 'ledger'),
        (snap) => {
          this.snapshot.scoutLedgers[scoutId] = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
          this.emit();
        },
        (err) => handleFirestoreError(err, OperationType.LIST, path)
      )
    );
  }

  public async fetchPrivateContact(kind: 'helper' | 'scout', entityId: string): Promise<Record<string, any> | null> {
    const col = kind === 'helper' ? 'project_helpers' : 'scouts';
    const path = `${col}/${entityId}/private/contact`;
    try {
      const snap = await getDoc(doc(db, col, entityId, 'private', 'contact'));
      if (snap.exists()) {
        const data = snap.data();
        if (kind === 'helper') {
          this.snapshot.helperContacts[entityId] = data;
        } else {
          this.snapshot.scoutContacts[entityId] = data;
        }
        this.emit();
        return data;
      }
    } catch (err) {
      // Expected if user is not yet confirmed for unlock; still report non-permission issues
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('permission') && !msg.includes('PERMISSION_DENIED')) {
        handleFirestoreError(err, OperationType.GET, path);
      }
    }
    return null;
  }

  private async hydrateUserSnapshot(u: User): Promise<void> {
    if (this.snapshot.user && this.snapshot.user.uid === u.uid) return;
    const isAdmin = await this.checkIsAdmin(u);
    this.snapshot.user = {
      uid: u.uid,
      email: u.email || '',
      displayName: u.displayName || u.email || 'UniNest User',
      emailVerified: Boolean(u.emailVerified),
      isAdmin,
    };
    this.snapshot.authReady = true;
    this.emit();
  }

  public getAnonAuthBlockReason(): AnonAuthBlockReason {
    return getAnonAuthBlockReason();
  }

  public async testAnonymousAuthAccess(): Promise<'enabled' | 'admin_disabled' | 'network'> {
    const result = await checkAnonymousAuthEnabled();
    this.snapshot.anonAuthBlockReason = result === 'admin_disabled' ? 'admin_disabled' : result === 'network' ? 'network' : null;
    this.emit();
    return result;
  }

  public async ensureCustomerAuth(): Promise<User | null> {
    if (auth.currentUser) {
      this.snapshot.anonAuthBlockReason = null;
      await this.hydrateUserSnapshot(auth.currentUser);
      return auth.currentUser;
    }
    const u = await signInCustomerAnonymously();
    this.snapshot.anonAuthBlockReason = getAnonAuthBlockReason();
    if (u) {
      await this.hydrateUserSnapshot(u);
    } else {
      this.emit();
    }
    return u;
  }

  public async ensureGoogleAuth(): Promise<User | null> {
    return this.ensureCustomerAuth();
  }

  public async signInPassword(email: string, password: string): Promise<User> {
    this.seedAttempts = 0;
    const u = await signInWithEmailPassword(email, password);
    await this.hydrateUserSnapshot(u);
    return u;
  }

  public async signInGoogle(): Promise<User> {
    this.seedAttempts = 0;
    const u = await signInWithGoogle();
    await this.hydrateUserSnapshot(u);
    return u;
  }

  public async signOutGoogle(): Promise<void> {
    this.seededThisSession = false;
    this.seedAttempts = 0;
    return signOutGoogle();
  }

  // Full Super Admin Sync (Commits parents before children in safe chunked batches, respecting firestore.rules)
  public async syncAllToFirebase(
    siteState: any,
    options: { forceUpdate?: boolean; overwriteZeroBalances?: boolean } = {}
  ): Promise<{
    synced: boolean;
    counts: { vendors: number; products: number; scouts: number; helpers: number; accounts: number; extras: number };
  }> {
    if (!auth.currentUser || !this.snapshot.user?.isAdmin) {
      throw new Error('Super Admin Firebase verification is required before syncing to Firebase.');
    }

    const forceUpdate = Boolean(options.forceUpdate);
    const overwriteZeroBalances = Boolean(options.overwriteZeroBalances);
    type BatchOp = (batch: ReturnType<typeof writeBatch>) => void;
    const commitChunked = async (ops: BatchOp[]) => {
      for (let i = 0; i < ops.length; i += 350) {
        const batch = writeBatch(db);
        ops.slice(i, i + 350).forEach((fn) => fn(batch));
        await batch.commit();
      }
    };

    let stage = 'read_existing_collections';
    try {
      const [
        statsSnap,
        existingVendorsSnap,
        existingProductsSnap,
        existingScoutsSnap,
        existingHelpersSnap,
        existingAccountsSnap,
        existingWithdrawalsSnap,
        existingBookingsSnap,
        existingOrdersSnap,
        existingFeaturedSnap,
        existingSubmissionsSnap,
        existingAuthSnap,
      ] = await Promise.all([
        getDoc(doc(db, 'platform_stats', 'summary')),
        getDocs(collection(db, 'vendors')),
        getDocs(collection(db, 'products')),
        getDocs(collection(db, 'scouts')),
        getDocs(collection(db, 'project_helpers')),
        getDocs(collection(db, 'partner_accounts')),
        getDocs(collection(db, 'withdrawals')),
        getDocs(collection(db, 'scout_bookings')),
        getDocs(collection(db, 'orders')),
        getDocs(collection(db, 'featured_requests')),
        getDocs(collection(db, 'service_submissions')),
        getDocs(collection(db, 'partner_auth')).catch(() => null),
      ]);

      const existingVendorIds = new Set(existingVendorsSnap.docs.map((d) => d.id));
      const existingProductIds = new Set(existingProductsSnap.docs.map((d) => d.id));
      const existingScoutIds = new Set(existingScoutsSnap.docs.map((d) => d.id));
      const existingHelperIds = new Set(existingHelpersSnap.docs.map((d) => d.id));
      const existingAccountMap = new Map(existingAccountsSnap.docs.map((d) => [d.id, d.data()]));
      const existingAuthIds = existingAuthSnap ? new Set(existingAuthSnap.docs.map((d) => d.id)) : null;
      const existingWithdrawalIds = new Set(existingWithdrawalsSnap.docs.map((d) => d.id));
      const existingBookingIds = new Set(existingBookingsSnap.docs.map((d) => d.id));
      const existingOrderIds = new Set(existingOrdersSnap.docs.map((d) => d.id));
      const existingFeaturedIds = new Set(existingFeaturedSnap.docs.map((d) => d.id));
      const existingSubmissionIds = new Set(existingSubmissionsSnap.docs.map((d) => d.id));

      const parentOps: BatchOp[] = [];
      const knownVendorIds = new Set(existingVendorIds);
      const counts = { vendors: 0, products: 0, scouts: 0, helpers: 0, accounts: 0, extras: 0 };

      // 1. Platform Stats Summary
      const localVendorBal = nonNegNum(siteState?.vendorAdminBalance, 0);
      const localScoutBal = nonNegNum(siteState?.scoutAdminBalance, 0);
      const localHelperBal = nonNegNum(siteState?.helperAdminBalance, 0);
      if (!statsSnap.exists()) {
        parentOps.push((batch) => {
          batch.set(doc(db, 'platform_stats', 'summary'), {
            id: 'summary',
            vendorAdminBalance: localVendorBal,
            scoutAdminBalance: localScoutBal,
            helperAdminBalance: localHelperBal,
            totalConfirmedOrders: 0,
            updatedAt: serverTimestamp(),
          });
        });
      } else if (forceUpdate) {
        const curStats = statsSnap.data() || {};
        parentOps.push((batch) => {
          batch.update(doc(db, 'platform_stats', 'summary'), {
            vendorAdminBalance: overwriteZeroBalances ? localVendorBal : Math.max(nonNegNum(curStats.vendorAdminBalance, 0), localVendorBal),
            scoutAdminBalance: overwriteZeroBalances ? localScoutBal : Math.max(nonNegNum(curStats.scoutAdminBalance, 0), localScoutBal),
            helperAdminBalance: overwriteZeroBalances ? localHelperBal : Math.max(nonNegNum(curStats.helperAdminBalance, 0), localHelperBal),
            ...(overwriteZeroBalances ? { totalConfirmedOrders: 0 } : {}),
            updatedAt: serverTimestamp(),
          });
        });
      }

      // 2. Partner Accounts + Auth Lookup + Vendors + Scouts
      stage = 'prepare_partner_accounts';
      const validRoles = new Set(['super_admin', 'vendor_admin', 'scout_admin', 'project_helper_admin', 'vendor', 'project_helper', 'scout']);
      const accountsList = Array.isArray(siteState?.accounts) ? siteState.accounts : [];
      for (const acc of accountsList) {
        if (!validRoles.has(String(acc.role || ''))) continue;
        const accId = sanitizeId(acc.id);
        const existingAcc = existingAccountMap.get(accId);
        const resolvedLogin = acc.role === 'scout_admin' && String(acc.loginName || existingAcc?.loginName || '').trim().toLowerCase() === 'scoutsadmin'
          ? 'scoutadmin'
          : (acc.loginName || existingAcc?.loginName || accId);
        const loginName = clampMinStr(resolvedLogin, 2, 60, 'partner');
        const code = clampMinStr(acc.code || existingAcc?.code || 'CODE-0000', 4, 60, 'CODE-0000');
        const cleanAvatar = clampStr(sanitizeMediaUrl(acc.avatar), 250000);

        if (!existingAcc) {
          parentOps.push((batch) => {
            batch.set(doc(db, 'partner_accounts', accId), {
              id: accId,
              ownerUid: '',
              role: acc.role,
              name: clampMinStr(acc.name, 2, strMax('PartnerAccount', 'name', 120), 'UniNest Partner'),
              loginName,
              code,
              location: clampStr(acc.location || '', 160),
              university: clampStr(acc.university || '', 120),
              helperId: clampStr(acc.helperId || '', 128),
              avatar: cleanAvatar,
              balance: nonNegNum(acc.balance, 0),
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          });
          counts.accounts += 1;
        } else if (forceUpdate) {
          parentOps.push((batch) => {
            batch.update(doc(db, 'partner_accounts', accId), {
              name: clampMinStr(acc.name, 2, strMax('PartnerAccount', 'name', 120), existingAcc.name || 'UniNest Partner'),
              loginName,
              code,
              location: clampStr(acc.location || existingAcc.location || '', 160),
              university: clampStr(acc.university || existingAcc.university || '', 120),
              helperId: clampStr(acc.helperId || existingAcc.helperId || '', 128),
              avatar: cleanAvatar,
              balance: nonNegNum(acc.balance, 0),
              updatedAt: serverTimestamp(),
            });
          });
          counts.accounts += 1;
        }

        const authLogin = String(existingAcc && !forceUpdate ? (existingAcc.loginName || loginName) : loginName).trim().toLowerCase();
        const authCode = String(existingAcc && !forceUpdate ? (existingAcc.code || code) : code).trim();
        const authLogins = acc.role === 'scout_admin'
          ? Array.from(new Set([authLogin, 'scoutadmin', 'scoutsadmin']))
          : [authLogin];
        const newHashPairs = await Promise.all(
          authLogins.map(async (candidateLogin) => ({
            candidateLogin,
            hash: await sha256Hex(`${candidateLogin}:${authCode}`),
          }))
        );
        const newHashSet = new Set(newHashPairs.map((x) => x.hash));

        let missingAuthHash = !existingAcc || forceUpdate;
        if (!missingAuthHash) {
          for (const { hash } of newHashPairs) {
            if (existingAuthIds) {
              if (!existingAuthIds.has(hash)) {
                missingAuthHash = true;
                break;
              }
            } else {
              const authCheck = await getDoc(doc(db, 'partner_auth', hash)).catch(() => null);
              if (!authCheck || !authCheck.exists()) {
                missingAuthHash = true;
                break;
              }
            }
          }
        }

        if (missingAuthHash && authLogin.length >= 2 && authCode.length >= 4) {
          for (const { hash } of newHashPairs) {
            if (!existingAcc || forceUpdate || (existingAuthIds ? !existingAuthIds.has(hash) : true)) {
              parentOps.push((batch) => {
                batch.set(doc(db, 'partner_auth', hash), {
                  id: hash,
                  accountId: accId,
                  role: existingAcc?.role || acc.role,
                  name: clampMinStr(acc.name || existingAcc?.name, 2, 120, 'UniNest Partner'),
                  location: clampStr(acc.location || existingAcc?.location || '', 160),
                  university: clampStr(acc.university || existingAcc?.university || '', 120),
                  helperId: clampStr(acc.helperId || existingAcc?.helperId || '', 128),
                  updatedAt: serverTimestamp(),
                });
              });
            }
          }
          if (forceUpdate && existingAcc && existingAcc.loginName && existingAcc.code) {
            const prevLogin = String(existingAcc.loginName).trim().toLowerCase();
            const prevCode = String(existingAcc.code).trim();
            const prevVariants = acc.role === 'scout_admin'
              ? Array.from(new Set([prevLogin, 'scoutadmin', 'scoutsadmin']))
              : [prevLogin];
            for (const pv of prevVariants) {
              const oldHash = await sha256Hex(`${pv}:${prevCode}`);
              if (!newHashSet.has(oldHash)) {
                parentOps.push((batch) => batch.delete(doc(db, 'partner_auth', oldHash)));
              }
            }
          }
        }

        if (acc.role === 'vendor') {
          knownVendorIds.add(accId);
          if (!existingVendorIds.has(accId)) {
            parentOps.push((batch) => {
              batch.set(doc(db, 'vendors', accId), {
                id: accId,
                ownerUid: '',
                name: clampMinStr(acc.name, 2, 120, 'UniNest Vendor'),
                university: clampMinStr(acc.university || acc.location, 2, 120, 'Nigerian University'),
                location: clampMinStr(acc.location, 2, 160, 'Campus'),
                shopTagline: clampStr(acc.shopTagline || 'Verified UniNest Marketplace vendor shop.', 300),
                avatar: cleanAvatar,
                isFeatured: Boolean(acc.isFeatured),
                featuredPlan: clampStr(acc.featuredPlan || '', 80),
                featuredUntil: clampStr(acc.featuredUntil || '', 60),
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            });
            counts.vendors += 1;
          } else if (forceUpdate) {
            parentOps.push((batch) => {
              batch.update(doc(db, 'vendors', accId), {
                name: clampMinStr(acc.name, 2, 120, 'UniNest Vendor'),
                university: clampMinStr(acc.university || acc.location, 2, 120, 'Nigerian University'),
                location: clampMinStr(acc.location, 2, 160, 'Campus'),
                shopTagline: clampStr(acc.shopTagline || 'Verified UniNest Marketplace vendor shop.', 300),
                avatar: cleanAvatar,
                isFeatured: Boolean(acc.isFeatured),
                featuredPlan: clampStr(acc.featuredPlan || '', 80),
                featuredUntil: clampStr(acc.featuredUntil || '', 60),
                updatedAt: serverTimestamp(),
              });
            });
            counts.vendors += 1;
          }
        }

        if (acc.role === 'scout') {
          const phone = clampMinStr(acc.phone, 6, 40, '+234 903 984 7154');
          const masked = clampMinStr(phone.length >= 8 ? `${phone.slice(0, 8)} ••• ••${phone.slice(-2)}` : '+234 *** ****', 4, 40, '+234 *** ****');
          const sBase = posNum(acc.baseFee, 3000);
          const sPub = posNum(acc.unlockFee, Math.round(sBase * 1.10));

          if (!existingScoutIds.has(accId)) {
            parentOps.push((batch) => {
              batch.set(doc(db, 'scouts', accId), {
                id: accId,
                ownerUid: '',
                name: clampMinStr(acc.name, 2, 120, 'Campus Scout'),
                location: clampMinStr(acc.location, 2, 120, 'UniNest Campus'),
                specialty: clampMinStr(acc.specialty, 2, 200, 'Clearance & Campus Support'),
                photo: cleanAvatar,
                bio: clampStr(acc.bio || 'Verified UniNest Campus Scout.', 600),
                maskedPhone: masked,
                baseFee: sBase,
                unlockFee: sPub,
                jobsCompleted: nonNegNum(acc.jobsCompleted, 0),
                active: acc.active !== false,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            });
            counts.scouts += 1;
          } else if (forceUpdate) {
            parentOps.push((batch) => {
              batch.update(doc(db, 'scouts', accId), {
                name: clampMinStr(acc.name, 2, 120, 'Campus Scout'),
                location: clampMinStr(acc.location, 2, 120, 'UniNest Campus'),
                specialty: clampMinStr(acc.specialty, 2, 200, 'Clearance & Campus Support'),
                photo: cleanAvatar,
                bio: clampStr(acc.bio || 'Verified UniNest Campus Scout.', 600),
                maskedPhone: masked,
                baseFee: sBase,
                unlockFee: sPub,
                jobsCompleted: nonNegNum(acc.jobsCompleted, 0),
                active: acc.active !== false,
                updatedAt: serverTimestamp(),
              });
            });
            counts.scouts += 1;
          }

          if ((!existingScoutIds.has(accId) || forceUpdate) && !phone.includes('•••') && !phone.includes('***')) {
            const digits = String(acc.whatsapp || phone).replace(/\D/g, '');
            const wa = clampMinStr(digits, 6, 30, '2349039847154');
            parentOps.push((batch) => {
              batch.set(doc(db, 'scouts', accId, 'private', 'contact'), {
                id: 'contact',
                phone,
                whatsapp: wa,
                updatedAt: serverTimestamp(),
              });
            });
          }
        }
      }

      // 3. Project Helpers + Private Contact
      stage = 'prepare_project_helpers';
      const helpersList = Array.isArray(siteState?.projectHelpers) ? siteState.projectHelpers : [];
      for (const h of helpersList) {
        const hid = sanitizeId(h.id);
        const phone = clampMinStr(h.phone, 6, 40, '+234 903 984 7154');
        const masked = clampMinStr(phone.length >= 8 ? `${phone.slice(0, 8)} ••• ••${phone.slice(-2)}` : '+234 *** ****', 4, 40, '+234 *** ****');
        const hBase = posNum(h.baseFee, 5000);
        const hPub = posNum(h.unlockFee, Math.round(hBase * 1.10));

        const cleanHelperPhoto = clampStr(sanitizeMediaUrl(h.photo), 250000);
        if (!existingHelperIds.has(hid)) {
          parentOps.push((batch) => {
            batch.set(doc(db, 'project_helpers', hid), {
              id: hid,
              ownerUid: '',
              name: clampMinStr(h.name, 2, 120, 'Project Helper'),
              specialty: clampMinStr(h.specialty, 2, 200, 'Academic Research'),
              campus: clampMinStr(h.campus, 2, 120, 'Nigerian University'),
              photo: cleanHelperPhoto,
              bio: clampStr(h.bio || '', 600),
              maskedPhone: masked,
              baseFee: hBase,
              unlockFee: hPub,
              active: h.active !== false,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          });
          counts.helpers += 1;
        } else if (forceUpdate) {
          parentOps.push((batch) => {
            batch.update(doc(db, 'project_helpers', hid), {
              name: clampMinStr(h.name, 2, 120, 'Project Helper'),
              specialty: clampMinStr(h.specialty, 2, 200, 'Academic Research'),
              campus: clampMinStr(h.campus, 2, 120, 'Nigerian University'),
              photo: cleanHelperPhoto,
              bio: clampStr(h.bio || '', 600),
              maskedPhone: masked,
              baseFee: hBase,
              unlockFee: hPub,
              active: h.active !== false,
              updatedAt: serverTimestamp(),
            });
          });
          counts.helpers += 1;
        }

        if ((!existingHelperIds.has(hid) || forceUpdate) && !phone.includes('•••') && !phone.includes('***')) {
          const digits = String(h.whatsapp || phone).replace(/\D/g, '');
          const wa = clampMinStr(digits, 6, 30, '2349039847154');
          const mail = clampMinStr(h.email, 3, 150, 'academicdesk@uninestnigeria.com');
          parentOps.push((batch) => {
            batch.set(doc(db, 'project_helpers', hid, 'private', 'contact'), {
              id: 'contact',
              phone,
              whatsapp: wa,
              email: mail,
              updatedAt: serverTimestamp(),
            });
          });
        }
      }

      // Commit parent entities BEFORE children so firestore.rules exists() checks succeed
      if (parentOps.length > 0) {
        stage = 'commit_parent_entities';
        await commitChunked(parentOps);
      }

      // 4. Child Collections & Transactions
      stage = 'prepare_child_entities';
      const childOps: BatchOp[] = [];
      const validCategories = new Set(['Food', 'Cakes', 'Gadgets', 'Tailors & Cloths', 'Shoes']);

      // Products
      for (const p of siteState?.products || []) {
        const pid = sanitizeId(p.id);
        const vid = sanitizeId(p.vendorId);
        if (!knownVendorIds.has(vid)) continue;
        const cat = validCategories.has(String(p.category || '')) ? p.category : 'Food';
        const cleanProdImage = clampStr(sanitizeMediaUrl(p.image), 250000);
        if (!existingProductIds.has(pid)) {
          childOps.push((batch) => {
            batch.set(doc(db, 'products', pid), {
              id: pid,
              vendorId: vid,
              vendorOwnerUid: clampStr(p.vendorOwnerUid || '', 128),
              title: clampMinStr(p.title, 2, 140, 'Campus Product'),
              category: cat,
              vendorPrice: posNum(p.vendorPrice, 500),
              price: posNum(p.price, 550),
              image: cleanProdImage,
              description: clampStr(p.description || '', 600),
              status: p.status === 'removed' ? 'removed' : 'published',
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          });
          counts.products += 1;
        } else if (forceUpdate) {
          childOps.push((batch) => {
            batch.update(doc(db, 'products', pid), {
              title: clampMinStr(p.title, 2, 140, 'Campus Product'),
              category: cat,
              vendorPrice: posNum(p.vendorPrice, 500),
              price: posNum(p.price, 550),
              image: cleanProdImage,
              description: clampStr(p.description || '', 600),
              status: p.status === 'removed' ? 'removed' : 'published',
              updatedAt: serverTimestamp(),
            });
          });
          counts.products += 1;
        }
      }

      // Scout Reviews & Ledger (allow update: if false -> only create missing)
      stage = 'read_scout_subcollections';
      for (const acc of accountsList) {
        if (acc.role !== 'scout') continue;
        const accId = sanitizeId(acc.id);
        const [exLedgerSnap, exRevSnap] = await Promise.all([
          getDocs(collection(db, 'scouts', accId, 'ledger')),
          getDocs(collection(db, 'scouts', accId, 'reviews')),
        ]);
        const exLedgerIds = new Set(exLedgerSnap.docs.map((d) => d.id));
        const exRevIds = new Set(exRevSnap.docs.map((d) => d.id));

        for (const tx of acc.history || []) {
          const txId = sanitizeId(tx.id);
          if (exLedgerIds.has(txId)) continue;
          childOps.push((batch) => {
            batch.set(doc(db, 'scouts', accId, 'ledger', txId), {
              id: txId,
              scoutId: accId,
              dateLabel: clampStr(tx.date || 'Recent', 40),
              amount: posNum(tx.amount, 1),
              balanceAfter: nonNegNum(tx.balanceAfter, 0),
              channel: clampStr(tx.channel || 'UBA · 2150445461', 80),
              note: clampStr(tx.note || 'Scout Earnings', 200),
              type: tx.type === 'debit' ? 'debit' : 'credit',
              createdAt: serverTimestamp(),
            });
          });
        }

        for (const r of acc.reviews || []) {
          const revId = sanitizeId(r.id);
          if (exRevIds.has(revId)) continue;
          childOps.push((batch) => {
            batch.set(doc(db, 'scouts', accId, 'reviews', revId), {
              id: revId,
              targetId: accId,
              authorUid: auth.currentUser!.uid,
              author: clampStr(r.author, 80, 'Student'),
              rating: Math.min(5, Math.max(1, Number(r.rating || 5))),
              text: clampStr(r.text, 1000, 'Verified guide.'),
              dateLabel: clampStr(r.date || 'Nov 2026', 40),
              createdAt: serverTimestamp(),
            });
          });
        }
      }

      // Project Helper Reviews (allow update: if false -> only create missing)
      for (const h of helpersList) {
        const hid = sanitizeId(h.id);
        const exRevSnap = await getDocs(collection(db, 'project_helpers', hid, 'reviews'));
        const exRevIds = new Set(exRevSnap.docs.map((d) => d.id));
        for (const r of h.reviews || []) {
          const rid = sanitizeId(r.id);
          if (exRevIds.has(rid)) continue;
          childOps.push((batch) => {
            batch.set(doc(db, 'project_helpers', hid, 'reviews', rid), {
              id: rid,
              targetId: hid,
              authorUid: auth.currentUser!.uid,
              author: clampStr(r.author, 80, 'Student'),
              rating: Math.min(5, Math.max(1, Number(r.rating || 5))),
              text: clampStr(r.text, 1000, 'Verified guidance.'),
              dateLabel: clampStr(r.date || 'Nov 2026', 40),
              createdAt: serverTimestamp(),
            });
          });
        }
      }

      // Pending Withdrawals
      for (const w of siteState?.withdrawals || []) {
        const wid = sanitizeId(w.id);
        const vid = sanitizeId(w.vendorId);
        if (existingWithdrawalIds.has(wid) || !knownVendorIds.has(vid) || w.status !== 'pending') continue;
        childOps.push((batch) => {
          batch.set(doc(db, 'withdrawals', wid), {
            id: wid,
            requesterUid: auth.currentUser!.uid,
            vendorId: vid,
            vendorName: clampStr(w.vendorName, 120, 'Vendor'),
            location: clampStr(w.location || '', 160),
            amount: posNum(w.amount, 1000),
            bank: clampStr(w.bank, 180, 'Bank Account'),
            status: 'pending',
            createdDateLabel: clampStr(w.createdAt || 'Today', 40),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        });
        counts.extras += 1;
      }

      // Scout Bookings
      for (const sr of siteState?.scoutRequests || []) {
        const srid = sanitizeId(sr.id);
        if (existingBookingIds.has(srid)) continue;
        childOps.push((batch) => {
          batch.set(doc(db, 'scout_bookings', srid), {
            id: srid,
            fresherUid: auth.currentUser!.uid,
            fresherName: clampStr(sr.fresherName, 120, 'Fresher'),
            phone: clampStr(sr.phone, 40, '08000000000'),
            university: clampStr(sr.university, 120, 'University'),
            faculty: clampStr(sr.faculty, 160, '100L'),
            task: clampStr(sr.task, 200, 'Campus Clearance'),
            preferredDate: clampStr(sr.preferredDate, 80, 'Morning'),
            notes: clampStr(sr.notes || '', 500),
            paymentRef: clampStr(sr.paymentRef, 160, 'UBA Transfer'),
            amount: posNum(sr.amount, 3300),
            partnerShare: nonNegNum(sr.partnerShare, 3000),
            adminCommission: nonNegNum(sr.adminCommission, 300),
            assignedScoutId: sr.assignedScoutId ? sanitizeId(sr.assignedScoutId) : '',
            assignedScoutOwnerUid: clampStr(sr.assignedScoutOwnerUid || '', 128),
            paymentStatus: sr.paymentStatus || (sr.status === 'paid_pending' ? 'pending_confirmation' : 'confirmed'),
            status: sr.status || 'pending_confirmation',
            createdDateLabel: clampStr(sr.createdAt || 'Today', 40),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        });
        counts.extras += 1;
      }

      // Pending Orders created offline before sync
      for (const o of siteState?.orders || []) {
        const oid = sanitizeId(o.id);
        const vid = sanitizeId(o.vendorId);
        if (existingOrderIds.has(oid) || !knownVendorIds.has(vid)) continue;
        if ((o.paymentStatus || 'pending_confirmation') !== 'pending_confirmation') continue;
        childOps.push((batch) => {
          batch.set(doc(db, 'orders', oid), {
            id: oid,
            batchId: clampStr(o.batchId || '', 128),
            buyerUid: auth.currentUser!.uid,
            productId: sanitizeId(o.productId || 'prod_item'),
            productTitle: clampStr(o.productTitle, strMax('Order', 'productTitle', 140), 'Product'),
            vendorId: vid,
            vendorName: clampStr(o.vendorName, 120, 'UniNest Vendor'),
            vendorOwnerUid: clampStr(o.vendorOwnerUid || '', 128),
            qty: posNum(o.qty, 1),
            total: posNum(o.total, 1),
            vendorShare: nonNegNum(o.vendorShare, 0),
            adminCommission: nonNegNum(o.adminCommission, 0),
            customerName: clampStr(o.customerName, 120, 'Customer'),
            customerPhone: clampStr(o.customerPhone, 40, '08000000000'),
            customerLocation: clampStr(o.customerLocation, 200, 'Campus'),
            deliveryWindow: clampStr(o.deliveryWindow, 80, '2 - 3 Days Delivery'),
            paymentRef: clampStr(o.paymentRef, 160, 'Transfer'),
            paymentStatus: 'pending_confirmation',
            createdDateLabel: clampStr(o.createdAt || 'Today', 40),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        });
        counts.extras += 1;
      }

      // Pending Featured Requests created offline before sync
      for (const f of siteState?.featuredPayments || []) {
        const fid = sanitizeId(f.id);
        const vid = sanitizeId(f.vendorId);
        if (existingFeaturedIds.has(fid) || !knownVendorIds.has(vid)) continue;
        if ((f.status || 'pending_confirmation') !== 'pending_confirmation') continue;
        childOps.push((batch) => {
          batch.set(doc(db, 'featured_requests', fid), {
            id: fid,
            requesterUid: auth.currentUser!.uid,
            vendorId: vid,
            vendorName: clampStr(f.vendorName, 120, 'Vendor'),
            plan: clampStr(f.plan, 80, '30-Day Top Vendor'),
            amount: posNum(f.amount, 2000),
            method: clampStr(f.method, 80, 'UBA 2150445461 Transfer'),
            paymentRef: clampStr(f.paymentRef || '', 160),
            status: 'pending_confirmation',
            dateLabel: clampStr(f.date || 'Today', 40),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        });
        counts.extras += 1;
      }

      // Pending Service Submissions created offline before sync
      for (const s of siteState?.serviceSubmissions || []) {
        const sid = sanitizeId(s.id);
        if (existingSubmissionIds.has(sid) || (s.status || 'pending_review') !== 'pending_review') continue;
        const assignedAdminRole =
          s.serviceType === 'project-work'
            ? 'project_helper_admin'
            : s.serviceType === 'market-orders'
              ? 'vendor_admin'
              : 'scout_admin';
        childOps.push((batch) => {
          batch.set(doc(db, 'service_submissions', sid), {
            id: sid,
            submitterUid: auth.currentUser!.uid,
            serviceType: s.serviceType || 'inquiry',
            assignedAdminRole,
            studentName: clampStr(s.studentName, 120, 'Student'),
            phone: clampStr(s.phone, 40, '08000000000'),
            school: clampStr(s.school, 120, 'Campus'),
            departmentOrLevel: clampStr(s.departmentOrLevel || '', 160),
            summary: clampStr(s.summary, 800, 'Submitted online.'),
            status: 'pending_review',
            createdDateLabel: clampStr(s.createdAt || 'Today', 40),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        });
        counts.extras += 1;
      }

      if (childOps.length > 0) {
        stage = 'commit_child_entities';
        await commitChunked(childOps);
      }

      return { synced: true, counts };
    } catch (err) {
      this.seededThisSession = false;
      handleFirestoreError(err, OperationType.WRITE, `sync_all_to_firebase:${stage}`);
    }
  }

  public async checkEarningsResetDone(): Promise<boolean> {
    if (!auth.currentUser) return false;
    try {
      const snap = await getDoc(doc(db, 'platform_stats', 'earnings_reset_20261203'));
      this.snapshot.earningsResetChecked = true;
      this.snapshot.earningsResetReady = snap.exists();
      this.emit();
      return snap.exists();
    } catch {
      return this.snapshot.earningsResetReady;
    }
  }

  public async cleanAllEarningsToZero(): Promise<{
    clearedDocs: number;
    clearedAccounts: number;
    clearedScouts: number;
  }> {
    if (!auth.currentUser || !this.snapshot.user?.isAdmin) {
      throw new Error('Super Admin Firebase verification is required to clean cloud earnings to zero.');
    }

    type BatchOp = (batch: ReturnType<typeof writeBatch>) => void;
    const commitChunked = async (ops: BatchOp[]) => {
      for (let i = 0; i < ops.length; i += 350) {
        const batch = writeBatch(db);
        ops.slice(i, i + 350).forEach((fn) => fn(batch));
        await batch.commit();
      }
    };

    try {
      const [
        statsSnap,
        resetMarkerSnap,
        accountsSnap,
        scoutsSnap,
        ordersSnap,
        withdrawalsSnap,
        featuredSnap,
        helperUnlocksSnap,
        scoutUnlocksSnap,
        scoutBookingsSnap,
      ] = await Promise.all([
        getDoc(doc(db, 'platform_stats', 'summary')),
        getDoc(doc(db, 'platform_stats', 'earnings_reset_20261203')),
        getDocs(collection(db, 'partner_accounts')),
        getDocs(collection(db, 'scouts')),
        getDocs(collection(db, 'orders')),
        getDocs(collection(db, 'withdrawals')),
        getDocs(collection(db, 'featured_requests')),
        getDocs(collection(db, 'helper_unlocks')),
        getDocs(collection(db, 'scout_unlocks')),
        getDocs(collection(db, 'scout_bookings')),
      ]);

      const ledgerSnaps = await Promise.all(
        scoutsSnap.docs.map(async (sDoc) => ({
          scoutId: sDoc.id,
          snap: await getDocs(collection(db, 'scouts', sDoc.id, 'ledger')),
        }))
      );

      const ops: BatchOp[] = [];
      let clearedDocs = 0;
      let clearedAccounts = 0;
      let clearedScouts = 0;

      if (statsSnap.exists()) {
        ops.push((b) =>
          b.update(doc(db, 'platform_stats', 'summary'), {
            vendorAdminBalance: 0,
            scoutAdminBalance: 0,
            helperAdminBalance: 0,
            totalConfirmedOrders: 0,
            updatedAt: serverTimestamp(),
          })
        );
      } else {
        ops.push((b) =>
          b.set(doc(db, 'platform_stats', 'summary'), {
            id: 'summary',
            vendorAdminBalance: 0,
            scoutAdminBalance: 0,
            helperAdminBalance: 0,
            totalConfirmedOrders: 0,
            updatedAt: serverTimestamp(),
          })
        );
      }

      if (resetMarkerSnap.exists()) {
        ops.push((b) =>
          b.update(doc(db, 'platform_stats', 'earnings_reset_20261203'), {
            vendorAdminBalance: 0,
            scoutAdminBalance: 0,
            helperAdminBalance: 0,
            totalConfirmedOrders: 0,
            updatedAt: serverTimestamp(),
          })
        );
      } else {
        ops.push((b) =>
          b.set(doc(db, 'platform_stats', 'earnings_reset_20261203'), {
            id: 'earnings_reset_20261203',
            vendorAdminBalance: 0,
            scoutAdminBalance: 0,
            helperAdminBalance: 0,
            totalConfirmedOrders: 0,
            updatedAt: serverTimestamp(),
          })
        );
      }

      accountsSnap.docs.forEach((accDoc) => {
        clearedAccounts += 1;
        ops.push((b) =>
          b.update(accDoc.ref, {
            balance: 0,
            updatedAt: serverTimestamp(),
          })
        );
      });

      scoutsSnap.docs.forEach((sDoc) => {
        clearedScouts += 1;
        ops.push((b) =>
          b.update(sDoc.ref, {
            jobsCompleted: 0,
            updatedAt: serverTimestamp(),
          })
        );
      });

      const deleteDocs = (docsList: typeof ordersSnap.docs) => {
        docsList.forEach((d) => {
          clearedDocs += 1;
          ops.push((b) => b.delete(d.ref));
        });
      };

      deleteDocs(ordersSnap.docs);
      deleteDocs(withdrawalsSnap.docs);
      deleteDocs(featuredSnap.docs);
      deleteDocs(helperUnlocksSnap.docs);
      deleteDocs(scoutUnlocksSnap.docs);
      deleteDocs(scoutBookingsSnap.docs);
      ledgerSnaps.forEach(({ snap }) => deleteDocs(snap.docs));

      await commitChunked(ops);

      this.snapshot.vendorAdminBalance = 0;
      this.snapshot.scoutAdminBalance = 0;
      this.snapshot.helperAdminBalance = 0;
      this.snapshot.orders = [];
      this.snapshot.withdrawals = [];
      this.snapshot.featuredRequests = [];
      this.snapshot.helperUnlocks = [];
      this.snapshot.scoutUnlocks = [];
      this.snapshot.scoutBookings = [];
      this.snapshot.scoutLedgers = {};
      this.snapshot.partnerAccounts = (this.snapshot.partnerAccounts || []).map((pa) => ({
        ...pa,
        balance: 0,
      }));
      this.snapshot.scouts = (this.snapshot.scouts || []).map((s) => ({
        ...s,
        jobsCompleted: 0,
      }));
      this.snapshot.earningsResetChecked = true;
      this.snapshot.earningsResetReady = true;
      this.emit();

      return { clearedDocs, clearedAccounts, clearedScouts };
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'clean_all_earnings_to_zero');
    }
  }

  // Idempotent Super Admin Seed if Firestore collections are empty or partial
  public async seedDefaultDataIfEmpty(defaultState: any): Promise<boolean> {
    if (this.seededThisSession || this.seedAttempts >= 2 || !auth.currentUser || !this.snapshot.user?.isAdmin) {
      return false;
    }
    this.seededThisSession = true;
    this.seedAttempts += 1;
    try {
      const res = await this.syncAllToFirebase(defaultState, { forceUpdate: false });
      return Boolean(res && res.synced);
    } catch (err) {
      this.seededThisSession = false;
      throw err;
    }
  }

  public async verifyPartnerCredentials(loginName: string, code: string) {
    const rawLogin = String(loginName || '').trim().toLowerCase();
    const trimmedCode = String(code || '').trim();
    if (!rawLogin || !trimmedCode) return null;

    const u = auth.currentUser || (await signInCustomerAnonymously());
    this.snapshot.anonAuthBlockReason = getAnonAuthBlockReason();
    if (!u) {
      this.emit();
      return null;
    }

    const candidates = rawLogin === 'scoutadmin'
      ? ['scoutadmin', 'scoutsadmin']
      : rawLogin === 'scoutsadmin'
        ? ['scoutsadmin', 'scoutadmin']
        : [rawLogin];
    for (const candidate of candidates) {
      const hash = await sha256Hex(`${candidate}:${trimmedCode}`);
      const path = `partner_auth/${hash}`;
      try {
        const snap = await getDoc(doc(db, 'partner_auth', hash));
        if (snap.exists()) return { ...snap.data(), authKey: hash };
      } catch (err) {
        console.warn('Partner credential lookup failed:', path, err);
      }
    }
    return null;
  }

  private upsertSnapshotPartnerAccount(accData: Record<string, any>) {
    if (!accData || !accData.id) return;
    const list = Array.isArray(this.snapshot.partnerAccounts) ? [...this.snapshot.partnerAccounts] : [];
    const idx = list.findIndex((x) => x.id === accData.id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...accData };
    } else {
      list.push(accData);
    }
    this.snapshot.partnerAccounts = list;
  }

  public async fetchPartnerAccount(accountId: string): Promise<Record<string, any> | null> {
    if (!auth.currentUser || !accountId) return null;
    const aid = sanitizeId(accountId);
    try {
      const snap = await getDoc(doc(db, 'partner_accounts', aid));
      if (snap.exists()) {
        const data = { ...snap.data(), id: snap.id };
        this.upsertSnapshotPartnerAccount(data);
        this.emit();
        return data;
      }
    } catch {
      // Ignore if caller is not permitted to read this account
    }
    return null;
  }

  public async claimPartnerSession(
    authDoc: Record<string, any>,
    explicitAuthKey?: string
  ): Promise<{ session: PartnerSessionInfo | null; account: Record<string, any> | null }> {
    const u = auth.currentUser || (await signInCustomerAnonymously());
    if (!u || !authDoc || !authDoc.accountId || !authDoc.role) {
      return { session: null, account: null };
    }
    if (authDoc.role === 'super_admin') {
      return { session: null, account: null };
    }
    const accountId = sanitizeId(authDoc.accountId);
    const authKey = sanitizeId(explicitAuthKey || authDoc.authKey || authDoc.id);
    const helperId = clampStr(authDoc.helperId || '', 128);
    if (!authKey || authKey.length < 16) {
      return { session: null, account: null };
    }
    try {
      await setDoc(doc(db, 'partner_sessions', u.uid), {
        uid: u.uid,
        accountId,
        role: authDoc.role,
        helperId,
        authKey,
        createdAt: serverTimestamp(),
      });
      this.snapshot.partnerSession = {
        uid: u.uid,
        accountId,
        role: String(authDoc.role),
        helperId,
        authKey,
      };
      this.emit();

      // Claim cross-device ownership for partner entities (best-effort)
      if (authDoc.role === 'vendor') {
        await updateDoc(doc(db, 'vendors', accountId), {
          ownerUid: u.uid,
          updatedAt: serverTimestamp(),
        }).catch(() => {});
        await updateDoc(doc(db, 'partner_accounts', accountId), {
          ownerUid: u.uid,
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      } else if (authDoc.role === 'scout') {
        await updateDoc(doc(db, 'scouts', accountId), {
          ownerUid: u.uid,
          updatedAt: serverTimestamp(),
        }).catch(() => {});
        await updateDoc(doc(db, 'partner_accounts', accountId), {
          ownerUid: u.uid,
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      } else if (authDoc.role === 'project_helper' && helperId) {
        await updateDoc(doc(db, 'project_helpers', sanitizeId(helperId)), {
          ownerUid: u.uid,
          updatedAt: serverTimestamp(),
        }).catch(() => {});
        await updateDoc(doc(db, 'partner_accounts', accountId), {
          ownerUid: u.uid,
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      }

      const account = await this.fetchPartnerAccount(accountId);
      if (['vendor_admin', 'scout_admin', 'project_helper_admin'].includes(String(authDoc.role))) {
        await this.hydrateDeptAdminAccounts(String(authDoc.role));
      }
      return { session: this.snapshot.partnerSession, account };
    } catch (err) {
      console.warn('Partner session claim deferred:', (err && (err as Error).message) || err);
      return { session: null, account: null };
    }
  }

  public async clearPartnerSession(): Promise<void> {
    this.snapshot.partnerSession = null;
    this.emit();
    if (auth.currentUser) {
      await deleteDoc(doc(db, 'partner_sessions', auth.currentUser.uid)).catch(() => {});
    }
  }

  public async hydrateDeptAdminAccounts(deptRole: string, localAccounts: Record<string, any>[] = []): Promise<void> {
    if (!auth.currentUser) return;
    const ids = new Set<string>();
    if (deptRole === 'vendor_admin') {
      this.snapshot.vendors.forEach((v) => v?.id && ids.add(sanitizeId(v.id)));
      localAccounts.filter((a) => a?.role === 'vendor' && a?.id).forEach((a) => ids.add(sanitizeId(a.id)));
    } else if (deptRole === 'scout_admin') {
      this.snapshot.scouts.forEach((s) => s?.id && ids.add(sanitizeId(s.id)));
      localAccounts.filter((a) => a?.role === 'scout' && a?.id).forEach((a) => ids.add(sanitizeId(a.id)));
      for (const sid of ids) {
        void this.fetchPrivateContact('scout', sid);
      }
    } else if (deptRole === 'project_helper_admin') {
      localAccounts.filter((a) => a?.role === 'project_helper' && a?.id).forEach((a) => ids.add(sanitizeId(a.id)));
      this.snapshot.partnerAccounts.filter((a) => a?.role === 'project_helper' && a?.id).forEach((a) => ids.add(sanitizeId(a.id)));
      this.snapshot.projectHelpers.forEach((h) => {
        if (!h?.id) return;
        const hid = String(h.id);
        void this.fetchPrivateContact('helper', hid);
        if (hid.startsWith('helper-')) {
          ids.add(sanitizeId(`ph-${hid.slice(7)}`));
        } else {
          ids.add(sanitizeId(`ph-${hid}`));
        }
        ids.add(sanitizeId(`acc-${hid}`));
        ids.add(sanitizeId(`acc-ph-${hid.replace(/^helper-/, '')}`));
      });
    }

    const idList = Array.from(ids).filter(Boolean);
    for (let i = 0; i < idList.length; i += 15) {
      await Promise.allSettled(
        idList.slice(i, i + 15).map(async (aid) => {
          try {
            const snap = await getDoc(doc(db, 'partner_accounts', aid));
            if (snap.exists()) {
              this.upsertSnapshotPartnerAccount({ ...snap.data(), id: snap.id });
            }
          } catch {
            // Skip missing/inaccessible partner account
          }
        })
      );
    }
    this.emit();
  }

  public async syncDeptAccountsToCloud(
    deptRole: string,
    siteState: any,
    deletedIds?: Set<string>
  ): Promise<number> {
    if (!auth.currentUser) return 0;
    const isDeleted = (id: string) => Boolean(deletedIds && deletedIds.has(id));
    let syncedCount = 0;
    const accounts = Array.isArray(siteState?.accounts) ? siteState.accounts : [];

    const hasValidAuthDoc = async (loginRaw: unknown, codeRaw: unknown): Promise<boolean> => {
      const l = String(loginRaw || '').trim().toLowerCase();
      const c = String(codeRaw || '').trim();
      if (l.length < 2 || c.length < 4) return true;
      try {
        const h = await sha256Hex(`${l}:${c}`);
        const snap = await getDoc(doc(db, 'partner_auth', h));
        return snap.exists();
      } catch {
        return false;
      }
    };

    if (deptRole === 'vendor_admin') {
      const existingVendorIds = new Set(this.snapshot.vendors.map((v) => v.id));
      const vendors = accounts.filter((a: any) => a?.role === 'vendor' && a?.id && !isDeleted(a.id));
      for (const v of vendors) {
        const vid = sanitizeId(v.id);
        const loginOk = String(v.loginName || '').trim().length >= 2 && String(v.code || '').trim().length >= 4;
        if (!loginOk) continue;
        try {
          let needsRepair = !existingVendorIds.has(vid);
          if (!needsRepair) {
            const accSnap = await getDoc(doc(db, 'partner_accounts', vid)).catch(() => null);
            needsRepair = !accSnap || !accSnap.exists() || !(await hasValidAuthDoc(v.loginName, v.code));
          }
          if (needsRepair) {
            await this.updateVendorAccount(v, v);
            syncedCount += 1;
          }
        } catch (err) {
          console.warn(`Vendor cloud sync skipped for ${vid}:`, (err && (err as Error).message) || err);
        }
      }
      const knownVendorIds = new Set([
        ...this.snapshot.vendors.map((v) => v.id),
        ...vendors.map((v: any) => sanitizeId(v.id)),
      ]);
      const existingProdIds = new Set(this.snapshot.products.map((p) => p.id));
      for (const p of siteState?.products || []) {
        if (!p?.id || isDeleted(p.id) || isDeleted(p.vendorId)) continue;
        if (!knownVendorIds.has(sanitizeId(p.vendorId)) || existingProdIds.has(sanitizeId(p.id))) continue;
        await this.addProduct(p).catch(() => {});
      }
    } else if (deptRole === 'scout_admin') {
      const existingScoutIds = new Set(this.snapshot.scouts.map((s) => s.id));
      const scouts = accounts.filter((a: any) => a?.role === 'scout' && a?.id && !isDeleted(a.id));
      for (const s of scouts) {
        const sid = sanitizeId(s.id);
        const loginOk = String(s.loginName || '').trim().length >= 2 && String(s.code || '').trim().length >= 4;
        if (!loginOk) continue;
        try {
          let needsRepair = !existingScoutIds.has(sid);
          if (!needsRepair) {
            const accSnap = await getDoc(doc(db, 'partner_accounts', sid)).catch(() => null);
            needsRepair = !accSnap || !accSnap.exists() || !(await hasValidAuthDoc(s.loginName, s.code));
          }
          if (needsRepair) {
            await this.updateCampusScoutAccount(s, s);
            syncedCount += 1;
          }
        } catch (err) {
          console.warn(`Scout cloud sync skipped for ${sid}:`, (err && (err as Error).message) || err);
        }
      }
    } else if (deptRole === 'project_helper_admin') {
      const existingHelperIds = new Set(this.snapshot.projectHelpers.map((h) => h.id));
      const cloudHelperMap = new Map(this.snapshot.projectHelpers.map((h) => [h.id, h]));
      const helperAccounts = accounts.filter((a: any) => a?.role === 'project_helper' && a?.id && !isDeleted(a.id));
      for (const hAcc of helperAccounts) {
        const hid = sanitizeId(hAcc.helperId || hAcc.id);
        const accId = sanitizeId(hAcc.id);
        if (isDeleted(hid) || isDeleted(accId)) continue;
        const loginOk = String(hAcc.loginName || '').trim().length >= 2 && String(hAcc.code || '').trim().length >= 4;
        if (!loginOk) continue;

        const hProfile =
          (siteState?.projectHelpers || []).find((x: any) => x.id === hid) ||
          cloudHelperMap.get(hid) || {
            id: hid,
            name: hAcc.name || 'Project Helper',
            campus: hAcc.location || 'Campus',
            specialty: 'Academic Support',
            bio: '',
            baseFee: 5000,
            unlockFee: 5500,
            active: true,
            photo: hAcc.avatar || '',
          };

        try {
          let needsRepair = !existingHelperIds.has(hid);
          if (!needsRepair) {
            const accSnap = await getDoc(doc(db, 'partner_accounts', accId)).catch(() => null);
            needsRepair = !accSnap || !accSnap.exists() || !(await hasValidAuthDoc(hAcc.loginName, hAcc.code));
          }
          if (needsRepair) {
            await this.updateProjectHelperAccount(hProfile, hAcc, hProfile, hAcc);
            syncedCount += 1;
          }
        } catch (err) {
          console.warn(`Helper cloud sync skipped for ${hid}:`, (err && (err as Error).message) || err);
        }
      }
    }
    return syncedCount;
  }

  // ---------------- CUSTOMER SUBMISSIONS (ALL ENTER PENDING ADMIN CONFIRMATION) ----------------
  public async submitOrders(orders: any[]): Promise<void> {
    const u = auth.currentUser;
    if (!u) return;
    if (this.snapshot.vendors.length === 0) {
      const checkVendors = await getDocs(collection(db, 'vendors'));
      if (checkVendors.empty) return;
    }
    const batch = writeBatch(db);
    for (const o of orders) {
      const oid = sanitizeId(o.id);
      batch.set(doc(db, 'orders', oid), {
        id: oid,
        batchId: clampStr(o.batchId || '', 128),
        buyerUid: u.uid,
        productId: sanitizeId(o.productId || 'prod_item'),
        productTitle: clampStr(o.productTitle, strMax('Order', 'productTitle', 140), 'Product'),
        vendorId: sanitizeId(o.vendorId),
        vendorName: clampStr(o.vendorName, 120, 'UniNest Vendor'),
        vendorOwnerUid: clampStr(o.vendorOwnerUid || '', 128),
        qty: posNum(o.qty, 1),
        total: posNum(o.total, 1),
        vendorShare: nonNegNum(o.vendorShare, 0),
        adminCommission: nonNegNum(o.adminCommission, 0),
        customerName: clampStr(o.customerName, 120, 'Customer'),
        customerPhone: clampStr(o.customerPhone, 40, '08000000000'),
        customerLocation: clampStr(o.customerLocation, 200, 'Campus'),
        deliveryWindow: clampStr(o.deliveryWindow, 80, '2 - 3 Days Delivery'),
        paymentRef: clampStr(o.paymentRef, 160, 'Transfer'),
        paymentStatus: 'pending_confirmation',
        createdDateLabel: clampStr(o.createdAt || 'Today', 40),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'orders');
    }
  }

  public async submitHelperUnlock(payload: {
    helperId: string;
    helperName: string;
    studentName: string;
    studentPhone: string;
    paymentRef: string;
    amount: number;
    partnerShare?: number;
    adminCommission?: number;
    createdDateLabel: string;
  }): Promise<void> {
    const u = auth.currentUser;
    if (!u) return;
    const hid = sanitizeId(payload.helperId);
    const unlockId = `${u.uid}__${hid}`;
    const path = `helper_unlocks/${unlockId}`;
    const ref = doc(db, 'helper_unlocks', unlockId);
    const split = splitTenPercentFee(payload.amount, payload.partnerShare);
    const adminFee = payload.adminCommission !== undefined ? nonNegNum(payload.adminCommission, split.adminCommission) : split.adminCommission;
    try {
      const helperSnap = await getDoc(doc(db, 'project_helpers', hid));
      if (!helperSnap.exists()) return;
      const existingSnap = await getDoc(ref);
      if (existingSnap.exists()) {
        if (existingSnap.data().status === 'rejected') {
          await updateDoc(ref, {
            paymentRef: clampStr(payload.paymentRef, 160, 'Transfer'),
            status: 'pending_confirmation',
            updatedAt: serverTimestamp(),
          });
        }
        return;
      }
      await setDoc(ref, {
        id: unlockId,
        studentUid: u.uid,
        helperId: hid,
        helperName: clampStr(payload.helperName, 120, 'Helper'),
        studentName: clampStr(payload.studentName, 120, 'Student'),
        studentPhone: clampStr(payload.studentPhone, 40, '08000000000'),
        paymentRef: clampStr(payload.paymentRef, 160, 'Transfer'),
        amount: split.total,
        partnerShare: split.partnerShare,
        adminCommission: adminFee,
        status: 'pending_confirmation',
        createdDateLabel: clampStr(payload.createdDateLabel || 'Today', 40),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, path);
    }
  }

  public async submitScoutUnlockAndBooking(payload: {
    scoutId: string;
    scoutName: string;
    scoutLocation: string;
    scoutOwnerUid?: string;
    studentName: string;
    studentPhone: string;
    task: string;
    paymentRef: string;
    amount: number;
    partnerShare?: number;
    adminCommission?: number;
    bookingId: string;
    createdDateLabel: string;
  }): Promise<void> {
    const u = auth.currentUser;
    if (!u) return;
    const sid = sanitizeId(payload.scoutId);
    const unlockId = `${u.uid}__${sid}`;
    const bid = sanitizeId(payload.bookingId);
    const unlockRef = doc(db, 'scout_unlocks', unlockId);
    const split = splitTenPercentFee(payload.amount, payload.partnerShare);
    const adminFee = payload.adminCommission !== undefined ? nonNegNum(payload.adminCommission, split.adminCommission) : split.adminCommission;
    try {
      const scoutSnap = await getDoc(doc(db, 'scouts', sid));
      if (!scoutSnap.exists()) return;
      const existingUnlock = await getDoc(unlockRef);
      const batch = writeBatch(db);
      if (existingUnlock.exists()) {
        if (existingUnlock.data().status === 'rejected') {
          batch.update(unlockRef, {
            paymentRef: clampStr(payload.paymentRef, 160, 'Transfer'),
            task: clampStr(payload.task, 240, 'School Clearance'),
            status: 'pending_confirmation',
            updatedAt: serverTimestamp(),
          });
        }
      } else {
        batch.set(unlockRef, {
          id: unlockId,
          studentUid: u.uid,
          scoutId: sid,
          scoutName: clampStr(payload.scoutName, 120, 'Campus Scout'),
          studentName: clampStr(payload.studentName, 120, 'Fresher'),
          studentPhone: clampStr(payload.studentPhone, 40, '08000000000'),
          task: clampStr(payload.task, 240, 'School Clearance'),
          paymentRef: clampStr(payload.paymentRef, 160, 'Transfer'),
          amount: split.total,
          partnerShare: split.partnerShare,
          adminCommission: adminFee,
          status: 'pending_confirmation',
          createdDateLabel: clampStr(payload.createdDateLabel || 'Today', 40),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      batch.set(doc(db, 'scout_bookings', bid), {
        id: bid,
        fresherUid: u.uid,
        fresherName: clampStr(payload.studentName, 120, 'Fresher'),
        phone: clampStr(payload.studentPhone, 40, '08000000000'),
        university: clampStr(payload.scoutLocation || 'UniNest Campus', 120),
        faculty: clampStr(payload.task, 160, 'Clearance'),
        task: clampStr(`Direct Scout Unlock (${payload.scoutName.split(' ')[0]})`, 200),
        preferredDate: 'Direct Schedule',
        notes: clampStr(payload.task, 500),
        paymentRef: clampStr(payload.paymentRef, 160, 'Transfer'),
        amount: split.total,
        partnerShare: split.partnerShare,
        adminCommission: adminFee,
        assignedScoutId: sid,
        assignedScoutOwnerUid: clampStr(payload.scoutOwnerUid || '', 128),
        paymentStatus: 'pending_confirmation',
        status: 'pending_confirmation',
        createdDateLabel: clampStr(payload.createdDateLabel || 'Today', 40),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'scout_unlocks_and_bookings');
    }
  }

  public async submitCustomScoutBooking(booking: any): Promise<void> {
    const u = auth.currentUser;
    if (!u) return;
    const bid = sanitizeId(booking.id);
    const path = `scout_bookings/${bid}`;
    const split = splitTenPercentFee(booking.amount || 3300, booking.partnerShare);
    const adminFee = booking.adminCommission !== undefined ? nonNegNum(booking.adminCommission, split.adminCommission) : split.adminCommission;
    try {
      await setDoc(doc(db, 'scout_bookings', bid), {
        id: bid,
        fresherUid: u.uid,
        fresherName: clampStr(booking.fresherName, 120, 'Fresher'),
        phone: clampStr(booking.phone, 40, '08000000000'),
        university: clampStr(booking.university, 120, 'University'),
        faculty: clampStr(booking.faculty, 160, 'Faculty'),
        task: clampStr(booking.task, 200, 'Clearance'),
        preferredDate: clampStr(booking.preferredDate, 80, 'Morning'),
        notes: clampStr(booking.notes || '', 500),
        paymentRef: clampStr(booking.paymentRef, 160, 'Transfer'),
        amount: split.total,
        partnerShare: split.partnerShare,
        adminCommission: adminFee,
        assignedScoutId: '',
        assignedScoutOwnerUid: '',
        paymentStatus: 'pending_confirmation',
        status: 'pending_confirmation',
        createdDateLabel: clampStr(booking.createdAt || 'Today', 40),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, path);
    }
  }

  public async submitReview(
    kind: 'helper' | 'scout',
    targetId: string,
    review: { id: string; author: string; rating: number; text: string; date: string }
  ): Promise<void> {
    const u = auth.currentUser;
    if (!u) return;
    const parentCol = kind === 'helper' ? 'project_helpers' : 'scouts';
    const tid = sanitizeId(targetId);
    const rid = sanitizeId(review.id);
    const path = `${parentCol}/${tid}/reviews/${rid}`;
    try {
      await setDoc(doc(db, parentCol, tid, 'reviews', rid), {
        id: rid,
        targetId: tid,
        authorUid: u.uid,
        author: clampStr(review.author, 80, 'Student'),
        rating: Math.min(5, Math.max(1, Number(review.rating || 5))),
        text: clampStr(review.text, 1000, 'Helpful guidance.'),
        dateLabel: clampStr(review.date || 'Recent', 40),
        createdAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, path);
    }
  }

  public async submitServiceForm(payload: {
    id: string;
    serviceType: 'sts' | 'project-work' | 'student-jobs' | 'market-orders' | 'inquiry';
    studentName: string;
    phone: string;
    school: string;
    departmentOrLevel: string;
    summary: string;
    createdDateLabel: string;
  }): Promise<void> {
    const u = auth.currentUser;
    if (!u) return;
    const sid = sanitizeId(payload.id);
    const assignedAdminRole =
      payload.serviceType === 'project-work'
        ? 'project_helper_admin'
        : payload.serviceType === 'market-orders'
          ? 'vendor_admin'
          : 'scout_admin';
    const path = `service_submissions/${sid}`;
    try {
      await setDoc(doc(db, 'service_submissions', sid), {
        id: sid,
        submitterUid: u.uid,
        serviceType: payload.serviceType,
        assignedAdminRole,
        studentName: clampStr(payload.studentName, 120, 'Student'),
        phone: clampStr(payload.phone, 40, '08000000000'),
        school: clampStr(payload.school, 120, 'Campus'),
        departmentOrLevel: clampStr(payload.departmentOrLevel || '', 160),
        summary: clampStr(payload.summary, 800, 'Submitted online.'),
        status: 'pending_review',
        createdDateLabel: clampStr(payload.createdDateLabel || 'Today', 40),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, path);
    }
  }

  // ---------------- RESPONSIBLE ADMIN CONFIRMATION ACTIONS ----------------
  public async confirmOrderPayment(order: any, nextStatus: 'confirmed' | 'rejected'): Promise<void> {
    if (!auth.currentUser) return;
    const oid = sanitizeId(order.id);
    const vid = sanitizeId(order.vendorId);
    const batch = writeBatch(db);
    batch.update(doc(db, 'orders', oid), {
      paymentStatus: nextStatus,
      updatedAt: serverTimestamp(),
    });
    if (nextStatus === 'confirmed') {
      const vShare = nonNegNum(order.vendorShare, 0);
      const aFee = nonNegNum(order.adminCommission, 0);
      if (vShare > 0) {
        batch.update(doc(db, 'partner_accounts', vid), {
          balance: increment(vShare),
          updatedAt: serverTimestamp(),
        });
      }
      batch.set(
        doc(db, 'platform_stats', 'summary'),
        {
          id: 'summary',
          vendorAdminBalance: increment(aFee),
          totalConfirmedOrders: increment(1),
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `orders/${oid}`);
    }
  }

  public async submitFeaturedRequest(req: any): Promise<void> {
    const u = auth.currentUser;
    if (!u) return;
    const rid = sanitizeId(req.id);
    const path = `featured_requests/${rid}`;
    try {
      await setDoc(doc(db, 'featured_requests', rid), {
        id: rid,
        requesterUid: u.uid,
        vendorId: sanitizeId(req.vendorId),
        vendorName: clampStr(req.vendorName, 120, 'Vendor'),
        plan: '30-Day Top Vendor',
        amount: 2000,
        method: clampStr(req.method, 80, 'UBA 2150445461 Transfer'),
        paymentRef: clampStr(req.paymentRef || '', 160),
        status: 'pending_confirmation',
        dateLabel: clampStr(req.date || 'Today', 40),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, path);
    }
  }

  public async confirmFeaturedRequest(req: any, nextStatus: 'confirmed' | 'rejected'): Promise<void> {
    if (!auth.currentUser) return;
    const rid = sanitizeId(req.id);
    const vid = sanitizeId(req.vendorId);
    const batch = writeBatch(db);
    batch.update(doc(db, 'featured_requests', rid), {
      status: nextStatus,
      updatedAt: serverTimestamp(),
    });
    if (nextStatus === 'confirmed') {
      const days = 30;
      const until = new Date(Date.now() + days * 86400000).toLocaleDateString('en-US', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });
      batch.update(doc(db, 'vendors', vid), {
        isFeatured: true,
        featuredPlan: '30-Day Top Vendor',
        featuredUntil: until,
        updatedAt: serverTimestamp(),
      });
      if (String(req.method || '').toLowerCase().includes('wallet')) {
        batch.update(doc(db, 'partner_accounts', vid), {
          balance: increment(-Math.abs(Number(req.amount || 2000))),
          updatedAt: serverTimestamp(),
        });
      }
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `featured_requests/${rid}`);
    }
  }

  public async submitWithdrawal(wd: any): Promise<void> {
    const u = auth.currentUser;
    if (!u) return;
    const wid = sanitizeId(wd.id);
    const path = `withdrawals/${wid}`;
    try {
      await setDoc(doc(db, 'withdrawals', wid), {
        id: wid,
        requesterUid: u.uid,
        vendorId: sanitizeId(wd.vendorId),
        vendorName: clampStr(wd.vendorName, 120, 'Vendor'),
        location: clampStr(wd.location || '', 160),
        amount: posNum(wd.amount, 1000),
        bank: clampStr(wd.bank, 180, 'Bank'),
        status: 'pending',
        createdDateLabel: clampStr(wd.createdAt || 'Just now', 40),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, path);
    }
  }

  public async decideWithdrawal(wd: any, decision: 'approved' | 'rejected'): Promise<void> {
    if (!auth.currentUser) return;
    const wid = sanitizeId(wd.id);
    const vid = sanitizeId(wd.vendorId);
    const batch = writeBatch(db);
    batch.update(doc(db, 'withdrawals', wid), {
      status: decision,
      updatedAt: serverTimestamp(),
    });
    if (decision === 'approved') {
      batch.update(doc(db, 'partner_accounts', vid), {
        balance: increment(-Math.abs(Number(wd.amount || 0))),
        updatedAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `withdrawals/${wid}`);
    }
  }

  public async confirmHelperUnlock(
    unlock: any,
    nextStatus: 'confirmed' | 'rejected',
    helperAccount?: any
  ): Promise<void> {
    if (!auth.currentUser) return;
    const uid = sanitizeId(unlock.id);
    const path = `helper_unlocks/${uid}`;
    const batch = writeBatch(db);
    batch.update(doc(db, 'helper_unlocks', uid), {
      status: nextStatus,
      updatedAt: serverTimestamp(),
    });
    if (nextStatus === 'confirmed') {
      const split = splitTenPercentFee(unlock.amount || 5500, unlock.partnerShare);
      const adminFee = unlock.adminCommission !== undefined ? nonNegNum(unlock.adminCommission, split.adminCommission) : split.adminCommission;
      if (helperAccount && helperAccount.id && split.partnerShare > 0) {
        const accId = sanitizeId(helperAccount.id);
        const accSnap = await getDoc(doc(db, 'partner_accounts', accId));
        if (accSnap.exists()) {
          batch.update(doc(db, 'partner_accounts', accId), {
            balance: increment(split.partnerShare),
            updatedAt: serverTimestamp(),
          });
        }
      }
      if (adminFee > 0) {
        batch.set(
          doc(db, 'platform_stats', 'summary'),
          {
            id: 'summary',
            vendorAdminBalance: increment(0),
            helperAdminBalance: increment(adminFee),
            totalConfirmedOrders: increment(0),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  }

  public async confirmScoutUnlock(
    unlock: any,
    nextStatus: 'confirmed' | 'rejected',
    scoutAccount?: any,
    linkedBooking?: any
  ): Promise<void> {
    if (!auth.currentUser) return;
    const uid = sanitizeId(unlock.id);
    const path = `scout_unlocks/${uid}`;
    const batch = writeBatch(db);
    batch.update(doc(db, 'scout_unlocks', uid), {
      status: nextStatus,
      updatedAt: serverTimestamp(),
    });
    if (nextStatus === 'confirmed' && unlock.scoutId) {
      const sid = sanitizeId(unlock.scoutId);
      const split = splitTenPercentFee(unlock.amount || 3300, unlock.partnerShare);
      const adminFee = unlock.adminCommission !== undefined ? nonNegNum(unlock.adminCommission, split.adminCommission) : split.adminCommission;
      const payout = split.partnerShare;
      const nextBal = nonNegNum(scoutAccount?.balance, 0) + payout;
      const txId = sanitizeId(`stx-ul-${uid}`, 120);
      batch.update(doc(db, 'partner_accounts', sid), {
        balance: increment(payout),
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(db, 'scouts', sid, 'ledger', txId), {
        id: txId,
        scoutId: sid,
        dateLabel: new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
        amount: payout,
        balanceAfter: nextBal,
        channel: clampStr(unlock.paymentRef || 'UBA · 2150445461', 80, 'UBA · 2150445461'),
        note: clampStr(`Base fee released (₦${payout.toLocaleString()} Scout · ₦${adminFee.toLocaleString()} Admin 10%) for ${unlock.studentName || 'Student'}`, 200, 'Scout Earnings'),
        type: 'credit',
        createdAt: serverTimestamp(),
      });
      if (adminFee > 0) {
        batch.set(
          doc(db, 'platform_stats', 'summary'),
          {
            id: 'summary',
            vendorAdminBalance: increment(0),
            scoutAdminBalance: increment(adminFee),
            totalConfirmedOrders: increment(0),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }
      if (linkedBooking && linkedBooking.id) {
        const bid = sanitizeId(linkedBooking.id);
        batch.update(doc(db, 'scout_bookings', bid), {
          paymentStatus: 'confirmed',
          status: 'assigned',
          assignedScoutId: sid,
          assignedScoutOwnerUid: clampStr(scoutAccount?.ownerUid || '', 128),
          updatedAt: serverTimestamp(),
        });
      }
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  }

  public async confirmScoutBookingPayment(
    booking: any,
    nextStatus: 'confirmed' | 'rejected',
    scoutAccount?: any
  ): Promise<void> {
    if (!auth.currentUser) return;
    const bid = sanitizeId(booking.id);
    const path = `scout_bookings/${bid}`;
    const nextBookingStatus =
      nextStatus === 'rejected'
        ? 'rejected'
        : booking.assignedScoutId
          ? 'assigned'
          : 'paid_pending';
    const batch = writeBatch(db);
    batch.update(doc(db, 'scout_bookings', bid), {
      paymentStatus: nextStatus,
      status: nextBookingStatus,
      updatedAt: serverTimestamp(),
    });
    const isDirectUnlockBooking = String(booking.task || '').startsWith('Direct Scout Unlock');
    const split = splitTenPercentFee(booking.amount || 3300, booking.partnerShare);
    const adminFee = booking.adminCommission !== undefined ? nonNegNum(booking.adminCommission, split.adminCommission) : split.adminCommission;
    if (nextStatus === 'confirmed' && !isDirectUnlockBooking) {
      if (adminFee > 0) {
        batch.set(
          doc(db, 'platform_stats', 'summary'),
          {
            id: 'summary',
            vendorAdminBalance: increment(0),
            scoutAdminBalance: increment(adminFee),
            totalConfirmedOrders: increment(0),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }
      if (booking.assignedScoutId && scoutAccount) {
        const sid = sanitizeId(booking.assignedScoutId);
        const payout = split.partnerShare;
        const nextBal = nonNegNum(scoutAccount.balance, 0) + payout;
        const txId = sanitizeId(`stx-bk-${bid}`, 120);
        batch.update(doc(db, 'partner_accounts', sid), {
          balance: increment(payout),
          updatedAt: serverTimestamp(),
        });
        batch.set(doc(db, 'scouts', sid, 'ledger', txId), {
          id: txId,
          scoutId: sid,
          dateLabel: new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
          amount: payout,
          balanceAfter: nextBal,
          channel: clampStr(booking.paymentRef || 'UBA · 2150445461', 80, 'UBA · 2150445461'),
          note: clampStr(`Base fee released (₦${payout.toLocaleString()} Scout · ₦${adminFee.toLocaleString()} Admin 10%) for ${booking.fresherName || 'Fresher'}`, 200, 'Scout Earnings'),
          type: 'credit',
          createdAt: serverTimestamp(),
        });
      }
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  }

  public async assignScoutBooking(bookingId: string, scout: any): Promise<void> {
    if (!auth.currentUser) return;
    const bid = sanitizeId(bookingId);
    const path = `scout_bookings/${bid}`;
    try {
      await updateDoc(doc(db, 'scout_bookings', bid), {
        assignedScoutId: scout ? sanitizeId(scout.id) : '',
        assignedScoutOwnerUid: scout ? clampStr(scout.ownerUid || '', 128) : '',
        status: scout ? 'assigned' : 'paid_pending',
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  }

  public async completeScoutBooking(booking: any, scoutAccount: any, shouldCreditPayout = true, shouldCreditAdmin = false): Promise<void> {
    if (!auth.currentUser) return;
    const bid = sanitizeId(booking.id);
    const sid = sanitizeId(scoutAccount.id);
    const split = splitTenPercentFee(booking.amount || 3300, booking.partnerShare);
    const adminFee = booking.adminCommission !== undefined ? nonNegNum(booking.adminCommission, split.adminCommission) : split.adminCommission;
    const payout = split.partnerShare;
    const txId = sanitizeId(`stx-bk-${bid}`, 120);
    const batch = writeBatch(db);
    batch.update(doc(db, 'scout_bookings', bid), {
      status: 'completed',
      assignedScoutId: sid,
      updatedAt: serverTimestamp(),
    });
    batch.update(doc(db, 'scouts', sid), {
      jobsCompleted: increment(1),
      updatedAt: serverTimestamp(),
    });
    const isDirectUnlockBooking = String(booking.task || '').startsWith('Direct Scout Unlock');
    if (shouldCreditPayout && !isDirectUnlockBooking) {
      const nextBal = nonNegNum(scoutAccount.balance, 0) + payout;
      batch.update(doc(db, 'partner_accounts', sid), {
        balance: increment(payout),
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(db, 'scouts', sid, 'ledger', txId), {
        id: txId,
        scoutId: sid,
        dateLabel: new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
        amount: payout,
        balanceAfter: nextBal,
        channel: clampStr(booking.paymentRef || 'On-site Fresher Escort', 80, 'On-site Fresher Escort'),
        note: clampStr(`Completed clearance help for ${booking.fresherName || 'Fresher'}`, 200, 'Completed clearance'),
        type: 'credit',
        createdAt: serverTimestamp(),
      });
      if (shouldCreditAdmin && adminFee > 0) {
        batch.set(
          doc(db, 'platform_stats', 'summary'),
          {
            id: 'summary',
            vendorAdminBalance: increment(0),
            scoutAdminBalance: increment(adminFee),
            totalConfirmedOrders: increment(0),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `scout_bookings/${bid}`);
    }
  }

  public async updateServiceSubmissionStatus(subId: string, status: 'confirmed' | 'rejected'): Promise<void> {
    if (!auth.currentUser) return;
    const sid = sanitizeId(subId);
    try {
      await updateDoc(doc(db, 'service_submissions', sid), {
        status,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `service_submissions/${sid}`);
    }
  }

  // ---------------- CATALOG & ACCOUNT MUTATIONS ----------------
  public async addProduct(prod: any): Promise<void> {
    if (!auth.currentUser) return;
    const pid = sanitizeId(prod.id);
    const path = `products/${pid}`;
    try {
      await setDoc(doc(db, 'products', pid), {
        id: pid,
        vendorId: sanitizeId(prod.vendorId),
        vendorOwnerUid: clampStr(prod.vendorOwnerUid || auth.currentUser.uid, 128),
        title: clampStr(prod.title, 140, 'Product'),
        category: prod.category || 'Food',
        vendorPrice: posNum(prod.vendorPrice, 500),
        price: posNum(prod.price, 550),
        image: clampStr(sanitizeMediaUrl(prod.image), 250000),
        description: clampStr(prod.description || '', 600),
        status: 'published',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, path);
    }
  }

  public async toggleProductStatus(prodId: string, nextStatus: 'published' | 'removed'): Promise<void> {
    if (!auth.currentUser) return;
    const pid = sanitizeId(prodId);
    try {
      await updateDoc(doc(db, 'products', pid), {
        status: nextStatus,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `products/${pid}`);
    }
  }

  public async removeProduct(prodId: string): Promise<void> {
    if (!auth.currentUser) return;
    const pid = sanitizeId(prodId);
    try {
      await deleteDoc(doc(db, 'products', pid));
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `products/${pid}`);
    }
  }

  public async addVendor(account: any): Promise<void> {
    if (!auth.currentUser) throw new Error('Not signed in to cloud session.');
    const vid = sanitizeId(account.id);
    const name = clampMinStr(account.name, 2, 120, 'Vendor');
    const university = clampMinStr(account.university || account.location, 2, 120, 'Campus');
    const location = clampMinStr(account.location || account.university, 2, 160, 'Campus');
    const shopTagline = clampStr(account.shopTagline || `Verified shop serving ${university}.`, 300);
    const avatar = clampMediaStr(account.avatar, 250000);
    const loginName = clampMinStr(String(account.loginName || '').trim().toLowerCase(), 2, 60, 'vendor');
    const code = clampMinStr(String(account.code || '').trim(), 4, 60, 'VND-0000');
    const balance = nonNegNum(account.balance, 0);

    const vendorDoc = {
      id: vid,
      ownerUid: '',
      name,
      university,
      location,
      shopTagline,
      avatar,
      isFeatured: false,
      featuredPlan: '',
      featuredUntil: '',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    const accountDoc = {
      id: vid,
      ownerUid: '',
      role: 'vendor',
      name,
      loginName,
      code,
      location,
      university,
      helperId: '',
      avatar,
      balance,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    const batch = writeBatch(db);
    batch.set(doc(db, 'vendors', vid), vendorDoc);
    batch.set(doc(db, 'partner_accounts', vid), accountDoc);
    const hash = await sha256Hex(`${loginName}:${code}`);
    batch.set(doc(db, 'partner_auth', hash), {
      id: hash,
      accountId: vid,
      role: 'vendor',
      name,
      location,
      university,
      helperId: '',
      updatedAt: serverTimestamp(),
    });
    try {
      await batch.commit();
      if (!this.snapshot.vendors.some((v) => v.id === vid)) {
        this.snapshot.vendors = [...this.snapshot.vendors, { ...vendorDoc, createdAt: null, updatedAt: null }];
      }
      this.upsertSnapshotPartnerAccount({ ...accountDoc, createdAt: null, updatedAt: null });
      this.emit();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `vendors/${vid}`);
    }
  }

  public async rotatePartnerCode(account: any, oldCode: string, newCode: string): Promise<void> {
    if (!auth.currentUser) return;
    const aid = sanitizeId(account.id);
    const rawLoginLower = String(account.loginName || '').trim().toLowerCase();
    const loginLower = account.role === 'scout_admin' ? 'scoutadmin' : rawLoginLower;
    const trimmedNew = clampStr(newCode, 60);
    if (!loginLower || trimmedNew.length < 4) {
      throw new Error('Password / access code must be at least 4 characters.');
    }
    try {
      const accRef = doc(db, 'partner_accounts', aid);
      const existingSnap = await getDoc(accRef);
      const authoritativeOldCode = existingSnap.exists()
        ? String(existingSnap.data().code || oldCode || '')
        : String(oldCode || '');

      const loginVariants = account.role === 'scout_admin'
        ? Array.from(new Set([loginLower, rawLoginLower, 'scoutadmin', 'scoutsadmin'].filter(Boolean)))
        : [loginLower];

      const newHashes = await Promise.all(loginVariants.map((l) => sha256Hex(`${l}:${trimmedNew}`)));
      const newHashSet = new Set(newHashes);
      const oldHashesToDelete = new Set<string>();
      for (const l of loginVariants) {
        if (authoritativeOldCode) {
          const h = await sha256Hex(`${l}:${authoritativeOldCode.trim()}`);
          if (!newHashSet.has(h)) oldHashesToDelete.add(h);
        }
        if (oldCode) {
          const h = await sha256Hex(`${l}:${String(oldCode).trim()}`);
          if (!newHashSet.has(h)) oldHashesToDelete.add(h);
        }
      }

      const batch = writeBatch(db);
      if (existingSnap.exists()) {
        batch.update(accRef, {
          loginName: clampStr(loginLower, 60),
          code: trimmedNew,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(accRef, {
          id: aid,
          ownerUid: clampStr(account.ownerUid || '', 128),
          role: account.role,
          name: clampStr(account.name, 120, 'Partner'),
          loginName: clampStr(loginLower, 60),
          code: trimmedNew,
          location: clampStr(account.location || '', 160),
          university: clampStr(account.university || '', 120),
          helperId: clampStr(account.helperId || '', 128),
          avatar: clampStr(sanitizeMediaUrl(account.avatar), 250000),
          balance: nonNegNum(account.balance, 0),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      for (const delHash of oldHashesToDelete) {
        batch.delete(doc(db, 'partner_auth', delHash));
      }
      for (const newHash of newHashes) {
        batch.set(doc(db, 'partner_auth', newHash), {
          id: newHash,
          accountId: aid,
          role: account.role,
          name: clampStr(account.name, 120),
          location: clampStr(account.location || '', 160),
          university: clampStr(account.university || '', 120),
          helperId: clampStr(account.helperId || '', 128),
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `partner_accounts/${aid}`);
    }
  }

  public async addProjectHelper(helper: any, account: any): Promise<void> {
    if (!auth.currentUser) throw new Error('Not signed in to cloud session.');
    const hid = sanitizeId(helper.id);
    const accId = sanitizeId(account.id);
    const name = clampMinStr(helper.name || account.name, 2, 120, 'Helper');
    const specialty = clampMinStr(helper.specialty, 2, 200, 'Academic Support');
    const campus = clampMinStr(helper.campus || account.location, 2, 120, 'Campus');
    const phone = clampMinStr(helper.phone, 6, 40, '+234 903 984 7154');
    const digits = String(helper.whatsapp || phone).replace(/\D/g, '');
    const wa = clampMinStr(digits, 6, 30, '2349039847154');
    const email = clampMinStr(helper.email, 3, 150, 'academicdesk@uninestnigeria.com');
    const masked = clampMinStr(phone.length >= 8 ? `${phone.slice(0, 8)} ••• ••${phone.slice(-2)}` : '+234 *** ****', 4, 40, '+234 *** ****');
    const photo = clampMediaStr(helper.photo || account.avatar, 250000);
    const bio = clampStr(helper.bio, 600);
    const baseFee = posNum(helper.baseFee, 5000);
    const unlockFee = posNum(helper.unlockFee, Math.round(baseFee * 1.10));
    const loginName = clampMinStr(String(account.loginName || '').trim().toLowerCase(), 2, 60, 'helper');
    const code = clampMinStr(String(account.code || '').trim(), 4, 60, 'PRJ-0000');

    const helperDoc = {
      id: hid,
      ownerUid: '',
      name,
      specialty,
      campus,
      photo,
      bio,
      maskedPhone: masked,
      baseFee,
      unlockFee,
      active: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    const accountDoc = {
      id: accId,
      ownerUid: '',
      role: 'project_helper',
      name,
      loginName,
      code,
      location: campus,
      university: '',
      helperId: hid,
      avatar: photo,
      balance: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    const batch = writeBatch(db);
    batch.set(doc(db, 'project_helpers', hid), helperDoc);
    batch.set(doc(db, 'project_helpers', hid, 'private', 'contact'), {
      id: 'contact',
      phone,
      whatsapp: wa,
      email,
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'partner_accounts', accId), accountDoc);
    const hash = await sha256Hex(`${loginName}:${code}`);
    batch.set(doc(db, 'partner_auth', hash), {
      id: hash,
      accountId: accId,
      role: 'project_helper',
      name,
      location: campus,
      university: '',
      helperId: hid,
      updatedAt: serverTimestamp(),
    });
    try {
      await batch.commit();
      if (!this.snapshot.projectHelpers.some((h) => h.id === hid)) {
        this.snapshot.projectHelpers = [{ ...helperDoc, createdAt: null, updatedAt: null }, ...this.snapshot.projectHelpers];
      }
      this.snapshot.helperContacts[hid] = { id: 'contact', phone, whatsapp: wa, email };
      this.upsertSnapshotPartnerAccount({ ...accountDoc, createdAt: null, updatedAt: null });
      this.emit();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `project_helpers/${hid}`);
    }
  }

  public async toggleHelperActive(helperId: string, active: boolean): Promise<void> {
    if (!auth.currentUser) return;
    const hid = sanitizeId(helperId);
    try {
      await updateDoc(doc(db, 'project_helpers', hid), {
        active,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `project_helpers/${hid}`);
    }
  }

  public async updateHelperProfile(helperId: string, specialty: string, bio: string, baseFee?: number, unlockFee?: number): Promise<void> {
    if (!auth.currentUser) return;
    const hid = sanitizeId(helperId);
    const payload: Record<string, any> = {
      specialty: clampStr(specialty, 200, 'Academic Research'),
      bio: clampStr(bio, 600),
      updatedAt: serverTimestamp(),
    };
    if (baseFee && baseFee > 0) {
      payload.baseFee = posNum(baseFee, 5000);
      payload.unlockFee = posNum(unlockFee, Math.round(baseFee * 1.10));
    }
    try {
      await updateDoc(doc(db, 'project_helpers', hid), payload);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `project_helpers/${hid}`);
    }
  }

  public async updateScoutFee(scoutId: string, baseFee: number, unlockFee?: number): Promise<void> {
    if (!auth.currentUser) return;
    const sid = sanitizeId(scoutId);
    const bFee = posNum(baseFee, 3000);
    const pubFee = posNum(unlockFee, Math.round(bFee * 1.10));
    try {
      await updateDoc(doc(db, 'scouts', sid), {
        baseFee: bFee,
        unlockFee: pubFee,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `scouts/${sid}`);
    }
  }

  public async addCampusScout(scout: any, initialTx?: any): Promise<void> {
    if (!auth.currentUser) throw new Error('Not signed in to cloud session.');
    const sid = sanitizeId(scout.id);
    const name = clampMinStr(scout.name, 2, 120, 'Campus Scout');
    const location = clampMinStr(scout.location, 2, 120, 'Campus');
    const specialty = clampMinStr(scout.specialty, 2, 200, 'Clearance & Campus Support');
    const phone = clampMinStr(scout.phone, 6, 40, '+234 903 984 7154');
    const digits = String(scout.whatsapp || phone).replace(/\D/g, '');
    const wa = clampMinStr(digits, 6, 30, '2349039847154');
    const masked = clampMinStr(phone.length >= 8 ? `${phone.slice(0, 8)} ••• ••${phone.slice(-2)}` : '+234 *** ****', 4, 40, '+234 *** ****');
    const photo = clampMediaStr(scout.avatar, 250000);
    const bio = clampStr(scout.bio, 600);
    const baseFee = posNum(scout.baseFee, 3000);
    const unlockFee = posNum(scout.unlockFee, Math.round(baseFee * 1.10));
    const loginName = clampMinStr(String(scout.loginName || '').trim().toLowerCase(), 2, 60, 'scout');
    const code = clampMinStr(String(scout.code || '').trim(), 4, 60, 'SCT-0000');
    const balance = nonNegNum(scout.balance, 0);

    const scoutDoc = {
      id: sid,
      ownerUid: '',
      name,
      location,
      specialty,
      photo,
      bio,
      maskedPhone: masked,
      baseFee,
      unlockFee,
      jobsCompleted: 0,
      active: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    const accountDoc = {
      id: sid,
      ownerUid: '',
      role: 'scout',
      name,
      loginName,
      code,
      location,
      university: location,
      helperId: '',
      avatar: photo,
      balance,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    const batch = writeBatch(db);
    batch.set(doc(db, 'scouts', sid), scoutDoc);
    batch.set(doc(db, 'scouts', sid, 'private', 'contact'), {
      id: 'contact',
      phone,
      whatsapp: wa,
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'partner_accounts', sid), accountDoc);
    const hash = await sha256Hex(`${loginName}:${code}`);
    batch.set(doc(db, 'partner_auth', hash), {
      id: hash,
      accountId: sid,
      role: 'scout',
      name,
      location,
      university: location,
      helperId: '',
      updatedAt: serverTimestamp(),
    });
    if (initialTx) {
      const txId = sanitizeId(initialTx.id);
      batch.set(doc(db, 'scouts', sid, 'ledger', txId), {
        id: txId,
        scoutId: sid,
        dateLabel: clampStr(initialTx.date, 40, 'Recent'),
        amount: posNum(initialTx.amount, 1),
        balanceAfter: nonNegNum(initialTx.balanceAfter, 0),
        channel: clampMinStr(initialTx.channel, 2, 80, 'UBA · 2150445461'),
        note: clampMinStr(initialTx.note, 2, 200, 'Opening Scout Earnings Balance'),
        type: initialTx.type === 'debit' ? 'debit' : 'credit',
        createdAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
      if (!this.snapshot.scouts.some((s) => s.id === sid)) {
        this.snapshot.scouts = [...this.snapshot.scouts, { ...scoutDoc, createdAt: null, updatedAt: null }];
      }
      this.snapshot.scoutContacts[sid] = { id: 'contact', phone, whatsapp: wa };
      this.upsertSnapshotPartnerAccount({ ...accountDoc, createdAt: null, updatedAt: null });
      this.emit();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `scouts/${sid}`);
    }
  }

  public async toggleScoutActive(scoutId: string, active: boolean): Promise<void> {
    if (!auth.currentUser) return;
    const sid = sanitizeId(scoutId);
    try {
      await updateDoc(doc(db, 'scouts', sid), {
        active,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `scouts/${sid}`);
    }
  }

  public async updateScoutBalance(scoutId: string, nextBal: number, tx?: any): Promise<void> {
    if (!auth.currentUser) return;
    const sid = sanitizeId(scoutId);
    const batch = writeBatch(db);
    batch.update(doc(db, 'partner_accounts', sid), {
      balance: nonNegNum(nextBal, 0),
      updatedAt: serverTimestamp(),
    });
    if (tx) {
      const txId = sanitizeId(tx.id);
      batch.set(doc(db, 'scouts', sid, 'ledger', txId), {
        id: txId,
        scoutId: sid,
        dateLabel: clampStr(tx.date, 40),
        amount: posNum(tx.amount, 1),
        balanceAfter: nonNegNum(tx.balanceAfter, 0),
        channel: clampStr(tx.channel, 80),
        note: clampStr(tx.note, 200),
        type: tx.type === 'debit' ? 'debit' : 'credit',
        createdAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `scouts/${sid}`);
    }
  }

  public async updatePartnerAvatar(account: any, avatar: string): Promise<void> {
    if (!auth.currentUser) return;
    const aid = sanitizeId(account.id);
    const batch = writeBatch(db);
    batch.update(doc(db, 'partner_accounts', aid), {
      avatar: clampStr(avatar, 250000),
      updatedAt: serverTimestamp(),
    });
    if (account.role === 'vendor') {
      batch.update(doc(db, 'vendors', aid), {
        avatar: clampStr(avatar, 250000),
        updatedAt: serverTimestamp(),
      });
    } else if (account.role === 'scout') {
      batch.update(doc(db, 'scouts', aid), {
        photo: clampStr(avatar, 250000),
        updatedAt: serverTimestamp(),
      });
    } else if (account.role === 'project_helper' && account.helperId) {
      batch.update(doc(db, 'project_helpers', sanitizeId(account.helperId)), {
        photo: clampStr(avatar, 250000),
        updatedAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `partner_accounts/${aid}`);
    }
  }

  public async updateVendorAccount(oldAcc: any, nextAcc: any): Promise<void> {
    if (!auth.currentUser) return;
    const vid = sanitizeId(nextAcc?.id || oldAcc?.id);
    const name = clampMinStr(nextAcc?.name, 2, 120, 'Vendor');
    const university = clampMinStr(nextAcc?.university || nextAcc?.location, 2, 120, 'Campus');
    const location = clampMinStr(nextAcc?.location, 2, 160, 'Campus');
    const shopTagline = clampStr(nextAcc?.shopTagline || `Verified shop serving ${university}.`, 300);
    const avatar = clampStr(sanitizeMediaUrl(nextAcc?.avatar), 250000);
    const balance = nonNegNum(nextAcc?.balance, 0);
    const loginName = clampMinStr(String(nextAcc?.loginName || '').trim().toLowerCase(), 2, 60, 'vendor');
    const code = clampMinStr(String(nextAcc?.code || '').trim(), 4, 60, 'VND-0000');

    try {
      const vRef = doc(db, 'vendors', vid);
      const accRef = doc(db, 'partner_accounts', vid);
      const [vSnap, accSnap] = await Promise.all([getDoc(vRef), getDoc(accRef)]);

      const newHash = await sha256Hex(`${loginName}:${code}`);
      const oldHashes = new Set<string>();
      const addOldCandidate = async (lRaw: unknown, cRaw: unknown) => {
        const l = String(lRaw || '').trim().toLowerCase();
        const c = String(cRaw || '').trim();
        if (!l || !c) return;
        const h = await sha256Hex(`${l}:${c}`);
        if (h !== newHash) oldHashes.add(h);
      };
      await addOldCandidate(oldAcc?.loginName, oldAcc?.code);
      if (accSnap.exists()) {
        await addOldCandidate(accSnap.data().loginName, accSnap.data().code);
      }

      const batch = writeBatch(db);
      if (vSnap.exists()) {
        batch.update(vRef, {
          name,
          university,
          location,
          shopTagline,
          avatar,
          isFeatured: Boolean(nextAcc?.isFeatured),
          featuredPlan: clampStr(nextAcc?.featuredPlan || '', 80),
          featuredUntil: clampStr(nextAcc?.featuredUntil || '', 60),
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(vRef, {
          id: vid,
          ownerUid: clampStr(nextAcc?.ownerUid || '', 128),
          name,
          university,
          location,
          shopTagline,
          avatar,
          isFeatured: Boolean(nextAcc?.isFeatured),
          featuredPlan: clampStr(nextAcc?.featuredPlan || '', 80),
          featuredUntil: clampStr(nextAcc?.featuredUntil || '', 60),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      if (accSnap.exists()) {
        batch.update(accRef, {
          name,
          loginName,
          code,
          location,
          university,
          avatar,
          balance,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(accRef, {
          id: vid,
          ownerUid: clampStr(nextAcc?.ownerUid || '', 128),
          role: 'vendor',
          name,
          loginName,
          code,
          location,
          university,
          helperId: '',
          avatar,
          balance,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      for (const delHash of oldHashes) {
        batch.delete(doc(db, 'partner_auth', delHash));
      }
      batch.set(doc(db, 'partner_auth', newHash), {
        id: newHash,
        accountId: vid,
        role: 'vendor',
        name,
        location,
        university,
        helperId: '',
        updatedAt: serverTimestamp(),
      });

      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `vendors/${vid}`);
    }
  }

  public async deleteVendorAccount(acc: any): Promise<void> {
    if (!auth.currentUser) return;
    const vid = sanitizeId(acc?.id);
    try {
      const accRef = doc(db, 'partner_accounts', vid);
      const [accSnap, prodsSnap] = await Promise.all([
        getDoc(accRef).catch(() => null),
        getDocs(query(collection(db, 'products'), where('vendorId', '==', vid))),
      ]);

      const oldHashes = new Set<string>();
      const addCandidate = async (lRaw: unknown, cRaw: unknown) => {
        const l = String(lRaw || '').trim().toLowerCase();
        const c = String(cRaw || '').trim();
        if (!l || !c) return;
        oldHashes.add(await sha256Hex(`${l}:${c}`));
      };
      await addCandidate(acc?.loginName, acc?.code);
      if (accSnap && accSnap.exists()) {
        await addCandidate(accSnap.data().loginName, accSnap.data().code);
      }

      const ops: Array<(b: ReturnType<typeof writeBatch>) => void> = [];
      prodsSnap.docs.forEach((pd) => {
        ops.push((b) => b.delete(pd.ref));
      });
      ops.push((b) => b.delete(doc(db, 'vendors', vid)));
      ops.push((b) => b.delete(accRef));
      oldHashes.forEach((h) => {
        ops.push((b) => b.delete(doc(db, 'partner_auth', h)));
      });

      for (let i = 0; i < ops.length; i += 350) {
        const batch = writeBatch(db);
        ops.slice(i, i + 350).forEach((fn) => fn(batch));
        await batch.commit();
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `vendors/${vid}`);
    }
  }

  public async updateCampusScoutAccount(oldScout: any, nextScout: any): Promise<void> {
    if (!auth.currentUser) return;
    const sid = sanitizeId(nextScout?.id || oldScout?.id);
    const name = clampMinStr(nextScout?.name, 2, 120, 'Campus Scout');
    const location = clampMinStr(nextScout?.location, 2, 120, 'Campus');
    const specialty = clampMinStr(nextScout?.specialty, 2, 200, 'Clearance & Campus Support');
    const bio = clampStr(nextScout?.bio, 600);
    const photo = clampStr(sanitizeMediaUrl(nextScout?.avatar), 250000);
    const baseFee = posNum(nextScout?.baseFee, 3000);
    const unlockFee = posNum(nextScout?.unlockFee, Math.round(baseFee * 1.10));
    const balance = nonNegNum(nextScout?.balance, 0);
    const active = nextScout?.active !== false;
    const loginName = clampMinStr(String(nextScout?.loginName || '').trim().toLowerCase(), 2, 60, 'scout');
    const code = clampMinStr(String(nextScout?.code || '').trim(), 4, 60, 'SCT-0000');

    const rawPhone = String(nextScout?.phone || '').trim();
    const hasRealPhone = Boolean(rawPhone && !rawPhone.includes('•••') && !rawPhone.includes('***') && rawPhone.length >= 6);
    const cleanPhone = hasRealPhone ? clampMinStr(rawPhone, 6, 40, '+234 903 984 7154') : '';
    const cleanMasked = cleanPhone
      ? clampMinStr(cleanPhone.length >= 8 ? `${cleanPhone.slice(0, 8)} ••• ••${cleanPhone.slice(-2)}` : '+234 *** ****', 4, 40, '+234 *** ****')
      : '';

    try {
      const sRef = doc(db, 'scouts', sid);
      const privRef = doc(db, 'scouts', sid, 'private', 'contact');
      const accRef = doc(db, 'partner_accounts', sid);
      const [sSnap, accSnap] = await Promise.all([getDoc(sRef), getDoc(accRef)]);

      const newHash = await sha256Hex(`${loginName}:${code}`);
      const oldHashes = new Set<string>();
      const addOldCandidate = async (lRaw: unknown, cRaw: unknown) => {
        const l = String(lRaw || '').trim().toLowerCase();
        const c = String(cRaw || '').trim();
        if (!l || !c) return;
        const h = await sha256Hex(`${l}:${c}`);
        if (h !== newHash) oldHashes.add(h);
      };
      await addOldCandidate(oldScout?.loginName, oldScout?.code);
      if (accSnap.exists()) {
        await addOldCandidate(accSnap.data().loginName, accSnap.data().code);
      }

      const batch = writeBatch(db);
      const existingMasked = sSnap.exists() ? clampMinStr(sSnap.data().maskedPhone, 4, 40, '+234 *** ****') : '+234 *** ****';
      const maskedPhone = cleanMasked || existingMasked;

      if (sSnap.exists()) {
        batch.update(sRef, {
          name,
          location,
          specialty,
          photo,
          bio,
          maskedPhone,
          baseFee,
          unlockFee,
          active,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(sRef, {
          id: sid,
          ownerUid: clampStr(nextScout?.ownerUid || '', 128),
          name,
          location,
          specialty,
          photo,
          bio,
          maskedPhone,
          baseFee,
          unlockFee,
          jobsCompleted: nonNegNum(nextScout?.jobsCompleted, 0),
          active,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      if (hasRealPhone || !sSnap.exists()) {
        const privPhone = cleanPhone || '+234 903 984 7154';
        const digits = String(nextScout?.whatsapp || privPhone).replace(/\D/g, '');
        const wa = clampMinStr(digits, 6, 30, '2349039847154');
        batch.set(privRef, {
          id: 'contact',
          phone: privPhone,
          whatsapp: wa,
          updatedAt: serverTimestamp(),
        });
      }

      if (accSnap.exists()) {
        batch.update(accRef, {
          name,
          loginName,
          code,
          location,
          university: location,
          avatar: photo,
          balance,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(accRef, {
          id: sid,
          ownerUid: clampStr(nextScout?.ownerUid || '', 128),
          role: 'scout',
          name,
          loginName,
          code,
          location,
          university: location,
          helperId: '',
          avatar: photo,
          balance,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      for (const delHash of oldHashes) {
        batch.delete(doc(db, 'partner_auth', delHash));
      }
      batch.set(doc(db, 'partner_auth', newHash), {
        id: newHash,
        accountId: sid,
        role: 'scout',
        name,
        location,
        university: location,
        helperId: '',
        updatedAt: serverTimestamp(),
      });

      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `scouts/${sid}`);
    }
  }

  public async deleteCampusScoutAccount(scout: any): Promise<void> {
    if (!auth.currentUser) return;
    const sid = sanitizeId(scout?.id);
    try {
      const accRef = doc(db, 'partner_accounts', sid);
      const accSnap = await getDoc(accRef).catch(() => null);

      const oldHashes = new Set<string>();
      const addCandidate = async (lRaw: unknown, cRaw: unknown) => {
        const l = String(lRaw || '').trim().toLowerCase();
        const c = String(cRaw || '').trim();
        if (!l || !c) return;
        oldHashes.add(await sha256Hex(`${l}:${c}`));
      };
      await addCandidate(scout?.loginName, scout?.code);
      if (accSnap && accSnap.exists()) {
        await addCandidate(accSnap.data().loginName, accSnap.data().code);
      }

      const batch = writeBatch(db);
      batch.delete(doc(db, 'scouts', sid, 'private', 'contact'));
      batch.delete(doc(db, 'scouts', sid));
      batch.delete(accRef);
      oldHashes.forEach((h) => batch.delete(doc(db, 'partner_auth', h)));
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `scouts/${sid}`);
    }
  }

  public async updateProjectHelperAccount(oldHelper: any, oldAcc: any, nextHelper: any, nextAcc: any): Promise<void> {
    if (!auth.currentUser) return;
    const hid = sanitizeId(nextHelper?.id || oldHelper?.id);
    const accId = sanitizeId(nextAcc?.id || oldAcc?.id || `ph-${hid}`);
    const name = clampMinStr(nextHelper?.name, 2, 120, 'Helper');
    const campus = clampMinStr(nextHelper?.campus, 2, 120, 'Campus');
    const specialty = clampMinStr(nextHelper?.specialty, 2, 200, 'Academic Support');
    const bio = clampStr(nextHelper?.bio, 600);
    const photo = clampStr(sanitizeMediaUrl(nextHelper?.photo), 250000);
    const baseFee = posNum(nextHelper?.baseFee, 5000);
    const unlockFee = posNum(nextHelper?.unlockFee, Math.round(baseFee * 1.10));
    const active = nextHelper?.active !== false;

    const balance = nonNegNum(nextAcc?.balance, 0);
    const loginName = clampMinStr(String(nextAcc?.loginName || '').trim().toLowerCase(), 2, 60, 'helper');
    const code = clampMinStr(String(nextAcc?.code || '').trim(), 4, 60, 'PRJ-0000');

    const rawPhone = String(nextHelper?.phone || '').trim();
    const hasRealPhone = Boolean(rawPhone && !rawPhone.includes('•••') && !rawPhone.includes('***') && rawPhone.length >= 6);
    const rawEmail = String(nextHelper?.email || '').trim();
    const hasRealEmail = Boolean(rawEmail && !rawEmail.toLowerCase().includes('unlocks after') && rawEmail.includes('@') && rawEmail.length >= 3);

    try {
      const hRef = doc(db, 'project_helpers', hid);
      const privRef = doc(db, 'project_helpers', hid, 'private', 'contact');
      const accRef = doc(db, 'partner_accounts', accId);
      const [hSnap, privSnap, accSnap] = await Promise.all([
        getDoc(hRef),
        getDoc(privRef).catch(() => null),
        getDoc(accRef),
      ]);

      const newHash = await sha256Hex(`${loginName}:${code}`);
      const oldHashes = new Set<string>();
      const addOldCandidate = async (lRaw: unknown, cRaw: unknown) => {
        const l = String(lRaw || '').trim().toLowerCase();
        const c = String(cRaw || '').trim();
        if (!l || !c) return;
        const h = await sha256Hex(`${l}:${c}`);
        if (h !== newHash) oldHashes.add(h);
      };
      await addOldCandidate(oldAcc?.loginName, oldAcc?.code);
      if (accSnap.exists()) {
        await addOldCandidate(accSnap.data().loginName, accSnap.data().code);
      }

      const existingPriv = privSnap && privSnap.exists() ? privSnap.data() : null;
      const cleanPhone = hasRealPhone
        ? clampMinStr(rawPhone, 6, 40, '+234 903 984 7154')
        : clampMinStr(existingPriv?.phone, 6, 40, '+234 903 984 7154');
      const cleanEmail = hasRealEmail
        ? clampMinStr(rawEmail, 3, 150, 'academicdesk@uninestnigeria.com')
        : clampMinStr(existingPriv?.email, 3, 150, 'academicdesk@uninestnigeria.com');
      const cleanMasked = hasRealPhone
        ? clampMinStr(cleanPhone.length >= 8 ? `${cleanPhone.slice(0, 8)} ••• ••${cleanPhone.slice(-2)}` : '+234 *** ****', 4, 40, '+234 *** ****')
        : clampMinStr(hSnap.exists() ? hSnap.data().maskedPhone : (cleanPhone.length >= 8 ? `${cleanPhone.slice(0, 8)} ••• ••${cleanPhone.slice(-2)}` : '+234 *** ****'), 4, 40, '+234 *** ****');

      const batch = writeBatch(db);
      if (hSnap.exists()) {
        batch.update(hRef, {
          name,
          specialty,
          campus,
          photo,
          bio,
          maskedPhone: cleanMasked,
          baseFee,
          unlockFee,
          active,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(hRef, {
          id: hid,
          ownerUid: clampStr(nextAcc?.ownerUid || '', 128),
          name,
          specialty,
          campus,
          photo,
          bio,
          maskedPhone: cleanMasked,
          baseFee,
          unlockFee,
          active,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      if (hasRealPhone || hasRealEmail || !existingPriv) {
        const digits = String(nextHelper?.whatsapp || cleanPhone).replace(/\D/g, '');
        const wa = clampMinStr(digits, 6, 30, '2349039847154');
        batch.set(privRef, {
          id: 'contact',
          phone: cleanPhone,
          whatsapp: wa,
          email: cleanEmail,
          updatedAt: serverTimestamp(),
        });
      }

      if (accSnap.exists()) {
        batch.update(accRef, {
          name,
          loginName,
          code,
          location: campus,
          university: '',
          helperId: hid,
          avatar: photo,
          balance,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(accRef, {
          id: accId,
          ownerUid: clampStr(nextAcc?.ownerUid || '', 128),
          role: 'project_helper',
          name,
          loginName,
          code,
          location: campus,
          university: '',
          helperId: hid,
          avatar: photo,
          balance,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      for (const delHash of oldHashes) {
        batch.delete(doc(db, 'partner_auth', delHash));
      }
      batch.set(doc(db, 'partner_auth', newHash), {
        id: newHash,
        accountId: accId,
        role: 'project_helper',
        name,
        location: campus,
        university: '',
        helperId: hid,
        updatedAt: serverTimestamp(),
      });

      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `project_helpers/${hid}`);
    }
  }

  public async deleteProjectHelperAccount(helper: any, acc?: any): Promise<void> {
    if (!auth.currentUser) return;
    const hid = sanitizeId(helper?.id);
    const accId = acc?.id ? sanitizeId(acc.id) : '';
    try {
      const accRef = accId ? doc(db, 'partner_accounts', accId) : null;
      const accSnap = accRef ? await getDoc(accRef).catch(() => null) : null;

      const oldHashes = new Set<string>();
      const addCandidate = async (lRaw: unknown, cRaw: unknown) => {
        const l = String(lRaw || '').trim().toLowerCase();
        const c = String(cRaw || '').trim();
        if (!l || !c) return;
        oldHashes.add(await sha256Hex(`${l}:${c}`));
      };
      if (acc) {
        await addCandidate(acc.loginName, acc.code);
      }
      if (accSnap && accSnap.exists()) {
        await addCandidate(accSnap.data().loginName, accSnap.data().code);
      }

      const batch = writeBatch(db);
      batch.delete(doc(db, 'project_helpers', hid, 'private', 'contact'));
      batch.delete(doc(db, 'project_helpers', hid));
      if (accRef) {
        batch.delete(accRef);
      }
      oldHashes.forEach((h) => batch.delete(doc(db, 'partner_auth', h)));
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `project_helpers/${hid}`);
    }
  }
}

export const uniNestFirebase = new UniNestFirebaseEngine();
if (typeof window !== 'undefined') {
  (window as any).UniNestFirebase = uniNestFirebase;
}
void uniNestFirebase.init();

declare global {
  interface Window {
    UniNestFirebase?: UniNestFirebaseEngine;
  }
}

window.UniNestFirebase = uniNestFirebase;

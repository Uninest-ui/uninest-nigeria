import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  setPersistence,
  browserLocalPersistence,
  signInWithPopup,
  signInWithEmailAndPassword,
  signInAnonymously,
  signOut,
  type User,
} from 'firebase/auth';
import { initializeFirestore, doc, getDocFromServer } from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const currentHost = typeof window !== 'undefined' ? window.location.hostname.toLowerCase() : '';
const isLiveCustomDomain =
  currentHost === 'uninestnigeria.com.ng' || currentHost === 'www.uninestnigeria.com.ng';

const resolvedFirebaseConfig = isLiveCustomDomain
  ? { ...firebaseConfig, authDomain: currentHost }
  : firebaseConfig;

const app = initializeApp(resolvedFirebaseConfig);
export const db = initializeFirestore(
  app,
  { experimentalAutoDetectLongPolling: true },
  firebaseConfig.firestoreDatabaseId
);
export const auth = getAuth(app);
setPersistence(auth, browserLocalPersistence).catch(() => {});
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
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

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid ?? null,
      email: auth.currentUser?.email ?? null,
      emailVerified: auth.currentUser?.emailVerified ?? null,
      isAnonymous: auth.currentUser?.isAnonymous ?? null,
      tenantId: auth.currentUser?.tenantId ?? null,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn('Firestore connection check: client currently offline or unreachable.');
    }
    return false;
  }
}

export type AnonAuthBlockReason = 'admin_disabled' | 'network' | null;

let activeGoogleSignIn: Promise<User> | null = null;
let activeAnonSignIn: Promise<User | null> | null = null;
let lastAnonAuthBlockReason: AnonAuthBlockReason = null;

export function getAnonAuthBlockReason(): AnonAuthBlockReason {
  return lastAnonAuthBlockReason;
}

export async function checkAnonymousAuthEnabled(): Promise<'enabled' | 'admin_disabled' | 'network'> {
  try {
    const apiKey = encodeURIComponent(resolvedFirebaseConfig.apiKey || '');
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data && typeof data.idToken === 'string') {
      lastAnonAuthBlockReason = null;
      // Clean up the temporary probe user so we do not leave orphan accounts
      void fetch(`https://identitytoolkit.googleapis.com/v1/accounts:delete?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: data.idToken }),
      }).catch(() => {});
      return 'enabled';
    }
    const errMsg = String(data?.error?.message || '').toUpperCase();
    if (errMsg.includes('ADMIN_ONLY_OPERATION') || errMsg.includes('OPERATION_NOT_ALLOWED')) {
      lastAnonAuthBlockReason = 'admin_disabled';
      return 'admin_disabled';
    }
    return 'network';
  } catch {
    lastAnonAuthBlockReason = 'network';
    return 'network';
  }
}

export async function signInCustomerAnonymously(): Promise<User | null> {
  if (auth.currentUser) {
    lastAnonAuthBlockReason = null;
    return auth.currentUser;
  }
  if (activeAnonSignIn) {
    return activeAnonSignIn;
  }
  activeAnonSignIn = (async () => {
    try {
      const cred = await signInAnonymously(auth);
      lastAnonAuthBlockReason = null;
      return cred.user;
    } catch (err: any) {
      const code = err && typeof err.code === 'string' ? err.code : '';
      if (code === 'auth/operation-not-allowed' || code === 'auth/admin-restricted-operation') {
        lastAnonAuthBlockReason = 'admin_disabled';
        console.warn('Anonymous auth is not yet enabled in Firebase Authentication -> Sign-in method.');
        return null;
      }
      if (code === 'auth/network-request-failed') {
        lastAnonAuthBlockReason = 'network';
      }
      console.warn('Silent customer auth deferred:', (err && err.message) || err);
      return null;
    } finally {
      activeAnonSignIn = null;
    }
  })();
  return activeAnonSignIn;
}

export async function signInWithEmailPassword(email: string, password: string): Promise<User> {
  try {
    const cleanEmail = email.trim().toLowerCase();
    const cred = await signInWithEmailAndPassword(auth, cleanEmail, password);
    return cred.user;
  } catch (err: any) {
    const code = err && typeof err.code === 'string' ? err.code : '';
    if (code === 'auth/operation-not-allowed') {
      throw new Error('Turn on Email/Password under Firebase Console -> Authentication -> Sign-in method first.');
    }
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
      throw new Error('Incorrect Super Admin email or password. Make sure gospelamaechi18@gmail.com is added under Firebase Authentication -> Users.');
    }
    if (code === 'auth/too-many-requests') {
      throw new Error('Too many attempts. Wait a minute and try again.');
    }
    throw err;
  }
}

export async function signInWithGoogle(): Promise<User> {
  if (activeGoogleSignIn) {
    return activeGoogleSignIn;
  }
  activeGoogleSignIn = (async () => {
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      return cred.user;
    } catch (err: any) {
      const code = err && typeof err.code === 'string' ? err.code : '';
      const msg = err && typeof err.message === 'string' ? err.message : '';
      const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
      if (code === 'auth/unauthorized-domain') {
        throw new Error(`Add "${host}" under Authorized Domains in Firebase Authentication settings to enable Google Sign-In here.`);
      }
      if (code === 'auth/popup-blocked') {
        throw new Error('Sign-in pop-up was blocked by your browser. Allow pop-ups for this site and try again.');
      }
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        throw new Error('Google sign-in window was closed before completing.');
      }
      if (code === 'auth/operation-not-allowed') {
        throw new Error('Google Sign-In provider is disabled in Firebase Authentication settings.');
      }
      if (code === 'auth/network-request-failed') {
        throw new Error('Network error while reaching Google Sign-In. Check your internet connection and retry.');
      }
      if (code === 'auth/internal-error' || msg.includes('Pending promise was never set')) {
        throw new Error('Google sign-in popup was interrupted. Please click once and complete the sign-in window.');
      }
      throw err;
    } finally {
      activeGoogleSignIn = null;
    }
  })();
  return activeGoogleSignIn;
}

export async function signOutGoogle(): Promise<void> {
  await signOut(auth);
}
